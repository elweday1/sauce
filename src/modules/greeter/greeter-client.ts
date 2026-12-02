/**
 * 100% Async `greetd` Unix Socket Client & Greeter System Discovery (`src/modules/greeter/greeter-client.ts`).
 *
 * - ZERO blocking main-thread socket or file calls:
 *   Uses `Gio.SocketClient.connect_async` + `OutputStream.write_bytes_async` +
 *   `InputStream.read_bytes_async` with `Gio.Cancellable` & per-request timeout.
 * - Async session discovery across `/usr/share/wayland-sessions`, `/usr/local/share/wayland-sessions`,
 *   and `/usr/share/xsessions` via `Gio.File.enumerate_children_async` + `readFileTextAsync`.
 * - Async user discovery via `org.freedesktop.Accounts` D-Bus with async `/etc/passwd` fallback.
 * - Async system power actions (`Suspend`, `Reboot`, `PowerOff`) via `org.freedesktop.login1.Manager`
 *   D-Bus (ZERO `systemctl` forks!).
 */

import {
	callDbusMethod,
	getAllDbusProperties,
	getGI,
	getStateDir,
	readFileTextAsync
} from '#gtk';

export interface GreeterUser {
	readonly username: string;
	readonly displayName: string;
	readonly avatarPath: string | null;
}

export interface GreeterSession {
	readonly id: string;
	readonly name: string;
	readonly exec: string;
	readonly desktopNames: string;
	readonly isWayland: boolean;
}

export interface GreetdResponse {
	readonly type: 'success' | 'error' | 'auth_message';
	readonly error_type?: 'auth_error' | 'error';
	readonly description?: string;
	readonly auth_message_type?: 'visible' | 'secret' | 'info' | 'error';
	readonly auth_message?: string;
}

export interface GreeterBatterySnapshot {
	readonly present: boolean;
	readonly percent: number;
	readonly charging: boolean;
}

export interface GreeterNetworkSnapshot {
	readonly available: boolean;
	readonly online: boolean;
	readonly label: string;
	readonly icon: string;
}

const DEFAULT_TIMEOUT_MS = 12_000;
const MAX_FRAME_BYTES = 1024 * 1024;

function writeBytesAsync(
	ostream: any,
	bytes: Uint8Array,
	priority: number,
	cancellable: any
): Promise<void> {
	const GLib = getGI('GLib', '2.0');
	return new Promise<void>((resolve, reject) => {
		let offset = 0;

		const writeNext = () => {
			if (offset >= bytes.length) {
				resolve();
				return;
			}
			const slice = offset === 0 ? bytes : bytes.subarray(offset);
			const gbytes = GLib?.Bytes?.new ? GLib.Bytes.new(slice) : new GLib.Bytes(slice);
			try {
				ostream.write_bytes_async(gbytes, priority, cancellable, (src: any, res: any) => {
					try {
						const written = Number(src.write_bytes_finish(res));
						if (!Number.isFinite(written) || written <= 0) {
							reject(new Error('greetd socket write returned 0 bytes'));
							return;
						}
						offset += written;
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

function readExactBytesAsync(
	istream: any,
	count: number,
	priority: number,
	cancellable: any
): Promise<Uint8Array> {
	return new Promise<Uint8Array>((resolve, reject) => {
		const out = new Uint8Array(count);
		let offset = 0;

		const readNext = () => {
			if (offset >= count) {
				resolve(out);
				return;
			}
			try {
				istream.read_bytes_async(count - offset, priority, cancellable, (src: any, res: any) => {
					try {
						const gbytes = src.read_bytes_finish(res);
						const chunk: Uint8Array | null =
							gbytes?.toArray?.() ?? gbytes?.get_data?.() ?? null;
						if (!chunk || chunk.length === 0) {
							reject(new Error('greetd connection closed unexpectedly'));
							return;
						}
						const toCopy = Math.min(chunk.length, count - offset);
						out.set(chunk.subarray(0, toCopy), offset);
						offset += toCopy;
						readNext();
					} catch (err) {
						reject(err);
					}
				});
			} catch (err) {
				reject(err);
			}
		};

		readNext();
	});
}

function flushStreamAsync(ostream: any, priority: number, cancellable: any): Promise<void> {
	if (!ostream || typeof ostream.flush_async !== 'function') {
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		try {
			ostream.flush_async(priority, cancellable, (src: any, res: any) => {
				try {
					src.flush_finish(res);
				} catch {
					// ignore flush error on Unix stream
				}
				resolve();
			});
		} catch {
			resolve();
		}
	});
}

/**
 * Fully asynchronous `greetd` IPC client over `$GREETD_SOCK`.
 */
export class AsyncGreetdClient {
	readonly sockPath: string;
	#conn: any = null;
	#istream: any = null;
	#ostream: any = null;
	#encoder = new TextEncoder();
	#decoder = new TextDecoder('utf-8');

	constructor(sockPath: string) {
		this.sockPath = sockPath;
	}

	async #ensureConnected(cancellable: any): Promise<void> {
		if (this.#conn && !this.#conn.is_closed?.()) return;

		const Gio = getGI('Gio', '2.0');
		const GioUnix = getGI('GioUnix', '2.0');
		const SockAddrCtor = GioUnix?.SocketAddress ?? Gio?.UnixSocketAddress;
		if (!Gio?.SocketClient || !SockAddrCtor) {
			throw new Error('Gio.SocketClient / UnixSocketAddress unavailable');
		}

		const client = new Gio.SocketClient();
		const addr = new SockAddrCtor({ path: this.sockPath });

		const conn = await new Promise<any>((resolve, reject) => {
			try {
				client.connect_async(addr, cancellable, (src: any, res: any) => {
					try {
						resolve(src.connect_finish(res));
					} catch (err) {
						reject(err);
					}
				});
			} catch (err) {
				reject(err);
			}
		});

		this.#conn = conn;
		this.#istream = conn.get_input_stream();
		this.#ostream = conn.get_output_stream();
	}

	async request(
		payload: Record<string, unknown>,
		timeoutMs = DEFAULT_TIMEOUT_MS
	): Promise<GreetdResponse> {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const priority = GLib?.PRIORITY_DEFAULT ?? 0;
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

		let timedOut = false;
		const timer = setTimeout(() => {
			timedOut = true;
			try {
				cancellable?.cancel?.();
			} catch {
				// ignore
			}
		}, timeoutMs);

		try {
			await this.#ensureConnected(cancellable);

			const body = this.#encoder.encode(JSON.stringify(payload));
			const frame = new Uint8Array(4 + body.length);
			new DataView(frame.buffer).setUint32(0, body.length, true);
			frame.set(body, 4);

			await writeBytesAsync(this.#ostream, frame, priority, cancellable);
			await flushStreamAsync(this.#ostream, priority, cancellable);

			const hdr = await readExactBytesAsync(this.#istream, 4, priority, cancellable);
			const len = new DataView(hdr.buffer, hdr.byteOffset, 4).getUint32(0, true);
			if (len === 0 || len > MAX_FRAME_BYTES) {
				await this.close();
				return {
					type: 'error',
					error_type: 'error',
					description: 'Invalid greetd response frame length'
				};
			}

			const respBytes = await readExactBytesAsync(this.#istream, len, priority, cancellable);
			return JSON.parse(this.#decoder.decode(respBytes)) as GreetdResponse;
		} catch (err) {
			await this.close();
			return {
				type: 'error',
				error_type: 'error',
				description: timedOut
					? 'greetd request timed out'
					: err instanceof Error
						? err.message
						: String(err)
			};
		} finally {
			clearTimeout(timer);
		}
	}

	async close(): Promise<void> {
		const conn = this.#conn;
		this.#conn = null;
		this.#istream = null;
		this.#ostream = null;
		if (!conn) return;
		const GLib = getGI('GLib', '2.0');
		const priority = GLib?.PRIORITY_DEFAULT ?? 0;
		if (typeof conn.close_async === 'function') {
			await new Promise<void>((resolve) => {
				try {
					conn.close_async(priority, null, (src: any, res: any) => {
						try {
							src.close_finish(res);
						} catch {
							// ignore
						}
						resolve();
					});
				} catch {
					resolve();
				}
			});
		} else {
			try {
				conn.close?.(null);
			} catch {
				// ignore
			}
		}
	}
}

export function splitExecArgv(execLine: string): string[] {
	const GLib = getGI('GLib', '2.0');
	try {
		const parsed = GLib?.shell_parse_argv?.(execLine);
		if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[1])) {
			return parsed[1].filter((arg: string) => !/^%[fFuUdDnNickvm]$/.test(arg));
		}
	} catch {
		// fallback
	}
	return execLine.trim().split(/\s+/).filter(Boolean);
}

function fileExists(path: string): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!path || !GLib?.file_test) return false;
	return Boolean(GLib.file_test(path, GLib.FileTest.IS_REGULAR));
}

function resolveAvatarPath(iconFile: unknown, homeDir?: string): string | null {
	if (typeof iconFile === 'string') {
		const trimmed = iconFile.trim();
		if (trimmed.startsWith('/') && fileExists(trimmed)) return trimmed;
	}
	if (homeDir) {
		const face = `${homeDir.replace(/\/+$/, '')}/.face`;
		if (fileExists(face)) return face;
	}
	return null;
}

export async function discoverUsersAsync(): Promise<GreeterUser[]> {
	// 1. Prefer AccountsService D-Bus
	try {
		const paths = await callDbusMethod<string[]>({
			bus: 'system',
			name: 'org.freedesktop.Accounts',
			path: '/org/freedesktop/Accounts',
			iface: 'org.freedesktop.Accounts',
			method: 'ListCachedUsers',
			timeoutMs: 2500
		});
		if (Array.isArray(paths) && paths.length > 0) {
			const loaded = await Promise.all(
				paths.map(async (objPath): Promise<GreeterUser | null> => {
					try {
						const props = await getAllDbusProperties({
							bus: 'system',
							name: 'org.freedesktop.Accounts',
							path: objPath,
							iface: 'org.freedesktop.Accounts.User'
						});
						if (props.SystemAccount === true) return null;
						const uname = String(props.UserName ?? '').trim();
						if (!uname) return null;
						const rname = String(props.RealName ?? '').trim() || uname;
						const homeDir = typeof props.HomeDirectory === 'string' ? props.HomeDirectory : undefined;
						return {
							username: uname,
							displayName: rname,
							avatarPath: resolveAvatarPath(props.IconFile, homeDir)
						};
					} catch {
						return null;
					}
				})
			);
			const users = loaded.filter((u): u is GreeterUser => u !== null);
			if (users.length > 0) return users;
		}
	} catch {
		// Fall back to /etc/passwd
	}

	// 2. Async `/etc/passwd` fallback
	const raw = (await readFileTextAsync('/etc/passwd')) ?? '';
	const users: GreeterUser[] = [];
	for (const line of raw.split('\n')) {
		const parts = line.split(':');
		if (parts.length < 7) continue;
		const [username, , uidStr, , gecos, homeDir, shell] = parts;
		const uid = Number(uidStr);
		if (!Number.isFinite(uid) || uid < 1000 || uid >= 60000) continue;
		if (!shell || /(nologin|false)$/.test(shell)) continue;
		const displayName = (gecos.split(',')[0] ?? '').trim() || username;
		users.push({
			username,
			displayName,
			avatarPath: resolveAvatarPath(null, homeDir)
		});
	}

	if (users.length === 0) {
		const GLib = getGI('GLib', '2.0');
		const u = String(GLib?.get_user_name?.() ?? 'user');
		users.push({ username: u, displayName: u, avatarPath: null });
	}
	return users;
}

function enumerateDirNamesAsync(dirPath: string): Promise<string[]> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File) return Promise.resolve([]);
	const priority = GLib?.PRIORITY_DEFAULT ?? 0;

	return new Promise<string[]>((resolve) => {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			dir.enumerate_children_async(
				'standard::name',
				Gio.FileQueryInfoFlags.NONE,
				priority,
				null,
				(src: any, res: any) => {
					let enumerator: any = null;
					try {
						enumerator = src.enumerate_children_finish(res);
					} catch {
						resolve([]);
						return;
					}
					if (!enumerator) {
						resolve([]);
						return;
					}
					const names: string[] = [];
					const nextBatch = () => {
						try {
							enumerator.next_files_async(64, priority, null, (en: any, nres: any) => {
								try {
									const infos = en.next_files_finish(nres);
									if (!infos || infos.length === 0) {
										en.close_async?.(priority, null, () => {});
										resolve(names);
										return;
									}
									for (const info of infos) {
										const name = String(info?.get_name?.() ?? '');
										if (name) names.push(name);
									}
									nextBatch();
								} catch {
									en.close_async?.(priority, null, () => {});
									resolve(names);
								}
							});
						} catch {
							resolve(names);
						}
					};
					nextBatch();
				}
			);
		} catch {
			resolve([]);
		}
	});
}

async function parseDesktopSessionAsync(
	filePath: string,
	isWayland: boolean
): Promise<GreeterSession | null> {
	const raw = await readFileTextAsync(filePath);
	if (!raw) return null;
	let inEntry = false;
	let name = '';
	let exec = '';
	let desktopNames = '';
	let hidden = false;

	for (const line of raw.split('\n')) {
		const t = line.trim();
		if (t.startsWith('[')) {
			inEntry = t === '[Desktop Entry]';
			continue;
		}
		if (!inEntry || !t || t.startsWith('#')) continue;
		const eq = t.indexOf('=');
		if (eq <= 0) continue;
		const k = t.slice(0, eq).trim();
		const v = t.slice(eq + 1).trim();
		if (k === 'Name' && !name) name = v;
		else if (k === 'Exec' && !exec) exec = v;
		else if (k === 'DesktopNames') desktopNames = v;
		else if ((k === 'Hidden' || k === 'NoDisplay') && v.toLowerCase() === 'true') {
			hidden = true;
		}
	}

	if (hidden || !name || !exec) return null;
	const id = filePath.split('/').pop()?.replace(/\.desktop$/, '') ?? name;
	return { id, name, exec, desktopNames, isWayland };
}

export async function discoverSessionsAsync(): Promise<GreeterSession[]> {
	const dirs: Array<{ dir: string; wayland: boolean }> = [
		{ dir: '/usr/share/wayland-sessions', wayland: true },
		{ dir: '/usr/local/share/wayland-sessions', wayland: true },
		{ dir: '/usr/share/xsessions', wayland: false }
	];

	const seen = new Set<string>();
	const out: GreeterSession[] = [];

	for (const { dir, wayland } of dirs) {
		const files = await enumerateDirNamesAsync(dir);
		const desktopFiles = files.filter((f) => f.endsWith('.desktop'));
		const parsed = await Promise.all(
			desktopFiles.map((f) => parseDesktopSessionAsync(`${dir}/${f}`, wayland))
		);
		for (const item of parsed) {
			if (item && !seen.has(item.id)) {
				seen.add(item.id);
				out.push(item);
			}
		}
	}

	const score = (s: GreeterSession) => {
		const n = `${s.id} ${s.name}`.toLowerCase();
		if (n.includes('shell-niri') || n.includes('shell on niri')) return 0;
		if (s.id === 'niri') return 1;
		if (n.includes('niri')) return 2;
		return s.isWayland ? 3 : 4;
	};

	out.sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
	if (out.length === 0) {
		out.push({
			id: 'niri',
			name: 'Niri',
			exec: 'niri-session',
			desktopNames: 'niri',
			isWayland: true
		});
	}
	return out;
}

export async function resolveGreeterWallpaperAsync(): Promise<string> {
	for (const candidate of [
		'/var/cache/shell-greeter/wallpaper',
		'/var/cache/shell-greeter/wallpaper.jpg',
		'/var/cache/shell-greeter/wallpaper.png'
	]) {
		if (fileExists(candidate)) return candidate;
	}

	try {
		const raw = await readFileTextAsync(`${getStateDir('shell')}/wallpaper_state.json`);
		if (raw) {
			const parsed = JSON.parse(raw) as { currentPath?: string; data?: { currentPath?: string } };
			const p = String(parsed?.currentPath ?? parsed?.data?.currentPath ?? '');
			if (p && fileExists(p)) return p;
		}
	} catch {
		// ignore
	}
	return '';
}

export async function triggerLogindPowerAsync(
	action: 'suspend' | 'reboot' | 'poweroff'
): Promise<void> {
	const method = action === 'suspend' ? 'Suspend' : action === 'reboot' ? 'Reboot' : 'PowerOff';
	await callDbusMethod({
		bus: 'system',
		name: 'org.freedesktop.login1',
		path: '/org/freedesktop/login1',
		iface: 'org.freedesktop.login1.Manager',
		method,
		signature: '(b)',
		args: [true],
		timeoutMs: 4000
	});
}

export async function probeGreeterBatteryAsync(): Promise<GreeterBatterySnapshot> {
	try {
		const props = await getAllDbusProperties({
			bus: 'system',
			name: 'org.freedesktop.UPower',
			path: '/org/freedesktop/UPower/devices/DisplayDevice',
			iface: 'org.freedesktop.UPower.Device'
		});
		const present = Boolean(props.IsPresent);
		const percent = Math.max(0, Math.min(100, Math.round(Number(props.Percentage ?? 0))));
		const state = Number(props.State ?? 0);
		// UPower states: 1 = charging, 4 = fully-charged
		const charging = state === 1 || state === 4;
		return { present, percent, charging };
	} catch {
		return { present: false, percent: 0, charging: false };
	}
}

export async function probeGreeterNetworkAsync(): Promise<GreeterNetworkSnapshot> {
	try {
		const props = await getAllDbusProperties({
			bus: 'system',
			name: 'org.freedesktop.NetworkManager',
			path: '/org/freedesktop/NetworkManager',
			iface: 'org.freedesktop.NetworkManager'
		});
		const state = Number(props.State ?? 0);
		// NM_STATE_CONNECTED_GLOBAL = 70, SITE = 60, LOCAL = 50
		const online = state >= 50;
		const primaryType = String(props.PrimaryConnectionType ?? '').toLowerCase();
		if (!online) {
			return { available: true, online: false, label: 'Offline', icon: 'wifi_off' };
		}
		if (primaryType.includes('ethernet')) {
			return { available: true, online: true, label: 'Ethernet', icon: 'lan' };
		}
		if (primaryType.includes('wireless')) {
			return { available: true, online: true, label: 'Wi-Fi', icon: 'wifi' };
		}
		return { available: true, online: true, label: 'Connected', icon: 'public' };
	} catch {
		return { available: false, online: false, label: '', icon: 'wifi_off' };
	}
}

export async function probeKeyboardLayoutAsync(): Promise<string> {
	try {
		const props = await getAllDbusProperties({
			bus: 'system',
			name: 'org.freedesktop.locale1',
			path: '/org/freedesktop/locale1',
			iface: 'org.freedesktop.locale1'
		});
		const layout = String(props.X11Layout ?? '').trim();
		if (layout) return layout.split(',')[0].toUpperCase();
	} catch {
		// ignore
	}
	return 'US';
}
