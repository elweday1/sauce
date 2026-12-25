import { getGI, isGjsEnvironment } from '#gtk';
import { bindAbortToCancellable, getNodeBuiltin, isAbortError } from './abort.ts';
import type { ChildProcess, ExecOptions, ExecResult, SignalName, SpawnOptions } from './types.ts';

export interface ProcessAdapter {
	exec(argv: readonly string[], opts?: ExecOptions): Promise<ExecResult>;
	spawn(argv: readonly string[], opts?: SpawnOptions): ChildProcess;
	launchDetached(argv: readonly string[], opts?: Pick<ExecOptions, 'cwd' | 'env'>): void;
	which(binary: string): string | null;
}

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

function makeAbortError(message = 'Process aborted'): Error {
	const err = new Error(message);
	err.name = 'AbortError';
	return err;
}

interface LineQueue {
	push(line: string): void;
	close(err?: unknown): void;
	iterable: AsyncIterable<string>;
}

function createLineQueue(): LineQueue {
	const buffered: string[] = [];
	const waiters: Array<{
		resolve: (res: IteratorResult<string>) => void;
		reject: (err: unknown) => void;
	}> = [];
	let closed = false;
	let failure: unknown = undefined;

	return {
		push(line: string) {
			if (closed) return;
			const w = waiters.shift();
			if (w) {
				w.resolve({ value: line, done: false });
			} else {
				buffered.push(line);
			}
		},
		close(err?: unknown) {
			if (closed) return;
			closed = true;
			failure = err;
			while (waiters.length > 0) {
				const w = waiters.shift()!;
				if (failure !== undefined) {
					w.reject(failure);
				} else {
					w.resolve({ value: undefined as any, done: true });
				}
			}
		},
		iterable: {
			[Symbol.asyncIterator](): AsyncIterator<string> {
				return {
					next() {
						if (buffered.length > 0) {
							return Promise.resolve({ value: buffered.shift()!, done: false });
						}
						if (closed) {
							if (failure !== undefined) {
								const err = failure;
								failure = undefined;
								return Promise.reject(err);
							}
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

function maybeWrapScopedArgv(
	GLib: any,
	argv: readonly string[],
	isolate?: 'background' | 'app' | false
): string[] {
	if (
		(isolate === 'background' || isolate === 'app') &&
		argv.length > 0 &&
		argv[0] !== 'systemd-run' &&
		GLib?.find_program_in_path?.('systemd-run')
	) {
		return [
			'systemd-run',
			'--user',
			'--scope',
			'--quiet',
			'--collect',
			`--slice=${isolate}.slice`,
			'--',
			...argv
		];
	}
	return [...argv];
}

function createCleanGjsLauncher(
	Gio: any,
	GLib: any,
	flags: number,
	opts?: Pick<ExecOptions, 'cwd' | 'env'>
): any {
	const launcher = new Gio.SubprocessLauncher({ flags });
	const curPreload = GLib?.getenv?.('LD_PRELOAD');
	if (curPreload && (curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter((e: string) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell'));
		if (filtered.length === 0) {
			launcher.unsetenv('LD_PRELOAD');
		} else {
			launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
		}
	}
	if (opts?.cwd) {
		launcher.set_cwd?.(opts.cwd);
	}
	if (opts?.env) {
		for (const [k, v] of Object.entries(opts.env)) {
			if (v === undefined) launcher.unsetenv?.(k);
			else launcher.setenv?.(k, v, true);
		}
	}
	return launcher;
}

const POSIX_SIG_NUM: Record<SignalName, number> = {
	SIGHUP: 1,
	SIGINT: 2,
	SIGKILL: 9,
	SIGUSR1: 10,
	SIGUSR2: 12,
	SIGTERM: 15
};

function createGjsProcessAdapter(): ProcessAdapter {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');

	const drainGjsLines = (rawStream: any, queue: LineQueue) => {
		if (!rawStream || !Gio?.DataInputStream) {
			queue.close();
			return;
		}
		const dis = new Gio.DataInputStream({ base_stream: rawStream });
		const readNext = () => {
			dis.read_line_async(GLib.PRIORITY_DEFAULT ?? 0, null, (s: any, res: any) => {
				try {
					let line: string | null = null;
					if (typeof s.read_line_finish_utf8 === 'function') {
						line = s.read_line_finish_utf8(res)[0];
					} else {
						const [rawBytes] = s.read_line_finish(res);
						line = rawBytes ? textDecoder.decode(rawBytes) : null;
					}
					if (line === null) {
						queue.close();
						return;
					}
					queue.push(String(line));
					readNext();
				} catch {
					queue.close();
				}
			});
		};
		readNext();
	};

	return {
		exec(argv, opts) {
			if (!Gio?.SubprocessLauncher || !GLib) {
				return Promise.reject(new Error('[#sys/process] Gio/GLib unavailable'));
			}
			if (opts?.signal?.aborted) {
				return Promise.reject(makeAbortError());
			}

			return new Promise<ExecResult>((resolve, reject) => {
				let flags = Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE;
				if (opts?.stdin !== undefined) {
					flags |= Gio.SubprocessFlags.STDIN_PIPE;
				}
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				let timeoutId: ReturnType<typeof setTimeout> | null = null;
				let timedOut = false;

				try {
					const launcher = createCleanGjsLauncher(Gio, GLib, flags, opts);
					const scopedArgv = maybeWrapScopedArgv(GLib, argv, opts?.isolate);
					const proc = launcher.spawnv(scopedArgv);

					const onAbort = () => {
						try {
							proc.force_exit?.();
						} catch {
							// ignore
						}
					};
					opts?.signal?.addEventListener('abort', onAbort, { once: true });

					if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
						// sauce-lint-allow core/no-raw-js-timers: subprocess timeout tracked in timeoutId and cleared in cleanup()/catch
						timeoutId = setTimeout(() => {
							timedOut = true;
							try {
								proc.force_exit?.();
							} catch {
								// ignore
							}
						}, opts.timeoutMs);
					}

					const cleanup = () => {
						dispose();
						opts?.signal?.removeEventListener('abort', onAbort);
						if (timeoutId !== null) {
							clearTimeout(timeoutId);
							timeoutId = null;
						}
					};

					const finishWith = (stdout: string, stderr: string) => {
						const code = proc.get_if_exited?.() ? Number(proc.get_exit_status()) : -1;
						const sigNum = proc.get_if_signaled?.() ? Number(proc.get_term_sig()) : undefined;
						resolve({
							ok: code === 0 && sigNum === undefined && !timedOut,
							code,
							signal: sigNum !== undefined ? String(sigNum) : undefined,
							stdout,
							stderr
						});
					};

					if (opts?.stdin instanceof Uint8Array) {
						const stdinBytes = new GLib.Bytes(opts.stdin);
						proc.communicate_async(stdinBytes, cancellable, (_p: any, res: any) => {
							cleanup();
							if (opts.signal?.aborted) {
								reject(makeAbortError());
								return;
							}
							try {
								const [, outBytes, errBytes] = proc.communicate_finish(res);
								const outStr = outBytes ? textDecoder.decode(outBytes.get_data()) : '';
								const errStr = errBytes ? textDecoder.decode(errBytes.get_data()) : '';
								finishWith(outStr, errStr);
							} catch (err) {
								if (isAbortError(err) || opts.signal?.aborted) reject(makeAbortError());
								else reject(err);
							}
						});
					} else {
						const stdinText = typeof opts?.stdin === 'string' ? opts.stdin : null;
						proc.communicate_utf8_async(stdinText, cancellable, (_p: any, res: any) => {
							cleanup();
							if (opts?.signal?.aborted) {
								reject(makeAbortError());
								return;
							}
							try {
								const [, stdout, stderr] = proc.communicate_utf8_finish(res);
								finishWith(stdout ?? '', stderr ?? '');
							} catch (err) {
								if (isAbortError(err) || opts?.signal?.aborted) reject(makeAbortError());
								else reject(err);
							}
						});
					}
				} catch (err) {
					dispose();
					if (timeoutId !== null) clearTimeout(timeoutId);
					reject(err);
				}
			});
		},

		spawn(argv, opts) {
			const outMode = opts?.stdout ?? 'pipe';
			const errMode = opts?.stderr ?? 'pipe';
			let flags = Gio.SubprocessFlags.STDIN_PIPE;
			flags |= outMode === 'ignore' ? Gio.SubprocessFlags.STDOUT_SILENCE : Gio.SubprocessFlags.STDOUT_PIPE;
			flags |= errMode === 'ignore' ? Gio.SubprocessFlags.STDERR_SILENCE : Gio.SubprocessFlags.STDERR_PIPE;
			const launcher = createCleanGjsLauncher(Gio, GLib, flags, opts);
			const proc = launcher.spawnv(maybeWrapScopedArgv(GLib, argv, opts?.isolate));

			const outQueue = createLineQueue();
			const errQueue = createLineQueue();
			if (outMode === 'ignore') outQueue.close();
			else drainGjsLines(proc.get_stdout_pipe?.(), outQueue);
			if (errMode === 'ignore') errQueue.close();
			else drainGjsLines(proc.get_stderr_pipe?.(), errQueue);

			const pidStr = proc.get_identifier?.();
			const pid = pidStr ? Number(pidStr) || null : null;

			const killProc = (sig: SignalName = 'SIGTERM') => {
				try {
					if (sig === 'SIGKILL') {
						proc.force_exit?.();
					} else {
						proc.send_signal?.(POSIX_SIG_NUM[sig] ?? 15);
					}
				} catch {
					// ignore
				}
			};

			if (opts?.signal) {
				if (opts.signal.aborted) killProc('SIGTERM');
				else opts.signal.addEventListener('abort', () => killProc('SIGTERM'), { once: true });
			}

			const exited = new Promise<{ readonly code: number; readonly signal?: string }>((resolve) => {
				proc.wait_async(null, (_p: any, res: any) => {
					try {
						proc.wait_finish(res);
					} catch {
						// ignore
					}
					const code = proc.get_if_exited?.() ? Number(proc.get_exit_status()) : -1;
					const sigNum = proc.get_if_signaled?.() ? Number(proc.get_term_sig()) : undefined;
					resolve({
						code,
						signal: sigNum !== undefined ? String(sigNum) : undefined
					});
				});
			});

			return {
				pid,
				stdoutLines: outQueue.iterable,
				stderrLines: errQueue.iterable,
				exited,
				async writeStdin(data) {
					const stdinPipe = proc.get_stdin_pipe?.();
					if (!stdinPipe) return;
					const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
					await new Promise<void>((resolve, reject) => {
						stdinPipe.write_bytes_async(
							new GLib.Bytes(bytes),
							GLib.PRIORITY_DEFAULT ?? 0,
							null,
							(s: any, res: any) => {
								try {
									s.write_bytes_finish(res);
									resolve();
								} catch (err) {
									reject(err);
								}
							}
						);
					});
				},
				async closeStdin() {
					try {
						proc.get_stdin_pipe?.()?.close?.(null);
					} catch {
						// ignore
					}
				},
				kill: killProc
			};
		},

		launchDetached(argv, opts) {
			const launcher = createCleanGjsLauncher(Gio, GLib, Gio.SubprocessFlags.NONE ?? 0, opts);
			launcher.spawnv([...argv]);
		},

		which(binary) {
			if (!GLib?.find_program_in_path) return null;
			return (GLib.find_program_in_path(binary) as string | null) ?? null;
		}
	};
}

function buildSanitizedNodeEnv(overrides?: Record<string, string | undefined>): Record<string, string | undefined> {
	const env: Record<string, string | undefined> = { ...process.env };
	if (env.LD_PRELOAD && (env.LD_PRELOAD.includes('libwayland_blur') || env.LD_PRELOAD.includes('libgtk4-layer-shell'))) {
		const filtered = env.LD_PRELOAD.split(/[:\s]+/).filter(
			(e) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell')
		);
		if (filtered.length === 0) delete env.LD_PRELOAD;
		else env.LD_PRELOAD = filtered.join(':');
	}
	if (overrides) {
		for (const [k, v] of Object.entries(overrides)) {
			if (v === undefined) delete env[k];
			else env[k] = v;
		}
	}
	return env;
}

function feedStreamLines(stream: NodeJS.ReadableStream | null, queue: LineQueue): void {
	if (!stream) {
		queue.close();
		return;
	}
	let remainder = '';
	stream.setEncoding?.('utf8');
	stream.on('data', (chunk: string | Buffer) => {
		const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
		remainder += text;
		for (;;) {
			const nl = remainder.indexOf('\n');
			if (nl === -1) break;
			let line = remainder.slice(0, nl);
			if (line.endsWith('\r')) line = line.slice(0, -1);
			queue.push(line);
			remainder = remainder.slice(nl + 1);
		}
	});
	stream.on('end', () => {
		if (remainder.length > 0) queue.push(remainder);
		queue.close();
	});
	stream.on('error', (err) => queue.close(err));
}

function createNodeProcessAdapter(): ProcessAdapter {
	const cp = getNodeBuiltin<typeof import('node:child_process')>('node:child_process');
	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	const nodePath = getNodeBuiltin<typeof import('node:path')>('node:path');

	const ensureNode = () => {
		if (!cp || !fs || !nodePath) {
			throw new Error('[#sys/process] Node runtime modules unavailable');
		}
		return { cp, fs, path: nodePath };
	};

	return {
		exec(argv, opts) {
			const { cp: childProc } = ensureNode();
			if (opts?.signal?.aborted) {
				return Promise.reject(makeAbortError());
			}
			return new Promise<ExecResult>((resolve, reject) => {
				const child = childProc.spawn(argv[0], argv.slice(1), {
					cwd: opts?.cwd,
					env: buildSanitizedNodeEnv(opts?.env),
					stdio: 'pipe'
				});
				const outChunks: Buffer[] = [];
				const errChunks: Buffer[] = [];
				let timedOut = false;
				let timer: ReturnType<typeof setTimeout> | null = null;

				const onAbort = () => {
					try {
						child.kill('SIGTERM');
					} catch {
						// ignore
					}
				};
				opts?.signal?.addEventListener('abort', onAbort, { once: true });

				if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
					// sauce-lint-allow core/no-raw-js-timers: Node subprocess timeout tracked in timer and cleared in cleanup()
					timer = setTimeout(() => {
						timedOut = true;
						try {
							child.kill('SIGKILL');
						} catch {
							// ignore
						}
					}, opts.timeoutMs);
				}

				const cleanup = () => {
					opts?.signal?.removeEventListener('abort', onAbort);
					if (timer !== null) {
						clearTimeout(timer);
						timer = null;
					}
				};

				child.stdout.on('data', (c: Buffer) => outChunks.push(c));
				child.stderr.on('data', (c: Buffer) => errChunks.push(c));
				child.on('error', (err) => {
					cleanup();
					reject(err);
				});
				child.on('close', (code, sig) => {
					cleanup();
					if (opts?.signal?.aborted) {
						reject(makeAbortError());
						return;
					}
					const exitCode = code ?? -1;
					resolve({
						ok: exitCode === 0 && sig === null && !timedOut,
						code: exitCode,
						signal: sig ?? undefined,
						stdout: Buffer.concat(outChunks).toString('utf8'),
						stderr: Buffer.concat(errChunks).toString('utf8')
					});
				});

				if (opts?.stdin !== undefined) {
					child.stdin.write(opts.stdin);
				}
				child.stdin.end();
			});
		},

		spawn(argv, opts) {
			const { cp: childProc } = ensureNode();
			const outMode = opts?.stdout ?? 'pipe';
			const errMode = opts?.stderr ?? 'pipe';
			const child = childProc.spawn(argv[0], argv.slice(1), {
				cwd: opts?.cwd,
				env: buildSanitizedNodeEnv(opts?.env),
				stdio: ['pipe', outMode === 'ignore' ? 'ignore' : 'pipe', errMode === 'ignore' ? 'ignore' : 'pipe']
			});

			const outQueue = createLineQueue();
			const errQueue = createLineQueue();
			if (child.stdout) feedStreamLines(child.stdout, outQueue);
			else outQueue.close();
			if (child.stderr) feedStreamLines(child.stderr, errQueue);
			else errQueue.close();

			if (opts?.signal) {
				if (opts.signal.aborted) child.kill('SIGTERM');
				else opts.signal.addEventListener('abort', () => child.kill('SIGTERM'), { once: true });
			}

			const exited = new Promise<{ readonly code: number; readonly signal?: string }>((resolve) => {
				child.on('close', (code, sig) => {
					resolve({ code: code ?? -1, signal: sig ?? undefined });
				});
			});

			return {
				pid: child.pid ?? null,
				stdoutLines: outQueue.iterable,
				stderrLines: errQueue.iterable,
				exited,
				async writeStdin(data) {
					const stdin = child.stdin;
					if (!stdin) return;
					await new Promise<void>((resolve, reject) => {
						stdin.write(data, (err) => (err ? reject(err) : resolve()));
					});
				},
				async closeStdin() {
					child.stdin?.end();
				},
				kill(sig: SignalName = 'SIGTERM') {
					child.kill(sig);
				}
			};
		},

		launchDetached(argv, opts) {
			const { cp: childProc } = ensureNode();
			const child = childProc.spawn(argv[0], argv.slice(1), {
				cwd: opts?.cwd,
				env: buildSanitizedNodeEnv(opts?.env),
				detached: true,
				stdio: 'ignore'
			});
			child.unref();
		},

		which(binary) {
			const { fs: nodeFs, path } = ensureNode();
			if (!binary) return null;
			if (binary.includes('/')) {
				try {
					nodeFs.accessSync(binary, nodeFs.constants.X_OK);
					return binary;
				} catch {
					return null;
				}
			}
			const pathEnv = process.env.PATH ?? '';
			for (const dir of pathEnv.split(path.delimiter)) {
				if (!dir) continue;
				const full = path.join(dir, binary);
				try {
					const st = nodeFs.statSync(full);
					if (st.isFile()) {
						nodeFs.accessSync(full, nodeFs.constants.X_OK);
						return full;
					}
				} catch {
					// continue
				}
			}
			return null;
		}
	};
}

let customAdapter: ProcessAdapter | null = null;
let defaultAdapter: ProcessAdapter | null = null;

function getAdapter(): ProcessAdapter {
	if (customAdapter) return customAdapter;
	if (!defaultAdapter) {
		defaultAdapter = isGjsEnvironment() ? createGjsProcessAdapter() : createNodeProcessAdapter();
	}
	return defaultAdapter;
}

export function setProcessAdapter(adapter: ProcessAdapter): void {
	customAdapter = adapter;
}

export function resetProcessAdapter(): void {
	customAdapter = null;
	defaultAdapter = null;
}

export const exec = (argv: readonly string[], opts?: ExecOptions) => getAdapter().exec(argv, opts);

/** Executes `argv` and returns `stdout`, throwing a clear error on non-zero exit status. */
export async function execAsync(
	argv: readonly string[],
	opts?: AbortSignal | ExecOptions
): Promise<string> {
	const execOpts = opts instanceof AbortSignal ? { signal: opts } : opts;
	const res = await exec(argv, execOpts);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}
export const spawn = (argv: readonly string[], opts?: SpawnOptions) =>
	getAdapter().spawn(argv, opts);
export const launchDetached = (argv: readonly string[], opts?: Pick<ExecOptions, 'cwd' | 'env'>) =>
	getAdapter().launchDetached(argv, opts);
export const which = (binary: string) => getAdapter().which(binary);

export type { ChildProcess, ExecOptions, ExecResult, SignalName, SpawnOptions };
