/**
 * Software Depot Engine (`src/modules/software-depot/depot-engine.svelte.ts`).
 *
 * Inspired by Dux Software Depot:
 * - Multi-backend async update checker: DNF5/DNF (system), Flatpak (apps), fwupdmgr (firmware).
 * - Flathub app search & 1-click install.
 * - Live line-by-line streamed action log via `#sys/process` (ZERO terminal forks!).
 * - Emits a retained `activity` handle in the clock pill while busy, chaining into a `toast` on completion.
 */

import { hasBinary, type EventEmitter, type EventHandle, type ModuleContext } from '#host';
import { exec, spawn, type ChildProcess } from '#sys/process';

export type DepotSource = 'system' | 'flatpak' | 'firmware';

export interface DepotUpdateItem {
	readonly id: string;
	readonly name: string;
	readonly version: string;
	readonly description: string;
	readonly source: DepotSource;
}

export interface DepotSearchResult {
	readonly appId: string;
	readonly name: string;
	readonly description: string;
	readonly version: string;
}

export interface DepotLogEntry {
	readonly id: number;
	readonly time: string;
	readonly text: string;
	readonly tone: 'info' | 'good' | 'error';
}

const CHECK_INTERVAL_MS = 60 * 60 * 1000; // 1 hour
const MAX_LOG_ENTRIES = 120;
const ACTIVITY_EMIT_MIN_INTERVAL_MS = 150;

function formatClockNow(): string {
	const d = new Date();
	return [d.getHours(), d.getMinutes(), d.getSeconds()]
		.map((n) => String(n).padStart(2, '0'))
		.join(':');
}

async function runSubprocessCapture(argv: string[]): Promise<{ exitCode: number; stdout: string }> {
	try {
		const res = await exec(argv, { isolate: 'background' });
		return { exitCode: res.code, stdout: res.stdout };
	} catch {
		return { exitCode: -1, stdout: '' };
	}
}

class SoftwareDepotEngine {
	ctx = $state.raw<ModuleContext | null>(null);
	checking = $state(false);
	busy = $state(false);
	busyLabel = $state('');
	lastCheckedMs = $state<number | null>(null);

	updates = $state.raw<DepotUpdateItem[]>([]);
	searchResults = $state.raw<DepotSearchResult[]>([]);
	searching = $state(false);
	lastSearchQuery = $state('');
	logs = $state.raw<DepotLogEntry[]>([]);

	readonly totalCount = $derived(this.updates.length);
	readonly systemCount = $derived(this.updates.filter((u) => u.source === 'system').length);
	readonly flatpakCount = $derived(this.updates.filter((u) => u.source === 'flatpak').length);
	readonly firmwareCount = $derived(this.updates.filter((u) => u.source === 'firmware').length);

	get hasDnf(): boolean {
		return hasBinary('dnf5') || hasBinary('dnf');
	}

	get hasFlatpak(): boolean {
		return hasBinary('flatpak');
	}

	get hasFirmware(): boolean {
		return hasBinary('fwupdmgr');
	}

	get hasAnyBackend(): boolean {
		return this.hasDnf || this.hasFlatpak || this.hasFirmware;
	}

	#emitActivity: EventEmitter | null = null;
	#emitToast: EventEmitter | null = null;
	#initialTimer: ReturnType<typeof setTimeout> | null = null;
	#intervalTimer: ReturnType<typeof setInterval> | null = null;
	#activeProc: ChildProcess | null = null;
	#unsubs: Array<() => void> = [];
	#pendingBackgroundRefresh = false;
	#cancelled = false;
	#searchSeq = 0;
	#logSeq = 0;

	#shouldSkipAutoRefresh(): boolean {
		const sess = this.ctx?.useOptional<{ locked?: boolean; dpmsOff?: boolean; suspended?: boolean }>(
			'session'
		);
		if (sess?.locked || sess?.dpmsOff || sess?.suspended) return true;
		const net = this.ctx?.useOptional<{
			online?: boolean;
			wifi?: { metered?: boolean } | null;
			ethernet?: { metered?: boolean } | null;
		}>('network');
		if (net && (net.online === false || net.wifi?.metered || net.ethernet?.metered)) return true;
		return false;
	}

	#runBackgroundRefresh(): void {
		if (this.#shouldSkipAutoRefresh()) {
			this.#pendingBackgroundRefresh = true;
			return;
		}
		this.#pendingBackgroundRefresh = false;
		void this.refresh(false);
	}

	start(ctx: ModuleContext): () => void {
		if (this.#initialTimer !== null) clearTimeout(this.#initialTimer);
		if (this.#intervalTimer !== null) clearInterval(this.#intervalTimer);
		this.#initialTimer = null;
		this.#intervalTimer = null;
		for (const u of this.#unsubs) {
			try {
				u();
			} catch {
				// ignore
			}
		}
		this.#unsubs = [];
		this.#pendingBackgroundRefresh = false;

		this.ctx = ctx;
		this.#emitActivity =
			ctx.register?.('activity', {
				id: 'software-depot',
				label: 'Software Depot',
				icon: 'deployed_code_update',
				retain: true,
				singleton: true
			}) ?? null;
		this.#emitToast =
			ctx.register?.('toast', {
				id: 'software-depot-toast',
				label: 'Software Depot',
				icon: 'deployed_code_update',
				singleton: true
			}) ?? null;

		if (typeof ctx.on === 'function') {
			const onWake = () => {
				if (this.#pendingBackgroundRefresh && !this.#shouldSkipAutoRefresh()) {
					this.#pendingBackgroundRefresh = false;
					void this.refresh(false);
				}
			};
			this.#unsubs.push(
				ctx.on('session:unlocked', onWake),
				ctx.on('session:resume', onWake),
				ctx.on('session:idle-resumed', onWake)
			);
		}

		this.#initialTimer = setTimeout(() => {
			this.#initialTimer = null;
			this.#runBackgroundRefresh();
		}, 22_000);
		this.#intervalTimer = setInterval(() => {
			this.#runBackgroundRefresh();
		}, CHECK_INTERVAL_MS);

		return () => {
			if (this.#initialTimer !== null) clearTimeout(this.#initialTimer);
			if (this.#intervalTimer !== null) clearInterval(this.#intervalTimer);
			this.#initialTimer = null;
			this.#intervalTimer = null;
			this.#pendingBackgroundRefresh = false;
			this.#searchSeq++;
			for (const u of this.#unsubs) {
				try {
					u();
				} catch {
					// ignore
				}
			}
			this.#unsubs = [];
			this.cancelActiveTask();
			this.#emitActivity = null;
			this.#emitToast = null;
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	#pushLog(text: string, tone: DepotLogEntry['tone'] = 'info'): void {
		const clean = text.trim();
		if (!clean) return;
		const entry: DepotLogEntry = {
			id: ++this.#logSeq,
			time: formatClockNow(),
			text: clean,
			tone
		};
		this.logs = [...this.logs.slice(-(MAX_LOG_ENTRIES - 1)), entry];
	}

	clearLogs(): void {
		this.logs = [];
	}

	cancelActiveTask(): void {
		if (this.#activeProc) {
			this.#cancelled = true;
			this.#pushLog('Task cancelled by user.');
			try {
				this.#activeProc.kill('SIGKILL');
			} catch {
				// ignore
			}
			this.#activeProc = null;
		}
	}

	async refresh(announceIfUpToDate = false): Promise<number> {
		if (this.checking) return this.updates.length;
		this.checking = true;
		try {
			const [sys, fp, fw] = await Promise.all([
				this.#checkDnf(),
				this.#checkFlatpak(),
				this.#checkFirmware()
			]);
			const combined = [...fw, ...fp, ...sys];
			this.updates = combined;
			this.lastCheckedMs = Date.now();
			this.#pushLog(
				`Checked updates: ${sys.length} system, ${fp.length} Flatpak, ${fw.length} firmware.`
			);
			if (announceIfUpToDate && combined.length === 0) {
				this.#emitToast?.({
					kind: 'feedback',
					level: 'success',
					icon: 'check_circle',
					title: 'System Up to Date',
					body: 'All system packages, Flatpaks, and firmware are current.',
					durationMs: 2800
				});
			}
			return combined.length;
		} finally {
			this.checking = false;
		}
	}

	async #checkDnf(): Promise<DepotUpdateItem[]> {
		const bin = hasBinary('dnf5') ? 'dnf5' : hasBinary('dnf') ? 'dnf' : null;
		if (!bin) return [];
		const { stdout } = await runSubprocessCapture([bin, 'check-upgrade', '-q']);
		const out: DepotUpdateItem[] = [];
		const seen = new Set<string>();
		for (const raw of stdout.split('\n')) {
			const line = raw.trim();
			if (
				!line ||
				line.startsWith('Updating') ||
				line.startsWith('Obsoleting') ||
				line.startsWith('Security') ||
				line.startsWith('Repositories') ||
				line.startsWith('Last ')
			) {
				continue;
			}
			const parts = line.split(/\s+/);
			if (parts.length >= 2 && parts[0].includes('.') && !parts[0].startsWith('http')) {
				const pkgId = parts[0];
				const pkgName = pkgId.replace(/\.[^.]+$/, '');
				if (!pkgName || seen.has(pkgName)) continue;
				seen.add(pkgName);
				out.push({
					id: pkgName,
					name: pkgName,
					version: parts[1],
					description: parts[2] ? `Repository: ${parts[2]}` : 'System RPM package',
					source: 'system'
				});
			}
		}
		return out;
	}

	async #checkFlatpak(): Promise<DepotUpdateItem[]> {
		if (!hasBinary('flatpak')) return [];
		const { stdout } = await runSubprocessCapture([
			'flatpak',
			'remote-ls',
			'--updates',
			'--columns=application,name,version,description'
		]);
		const out: DepotUpdateItem[] = [];
		const seen = new Set<string>();
		for (const raw of stdout.split('\n')) {
			const line = raw.trim();
			if (!line) continue;
			const cols = line.split('\t');
			const appId = (cols[0] ?? '').trim();
			if (!appId || seen.has(appId)) continue;
			seen.add(appId);
			out.push({
				id: appId,
				name: (cols[1] ?? appId).trim() || appId,
				version: (cols[2] ?? '').trim(),
				description: (cols[3] ?? 'Flatpak application update').trim(),
				source: 'flatpak'
			});
		}
		return out;
	}

	async #checkFirmware(): Promise<DepotUpdateItem[]> {
		if (!hasBinary('fwupdmgr')) return [];
		const { stdout } = await runSubprocessCapture(['fwupdmgr', 'get-updates', '--json']);
		if (!stdout.trim().startsWith('{')) return [];
		try {
			const parsed = JSON.parse(stdout) as {
				Devices?: Array<{
					Name?: string;
					DeviceId?: string;
					Releases?: Array<{ Version?: string; Summary?: string }>;
				}>;
			};
			const out: DepotUpdateItem[] = [];
			const seen = new Set<string>();
			let fallbackIdx = 0;
			for (const dev of parsed.Devices ?? []) {
				const rel = dev.Releases?.[0];
				if (!rel) continue;
				const id = dev.DeviceId || dev.Name || `firmware-${++fallbackIdx}`;
				if (seen.has(id)) continue;
				seen.add(id);
				out.push({
					id,
					name: dev.Name || 'Hardware Firmware',
					version: rel.Version || '',
					description: rel.Summary || 'Device firmware update',
					source: 'firmware'
				});
			}
			return out;
		} catch {
			return [];
		}
	}

	async searchFlathub(query: string): Promise<void> {
		const seq = ++this.#searchSeq;
		const clean = query.trim();
		if (!clean || !hasBinary('flatpak')) {
			this.searchResults = [];
			this.lastSearchQuery = '';
			this.searching = false;
			return;
		}
		this.searching = true;
		try {
			const { stdout } = await runSubprocessCapture([
				'flatpak',
				'search',
				'--columns=application,name,description,version',
				clean
			]);
			if (seq !== this.#searchSeq) return;
			const out: DepotSearchResult[] = [];
			const seen = new Set<string>();
			for (const raw of stdout.split('\n')) {
				const line = raw.trim();
				if (!line || line.startsWith('No matches')) continue;
				const cols = line.split('\t');
				const appId = (cols[0] ?? '').trim();
				if (!appId || !appId.includes('.') || seen.has(appId)) continue;
				seen.add(appId);
				out.push({
					appId,
					name: (cols[1] ?? appId).trim() || appId,
					description: (cols[2] ?? '').trim(),
					version: (cols[3] ?? '').trim()
				});
				if (out.length >= 25) break;
			}
			this.searchResults = out;
			this.lastSearchQuery = clean;
		} finally {
			if (seq === this.#searchSeq) {
				this.searching = false;
			}
		}
	}

	async #runStreamedCommand(
		argv: string[],
		label: string,
		actHandle: EventHandle | null
	): Promise<boolean> {
		this.#pushLog(`$ ${argv.join(' ')}`);
		let proc: ChildProcess | null = null;
		try {
			proc = spawn(argv, { isolate: 'background' });
			this.#activeProc = proc;
			let lastEmitMs = 0;

			const handleLine = (raw: string) => {
				const txt = String(raw).trim();
				if (!txt) return;
				this.#pushLog(txt);
				const now = Date.now();
				if (actHandle && now - lastEmitMs >= ACTIVITY_EMIT_MIN_INTERVAL_MS) {
					lastEmitMs = now;
					actHandle.emit({
						subtext: txt.length > 16 ? `${txt.slice(0, 15)}…` : txt
					});
				}
			};

			const drainStream = async (lines: AsyncIterable<string>) => {
				try {
					for await (const line of lines) handleLine(line);
				} catch {
					// ignore stream close
				}
			};

			const [, , exitRes] = await Promise.all([
				drainStream(proc.stdoutLines),
				drainStream(proc.stderrLines),
				proc.exited
			]);

			if (this.#activeProc === proc) this.#activeProc = null;
			const ok = exitRes.code === 0 && !this.#cancelled;
			if (!this.#cancelled) {
				this.#pushLog(ok ? `Completed: ${label}` : `Failed: ${label}`, ok ? 'good' : 'error');
			}
			return ok;
		} catch (err) {
			if (proc && this.#activeProc === proc) this.#activeProc = null;
			this.#pushLog(`Error starting ${label}: ${String(err)}`, 'error');
			return false;
		}
	}

	async updateSingle(item: DepotUpdateItem): Promise<boolean> {
		if (this.busy) return false;
		this.busy = true;
		this.#cancelled = false;
		this.busyLabel = `Updating ${item.name}…`;
		const act =
			this.#emitActivity?.({
				priority: 75,
				icon: 'deployed_code_update',
				text: 'Updating',
				subtext: item.name,
				tone: 'accent',
				pulse: true,
				onStop: () => this.cancelActiveTask()
			}) ?? null;

		let ok = false;
		try {
			if (item.source === 'flatpak') {
				if (!hasBinary('flatpak')) {
					this.#pushLog('flatpak binary not found.', 'error');
				} else {
					ok = await this.#runStreamedCommand(['flatpak', 'update', '-y', item.id], item.name, act);
				}
			} else if (item.source === 'firmware') {
				if (!hasBinary('fwupdmgr') || !hasBinary('pkexec')) {
					this.#pushLog('fwupdmgr or pkexec binary not found.', 'error');
				} else {
					ok = await this.#runStreamedCommand(['pkexec', 'fwupdmgr', 'update', '-y'], item.name, act);
				}
			} else {
				const dnfBin = hasBinary('dnf5') ? 'dnf5' : hasBinary('dnf') ? 'dnf' : null;
				if (!dnfBin || !hasBinary('pkexec')) {
					this.#pushLog('dnf5/dnf or pkexec binary not found.', 'error');
				} else {
					ok = await this.#runStreamedCommand(['pkexec', dnfBin, 'upgrade', '-y', item.id], item.name, act);
				}
			}
			if (ok) {
				this.updates = this.updates.filter((u) => !(u.source === item.source && u.id === item.id));
			}
		} finally {
			const cancelled = this.#cancelled;
			this.busy = false;
			this.busyLabel = '';
			const toastPayload = cancelled
				? {
						kind: 'feedback',
						level: 'info',
						icon: 'cancel',
						title: 'Update Cancelled',
						body: item.name,
						durationMs: 2800
					}
				: ok
					? {
							kind: 'feedback',
							level: 'success',
							icon: 'check_circle',
							title: 'Updated',
							body: item.name,
							durationMs: 3200
						}
					: {
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Update Failed',
							body: `${item.name} — check Depot Log`,
							durationMs: 4200
						};
			if (act && !act.disposed && this.#emitToast) {
				act.next(this.#emitToast, toastPayload);
			} else {
				act?.dispose('done');
				this.#emitToast?.(toastPayload);
			}
		}
		return ok;
	}

	async updateAll(): Promise<boolean> {
		if (this.busy || this.updates.length === 0) return false;
		this.busy = true;
		this.#cancelled = false;
		this.busyLabel = 'Updating all packages…';
		const act =
			this.#emitActivity?.({
				priority: 75,
				icon: 'deployed_code_update',
				text: 'Updating',
				subtext: `${this.updates.length} items`,
				tone: 'accent',
				pulse: true,
				onStop: () => this.cancelActiveTask()
			}) ?? null;

		let allOk = true;
		try {
			if (!this.#cancelled && this.flatpakCount > 0 && hasBinary('flatpak')) {
				this.busyLabel = 'Updating Flatpak apps…';
				const ok = await this.#runStreamedCommand(['flatpak', 'update', '-y'], 'Flatpak updates', act);
				if (!ok) allOk = false;
			}
			if (!this.#cancelled && this.systemCount > 0) {
				const dnfBin = hasBinary('dnf5') ? 'dnf5' : hasBinary('dnf') ? 'dnf' : null;
				if (!dnfBin || !hasBinary('pkexec')) {
					this.#pushLog('dnf5/dnf or pkexec binary not found.', 'error');
					allOk = false;
				} else {
					this.busyLabel = 'Updating system packages…';
					const ok = await this.#runStreamedCommand(['pkexec', dnfBin, 'upgrade', '-y'], 'System updates', act);
					if (!ok) allOk = false;
				}
			}
			if (!this.#cancelled && this.firmwareCount > 0 && hasBinary('fwupdmgr')) {
				if (!hasBinary('pkexec')) {
					this.#pushLog('pkexec binary not found.', 'error');
					allOk = false;
				} else {
					this.busyLabel = 'Updating firmware…';
					const ok = await this.#runStreamedCommand(['pkexec', 'fwupdmgr', 'update', '-y'], 'Firmware updates', act);
					if (!ok) allOk = false;
				}
			}
			if (!this.#cancelled) {
				await this.refresh(false);
			}
		} finally {
			const cancelled = this.#cancelled;
			this.busy = false;
			this.busyLabel = '';
			const payload = cancelled
				? {
						kind: 'feedback',
						level: 'info',
						icon: 'cancel',
						title: 'Updates Cancelled',
						body: 'Remaining updates were skipped.',
						durationMs: 3000
					}
				: allOk
					? {
							kind: 'feedback',
							level: 'success',
							icon: 'check_circle',
							title: 'Software Depot Complete',
							body: 'All updates installed cleanly.',
							durationMs: 3600
						}
					: {
							kind: 'feedback',
							level: 'warn',
							icon: 'warning',
							title: 'Updates Finished with Warnings',
							body: 'Open the Depot Log tab for details.',
							durationMs: 4400
						};
			if (act && !act.disposed && this.#emitToast) {
				act.next(this.#emitToast, payload);
			} else {
				act?.dispose('done');
				this.#emitToast?.(payload);
			}
		}
		return allOk && !this.#cancelled;
	}

	async installFlatpak(app: DepotSearchResult): Promise<boolean> {
		if (this.busy || !hasBinary('flatpak')) return false;
		this.busy = true;
		this.#cancelled = false;
		this.busyLabel = `Installing ${app.name}…`;
		const act =
			this.#emitActivity?.({
				priority: 75,
				icon: 'download',
				text: 'Installing',
				subtext: app.name,
				tone: 'accent',
				pulse: true,
				onStop: () => this.cancelActiveTask()
			}) ?? null;

		let ok = false;
		try {
			ok = await this.#runStreamedCommand(
				['flatpak', 'install', '-y', 'flathub', app.appId],
				`Install ${app.name}`,
				act
			);
		} finally {
			const cancelled = this.#cancelled;
			this.busy = false;
			this.busyLabel = '';
			const payload = cancelled
				? {
						kind: 'feedback',
						level: 'info',
						icon: 'cancel',
						title: 'Install Cancelled',
						body: app.name,
						durationMs: 2800
					}
				: ok
					? {
							kind: 'feedback',
							level: 'success',
							icon: 'check_circle',
							title: 'Installed',
							body: app.name,
							durationMs: 3200
						}
					: {
							kind: 'feedback',
							level: 'error',
							icon: 'error',
							title: 'Install Failed',
							body: `${app.name} — check Depot Log`,
							durationMs: 4200
						};
			if (act && !act.disposed && this.#emitToast) {
				act.next(this.#emitToast, payload);
			} else {
				act?.dispose('done');
				this.#emitToast?.(payload);
			}
		}
		return ok;
	}
}

export const depotEngine = new SoftwareDepotEngine();
