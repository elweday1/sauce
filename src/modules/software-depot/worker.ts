/**
 * Software Depot Supervised Worker (`src/modules/software-depot/worker.ts`).
 *
 * Runs inside the `sauce-core` Node.js worker daemon so `dnf5`/`flatpak`/`fwupdmgr`
 * scanning, output parsing, and Flathub searches never touch GTK4 or GJS frame timing.
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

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

export interface DepotStateSnapshot {
	readonly checking: boolean;
	readonly busy: boolean;
	readonly busyLabel: string;
	readonly lastCheckedMs: number | null;
	readonly updates: readonly DepotUpdateItem[];
	readonly searchResults: readonly DepotSearchResult[];
	readonly searching: boolean;
	readonly lastSearchQuery: string;
	readonly logs: readonly DepotLogEntry[];
}

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
}

const MAX_LOG_ENTRIES = 120;
const ACTIVITY_EMIT_MIN_INTERVAL_MS = 150;

function formatClockNow(): string {
	const d = new Date();
	return [d.getHours(), d.getMinutes(), d.getSeconds()]
		.map((n) => String(n).padStart(2, '0'))
		.join(':');
}

function findBinary(bin: string): string | null {
	const pathEnv = process.env.PATH ?? '';
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		const full = path.join(dir, bin);
		try {
			fs.accessSync(full, fs.constants.X_OK);
			return full;
		} catch {
			// continue
		}
	}
	return null;
}

function execCapture(argv: readonly string[], timeoutMs = 45_000): Promise<{ exitCode: number; stdout: string }> {
	return new Promise((resolve) => {
		const [cmd, ...args] = argv;
		if (!cmd) {
			resolve({ exitCode: -1, stdout: '' });
			return;
		}
		execFile(
			cmd,
			args,
			{ timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 },
			(err, stdout) => {
				const code =
					err && typeof (err as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
						? Number((err as { code: number }).code)
						: err
							? 1
							: 0;
				resolve({ exitCode: code, stdout: String(stdout ?? '') });
			}
		);
	});
}

export function createWorkerService(ctx: WorkerServiceContext) {
	let checking = false;
	let busy = false;
	let busyLabel = '';
	let lastCheckedMs: number | null = null;
	let updates: DepotUpdateItem[] = [];
	let searchResults: DepotSearchResult[] = [];
	let searching = false;
	let lastSearchQuery = '';
	let logs: DepotLogEntry[] = [];

	let activeProc: ChildProcess | null = null;
	let cancelled = false;
	let searchSeq = 0;
	let logSeq = 0;
	let stateTimer: ReturnType<typeof setTimeout> | null = null;

	function snapshot(): DepotStateSnapshot {
		return {
			checking,
			busy,
			busyLabel,
			lastCheckedMs,
			updates,
			searchResults,
			searching,
			lastSearchQuery,
			logs
		};
	}

	function emitStateNow(): void {
		if (stateTimer !== null) {
			clearTimeout(stateTimer);
			stateTimer = null;
		}
		ctx.emit('state', snapshot());
	}

	function scheduleStateEmit(): void {
		if (stateTimer !== null) return;
		stateTimer = setTimeout(() => {
			stateTimer = null;
			ctx.emit('state', snapshot());
		}, 60);
	}

	function pushLog(text: string, tone: DepotLogEntry['tone'] = 'info'): void {
		const clean = text.trim();
		if (!clean) return;
		const entry: DepotLogEntry = {
			id: ++logSeq,
			time: formatClockNow(),
			text: clean,
			tone
		};
		logs = [...logs.slice(-(MAX_LOG_ENTRIES - 1)), entry];
		scheduleStateEmit();
	}

	async function checkDnf(): Promise<DepotUpdateItem[]> {
		const bin = findBinary('dnf5') ? 'dnf5' : findBinary('dnf') ? 'dnf' : null;
		if (!bin) return [];
		const { stdout } = await execCapture([bin, 'check-upgrade', '-q']);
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
			if (parts.length >= 2 && parts[0]!.includes('.') && !parts[0]!.startsWith('http')) {
				const pkgId = parts[0]!;
				const pkgName = pkgId.replace(/\.[^.]+$/, '');
				if (!pkgName || seen.has(pkgName)) continue;
				seen.add(pkgName);
				out.push({
					id: pkgName,
					name: pkgName,
					version: parts[1]!,
					description: parts[2] ? `Repository: ${parts[2]}` : 'System RPM package',
					source: 'system'
				});
			}
		}
		return out;
	}

	async function checkFlatpak(): Promise<DepotUpdateItem[]> {
		if (!findBinary('flatpak')) return [];
		const { stdout } = await execCapture([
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

	async function checkFirmware(): Promise<DepotUpdateItem[]> {
		if (!findBinary('fwupdmgr')) return [];
		const { stdout } = await execCapture(['fwupdmgr', 'get-updates', '--json']);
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

	async function runStreamedCommand(argv: readonly string[], label: string): Promise<boolean> {
		pushLog(`$ ${argv.join(' ')}`);
		const [cmd, ...args] = argv;
		if (!cmd) return false;

		return new Promise((resolve) => {
			let proc: ChildProcess;
			try {
				proc = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
			} catch (err) {
				pushLog(`Error starting ${label}: ${String(err)}`, 'error');
				resolve(false);
				return;
			}
			activeProc = proc;
			let lastEmitMs = 0;

			const handleLine = (raw: string) => {
				const txt = String(raw).trim();
				if (!txt) return;
				pushLog(txt);
				const now = Date.now();
				if (now - lastEmitMs >= ACTIVITY_EMIT_MIN_INTERVAL_MS) {
					lastEmitMs = now;
					ctx.emit('activity', {
						op: 'update',
						subtext: txt.length > 16 ? `${txt.slice(0, 15)}…` : txt
					});
				}
			};

			if (proc.stdout) {
				readline.createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', handleLine);
			}
			if (proc.stderr) {
				readline.createInterface({ input: proc.stderr, crlfDelay: Infinity }).on('line', handleLine);
			}

			proc.on('error', (err) => {
				if (activeProc === proc) activeProc = null;
				pushLog(`Error running ${label}: ${err.message}`, 'error');
				resolve(false);
			});

			proc.on('close', (code) => {
				if (activeProc === proc) activeProc = null;
				const ok = code === 0 && !cancelled;
				if (!cancelled) {
					pushLog(ok ? `Completed: ${label}` : `Failed: ${label}`, ok ? 'good' : 'error');
				}
				emitStateNow();
				resolve(ok);
			});
		});
	}

	async function refresh(announceIfUpToDate = false): Promise<number> {
		if (checking) return updates.length;
		checking = true;
		emitStateNow();
		try {
			const [sys, fp, fw] = await Promise.all([checkDnf(), checkFlatpak(), checkFirmware()]);
			const combined = [...fw, ...fp, ...sys];
			updates = combined;
			lastCheckedMs = Date.now();
			pushLog(`Checked updates: ${sys.length} system, ${fp.length} Flatpak, ${fw.length} firmware.`);
			emitStateNow();
			if (announceIfUpToDate && combined.length === 0) {
				ctx.emit('toast', {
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
			checking = false;
			emitStateNow();
		}
	}

	async function searchFlathub(query: string): Promise<DepotSearchResult[]> {
		const seq = ++searchSeq;
		const clean = String(query ?? '').trim();
		if (!clean || !findBinary('flatpak')) {
			searchResults = [];
			lastSearchQuery = '';
			searching = false;
			emitStateNow();
			return [];
		}
		searching = true;
		emitStateNow();
		try {
			const { stdout } = await execCapture([
				'flatpak',
				'search',
				'--columns=application,name,description,version',
				clean
			]);
			if (seq !== searchSeq) return searchResults;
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
			searchResults = out;
			lastSearchQuery = clean;
			return out;
		} finally {
			if (seq === searchSeq) {
				searching = false;
				emitStateNow();
			}
		}
	}

	function cancel(): void {
		if (activeProc) {
			cancelled = true;
			pushLog('Task cancelled by user.');
			try {
				activeProc.kill('SIGKILL');
			} catch {
				// ignore
			}
			activeProc = null;
			emitStateNow();
		}
	}

	async function updateSingle(item: DepotUpdateItem): Promise<boolean> {
		if (busy) return false;
		busy = true;
		cancelled = false;
		busyLabel = `Updating ${item.name}…`;
		emitStateNow();
		ctx.emit('activity', { op: 'start', icon: 'deployed_code_update', text: 'Updating', subtext: item.name });

		let ok = false;
		try {
			if (item.source === 'flatpak') {
				if (!findBinary('flatpak')) {
					pushLog('flatpak binary not found.', 'error');
				} else {
					ok = await runStreamedCommand(['flatpak', 'update', '-y', item.id], item.name);
				}
			} else if (item.source === 'firmware') {
				if (!findBinary('fwupdmgr') || !findBinary('pkexec')) {
					pushLog('fwupdmgr or pkexec binary not found.', 'error');
				} else {
					ok = await runStreamedCommand(['pkexec', 'fwupdmgr', 'update', '-y'], item.name);
				}
			} else {
				const dnfBin = findBinary('dnf5') ? 'dnf5' : findBinary('dnf') ? 'dnf' : null;
				if (!dnfBin || !findBinary('pkexec')) {
					pushLog('dnf5/dnf or pkexec binary not found.', 'error');
				} else {
					ok = await runStreamedCommand(['pkexec', dnfBin, 'upgrade', '-y', item.id], item.name);
				}
			}
			if (ok) {
				updates = updates.filter((u) => !(u.source === item.source && u.id === item.id));
			}
		} finally {
			const wasCancelled = cancelled;
			busy = false;
			busyLabel = '';
			emitStateNow();
			ctx.emit('activity', {
				op: 'done',
				toast: wasCancelled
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
							}
			});
		}
		return ok;
	}

	async function updateAll(): Promise<boolean> {
		if (busy || updates.length === 0) return false;
		busy = true;
		cancelled = false;
		busyLabel = 'Updating all packages…';
		const fpCount = updates.filter((u) => u.source === 'flatpak').length;
		const sysCount = updates.filter((u) => u.source === 'system').length;
		const fwCount = updates.filter((u) => u.source === 'firmware').length;
		emitStateNow();
		ctx.emit('activity', {
			op: 'start',
			icon: 'deployed_code_update',
			text: 'Updating',
			subtext: `${updates.length} items`
		});

		let allOk = true;
		try {
			if (!cancelled && fpCount > 0 && findBinary('flatpak')) {
				busyLabel = 'Updating Flatpak apps…';
				emitStateNow();
				const ok = await runStreamedCommand(['flatpak', 'update', '-y'], 'Flatpak updates');
				if (!ok) allOk = false;
			}
			if (!cancelled && sysCount > 0) {
				const dnfBin = findBinary('dnf5') ? 'dnf5' : findBinary('dnf') ? 'dnf' : null;
				if (!dnfBin || !findBinary('pkexec')) {
					pushLog('dnf5/dnf or pkexec binary not found.', 'error');
					allOk = false;
				} else {
					busyLabel = 'Updating system packages…';
					emitStateNow();
					const ok = await runStreamedCommand(['pkexec', dnfBin, 'upgrade', '-y'], 'System updates');
					if (!ok) allOk = false;
				}
			}
			if (!cancelled && fwCount > 0 && findBinary('fwupdmgr')) {
				if (!findBinary('pkexec')) {
					pushLog('pkexec binary not found.', 'error');
					allOk = false;
				} else {
					busyLabel = 'Updating firmware…';
					emitStateNow();
					const ok = await runStreamedCommand(['pkexec', 'fwupdmgr', 'update', '-y'], 'Firmware updates');
					if (!ok) allOk = false;
				}
			}
			if (!cancelled) {
				await refresh(false);
			}
		} finally {
			const wasCancelled = cancelled;
			busy = false;
			busyLabel = '';
			emitStateNow();
			ctx.emit('activity', {
				op: 'done',
				toast: wasCancelled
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
							}
			});
		}
		return allOk && !cancelled;
	}

	async function installFlatpak(app: DepotSearchResult): Promise<boolean> {
		if (busy || !findBinary('flatpak')) return false;
		busy = true;
		cancelled = false;
		busyLabel = `Installing ${app.name}…`;
		emitStateNow();
		ctx.emit('activity', { op: 'start', icon: 'download', text: 'Installing', subtext: app.name });

		let ok = false;
		try {
			ok = await runStreamedCommand(['flatpak', 'install', '-y', 'flathub', app.appId], `Install ${app.name}`);
		} finally {
			const wasCancelled = cancelled;
			busy = false;
			busyLabel = '';
			emitStateNow();
			ctx.emit('activity', {
				op: 'done',
				toast: wasCancelled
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
							}
			});
		}
		return ok;
	}

	return {
		methods: {
			getState: () => snapshot(),
			refresh,
			searchFlathub,
			updateSingle,
			updateAll,
			installFlatpak,
			cancel,
			clearLogs() {
				logs = [];
				emitStateNow();
			}
		},
		dispose() {
			if (stateTimer !== null) {
				clearTimeout(stateTimer);
				stateTimer = null;
			}
			cancel();
		}
	};
}

export default createWorkerService;
