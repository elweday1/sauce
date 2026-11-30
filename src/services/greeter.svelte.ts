/**
 * Native `greetd` Boot Greeter IPC Service (`$GREETD_SOCK`).
 *
 * Implements the exact greetd wire protocol over a Unix domain socket:
 *   Frame = [4-byte little-endian uint32 byteLength][UTF-8 JSON payload]
 *   Requests:  create_session | post_auth_message_response | start_session | cancel_session
 *   Responses: success | auth_message | error
 *
 * Also auto-discovers human users (`/etc/passwd`), Wayland sessions
 * (`/usr/share/wayland-sessions/*.desktop`), and cached wallpaper/theme from
 * `/var/cache/shell-greeter/`. Supports `SHELL_GREETER_DEMO=1` for safe live preview.
 */

import { execAsync, getGI, readFileText } from 'svelte-gjs';

export interface GreeterUser {
	username: string;
	realName: string;
}

export interface GreeterSession {
	id: string;
	name: string;
	exec: string;
	desktopNames: string;
	isWayland: boolean;
}

interface GreetdResponse {
	type: 'success' | 'error' | 'auth_message';
	error_type?: 'auth_error' | 'error';
	description?: string;
	auth_message_type?: 'visible' | 'secret' | 'info' | 'error';
	auth_message?: string;
}

function discoverUsers(): GreeterUser[] {
	const raw = readFileText('/etc/passwd') ?? '';
	const users: GreeterUser[] = [];
	for (const line of raw.split('\n')) {
		const parts = line.split(':');
		if (parts.length < 7) continue;
		const [username, , uidStr, , gecos, , shell] = parts;
		const uid = Number(uidStr);
		if (!Number.isFinite(uid) || uid < 1000 || uid >= 60000) continue;
		if (!shell || /(nologin|false)$/.test(shell)) continue;
		const realName = (gecos.split(',')[0] ?? '').trim() || username;
		users.push({ username, realName });
	}
	if (users.length === 0) {
		const GLib = getGI('GLib', '2.0');
		const u = GLib?.get_user_name?.() ?? 'user';
		users.push({ username: u, realName: u });
	}
	return users;
}

function parseDesktopSession(path: string, isWayland: boolean): GreeterSession | null {
	const raw = readFileText(path);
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
		else if ((k === 'Hidden' || k === 'NoDisplay') && v.toLowerCase() === 'true') hidden = true;
	}
	if (hidden || !name || !exec) return null;
	const id = path.split('/').pop()?.replace(/\.desktop$/, '') ?? name;
	return { id, name, exec, desktopNames, isWayland };
}

function discoverSessions(): GreeterSession[] {
	const GLib = getGI('GLib', '2.0');
	const out: GreeterSession[] = [];
	const dirs: Array<{ dir: string; wayland: boolean }> = [
		{ dir: '/usr/share/wayland-sessions', wayland: true },
		{ dir: '/usr/local/share/wayland-sessions', wayland: true },
		{ dir: '/usr/share/xsessions', wayland: false }
	];
	const seen = new Set<string>();
	for (const { dir, wayland } of dirs) {
		if (!GLib?.Dir?.open) break;
		try {
			const d = GLib.Dir.open(dir, 0);
			let f: string | null;
			while ((f = d.read_name()) !== null) {
				if (!f.endsWith('.desktop')) continue;
				const parsed = parseDesktopSession(`${dir}/${f}`, wayland);
				if (parsed && !seen.has(parsed.id)) {
					seen.add(parsed.id);
					out.push(parsed);
				}
			}
			d.close?.();
		} catch {
			// dir absent
		}
	}
	// Prefer Shell on Niri -> Niri -> others
	const score = (s: GreeterSession) => {
		const n = `${s.id} ${s.name}`.toLowerCase();
		if (n.includes('shell-niri') || n.includes('shell on niri')) return 0;
		if (s.id === 'niri') return 1;
		if (n.includes('niri')) return 2;
		return s.isWayland ? 3 : 4;
	};
	out.sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
	if (out.length === 0) {
		out.push({ id: 'niri', name: 'Niri', exec: 'niri-session', desktopNames: 'niri', isWayland: true });
	}
	return out;
}

function splitExecArgv(execLine: string): string[] {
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

function readExactBytes(istream: any, count: number): Uint8Array | null {
	const out = new Uint8Array(count);
	let offset = 0;
	while (offset < count) {
		const gbytes = istream.read_bytes(count - offset, null);
		const chunk = gbytes?.toArray?.() ?? gbytes?.get_data?.();
		if (!chunk || chunk.length === 0) return null;
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

class GreetdClient {
	#sockPath: string;
	#conn: any = null;
	#in: any = null;
	#out: any = null;

	constructor(sockPath: string) {
		this.#sockPath = sockPath;
	}

	#ensureConnected(): boolean {
		if (this.#conn && !this.#conn.is_closed?.()) return true;
		const Gio = getGI('Gio', '2.0');
		const GioUnix = getGI('GioUnix', '2.0');
		const SockAddrCtor = GioUnix?.SocketAddress ?? Gio?.UnixSocketAddress;
		if (!Gio?.SocketClient || !SockAddrCtor) return false;
		try {
			const client = new Gio.SocketClient();
			const addr = new SockAddrCtor({ path: this.#sockPath });
			this.#conn = client.connect(addr, null);
			this.#in = this.#conn.get_input_stream();
			this.#out = this.#conn.get_output_stream();
			return true;
		} catch {
			this.close();
			return false;
		}
	}

	request(payload: Record<string, unknown>): GreetdResponse {
		if (!this.#ensureConnected()) {
			return { type: 'error', error_type: 'error', description: 'Cannot connect to greetd socket' };
		}
		try {
			const body = new TextEncoder().encode(JSON.stringify(payload));
			const frame = new Uint8Array(4 + body.length);
			const dv = new DataView(frame.buffer);
			dv.setUint32(0, body.length, true); // greetd uses native/LE uint32
			frame.set(body, 4);
			this.#out.write_all(frame, null);
			this.#out.flush?.(null);

			const hdr = readExactBytes(this.#in, 4);
			if (!hdr) {
				this.close();
				return { type: 'error', error_type: 'error', description: 'greetd connection closed' };
			}
			const len = new DataView(hdr.buffer, hdr.byteOffset, 4).getUint32(0, true);
			if (len === 0 || len > 1024 * 1024) {
				this.close();
				return { type: 'error', error_type: 'error', description: 'Invalid greetd frame length' };
			}
			const respBytes = readExactBytes(this.#in, len);
			if (!respBytes) {
				this.close();
				return { type: 'error', error_type: 'error', description: 'Incomplete greetd frame' };
			}
			return JSON.parse(new TextDecoder('utf-8').decode(respBytes)) as GreetdResponse;
		} catch (err) {
			this.close();
			return {
				type: 'error',
				error_type: 'error',
				description: err instanceof Error ? err.message : String(err)
			};
		}
	}

	close(): void {
		try {
			this.#conn?.close?.(null);
		} catch {
			// ignore
		}
		this.#conn = null;
		this.#in = null;
		this.#out = null;
	}
}

function findCachedGreeterWallpaper(): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;
	for (const candidate of [
		'/var/cache/shell-greeter/wallpaper',
		'/var/cache/shell-greeter/wallpaper.jpg',
		'/var/cache/shell-greeter/wallpaper.png'
	]) {
		if (GLib.file_test(candidate, GLib.FileTest.EXISTS)) return candidate;
	}
	return null;
}

export class GreeterService {
	readonly isDemo: boolean;
	readonly sockPath: string;
	readonly users: GreeterUser[] = discoverUsers();
	readonly sessions: GreeterSession[] = discoverSessions();
	readonly cachedWallpaper: string | null = findCachedGreeterWallpaper();

	selectedUserIdx = $state(0);
	selectedSessionIdx = $state(0);
	password = $state('');
	showPassword = $state(false);
	authenticating = $state(false);
	promptText = $state('Enter password to sign in');
	errorMessage = $state('');

	#client: GreetdClient | null = null;
	#onSessionStarted: (() => void) | null = null;

	constructor() {
		const GLib = getGI('GLib', '2.0');
		this.sockPath = String(GLib?.getenv?.('GREETD_SOCK') ?? '').trim();
		this.isDemo = GLib?.getenv?.('SHELL_GREETER_DEMO') === '1' || !this.sockPath;
		if (this.sockPath) {
			this.#client = new GreetdClient(this.sockPath);
		}
	}

	get activeUser(): GreeterUser {
		return this.users[this.selectedUserIdx] ?? this.users[0];
	}

	get activeSession(): GreeterSession {
		return this.sessions[this.selectedSessionIdx] ?? this.sessions[0];
	}

	setOnSessionStarted(cb: () => void): void {
		this.#onSessionStarted = cb;
	}

	cycleUser(): void {
		if (this.users.length <= 1) return;
		this.selectedUserIdx = (this.selectedUserIdx + 1) % this.users.length;
		this.errorMessage = '';
	}

	cycleSession(): void {
		if (this.sessions.length <= 1) return;
		this.selectedSessionIdx = (this.selectedSessionIdx + 1) % this.sessions.length;
	}

	async submit(pwOverride?: string): Promise<boolean> {
		const pw = pwOverride !== undefined ? pwOverride : this.password;
		if (this.authenticating) return false;
		if (!pw && !this.isDemo) {
			this.errorMessage = 'Enter your password';
			return false;
		}
		if (this.isDemo) {
			this.errorMessage = '';
			this.password = '';
			this.#onSessionStarted?.();
			return true;
		}
		if (!this.#client) {
			this.errorMessage = 'GREETD_SOCK unavailable';
			return false;
		}

		this.authenticating = true;
		this.errorMessage = '';
		const user = this.activeUser;
		const session = this.activeSession;

		try {
			let resp = this.#client.request({ type: 'create_session', username: user.username });
			let passwordSent = false;

			for (let guard = 0; guard < 8; guard++) {
				if (resp.type === 'success') break;
				if (resp.type === 'error') {
					this.#client.request({ type: 'cancel_session' });
					this.errorMessage =
						resp.error_type === 'auth_error'
							? 'Incorrect password'
							: resp.description || 'Authentication failed';
					this.password = '';
					this.authenticating = false;
					return false;
				}
				if (resp.type === 'auth_message') {
					if (resp.auth_message_type === 'info' || resp.auth_message_type === 'error') {
						if (resp.auth_message) this.promptText = resp.auth_message;
						resp = this.#client.request({ type: 'post_auth_message_response', response: null });
					} else {
						if (passwordSent) {
							this.#client.request({ type: 'cancel_session' });
							this.errorMessage = resp.auth_message || 'Authentication failed';
							this.password = '';
							this.authenticating = false;
							return false;
						}
						passwordSent = true;
						resp = this.#client.request({ type: 'post_auth_message_response', response: pw });
					}
				}
			}

			if (resp.type !== 'success') {
				this.#client.request({ type: 'cancel_session' });
				this.errorMessage = 'Authentication failed';
				this.password = '';
				this.authenticating = false;
				return false;
			}

			const cmd = splitExecArgv(session.exec);
			const env: string[] = [
				`XDG_SESSION_TYPE=${session.isWayland ? 'wayland' : 'x11'}`,
				...(session.desktopNames ? [`XDG_CURRENT_DESKTOP=${session.desktopNames}`] : [])
			];
			const startResp = this.#client.request({ type: 'start_session', cmd, env });
			if (startResp.type !== 'success') {
				this.#client.request({ type: 'cancel_session' });
				this.errorMessage = startResp.description || 'Failed to start session';
				this.authenticating = false;
				return false;
			}

			this.password = '';
			this.#client.close();
			// Exit greeter compositor cleanly so greetd hands VT to the user session immediately
			execAsync(['niri', 'msg', 'action', 'quit', '--skip-confirmation']).catch(() => {});
			this.#onSessionStarted?.();
			return true;
		} catch (err) {
			this.errorMessage = err instanceof Error ? err.message : 'Login error';
			this.authenticating = false;
			return false;
		}
	}
}
