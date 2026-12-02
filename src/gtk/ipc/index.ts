/**
 * Unix Domain Socket JSON-RPC Server, Client, Typed Dispatcher & Event Streaming (`svelte-gjs/ipc`).
 *
 * Gives any Wayland shell, background daemon, or desktop app instant local IPC over
 * `${XDG_RUNTIME_DIR}/<app>.sock` with newline-delimited JSON framing, request/response RPC,
 * and topic-based pub/sub streaming.
 */

import { getGI } from '../runtime/gi.js';

export type IpcHandler = (...args: any[]) => unknown | Promise<unknown>;
export type IpcTargetHandlers = Record<string, IpcHandler>;

export interface IpcRequest {
	id?: string | number;
	target?: string;
	method?: string;
	/** Optional alias for `method` (compatible with `{ target, fn, args }` CLI callers). */
	fn?: string;
	args?: unknown[];
	params?: unknown[];
	op?: 'call' | 'list' | 'ping' | 'subscribe' | 'unsubscribe';
	topic?: string;
	topics?: string[];
}

export interface IpcResponse<T = unknown> {
	id?: string | number;
	ok: boolean;
	result?: T;
	error?: string;
	code?: 'UNKNOWN_TARGET' | 'UNKNOWN_METHOD' | 'BAD_REQUEST' | 'HANDLER_ERROR';
}

export interface IpcEventFrame<T = unknown> {
	event: string;
	data: T;
	timestamp: number;
}

export interface IpcTargetInfo {
	target: string;
	methods: string[];
}

export interface IpcDispatcher {
	register(target: string, handlers: IpcTargetHandlers): () => void;
	unregister(target: string): void;
	hasTarget(target: string): boolean;
	listTargets(): IpcTargetInfo[];
	dispatch(raw: IpcRequest | string): Promise<IpcResponse>;
}

export interface IpcServerOptions {
	socketPath: string;
	dispatcher: IpcDispatcher;
	onError?: (error: unknown) => void;
	/** Maximum allowed incoming JSON line size in bytes (default: 1 MiB). */
	maxLineBytes?: number;
	/** Maximum number of simultaneous connected IPC clients (default: 64). */
	maxClients?: number;
	/** Maximum queued outbound frames per client before disconnecting slow consumers (default: 512). */
	maxClientQueue?: number;
}

export interface IpcServer {
	readonly socketPath: string;
	readonly running: boolean;
	readonly clientCount: number;
	start(): boolean;
	stop(): void;
	/** Broadcasts a real-time event frame to all connected clients subscribed to `topic` (or `'*'`). */
	broadcast<T = unknown>(topic: string, data: T): number;
}

export interface SubscribeIpcOptions {
	onError?: (error: unknown) => void;
	onClose?: () => void;
}

const DEFAULT_MAX_LINE_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_MAX_CLIENTS = 64;
const DEFAULT_MAX_CLIENT_QUEUE = 512;

function encodeJsonLine(payload: unknown): Uint8Array {
	const text = `${JSON.stringify(payload)}\n`;
	if (typeof TextEncoder !== 'undefined') {
		return new TextEncoder().encode(text);
	}
	const bytes = new Uint8Array(text.length);
	for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
	return bytes;
}

function getCurrentUnixUid(Gio: any): number | null {
	try {
		if (Gio?.Credentials) {
			const creds = new Gio.Credentials();
			if (typeof creds.get_unix_user === 'function') {
				const uid = creds.get_unix_user();
				if (typeof uid === 'number' && uid >= 0) return uid;
			}
		}
	} catch {
		// fall back to Node getuid if available
	}
	if (typeof process !== 'undefined' && typeof process.getuid === 'function') {
		return process.getuid();
	}
	return null;
}

/**
 * Resolves a secure per-user runtime Unix socket path `${XDG_RUNTIME_DIR}/${name}.sock`
 * using `GLib.get_user_runtime_dir()` or `XDG_RUNTIME_DIR` (never world-writable `/tmp`).
 */
export function defaultRuntimeSocketPath(name: string): string {
	const GLib = getGI('GLib', '2.0');
	const runtimeDir =
		GLib?.get_user_runtime_dir?.() ||
		(typeof process !== 'undefined' ? process.env?.XDG_RUNTIME_DIR : '') ||
		'';
	if (!runtimeDir) {
		throw new Error(
			'[svelte-gjs/ipc] Cannot resolve secure runtime socket path: XDG_RUNTIME_DIR / GLib.get_user_runtime_dir() is unavailable.'
		);
	}
	const clean = name.replace(/\.sock$/, '').replace(/[^a-zA-Z0-9._-]/g, '-');
	return `${runtimeDir}/${clean}.sock`;
}

/**
 * Pure, framework-free JSON-RPC command dispatcher.
 * Supports both `{ target, method, args }` and dotted `{ method: "target.action", params }`.
 */
export function createIpcDispatcher(): IpcDispatcher {
	const targets = new Map<string, IpcTargetHandlers>();

	function register(target: string, handlers: IpcTargetHandlers): () => void {
		targets.set(target, { ...handlers });
		return () => {
			if (targets.has(target)) targets.delete(target);
		};
	}

	function unregister(target: string): void {
		targets.delete(target);
	}

	function listTargets(): IpcTargetInfo[] {
		const out: IpcTargetInfo[] = [];
		for (const [target, handlers] of targets.entries()) {
			out.push({ target, methods: Object.keys(handlers).sort() });
		}
		return out.sort((a, b) => a.target.localeCompare(b.target));
	}

	async function dispatch(raw: IpcRequest | string): Promise<IpcResponse> {
		let req: IpcRequest;
		if (typeof raw === 'string') {
			try {
				req = JSON.parse(raw) as IpcRequest;
			} catch {
				return { ok: false, code: 'BAD_REQUEST', error: 'Invalid JSON payload' };
			}
		} else {
			req = raw;
		}

		if (!req || typeof req !== 'object') {
			return { ok: false, code: 'BAD_REQUEST', error: 'Request must be an object' };
		}

		const id = req.id;
		const reply = <T>(payload: IpcResponse<T>): IpcResponse<T> =>
			id === undefined ? payload : { id, ...payload };

		if (req.op === 'ping' || (!req.target && req.method === 'ping')) {
			return reply({ ok: true, result: { pong: true } });
		}
		if (req.op === 'list' || (!req.target && req.method === 'list')) {
			return reply({ ok: true, result: listTargets() });
		}

		let targetName = req.target;
		let methodName = req.method ?? req.fn;
		if (!targetName && typeof methodName === 'string' && methodName.includes('.')) {
			const dot = methodName.indexOf('.');
			targetName = methodName.slice(0, dot);
			methodName = methodName.slice(dot + 1);
		}

		if (!targetName || !methodName) {
			return reply({
				ok: false,
				code: 'BAD_REQUEST',
				error: 'Missing target or method'
			});
		}

		const group = targets.get(targetName);
		if (!group) {
			return reply({
				ok: false,
				code: 'UNKNOWN_TARGET',
				error: `Unknown IPC target "${targetName}"`
			});
		}

		const fn = Object.hasOwn(group, methodName) ? group[methodName] : undefined;
		if (typeof fn !== 'function') {
			return reply({
				ok: false,
				code: 'UNKNOWN_METHOD',
				error: `Unknown method "${methodName}" on target "${targetName}"`
			});
		}

		const callArgs = Array.isArray(req.args)
			? req.args
			: Array.isArray(req.params)
				? req.params
				: [];

		try {
			const result = await fn(...callArgs);
			return reply({ ok: true, result: result === undefined ? null : result });
		} catch (err) {
			return reply({
				ok: false,
				code: 'HANDLER_ERROR',
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	return {
		register,
		unregister,
		hasTarget: (t: string) => targets.has(t),
		listTargets,
		dispatch
	};
}

interface ClientConn {
	connection: any;
	outStream: any;
	cancellable: any;
	topics: Set<string>;
	closed: boolean;
	writing: boolean;
	closeAfterFlush: boolean;
	queue: Uint8Array[];
	lineChunks: Uint8Array[];
	lineByteLen: number;
}

function extractGBytes(gbytes: any): Uint8Array | null {
	if (!gbytes) return null;
	const raw =
		typeof gbytes.get_data === 'function'
			? gbytes.get_data()
			: typeof gbytes.toArray === 'function'
				? gbytes.toArray()
				: gbytes;
	if (!raw) return null;
	if (raw instanceof Uint8Array) return raw;
	if (ArrayBuffer.isView(raw)) {
		return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
	}
	if (Array.isArray(raw)) return Uint8Array.from(raw);
	return null;
}

function concatUint8Arrays(chunks: readonly Uint8Array[], totalLen: number): Uint8Array {
	const out = new Uint8Array(totalLen);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return out;
}

function extractRequestTopics(parsed: IpcRequest): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const pushTopic = (raw: unknown) => {
		if (typeof raw !== 'string') return;
		const clean = raw.trim();
		if (!clean || seen.has(clean)) return;
		seen.add(clean);
		out.push(clean);
	};
	if (Array.isArray(parsed.topics)) {
		for (const item of parsed.topics) pushTopic(item);
	}
	if (typeof parsed.topic === 'string') {
		pushTopic(parsed.topic);
	}
	return out;
}

function writeAllBytesAsync(
	outStream: any,
	data: Uint8Array,
	priority: number,
	cancellable: any
): Promise<void> {
	const GLib = getGI('GLib', '2.0');
	return new Promise<void>((resolve, reject) => {
		let offset = 0;

		const writeNext = () => {
			if (offset >= data.byteLength) {
				resolve();
				return;
			}
			const slice = offset === 0 ? data : data.subarray(offset);
			try {
				const gbytes = GLib?.Bytes ? new GLib.Bytes(slice) : slice;
				outStream.write_bytes_async(gbytes, priority, cancellable, (s: any, res: any) => {
					try {
						const written = s.write_bytes_finish(res);
						if (typeof written === 'number') {
							if (written <= 0) {
								reject(new Error('IPC stream closed during write'));
								return;
							}
							offset += written;
						} else {
							offset = data.byteLength;
						}
						writeNext();
					} catch (err) {
						reject(err);
					}
				});
			} catch (err) {
				reject(err);
			}
		};

		writeNext();
	});
}

/**
 * Native GTK/Gio Unix domain socket JSON-RPC server supporting both request/response RPC
 * and live topic-based event streaming (`subscribe` / `unsubscribe` / `broadcast`).
 */
export function createIpcServer(options: IpcServerOptions): IpcServer {
	const { socketPath, dispatcher, onError } = options;
	const maxLineBytes = Math.max(1024, options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES);
	const maxClients = Math.max(1, options.maxClients ?? DEFAULT_MAX_CLIENTS);
	const maxClientQueue = Math.max(16, options.maxClientQueue ?? DEFAULT_MAX_CLIENT_QUEUE);
	const clients = new Set<ClientConn>();
	let service: any = null;
	let incomingSignalId: number | null = null;
	let running = false;

	function closeClient(client: ClientConn) {
		if (client.closed) return;
		client.closed = true;
		client.queue.length = 0;
		client.lineChunks.length = 0;
		client.lineByteLen = 0;
		clients.delete(client);
		try {
			client.cancellable?.cancel?.();
		} catch {
			// ignore
		}
		try {
			client.connection.close?.(null);
		} catch {
			// ignore
		}
	}

	function flushClientQueue(client: ClientConn): void {
		if (client.closed || client.writing) return;
		const next = client.queue.shift();
		if (!next) {
			if (client.closeAfterFlush) {
				closeClient(client);
			}
			return;
		}

		client.writing = true;
		const GLib = getGI('GLib', '2.0');
		try {
			const gbytes = GLib?.Bytes ? new GLib.Bytes(next) : next;
			client.outStream.write_bytes_async(
				gbytes,
				GLib?.PRIORITY_DEFAULT ?? 0,
				client.cancellable,
				(s: any, res: any) => {
					client.writing = false;
					try {
						const written = s.write_bytes_finish(res);
						if (client.closed) return;
						if (typeof written === 'number') {
							if (written <= 0) {
								closeClient(client);
								return;
							}
							if (written < next.byteLength) {
								client.queue.unshift(next.subarray(written));
							}
						}
						flushClientQueue(client);
					} catch {
						closeClient(client);
					}
				}
			);
		} catch {
			client.writing = false;
			closeClient(client);
		}
	}

	function writeJsonLine(client: ClientConn, payload: unknown): boolean {
		if (client.closed) return false;
		if (client.queue.length >= maxClientQueue) {
			closeClient(client);
			return false;
		}
		try {
			const raw = encodeJsonLine(payload);
			client.queue.push(raw);
			flushClientQueue(client);
			return true;
		} catch {
			closeClient(client);
			return false;
		}
	}

	const utf8Decoder = new TextDecoder('utf-8');
	const readChunkBytes = Math.min(8192, maxLineBytes + 1);

	function rejectOverlongLine(client: ClientConn): void {
		client.lineChunks.length = 0;
		client.lineByteLen = 0;
		client.closeAfterFlush = true;
		writeJsonLine(client, {
			ok: false,
			code: 'BAD_REQUEST',
			error: `IPC request line exceeds ${maxLineBytes} byte limit`
		});
	}

	function pumpClientReads(client: ClientConn, inStream: any) {
		if (client.closed || client.closeAfterFlush) return;
		const GLib = getGI('GLib', '2.0');
		inStream.read_bytes_async(
			readChunkBytes,
			GLib?.PRIORITY_DEFAULT ?? 0,
			client.cancellable,
			(stream: any, res: any) => {
				if (client.closed || client.closeAfterFlush) return;
				try {
					const gbytes = stream.read_bytes_finish(res);
					const chunk = extractGBytes(gbytes);
					if (!chunk || chunk.byteLength === 0) {
						closeClient(client);
						return;
					}

					let segStart = 0;
					for (let i = 0; i < chunk.byteLength; i++) {
						if (chunk[i] !== 0x0a) continue;

						let segEnd = i;
						if (segEnd > segStart && chunk[segEnd - 1] === 0x0d) {
							segEnd--;
						}
						const segLen = segEnd - segStart;
						const totalLineBytes = client.lineByteLen + segLen;
						if (totalLineBytes > maxLineBytes) {
							rejectOverlongLine(client);
							return;
						}

						let fullBytes: Uint8Array;
						if (client.lineChunks.length === 0) {
							fullBytes = chunk.subarray(segStart, segEnd);
						} else {
							if (segLen > 0) {
								client.lineChunks.push(chunk.subarray(segStart, segEnd));
							}
							fullBytes = concatUint8Arrays(client.lineChunks, totalLineBytes);
							if (fullBytes.byteLength > 0 && fullBytes[fullBytes.byteLength - 1] === 0x0d) {
								fullBytes = fullBytes.subarray(0, fullBytes.byteLength - 1);
							}
						}

						client.lineChunks.length = 0;
						client.lineByteLen = 0;

						const trimmed = utf8Decoder.decode(fullBytes).trim();
						if (trimmed.length > 0) {
							void handleLine(client, trimmed);
						}
						segStart = i + 1;
					}

					if (segStart < chunk.byteLength) {
						const tailLen = chunk.byteLength - segStart;
						if (client.lineByteLen + tailLen > maxLineBytes) {
							rejectOverlongLine(client);
							return;
						}
						// Copy tail slice so we do not pin the full backing buffer across reads
						client.lineChunks.push(chunk.slice(segStart));
						client.lineByteLen += tailLen;
					}

					pumpClientReads(client, inStream);
				} catch {
					closeClient(client);
				}
			}
		);
	}

	async function handleLine(client: ClientConn, line: string) {
		let parsed: IpcRequest;
		try {
			parsed = JSON.parse(line) as IpcRequest;
		} catch {
			writeJsonLine(client, { ok: false, code: 'BAD_REQUEST', error: 'Invalid JSON payload' });
			return;
		}

		if (!parsed || typeof parsed !== 'object') {
			writeJsonLine(client, { ok: false, code: 'BAD_REQUEST', error: 'Request must be an object' });
			return;
		}

		const id = parsed.id;
		const withId = <T>(resp: IpcResponse<T>): IpcResponse<T> =>
			id !== undefined && resp.id === undefined ? { id, ...resp } : resp;

		const isSubscribe =
			parsed.op === 'subscribe' ||
			(!parsed.target && (parsed.method === 'subscribe' || parsed.fn === 'subscribe'));
		if (isSubscribe) {
			const requestedTopics = extractRequestTopics(parsed);
			const topicsToAdd =
				requestedTopics.length > 0
					? requestedTopics
					: parsed.topic === undefined && parsed.topics === undefined
						? ['*']
						: [];
			if (topicsToAdd.length === 0) {
				writeJsonLine(
					client,
					withId({ ok: false, code: 'BAD_REQUEST', error: 'Missing or invalid subscribe topic(s)' })
				);
				return;
			}
			for (const t of topicsToAdd) client.topics.add(t);
			const subscribedVal =
				topicsToAdd.length === 1 && !Array.isArray(parsed.topics) ? topicsToAdd[0] : topicsToAdd;
			writeJsonLine(
				client,
				withId({ ok: true, result: { subscribed: subscribedVal, topics: topicsToAdd } })
			);
			return;
		}

		const isUnsubscribe =
			parsed.op === 'unsubscribe' ||
			(!parsed.target && (parsed.method === 'unsubscribe' || parsed.fn === 'unsubscribe'));
		if (isUnsubscribe) {
			const requestedTopics = extractRequestTopics(parsed);
			if (requestedTopics.length === 0) {
				writeJsonLine(
					client,
					withId({ ok: false, code: 'BAD_REQUEST', error: 'Missing or invalid unsubscribe topic(s)' })
				);
				return;
			}
			for (const t of requestedTopics) client.topics.delete(t);
			const unsubscribedVal =
				requestedTopics.length === 1 && !Array.isArray(parsed.topics)
					? requestedTopics[0]
					: requestedTopics;
			writeJsonLine(
				client,
				withId({ ok: true, result: { unsubscribed: unsubscribedVal, topics: requestedTopics } })
			);
			return;
		}

		const response = await dispatcher.dispatch(parsed);
		writeJsonLine(client, withId(response));
	}

	function isSocketLive(Gio: any): boolean {
		if (!Gio?.Socket || !Gio?.UnixSocketAddress) return false;
		let probe: any = null;
		try {
			probe = Gio.Socket.new(
				Gio.SocketFamily.UNIX,
				Gio.SocketType.STREAM,
				Gio.SocketProtocol.DEFAULT
			);
			probe.set_blocking(false);
			const addr = Gio.UnixSocketAddress.new(socketPath);
			const connected = probe.connect(addr, null);
			return Boolean(connected);
		} catch (err: any) {
			const msg = String(err?.message ?? err ?? '');
			if (
				(Gio.IOErrorEnum &&
					(err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.WOULD_BLOCK) ||
						err?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.PENDING))) ||
				/in progress|would block|resource temporarily unavailable/i.test(msg)
			) {
				return true;
			}
			return false;
		} finally {
			try {
				probe?.close?.();
			} catch {
				// ignore
			}
		}
	}

	/**
	 * Safely removes a stale socket file ONLY if no live server responds to a non-blocking connect probe.
	 * Returns `false` if an active server already owns the socket.
	 */
	function unlinkStaleSocket(): boolean {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File) return true;
		try {
			const f = Gio.File.new_for_path(socketPath);
			if (!f.query_exists(null)) return true;
			if (isSocketLive(Gio)) {
				return false;
			}
			f.delete(null);
			return true;
		} catch {
			return true;
		}
	}

	function removeBoundSocketFile(): void {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File) return;
		try {
			const f = Gio.File.new_for_path(socketPath);
			if (f.query_exists(null)) f.delete(null);
		} catch {
			// ignore
		}
	}

	function start(): boolean {
		if (running) return true;
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.SocketService || !Gio?.UnixSocketAddress) return false;

		if (!unlinkStaleSocket()) {
			onError?.(
				new Error(`[svelte-gjs/ipc] Refusing to replace live IPC socket at "${socketPath}"`)
			);
			return false;
		}

		try {
			const selfUid = getCurrentUnixUid(Gio);
			const slash = socketPath.lastIndexOf('/');
			const parentDir = slash > 0 ? socketPath.slice(0, slash) : '';
			if (parentDir) {
				GLib?.mkdir_with_parents?.(parentDir, 0o700);
				// Ensure user-owned parent directory is strictly 0700 (never chmod shared system /tmp roots)
				if (parentDir !== '/tmp' && parentDir !== '/var/tmp' && Gio?.File) {
					try {
						const dirFile = Gio.File.new_for_path(parentDir);
						const info = dirFile.query_info?.(
							'unix::mode,unix::uid',
							Gio.FileQueryInfoFlags?.NOFOLLOW_SYMLINKS ?? 1,
							null
						);
						const dirUid = info?.get_attribute_uint32?.('unix::uid');
						const dirMode = info?.get_attribute_uint32?.('unix::mode');
						if (
							(selfUid === null || dirUid === undefined || dirUid === selfUid) &&
							(dirMode === undefined || (dirMode & 0o077) !== 0)
						) {
							dirFile.set_attribute_uint32?.(
								'unix::mode',
								0o700,
								Gio.FileQueryInfoFlags?.NONE ?? 0,
								null
							);
						}
					} catch {
						// ignore on filesystems without unix::mode
					}
				}
			}

			service = new Gio.SocketService();
			let boundAtomically = false;
			const canStageBind =
				Boolean(parentDir) &&
				typeof Gio.Socket?.new === 'function' &&
				typeof service.add_socket === 'function' &&
				typeof Gio.File?.new_for_path === 'function';

			if (canStageBind) {
				const nonce = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
				const stageDir = `${parentDir}/.ipc-${nonce}`;
				const stageSockPath = `${stageDir}/s`;
				// Unix sockaddr_un sun_path limit is 108 bytes (107 chars + NUL)
				if (stageSockPath.length < 104) {
					let boundSocket: any = null;
					let stageCreated = false;
					try {
						GLib?.mkdir_with_parents?.(stageDir, 0o700);
						stageCreated = true;
						const stageDirFile = Gio.File.new_for_path(stageDir);
						stageDirFile.set_attribute_uint32?.(
							'unix::mode',
							0o700,
							Gio.FileQueryInfoFlags?.NONE ?? 0,
							null
						);
						boundSocket = Gio.Socket.new(
							Gio.SocketFamily.UNIX,
							Gio.SocketType.STREAM,
							Gio.SocketProtocol.DEFAULT
						);
						const stageAddr = Gio.UnixSocketAddress.new(stageSockPath);
						boundSocket.bind(stageAddr, true);
						boundSocket.listen();

						// Tighten socket permissions to 0600 inside private 0700 dir BEFORE atomic rename
						const stageSockFile = Gio.File.new_for_path(stageSockPath);
						stageSockFile.set_attribute_uint32?.(
							'unix::mode',
							0o600,
							Gio.FileQueryInfoFlags?.NONE ?? 0,
							null
						);

						const dstFile = Gio.File.new_for_path(socketPath);
						stageSockFile.move(
							dstFile,
							Gio.FileCopyFlags?.OVERWRITE ?? 1,
							null,
							null
						);
						try {
							stageDirFile.delete(null);
						} catch {
							// ignore
						}
						service.add_socket(boundSocket, null);
						boundAtomically = true;
					} catch {
						try {
							boundSocket?.close?.();
						} catch {
							// ignore
						}
						if (stageCreated) {
							try {
								Gio.File.new_for_path(stageSockPath).delete(null);
							} catch {
								// ignore
							}
							try {
								Gio.File.new_for_path(stageDir).delete(null);
							} catch {
								// ignore
							}
						}
					}
				}
			}

			if (!boundAtomically) {
				const addr = Gio.UnixSocketAddress.new(socketPath);
				service.add_address(
					addr,
					Gio.SocketType.STREAM,
					Gio.SocketProtocol.DEFAULT,
					null
				);

				// Restrict socket permissions to owner-only (0600)
				try {
					const sockFile = Gio.File.new_for_path(socketPath);
					sockFile.set_attribute_uint32?.(
						'unix::mode',
						0o600,
						Gio.FileQueryInfoFlags?.NONE ?? 0,
						null
					);
				} catch (err) {
					onError?.(err);
				}
			}

			incomingSignalId = service.connect('incoming', (_svc: any, connection: any) => {
				try {
					// Enforce maximum simultaneous client cap
					if (clients.size >= maxClients) {
						try {
							connection.close?.(null);
						} catch {
							// ignore
						}
						return true;
					}

					// Verify Unix peer credentials (SO_PEERCRED): FAIL CLOSED if selfUid is unavailable
					// or peer UID does not strictly match current process UID.
					if (selfUid === null) {
						onError?.(
							new Error(
								'[svelte-gjs/ipc] Rejecting IPC client: unable to determine current process UID for SO_PEERCRED verification'
							)
						);
						try {
							connection.close?.(null);
						} catch {
							// ignore
						}
						return true;
					}
					try {
						const sock = connection.get_socket?.();
						const peerCreds = sock?.get_credentials?.();
						const peerUid = peerCreds?.get_unix_user?.();
						if (peerUid === undefined || peerUid === null || peerUid !== selfUid) {
							try {
								connection.close?.(null);
							} catch {
								// ignore
							}
							return true;
						}
					} catch {
						try {
							connection.close?.(null);
						} catch {
							// ignore
						}
						return true;
					}

					const inStream = connection.get_input_stream();
					const outStream = connection.get_output_stream();
					const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
					const client: ClientConn = {
						connection,
						outStream,
						cancellable,
						topics: new Set(),
						closed: false,
						writing: false,
						closeAfterFlush: false,
						queue: [],
						lineChunks: [],
						lineByteLen: 0
					};
					clients.add(client);
					pumpClientReads(client, inStream);
				} catch (err) {
					onError?.(err);
				}
				return true;
			});
			service.start();
			running = true;
			return true;
		} catch (err) {
			if (service) {
				if (incomingSignalId !== null) {
					try {
						service.disconnect?.(incomingSignalId);
					} catch {
						// ignore
					}
					incomingSignalId = null;
				}
				try {
					service.stop?.();
					service.close?.();
				} catch {
					// ignore
				}
				service = null;
			}
			onError?.(err);
			return false;
		}
	}

	function stop(): void {
		if (!running) return;
		running = false;
		for (const client of [...clients]) closeClient(client);
		clients.clear();
		if (service) {
			if (incomingSignalId !== null) {
				try {
					service.disconnect?.(incomingSignalId);
				} catch {
					// ignore
				}
				incomingSignalId = null;
			}
			try {
				service.stop();
				service.close();
			} catch {
				// ignore
			}
			service = null;
		}
		removeBoundSocketFile();
	}

	function broadcast<T = unknown>(topic: string, data: T): number {
		const frame: IpcEventFrame<T> = { event: topic, data, timestamp: Date.now() };
		let sent = 0;
		for (const client of [...clients]) {
			if (client.topics.has(topic) || client.topics.has('*')) {
				if (writeJsonLine(client, frame)) sent++;
			}
		}
		return sent;
	}

	return {
		socketPath,
		get running() {
			return running;
		},
		get clientCount() {
			return clients.size;
		},
		start,
		stop,
		broadcast
	};
}

/**
 * Sends a single JSON-RPC request asynchronously (`connect_async`, `write_bytes_async`,
 * `read_line_async`) to a running `svelte-gjs/ipc` Unix socket server from GJS.
 */
export function sendIpcRequest<T = any>(
	socketPath: string,
	request: IpcRequest,
	cancellable: any = null
): Promise<IpcResponse<T>> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.SocketClient || !Gio?.UnixSocketAddress) {
		return Promise.reject(new Error('Gio.SocketClient unavailable'));
	}

	const priority = GLib?.PRIORITY_DEFAULT ?? 0;

	return new Promise<IpcResponse<T>>((resolve, reject) => {
		try {
			const client = new Gio.SocketClient();
			const addr = Gio.UnixSocketAddress.new(socketPath);
			client.connect_async(addr, cancellable, (c: any, res: any) => {
				let conn: any = null;
				const closeQuietly = () => {
					try {
						conn?.close_async?.(priority, null, null);
					} catch {
						try {
							conn?.close?.(null);
						} catch {
							// ignore
						}
					}
				};

				try {
					conn = c.connect_finish(res);
					const out = conn.get_output_stream();
					const encoded = encodeJsonLine(request);

					writeAllBytesAsync(out, encoded, priority, cancellable)
						.then(() => {
							const dataIn = new Gio.DataInputStream({ base_stream: conn.get_input_stream() });
							dataIn.read_line_async(priority, cancellable, (s: any, r2: any) => {
								try {
									const [line] = s.read_line_finish_utf8(r2);
									closeQuietly();
									if (!line) {
										reject(new Error('Empty IPC reply'));
										return;
									}
									resolve(JSON.parse(line) as IpcResponse<T>);
								} catch (err) {
									closeQuietly();
									reject(err);
								}
							});
						})
						.catch((err) => {
							closeQuietly();
							reject(err);
						});
				} catch (err) {
					closeQuietly();
					reject(err);
				}
			});
		} catch (err) {
			reject(err);
		}
	});
}

/**
 * Connects asynchronously to a `svelte-gjs/ipc` Unix socket server, subscribes to one or more
 * topics, and streams `IpcEventFrame` messages to `onEvent`.
 *
 * Returns a disposer function that cancels pending I/O and closes the connection cleanly.
 */
export function subscribeIpc<T = unknown>(
	socketPath: string,
	topics: string | readonly string[],
	onEvent: (frame: IpcEventFrame<T>) => void,
	options: SubscribeIpcOptions = {}
): () => void {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.SocketClient || !Gio?.UnixSocketAddress) {
		options.onError?.(new Error('Gio.SocketClient unavailable'));
		return () => {};
	}

	const topicList = (Array.isArray(topics) ? topics : [topics]).filter(
		(t): t is string => typeof t === 'string' && t.length > 0
	);
	const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
	const priority = GLib?.PRIORITY_DEFAULT ?? 0;

	let disposed = false;
	let conn: any = null;

	const cleanup = (notifyClose: boolean) => {
		if (disposed) return;
		disposed = true;
		try {
			cancellable?.cancel?.();
		} catch {
			// ignore
		}
		if (conn) {
			const c = conn;
			conn = null;
			try {
				c.close_async?.(priority, null, null);
			} catch {
				try {
					c.close?.(null);
				} catch {
					// ignore
				}
			}
		}
		if (notifyClose) {
			options.onClose?.();
		}
	};

	const pumpLines = (dataIn: any) => {
		if (disposed) return;
		dataIn.read_line_async(priority, cancellable, (stream: any, res: any) => {
			if (disposed) return;
			try {
				const [line] = stream.read_line_finish_utf8(res);
				if (line === null || line === undefined) {
					cleanup(true);
					return;
				}
				const trimmed = String(line).trim();
				if (trimmed.length > 0) {
					try {
						const parsed = JSON.parse(trimmed);
						if (parsed && typeof parsed === 'object' && typeof parsed.event === 'string') {
							onEvent(parsed as IpcEventFrame<T>);
						}
					} catch (parseErr) {
						options.onError?.(parseErr);
					}
				}
				pumpLines(dataIn);
			} catch (err) {
				if (!disposed) {
					options.onError?.(err);
					cleanup(true);
				}
			}
		});
	};

	try {
		const client = new Gio.SocketClient();
		const addr = Gio.UnixSocketAddress.new(socketPath);
		client.connect_async(addr, cancellable, (c: any, res: any) => {
			if (disposed) return;
			try {
				conn = c.connect_finish(res);
				if (disposed) {
					cleanup(false);
					return;
				}
				const out = conn.get_output_stream();
				const dataIn = new Gio.DataInputStream({ base_stream: conn.get_input_stream() });
				pumpLines(dataIn);

				// Serialize subscribe commands sequentially over the output stream
				const sendSubscriptions = async () => {
					for (const topic of topicList) {
						if (disposed) return;
						const encoded = encodeJsonLine({ op: 'subscribe', topic });
						await writeAllBytesAsync(out, encoded, priority, cancellable);
					}
				};
				sendSubscriptions().catch((err) => {
					if (!disposed) {
						options.onError?.(err);
						cleanup(true);
					}
				});
			} catch (err) {
				if (!disposed) {
					options.onError?.(err);
					cleanup(true);
				}
			}
		});
	} catch (err) {
		options.onError?.(err);
		cleanup(false);
	}

	return () => {
		cleanup(false);
	};
}
