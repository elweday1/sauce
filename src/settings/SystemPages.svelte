<script module lang="ts">
	import type { DoctorCategory, DoctorStatus } from '#host';

	type ModuleFilter = 'all' | 'active' | 'inactive' | 'isolated' | 'quarantined';
	type HealthFilter = 'all' | 'issues' | DoctorStatus;

	interface NiriDoctorReport {
		ok: boolean;
		configPath: string;
		filesChecked: number;
		niriValidateOk: boolean | null;
		issues: Array<{ severity: string; code: string; message: string }>;
	}

	interface NiriBackupItem {
		id: string;
		createdUnix: number;
		files: string[];
	}

	const CATEGORY_LABELS: Record<DoctorCategory, string> = {
		environment: 'Environment',
		native: 'Native',
		binaries: 'Binaries',
		security: 'Security',
		config: 'Config',
		daemons: 'Daemons',
		modules: 'Modules'
	};

	const STATUS_META: Record<DoctorStatus, { label: string; icon: string; iconClass: string }> = {
		ok: { label: 'OK', icon: 'check_circle', iconClass: 'shell-good-icon' },
		warn: { label: 'Warn', icon: 'warning', iconClass: 'shell-warn-icon' },
		fail: { label: 'Fail', icon: 'error', iconClass: 'shell-danger-icon' },
		info: { label: 'Info', icon: 'info', iconClass: '' }
	};

	let lastAppliedProfile: string | null = null;
	let pendingInspectModuleId: string | null = null;
</script>

<script lang="ts">
	import { onMount } from 'svelte';
	import {
		resolveHostProfile,
		type DoctorCheck,
		type DoctorReport,
		type HostProfileOverride,
		type ShellHost,
		type ThemeSnapshot
	} from '#host';
	import { clipboard, env, paths } from '#sys/desktop';
	import { readTextSync } from '#sys/fs';
	import { exec, which } from '#sys/process';
	import { Icon, MatIcon } from '#ui';
	import ModuleGraphCanvas from './ModuleGraphCanvas.svelte';

	let {
		host,
		pageId
	}: {
		host: ShellHost;
		pageId: 'system/modules' | 'system/about';
	} = $props();

	let revision = $state(0);
	let busyId = $state<string | null>(null);
	let recoveringAll = $state(false);
	let activeProfile = $state<string | null>(lastAppliedProfile);
	let actionNotice = $state<{ tone: 'info' | 'warn' | 'danger'; text: string } | null>(null);

	// Modules & Profiles state
	let modFilter = $state<ModuleFilter>('all');
	let modQuery = $state('');
	let inspectedId = $state<string | null>(pendingInspectModuleId);

	// About & Diagnostics state
	let copiedAction = $state<'specs' | 'report' | string | null>(null);
	let themeSnap = $state<ThemeSnapshot | null>(null);
	let doctorReport = $state<DoctorReport | null>(null);
	let doctorBusy = $state(false);
	let doctorError = $state<string | null>(null);
	let healthStatusFilter = $state<HealthFilter>('all');
	let healthCatFilter = $state<'all' | DoctorCategory>('all');
	let healthQuery = $state('');

	let niriDoctor = $state<NiriDoctorReport | null>(null);
	let niriBackups = $state<NiriBackupItem[]>([]);
	let niriBusy = $state(false);
	let niriError = $state<string | null>(null);

	let copyTimer: ReturnType<typeof setTimeout> | null = null;
	let noticeTimer: ReturnType<typeof setTimeout> | null = null;
	let healthRefreshTimer: ReturnType<typeof setTimeout> | null = null;
	let checkSeq = 0;
	let niriSeq = 0;

	function readTextFile(path: string): string {
		try {
			return readTextSync(path);
		} catch {
			return '';
		}
	}

	function resolveShellVersion(): string {
		const candidates: string[] = [];
		const shippedStylesDir = host.css?.getShippedStylesDir?.();
		if (shippedStylesDir) {
			const rootDir = shippedStylesDir.replace(/\/presets\/style\/?$/, '');
			if (rootDir && rootDir !== shippedStylesDir) {
				candidates.push(`${rootDir}/package.json`);
			}
		}
		candidates.push('package.json', '/usr/share/sauce/package.json');
		for (const candidate of candidates) {
			try {
				const pkgRaw = readTextFile(candidate);
				if (!pkgRaw) continue;
				const parsed = JSON.parse(pkgRaw) as { version?: string };
				if (parsed?.version) return `v${parsed.version}`;
			} catch {
				// try next candidate
			}
		}
		return '';
	}

	interface StaticSystemSpecs {
		hostname: string;
		deviceModel: string;
		os: string;
		kernel: string;
		cpu: string;
		cpuShort: string;
		desktop: string;
		shellVersion: string;
	}

	let cachedStaticSpecs: StaticSystemSpecs | null = null;

	function getStaticSystemSpecs(): StaticSystemSpecs {
		if (cachedStaticSpecs) return cachedStaticSpecs;
		const hostname = env.host || 'linux';
		const osRel = readTextFile('/etc/os-release');
		const osMatch = osRel.match(/^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m);
		const prettyOs = (osMatch?.[1] ?? osMatch?.[2] ?? 'Linux').trim();
		const product = readTextFile('/sys/class/dmi/id/product_name').trim();
		const vendor = readTextFile('/sys/class/dmi/id/sys_vendor').trim();
		const deviceModel =
			product && vendor && !product.toLowerCase().includes(vendor.toLowerCase())
				? `${vendor} ${product}`
				: product || vendor || hostname;
		const procVer = readTextFile('/proc/version');
		const kernel = procVer.match(/^Linux version (\S+)/)?.[1] ?? 'Linux';
		const cpuInfo = readTextFile('/proc/cpuinfo');
		const cpuModel = (cpuInfo.match(/^model name\s*:\s*(.+)$/m)?.[1] ?? 'Unknown CPU')
			.replace(/\s+/g, ' ')
			.trim();
		const cpuCores = (cpuInfo.match(/^processor\s*:/gm) ?? []).length;
		const desktop = env.get('XDG_CURRENT_DESKTOP') ?? 'Wayland';
		const sessionType = env.get('XDG_SESSION_TYPE') ?? 'wayland';
		const waylandDisplay = env.get('WAYLAND_DISPLAY') ?? '';
		cachedStaticSpecs = {
			hostname,
			deviceModel,
			os: prettyOs,
			kernel,
			cpu: cpuCores > 0 ? `${cpuModel} (${cpuCores} threads)` : cpuModel,
			cpuShort: cpuCores > 0 ? `${cpuCores} threads` : cpuModel,
			desktop: waylandDisplay
				? `${desktop} (${sessionType} · ${waylandDisplay})`
				: `${desktop} (${sessionType})`,
			shellVersion: resolveShellVersion()
		};
		return cachedStaticSpecs;
	}

	function setBannerNotice(tone: 'info' | 'warn' | 'danger', text: string, autoHide = true): void {
		if (noticeTimer) clearTimeout(noticeTimer);
		noticeTimer = null;
		actionNotice = { tone, text };
		if (autoHide && tone !== 'danger') {
			noticeTimer = setTimeout(() => {
				actionNotice = null;
				noticeTimer = null;
			}, 4000);
		}
	}

	function clearBannerNotice(): void {
		if (noticeTimer) clearTimeout(noticeTimer);
		noticeTimer = null;
		actionNotice = null;
	}

	function markCopied(tag: string, text: string): void {
		clipboard.writeText(text);
		copiedAction = tag;
		if (copyTimer) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => {
			if (copiedAction === tag) copiedAction = null;
			copyTimer = null;
		}, 2000);
	}

	const systemSpecs = $derived.by(() => {
		const staticSpecs = getStaticSystemSpecs();
		if (pageId !== 'system/about') {
			return {
				...staticSpecs,
				memory: 'Unknown',
				totalMemory: 'Unknown'
			};
		}
		void revision;
		const memInfo = readTextFile('/proc/meminfo');
		const memTotalKb = Number(memInfo.match(/^MemTotal:\s+(\d+)/m)?.[1] ?? 0);
		const memAvailKb = Number(memInfo.match(/^MemAvailable:\s+(\d+)/m)?.[1] ?? 0);
		const totalGib = memTotalKb > 0 ? memTotalKb / 1024 / 1024 : 0;
		const usedGib = memTotalKb > 0 && memAvailKb > 0 ? (memTotalKb - memAvailKb) / 1024 / 1024 : 0;
		const memory =
			totalGib > 0
				? usedGib > 0
					? `${usedGib.toFixed(1)} / ${totalGib.toFixed(1)} GiB used`
					: `${totalGib.toFixed(1)} GiB`
				: 'Unknown';

		return {
			...staticSpecs,
			memory,
			totalMemory: totalGib > 0 ? `${totalGib.toFixed(1)} GiB` : 'Unknown'
		};
	});

	async function refreshThemeSummary(): Promise<void> {
		try {
			const res = await host.ipc.dispatch({ target: 'theme', method: 'status', args: [] });
			if (res.ok && res.result && typeof res.result === 'object') {
				themeSnap = res.result as ThemeSnapshot;
			}
		} catch {
			// Theme IPC not available
		}
	}

	async function runHealthCheck(): Promise<void> {
		const seq = ++checkSeq;
		doctorBusy = true;
		doctorError = null;
		try {
			const report = await host.check();
			if (seq !== checkSeq) return;
			doctorReport = report;
		} catch (err) {
			if (seq !== checkSeq) return;
			doctorError = err instanceof Error ? err.message : String(err);
		} finally {
			if (seq === checkSeq) doctorBusy = false;
		}
	}

	function findNiriCfg(): string | null {
		try {
			const found = which('niri-cfg');
			if (found) return found;
			const home = paths.home();
			if (home && home !== '/') {
				return which(paths.join(home, '.local/bin/niri-cfg'));
			}
		} catch {
			// ignore
		}
		return null;
	}

	async function refreshNiriHealth(manual = false): Promise<void> {
		const bin = findNiriCfg();
		if (!bin) {
			niriDoctor = null;
			niriBackups = [];
			niriError = null;
			return;
		}
		const seq = ++niriSeq;
		niriBusy = true;
		niriError = null;
		try {
			const [docRes, bkRes] = await Promise.all([
				exec([bin, 'doctor', '--json']).catch(() => null),
				exec([bin, 'backups', 'list']).catch(() => null)
			]);
			if (seq !== niriSeq) return;
			if (docRes?.ok && docRes.stdout.trim()) {
				niriDoctor = JSON.parse(docRes.stdout) as NiriDoctorReport;
			} else if (manual || !niriDoctor) {
				niriError = docRes?.stderr?.trim() || 'Could not inspect Niri config health.';
			}
			if (bkRes?.ok && bkRes.stdout.trim()) {
				niriBackups = (JSON.parse(bkRes.stdout) as NiriBackupItem[]).slice(0, 5);
			}
		} catch (err) {
			if (seq !== niriSeq) return;
			niriError = err instanceof Error ? err.message : String(err);
		} finally {
			if (seq === niriSeq) niriBusy = false;
		}
	}

	async function restoreNiriBackup(id: string): Promise<void> {
		const bin = findNiriCfg();
		if (!bin) return;
		niriBusy = true;
		clearBannerNotice();
		try {
			const res = await exec([bin, 'backups', 'restore', id]);
			if (!res.ok) throw new Error(res.stderr || `exit ${res.code}`);
			host.emit('compositor:refresh-config', {});
			setBannerNotice('info', `Restored Niri config backup "${id}".`);
			host.emit('toast', {
				id: 'niri-backup-restored',
				kind: 'feedback',
				level: 'success',
				icon: 'history',
				title: 'Niri Config Restored',
				body: `Restored backup ${id}`,
				durationMs: 2800
			});
			await Promise.all([refreshNiriHealth(true), runHealthCheck()]);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			setBannerNotice('danger', `Could not restore backup "${id}": ${msg}`, false);
			host.emit('toast', {
				id: 'niri-backup-err',
				kind: 'feedback',
				level: 'error',
				icon: 'error',
				title: 'Restore Failed',
				body: `Could not restore backup ${id}`,
				durationMs: 3200
			});
		} finally {
			niriBusy = false;
		}
	}

	function scheduleHealthRefresh(): void {
		if (pageId !== 'system/about') return;
		if (healthRefreshTimer) clearTimeout(healthRefreshTimer);
		healthRefreshTimer = setTimeout(() => {
			healthRefreshTimer = null;
			if (pageId === 'system/about') void runHealthCheck();
		}, 220);
	}

	onMount(() => {
		if (pendingInspectModuleId) {
			inspectedId = pendingInspectModuleId;
			pendingInspectModuleId = null;
		}
		const onModuleLifecycle = () => {
			revision++;
			scheduleHealthRefresh();
		};
		const unsubs = [
			host.on('host:module-enabled', onModuleLifecycle),
			host.on('host:module-disabled', onModuleLifecycle),
			host.on('host:module-reloaded', onModuleLifecycle),
			host.on('host:module-failed', onModuleLifecycle),
			host.on('host:module-quarantined', onModuleLifecycle),
			host.on('host:module-reload-error', onModuleLifecycle),
			host.on('host:config-applied', onModuleLifecycle),
			host.on('host:theme-changed', () => {
				void refreshThemeSummary();
			}),
			host.on('host:check-report', (report: DoctorReport) => {
				if (report && typeof report === 'object') {
					doctorReport = report;
					doctorError = null;
				}
			})
		];
		return () => {
			if (copyTimer) clearTimeout(copyTimer);
			if (noticeTimer) clearTimeout(noticeTimer);
			if (healthRefreshTimer) clearTimeout(healthRefreshTimer);
			for (const u of unsubs) u();
		};
	});

	$effect(() => {
		if (pageId === 'system/modules' && pendingInspectModuleId) {
			inspectedId = pendingInspectModuleId;
			pendingInspectModuleId = null;
		}
		if (pageId === 'system/about') {
			void refreshThemeSummary();
			void runHealthCheck();
			void refreshNiriHealth();
		}
	});

	const activeModules = $derived.by(() => {
		void revision;
		return host.getActiveModules();
	});
	const activeById = $derived(new Map(activeModules.map((m) => [m.id, m])));
	const activeIds = $derived(new Set(activeModules.map((m) => m.id)));

	const registeredIds = $derived.by(() => {
		void revision;
		return new Set(host.loader.listRegisteredModules());
	});

	// Filter out active, explicitly disabled, or removed/unregistered modules so stale quarantine items never linger.
	const failedModules = $derived.by(() => {
		void revision;
		return host.getFailedModules().filter((f) => {
			if (activeIds.has(f.id)) return false;
			const cfg = host.config.modules[f.id];
			if (cfg && cfg.enabled === false) return false;
			return registeredIds.has(f.id) || Boolean(cfg?.enabled);
		});
	});
	const failedById = $derived(new Map(failedModules.map((f) => [f.id, f])));

	const modules = $derived.by(() => {
		void revision;
		const ids = new Set<string>([...registeredIds, ...activeById.keys()]);
		return [...ids].sort().map((id) => {
			const handle = activeById.get(id);
			const manifest = host.loader.getManifest(id);
			const defOrManifest = handle?.def ?? manifest;
			const isolation = defOrManifest?.process?.isolation ?? 'shared';
			const rawProvides = defOrManifest?.provides;
			const provides = Array.isArray(rawProvides)
				? rawProvides.map(String)
				: rawProvides
					? [String(rawProvides)]
					: [];
			const requires = (defOrManifest?.requires?.capabilities ?? []).map(String);
			const optional = (defOrManifest?.optional?.capabilities ?? []).map(String);
			const failure = failedById.get(id) ?? null;
			return {
				id,
				running: Boolean(handle),
				startedAt: handle?.startedAt ?? 0,
				protected: host.isModuleProtected(id),
				isolated: isolation === 'isolated',
				provides,
				requires,
				optional,
				failure,
				meta: defOrManifest?.meta
			};
		});
	});

	const inactiveCount = $derived(modules.filter((m) => !m.running && !m.failure).length);
	const isolatedCount = $derived(modules.filter((m) => m.isolated).length);

	const filteredModules = $derived.by(() => {
		const q = modQuery.trim().toLowerCase();
		return modules.filter((m) => {
			if (modFilter === 'active' && !m.running) return false;
			if (modFilter === 'inactive' && (m.running || m.failure)) return false;
			if (modFilter === 'isolated' && !m.isolated) return false;
			if (modFilter === 'quarantined' && !m.failure) return false;
			if (q) {
				const hay = [
					m.id,
					m.meta?.label ?? '',
					m.meta?.description ?? '',
					...m.provides,
					...m.requires,
					...m.optional,
					m.isolated ? 'isolated' : '',
					m.protected ? 'protected' : '',
					m.failure ? 'quarantined fault' : m.running ? 'active' : 'disabled off'
				]
					.join(' ')
					.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});
	});

	const moduleRows = $derived.by(() => {
		const rows: Array<typeof filteredModules> = [];
		for (let i = 0; i < filteredModules.length; i += 2) {
			rows.push(filteredModules.slice(i, i + 2));
		}
		return rows;
	});

	const inspectedModule = $derived.by(() => {
		if (!inspectedId) return null;
		return modules.find((m) => m.id === inspectedId) ?? null;
	});

	$effect(() => {
		if (inspectedId && !modules.some((m) => m.id === inspectedId)) {
			inspectedId = null;
		}
		if (pendingInspectModuleId && !modules.some((m) => m.id === pendingInspectModuleId)) {
			pendingInspectModuleId = null;
		}
	});

	const profileCards = $derived.by(() => {
		void revision;
		const map = host.config.profiles ?? {};
		return Object.keys(map)
			.sort()
			.map((name) => {
				const prof: HostProfileOverride | undefined = map[name];
				const tags: string[] = [];
				if (prof?.mode) tags.push(`Mode: ${prof.mode}`);
				if (prof?.theme?.style) tags.push(`Theme: ${prof.theme.style}`);
				else if (prof?.theme && Object.keys(prof.theme).length > 0) {
					tags.push(`${Object.keys(prof.theme).length} theme tweak${Object.keys(prof.theme).length === 1 ? '' : 's'}`);
				}
				const modCount = Object.keys(prof?.modules ?? {}).length;
				if (modCount > 0) tags.push(`${modCount} module override${modCount === 1 ? '' : 's'}`);
				const disCaps = prof?.disabledCapabilities?.length ?? 0;
				if (disCaps > 0) tags.push(`${disCaps} disabled cap${disCaps === 1 ? '' : 's'}`);
				if (tags.length === 0) tags.push('Host config override');
				return {
					name,
					tags,
					summary: tags.slice(0, 2).join(' · ')
				};
			});
	});

	const profileRows = $derived.by(() => {
		const rows: Array<typeof profileCards> = [];
		for (let i = 0; i < profileCards.length; i += 2) {
			rows.push(profileCards.slice(i, i + 2));
		}
		return rows;
	});

	const validActiveProfile = $derived(
		activeProfile && (host.config.profiles ?? {})[activeProfile] ? activeProfile : null
	);

	const status = $derived.by(() => {
		void revision;
		return {
			moduleCount: activeModules.length,
			capabilityCount: host.registry.listCapabilities().length,
			uptimeMs: activeModules.reduce((max, m) => Math.max(max, Date.now() - m.startedAt), 0),
			quarantinedCount: failedModules.length
		};
	});

	const presentDoctorCategories = $derived.by((): DoctorCategory[] => {
		if (!doctorReport) return [];
		const seen = new Set<DoctorCategory>();
		for (const c of doctorReport.checks) seen.add(c.category);
		return (Object.keys(CATEGORY_LABELS) as DoctorCategory[]).filter((k) => seen.has(k));
	});

	const filteredChecks = $derived.by((): readonly DoctorCheck[] => {
		if (!doctorReport) return [];
		const q = healthQuery.trim().toLowerCase();
		return doctorReport.checks.filter((c) => {
			if (healthStatusFilter === 'issues') {
				if (c.status !== 'fail' && c.status !== 'warn') return false;
			} else if (healthStatusFilter !== 'all' && c.status !== healthStatusFilter) {
				return false;
			}
			if (healthCatFilter !== 'all' && c.category !== healthCatFilter) return false;
			if (q) {
				const hay = `${c.name} ${c.id} ${c.category} ${c.message} ${c.detail ?? ''} ${c.hint ?? ''}`.toLowerCase();
				if (!hay.includes(q)) return false;
			}
			return true;
		});
	});

	function formatUptime(ms: number): string {
		const s = Math.max(0, Math.round(ms / 1000));
		if (s < 60) return `${s}s`;
		const m = Math.floor(s / 60);
		if (m < 60) return `${m}m ${s % 60}s`;
		const h = Math.floor(m / 60);
		return `${h}h ${m % 60}m`;
	}

	function extractModuleFromCheck(c: DoctorCheck): string | null {
		if (!c.id.startsWith('module.')) return null;
		const m = c.id.match(/^module\.([^.]+)\./);
		return m?.[1] ?? null;
	}

	async function switchProfile(name: string) {
		if (busyId) return;
		busyId = `profile:${name}`;
		clearBannerNotice();
		try {
			const merged = resolveHostProfile(host.config, name);
			await host.applyConfig(merged);
			lastAppliedProfile = name;
			activeProfile = name;
			revision++;
			setBannerNotice('info', `Applied profile "${name}".`);
		} catch (err) {
			setBannerNotice(
				'danger',
				`Failed to apply profile "${name}": ${err instanceof Error ? err.message : String(err)}`,
				false
			);
		} finally {
			busyId = null;
		}
	}

	async function toggleModule(id: string, nextEnabled: boolean, switchWidget?: any) {
		if (busyId || recoveringAll) return;
		busyId = id;
		clearBannerNotice();
		try {
			if (nextEnabled) {
				await host.enableModule(id);
			} else {
				await host.disableModule(id);
			}
			revision++;
		} catch (err) {
			switchWidget?.set_state?.(!nextEnabled);
			switchWidget?.set_active?.(!nextEnabled);
			revision++;
			setBannerNotice(
				'danger',
				`Could not ${nextEnabled ? 'enable' : 'disable'} "${id}": ${err instanceof Error ? err.message : String(err)}`,
				false
			);
		} finally {
			busyId = null;
		}
	}

	async function reloadSingleModule(id: string) {
		if (busyId || recoveringAll) return;
		busyId = id;
		clearBannerNotice();
		try {
			await host.reloadModule(id);
			revision++;
			setBannerNotice('info', `Reloaded module "${id}".`);
			if (pageId === 'system/about') void runHealthCheck();
		} catch (err) {
			setBannerNotice(
				'danger',
				`Failed to reload "${id}": ${err instanceof Error ? err.message : String(err)}`,
				false
			);
		} finally {
			busyId = null;
		}
	}

	async function recoverModule(id: string) {
		if (busyId || recoveringAll) return;
		busyId = id;
		clearBannerNotice();
		try {
			await host.enableModule(id);
			revision++;
			setBannerNotice('info', `Recovered module "${id}".`);
			if (pageId === 'system/about') void runHealthCheck();
		} catch (err) {
			setBannerNotice(
				'danger',
				`Failed to recover "${id}": ${err instanceof Error ? err.message : String(err)}`,
				false
			);
		} finally {
			busyId = null;
		}
	}

	async function recoverAllModules() {
		if (recoveringAll || failedModules.length === 0) return;
		recoveringAll = true;
		clearBannerNotice();
		// Recover root faults first before dependent modules (`dependency-failed`).
		const targets = [...failedModules].sort((a, b) => {
			const aDep = a.reason === 'dependency-failed' ? 1 : 0;
			const bDep = b.reason === 'dependency-failed' ? 1 : 0;
			return aDep - bDep;
		});
		let recovered = 0;
		const errs: string[] = [];
		try {
			for (const fm of targets) {
				busyId = fm.id;
				try {
					await host.enableModule(fm.id);
					recovered++;
				} catch (err) {
					errs.push(`${fm.id}: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			revision++;
			if (errs.length === 0) {
				setBannerNotice('info', `Recovered ${recovered} module${recovered === 1 ? '' : 's'}.`);
			} else {
				setBannerNotice(
					'warn',
					`Recovered ${recovered}/${targets.length} module${targets.length === 1 ? '' : 's'}; ${errs.length} still failing (${errs.slice(0, 2).join('; ')}${errs.length > 2 ? '…' : ''}).`,
					false
				);
			}
			if (pageId === 'system/about') void runHealthCheck();
		} finally {
			busyId = null;
			recoveringAll = false;
		}
	}

	function copySystemSpecs() {
		const s = systemSpecs;
		const lines = [
			`Device: ${s.deviceModel} (${s.hostname})`,
			`OS: ${s.os}`,
			`Kernel: ${s.kernel}`,
			`CPU: ${s.cpu}`,
			`Memory: ${s.memory}`,
			`Session: ${s.desktop}`,
			...(themeSnap ? [`Theme: ${themeSnap.label} (${themeSnap.isLight ? 'Light' : 'Dark'})`] : []),
			`Sauce Modules: ${status.moduleCount} active (${status.capabilityCount} capabilities)`
		];
		markCopied('specs', lines.join('\n'));
	}

	function copyDiagnosticsReport() {
		const s = systemSpecs;
		const lines = [
			`=== Sauce System Diagnostics ===`,
			`Device: ${s.deviceModel} (${s.hostname})`,
			`OS: ${s.os} | Kernel: ${s.kernel}`,
			`CPU: ${s.cpu}`,
			`Memory: ${s.memory}`,
			`Session: ${s.desktop}`,
			`Modules: ${status.moduleCount} active, ${status.quarantinedCount} quarantined, ${status.capabilityCount} capabilities`
		];
		if (doctorReport) {
			const sm = doctorReport.summary;
			lines.push(
				`Health Check (${doctorReport.timestamp}): ok=${sm.ok}, warn=${sm.warn}, fail=${sm.fail}, info=${sm.info}`
			);
			for (const c of doctorReport.checks) {
				lines.push(
					`[${c.status.toUpperCase()}] (${c.category}) ${c.name}: ${c.message}${c.hint ? ` | Hint: ${c.hint}` : ''}`
				);
			}
		}
		markCopied('report', lines.join('\n'));
	}

	function openModuleInInspector(id: string): void {
		pendingInspectModuleId = id;
		host.emit('host:settings-open', { page: 'system/modules' });
	}
</script>

{#if pageId === 'system/modules'}
	<box orientation="vertical" spacing={16} hexpand>
		<adw-banner
			revealed={failedModules.length > 0}
			title={`${failedModules.length} module${failedModules.length === 1 ? '' : 's'} quarantined after a runtime fault`}
			button-label={recoveringAll ? 'Recovering…' : 'Recover All'}
			onbutton-clicked={() => void recoverAllModules()}
		/>

		{#if actionNotice}
			<box class={`shell-confirm-banner tone-${actionNotice.tone}`} spacing={8} valign="center" hexpand>
				<Icon
					name={actionNotice.tone === 'danger' ? 'error' : actionNotice.tone === 'warn' ? 'warning' : 'check_circle'}
					size={15}
				/>
				<label class="shell-confirm-title" label={actionNotice.text} xalign={0} hexpand wrap />
				<button
					class="shell-confirm-btn"
					focusable
					aria-label="Dismiss notice"
					onclick={clearBannerNotice}
				>
					<Icon name="close" size={13} />
				</button>
			</box>
		{/if}

		{#if profileCards.length > 0}
			<box class="m3-pane-card" orientation="vertical" spacing={10} hexpand>
				<box spacing={8} valign="center" hexpand>
					<box orientation="vertical" spacing={2} hexpand>
						<label label="Configuration Profiles" xalign={0} class="m3-pref-title" />
						<label
							label="Switch host mode, theme overrides, and module presets atomically."
							xalign={0}
							class="m3-pref-desc"
							wrap
						/>
					</box>
					{#if validActiveProfile}
						<label class="theme-tag accent" label={`Active: ${validActiveProfile}`} />
					{/if}
				</box>

				<box orientation="vertical" spacing={8} hexpand>
					{#each profileRows as pair, rowIdx (rowIdx)}
						<box spacing={8} homogeneous hexpand>
							{#each pair as prof (prof.name)}
								{@const isActive = validActiveProfile === prof.name}
								{@const isBusy = busyId === `profile:${prof.name}`}
								<box
									class={`theme-card${isActive ? ' active' : ''}`}
									orientation="vertical"
									spacing={8}
									hexpand
								>
									<box spacing={10} valign="center" hexpand>
										<box
											class="m3-pref-icon-well"
											width-request={34}
											height-request={34}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<MatIcon name={isActive ? 'verified' : 'tune'} size={17} center />
										</box>
										<box orientation="vertical" spacing={2} hexpand>
											<box spacing={6} valign="center">
												<label class="theme-card-title" label={prof.name} xalign={0} />
												{#if isActive}
													<label class="theme-active-badge" label="Active" />
												{/if}
											</box>
											<label class="theme-card-desc" label={prof.summary} xalign={0} ellipsize="end" />
										</box>
										<button
											class={isActive ? 'm3-recover-btn' : 'shell-confirm-btn primary'}
											valign="center"
											focusable
											disabled={Boolean(busyId) || recoveringAll}
											aria-label={`${isActive ? 'Re-apply' : 'Apply'} profile ${prof.name}`}
											onclick={() => void switchProfile(prof.name)}
										>
											<label label={isBusy ? 'Applying…' : isActive ? 'Re-apply' : 'Apply'} />
										</button>
									</box>
									<adw-wrapbox child-spacing={4} line-spacing={4} hexpand>
										{#each prof.tags as tag, ti (ti)}
											<label class="theme-tag" label={tag} />
										{/each}
									</adw-wrapbox>
								</box>
							{/each}
							{#if pair.length === 1}
								<box hexpand />
							{/if}
						</box>
					{/each}
				</box>
			</box>
		{/if}

		<!-- Module Inspector Card (when inspecting any module) -->
		{#if inspectedModule}
			{@const im = inspectedModule}
			<box class={`m3-pane-card${im.failure ? ' fault' : ''}`} orientation="vertical" spacing={10} hexpand>
				<box spacing={10} valign="center" hexpand>
					<box
						class="m3-pref-icon-well"
						width-request={36}
						height-request={36}
						hexpand={false}
						vexpand={false}
						valign="center"
						halign="center"
					>
						<MatIcon name={im.meta?.icon ?? 'extension'} size={18} center />
					</box>
					<box orientation="vertical" spacing={2} hexpand>
						<box spacing={6} valign="center">
							<label class="m3-pref-title" label={im.meta?.label ?? im.id} xalign={0} />
							<label class="m3-source-pill" label={im.id} />
							{#if im.failure}
								<label class="m3-fault-pill" label="quarantined" />
							{:else if im.running}
								<label
									class="m3-prot-pill"
									label={Number.isFinite(im.startedAt) && im.startedAt > 0
										? `active · ${formatUptime(Date.now() - im.startedAt)}`
										: 'active'}
								/>
							{:else}
								<label class="m3-source-pill" label="disabled" />
							{/if}
							{#if im.isolated}
								<label class="m3-iso-pill" label="isolated" />
							{/if}
							{#if im.protected}
								<label class="m3-prot-pill" label="protected" />
							{/if}
						</box>
						<label
							class="m3-pref-desc"
							label={im.failure ? im.failure.error : (im.meta?.description ?? 'Host module')}
							xalign={0}
							wrap
						/>
					</box>
					{#if im.failure}
						<button
							class="shell-confirm-btn primary"
							focusable
							disabled={Boolean(busyId) || recoveringAll}
							aria-label={`Recover module ${im.id}`}
							onclick={() => void recoverModule(im.id)}
						>
							<label label={busyId === im.id ? 'Recovering…' : 'Recover'} />
						</button>
					{:else}
						{#if im.running && !im.protected}
							<button
								class="shell-confirm-btn"
								focusable
								disabled={Boolean(busyId) || recoveringAll}
								aria-label={`Reload module ${im.id}`}
								onclick={() => void reloadSingleModule(im.id)}
							>
								<label label={busyId === im.id ? 'Reloading…' : 'Reload'} />
							</button>
						{/if}
						{#if !im.protected}
							<button
								class={im.running ? 'shell-confirm-btn' : 'shell-confirm-btn primary'}
								focusable
								disabled={Boolean(busyId) || recoveringAll}
								aria-label={`${im.running ? 'Disable' : 'Enable'} module ${im.id}`}
								onclick={() => void toggleModule(im.id, !im.running)}
							>
								<label label={im.running ? 'Disable' : 'Enable'} />
							</button>
						{/if}
					{/if}
					<button
						class="theme-action-btn"
						focusable
						aria-label="Close inspector"
						onclick={() => (inspectedId = null)}
					>
						<Icon name="close" size={14} />
					</button>
				</box>

				<box spacing={12} hexpand>
					<box orientation="vertical" spacing={4} hexpand>
						<label class="kb-section-title" label="PROVIDES" xalign={0} />
						<label
							class="kb-row-cmd"
							xalign={0}
							wrap
							label={im.provides.length ? im.provides.join(', ') : 'None'}
						/>
					</box>
					<box orientation="vertical" spacing={4} hexpand>
						<label class="kb-section-title" label="REQUIRES" xalign={0} />
						<label
							class="kb-row-cmd"
							xalign={0}
							wrap
							label={im.requires.length ? im.requires.join(', ') : 'None'}
						/>
					</box>
					<box orientation="vertical" spacing={4} hexpand>
						<label class="kb-section-title" label="OPTIONAL" xalign={0} />
						<label
							class="kb-row-cmd"
							xalign={0}
							wrap
							label={im.optional.length ? im.optional.join(', ') : 'None'}
						/>
					</box>
				</box>

				{#if im.failure}
					<label
						class="shell-confirm-msg"
						xalign={0}
						wrap
						label={Number.isFinite(im.failure.failedAt) && im.failure.failedAt > 0
							? `Reason: ${im.failure.reason} · Quarantined at ${new Date(im.failure.failedAt).toLocaleTimeString()}`
							: `Reason: ${im.failure.reason}`}
					/>
				{/if}
			</box>
		{/if}

		<!-- Modules Search, Filter & Grid -->
		<box class="m3-group-section" orientation="vertical" spacing={8} hexpand>
			<box class="m3-mod-filter-bar" orientation="vertical" spacing={8} hexpand>
				<box spacing={8} valign="center" hexpand>
					<searchentry
						class="m3-entry"
						hexpand
						placeholder-text={`Search ${modules.length} modules by name, capability, or description…`}
						text={modQuery}
						aria-label="Filter modules"
						onsearch-changed={(w: any) => {
							modQuery = String(w.get_text?.() ?? '');
						}}
					/>
					{#if modQuery.trim() || modFilter !== 'all'}
						<button
							class="m3-page-reset-btn"
							focusable
							valign="center"
							aria-label="Clear module filter"
							onclick={() => {
								modQuery = '';
								modFilter = 'all';
							}}
						>
							<label label="Clear" />
						</button>
					{/if}
				</box>

				<box class="m3-segmented" spacing={2} valign="center" halign="start">
					{#each [
						{ id: 'all', label: `All (${modules.length})` },
						{ id: 'active', label: `Active (${activeModules.length})` },
						{ id: 'inactive', label: `Off (${inactiveCount})` },
						{ id: 'isolated', label: `Isolated (${isolatedCount})` },
						{ id: 'quarantined', label: `Faults (${failedModules.length})` }
					] as tab (tab.id)}
						<button
							class={`m3-seg-btn${modFilter === tab.id ? ' active' : ''}`}
							focusable
							aria-label={tab.label}
							aria-pressed={modFilter === tab.id}
							onclick={() => {
								modFilter = tab.id as ModuleFilter;
							}}
						>
							<label label={tab.label} />
						</button>
					{/each}
				</box>
			</box>

			{#if filteredModules.length === 0}
				<box class="hero-metric-card" orientation="vertical" spacing={8} halign="fill" hexpand>
					<label
						class="hero-metric-title"
						label={modFilter === 'quarantined' ? 'All Modules Healthy' : 'No Matching Modules'}
						halign="center"
					/>
					<label
						class="hero-metric-sub"
						label={modFilter === 'quarantined'
							? 'Zero quarantined or faulted modules in the current host session.'
							: 'Try clearing the search query or switching filter tabs.'}
						halign="center"
					/>
					{#if modQuery.trim() || modFilter !== 'all'}
						<button
							class="m3-page-reset-btn"
							halign="center"
							focusable
							aria-label="Show all modules"
							onclick={() => {
								modQuery = '';
								modFilter = 'all';
							}}
						>
							<label label="Show All Modules" />
						</button>
					{/if}
				</box>
			{:else}
				<box orientation="vertical" spacing={10} hexpand>
					{#each moduleRows as pair, rowIdx (rowIdx)}
						<box spacing={10} homogeneous hexpand>
							{#each pair as mod (mod.id)}
								{@const isRunning = activeIds.has(mod.id)}
								{@const isInspected = inspectedId === mod.id}
								<box
									class={`mod-grid-card${mod.failure ? ' fault' : ''}${isInspected ? ' inspected' : ''}`}
									orientation="vertical"
									spacing={8}
									hexpand
								>
									<box spacing={10} valign="center" hexpand>
										<box
											class="m3-pref-icon-well"
											width-request={34}
											height-request={34}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<MatIcon name={mod.meta?.icon ?? 'extension'} size={17} center />
										</box>
										<box orientation="vertical" spacing={2} hexpand valign="center">
											<box spacing={6} valign="center">
												<box
													class={`mod-status-dot${mod.failure ? ' fault' : isRunning ? ' running' : ''}`}
													valign="center"
												/>
												<label
													class="mod-card-title"
													label={mod.meta?.label ?? mod.id}
													xalign={0}
													ellipsize="end"
												/>
											</box>
											<label
												class="mod-card-desc"
												label={mod.failure ? mod.failure.error : (mod.meta?.description ?? mod.id)}
												xalign={0}
												ellipsize="end"
											/>
										</box>
										<button
											class={`theme-action-btn${isInspected ? ' active' : ''}`}
											valign="center"
											focusable
											aria-label={`Inspect ${mod.id}`}
											tooltip="Inspect capabilities & lifecycle actions"
											onclick={() => (inspectedId = isInspected ? null : mod.id)}
										>
											<Icon name="info" size={14} />
										</button>
										{#if mod.failure}
											<button
												class="m3-recover-btn"
												valign="center"
												focusable
												sensitive={busyId !== mod.id && !recoveringAll}
												aria-label={`Recover module ${mod.id}`}
												onclick={() => void recoverModule(mod.id)}
											>
												<label label={busyId === mod.id ? '…' : 'Recover'} />
											</button>
										{:else}
											<switch
												active={isRunning}
												valign="center"
												sensitive={busyId !== mod.id && !recoveringAll && !mod.protected}
												aria-label={`Toggle ${mod.meta?.label ?? mod.id}`}
												onstate-set={(w: any, next: boolean) => {
													if (next !== isRunning) {
														void toggleModule(mod.id, Boolean(next), w);
													}
													return false;
												}}
											/>
										{/if}
									</box>
									<box spacing={5} valign="center">
										<label label={mod.id} class="m3-source-pill" />
										{#if mod.failure}
											<label label="quarantined" class="m3-fault-pill" />
										{:else if isRunning}
											<label label="active" class="theme-tag accent" />
										{:else}
											<label label="disabled" class="theme-tag" />
										{/if}
										{#if mod.isolated}
											<label label="isolated" class="m3-iso-pill" />
										{/if}
										{#if mod.protected}
											<label label="protected" class="m3-prot-pill" />
										{/if}
									</box>
								</box>
							{/each}
							{#if pair.length === 1}
								<box hexpand />
							{/if}
						</box>
					{/each}
				</box>
			{/if}
		</box>
	</box>
{:else}
	<box orientation="vertical" spacing={16} hexpand>
		{#if actionNotice}
			<box class={`shell-confirm-banner tone-${actionNotice.tone}`} spacing={8} valign="center" hexpand>
				<Icon
					name={actionNotice.tone === 'danger' ? 'error' : actionNotice.tone === 'warn' ? 'warning' : 'check_circle'}
					size={15}
				/>
				<label class="shell-confirm-title" label={actionNotice.text} xalign={0} hexpand wrap />
				<button
					class="shell-confirm-btn"
					focusable
					aria-label="Dismiss notice"
					onclick={clearBannerNotice}
				>
					<Icon name="close" size={13} />
				</button>
			</box>
		{/if}

		<!-- OS & Hardware Hero Summary Card -->
		<box class="hero-metric-card" orientation="vertical" spacing={12} hexpand>
			<box spacing={12} valign="center" hexpand>
				<box
					class="m3-cat-badge-lg m3-cat-blue"
					width-request={46}
					height-request={46}
					hexpand={false}
					vexpand={false}
					valign="center"
					halign="center"
				>
					<MatIcon name="laptop_mac" size={22} center />
				</box>
				<box orientation="vertical" spacing={3} hexpand>
					<box spacing={8} valign="center">
						<label class="hero-metric-title" label={systemSpecs.deviceModel} xalign={0} ellipsize="end" />
						<label class="m3-source-pill" label={systemSpecs.hostname} />
						{#if systemSpecs.shellVersion}
							<label class="theme-tag accent" label={`Sauce ${systemSpecs.shellVersion}`} />
						{/if}
					</box>
					<label
						class="hero-metric-sub"
						label={`${systemSpecs.os}  ·  Kernel ${systemSpecs.kernel}`}
						xalign={0}
						wrap
					/>
					<box spacing={6} valign="center">
						<label class="theme-tag" label={systemSpecs.cpuShort} />
						<label class="theme-tag" label={systemSpecs.memory} />
						{#if themeSnap}
							<label
								class="theme-tag accent"
								label={`${themeSnap.label} · ${themeSnap.isLight ? 'Light' : 'Dark'}`}
							/>
						{/if}
					</box>
				</box>
				<box spacing={6} valign="center">
					<button
						class="m3-page-reset-btn"
						focusable
						aria-label="Copy system specifications"
						onclick={copySystemSpecs}
					>
						<box spacing={5} valign="center">
							<MatIcon name={copiedAction === 'specs' ? 'check' : 'content_copy'} size={14} />
							<label label={copiedAction === 'specs' ? 'Copied' : 'Copy Specs'} />
						</box>
					</button>
					<button
						class="shell-confirm-btn primary"
						focusable
						disabled={doctorBusy}
						aria-label="Run host health check"
						onclick={() => void runHealthCheck()}
					>
						<box spacing={5} valign="center">
							<MatIcon name="health_and_safety" size={14} />
							<label label={doctorBusy ? 'Checking…' : 'Run Check'} />
						</box>
					</button>
				</box>
			</box>
		</box>

		<!-- Runtime Telemetry Cards -->
		<box spacing={10} homogeneous hexpand>
			<box class="m3-stat-card" orientation="vertical" spacing={4} hexpand>
				<label label={String(status.moduleCount)} xalign={0} class="m3-stat-num" />
				<label label="Active Modules" xalign={0} class="m3-stat-label" />
			</box>
			<box class="m3-stat-card" orientation="vertical" spacing={4} hexpand>
				<label label={String(status.capabilityCount)} xalign={0} class="m3-stat-num" />
				<label label="Capabilities" xalign={0} class="m3-stat-label" />
			</box>
			<box class="m3-stat-card" orientation="vertical" spacing={4} hexpand>
				<label label={formatUptime(status.uptimeMs)} xalign={0} class="m3-stat-num" />
				<label label="Session Uptime" xalign={0} class="m3-stat-label" />
			</box>
			<box class="m3-stat-card" orientation="vertical" spacing={4} hexpand>
				<label
					label={doctorReport
						? `${doctorReport.summary.ok}/${doctorReport.checks.length}`
						: String(status.quarantinedCount)}
					xalign={0}
					class="m3-stat-num"
				/>
				<label
					label={doctorReport ? 'Health Checks OK' : 'Quarantined'}
					xalign={0}
					class="m3-stat-label"
				/>
			</box>
		</box>

		<!-- Detailed Hardware & OS Breakdown -->
		<adw-preferencesgroup title="Hardware & Environment" description="System platform, memory, and Wayland session">
			{#each [
				{ icon: 'memory', label: 'Processor', value: systemSpecs.cpu },
				{ icon: 'sd_storage', label: 'Memory', value: systemSpecs.memory },
				{ icon: 'desktop_windows', label: 'Session & Compositor', value: systemSpecs.desktop },
				{ icon: 'terminal', label: 'Kernel', value: systemSpecs.kernel }
			] as row (row.label)}
				<adw-actionrow title={row.label} subtitle={row.value}>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						valign="center"
						halign="center"
						width-request={32}
						height-request={32}
					>
						<MatIcon name={row.icon} size={16} center />
					</box>
				</adw-actionrow>
			{/each}
		</adw-preferencesgroup>

		<!-- Live Host Health Check Breakdown -->
		<box class="m3-pane-card" orientation="vertical" spacing={12} hexpand>
			<box spacing={10} valign="center" hexpand>
				<MatIcon
					name={doctorError
						? 'error'
						: !doctorReport
							? 'hourglass_top'
							: doctorReport.summary.fail > 0
								? 'error'
								: doctorReport.summary.warn > 0
									? 'warning'
									: 'verified'}
					size={20}
					class={doctorError || (doctorReport && doctorReport.summary.fail > 0)
						? 'shell-danger-icon'
						: doctorReport && doctorReport.summary.warn > 0
							? 'shell-warn-icon'
							: 'shell-good-icon'}
				/>
				<box orientation="vertical" spacing={2} hexpand>
					<label
						class="hero-metric-title"
						label={doctorError
							? 'Diagnostics Failed'
							: !doctorReport
								? 'Running Live Host Checks…'
								: doctorReport.summary.fail === 0 && doctorReport.summary.warn === 0
									? `All ${doctorReport.checks.length} System Checks Passing`
									: `${doctorReport.summary.fail} Failure${doctorReport.summary.fail === 1 ? '' : 's'} · ${doctorReport.summary.warn} Warning${doctorReport.summary.warn === 1 ? '' : 's'}`}
						xalign={0}
					/>
					<label
						class="hero-metric-sub"
						label={doctorError
							? doctorError
							: doctorReport
								? `${Number.isFinite(doctorReport.timestamp) ? `Checked ${new Date(doctorReport.timestamp).toLocaleTimeString()}` : 'Checked'} · ${doctorReport.summary.ok} ok, ${doctorReport.summary.warn} warn, ${doctorReport.summary.fail} fail, ${doctorReport.summary.info} info`
								: 'Probing environment, native libraries, security permissions, D-Bus daemons, and active modules'}
						xalign={0}
						wrap
					/>
				</box>
				{#if doctorReport}
					<button
						class="m3-page-reset-btn"
						focusable
						aria-label="Copy diagnostics report"
						onclick={copyDiagnosticsReport}
					>
						<box spacing={5} valign="center">
							<MatIcon name={copiedAction === 'report' ? 'check' : 'content_copy'} size={14} />
							<label label={copiedAction === 'report' ? 'Copied' : 'Copy Report'} />
						</box>
					</button>
				{/if}
				<button
					class="m3-seg-btn"
					focusable
					disabled={doctorBusy}
					aria-label="Re-run health check"
					onclick={() => void runHealthCheck()}
				>
					<label label={doctorBusy ? 'Checking…' : 'Re-run'} />
				</button>
			</box>

			{#if doctorReport}
				{#if doctorReport.binaries?.missing && doctorReport.binaries.missing.length > 0}
					<box class="shell-confirm-banner tone-warn" spacing={8} valign="center" hexpand>
						<Icon name="build" size={15} />
						<label
							class="shell-confirm-msg"
							xalign={0}
							hexpand
							wrap
							label={`Missing declared binaries: ${doctorReport.binaries.missing.join(', ')}`}
						/>
					</box>
				{/if}

				<box orientation="vertical" spacing={8} hexpand>
					<box spacing={8} valign="center" hexpand>
						<searchentry
							class="m3-entry"
							hexpand
							placeholder-text="Filter checks by name, message, or hint…"
							text={healthQuery}
							aria-label="Filter health checks"
							onsearch-changed={(w: any) => {
								healthQuery = String(w.get_text?.() ?? '');
							}}
						/>
						{#if healthQuery.trim() || healthStatusFilter !== 'all' || healthCatFilter !== 'all'}
							<button
								class="m3-page-reset-btn"
								focusable
								aria-label="Reset health check filters"
								onclick={() => {
									healthQuery = '';
									healthStatusFilter = 'all';
									healthCatFilter = 'all';
								}}
							>
								<label label="Reset" />
							</button>
						{/if}
					</box>

					<!-- Status filters -->
					<box class="m3-segmented" spacing={2} valign="center" halign="start">
						{#each [
							{ id: 'all', label: `All (${doctorReport.checks.length})` },
							{ id: 'issues', label: `Issues (${doctorReport.summary.fail + doctorReport.summary.warn})` },
							{ id: 'fail', label: `Fail (${doctorReport.summary.fail})` },
							{ id: 'warn', label: `Warn (${doctorReport.summary.warn})` },
							{ id: 'ok', label: `OK (${doctorReport.summary.ok})` },
							{ id: 'info', label: `Info (${doctorReport.summary.info})` }
						] as st (st.id)}
							<button
								class={`m3-seg-btn${healthStatusFilter === st.id ? ' active' : ''}`}
								focusable
								aria-label={st.label}
								aria-pressed={healthStatusFilter === st.id}
								onclick={() => (healthStatusFilter = st.id as HealthFilter)}
							>
								<label label={st.label} />
							</button>
						{/each}
					</box>

					<!-- Category filters -->
					{#if presentDoctorCategories.length > 1}
						<adw-wrapbox child-spacing={4} line-spacing={4} hexpand>
							<button
								class={`theme-chip-btn${healthCatFilter === 'all' ? ' active' : ''}`}
								focusable
								aria-label="Show all check categories"
								aria-pressed={healthCatFilter === 'all'}
								onclick={() => (healthCatFilter = 'all')}
							>
								<label label="All Categories" />
							</button>
							{#each presentDoctorCategories as cat (cat)}
								<button
									class={`theme-chip-btn${healthCatFilter === cat ? ' active' : ''}`}
									focusable
									aria-label={`Filter checks by ${CATEGORY_LABELS[cat]}`}
									aria-pressed={healthCatFilter === cat}
									onclick={() => (healthCatFilter = cat)}
								>
									<label label={CATEGORY_LABELS[cat]} />
								</button>
							{/each}
						</adw-wrapbox>
					{/if}
				</box>

				{#if filteredChecks.length === 0}
					<box class="theme-empty-card" orientation="vertical" spacing={4} hexpand>
						<label class="theme-empty-title" label="No checks match the active filters" xalign={0} />
						<label
							class="theme-empty-desc"
							label="Clear the search or switch back to All checks."
							xalign={0}
						/>
					</box>
				{:else}
					<box orientation="vertical" spacing={6} hexpand>
						{#each filteredChecks as chk (chk.id)}
							{@const meta = STATUS_META[chk.status]}
							{@const modId = extractModuleFromCheck(chk)}
							{@const modFault = modId ? failedById.get(modId) : null}
							{@const modActive = modId ? activeIds.has(modId) : false}
							<box
								class={`shell-confirm-banner${chk.status === 'fail' ? ' tone-danger' : chk.status === 'warn' ? ' tone-warn' : ''}`}
								orientation="vertical"
								spacing={5}
								hexpand
							>
								<box spacing={8} valign="center" hexpand>
									<MatIcon name={meta.icon} size={16} class={meta.iconClass} />
									<box orientation="vertical" spacing={2} hexpand>
										<box spacing={6} valign="center">
											<label class="shell-confirm-title" label={chk.name} xalign={0} />
											<label class="theme-tag" label={CATEGORY_LABELS[chk.category]} />
											<label
												class={chk.status === 'fail'
													? 'm3-fault-pill'
													: chk.status === 'ok'
														? 'm3-prot-pill'
														: 'm3-source-pill'}
												label={meta.label}
											/>
										</box>
										<label class="shell-confirm-msg" label={chk.message} xalign={0} wrap />
									</box>
									<box spacing={6} valign="center">
										{#if modId && modFault}
											<button
												class="m3-recover-btn"
												focusable
												sensitive={busyId !== modId && !recoveringAll}
												aria-label={`Recover module ${modId}`}
												onclick={() => void recoverModule(modId)}
											>
												<label label={busyId === modId ? '…' : 'Recover'} />
											</button>
										{:else if modId && modActive && !host.isModuleProtected(modId)}
											<button
												class="shell-confirm-btn"
												focusable
												disabled={Boolean(busyId) || recoveringAll}
												aria-label={`Reload module ${modId}`}
												onclick={() => void reloadSingleModule(modId)}
											>
												<label label="Reload" />
											</button>
										{/if}
										{#if modId}
											<button
												class="shell-confirm-btn"
												focusable
												aria-label={`Inspect module ${modId}`}
												onclick={() => openModuleInInspector(modId)}
											>
												<label label="Inspect" />
											</button>
										{/if}
										{#if chk.hint}
											<button
												class="shell-confirm-btn"
												focusable
												aria-label={`Copy hint for ${chk.name}`}
												onclick={() => markCopied(`hint:${chk.id}`, chk.hint!)}
											>
												<label label={copiedAction === `hint:${chk.id}` ? 'Copied' : 'Copy Hint'} />
											</button>
										{/if}
									</box>
								</box>
								{#if chk.detail}
									<label class="kb-row-cmd" label={chk.detail} xalign={0} wrap />
								{/if}
								{#if chk.hint}
									<label class="theme-card-desc" label={`Tip: ${chk.hint}`} xalign={0} wrap />
								{/if}
							</box>
						{/each}
					</box>
				{/if}
			{/if}
		</box>

		<ModuleGraphCanvas {host} {revision} oninspect={openModuleInInspector} />

		{#if niriDoctor || niriError}
			<box class="hero-metric-card" orientation="vertical" spacing={10} hexpand>
				<box spacing={10} valign="center" hexpand>
					<MatIcon
						name={niriError ? 'error' : niriDoctor?.ok ? 'verified' : 'warning'}
						size={20}
						class={niriError ? 'shell-danger-icon' : niriDoctor?.ok ? 'shell-good-icon' : 'shell-warn-icon'}
					/>
					<box orientation="vertical" spacing={1} hexpand>
						<label class="hero-metric-title" label="Niri Config Health (niri-cfg)" xalign={0} />
						<label
							class="hero-metric-sub"
							label={niriError
								? niriError
								: niriDoctor
									? `${niriDoctor.filesChecked} file(s) · niri validate: ${niriDoctor.niriValidateOk ? 'OK' : 'Failed'} · ${niriDoctor.issues.length} issue(s)`
									: 'Checking Niri configuration…'}
							xalign={0}
							wrap
						/>
					</box>
					<button
						class="m3-seg-btn"
						valign="center"
						focusable
						disabled={niriBusy}
						aria-label="Re-check Niri config health"
						onclick={() => void refreshNiriHealth(true)}
					>
						<label label={niriBusy ? 'Checking…' : 'Re-check'} />
					</button>
				</box>

				{#if niriError}
					<box class="shell-confirm-banner tone-danger" spacing={8} valign="center" hexpand>
						<Icon name="error" size={14} />
						<label class="shell-confirm-msg" label={niriError} xalign={0} hexpand wrap />
					</box>
				{/if}

				{#if niriDoctor && niriDoctor.issues.length > 0}
					<box orientation="vertical" spacing={4} hexpand>
						{#each niriDoctor.issues as iss, i (`${iss.code}-${i}`)}
							<box class="shell-confirm-banner tone-warn" spacing={8} valign="center" hexpand>
								<label class="m3-fault-pill" label={iss.severity} />
								<label class="shell-confirm-msg" label={`${iss.code}: ${iss.message}`} xalign={0} hexpand wrap />
							</box>
						{/each}
					</box>
				{/if}

				{#if niriBackups.length > 0}
					<box orientation="vertical" spacing={4} hexpand>
						<label class="kb-section-title" label="RECENT CONFIG BACKUPS" xalign={0} />
						{#each niriBackups as bk (bk.id)}
							<box spacing={8} valign="center" hexpand>
								<label
									class="kb-row-cmd"
									hexpand
									xalign={0}
									ellipsize="end"
									label={`${Number.isFinite(bk.createdUnix) && bk.createdUnix > 0 ? new Date(bk.createdUnix * 1000).toLocaleString() : bk.id} · ${bk.files.length} file(s)`}
								/>
								<button
									class="m3-seg-btn"
									valign="center"
									focusable
									disabled={niriBusy}
									aria-label={`Restore Niri config backup ${bk.id}`}
									onclick={() => void restoreNiriBackup(bk.id)}
								>
									<label label="Restore" />
								</button>
							</box>
						{/each}
					</box>
				{/if}
			</box>
		{/if}

		{#if failedModules.length > 0}
			<adw-preferencesgroup title={`Quarantined Modules (${failedModules.length})`}>
				<button
					type="header-suffix"
					class="m3-recover-btn"
					valign="center"
					focusable
					disabled={recoveringAll || Boolean(busyId)}
					aria-label="Recover all quarantined modules"
					onclick={() => void recoverAllModules()}
				>
					<label label={recoveringAll ? 'Recovering…' : 'Recover All'} />
				</button>
				{#each failedModules as fm (fm.id)}
					<adw-actionrow title={fm.id} subtitle={fm.error}>
						<box type="suffix" spacing={6} valign="center">
							<label label={fm.reason} class="m3-fault-pill" />
							<button
								class="m3-recover-btn"
								valign="center"
								focusable
								sensitive={busyId !== fm.id && !recoveringAll}
								aria-label={`Recover module ${fm.id}`}
								onclick={() => void recoverModule(fm.id)}
							>
								<label label={busyId === fm.id ? '…' : 'Recover'} />
							</button>
						</box>
					</adw-actionrow>
				{/each}
			</adw-preferencesgroup>
		{/if}
	</box>
{/if}
