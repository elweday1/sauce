import { getGI, isGjsEnvironment } from '#gtk';
import { safeRemoveSource } from '../gtk/runtime/signal-scope.ts';
import { bindAbortToCancellable, getNodeBuiltin } from './abort.ts';
import type { UnixServer, UnixSocket } from './types.ts';

export interface SocketAdapter {
	connectUnix(path: string, opts?: { signal?: AbortSignal; timeoutMs?: number }): Promise<UnixSocket>;
	listenUnix(path: string, onConnection: (sock: UnixSocket) => void): UnixServer;
}

const textDecoder = new TextDecoder('utf-8');
const textEncoder = new TextEncoder();

interface BufferedQueue<T> {
	push(item: T): void;
	close(err?: unknown): void;
	iterable(signal?: AbortSignal): AsyncIterable<T>;
}

function createBufferedQueue<T>(): BufferedQueue<T> {
	const items: T[] = [];
	const waiters: Array<{
		resolve: (res: IteratorResult<T>) => void;
		reject: (err: unknown) => void;
	}> = [];
	let closed = false;
	let failure: unknown = undefined;

	const finishAll = (err?: unknown) => {
		if (closed) return;
		closed = true;
		failure = err;
		while (waiters.length > 0) {
			const w = waiters.shift()!;
			if (failure !== undefined) w.reject(failure);
			else w.resolve({ value: undefined as any, done: true });
		}
	};

	return {
		push(item: T) {
			if (closed) return;
			const w = waiters.shift();
			if (w) w.resolve({ value: item, done: false });
			else items.push(item);
		},
		close: finishAll,
		iterable(signal?: AbortSignal): AsyncIterable<T> {
			return {
				[Symbol.asyncIterator](): AsyncIterator<T> {
					const onAbort = () => finishAll();
					signal?.addEventListener('abort', onAbort, { once: true });
					return {
						next() {
							if (signal?.aborted) {
								signal.removeEventListener('abort', onAbort);
								return Promise.resolve({ value: undefined as any, done: true });
							}
							if (items.length > 0) {
								return Promise.resolve({ value: items.shift()!, done: false });
							}
							if (closed) {
								signal?.removeEventListener('abort', onAbort);
								if (failure !== undefined) {
									const e = failure;
									failure = undefined;
									return Promise.reject(e);
								}
								return Promise.resolve({ value: undefined as any, done: true });
							}
							return new Promise((resolve, reject) => {
								waiters.push({ resolve, reject });
							});
						},
						return() {
							signal?.removeEventListener('abort', onAbort);
							return Promise.resolve({ value: undefined as any, done: true });
						}
					};
				}
			};
		}
	};
}

function createGjsSocketWrapper(conn: any, Gio: any, GLib: any): UnixSocket {
	let closed = false;
	let peerPid: number | null = null;
	let peerUid: number | null = null;

	try {
		const creds = conn.get_socket?.()?.get_credentials?.();
		if (creds) {
			peerPid = Number(creds.get_unix_pid?.() ?? -1);
			if (peerPid < 0) peerPid = null;
			peerUid = Number(creds.get_unix_user?.() ?? -1);
			if (peerUid < 0) peerUid = null;
		}
	} catch {
		// peer creds optional
	}

	const inStream = conn.get_input_stream?.();
	const outStream = conn.get_output_stream?.();

	let lineQueue: BufferedQueue<string> | null = null;
	let byteQueue: BufferedQueue<Uint8Array> | null = null;
	let readingMode: 'lines' | 'bytes' | null = null;
	const activeCancellables = new Set<any>();

	const acquireCancellable = (signal?: AbortSignal) => {
		const bound = bindAbortToCancellable(signal);
		if (bound.cancellable) {
			activeCancellables.add(bound.cancellable);
		}
		return {
			cancellable: bound.cancellable,
			dispose() {
				if (bound.cancellable) {
					activeCancellables.delete(bound.cancellable);
				}
				bound.dispose();
			}
		};
	};

	const startLinePump = (signal?: AbortSignal) => {
		if (readingMode !== null || !inStream || !Gio?.DataInputStream) return;
		readingMode = 'lines';
		lineQueue = createBufferedQueue<string>();
		const dis = new Gio.DataInputStream({ base_stream: inStream });
		const { cancellable, dispose } = acquireCancellable(signal);
		const stop = () => {
			dispose();
			lineQueue?.close();
		};
		const readNext = () => {
			if (closed || signal?.aborted) {
				stop();
				return;
			}
			dis.read_line_async(GLib.PRIORITY_DEFAULT ?? 0, cancellable, (s: any, res: any) => {
				try {
					let line: string | null = null;
					if (typeof s.read_line_finish_utf8 === 'function') {
						line = s.read_line_finish_utf8(res)[0];
					} else {
						const [raw] = s.read_line_finish(res);
						line = raw ? textDecoder.decode(raw) : null;
					}
					if (line === null) {
						stop();
						return;
					}
					lineQueue?.push(String(line));
					readNext();
				} catch {
					stop();
				}
			});
		};
		readNext();
	};

	const startBytePump = (signal?: AbortSignal) => {
		if (readingMode !== null || !inStream) return;
		readingMode = 'bytes';
		byteQueue = createBufferedQueue<Uint8Array>();
		const { cancellable, dispose } = acquireCancellable(signal);
		const stop = () => {
			dispose();
			byteQueue?.close();
		};
		const readNext = () => {
			if (closed || signal?.aborted) {
				stop();
				return;
			}
			inStream.read_bytes_async(4096, GLib.PRIORITY_DEFAULT ?? 0, cancellable, (s: any, res: any) => {
				try {
					const gbytes = s.read_bytes_finish(res);
					const data = gbytes?.get_data?.();
					if (!data || data.length === 0) {
						stop();
						return;
					}
					byteQueue?.push(data instanceof Uint8Array ? data : Uint8Array.from(data));
					readNext();
				} catch {
					stop();
				}
			});
		};
		readNext();
	};

	return {
		peerPid,
		peerUid,
		async write(data, signal?: AbortSignal) {
			if (closed || !outStream) return;
			if (signal?.aborted) {
				const err = new Error('Socket write aborted');
				err.name = 'AbortError';
				throw err;
			}
			const bytes = typeof data === 'string' ? textEncoder.encode(data) : data;
			const { cancellable, dispose } = acquireCancellable(signal);
			try {
				await new Promise<void>((resolve, reject) => {
					outStream.write_all_async(
						bytes,
						GLib.PRIORITY_DEFAULT ?? 0,
						cancellable,
						(s: any, res: any) => {
							try {
								s.write_all_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				});
			} finally {
				dispose();
			}
		},
		writeLine(line, signal?: AbortSignal) {
			return (this.write as (d: string, s?: AbortSignal) => Promise<void>)(`${line}\n`, signal);
		},
		lines(signal) {
			startLinePump(signal);
			return lineQueue!.iterable(signal);
		},
		bytes(signal) {
			startBytePump(signal);
			return byteQueue!.iterable(signal);
		},
		close() {
			if (closed) return;
			closed = true;
			for (const c of [...activeCancellables]) {
				try {
					c.cancel?.();
				} catch {
					// ignore
				}
			}
			activeCancellables.clear();
			try {
				conn.close?.(null);
			} catch {
				// ignore
			}
			lineQueue?.close();
			byteQueue?.close();
		}
	};
}

function createGjsSocketAdapter(): SocketAdapter {
	const Gio = getGI('Gio', '2.0');
	const GioUnix = getGI('GioUnix', '2.0');
	const GLib = getGI('GLib', '2.0');

	const newUnixAddr = (sockPath: string) => {
		const Ctor = GioUnix?.SocketAddress ?? Gio?.UnixSocketAddress;
		return typeof Ctor?.new === 'function' ? Ctor.new(sockPath) : new Ctor({ path: sockPath });
	};

	return {
		connectUnix(sockPath, opts) {
			if (!Gio?.SocketClient || !GLib) {
				return Promise.reject(new Error('[#sys/socket] Gio.SocketClient unavailable'));
			}
			if (opts?.signal?.aborted) {
				const err = new Error('Socket connection aborted');
				err.name = 'AbortError';
				return Promise.reject(err);
			}

			return new Promise<UnixSocket>((resolve, reject) => {
				const client = new Gio.SocketClient();
				const { cancellable, dispose } = bindAbortToCancellable(opts?.signal);
				let timedOut = false;
				let timerId: number | null = null;
				const clearConnectTimer = () => {
					if (timerId !== null) {
						const id = timerId;
						timerId = null;
						safeRemoveSource(GLib, id);
					}
				};
				if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
					// sauce-lint-allow core/no-raw-glib-timers: socket connect timeout tracked in timerId and cleared via clearConnectTimer()
					timerId = GLib.timeout_add(
						GLib.PRIORITY_DEFAULT ?? 0,
						Math.max(1, Math.round(opts.timeoutMs)),
						() => {
							timerId = null;
							timedOut = true;
							try {
								cancellable?.cancel?.();
							} catch {
								// ignore
							}
							return GLib.SOURCE_REMOVE ?? false;
						}
					);
				}
				try {
					const addr = newUnixAddr(sockPath);
					client.connect_async(addr, cancellable, (_c: any, res: any) => {
						clearConnectTimer();
						dispose();
						try {
							const conn = client.connect_finish(res);
							try {
								conn.get_socket?.()?.set_timeout?.(0);
							} catch {
								// ignore
							}
							resolve(createGjsSocketWrapper(conn, Gio, GLib));
						} catch (err) {
							if (timedOut) {
								reject(
									new Error(`Socket connection timed out after ${opts?.timeoutMs}ms`)
								);
							} else {
								reject(err);
							}
						}
					});
				} catch (err) {
					clearConnectTimer();
					dispose();
					reject(err);
				}
			});
		},

		listenUnix(sockPath, onConnection) {
			if (!Gio?.SocketService || !GLib) {
				return { path: sockPath, close: () => {} };
			}
			try {
				const existing = Gio.File.new_for_path(sockPath);
				if (GLib.file_test(sockPath, GLib.FileTest.EXISTS)) {
					existing.delete(null);
				}
			} catch {
				// ignore
			}

			const service = new Gio.SocketService();
			const addr = newUnixAddr(sockPath);
			service.add_address(addr, Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);
			const sigId = service.connect('incoming', (_svc: any, conn: any) => {
				onConnection(createGjsSocketWrapper(conn, Gio, GLib));
				return false;
			});
			service.start();

			return {
				path: sockPath,
				close() {
					try {
						service.disconnect(sigId);
						service.stop();
						service.close();
					} catch {
						// ignore
					}
					try {
						Gio.File.new_for_path(sockPath).delete(null);
					} catch {
						// ignore
					}
				}
			};
		}
	};
}

function createNodeSocketWrapper(sock: import('node:net').Socket): UnixSocket {
	const byteQ = createBufferedQueue<Uint8Array>();
	const lineQ = createBufferedQueue<string>();
	let lineBuffer = '';
	let mode: 'lines' | 'bytes' | null = null;

	sock.on('data', (chunk: Buffer) => {
		const copy = new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
		if (mode === 'bytes') {
			byteQ.push(copy);
			return;
		}
		lineBuffer += chunk.toString('utf8');
		for (;;) {
			const nl = lineBuffer.indexOf('\n');
			if (nl === -1) break;
			let line = lineBuffer.slice(0, nl);
			if (line.endsWith('\r')) line = line.slice(0, -1);
			lineQ.push(line);
			lineBuffer = lineBuffer.slice(nl + 1);
		}
	});
	sock.on('end', () => {
		if (lineBuffer.length > 0) {
			lineQ.push(lineBuffer);
			lineBuffer = '';
		}
		lineQ.close();
		byteQ.close();
	});
	sock.on('close', () => {
		lineQ.close();
		byteQ.close();
	});
	sock.on('error', (err) => {
		lineQ.close(err);
		byteQ.close(err);
	});

	return {
		peerPid: null,
		peerUid: null,
		async write(data) {
			await new Promise<void>((resolve, reject) => {
				sock.write(data, (err) => (err ? reject(err) : resolve()));
			});
		},
		writeLine(line) {
			return this.write(`${line}\n`);
		},
		lines(signal) {
			if (mode === null) mode = 'lines';
			return lineQ.iterable(signal);
		},
		bytes(signal) {
			if (mode === null) mode = 'bytes';
			return byteQ.iterable(signal);
		},
		close() {
			sock.destroy();
		}
	};
}

function createNodeSocketAdapter(): SocketAdapter {
	const net = getNodeBuiltin<typeof import('node:net')>('node:net');
	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');

	const ensureNet = () => {
		if (!net || !fs) throw new Error('[#sys/socket] Node net runtime unavailable');
		return { net, fs };
	};

	return {
		connectUnix(sockPath, opts) {
			const { net: nodeNet } = ensureNet();
			if (opts?.signal?.aborted) {
				const err = new Error('Socket connection aborted');
				err.name = 'AbortError';
				return Promise.reject(err);
			}
			return new Promise<UnixSocket>((resolve, reject) => {
				const sock = nodeNet.createConnection({ path: sockPath });
				let timer: ReturnType<typeof setTimeout> | null = null;
				const cleanup = () => {
					if (timer !== null) {
						clearTimeout(timer);
						timer = null;
					}
					opts?.signal?.removeEventListener('abort', onAbort);
				};
				const onAbort = () => {
					cleanup();
					sock.destroy();
					const err = new Error('Socket connection aborted');
					err.name = 'AbortError';
					reject(err);
				};
				opts?.signal?.addEventListener('abort', onAbort, { once: true });

				if (opts?.timeoutMs !== undefined && opts.timeoutMs > 0) {
					// sauce-lint-allow core/no-raw-js-timers: Node socket connect timeout tracked in timer and cleared in cleanup()
					timer = setTimeout(() => {
						cleanup();
						sock.destroy();
						reject(new Error(`Socket connection timed out after ${opts.timeoutMs}ms`));
					}, opts.timeoutMs);
				}

				sock.once('connect', () => {
					cleanup();
					resolve(createNodeSocketWrapper(sock));
				});
				sock.once('error', (err) => {
					cleanup();
					reject(err);
				});
			});
		},

		listenUnix(sockPath, onConnection) {
			const { net: nodeNet, fs: nodeFs } = ensureNet();
			try {
				if (nodeFs.existsSync(sockPath)) nodeFs.unlinkSync(sockPath);
			} catch {
				// ignore
			}
			const server = nodeNet.createServer((sock) => {
				onConnection(createNodeSocketWrapper(sock));
			});
			server.listen(sockPath);
			return {
				path: sockPath,
				close() {
					try {
						server.close();
					} catch {
						// ignore
					}
					try {
						if (nodeFs.existsSync(sockPath)) nodeFs.unlinkSync(sockPath);
					} catch {
						// ignore
					}
				}
			};
		}
	};
}

let customAdapter: SocketAdapter | null = null;
let defaultAdapter: SocketAdapter | null = null;

function getAdapter(): SocketAdapter {
	if (customAdapter) return customAdapter;
	if (!defaultAdapter) {
		defaultAdapter = isGjsEnvironment() ? createGjsSocketAdapter() : createNodeSocketAdapter();
	}
	return defaultAdapter;
}

export function setSocketAdapter(adapter: SocketAdapter): void {
	customAdapter = adapter;
}

export function resetSocketAdapter(): void {
	customAdapter = null;
	defaultAdapter = null;
}

export const connectUnix = (
	path: string,
	opts?: { signal?: AbortSignal; timeoutMs?: number }
): Promise<UnixSocket> => getAdapter().connectUnix(path, opts);

export const listenUnix = (path: string, onConnection: (sock: UnixSocket) => void): UnixServer =>
	getAdapter().listenUnix(path, onConnection);

export type { UnixServer, UnixSocket };
