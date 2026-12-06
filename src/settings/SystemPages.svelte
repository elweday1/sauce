<script lang="ts">
	import { onMount } from 'svelte';
	import { resolveHostProfile, type ShellHost } from '#host';
	import { clipboard, env, paths } from '#sys/desktop';
	import { readTextSync } from '#sys/fs';
	import { exec, which } from '#sys/process';
	import { MatIcon } from '#ui';
	import ModuleGraphCanvas from './ModuleGraphCanvas.svelte';

	let {
		host,
		pageId
	}: {
		host: ShellHost;
		pageId: 'system/modules' | 'system/about';
	} = $props();

	type ModuleFilter = 'all' | 'active' | 'inactive' | 'isolated' | 'quarantined';

	let revision = $state(0);
	let busyId = $state<string | null>(null);
	let activeProfile = $state<string | null>(null);
	let copiedInfo = $state(false);
	let modFilter = $state<ModuleFilter>('all');
	let modQuery = $state('');

	function readTextFile(path: string): string {
		try {
			return readTextSync(path);
		} catch {
			return '';
		}
	}

	const systemSpecs = $derived.by(() => {
		const hostname = env.host || 'linux';
		const osRel = readTextFile('/etc/os-release');
		const prettyOs =
			osRel.match(/^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m)?.[1] ??
			osRel.match(/^PRETTY_NAME=(?:"([^"]+)"|(.+))$/m)?.[2] ??
			'Linux';
		const product = readTextFile('/sys/class/dmi/id/product_name').trim();
		const vendor = readTextFile('/sys/class/dmi/id/sys_vendor').trim();
		const deviceModel = product || vendor || hostname;
		const procVer = readTextFile('/proc/version');
		const kernel = procVer.match(/^Linux version (\S+)/)?.[1] ?? 'Linux';
		const cpuInfo = readTextFile('/proc/cpuinfo');
		const cpuModel = (cpuInfo.match(/^model name\s*:\s*(.+)$/m)?.[1] ?? 'Unknown CPU')
			.replace(/\s+/g, ' ')
			.trim();
		const cpuCores = (cpuInfo.match(/^processor\s*:/gm) ?? []).length;
		const memInfo = readTextFile('/proc/meminfo');
		const memKb = Number(memInfo.match(/^MemTotal:\s+(\d+)/m)?.[1] ?? 0);
		const memGb = memKb > 0 ? `${(memKb / 1024 / 1024).toFixed(1)} GiB` : 'Unknown';
		const desktop = env.get('XDG_CURRENT_DESKTOP') ?? 'Wayland';
		const sessionType = env.get('XDG_SESSION_TYPE') ?? 'wayland';

		return {
			hostname,
			deviceModel,
			os: prettyOs,
			kernel,
			cpu: cpuCores > 0 ? `${cpuModel} (${cpuCores} threads)` : cpuModel,
			memory: memGb,
			desktop: `${desktop} (${sessionType})`
		};
	});

	async function switchProfile(name: string) {
		busyId = `profile:${name}`;
		try {
			const merged = resolveHostProfile(host.config, name);
			await host.applyConfig(merged);
			activeProfile = name;
			revision++;
		} catch (err) {
			console.error(`[settings] Failed to apply profile "${name}":`, err);
		} finally {
			busyId = null;
		}
	}

	function copySystemSpecs() {
		const s = systemSpecs;
		const summary = [
			`Device: ${s.deviceModel} (${s.hostname})`,
			`OS: ${s.os}`,
			`Kernel: ${s.kernel}`,
			`CPU: ${s.cpu}`,
			`Memory: ${s.memory}`,
			`Session: ${s.desktop}`,
			`Sauce Modules: ${status.moduleCount} active (${status.capabilityCount} capabilities)`
		].join('\n');
		clipboard.writeText(summary);
		copiedInfo = true;
		setTimeout(() => (copiedInfo = false), 2000);
	}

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

	let niriDoctor = $state<NiriDoctorReport | null>(null);
	let niriBackups = $state<NiriBackupItem[]>([]);
	let niriBusy = $state(false);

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

	async function refreshNiriHealth(): Promise<void> {
		const bin = findNiriCfg();
		if (!bin) return;
		niriBusy = true;
		try {
			const [docRes, bkRes] = await Promise.all([
				exec([bin, 'doctor', '--json']).catch(() => null),
				exec([bin, 'backups', 'list']).catch(() => null)
			]);
			if (docRes?.ok && docRes.stdout.trim()) {
				niriDoctor = JSON.parse(docRes.stdout) as NiriDoctorReport;
			}
			if (bkRes?.ok && bkRes.stdout.trim()) {
				niriBackups = (JSON.parse(bkRes.stdout) as NiriBackupItem[]).slice(0, 5);
			}
		} catch {
			// ignore
		} finally {
			niriBusy = false;
		}
	}

	async function restoreNiriBackup(id: string): Promise<void> {
		const bin = findNiriCfg();
		if (!bin) return;
		niriBusy = true;
		try {
			const res = await exec([bin, 'backups', 'restore', id]);
			if (!res.ok) throw new Error(res.stderr || `exit ${res.code}`);
			host.emit('compositor:refresh-config', {});
			host.emit('toast', {
				id: 'niri-backup-restored',
				kind: 'feedback',
				level: 'success',
				icon: 'history',
				title: 'Niri Config Restored',
				body: `Restored backup ${id}`,
				durationMs: 2800
			});
			await refreshNiriHealth();
		} catch {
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

	onMount(() => {
		if (pageId === 'system/about') {
			void refreshNiriHealth();
		}
		const unsubs = [
			host.on('host:module-enabled', () => {
				revision++;
			}),
			host.on('host:module-disabled', () => {
				revision++;
			}),
			host.on('host:module-reloaded', () => {
				revision++;
			}),
			host.on('host:module-quarantined', () => {
				revision++;
			}),
			host.on('host:config-applied', () => {
				revision++;
			})
		];
		return () => {
			for (const u of unsubs) u();
		};
	});

	const activeModules = $derived.by(() => {
		void revision;
		return host.getActiveModules();
	});
	const activeById = $derived(new Map(activeModules.map((m) => [m.id, m])));
	const failedModules = $derived.by(() => {
		void revision;
		return host.getFailedModules();
	});
	const failedById = $derived(new Map(failedModules.map((f) => [f.id, f])));

	const modules = $derived.by(() => {
		void revision;
		const ids = new Set<string>([...host.loader.listRegisteredModules(), ...activeById.keys()]);
		return [...ids].sort().map((id) => {
			const handle = activeById.get(id);
			const manifest = host.loader.getManifest(id);
			const isolation = handle?.def.process?.isolation ?? manifest?.process?.isolation ?? 'shared';
			const failure = failedById.get(id) ?? null;
			return {
				id,
				running: Boolean(handle),
				protected: host.isModuleProtected(id),
				isolated: isolation === 'isolated',
				failure,
				meta: handle?.def.meta ?? manifest?.meta
			};
		});
	});

	const filteredModules = $derived.by(() => {
		const q = modQuery.trim().toLowerCase();
		return modules.filter((m) => {
			if (modFilter === 'active' && !m.running) return false;
			if (modFilter === 'inactive' && (m.running || m.failure)) return false;
			if (modFilter === 'isolated' && !m.isolated) return false;
			if (modFilter === 'quarantined' && !m.failure) return false;
			if (q) {
				const hay = `${m.id} ${m.meta?.label ?? ''} ${m.meta?.description ?? ''}`.toLowerCase();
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

	const activeIds = $derived(new Set(activeModules.map((m) => m.id)));
	const profiles = $derived.by(() => {
		void revision;
		return Object.keys(host.config.profiles ?? {}).sort();
	});
	const status = $derived.by(() => {
		void revision;
		return {
			moduleCount: activeModules.length,
			capabilityCount: host.registry.listCapabilities().length,
			uptimeMs: activeModules.reduce((max, m) => Math.max(max, Date.now() - m.startedAt), 0),
			quarantinedCount: failedModules.length
		};
	});

	function formatUptime(ms: number): string {
		const s = Math.max(0, Math.round(ms / 1000));
		if (s < 60) return `${s}s`;
		const m = Math.floor(s / 60);
		if (m < 60) return `${m}m ${s % 60}s`;
		const h = Math.floor(m / 60);
		return `${h}h ${m % 60}m`;
	}

	async function toggleModule(id: string, nextEnabled: boolean) {
		busyId = id;
		try {
			if (nextEnabled) {
				await host.enableModule(id);
			} else {
				await host.disableModule(id);
			}
			revision++;
		} catch (err) {
			console.error(`[settings] Failed to toggle module "${id}":`, err);
		} finally {
			busyId = null;
		}
	}

	async function recoverModule(id: string) {
		busyId = id;
		try {
			await host.enableModule(id);
			revision++;
		} catch (err) {
			console.error(`[settings] Failed to recover module "${id}":`, err);
		} finally {
			busyId = null;
		}
	}

	async function recoverAllModules() {
		for (const fm of failedModules) {
			await recoverModule(fm.id);
		}
	}
</script>

{#if pageId === 'system/modules'}
	<box orientation="vertical" spacing={16}>
		<adw-banner
			revealed={failedModules.length > 0}
			title={`${failedModules.length} module${failedModules.length === 1 ? '' : 's'} quarantined after a runtime fault`}
			button-label="Recover All"
			onbutton-clicked={() => void recoverAllModules()}
		/>

		{#if profiles.length > 0}
			<adw-preferencesgroup title="Profiles" description="Switch between named configuration profiles">
				{#each profiles as prof (prof)}
					<adw-actionrow
						title={prof}
						subtitle={activeProfile === prof ? 'Currently active profile' : 'Owned-settings profile override'}
					>
						<box
							type="prefix"
							class="m3-pref-icon-well"
							hexpand={false}
							vexpand={false}
							valign="center"
							halign="center"
							width-request={34}
							height-request={34}
						>
							<MatIcon name="tune" size={17} center />
						</box>
						<button
							type="suffix"
							class="m3-recover-btn"
							valign="center"
							focusable
							sensitive={busyId !== `profile:${prof}`}
							onclick={() => void switchProfile(prof)}
						>
							<label label={activeProfile === prof ? 'Re-apply' : 'Apply'} />
						</button>
					</adw-actionrow>
				{/each}
			</adw-preferencesgroup>
		{/if}

		<box class="m3-group-section" orientation="vertical" spacing={8}>
			<box class="m3-mod-filter-bar" orientation="vertical" spacing={8} hexpand>
				<searchentry
					class="m3-entry"
					hexpand
					placeholder="Filter modules by name or description…"
					text={modQuery}
					aria-label="Filter modules"
					onsearch-changed={(w: any) => {
						modQuery = String(w.get_text?.() ?? '');
					}}
				/>
				<box class="m3-segmented" spacing={2} valign="center" halign="start">
					{#each [
						{ id: 'all', label: `All (${modules.length})` },
						{ id: 'active', label: `Active (${activeModules.length})` },
						{ id: 'inactive', label: 'Off' },
						{ id: 'isolated', label: 'Isolated' },
						{ id: 'quarantined', label: `Faults (${failedModules.length})` }
					] as tab (tab.id)}
						<button
							class={`m3-seg-btn${modFilter === tab.id ? ' active' : ''}`}
							focusable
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
				<box class="hero-metric-card" orientation="vertical" spacing={8} halign="fill">
					<label class="hero-metric-title" label="No Matching Modules" halign="center" />
					<label
						class="hero-metric-sub"
						label="Try clearing the search query or switching filter tabs."
						halign="center"
					/>
				</box>
			{:else}
				<box orientation="vertical" spacing={10} hexpand>
					{#each moduleRows as pair, rowIdx (rowIdx)}
						<box spacing={10} homogeneous hexpand>
							{#each pair as mod (mod.id)}
								{@const isRunning = activeIds.has(mod.id)}
								<box
									class={`mod-grid-card${mod.failure ? ' fault' : ''}`}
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
										{#if mod.failure}
											<button
												class="m3-recover-btn"
												valign="center"
												focusable
												sensitive={busyId !== mod.id}
												onclick={() => void recoverModule(mod.id)}
											>
												<label label="Recover" />
											</button>
										{:else}
											<switch
												active={isRunning}
												valign="center"
												sensitive={busyId !== mod.id && !mod.protected}
												onstate-set={(_w: any, next: boolean) => {
													if (next !== isRunning) {
														void toggleModule(mod.id, Boolean(next));
													}
													return false;
												}}
											/>
										{/if}
									</box>
									<box spacing={6} valign="center">
										<label label={mod.id} class="m3-source-pill" />
										{#if mod.isolated}
											<label label="isolated" class="m3-iso-pill" />
										{/if}
										{#if mod.protected}
											<label label="protected" class="m3-prot-pill" />
										{/if}
										{#if mod.failure}
											<label label="quarantined" class="m3-fault-pill" />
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
	<box orientation="vertical" spacing={16}>
		<adw-preferencesgroup title="About This Device" description="Hardware & operating system identity">
			<button
				type="header-suffix"
				class="m3-page-reset-btn"
				focusable
				valign="center"
				onclick={copySystemSpecs}
			>
				<box spacing={5} valign="center">
					<MatIcon name={copiedInfo ? 'check' : 'content_copy'} size={14} />
					<label label={copiedInfo ? 'Copied' : 'Copy Specs'} />
				</box>
			</button>
			{#each [
				{ icon: 'laptop_mac', label: 'Device', value: `${systemSpecs.deviceModel} (${systemSpecs.hostname})` },
				{ icon: 'deployed_code', label: 'Operating System', value: systemSpecs.os },
				{ icon: 'terminal', label: 'Kernel', value: systemSpecs.kernel },
				{ icon: 'memory', label: 'Processor', value: systemSpecs.cpu },
				{ icon: 'sd_storage', label: 'Memory', value: systemSpecs.memory },
				{ icon: 'desktop_windows', label: 'Session & Compositor', value: systemSpecs.desktop }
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
				<label label={String(status.quarantinedCount)} xalign={0} class="m3-stat-num" />
				<label label="Quarantined" xalign={0} class="m3-stat-label" />
			</box>
		</box>

		<ModuleGraphCanvas {host} {revision} />

		{#if niriDoctor}
			<box class="hero-metric-card" orientation="vertical" spacing={10} hexpand>
				<box spacing={10} valign="center" hexpand>
					<MatIcon
						name={niriDoctor.ok ? 'verified' : 'warning'}
						size={20}
						class={niriDoctor.ok ? 'shell-good-icon' : 'shell-warn-icon'}
					/>
					<box orientation="vertical" spacing={1} hexpand>
						<label class="hero-metric-title" label="Niri Config Health (niri-cfg)" xalign={0} />
						<label
							class="hero-metric-sub"
							label={`${niriDoctor.filesChecked} file(s) · niri validate: ${niriDoctor.niriValidateOk ? 'OK' : 'Failed'} · ${niriDoctor.issues.length} issue(s)`}
							xalign={0}
						/>
					</box>
					<button
						class="m3-seg-btn"
						valign="center"
						focusable
						sensitive={!niriBusy}
						onclick={() => void refreshNiriHealth()}
					>
						<label label="Re-check" />
					</button>
				</box>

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
									label={`${new Date(bk.createdUnix * 1000).toLocaleString()} · ${bk.files.length} file(s)`}
								/>
								<button
									class="m3-seg-btn"
									valign="center"
									focusable
									sensitive={!niriBusy}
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
				{#each failedModules as fm (fm.id)}
					<adw-actionrow title={fm.id} subtitle={fm.error}>
						<box type="suffix" spacing={6} valign="center">
							<label label={fm.reason} class="m3-fault-pill" />
							<button
								class="m3-recover-btn"
								valign="center"
								focusable
								sensitive={busyId !== fm.id}
								onclick={() => void recoverModule(fm.id)}
							>
								<label label="Recover" />
							</button>
						</box>
					</adw-actionrow>
				{/each}
			</adw-preferencesgroup>
		{/if}
	</box>
{/if}
