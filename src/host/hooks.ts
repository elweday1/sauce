/**
 * Layer-1 Opaque Event Hooks Runner (`HostHooksRunner`).
 *
 * Pure TypeScript — ZERO Svelte runes, ZERO static `gi://`/`node:*` imports, ZERO
 * module/provider names or hardcoded desktop reactions.
 *
 * Reads `on "<event>" { run ...; timeout ...; debounce ... }` blocks from `host.config.hooks`,
 * subscribes dynamically to those exact opaque event names, executes commands via direct argv
 * `Gio.Subprocess` (ZERO shell interpolation), and exposes the `hooks` IPC target (`list`, `emit`).
 */

import type { HostHookEntry } from './config.ts';
import {
	getHostGI,
	getNodeBuiltin,
	getUserConfigDir,
	logHostError,
	logHostInfo,
	logHostWarn,
	safeRemoveSource
} from './env.ts';
import type { ShellHost } from './index.ts';
import type { EventHandle } from './types.ts';

export interface SauceHookApi {
	emit(topic: string, data?: Record<string, unknown>): EventHandle<any>;
	request<T = unknown>(
		topic: string,
		data?: Record<string, unknown>,
		timeoutMs?: number
	): Promise<T>;
	call(target: string, method: string, ...args: unknown[]): Promise<unknown>;
	exec(
		argv: string[],
		opts?: { timeoutMs?: number; env?: Record<string, string> }
	): Promise<HookExecutionResult>;
	log(...args: unknown[]): void;
}

export interface SauceJsHookDefinition {
	readonly name?: string;
	readonly on: string | readonly string[];
	readonly debounce?: number;
	readonly run: (payload: any, sauce: SauceHookApi) => void | Promise<void>;
	readonly dispose?: () => void;
}

export interface LoadedJsHookInfo {
	readonly file: string;
	readonly name: string;
	readonly events: readonly string[];
	readonly debounceMs?: number;
}

export interface HostHooksRunnerOptions {
	host: ShellHost;
	/** Directory containing user runtime `.mjs` hooks (defaults to `~/.config/sauce/hooks`). */
	hooksDir?: string;
	/** Watch `hooksDir` for live hot-reload via `Gio.FileMonitor` (default `true`). */
	watchHooksDir?: boolean;
	maxConcurrency?: number;
	defaultTimeoutMs?: number;
	executor?: HookCommandExecutor;
	onWarn?: (message: string) => void;
	onError?: (message: string, err?: unknown) => void;
}

export interface HookExecutionResult {
	ok: boolean;
	exitCode: number | null;
	timedOut: boolean;
	stderr: string;
}

export type HookCommandExecutor = (
	argv: string[],
	env: Record<string, string>,
	timeoutMs: number
) => Promise<HookExecutionResult>;

interface TimerHandle {
	cancel(): void;
}

interface ActiveHookProcess {
	kill(): void;
}

const DEFAULT_MAX_CONCURRENCY = 4;
const MAX_PENDING_QUEUE = 64;
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_STDERR_BYTES = 4096;

function scheduleTimer(delayMs: number, callback: () => void): TimerHandle {
	const ms = Math.max(0, Math.round(delayMs));
	const GLib = getHostGI('GLib', '2.0');
	if (GLib && typeof GLib.timeout_add === 'function') {
		// sauce-lint-allow core/no-raw-glib-timers: Layer-1 scheduleTimer primitive returning a safeRemoveSource cancel handle
		let id: number | null = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, ms, () => {
			id = null;
			callback();
			return GLib.SOURCE_REMOVE ?? false;
		});
		return {
			cancel() {
				if (id !== null) {
					const toRemove = id;
					id = null;
					safeRemoveSource(GLib, toRemove);
				}
			}
		};
	}

	// sauce-lint-allow core/no-raw-js-timers: Layer-1 Node-safe scheduleTimer primitive returning a clearTimeout cancel handle
	let handle: ReturnType<typeof setTimeout> | null = setTimeout(() => {
		handle = null;
		callback();
	}, ms);
	return {
		cancel() {
			if (handle !== null) {
				clearTimeout(handle);
				handle = null;
			}
		}
	};
}

function safeJsonPayload(payload: unknown): string {
	try {
		if (payload === undefined) return '{}';
		const seen = new WeakSet<object>();
		return JSON.stringify(payload, (_key, value) => {
			if (typeof value === 'bigint') return value.toString();
			if (value && typeof value === 'object') {
				if (seen.has(value as object)) return '[Circular]';
				seen.add(value as object);
			}
			return value;
		});
	} catch {
		return '{}';
	}
}

function buildHookEnv(event: string, payload: unknown): Record<string, string> {
	const payloadJson = safeJsonPayload(payload);
	const env: Record<string, string> = {
		SHELL_HOOK_EVENT: event,
		SHELL_HOOK_PAYLOAD: payloadJson,
		SHELL_EVENT: event
	};

	if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
		for (const [k, v] of Object.entries(payload as Record<string, unknown>)) {
			if (v === null || v === undefined || typeof v === 'object') continue;
			const safeKey = k
				.replace(/([a-z0-9])([A-Z])/g, '$1_$2')
				.replace(/[^a-zA-Z0-9]+/g, '_')
				.replace(/^_+|_+$/g, '')
				.toUpperCase();
			if (!safeKey) continue;
			env[`SHELL_HOOK_${safeKey}`] = String(v);
		}
	}

	return env;
}

function expandArgvPlaceholders(argv: readonly string[], env: Record<string, string>): string[] {
	return argv.map((arg) =>
		arg.replace(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g, (_m, token: string) => {
			if (token === 'event') return env.SHELL_HOOK_EVENT ?? '';
			if (token === 'payload') return env.SHELL_HOOK_PAYLOAD ?? '{}';
			const upper = token.replace(/[^a-zA-Z0-9]+/g, '_').toUpperCase();
			return env[`SHELL_HOOK_${upper}`] ?? env[upper] ?? '';
		})
	);
}

function createDefaultExecutor(
	activeProcs: Set<ActiveHookProcess>,
	onWarn: (msg: string) => void
): HookCommandExecutor {
	return async (argv, envPatch, timeoutMs) => {
		const Gio = getHostGI('Gio', '2.0');
		const GLib = getHostGI('GLib', '2.0');
		if (Gio?.Subprocess && Gio?.SubprocessLauncher && GLib) {
			return await new Promise<HookExecutionResult>((resolve) => {
				let proc: any;
				try {
					const launcher = new Gio.SubprocessLauncher({
						flags: Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_PIPE
					});
					for (const [k, v] of Object.entries(envPatch)) launcher.setenv(k, v, true);
					proc = launcher.spawnv(argv);
				} catch (err) {
					resolve({ ok: false, exitCode: null, timedOut: false, stderr: err instanceof Error ? err.message : String(err) });
					return;
				}
				let settled = false;
				let timedOut = false;
				const handle: ActiveHookProcess = {
					kill() {
						try {
							proc.force_exit();
						} catch {
							// Process already exited
						}
					}
				};
				activeProcs.add(handle);
				const timer = timeoutMs > 0 ? scheduleTimer(timeoutMs, () => { if (!settled) { timedOut = true; handle.kill(); } }) : null;
				proc.communicate_utf8_async(null, null, (p: any, res: any) => {
					timer?.cancel();
					activeProcs.delete(handle);
					if (settled) return;
					settled = true;
					let stderr = '';
					try {
						const [, , errText] = p.communicate_utf8_finish(res);
						if (typeof errText === 'string') stderr = errText.slice(0, MAX_STDERR_BYTES);
					} catch (err) {
						stderr = err instanceof Error ? err.message.slice(0, MAX_STDERR_BYTES) : '';
					}
					let exitCode: number | null;
					try {
						exitCode = p.get_if_exited() ? Number(p.get_exit_status()) : null;
					} catch {
						exitCode = null;
					}
					resolve({ ok: !timedOut && exitCode === 0, exitCode, timedOut, stderr });
				});
			});
		}
		const cp = getNodeBuiltin<typeof import('node:child_process')>('node:child_process');
		if (cp) {
			return await new Promise<HookExecutionResult>((resolve) => {
				let child: ReturnType<typeof cp.spawn>;
				try {
					child = cp.spawn(argv[0], argv.slice(1), { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...envPatch } });
				} catch (err) {
					resolve({ ok: false, exitCode: null, timedOut: false, stderr: err instanceof Error ? err.message : String(err) });
					return;
				}
				let stderr = '';
				let timedOut = false;
				let settled = false;
				const handle: ActiveHookProcess = {
					kill() {
						try {
							child.kill('SIGKILL');
						} catch {
							// Process already exited
						}
					}
				};
				activeProcs.add(handle);
				child.stderr?.on('data', (chunk: Buffer | string) => {
					if (stderr.length < MAX_STDERR_BYTES) stderr += String(chunk).slice(0, MAX_STDERR_BYTES - stderr.length);
				});
				const timer = timeoutMs > 0 ? scheduleTimer(timeoutMs, () => { if (!settled) { timedOut = true; handle.kill(); } }) : null;
				const finish = (ok: boolean, exitCode: number | null, errText = stderr) => {
					timer?.cancel();
					activeProcs.delete(handle);
					if (settled) return;
					settled = true;
					resolve({ ok, exitCode, timedOut, stderr: errText });
				};
				child.on('error', (err) => finish(false, null, err.message));
				child.on('close', (code) => finish(!timedOut && code === 0, typeof code === 'number' ? code : null));
			});
		}
		onWarn(`No subprocess runner available to execute hook command "${argv[0]}".`);
		return { ok: false, exitCode: null, timedOut: false, stderr: 'No subprocess runner available' };
	};
}

/** Opaque Layer-1 event hooks runner bound to `host.config.hooks` and `~/.config/sauce/hooks/*.mjs`. */
export class HostHooksRunner {
	private readonly host: ShellHost;
	private readonly hooksDir: string;
	private readonly watchHooksDir: boolean;
	private readonly maxConcurrency: number;
	private readonly defaultTimeoutMs: number;
	private readonly onWarn: (msg: string) => void;
	private readonly onError: (msg: string, err?: unknown) => void;
	private readonly executor: HookCommandExecutor;

	private hooksMap: Record<string, HostHookEntry[]> = {};
	private readonly eventUnsubs = new Map<string, () => void>();
	private readonly jsHookUnsubs: Array<() => void> = [];
	private readonly jsHookDisposers: Array<() => void> = [];
	private readonly scriptActions = new Map<string, Record<string, (...args: any[]) => unknown>>();
	private loadedJsHooks: LoadedJsHookInfo[] = [];
	private hooksMonitorCleanup: (() => void) | null = null;
	private jsReloadTimer: TimerHandle | null = null;
	private jsReloadSeq = 0;
	private readonly unsubs: Array<() => void> = [];
	private readonly debounceTimers = new Map<string, TimerHandle>();
	private readonly activeProcs = new Set<ActiveHookProcess>();
	private readonly pendingQueue: Array<() => void> = [];
	private activeCount = 0;
	private started = false;
	private disposed = false;

	constructor(options: HostHooksRunnerOptions) {
		this.host = options.host;
		this.hooksDir =
			options.hooksDir ?? `${getUserConfigDir().replace(/\/+$/, '')}/sauce/scripts`;
		this.watchHooksDir = options.watchHooksDir !== false;
		this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
		this.defaultTimeoutMs = Math.max(0, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
		this.onWarn = options.onWarn ?? ((msg) => logHostWarn('shell-hooks', msg));
		this.onError = options.onError ?? ((msg, err) => logHostError('shell-hooks', msg, err));
		this.executor = options.executor ?? createDefaultExecutor(this.activeProcs, this.onWarn);
	}

	start(): void {
		if (this.started || this.disposed) return;
		this.started = true;
		this.syncConfigHooks();
		this.unsubs.push(
			this.host.on('host:config-applied', () => {
				this.syncConfigHooks();
			})
		);
		this.registerIpc();
		void this.reloadJsHooks().catch((err) => {
			this.onWarn(`reloadJsHooks failed: ${err}`);
		});
		if (this.watchHooksDir) {
			this.startHooksDirWatcher();
		}
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.started = false;
		this.jsReloadTimer?.cancel();
		this.jsReloadTimer = null;
		this.hooksMonitorCleanup?.();
		this.hooksMonitorCleanup = null;
		this.clearJsHooks();
		for (const unsub of this.unsubs) unsub();
		this.unsubs.length = 0;
		for (const off of this.eventUnsubs.values()) off();
		this.eventUnsubs.clear();
		for (const timer of this.debounceTimers.values()) timer.cancel();
		this.debounceTimers.clear();
		this.pendingQueue.length = 0;
		for (const proc of [...this.activeProcs]) proc.kill();
		this.activeProcs.clear();
	}

	listJsHooks(): readonly LoadedJsHookInfo[] {
		return this.loadedJsHooks;
	}

	private clearJsHooks(): void {
		for (const off of this.jsHookUnsubs) {
			try {
				off();
			} catch {
				// ignore
			}
		}
		this.jsHookUnsubs.length = 0;
		for (const disposeFn of this.jsHookDisposers) {
			try {
				disposeFn();
			} catch (err) {
				this.onError('JS hook dispose error', err);
			}
		}
		this.jsHookDisposers.length = 0;
		this.loadedJsHooks = [];
	}

	private createHookApi(hookLabel: string): SauceHookApi {
		return {
			emit: (topic, data) => {
				const clean = String(topic ?? '').trim();
				if (!clean) throw new Error('sauce.emit requires a non-empty topic');
				const payload =
					data && typeof data === 'object'
						? { source: `hook:${hookLabel}`, ...data }
						: { source: `hook:${hookLabel}` };
				return this.host.emit(clean, payload);
			},
			request: async <T = unknown>(
				topic: string,
				data?: Record<string, unknown>,
				timeoutMs = 60_000
			): Promise<T> => {
				const clean = String(topic ?? '').trim();
				if (!clean) throw new Error('sauce.request requires a non-empty topic');
				const payload =
					data && typeof data === 'object'
						? { source: `hook:${hookLabel}`, ...data }
						: { source: `hook:${hookLabel}` };
				return await this.host.request<T>(clean, payload, timeoutMs);
			},
			call: async (target, method, ...args) => {
				const res = await this.host.ipc.dispatch({ target, method, args });
				if (!res.ok) throw new Error(res.error ?? `IPC call ${target}.${method} failed`);
				return res.result;
			},
			exec: (argv, opts) => {
				const timeoutMs = opts?.timeoutMs ?? this.defaultTimeoutMs;
				return this.executor(argv, opts?.env ?? {}, timeoutMs);
			},
			log: (...args) => {
				if (args.length === 0) {
					logHostInfo(`sauce-hook:${hookLabel}`, '');
				} else {
					logHostInfo(`sauce-hook:${hookLabel}`, String(args[0]), ...args.slice(1));
				}
			}
		};
	}

	private scanJsHooksInDir(dirPath: string): Array<{ name: string; fullPath: string; mtime: number }> {
		const out: Array<{ name: string; fullPath: string; mtime: number }> = [];
		const Gio = getHostGI('Gio', '2.0');
		if (Gio?.File?.new_for_path) {
			try {
				const dir = Gio.File.new_for_path(dirPath);
				if (!dir.query_exists(null)) return out;
				const iter = dir.enumerate_children(
					'standard::name,standard::type,time::modified',
					Gio.FileQueryInfoFlags?.NONE ?? 0,
					null
				);
				let info: any;
				while ((info = iter.next_file(null)) !== null) {
					const name = String(info.get_name?.() ?? '');
					if (!name.endsWith('.mjs')) continue;
					const fullPath = `${dirPath}/${name}`;
					const mtime = Number(info.get_attribute_uint64?.('time::modified') ?? Date.now());
					out.push({ name, fullPath, mtime });
				}
				iter.close?.(null);
			} catch {
				// Directory unreadable or absent
			}
			return out;
		}

		const fsMod = getNodeBuiltin('fs') as typeof import('node:fs') | null;
		if (fsMod) {
			try {
				if (!fsMod.existsSync(dirPath)) return out;
				for (const entry of fsMod.readdirSync(dirPath)) {
					if (!entry.endsWith('.mjs')) continue;
					const fullPath = `${dirPath}/${entry}`;
					const st = fsMod.statSync(fullPath);
					if (!st.isFile()) continue;
					out.push({ name: entry, fullPath, mtime: Math.trunc(st.mtimeMs) });
				}
			} catch {
				// Ignore
			}
		}
		return out;
	}

	private discoverJsHookFiles(): Array<{ name: string; fullPath: string; mtime: number }> {
		return this.scanJsHooksInDir(this.hooksDir).sort((a, b) => a.name.localeCompare(b.name));
	}

	async reloadJsHooks(): Promise<LoadedJsHookInfo[]> {
		const seq = ++this.jsReloadSeq;
		this.clearJsHooks();
		this.scriptActions.clear();
		if (this.disposed) return [];

		const files = this.discoverJsHookFiles();
		const loaded: LoadedJsHookInfo[] = [];

		for (const file of files) {
			if (this.disposed || seq !== this.jsReloadSeq) return [];
			try {
				const url = `file://${encodeURI(file.fullPath)}?t=${file.mtime}_${seq}`;
				const mod = (await import(url)) as {
					default?: unknown;
					actions?: Record<string, (...args: any[]) => unknown>;
				};
				if (this.disposed || seq !== this.jsReloadSeq) return [];

				const scriptId = file.name.replace(/\.mjs$/, '');
				if (mod?.actions && typeof mod.actions === 'object') {
					const fnMap: Record<string, (...args: any[]) => unknown> = {};
					for (const [k, v] of Object.entries(mod.actions)) {
						if (typeof v === 'function') fnMap[k] = v;
					}
					if (Object.keys(fnMap).length > 0) {
						this.scriptActions.set(scriptId, fnMap);
					}
				}

				const raw = mod?.default;
				const defs = (Array.isArray(raw) ? raw : raw ? [raw] : []) as SauceJsHookDefinition[];
				defs.forEach((def, idx) => {
					if (!def || typeof def.run !== 'function') return;
					const events = (Array.isArray(def.on) ? def.on : [def.on])
						.map((e) => String(e ?? '').trim())
						.filter(Boolean);
					if (events.length === 0) return;

					const label = def.name?.trim() || file.name.replace(/\.mjs$/, '');
					const api = this.createHookApi(label);
					const debounceMs =
						typeof def.debounce === 'number' && Number.isFinite(def.debounce) && def.debounce > 0
							? def.debounce
							: 0;

					for (const ev of events) {
						const key = `js:${file.name}#${idx}:${ev}`;
						const invoke = (payload: unknown) => {
							if (this.disposed) return;
							void Promise.resolve()
								.then(() => def.run(payload, api))
								.catch((err) => {
									this.onError(`JS hook "${label}" (${file.name}) failed on "${ev}"`, err);
								});
						};
						const off = this.host.on(ev, (payload) => {
							if (debounceMs > 0) {
								this.debounceTimers.get(key)?.cancel();
								const timer = scheduleTimer(debounceMs, () => {
									this.debounceTimers.delete(key);
									invoke(payload);
								});
								this.debounceTimers.set(key, timer);
							} else {
								invoke(payload);
							}
						});
						this.jsHookUnsubs.push(off);
					}

					if (typeof def.dispose === 'function') {
						this.jsHookDisposers.push(def.dispose);
					}
					loaded.push({
						file: file.name,
						name: label,
						events,
						...(debounceMs > 0 ? { debounceMs } : {})
					});
				});
			} catch (err) {
				this.onError(`Failed loading JS hook "${file.name}"`, err);
			}
		}

		this.loadedJsHooks = loaded;
		return loaded;
	}

	private startHooksDirWatcher(): void {
		const Gio = getHostGI('Gio', '2.0');
		if (!Gio?.File?.new_for_path) return;
		try {
			const dir = Gio.File.new_for_path(this.hooksDir);
			if (!dir.query_exists(null)) return;
			const monitor = dir.monitor_directory(Gio.FileMonitorFlags?.NONE ?? 0, null);
			const sigId = monitor.connect('changed', (_m: any, file: any) => {
				if (this.disposed) return;
				const name = String(file?.get_basename?.() ?? '');
				if (name && !name.endsWith('.mjs')) return;
				this.jsReloadTimer?.cancel();
				this.jsReloadTimer = scheduleTimer(250, () => {
					this.jsReloadTimer = null;
					void this.reloadJsHooks().catch((err) => {
						this.onWarn(`reloadJsHooks failed: ${err}`);
					});
				});
			});
			this.hooksMonitorCleanup = () => {
				try {
					monitor.disconnect?.(sigId);
					monitor.cancel?.();
				} catch {
					// ignore
				}
			};
		} catch {
			// FileMonitor unavailable
		}
	}

	list(): Record<string, { commands: string[][]; timeoutMs?: number; debounceMs?: number }[]> {
		const out: Record<string, { commands: string[][]; timeoutMs?: number; debounceMs?: number }[]> = {};
		for (const [ev, entries] of Object.entries(this.hooksMap)) {
			out[ev] = entries.map((e) => ({
				commands: e.commands.map((c) => [...c]),
				...(e.timeoutMs !== undefined ? { timeoutMs: e.timeoutMs } : {}),
				...(e.debounceMs !== undefined ? { debounceMs: e.debounceMs } : {})
			}));
		}
		return out;
	}

	trigger(event: string, payload?: unknown): number {
		if (this.disposed) return 0;
		return this.scheduleConfigHooks(event, payload);
	}

	private syncConfigHooks(): void {
		const raw = this.host.config.hooks ?? {};
		const next: Record<string, HostHookEntry[]> = {};
		for (const [ev, entries] of Object.entries(raw)) {
			if (!Array.isArray(entries) || entries.length === 0) continue;
			next[ev] = entries.map((e) => ({
				commands: e.commands.map((cmd) => [...cmd]),
				...(e.timeoutMs !== undefined ? { timeoutMs: e.timeoutMs } : {}),
				...(e.debounceMs !== undefined ? { debounceMs: e.debounceMs } : {})
			}));
		}
		this.hooksMap = next;

		for (const [ev, off] of [...this.eventUnsubs.entries()]) {
			if (!this.hooksMap[ev]) {
				off();
				this.eventUnsubs.delete(ev);
			}
		}
		for (const ev of Object.keys(this.hooksMap)) {
			if (this.eventUnsubs.has(ev)) continue;
			const off = this.host.on(ev, (payload) => {
				this.trigger(ev, payload);
			});
			this.eventUnsubs.set(ev, off);
		}
	}

	private scheduleConfigHooks(event: string, payload: unknown): number {
		const entries = this.hooksMap[event];
		if (!entries || entries.length === 0) return 0;

		let scheduled = 0;
		for (let idx = 0; idx < entries.length; idx++) {
			const entry = entries[idx];
			if (!entry || entry.commands.length === 0) continue;
			scheduled += entry.commands.length;

			const debounceMs = entry.debounceMs ?? 0;
			const runEntry = () => {
				if (this.disposed) return;
				const envPatch = buildHookEnv(event, payload);
				const timeoutMs =
					entry.timeoutMs !== undefined ? entry.timeoutMs : this.defaultTimeoutMs;
				for (const rawArgv of entry.commands) {
					if (!Array.isArray(rawArgv) || rawArgv.length === 0) continue;
					const argv = expandArgvPlaceholders(rawArgv, envPatch);
					this.enqueueCommand(event, argv, envPatch, timeoutMs);
				}
			};

			if (debounceMs > 0) {
				const key = `${event}#${idx}`;
				const prev = this.debounceTimers.get(key);
				prev?.cancel();
				const timer = scheduleTimer(debounceMs, () => {
					this.debounceTimers.delete(key);
					runEntry();
				});
				this.debounceTimers.set(key, timer);
			} else {
				runEntry();
			}
		}

		return scheduled;
	}

	private enqueueCommand(
		event: string,
		argv: string[],
		envPatch: Record<string, string>,
		timeoutMs: number
	): void {
		const task = () => {
			if (this.disposed) {
				this.onCommandDone();
				return;
			}
			void this.executor(argv, envPatch, timeoutMs)
				.then((res) => {
					if (res.timedOut) {
						this.onWarn(
							`Hook "${event}" (${argv[0]}) timed out after ${timeoutMs}ms and was terminated.`
						);
					} else if (!res.ok) {
						const detail = res.stderr.trim();
						this.onWarn(
							`Hook "${event}" (${argv[0]}) exited with code ${res.exitCode ?? 'unknown'}${detail ? `: ${detail}` : ''}`
						);
					}
				})
				.catch((err) => {
					this.onError(`Hook "${event}" (${argv[0]}) execution failed`, err);
				})
				.finally(() => {
					this.onCommandDone();
				});
		};

		if (this.activeCount < this.maxConcurrency) {
			this.activeCount++;
			task();
		} else if (this.pendingQueue.length < MAX_PENDING_QUEUE) {
			this.pendingQueue.push(task);
		} else {
			this.onWarn(
				`Hook queue full (${MAX_PENDING_QUEUE}); dropping "${event}" command (${argv[0]}).`
			);
		}
	}

	private onCommandDone(): void {
		this.activeCount = Math.max(0, this.activeCount - 1);
		if (this.disposed) return;
		while (this.activeCount < this.maxConcurrency && this.pendingQueue.length > 0) {
			const next = this.pendingQueue.shift()!;
			this.activeCount++;
			next();
		}
	}

	private registerIpc(): void {
		const disposeScriptIpc = this.host.ipc.registerTarget(
			'script',
			{
				list: () => ({
					scriptsDir: this.hooksDir,
					scripts: this.listJsHooks().map((h) => ({
						...h,
						actions: Object.keys(this.scriptActions.get(h.name) ?? {})
					}))
				}),
				reload: async () => {
					const loaded = await this.reloadJsHooks();
					return { ok: true, count: loaded.length, scripts: loaded };
				},
				run: async (name?: string, action = 'run', ...args: string[]) => {
					const id = (name ?? '').trim();
					if (!id) throw new Error('Usage: script run <name> [action] [args...]');
					const map = this.scriptActions.get(id);
					const fn = map?.[action] ?? map?.default;
					if (!fn) {
						throw new Error(
							`Script "${id}" does not export action "${action}"`
						);
					}
					return await fn(...args);
				}
			},
			{
				list: {
					label: 'List Scripts',
					description: 'List loaded single-file scripts from ~/.config/sauce/scripts/',
					bindable: false
				},
				reload: {
					label: 'Reload Scripts',
					description: 'Reload single-file scripts from ~/.config/sauce/scripts/',
					bindable: false
				},
				run: {
					label: 'Run Script Action',
					description: 'Invoke an exported action on a loaded single-file script',
					argsHint: '<name> [action] [args...]',
					bindable: true
				}
			}
		);
		this.unsubs.push(disposeScriptIpc);

		const disposeIpc = this.host.ipc.registerTarget(
			'hooks',
			{
				list: () => ({
					config: this.list(),
					js: this.listJsHooks(),
					hooksDir: this.hooksDir
				}),
				reload: async () => {
					const loaded = await this.reloadJsHooks();
					return { ok: true, count: loaded.length, hooks: loaded };
				},
				emit: (eventName?: string, rawPayload?: string) => {
					const clean = (eventName ?? '').trim();
					if (!clean) {
						throw new Error('Usage: hooks emit <user:event> [jsonPayload]');
					}
					if (!clean.startsWith('user:') || clean.length <= 'user:'.length) {
						throw new Error(
							`Security policy: IPC hooks.emit is restricted to the "user:" event namespace (got "${clean}").`
						);
					}
					let payload: unknown = { timestamp: Date.now() };
					if (rawPayload && rawPayload.trim()) {
						try {
							payload = JSON.parse(rawPayload);
						} catch {
							payload = { value: rawPayload };
						}
					}
					this.host.emit(clean, payload);
					return { emitted: clean };
				}
			},
			{
				list: {
					label: 'List Hooks',
					description: 'List configured shell hooks and loaded JS hook modules',
					bindable: false
				},
				reload: {
					label: 'Reload Hooks',
					description: 'Reload user JS hook scripts from the hooks directory',
					bindable: false
				},
				emit: {
					label: 'Emit User Hook Event',
					description: 'Emit a user:* event onto the shell event bus',
					argsHint: '<user:event> [jsonPayload]',
					bindable: false
				}
			}
		);
		this.unsubs.push(disposeIpc);
	}
}
