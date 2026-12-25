/**
 * Generic `sauce-core` Worker Supervisor (`src/host/worker-host.ts`).
 *
 * - Layer-1 pure host module (ZERO imports from `src/modules/`).
 * - Lazily spawns `dist/sauce-core` (native Bun AOT/compiled binary), `bun run dist/sauce-core.mjs`,
 *   or `node dist/sauce-core.mjs` via an injected process adapter (`#sys/process` in GJS,
 *   or pure Node built-ins via `getNodeBuiltin` in headless tests) once a `"runtime": "worker"`
 *   module loads, multiplexing module `call` / `event` / `rpc` frames over one supervised process.
 * - Honors `SAUCE_WORKER_RUNTIME=aot|bun|node` env override (`getEnv('SAUCE_WORKER_RUNTIME')`).
 * - Automatically respawns on worker crashes with bounded exponential backoff and reloads
 *   all active worker modules seamlessly.
 */

import {
	fileExistsSync,
	getEnv,
	getHomeDir,
	getNodeBuiltin,
	isExecutableSync,
	logHostError,
	logHostWarn,
	readTextFileSync
} from './env.ts';
import type {
	HostScope,
	WorkerEventMessage,
	WorkerRpcHandler,
	WorkerRuntimeBridge,
	WorkerRuntimeKind,
	WorkerRuntimeStatus
} from './types.ts';

export interface WorkerChildProcess {
	readonly pid: number | null;
	readonly stdoutLines: AsyncIterable<string>;
	readonly stderrLines: AsyncIterable<string>;
	readonly exited: Promise<{ readonly code: number; readonly signal?: string }>;
	writeStdin(data: string | Uint8Array): Promise<void>;
	closeStdin(): Promise<void>;
	kill(signal?: 'SIGTERM' | 'SIGKILL' | 'SIGINT' | 'SIGHUP' | 'SIGUSR1' | 'SIGUSR2'): void;
}

export interface WorkerProcessAdapter {
	spawn(
		argv: readonly string[],
		opts?: {
			readonly stdout?: 'pipe' | 'ignore';
			readonly stderr?: 'pipe' | 'ignore';
			readonly isolate?: 'background' | 'app' | false;
		}
	): WorkerChildProcess;
	which(binary: string): string | null;
}

const DEFAULT_CALL_TIMEOUT_MS = 15_000;
const MAX_WRITE_QUEUE_DEPTH = 1024;
const SHUTDOWN_WRITE_TIMEOUT_MS = 1500;
const SIGKILL_ESCALATION_MS = 2000;

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
	return new Promise<void>((resolve) => {
		// sauce-lint-allow core/no-raw-js-timers: bounded await helper cleared on promise settle
		const timer = setTimeout(resolve, ms);
		promise.then(
			() => {
				clearTimeout(timer);
				resolve();
			},
			() => {
				clearTimeout(timer);
				resolve();
			}
		);
	});
}

export interface SauceCoreWorkerHostOptions {
	readonly distDir?: string;
	readonly coreScriptPath?: string;
	readonly nativeCorePath?: string;
	readonly processAdapter?: WorkerProcessAdapter;
	readonly defaultCallTimeoutMs?: number;
	readonly onWarn?: (message: string) => void;
	readonly onError?: (message: string, err?: unknown) => void;
	readonly onEvent?: (topic: 'worker:ready' | 'worker:restarting', payload: any) => void;
}

function createLineQueue() {
	const buffered: string[] = [];
	const waiters: Array<{
		resolve: (res: IteratorResult<string>) => void;
		reject: (err: unknown) => void;
	}> = [];
	let closed = false;

	return {
		push(line: string) {
			if (closed) return;
			const w = waiters.shift();
			if (w) w.resolve({ value: line, done: false });
			else buffered.push(line);
		},
		close() {
			if (closed) return;
			closed = true;
			while (waiters.length > 0) {
				waiters.shift()!.resolve({ value: undefined as any, done: true });
			}
		},
		iterable: {
			[Symbol.asyncIterator](): AsyncIterator<string> {
				return {
					next(): Promise<IteratorResult<string>> {
						if (buffered.length > 0) {
							return Promise.resolve({ value: buffered.shift()!, done: false });
						}
						if (closed) {
							return Promise.resolve({ value: undefined as any, done: true });
						}
						return new Promise((resolve, reject) => {
							waiters.push({ resolve, reject });
						});
					}
				};
			}
		}
	};
}

function buildNodeFallbackProcessAdapter(): WorkerProcessAdapter | null {
	const cp = getNodeBuiltin<typeof import('node:child_process')>('node:child_process');
	const rlMod = getNodeBuiltin<typeof import('node:readline')>('node:readline');
	const fsMod = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	const pathMod = getNodeBuiltin<typeof import('node:path')>('node:path');
	if (!cp || !rlMod || !fsMod || !pathMod) return null;

	const isExecFile = (p: string): boolean => {
		try {
			fsMod.accessSync(p, fsMod.constants.X_OK);
			return !fsMod.statSync(p).isDirectory();
		} catch {
			return false;
		}
	};

	return {
		which(binary: string): string | null {
			if (!binary) return null;
			if (binary.includes('/')) return isExecFile(binary) ? binary : null;
			const pathVar = getEnv('PATH') ?? '';
			for (const dir of pathVar.split(pathMod.delimiter)) {
				if (!dir) continue;
				const candidate = pathMod.join(dir, binary);
				if (isExecFile(candidate)) return candidate;
			}
			return null;
		},
		spawn(argv) {
			const child = cp.spawn(argv[0]!, argv.slice(1), {
				stdio: ['pipe', 'pipe', 'pipe']
			});
			const outQueue = createLineQueue();
			const errQueue = createLineQueue();

			if (child.stdout) {
				const rl = rlMod.createInterface({ input: child.stdout, crlfDelay: Infinity });
				rl.on('line', (line) => outQueue.push(line));
				rl.on('close', () => outQueue.close());
			} else {
				outQueue.close();
			}

			if (child.stderr) {
				const rl = rlMod.createInterface({ input: child.stderr, crlfDelay: Infinity });
				rl.on('line', (line) => errQueue.push(line));
				rl.on('close', () => errQueue.close());
			} else {
				errQueue.close();
			}

			const exited = new Promise<{ readonly code: number; readonly signal?: string }>((resolve) => {
				let settled = false;
				const done = (code: number, signal?: string) => {
					if (settled) return;
					settled = true;
					outQueue.close();
					errQueue.close();
					resolve({ code, ...(signal ? { signal } : {}) });
				};
				child.once('close', (code, signal) => {
					done(typeof code === 'number' ? code : -1, signal ?? undefined);
				});
				child.once('error', () => {
					done(-1);
				});
			});

			return {
				pid: typeof child.pid === 'number' ? child.pid : null,
				stdoutLines: outQueue.iterable,
				stderrLines: errQueue.iterable,
				exited,
				writeStdin(data: string | Uint8Array): Promise<void> {
					if (!child.stdin || child.stdin.destroyed) return Promise.resolve();
					return new Promise((resolve) => {
						try {
							const ok = child.stdin!.write(data, () => resolve());
							if (ok) resolve();
						} catch {
							resolve();
						}
					});
				},
				closeStdin(): Promise<void> {
					if (!child.stdin || child.stdin.destroyed) return Promise.resolve();
					return new Promise((resolve) => {
						try {
							child.stdin!.end(() => resolve());
						} catch {
							resolve();
						}
					});
				},
				kill(signal = 'SIGTERM') {
					try {
						child.kill(signal);
					} catch {
						// ignore
					}
				}
			};
		}
	};
}

function resolveProcessAdapter(explicit?: WorkerProcessAdapter): WorkerProcessAdapter | null {
	if (explicit) return explicit;
	const rt = (globalThis as Record<string, any>).__SHELL_RUNTIME__;
	const bridged = rt?.['#sys/process'];
	if (bridged && typeof bridged.spawn === 'function' && typeof bridged.which === 'function') {
		return bridged as WorkerProcessAdapter;
	}
	return buildNodeFallbackProcessAdapter();
}

interface PendingCall {
	readonly resolve: (value: unknown) => void;
	readonly reject: (err: Error) => void;
	readonly timer?: ReturnType<typeof setTimeout>;
}

function getScriptDirFromMeta(): string {
	try {
		const url = import.meta?.url ?? '';
		if (url.startsWith('file://')) {
			const clean = decodeURIComponent(url.slice('file://'.length));
			const slash = clean.lastIndexOf('/');
			return slash > 0 ? clean.slice(0, slash) : '';
		}
	} catch {
		// ignore
	}
	return '';
}

/** Resolves the bundled worker script (`worker.mjs`) for a `"runtime": "worker"` module. */
export function resolveModuleWorkerEntry(
	moduleId: string,
	modulePathOrDir?: string,
	distDir?: string
): string | null {
	const candidates: string[] = [];
	const cleanDir = modulePathOrDir
		? modulePathOrDir.replace(/\/[^/]+\.(ts|svelte\.ts|mjs|js|svelte)$/, '').replace(/\/+$/, '')
		: '';

	if (cleanDir) {
		candidates.push(`${cleanDir}/worker.mjs`);
		// Support live `$SAUCE_MODULES_DIR=.../src/modules/<id>` mapping cleanly to repo `dist/modules/<id>/worker.mjs`
		const srcMarker = `/src/modules/${moduleId}`;
		const srcIdx = cleanDir.lastIndexOf(srcMarker);
		if (srcIdx >= 0) {
			const repoRoot = cleanDir.slice(0, srcIdx);
			candidates.push(`${repoRoot}/dist/modules/${moduleId}/worker.mjs`);
		}
	}
	if (distDir) {
		candidates.push(`${distDir.replace(/\/+$/, '')}/modules/${moduleId}/worker.mjs`);
	}
	const pwd = getEnv('PWD');
	if (pwd) {
		candidates.push(`${pwd.replace(/\/+$/, '')}/dist/modules/${moduleId}/worker.mjs`);
	}
	if (cleanDir) {
		candidates.push(`${cleanDir}/worker.js`);
	}

	for (const candidate of candidates) {
		try {
			if (fileExistsSync(candidate)) return candidate;
		} catch {
			// ignore stat failures
		}
	}
	return null;
}

function detectNativeRuntimeKind(
	nativeCorePath: string,
	override?: string
): 'bun-aot' | 'bun-compiled' {
	const rawMeta = readTextFileSync(`${nativeCorePath}.meta.json`);
	if (rawMeta) {
		try {
			const parsed = JSON.parse(rawMeta) as { runtime?: unknown; mode?: unknown };
			if (parsed.runtime === 'bun-aot' || parsed.runtime === 'bun-compiled') {
				return parsed.runtime;
			}
			if (parsed.mode === 'aot') return 'bun-aot';
			if (parsed.mode === 'bytecode' || parsed.mode === 'compile') return 'bun-compiled';
		} catch {
			// ignore malformed metadata
		}
	}
	if (override === 'aot' || override === 'bun-aot') return 'bun-aot';
	return 'bun-compiled';
}

function resolveBunBinary(procAdapter: WorkerProcessAdapter): string | null {
	const fromPath = procAdapter.which('bun');
	if (fromPath) return fromPath;
	const home = getEnv('HOME') ?? getHomeDir();
	if (home) {
		const homeBun = `${home.replace(/\/+$/, '')}/.bun/bin/bun`;
		const fromHome = procAdapter.which(homeBun);
		if (fromHome) return fromHome;
	}
	return null;
}

export class SauceCoreWorkerHost {
	private readonly distDir?: string;
	private readonly explicitCorePath?: string;
	private readonly explicitNativeCorePath?: string;
	private readonly explicitProcessAdapter?: WorkerProcessAdapter;
	private readonly defaultCallTimeoutMs: number;
	private readonly onWarn: (msg: string) => void;
	private readonly onError: (msg: string, err?: unknown) => void;
	private readonly onEvent?: (topic: 'worker:ready' | 'worker:restarting', payload: any) => void;

	private child: WorkerChildProcess | null = null;
	private _pid: number | null = null;
	private currentRuntime: WorkerRuntimeKind | undefined = undefined;
	private warnedRuntimeOverride = false;
	private _crashCount = 0;
	private readonly crashTimestamps: number[] = [];
	private disposed = false;
	private manualStopping = false;
	private suppressNextReadyEvent = false;

	private startPromise: Promise<boolean> | null = null;
	private restartPromise: Promise<boolean> | null = null;
	private readyResolve: ((ok: boolean) => void) | null = null;
	private readyTimer: ReturnType<typeof setTimeout> | null = null;
	private restartBackoffTimer: ReturnType<typeof setTimeout> | null = null;
	private restartBackoffResolve: (() => void) | null = null;
	private writeChain: Promise<void> = Promise.resolve();
	private writeQueueDepth = 0;
	private reqSeq = 0;

	private readonly pendingCalls = new Map<string, PendingCall>();
	private readonly registeredModules = new Map<string, string>();
	private readonly eventListeners = new Map<string, Set<(msg: WorkerEventMessage) => void>>();
	private readonly rpcHandlers = new Map<string, WorkerRpcHandler>();

	constructor(options: SauceCoreWorkerHostOptions = {}) {
		this.distDir = options.distDir;
		this.explicitCorePath = options.coreScriptPath;
		this.explicitNativeCorePath = options.nativeCorePath;
		this.explicitProcessAdapter = options.processAdapter;
		this.defaultCallTimeoutMs = options.defaultCallTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
		this.onWarn = options.onWarn ?? ((m) => logHostWarn('worker-host', m));
		this.onError = options.onError ?? ((m, err) => logHostError('worker-host', m, err));
		this.onEvent = options.onEvent;
	}

	get running(): boolean {
		return this.child !== null && !this.disposed;
	}

	get pid(): number | null {
		return this._pid;
	}

	get crashCount(): number {
		return this._crashCount;
	}

	status(): WorkerRuntimeStatus {
		return {
			running: this.running,
			pid: this._pid,
			crashCount: this._crashCount,
			loadedModules: [...this.registeredModules.keys()],
			...(this.currentRuntime ? { runtime: this.currentRuntime } : {})
		};
	}

	resolveNativeCorePath(allowWhenExplicitScript = false): string | null {
		const explicitIsScript = Boolean(
			this.explicitCorePath && /\.(?:m?js|cjs|m?ts|tsx)$/i.test(this.explicitCorePath)
		);
		if (explicitIsScript && !this.explicitNativeCorePath && !allowWhenExplicitScript) {
			return null;
		}

		if (this.explicitNativeCorePath) {
			return fileExistsSync(this.explicitNativeCorePath) && isExecutableSync(this.explicitNativeCorePath)
				? this.explicitNativeCorePath
				: null;
		}

		const candidates: string[] = [];
		if (this.explicitCorePath) {
			if (!explicitIsScript) {
				candidates.push(this.explicitCorePath);
			} else if (allowWhenExplicitScript) {
				candidates.push(this.explicitCorePath.replace(/\.(?:m?js|cjs|m?ts|tsx)$/i, ''));
			}
		}
		if (this.distDir) {
			const cleanDist = this.distDir.replace(/\/+$/, '');
			const distNative = `${cleanDist}/sauce-core`;
			if (fileExistsSync(distNative) && isExecutableSync(distNative)) {
				return distNative;
			}
			// If an explicit distDir already ships sauce-core.mjs without sauce-core, don't escape to another dir
			if (fileExistsSync(`${cleanDist}/sauce-core.mjs`)) {
				return null;
			}
		}

		const scriptDir = getScriptDirFromMeta();
		if (scriptDir) {
			candidates.push(`${scriptDir}/sauce-core`);
			candidates.push(`${scriptDir}/../../dist/sauce-core`);
		}
		const pwd = getEnv('PWD');
		if (pwd) {
			candidates.push(`${pwd.replace(/\/+$/, '')}/dist/sauce-core`);
		}
		const home = getEnv('HOME') ?? getHomeDir();
		if (home) {
			candidates.push(`${home.replace(/\/+$/, '')}/.local/share/sauce/sauce-core`);
		}

		for (const c of candidates) {
			try {
				if (fileExistsSync(c) && isExecutableSync(c)) return c;
			} catch {
				// ignore
			}
		}
		return null;
	}

	resolveCoreScriptPath(): string | null {
		const candidates: string[] = [];
		if (this.explicitCorePath) candidates.push(this.explicitCorePath);
		if (this.distDir) candidates.push(`${this.distDir.replace(/\/+$/, '')}/sauce-core.mjs`);

		const scriptDir = getScriptDirFromMeta();
		if (scriptDir) {
			candidates.push(`${scriptDir}/sauce-core.mjs`);
			candidates.push(`${scriptDir}/../../dist/sauce-core.mjs`);
		}
		const pwd = getEnv('PWD');
		if (pwd) {
			candidates.push(`${pwd.replace(/\/+$/, '')}/dist/sauce-core.mjs`);
		}
		const home = getEnv('HOME');
		if (home) {
			candidates.push(`${home.replace(/\/+$/, '')}/.local/share/sauce/sauce-core.mjs`);
		}

		for (const c of candidates) {
			try {
				if (fileExistsSync(c)) return c;
			} catch {
				// ignore
			}
		}
		return null;
	}

	private resolveWorkerLaunch(
		procAdapter: WorkerProcessAdapter
	): { argv: string[]; runtime: WorkerRuntimeKind } | null {
		const rawOverride = (getEnv('SAUCE_WORKER_RUNTIME') ?? '').trim().toLowerCase();

		if (rawOverride === 'node') {
			const nodeBin = procAdapter.which('node');
			const corePath = this.resolveCoreScriptPath();
			if (!nodeBin || !corePath) {
				this.onWarn(
					!nodeBin
						? 'SAUCE_WORKER_RUNTIME=node requested, but node binary not found; running in-process fallback.'
						: 'SAUCE_WORKER_RUNTIME=node requested, but dist/sauce-core.mjs not found; running in-process fallback.'
				);
				return null;
			}
			return { argv: [nodeBin, corePath], runtime: 'node' };
		}

		if (rawOverride === 'bun') {
			const bunBin = resolveBunBinary(procAdapter);
			const corePath = this.resolveCoreScriptPath();
			if (bunBin && corePath) {
				return { argv: [bunBin, 'run', corePath], runtime: 'bun' };
			}
			if (!bunBin && corePath) {
				const nodeBin = procAdapter.which('node');
				if (nodeBin) {
					this.onWarn(
						'SAUCE_WORKER_RUNTIME=bun requested, but bun binary not found; falling back to node.'
					);
					return { argv: [nodeBin, corePath], runtime: 'node' };
				}
			}
			this.onWarn(
				!corePath
					? 'dist/sauce-core.mjs not found; worker modules running in-process fallback.'
					: 'Neither bun nor node binary found; worker modules running in-process fallback.'
			);
			return null;
		}

		const forceAot = rawOverride === 'aot' || rawOverride === 'bun-aot';
		if (rawOverride && !forceAot && !this.warnedRuntimeOverride) {
			this.warnedRuntimeOverride = true;
			this.onWarn(`Unknown SAUCE_WORKER_RUNTIME="${rawOverride}"; using automatic runtime resolution.`);
		}

		const nativePath = this.resolveNativeCorePath(forceAot);
		if (nativePath) {
			return {
				argv: [nativePath],
				runtime: detectNativeRuntimeKind(nativePath, rawOverride)
			};
		}
		if (forceAot) {
			this.onWarn(
				'SAUCE_WORKER_RUNTIME=aot requested, but executable dist/sauce-core not found; falling back to script runtime.'
			);
		}

		const corePath = this.resolveCoreScriptPath();
		const bunBin = resolveBunBinary(procAdapter);
		if (bunBin && corePath) {
			return { argv: [bunBin, 'run', corePath], runtime: 'bun' };
		}

		const nodeBin = procAdapter.which('node');
		if (nodeBin && corePath) {
			return { argv: [nodeBin, corePath], runtime: 'node' };
		}

		this.onWarn(
			!corePath
				? 'dist/sauce-core(.mjs) not found; worker modules running in-process fallback.'
				: 'Neither bun nor node binary found; worker modules running in-process fallback.'
		);
		return null;
	}

	private sendFrame(frame: Record<string, unknown>): boolean {
		const target = this.child;
		if (!target) return false;
		if (this.writeQueueDepth >= MAX_WRITE_QUEUE_DEPTH) {
			this.onWarn('sauce-core worker write queue full; dropping frame.');
			return false;
		}
		const line = `${JSON.stringify(frame)}\n`;
		this.writeQueueDepth += 1;
		this.writeChain = this.writeChain.then(
			() => {
				if (this.child !== target) return;
				return target.writeStdin(line).catch(() => {});
			},
			() => {
				if (this.child !== target) return;
				return target.writeStdin(line).catch(() => {});
			}
		).finally(() => {
			this.writeQueueDepth -= 1;
		});
		return true;
	}

	async ensureStarted(): Promise<boolean> {
		if (this.disposed) return false;
		if (getEnv('SAUCE_NO_WORKER') === '1') return false;
		if (this.child && this.startPromise) return this.startPromise;

		const procAdapter = resolveProcessAdapter(this.explicitProcessAdapter);
		if (!procAdapter) {
			this.onWarn('Process adapter unavailable; worker modules running in-process fallback.');
			return false;
		}
		const launch = this.resolveWorkerLaunch(procAdapter);
		if (!launch) {
			return false;
		}

		let child: WorkerChildProcess;
		try {
			child = procAdapter.spawn(launch.argv, {
				stdout: 'pipe',
				stderr: 'pipe',
				isolate: 'background'
			});
		} catch (err) {
			this.onWarn(`Failed spawning sauce-core worker: ${err instanceof Error ? err.message : String(err)}`);
			return false;
		}

		this.child = child;
		this._pid = child.pid ?? null;
		this.currentRuntime = launch.runtime;

		this.startPromise = new Promise<boolean>((resolve) => {
			this.readyResolve = resolve;
			// sauce-lint-allow core/no-raw-js-timers: worker readiness timeout tracked in this.readyTimer and cleared on ready/cleanupChildOnly()
			this.readyTimer = setTimeout(() => {
				this.readyTimer = null;
				if (this.child === child) {
					this.child = null;
					this._pid = null;
					this.currentRuntime = undefined;
					this.startPromise = null;
				}
				if (this.readyResolve) {
					const fn = this.readyResolve;
					this.readyResolve = null;
					fn(false);
				}
				this.rejectAllPending('sauce-core worker startup timed out');
				this.onWarn('sauce-core worker did not become ready within 5000ms; terminating.');
				try {
					child.kill('SIGTERM');
				} catch {
					// ignore
				}
				// sauce-lint-allow core/no-raw-js-timers: startup timeout SIGKILL escalation cleared on child.exited
				const killTimer = setTimeout(() => {
					try {
						child.kill('SIGKILL');
					} catch {
						// ignore
					}
				}, 2000);
				void child.exited.then(
					() => clearTimeout(killTimer),
					() => clearTimeout(killTimer)
				);
			}, 5000);
		});

		void this.pumpStdout(child);
		void this.pumpStderr(child);
		void this.watchExit(child);

		return this.startPromise;
	}

	private async pumpStdout(target: WorkerChildProcess): Promise<void> {
		try {
			for await (const rawLine of target.stdoutLines) {
				if (this.child !== target) break;
				const trimmed = rawLine.trim();
				if (!trimmed) continue;
				let parsed: Record<string, unknown>;
				try {
					parsed = JSON.parse(trimmed) as Record<string, unknown>;
				} catch {
					continue;
				}
				this.handleFrame(parsed);
			}
		} catch {
			// stream closed
		}
	}

	private async pumpStderr(target: WorkerChildProcess): Promise<void> {
		try {
			for await (const rawLine of target.stderrLines) {
				if (this.child !== target) break;
				const trimmed = rawLine.trim();
				if (trimmed) {
					this.onWarn(trimmed);
				}
			}
		} catch {
			// stream closed
		}
	}

	private async watchExit(target: WorkerChildProcess): Promise<void> {
		try {
			await target.exited;
		} catch {
			// ignore
		}
		if (this.child !== target) return;

		if (this.readyTimer) {
			clearTimeout(this.readyTimer);
			this.readyTimer = null;
		}
		if (this.restartBackoffTimer) {
			clearTimeout(this.restartBackoffTimer);
			this.restartBackoffTimer = null;
		}
		if (this.restartBackoffResolve) {
			const fn = this.restartBackoffResolve;
			this.restartBackoffResolve = null;
			fn();
		}
		if (this.readyResolve) {
			const fn = this.readyResolve;
			this.readyResolve = null;
			fn(false);
		}

		this.child = null;
		this._pid = null;
		this.currentRuntime = undefined;
		this.startPromise = null;
		this.rejectAllPending('sauce-core worker exited unexpectedly');

		if (this.disposed || this.manualStopping || this.registeredModules.size === 0) {
			return;
		}

		await this.recoverAfterCrash();
	}

	private rejectAllPending(message: string): void {
		for (const p of this.pendingCalls.values()) {
			if (p.timer) clearTimeout(p.timer);
			p.reject(new Error(message));
		}
		this.pendingCalls.clear();
	}

	private recoverAfterCrash(): Promise<boolean> {
		if (this.restartPromise) return this.restartPromise;
		const promise = (async () => {
			const now = Date.now();
			this._crashCount += 1;
			this.crashTimestamps.push(now);
			while (this.crashTimestamps.length > 0 && now - this.crashTimestamps[0]! > 60_000) {
				this.crashTimestamps.shift();
			}

			if (this.crashTimestamps.length > 5) {
				this.onError('sauce-core crashed more than 5 times in 60s; halting auto-restart.');
				return false;
			}

			const backoffMs = [200, 500, 1500, 3000][Math.min(3, this.crashTimestamps.length - 1)] ?? 1500;
			this.onEvent?.('worker:restarting', { crashCount: this._crashCount, backoffMs });

			await new Promise<void>((resolve) => {
				this.restartBackoffResolve = resolve;
				// sauce-lint-allow core/no-raw-js-timers: crash-restart backoff timer tracked in restartBackoffTimer and cleared in cleanupChildOnly()/stop()
				this.restartBackoffTimer = setTimeout(() => {
					this.restartBackoffTimer = null;
					this.restartBackoffResolve = null;
					resolve();
				}, backoffMs);
			});
			if (this.disposed || this.manualStopping) return false;

			return this.reloadRegisteredModules();
		})().finally(() => {
			if (this.restartPromise === promise) {
				this.restartPromise = null;
			}
		});
		this.restartPromise = promise;
		return promise;
	}

	private async reloadRegisteredModules(): Promise<boolean> {
		const hadModules = this.registeredModules.size > 0;
		this.suppressNextReadyEvent = hadModules;
		const ok = await this.ensureStarted().finally(() => {
			this.suppressNextReadyEvent = false;
		});
		if (!ok) return false;
		for (const [moduleId, entryPath] of this.registeredModules.entries()) {
			try {
				await this.sendControl('loadModule', { moduleId, entryPath });
			} catch (err) {
				this.onError(`Failed reloading worker module "${moduleId}"`, err);
			}
		}
		if (hadModules) {
			this.onEvent?.('worker:ready', { pid: this._pid, crashCount: this._crashCount });
		}
		return true;
	}

	private handleFrame(msg: Record<string, unknown>): void {
		const type = String(msg.type ?? '');

		if (type === 'ready') {
			this._pid = typeof msg.pid === 'number' ? msg.pid : this._pid;
			if (this.readyTimer) {
				clearTimeout(this.readyTimer);
				this.readyTimer = null;
			}
			if (this.readyResolve) {
				const fn = this.readyResolve;
				this.readyResolve = null;
				fn(true);
			}
			if (this.suppressNextReadyEvent) {
				this.suppressNextReadyEvent = false;
			} else {
				this.onEvent?.('worker:ready', { pid: this._pid, crashCount: this._crashCount });
			}
			return;
		}

		if (type === 'reply') {
			const id = String(msg.id ?? '');
			const pending = this.pendingCalls.get(id);
			if (!pending) return;
			this.pendingCalls.delete(id);
			if (pending.timer) clearTimeout(pending.timer);
			if (typeof msg.error === 'string' && msg.error) {
				pending.reject(new Error(msg.error));
			} else {
				pending.resolve(msg.result);
			}
			return;
		}

		if (type === 'event') {
			const service = String(msg.service ?? '');
			const topic = String(msg.topic ?? '');
			const set = this.eventListeners.get(service);
			if (!set || set.size === 0) return;
			const eventMsg: WorkerEventMessage = { topic, payload: msg.payload };
			for (const cb of [...set]) {
				try {
					cb(eventMsg);
				} catch (err) {
					this.onError(`Worker event listener error on "${service}:${topic}"`, err);
				}
			}
			return;
		}

		if (type === 'rpc') {
			const id = String(msg.id ?? '');
			const service = String(msg.service ?? '');
			const method = String(msg.method ?? '');
			const payload =
				msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
					? (msg.payload as Record<string, unknown>)
					: {};
			const handler = this.rpcHandlers.get(service);
			if (!handler) {
				this.sendFrame({
					type: 'rpcReply',
					id,
					error: `No RPC handler registered for worker "${service}"`
				});
				return;
			}
			Promise.resolve()
				.then(() => handler(method, payload))
				.then(
					(result) => {
						this.sendFrame({ type: 'rpcReply', id, result });
					},
					(err) => {
						this.sendFrame({
							type: 'rpcReply',
							id,
							error: err instanceof Error ? err.message : String(err)
						});
					}
				);
		}
	}

	private sendControl(
		type: string,
		extra: Record<string, unknown>,
		timeoutMs: number = this.defaultCallTimeoutMs
	): Promise<unknown> {
		const id = `ctl-${++this.reqSeq}`;
		return new Promise((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? // sauce-lint-allow core/no-raw-js-timers: control RPC timeout tracked in pendingCalls and cleared on reply/send-fail/stop
						setTimeout(() => {
							this.pendingCalls.delete(id);
							reject(new Error(`sauce-core control "${type}" timed out after ${timeoutMs}ms`));
						}, timeoutMs)
					: undefined;
			this.pendingCalls.set(id, { resolve, reject, timer });
			if (!this.sendFrame({ type, id, ...extra })) {
				if (timer) clearTimeout(timer);
				this.pendingCalls.delete(id);
				reject(new Error(`sauce-core worker is not running for "${type}"`));
			}
		});
	}

	async loadModule(moduleId: string, entryPath: string): Promise<boolean> {
		const prevEntry = this.registeredModules.get(moduleId);
		this.registeredModules.set(moduleId, entryPath);
		const rollback = () => {
			if (prevEntry === undefined) {
				this.registeredModules.delete(moduleId);
			} else {
				this.registeredModules.set(moduleId, prevEntry);
			}
		};
		try {
			const ok = await this.ensureStarted();
			if (!ok) {
				rollback();
				return false;
			}
			await this.sendControl('loadModule', { moduleId, entryPath });
			return true;
		} catch (err) {
			rollback();
			throw err;
		}
	}

	async unloadModule(moduleId: string): Promise<void> {
		this.registeredModules.delete(moduleId);
		if (!this.running) return;
		try {
			await this.sendControl('unloadModule', { moduleId });
		} catch {
			// ignore if already exited
		}
	}

	private async dispatchCall<T = unknown>(
		service: string,
		method: string,
		timeoutMs: number,
		args: unknown[]
	): Promise<T> {
		while (this.restartPromise) {
			const ok = await this.restartPromise;
			if (!ok) {
				throw new Error(`sauce-core worker unavailable for "${service}.${method}"`);
			}
		}
		if (!this.running) {
			if (this.registeredModules.has(service)) {
				const promise = this.reloadRegisteredModules().finally(() => {
					if (this.restartPromise === promise) {
						this.restartPromise = null;
					}
				});
				this.restartPromise = promise;
				const ok = await promise;
				if (!ok) throw new Error(`sauce-core worker unavailable for "${service}.${method}"`);
			} else {
				throw new Error(`sauce-core worker is not running for "${service}.${method}"`);
			}
		}
		if (this.startPromise) {
			const ok = await this.startPromise;
			if (!ok) throw new Error(`sauce-core worker unavailable for "${service}.${method}"`);
		}
		const id = `req-${++this.reqSeq}`;
		return new Promise<T>((resolve, reject) => {
			const timer =
				timeoutMs > 0
					? // sauce-lint-allow core/no-raw-js-timers: worker call timeout tracked in pendingCalls and cleared on reply/send-fail/stop
						setTimeout(() => {
							this.pendingCalls.delete(id);
							reject(
								new Error(
									`sauce-core worker call "${service}.${method}" timed out after ${timeoutMs}ms`
								)
							);
						}, timeoutMs)
					: undefined;
			this.pendingCalls.set(id, {
				resolve: resolve as (value: unknown) => void,
				reject,
				timer
			});
			if (!this.sendFrame({ type: 'call', id, service, method, args })) {
				if (timer) clearTimeout(timer);
				this.pendingCalls.delete(id);
				reject(new Error(`Failed writing worker call "${service}.${method}"`));
			}
		});
	}

	call<T = unknown>(service: string, method: string, ...args: unknown[]): Promise<T> {
		return this.dispatchCall<T>(service, method, this.defaultCallTimeoutMs, args);
	}

	callWithTimeout<T = unknown>(
		service: string,
		method: string,
		timeoutMs: number,
		...args: unknown[]
	): Promise<T> {
		return this.dispatchCall<T>(service, method, timeoutMs, args);
	}

	subscribe(service: string, listener: (msg: WorkerEventMessage) => void): () => void {
		let set = this.eventListeners.get(service);
		if (!set) {
			set = new Set();
			this.eventListeners.set(service, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
			if (set && set.size === 0) {
				this.eventListeners.delete(service);
			}
		};
	}

	registerRpcHandler(service: string, handler: WorkerRpcHandler): () => void {
		this.rpcHandlers.set(service, handler);
		return () => {
			if (this.rpcHandlers.get(service) === handler) {
				this.rpcHandlers.delete(service);
			}
		};
	}

	private async cleanupChildOnly(): Promise<void> {
		const target = this.child;
		this.child = null;
		this._pid = null;
		this.currentRuntime = undefined;
		this.startPromise = null;
		if (this.readyTimer) {
			clearTimeout(this.readyTimer);
			this.readyTimer = null;
		}
		if (this.restartBackoffTimer) {
			clearTimeout(this.restartBackoffTimer);
			this.restartBackoffTimer = null;
		}
		if (this.restartBackoffResolve) {
			const fn = this.restartBackoffResolve;
			this.restartBackoffResolve = null;
			fn();
		}
		if (this.readyResolve) {
			const fn = this.readyResolve;
			this.readyResolve = null;
			fn(false);
		}
		this.rejectAllPending('Worker stopped');
		if (!target) return;

		try {
			await withTimeout(
				(async () => {
					await target.writeStdin(`${JSON.stringify({ type: 'shutdown' })}\n`).catch(() => {});
					await target.closeStdin().catch(() => {});
				})(),
				SHUTDOWN_WRITE_TIMEOUT_MS
			);
		} catch {
			// ignore
		}

		try {
			target.kill('SIGTERM');
		} catch {
			// ignore
		}
		// sauce-lint-allow core/no-raw-js-timers: shutdown SIGKILL escalation timer cleared on target.exited and after await
		const killTimer = setTimeout(() => {
			try {
				target.kill('SIGKILL');
			} catch {
				// ignore
			}
		}, SIGKILL_ESCALATION_MS);
		const exitedVoid = target.exited.then(
			() => {
				clearTimeout(killTimer);
			},
			() => {
				clearTimeout(killTimer);
			}
		);
		await withTimeout(exitedVoid, SIGKILL_ESCALATION_MS + 250);
		clearTimeout(killTimer);
	}

	async restart(): Promise<boolean> {
		if (this.disposed) return false;
		if (this.restartPromise) return this.restartPromise;
		const promise = (async () => {
			this.manualStopping = true;
			try {
				await this.cleanupChildOnly();
			} finally {
				this.manualStopping = false;
			}
			return this.reloadRegisteredModules();
		})().finally(() => {
			if (this.restartPromise === promise) {
				this.restartPromise = null;
			}
		});
		this.restartPromise = promise;
		return promise;
	}

	/** Simulates an abrupt worker crash (SIGKILL) for supervisor recovery tests without toggling manualStopping. */
	killUngracefullyForTest(): void {
		this.child?.kill('SIGKILL');
	}

	async stop(): Promise<void> {
		this.disposed = true;
		this.manualStopping = true;
		await this.cleanupChildOnly();
		this.registeredModules.clear();
		this.eventListeners.clear();
		this.rpcHandlers.clear();
	}

	createScopedBridge(_moduleId: string, modScope: HostScope): WorkerRuntimeBridge {
		const host = this;
		return {
			get running(): boolean {
				return host.running;
			},
			get pid(): number | null {
				return host.pid;
			},
			get crashCount(): number {
				return host.crashCount;
			},
			call: <T = unknown>(service: string, method: string, ...args: unknown[]) =>
				host.call<T>(service, method, ...args),
			subscribe: (service: string, listener: (msg: WorkerEventMessage) => void) => {
				const unsub = host.subscribe(service, listener);
				modScope.add(unsub);
				return unsub;
			},
			registerRpcHandler: (service: string, handler: WorkerRpcHandler) => {
				const unsub = host.registerRpcHandler(service, handler);
				modScope.add(unsub);
				return unsub;
			},
			restart: () => host.restart(),
			status: () => host.status()
		};
	}
}
