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
import { getHostGI, getNodeBuiltin } from './env.ts';
import type { ShellHost } from './index.ts';

export interface HostHooksRunnerOptions {
	host: ShellHost;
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
					try {
						GLib.Source.remove(toRemove);
					} catch {
						// Ignore already-removed timer
					}
				}
			}
		};
	}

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
					for (const [k, v] of Object.entries(envPatch)) {
						launcher.setenv(k, v, true);
					}
					proc = launcher.spawnv(argv);
				} catch (err) {
					resolve({
						ok: false,
						exitCode: null,
						timedOut: false,
						stderr: err instanceof Error ? err.message : String(err)
					});
					return;
				}

				let settled = false;
				let timedOut = false;
				const handle: ActiveHookProcess = {
					kill() {
						try {
							proc.force_exit();
						} catch {
							// Ignore
						}
					}
				};
				activeProcs.add(handle);

				const timer =
					timeoutMs > 0
						? scheduleTimer(timeoutMs, () => {
								if (settled) return;
								timedOut = true;
								handle.kill();
							})
						: null;

				proc.communicate_utf8_async(null, null, (p: any, res: any) => {
					timer?.cancel();
					activeProcs.delete(handle);
					if (settled) return;
					settled = true;
					let stderr = '';
					try {
						const [, , errText] = p.communicate_utf8_finish(res);
						if (typeof errText === 'string') {
							stderr = errText.slice(0, MAX_STDERR_BYTES);
						}
					} catch {
						// Ignore communicate errors after force_exit
					}
					let exitCode: number | null;
					try {
						exitCode = p.get_if_exited() ? Number(p.get_exit_status()) : null;
					} catch {
						exitCode = null;
					}
					resolve({
						ok: !timedOut && exitCode === 0,
						exitCode,
						timedOut,
						stderr
					});
				});
			});
		}

		const cp = getNodeBuiltin<typeof import('node:child_process')>('node:child_process');
		if (cp) {
			return await new Promise<HookExecutionResult>((resolve) => {
				let child: ReturnType<typeof cp.spawn>;
				try {
					child = cp.spawn(argv[0], argv.slice(1), {
						stdio: ['ignore', 'ignore', 'pipe'],
						env: { ...process.env, ...envPatch }
					});
				} catch (err) {
					resolve({
						ok: false,
						exitCode: null,
						timedOut: false,
						stderr: err instanceof Error ? err.message : String(err)
					});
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
							// Ignore
						}
					}
				};
				activeProcs.add(handle);

				child.stderr?.on('data', (chunk: Buffer | string) => {
					if (stderr.length < MAX_STDERR_BYTES) {
						stderr += String(chunk).slice(0, MAX_STDERR_BYTES - stderr.length);
					}
				});

				const timer =
					timeoutMs > 0
						? scheduleTimer(timeoutMs, () => {
								if (settled) return;
								timedOut = true;
								handle.kill();
							})
						: null;

				child.on('error', (err) => {
					timer?.cancel();
					activeProcs.delete(handle);
					if (settled) return;
					settled = true;
					resolve({ ok: false, exitCode: null, timedOut, stderr: err.message });
				});

				child.on('close', (code) => {
					timer?.cancel();
					activeProcs.delete(handle);
					if (settled) return;
					settled = true;
					resolve({
						ok: !timedOut && code === 0,
						exitCode: typeof code === 'number' ? code : null,
						timedOut,
						stderr
					});
				});
			});
		}

		onWarn(`No subprocess runner available to execute hook command "${argv[0]}".`);
		return { ok: false, exitCode: null, timedOut: false, stderr: 'No subprocess runner available' };
	};
}

/** Opaque Layer-1 event hooks runner bound to `host.config.hooks`. */
export class HostHooksRunner {
	private readonly host: ShellHost;
	private readonly maxConcurrency: number;
	private readonly defaultTimeoutMs: number;
	private readonly onWarn: (msg: string) => void;
	private readonly onError: (msg: string, err?: unknown) => void;
	private readonly executor: HookCommandExecutor;

	private hooksMap: Record<string, HostHookEntry[]> = {};
	private readonly eventUnsubs = new Map<string, () => void>();
	private readonly unsubs: Array<() => void> = [];
	private readonly debounceTimers = new Map<string, TimerHandle>();
	private readonly activeProcs = new Set<ActiveHookProcess>();
	private readonly pendingQueue: Array<() => void> = [];
	private activeCount = 0;
	private started = false;
	private disposed = false;

	constructor(options: HostHooksRunnerOptions) {
		this.host = options.host;
		this.maxConcurrency = Math.max(1, options.maxConcurrency ?? DEFAULT_MAX_CONCURRENCY);
		this.defaultTimeoutMs = Math.max(0, options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS);
		this.onWarn = options.onWarn ?? ((msg) => console.warn(`[shell-hooks] ${msg}`));
		this.onError = options.onError ?? ((msg, err) => console.error(`[shell-hooks] ${msg}`, err));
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
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		this.started = false;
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
		const disposeIpc = this.host.ipc.registerTarget('hooks', {
			list: () => this.list(),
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
		});
		this.unsubs.push(disposeIpc);
	}
}
