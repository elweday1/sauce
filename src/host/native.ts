/**
 * Shared Layer-1 native binary & NDJSON daemon helpers (`#host/native`).
 *
 * Design invariants:
 * - ZERO import-time side effects (no timers, no sockets, no subprocesses at module load).
 * - ZERO shell interpolation (`bash -c` / `sh -c`) — every subprocess uses `argv` arrays.
 * - ZERO blocking I/O on the GTK4 main loop — all stdin/socket writes and stdout reads are async.
 * - Strips internal `LD_PRELOAD` shims (`libwayland_blur`, `libgtk4-layer-shell`) from child envs.
 */

import { getGI, SignalScope } from '#gtk';
import { listDir as sysListDir, listDirSync as sysListDirSync, writeText as sysWriteText } from '#sys/fs';
import { exec as sysExec, spawn as sysSpawn, type ChildProcess } from '#sys/process';
import { getEnv, getEnvModuleRoots, getHomeDir, isExecutableSync, normalizePosixPath } from './env.ts';

/** Result returned by {@link execWithStdin}. */
export interface ExecResult {
	readonly ok: boolean;
	readonly stdout: string;
	readonly stderr: string;
	readonly exitStatus: number | null;
}

/** Options for {@link execWithStdin}. */
export interface ExecWithStdinOptions {
	/** Optional execution timeout in milliseconds (default: no timeout). */
	readonly timeoutMs?: number;
	/** Optional external `Gio.Cancellable` to abort the subprocess. */
	readonly cancellable?: any;
}

/** Exit event metadata passed to {@link NdjsonDaemonOptions.onExit}. */
export interface NdjsonDaemonExitInfo {
	readonly intentional: boolean;
	readonly status: number | null;
	readonly willRestart: boolean;
	readonly attempt: number;
}

/** Configuration for {@link spawnNdjsonDaemon}. */
export interface NdjsonDaemonOptions {
	/** Executable and arguments (passed directly to `Gio.SubprocessLauncher.spawnv`). */
	readonly argv: readonly string[];
	/** Invoked for each parsed JSON object (or raw string when `rawLines: true`). */
	readonly onMessage: (msg: any, rawLine: string) => void;
	/** Optional callback invoked when the daemon exits. */
	readonly onExit?: (info: NdjsonDaemonExitInfo) => void;
	/** Optional callback invoked when a daemon starts or restarts. */
	readonly onStart?: (attempt: number) => void;
	/** Maximum consecutive restart attempts before giving up (default `Infinity`). */
	readonly maxRestarts?: number;
	/** Initial reconnect/restart backoff delay in ms (default `500`). */
	readonly initialBackoffMs?: number;
	/** Maximum reconnect/restart backoff delay cap in ms (default `8000`). */
	readonly maxBackoffMs?: number;
	/** Uptime threshold in ms after which backoff resets to 0 (default `10000`). */
	readonly stableResetMs?: number;
	/** If `true`, skip `JSON.parse` and deliver each raw UTF-8 line directly to `onMessage`. */
	readonly rawLines?: boolean;
	/** Whether to attach a writable `STDIN_PIPE` (default `true`). */
	readonly stdin?: boolean;
	/** Line sent to stdin before `SIGTERM` on `stop()` (default `'quit'`; `null` to skip). */
	readonly quitCommand?: string | null;
	/** GLib main-loop priority for stdout reads (default `GLib.PRIORITY_DEFAULT_IDLE`). */
	readonly readPriority?: number;
}

/** Controller handle returned by {@link spawnNdjsonDaemon}. */
export interface NdjsonDaemonHandle {
	readonly running: boolean;
	/** Queues a line for asynchronous non-blocking write to daemon stdin. */
	sendLine(line: string): void;
	/** Forces an immediate clean restart of the daemon process. */
	restart(): void;
	/** Gracefully stops the daemon, cancels all async I/O and timers, and releases resources. */
	stop(): void;
}

const MAX_WRITE_QUEUE = 256;

/**
 * Extracts raw bytes from a `GLib.Bytes` or `Uint8Array` returned by GJS GIO bindings.
 */
export function gbytesToUint8Array(bytes: any): Uint8Array {
	if (!bytes) return new Uint8Array(0);
	if (bytes instanceof Uint8Array) return bytes;
	if (typeof bytes.toArray === 'function') {
		const arr = bytes.toArray();
		return arr instanceof Uint8Array ? arr : new Uint8Array(arr);
	}
	if (typeof bytes.get_data === 'function') {
		const arr = bytes.get_data();
		return arr instanceof Uint8Array ? arr : new Uint8Array(arr ?? []);
	}
	return new Uint8Array(0);
}

/**
 * Decodes a `GLib.Bytes` or `Uint8Array` into a UTF-8 string.
 */
export function decodeBytesUtf8(bytes: any): string {
	const arr = gbytesToUint8Array(bytes);
	if (arr.byteLength === 0) return '';
	return new TextDecoder('utf-8').decode(arr);
}

/**
 * @deprecated Use `#sys/process` instead (retained for legacy M4 callers).
 * Creates a `Gio.SubprocessLauncher` with internal `svelte-gjs` preload shims removed
 * from `LD_PRELOAD` so helper binaries and CLI tools inherit a clean dynamic loader env.
 */
export function createCleanSubprocessLauncher(flags: number): any | null {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.SubprocessLauncher) return null;

	const launcher = new Gio.SubprocessLauncher({ flags });
	const curPreload = GLib?.getenv?.('LD_PRELOAD');
	if (
		typeof curPreload === 'string' &&
		(curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))
	) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter(
				(entry) =>
					entry.length > 0 &&
					!entry.includes('libwayland_blur') &&
					!entry.includes('libgtk4-layer-shell')
			);
		if (filtered.length === 0) {
			launcher.unsetenv('LD_PRELOAD');
		} else {
			launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
		}
	}
	return launcher;
}

/**
 * Locates a compiled native shell helper binary (e.g. a module-declared native helper) without relying on `$PATH`.
 *
 * Search order:
 * 1. Relative to `imports.system.programPath` (`dist/native/<name>`, `../dist/native/<name>`, etc.)
 * 2. Relative to current working directory (`./dist/native/<name>`)
 * 3. User data directory (`~/.local/share/shell/native/<name>`)
 * 4. System install paths (`/usr/local/lib/shell/native/<name>`, `/usr/lib/shell/native/<name>`)
 */
export function findNativeBinary(name: string): string | null {
	if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
		return null;
	}

	const GLib = getGI('GLib', '2.0');
	const candidates: string[] = [];
	const pushCandidate = (p: string) => {
		const norm = normalizePosixPath(p);
		if (norm && !candidates.includes(norm)) candidates.push(norm);
	};

	const envDir = getEnv('SHELL_NATIVE_DIR');
	if (envDir) {
		pushCandidate(`${envDir.replace(/\/+$/, '')}/${name}`);
	}

	const programPath = (globalThis as Record<string, any>).imports?.system?.programPath;
	if (typeof programPath === 'string' && programPath.trim()) {
		const dir =
			typeof GLib?.path_get_dirname === 'function'
				? String(GLib.path_get_dirname(programPath))
				: programPath.replace(/\/[^/]*$/, '') || '.';
		pushCandidate(`${dir}/native/${name}`);
		pushCandidate(`${dir}/dist/native/${name}`);
		pushCandidate(`${dir}/../dist/native/${name}`);
		pushCandidate(`${dir}/../native/${name}`);
	}

	const cwd =
		typeof GLib?.get_current_dir === 'function'
			? String(GLib.get_current_dir())
			: typeof process !== 'undefined' && typeof process.cwd === 'function'
				? process.cwd()
				: '';
	if (cwd) {
		pushCandidate(`${cwd}/dist/native/${name}`);
	}

	const userConfigDir =
		typeof GLib?.get_user_config_dir === 'function'
			? String(GLib.get_user_config_dir())
			: getEnv('XDG_CONFIG_HOME') || `${getHomeDir()}/.config`;
	pushCandidate(`${userConfigDir}/sauce/native/${name}`);
	pushCandidate(`${userConfigDir}/shell/native/${name}`);

	const userDataDir =
		typeof GLib?.get_user_data_dir === 'function'
			? String(GLib.get_user_data_dir())
			: getEnv('XDG_DATA_HOME') || `${getHomeDir()}/.local/share`;
	pushCandidate(`${userDataDir}/sauce/native/${name}`);
	pushCandidate(`${userDataDir}/shell/native/${name}`);
	pushCandidate(`${getHomeDir()}/.local/share/sauce/native/${name}`);
	pushCandidate(`${getHomeDir()}/.local/share/shell/native/${name}`);
	pushCandidate(`/usr/local/lib/sauce/dist/native/${name}`);
	pushCandidate(`/usr/local/lib/sauce/native/${name}`);
	pushCandidate(`/usr/lib/sauce/dist/native/${name}`);
	pushCandidate(`/usr/lib/sauce/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/native/${name}`);
	pushCandidate(`/usr/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/lib/shell/native/${name}`);

	// Also check module-owned `native/<name>` directories inside drop-in module roots
	const moduleRoots: string[] = [
		...getEnvModuleRoots(),
		`${userConfigDir}/shell/modules`,
		`${userDataDir}/sauce/modules`,
		`${getHomeDir()}/.local/share/sauce/modules`,
		'/usr/share/sauce/modules'
	];
	if (typeof programPath === 'string' && programPath.trim()) {
		const pdir =
			typeof GLib?.path_get_dirname === 'function'
				? String(GLib.path_get_dirname(programPath))
				: programPath.replace(/\/[^/]*$/, '') || '.';
		moduleRoots.push(`${pdir}/modules`, `${pdir}/../modules`, `${pdir}/../dist/modules`);
	}
	if (cwd) {
		moduleRoots.push(`${cwd}/dist/modules`);
	}
	for (const modRoot of moduleRoots) {
		try {
			for (const ent of sysListDirSync(modRoot)) {
				if (!ent?.name || ent.name.startsWith('.')) continue;
				pushCandidate(`${modRoot}/${ent.name}/native/${name}`);
			}
		} catch {
			// Module root may not exist yet on disk
		}
	}

	for (const candidate of candidates) {
		if (isExecutableSync(candidate)) {
			return candidate;
		}
	}
	return null;
}

/**
 * Computes exponential backoff with ±15% jitter.
 */
export function computeBackoffMs(
	attempt: number,
	initialMs = 500,
	maxMs = 8000
): number {
	const exp = Math.min(maxMs, initialMs * Math.pow(2, Math.max(0, attempt)));
	const jitter = exp * (0.85 + Math.random() * 0.3);
	return Math.max(50, Math.round(Math.min(maxMs, jitter)));
}

/**
 * @deprecated Use `#sys/process` / `#sys/socket` instead (retained for legacy M4 callers).
 * Writes a complete `Uint8Array` asynchronously to a `Gio.OutputStream` without
 * blocking the GTK4 main loop, looping cleanly over partial writes.
 */
export function writeBytesAsync(
	outputStream: any,
	data: Uint8Array,
	cancellable: any = null,
	priority?: number
): Promise<void> {
	const GLib = getGI('GLib', '2.0');
	if (!outputStream || !GLib?.Bytes) {
		return Promise.reject(new Error('Gio.OutputStream or GLib.Bytes unavailable'));
	}
	if (data.byteLength === 0) return Promise.resolve();

	const prio = priority ?? GLib.PRIORITY_DEFAULT ?? 0;

	return new Promise<void>((resolve, reject) => {
		let offset = 0;

		const step = () => {
			if (cancellable?.is_cancelled?.()) {
				reject(new Error('Write cancelled'));
				return;
			}
			const slice = offset === 0 ? data : data.subarray(offset);
			const gbytes = new GLib.Bytes(slice);

			try {
				if (typeof outputStream.write_bytes_async === 'function') {
					outputStream.write_bytes_async(gbytes, prio, cancellable, (stream: any, res: any) => {
						try {
							const written = Number(stream.write_bytes_finish(res));
							if (!Number.isFinite(written) || written <= 0) {
								reject(new Error('Zero-byte write to output stream'));
								return;
							}
							offset += written;
							if (offset >= data.byteLength) {
								resolve();
							} else {
								step();
							}
						} catch (err) {
							reject(err);
						}
					});
				} else if (typeof outputStream.write_all_async === 'function') {
					outputStream.write_all_async(slice, prio, cancellable, (stream: any, res: any) => {
						try {
							stream.write_all_finish(res);
							resolve();
						} catch (err) {
							reject(err);
						}
					});
				} else {
					reject(new Error('Output stream lacks async write method'));
				}
			} catch (err) {
				reject(err);
			}
		};

		step();
	});
}

/**
 * @deprecated Use `#sys/socket` instead (retained for legacy M4 callers).
 * Writes a single UTF-8 line asynchronously to a `Gio.OutputStream` and flushes it
 * asynchronously (zero blocking I/O on the GTK4 main loop).
 */
export async function writeSocketLineAsync(
	outputStream: any,
	line: string,
	cancellable: any = null
): Promise<void> {
	const payload = line.endsWith('\n') ? line : `${line}\n`;
	const bytes = new TextEncoder().encode(payload);
	await writeBytesAsync(outputStream, bytes, cancellable);

	if (typeof outputStream.flush_async === 'function') {
		const GLib = getGI('GLib', '2.0');
		await new Promise<void>((resolve) => {
			try {
				outputStream.flush_async(
					GLib?.PRIORITY_DEFAULT ?? 0,
					cancellable,
					(stream: any, res: any) => {
						try {
							stream.flush_finish(res);
						} catch {
							// ignore flush errors on closing sockets
						}
						resolve();
					}
				);
			} catch {
				resolve();
			}
		});
	}
}

/**
 * Safely terminates a `Gio.Subprocess`: sends graceful `SIGTERM` (15) first, then
 * escalates to `force_exit()` after `graceMs` if the process has not exited.
 */
function terminateSubprocessGracefully(
	proc: any,
	alreadyExited: () => boolean,
	graceMs = 500
): () => void {
	const GLib = getGI('GLib', '2.0');
	if (!proc || alreadyExited()) return () => {};

	let timerId: number | null = null;
	let fallbackTimer: ReturnType<typeof setTimeout> | null = null;

	const cancelEscalation = () => {
		if (timerId !== null) {
			try {
				GLib?.Source?.remove?.(timerId);
			} catch {
				// ignore
			}
			timerId = null;
		}
		if (fallbackTimer !== null) {
			clearTimeout(fallbackTimer);
			fallbackTimer = null;
		}
	};

	let sentSigterm = false;
	if (typeof proc.send_signal === 'function') {
		try {
			proc.send_signal(15);
			sentSigterm = true;
		} catch {
			sentSigterm = false;
		}
	}

	if (!sentSigterm) {
		try {
			proc.force_exit?.();
		} catch {
			// ignore
		}
		return cancelEscalation;
	}

	const escalate = () => {
		timerId = null;
		fallbackTimer = null;
		if (alreadyExited()) return;
		try {
			if (!proc.get_if_exited?.() && !proc.get_if_signaled?.()) {
				proc.force_exit?.();
			}
		} catch {
			// ignore
		}
	};

	if (typeof GLib?.timeout_add === 'function') {
		timerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, graceMs, () => {
			escalate();
			return GLib.SOURCE_REMOVE ?? false;
		});
	} else {
		fallbackTimer = setTimeout(escalate, graceMs);
	}

	return cancelEscalation;
}

function bridgeLegacyCancellable(cancellable: any): {
	signal?: AbortSignal;
	dispose(): void;
} {
	if (!cancellable) return { dispose: () => {} };
	if (typeof AbortSignal !== 'undefined' && cancellable instanceof AbortSignal) {
		return { signal: cancellable, dispose: () => {} };
	}
	const ac = new AbortController();
	if (typeof cancellable.is_cancelled === 'function' && cancellable.is_cancelled()) {
		ac.abort();
		return { signal: ac.signal, dispose: () => {} };
	}
	let sigId: number | null = null;
	let inCancelCallback = false;
	if (typeof cancellable.connect === 'function') {
		try {
			sigId = cancellable.connect(() => {
				inCancelCallback = true;
				try {
					ac.abort();
				} finally {
					inCancelCallback = false;
				}
			});
		} catch {
			// ignore
		}
	}
	return {
		signal: ac.signal,
		dispose() {
			if (sigId !== null) {
				const id = sigId;
				sigId = null;
				if (inCancelCallback) {
					setTimeout(() => {
						try {
							cancellable.disconnect?.(id);
						} catch {
							// ignore
						}
					}, 0);
				} else {
					try {
						cancellable.disconnect?.(id);
					} catch {
						// ignore
					}
				}
			}
		}
	};
}

/**
 * Runs a subprocess asynchronously with UTF-8 stdin piped via `#sys/process` (binary &
 * NUL-byte safe via `Uint8Array` stdin, zero shell invocation, zero command injection).
 */
export async function execWithStdin(
	argv: readonly string[],
	stdinText: string,
	options: ExecWithStdinOptions = {}
): Promise<ExecResult> {
	if (argv.length === 0) {
		return {
			ok: false,
			stdout: '',
			stderr: 'Empty argv',
			exitStatus: null
		};
	}

	const { signal, dispose } = bridgeLegacyCancellable(options.cancellable);
	try {
		const encoded = new TextEncoder().encode(stdinText);
		const res = await sysExec(argv, {
			stdin: encoded,
			timeoutMs: options.timeoutMs,
			signal
		});
		return {
			ok: res.ok,
			stdout: res.stdout,
			stderr: res.stderr,
			exitStatus: Number.isFinite(res.code) && res.code >= 0 ? res.code : null
		};
	} catch (err) {
		return {
			ok: false,
			stdout: '',
			stderr: err instanceof Error ? err.message : String(err),
			exitStatus: null
		};
	} finally {
		dispose();
	}
}

/**
 * @deprecated Use `#sys/process` instead (retained for legacy M4 callers).
 * Runs a subprocess with optional binary `Uint8Array` stdin and returns raw binary stdout
 * (used for safe zero-shell binary clipboard pipelines like `cliphist decode` piped into Gdk.Clipboard).
 */
export function execBinaryWithStdin(
	argv: readonly string[],
	stdinBytes?: Uint8Array | null,
	timeoutMs = 5000
): Promise<{ ok: boolean; stdout: Uint8Array; stderr: string }> {
	return new Promise((resolve) => {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.SubprocessLauncher || !GLib?.Bytes || argv.length === 0) {
			resolve({ ok: false, stdout: new Uint8Array(0), stderr: 'Gio unavailable' });
			return;
		}

		const flags =
			(stdinBytes ? Gio.SubprocessFlags.STDIN_PIPE : 0) |
			Gio.SubprocessFlags.STDOUT_PIPE |
			Gio.SubprocessFlags.STDERR_PIPE;

		const launcher = createCleanSubprocessLauncher(flags);
		if (!launcher) {
			resolve({ ok: false, stdout: new Uint8Array(0), stderr: 'Launcher unavailable' });
			return;
		}

		const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
		const timerScope = new SignalScope();
		let settled = false;
		let proc: any = null;

		const finish = (result: { ok: boolean; stdout: Uint8Array; stderr: string }) => {
			if (settled) return;
			settled = true;
			timerScope.dispose();
			resolve(result);
		};

		try {
			proc = launcher.spawnv([...argv]);
		} catch (err) {
			finish({
				ok: false,
				stdout: new Uint8Array(0),
				stderr: err instanceof Error ? err.message : String(err)
			});
			return;
		}

		if (timeoutMs > 0) {
			timerScope.timeout(timeoutMs, () => {
				if (settled) return false;
				try {
					cancellable?.cancel?.();
				} catch {
					// ignore
				}
				terminateSubprocessGracefully(proc, () => settled, 250);
				finish({ ok: false, stdout: new Uint8Array(0), stderr: 'Timed out' });
				return false;
			});
		}

		try {
			const input = stdinBytes ? new GLib.Bytes(stdinBytes) : null;
			proc.communicate_async(input, cancellable, (p: any, res: any) => {
				try {
					const [, outBytes, errBytes] = p.communicate_finish(res);
					finish({
						ok: Boolean(p.get_successful?.()),
						stdout: gbytesToUint8Array(outBytes),
						stderr: decodeBytesUtf8(errBytes)
					});
				} catch (err) {
					finish({
						ok: false,
						stdout: new Uint8Array(0),
						stderr: err instanceof Error ? err.message : String(err)
					});
				}
			});
		} catch (err) {
			terminateSubprocessGracefully(proc, () => settled, 250);
			finish({
				ok: false,
				stdout: new Uint8Array(0),
				stderr: err instanceof Error ? err.message : String(err)
			});
		}
	});
}

/**
 * Supervises a persistent external NDJSON helper daemon over `#sys/process` (`ChildProcess`) with:
 * - Sanitized subprocess env (`LD_PRELOAD` preload shims removed)
 * - Bounded async stdin command queue
 * - Malformed-line fault tolerance and isolated message callbacks
 * - Exponential backoff auto-restart with jitter and stability reset
 * - Graceful `quit\n` + `SIGTERM` -> `SIGKILL` teardown
 */
export function spawnNdjsonDaemon(options: NdjsonDaemonOptions): NdjsonDaemonHandle {
	const maxRestarts = options.maxRestarts ?? Infinity;
	const initialBackoffMs = options.initialBackoffMs ?? 500;
	const maxBackoffMs = options.maxBackoffMs ?? 8000;
	const stableResetMs = options.stableResetMs ?? 10_000;
	const attachStdin = options.stdin !== false;
	const quitCommand = options.quitCommand === undefined ? 'quit' : options.quitCommand;
	const rawLines = Boolean(options.rawLines);

	let stopped = false;
	let running = false;
	let restartAttempt = 0;
	let restartTimer: ReturnType<typeof setTimeout> | null = null;

	// Per-process instance state
	let child: ChildProcess | null = null;
	let procExited = false;
	let spawnedAt = 0;
	let writeQueue: Uint8Array[] = [];
	let writeInFlight = false;
	let killTimer: ReturnType<typeof setTimeout> | null = null;
	let instanceSeq = 0;

	const clearRestartTimer = () => {
		if (restartTimer !== null) {
			clearTimeout(restartTimer);
			restartTimer = null;
		}
	};

	const clearKillTimer = () => {
		if (killTimer !== null) {
			clearTimeout(killTimer);
			killTimer = null;
		}
	};

	const pumpWriteQueue = () => {
		if (writeInFlight || !child || writeQueue.length === 0) return;
		const targetChild = child;
		const chunk = writeQueue.shift()!;
		writeInFlight = true;

		targetChild
			.writeStdin(chunk)
			.then(() => {
				writeInFlight = false;
				if (child === targetChild && writeQueue.length > 0) {
					pumpWriteQueue();
				}
			})
			.catch(() => {
				writeInFlight = false;
				if (child === targetChild) {
					writeQueue = [];
				}
			});
	};

	const terminateChild = (targetChild: ChildProcess, isExited: () => boolean) => {
		if (isExited()) return;
		try {
			targetChild.kill('SIGTERM');
		} catch {
			// ignore
		}
		clearKillTimer();
		killTimer = setTimeout(() => {
			killTimer = null;
			if (!isExited()) {
				try {
					targetChild.kill('SIGKILL');
				} catch {
					// ignore
				}
			}
		}, 250);
	};

	const teardownCurrentProcess = (sendQuit: boolean) => {
		const targetChild = child;
		const wasExited = () => procExited;

		child = null;
		writeQueue = [];
		writeInFlight = false;
		running = false;
		if (!targetChild) return;

		if (sendQuit && quitCommand !== null && attachStdin && !wasExited()) {
			const quitBytes = new TextEncoder().encode(`${quitCommand}\n`);
			let finishedQuit = false;
			const finalizeQuit = () => {
				if (finishedQuit) return;
				finishedQuit = true;
				void targetChild.closeStdin().catch(() => {});
				terminateChild(targetChild, wasExited);
			};
			const safetyTimer = setTimeout(finalizeQuit, 150);
			targetChild
				.writeStdin(quitBytes)
				.catch(() => {})
				.finally(() => {
					clearTimeout(safetyTimer);
					finalizeQuit();
				});
		} else {
			void targetChild.closeStdin().catch(() => {});
			terminateChild(targetChild, wasExited);
		}
	};

	const handleProcessEnded = (seq: number, status: number | null) => {
		if (seq !== instanceSeq) return;
		running = false;
		clearKillTimer();

		if (stopped) {
			options.onExit?.({
				intentional: true,
				status,
				willRestart: false,
				attempt: restartAttempt
			});
			return;
		}

		child = null;
		writeQueue = [];
		writeInFlight = false;

		if (spawnedAt > 0 && Date.now() - spawnedAt >= stableResetMs) {
			restartAttempt = 0;
		}

		const willRestart = restartAttempt < maxRestarts;
		options.onExit?.({
			intentional: false,
			status,
			willRestart,
			attempt: restartAttempt
		});

		if (!willRestart) return;

		const delay = computeBackoffMs(restartAttempt, initialBackoffMs, maxBackoffMs);
		restartAttempt += 1;
		clearRestartTimer();
		restartTimer = setTimeout(() => {
			restartTimer = null;
			if (!stopped) spawnNow();
		}, delay);
	};

	const spawnNow = () => {
		if (stopped) return;

		clearRestartTimer();
		const seq = ++instanceSeq;
		procExited = false;
		let endedNotified = false;

		const notifyEnded = (status: number | null) => {
			if (endedNotified) return;
			endedNotified = true;
			handleProcessEnded(seq, status);
		};

		let currentChild: ChildProcess;
		try {
			currentChild = sysSpawn(options.argv);
		} catch {
			notifyEnded(null);
			return;
		}

		child = currentChild;
		running = true;
		spawnedAt = Date.now();
		options.onStart?.(restartAttempt);

		if (!attachStdin) {
			void currentChild.closeStdin().catch(() => {});
		} else if (writeQueue.length > 0) {
			pumpWriteQueue();
		}

		const drainStdout = (async () => {
			try {
				for await (const line of currentChild.stdoutLines) {
					if (stopped || seq !== instanceSeq || child !== currentChild) break;
					if (rawLines) {
						try {
							options.onMessage(line, line);
						} catch {
							// isolate consumer errors
						}
					} else if (line.trim().length > 0) {
						try {
							const parsed = JSON.parse(line);
							options.onMessage(parsed, line);
						} catch {
							// ignore malformed partial/non-JSON lines
						}
					}
				}
			} catch {
				// ignore stream close errors
			}
		})();

		void currentChild.exited
			.then(async (exitRes) => {
				procExited = true;
				clearKillTimer();
				await Promise.race([
					drainStdout,
					new Promise<void>((r) => setTimeout(r, 50))
				]);
				const status = Number.isFinite(exitRes.code) && exitRes.code >= 0 ? exitRes.code : null;
				notifyEnded(status);
			})
			.catch(() => {
				procExited = true;
				clearKillTimer();
				notifyEnded(null);
			});
	};

	spawnNow();

	return {
		get running() {
			return running;
		},

		sendLine(line: string): void {
			if (stopped || !attachStdin) return;
			const payload = line.endsWith('\n') ? line : `${line}\n`;
			const bytes = new TextEncoder().encode(payload);
			if (writeQueue.length >= MAX_WRITE_QUEUE) {
				writeQueue.shift();
			}
			writeQueue.push(bytes);
			pumpWriteQueue();
		},

		restart(): void {
			if (stopped) return;
			clearRestartTimer();
			restartAttempt = 0;
			teardownCurrentProcess(true);
			spawnNow();
		},

		stop(): void {
			if (stopped) return;
			stopped = true;
			clearRestartTimer();
			teardownCurrentProcess(true);
		}
	};
}

/**
 * Lists directory entry names in `dirPath` without throwing if the directory is missing.
 */
export function listDirectoryNames(dirPath: string): string[] {
	try {
		return sysListDirSync(dirPath).map((entry) => entry.name);
	} catch {
		return [];
	}
}

/**
 * Writes a short UTF-8 string (such as a sysfs attribute) asynchronously via `#sys/fs`
 * without blocking the GTK4 main loop.
 */
export async function writeTextFileAsync(
	filePath: string,
	content: string,
	cancellable: any = null
): Promise<boolean> {
	const { signal, dispose } = bridgeLegacyCancellable(cancellable);
	try {
		await sysWriteText(filePath, content, { atomic: false, signal });
		return true;
	} catch {
		return false;
	} finally {
		dispose();
	}
}

/**
 * @deprecated Prefer timer cleanup functions returned by `setTimeout` / `#sys/desktop` (retained for legacy M4 callers).
 * Safely removes a GLib main-loop source ID if non-null.
 */
export function removeGlibSource(id: number | null): void {
	if (id === null) return;
	const GLib = getGI('GLib', '2.0');
	try {
		if (GLib?.Source?.remove) GLib.Source.remove(id);
		else GLib?.source_remove?.(id);
	} catch {
		// ignore
	}
}

/** Asynchronously enumerates directory entry names via `#sys/fs` without blocking the main loop. */
export async function listDirNamesAsync(dirPath: string): Promise<string[]> {
	try {
		const entries = await sysListDir(dirPath);
		return entries.map((entry) => entry.name);
	} catch {
		return [];
	}
}
