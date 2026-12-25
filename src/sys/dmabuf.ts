/**
 * Non-blocking zero-copy DMA-BUF FD + fallback RGBA Unix socket receiver for `#sys/dmabuf`.
 *
 * Reads `[u32 jsonLen][JSON metadata]` followed by either:
 * - `mode === 'dmabuf'`: `nPlanes` file descriptors via `SCM_RIGHTS` (`receive_fd` async watch), OR
 * - `mode !== 'dmabuf'`: `width * height * 4` RGBA bytes (fallback path).
 */

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import { safeRemoveSource } from '../gtk/runtime/signal-scope.ts';

export interface DmabufFrameMetadata {
	mode?: 'dmabuf' | 'rgba';
	id: string;
	appId: string;
	title: string;
	width: number;
	height: number;
	fourcc?: number;
	modifierLo?: number;
	modifierHi?: number;
	nPlanes?: number;
	offsets?: number[];
	strides?: number[];
}

export type DmabufFramePayload =
	| { kind: 'dmabuf'; fds: number[] }
	| { kind: 'rgba'; rgba: Uint8Array };

export interface DmabufReceiverHandle {
	close(): void;
}

function closeFds(fds: readonly number[]): void {
	for (const fd of fds) {
		if (!Number.isFinite(fd) || fd < 0) continue;
		try {
			(GLib as any).close?.(fd);
		} catch {
			// ignore close error
		}
	}
}

function readExactAsync(
	stream: any,
	len: number,
	cancellable: any
): Promise<Uint8Array | null> {
	return new Promise((resolve, reject) => {
		const out = new Uint8Array(len);
		let off = 0;
		const pump = () => {
			if (off >= len) {
				resolve(out);
				return;
			}
			stream.read_bytes_async(len - off, GLib.PRIORITY_DEFAULT, cancellable, (_src: any, res: any) => {
				try {
					const gbytes = stream.read_bytes_finish(res);
					const chunk = gbytes.get_data();
					if (!chunk || chunk.length === 0) {
						resolve(null);
						return;
					}
					out.set(chunk, off);
					off += chunk.length;
					pump();
				} catch (err) {
					reject(err);
				}
			});
		};
		pump();
	});
}

function receiveFdAsync(
	conn: any,
	channel: any | null,
	cancellable: any,
	timeoutMs = 500
): Promise<number | null> {
	return new Promise((resolve, reject) => {
		const tryReceive = (): { done: boolean; fd?: number } => {
			if (cancellable?.is_cancelled?.()) {
				return { done: true };
			}
			try {
				const fd = Number(conn.receive_fd(cancellable));
				if (!Number.isFinite(fd) || fd < 0) {
					throw new Error('Invalid DMA-BUF FD received');
				}
				return { done: true, fd };
			} catch (err: any) {
				if (
					typeof err?.matches === 'function' &&
					err.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.WOULD_BLOCK)
				) {
					return { done: false };
				}
				throw err;
			}
		};

		try {
			const fast = tryReceive();
			if (fast.done) {
				resolve(fast.fd ?? null);
				return;
			}
		} catch (err) {
			reject(err);
			return;
		}

		if (!channel) {
			reject(new Error('No non-blocking channel for DMA-BUF FD receive'));
			return;
		}

		let finished = false;
		let watchId: number | null = null;
		let timerId: ReturnType<typeof setTimeout> | null = null;
		let cancelId: number | null = null;

		const cleanup = (fromCancellable = false) => {
			if (watchId !== null) {
				safeRemoveSource(GLib, watchId);
				watchId = null;
			}
			if (timerId !== null) {
				clearTimeout(timerId);
				timerId = null;
			}
			if (cancelId !== null && cancellable && typeof cancellable.disconnect === 'function') {
				const id = cancelId;
				cancelId = null;
				// g_cancellable_disconnect() deadlocks if called synchronously inside a 'cancelled' callback.
				if (fromCancellable) {
					// sauce-lint-allow core/no-raw-js-timers: one-shot 0ms defer avoids g_cancellable_disconnect deadlock
					setTimeout(() => {
						try {
							cancellable.disconnect(id);
						} catch {
							// ignore
						}
					}, 0);
				} else {
					try {
						cancellable.disconnect(id);
					} catch {
						// ignore
					}
				}
			}
		};

		const finishResolve = (fd: number | null, fromCancellable = false) => {
			if (finished) return;
			finished = true;
			cleanup(fromCancellable);
			resolve(fd);
		};

		const finishReject = (err: unknown) => {
			if (finished) return;
			finished = true;
			cleanup(false);
			reject(err);
		};

		if (cancellable && typeof cancellable.connect === 'function') {
			cancelId = cancellable.connect(() => finishResolve(null, true));
		}

		// sauce-lint-allow core/no-raw-js-timers: DMA-BUF receive timeout tracked in timerId and cleared in cleanup()
		timerId = setTimeout(() => {
			finishReject(new Error('Timed out waiting for DMA-BUF FD'));
		}, timeoutMs);

		watchId = GLib.io_add_watch(
			channel,
			GLib.PRIORITY_DEFAULT,
			GLib.IOCondition.IN | GLib.IOCondition.HUP | GLib.IOCondition.ERR,
			(_src: any, cond: number) => {
				try {
					const res = tryReceive();
					if (res.done) {
						finishResolve(res.fd ?? null);
						return GLib.SOURCE_REMOVE;
					}
					if ((cond & (GLib.IOCondition.HUP | GLib.IOCondition.ERR)) !== 0) {
						finishResolve(null);
						return GLib.SOURCE_REMOVE;
					}
					return GLib.SOURCE_CONTINUE;
				} catch (err) {
					finishReject(err);
					return GLib.SOURCE_REMOVE;
				}
			}
		);
	});
}

export function createDmabufSocketServer(
	sockPath: string | null | undefined,
	onFrame: (meta: DmabufFrameMetadata, payload: DmabufFramePayload) => void
): { handle: DmabufReceiverHandle; sockPath: string } | null {
	const resolvedPath =
		sockPath && sockPath.length > 0
			? sockPath
			: `${GLib.get_user_runtime_dir()}/shell/thumbs/dmabuf.sock`;
	if (!resolvedPath) return null;

	try {
		const dir = GLib.path_get_dirname(resolvedPath);
		GLib.mkdir_with_parents(dir, 0o700);
		GLib.unlink(resolvedPath);

		const listener = new Gio.SocketListener();
		const addr = new Gio.UnixSocketAddress({ path: resolvedPath });
		listener.add_address(addr, Gio.SocketType.STREAM, Gio.SocketProtocol.DEFAULT, null);

		const cancellable = new Gio.Cancellable();
		let closed = false;
		let activeConn: any = null;

		const pumpConnection = async (conn: any) => {
			const input = conn.get_input_stream();
			const sock = typeof conn.get_socket === 'function' ? conn.get_socket() : null;
			sock?.set_blocking?.(false);

			let channel: any = null;
			const sockFd = typeof sock?.get_fd === 'function' ? Number(sock.get_fd()) : -1;
			if (Number.isFinite(sockFd) && sockFd >= 0 && typeof GLib.IOChannel?.unix_new === 'function') {
				channel = GLib.IOChannel.unix_new(sockFd);
				channel.set_close_on_unref?.(false);
			}

			const decoder = new TextDecoder();

			while (!closed) {
				const hdr = await readExactAsync(input, 4, cancellable);
				if (!hdr) break;
				const view = new DataView(hdr.buffer, hdr.byteOffset, hdr.byteLength);
				const msgLen = view.getUint32(0, true);
				if (msgLen === 0 || msgLen > 65536) break;

				const body = await readExactAsync(input, msgLen, cancellable);
				if (!body) break;

				let meta: DmabufFrameMetadata;
				try {
					meta = JSON.parse(decoder.decode(body)) as DmabufFrameMetadata;
				} catch {
					break;
				}
				const w = Math.trunc(Number(meta.width) || 0);
				const h = Math.trunc(Number(meta.height) || 0);

				if (meta.mode === 'dmabuf') {
					const nPlanes = Math.trunc(Number(meta.nPlanes) || 0);
					if (
						w <= 0 ||
						h <= 0 ||
						w > 16384 ||
						h > 16384 ||
						nPlanes <= 0 ||
						nPlanes > 4 ||
						!Array.isArray(meta.offsets) ||
						!Array.isArray(meta.strides) ||
						meta.offsets.length < nPlanes ||
						meta.strides.length < nPlanes
					) {
						break;
					}

					const fds: number[] = [];
					try {
						for (let i = 0; i < nPlanes; i++) {
							const fd = await receiveFdAsync(conn, channel, cancellable, 500);
							if (fd === null || !Number.isFinite(fd) || fd < 0) {
								closeFds(fds);
								return;
							}
							fds.push(fd);
						}
					} catch (err) {
						closeFds(fds);
						throw err;
					}

					if (!closed) {
						onFrame(meta, { kind: 'dmabuf', fds });
					} else {
						closeFds(fds);
					}
					continue;
				}

				if (w <= 0 || h <= 0 || w > 2048 || h > 2048) break;
				const rgba = await readExactAsync(input, w * h * 4, cancellable);
				if (!rgba) break;
				if (!closed) {
					onFrame(meta, { kind: 'rgba', rgba });
				}
			}
		};

		const acceptLoop = () => {
			if (closed) return;
			listener.accept_async(cancellable, (_src: any, res: any) => {
				if (closed) return;
				try {
					const [conn] = listener.accept_finish(res);
					activeConn = conn;
					void pumpConnection(conn)
						.catch(() => {})
						.finally(() => {
							try {
								conn.close(null);
							} catch {
								// ignore
							}
							if (activeConn === conn) activeConn = null;
						});
				} catch {
					// ignore
				}
				if (!closed) acceptLoop();
			});
		};
		acceptLoop();

		return {
			sockPath: resolvedPath,
			handle: {
				close() {
					if (closed) return;
					closed = true;
					try {
						cancellable.cancel();
					} catch {
						// ignore
					}
					try {
						activeConn?.close(null);
					} catch {
						// ignore
					}
					activeConn = null;
					try {
						listener.close();
					} catch {
						// ignore
					}
					try {
						GLib.unlink(resolvedPath);
					} catch {
						// ignore
					}
				}
			}
		};
	} catch {
		return null;
	}
}
