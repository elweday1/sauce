/**
 * 100% Async `greetd` Unix Socket Client & Greeter System Discovery (`src/modules/greeter/greeter-client.ts`).
 *
 * - ZERO blocking main-thread socket or file calls:
 *   Uses `#sys/socket` (`connectUnix`) with per-request timeouts.
 * - Async session discovery across `/usr/share/wayland-sessions`, `/usr/local/share/wayland-sessions`,
 *   and `/usr/share/xsessions` via `#sys/fs` (`listDir` + `readText`).
 * - Async user discovery via `org.freedesktop.Accounts` D-Bus with async `/etc/passwd` fallback.
 * - Async system power actions (`Suspend`, `Reboot`, `PowerOff`) via `org.freedesktop.login1.Manager`
 *   D-Bus (ZERO `systemctl` forks!).
 */

import { call, getAllProps, t } from '#sys/dbus';
import { env } from '#sys/desktop';
import { listDir, readText, stat } from '#sys/fs';
import { connectUnix, type UnixSocket } from '#sys/socket';
import { getStateDir } from '#sys/storage';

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

/**
 * Fully asynchronous `greetd` IPC client over `$GREETD_SOCK`.
 */
export class AsyncGreetdClient {
	readonly sockPath: string;
	#sock: UnixSocket | null = null;
	#byteIter: AsyncIterator<Uint8Array> | null = null;
	#rxBuf = new Uint8Array(0);
	#encoder = new TextEncoder();
	#decoder = new TextDecoder('utf-8');
	#queue: Promise<unknown> = Promise.resolve();

	constructor(sockPath: string) {
		this.sockPath = sockPath;
	}

	async #ensureConnected(timeoutMs: number, isTimedOut: () => boolean): Promise<UnixSocket> {
		if (this.#sock) return this.#sock;
		const sock = await connectUnix(this.sockPath, { timeoutMs });
		if (isTimedOut()) {
			sock.close();
			throw new Error('greetd request timed out');
		}
		this.#sock = sock;
		this.#byteIter = sock.bytes()[Symbol.asyncIterator]();
		this.#rxBuf = new Uint8Array(0);
		return sock;
	}

	async #readExact(count: number): Promise<Uint8Array> {
		while (this.#rxBuf.length < count) {
			const iter = this.#byteIter;
			if (!iter) {
				throw new Error('greetd connection closed unexpectedly');
			}
			const step = await iter.next();
			if (step.done || !step.value || step.value.length === 0) {
				throw new Error('greetd connection closed unexpectedly');
			}
			const next = new Uint8Array(this.#rxBuf.length + step.value.length);
			next.set(this.#rxBuf, 0);
			next.set(step.value, this.#rxBuf.length);
			this.#rxBuf = next;
		}
		const out = this.#rxBuf.slice(0, count);
		this.#rxBuf = this.#rxBuf.slice(count);
		return out;
	}

	request(
		payload: Record<string, unknown>,
		timeoutMs = DEFAULT_TIMEOUT_MS
	): Promise<GreetdResponse> {
		const run = () => this.#sendRequest(payload, timeoutMs);
		const result = this.#queue.then(run, run);
		this.#queue = result.catch(() => {});
		return result;
	}

	async #roundTrip(payload: Record<string, unknown>, timeoutMs: number, isTimedOut: () => boolean): Promise<GreetdResponse> {
		const sock = await this.#ensureConnected(timeoutMs, isTimedOut);
		if (isTimedOut()) {
			throw new Error('greetd request timed out');
		}

		const body = this.#encoder.encode(JSON.stringify(payload));
		const frame = new Uint8Array(4 + body.length);
		new DataView(frame.buffer).setUint32(0, body.length, true);
		frame.set(body, 4);

		await sock.write(frame);
		if (isTimedOut()) {
			throw new Error('greetd request timed out');
		}

		const hdr = await this.#readExact(4);
		const len = new DataView(hdr.buffer, hdr.byteOffset, 4).getUint32(0, true);
		if (len === 0 || len > MAX_FRAME_BYTES) {
			await this.close();
			return {
				type: 'error',
				error_type: 'error',
				description: 'Invalid greetd response frame length'
			};
		}

		const respBytes = await this.#readExact(len);
		const parsed = JSON.parse(this.#decoder.decode(respBytes)) as Partial<GreetdResponse> | null;
		if (
			!parsed ||
			(parsed.type !== 'success' && parsed.type !== 'error' && parsed.type !== 'auth_message')
		) {
			await this.close();
			return {
				type: 'error',
				error_type: 'error',
				description: 'Malformed greetd response'
			};
		}
		return parsed as GreetdResponse;
	}

	async #sendRequest(
		payload: Record<string, unknown>,
		timeoutMs: number
	): Promise<GreetdResponse> {
		let timedOut = false;
		let rejectTimeout: ((err: Error) => void) | null = null;
		const timeoutPromise = new Promise<never>((_resolve, reject) => {
			rejectTimeout = reject;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			void this.close();
			rejectTimeout?.(new Error('greetd request timed out'));
		}, timeoutMs);

		try {
			return await Promise.race([
				this.#roundTrip(payload, timeoutMs, () => timedOut),
				timeoutPromise
			]);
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
		const sock = this.#sock;
		const iter = this.#byteIter;
		this.#sock = null;
		this.#byteIter = null;
		this.#rxBuf = new Uint8Array(0);
		if (iter?.return) {
			try {
				await iter.return();
			} catch {
				// ignore
			}
		}
		sock?.close();
	}
}

function parseShellArgv(line: string): string[] | null {
	const args: string[] = [];
	let cur = '';
	let inToken = false;
	let quote: "'" | '"' | null = null;
	let escaped = false;

	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (escaped) {
			cur += ch;
			escaped = false;
			inToken = true;
			continue;
		}
		if (quote === "'") {
			if (ch === "'") {
				quote = null;
			} else {
				cur += ch;
			}
			inToken = true;
			continue;
		}
		if (quote === '"') {
			if (ch === '\\') {
				const next = line[i + 1];
				if (next === '"' || next === '\\' || next === '$' || next === '`') {
					escaped = true;
				} else {
					cur += ch;
				}
			} else if (ch === '"') {
				quote = null;
			} else {
				cur += ch;
			}
			inToken = true;
			continue;
		}
		if (ch === '\\') {
			escaped = true;
			inToken = true;
		} else if (ch === "'" || ch === '"') {
			quote = ch;
			inToken = true;
		} else if (/\s/.test(ch)) {
			if (inToken) {
				args.push(cur);
				cur = '';
				inToken = false;
			}
		} else {
			cur += ch;
			inToken = true;
		}
	}
	if (quote !== null || escaped) return null;
	if (inToken) args.push(cur);
	return args;
}

export function splitExecArgv(execLine: string): string[] {
	const isFieldCode = (arg: string) => /^%[fFuUdDnNickvm]$/.test(arg);
	const parsed = parseShellArgv(execLine);
	if (parsed) {
		return parsed.filter((arg) => !isFieldCode(arg));
	}
	return execLine
		.trim()
		.split(/\s+/)
		.filter((arg) => Boolean(arg) && !isFieldCode(arg));
}

async function readOptionalText(filePath: string): Promise<string | null> {
	try {
		return await readText(filePath);
	} catch {
		return null;
	}
}

async function isRegularFileAsync(path: string): Promise<boolean> {
	if (!path) return false;
	try {
		const info = await stat(path);
		return info?.kind === 'file';
	} catch {
		return false;
	}
}

async function resolveAvatarPathAsync(iconFile: unknown, homeDir?: string): Promise<string | null> {
	if (typeof iconFile === 'string') {
		const trimmed = iconFile.trim();
		if (trimmed.startsWith('/') && (await isRegularFileAsync(trimmed))) return trimmed;
	}
	if (homeDir) {
		const face = `${homeDir.replace(/\/+$/, '')}/.face`;
		if (await isRegularFileAsync(face)) return face;
	}
	return null;
}

export async function discoverUsersAsync(): Promise<GreeterUser[]> {
	// 1. Prefer AccountsService D-Bus
	try {
		const paths = await call<string[]>(
			{
				bus: 'system',
				name: 'org.freedesktop.Accounts',
				path: '/org/freedesktop/Accounts',
				iface: 'org.freedesktop.Accounts'
			},
			'ListCachedUsers',
			undefined,
			undefined,
			AbortSignal.timeout(2500)
		);
		if (Array.isArray(paths) && paths.length > 0) {
			const loaded = await Promise.all(
				paths.map(async (objPath): Promise<GreeterUser | null> => {
					try {
						const props = await getAllProps({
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
							avatarPath: await resolveAvatarPathAsync(props.IconFile, homeDir)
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
	const raw = (await readOptionalText('/etc/passwd')) ?? '';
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
			avatarPath: await resolveAvatarPathAsync(null, homeDir)
		});
	}

	if (users.length === 0) {
		const u = env.user || 'user';
		users.push({ username: u, displayName: u, avatarPath: null });
	}
	return users;
}

async function enumerateDirNamesAsync(dirPath: string): Promise<string[]> {
	try {
		const entries = await listDir(dirPath);
		return entries.map((e) => e.name).filter(Boolean);
	} catch {
		return [];
	}
}

async function parseDesktopSessionAsync(
	filePath: string,
	isWayland: boolean
): Promise<GreeterSession | null> {
	const raw = await readOptionalText(filePath);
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

	let lastSessionId = '';
	const rawLast = await readOptionalText('/var/cache/shell-greeter/last-session');
	if (rawLast) lastSessionId = rawLast.trim();

	const score = (s: GreeterSession) => {
		if (lastSessionId && s.id === lastSessionId) return 0;
		return s.isWayland ? 1 : 2;
	};

	out.sort((a, b) => score(a) - score(b) || a.name.localeCompare(b.name));
	return out;
}

export async function resolveGreeterWallpaperAsync(): Promise<string> {
	try {
		const raw = await readOptionalText(`${getStateDir('shell')}/wallpaper_state.json`);
		if (raw) {
			const parsed = JSON.parse(raw) as { currentPath?: string; data?: { currentPath?: string } };
			const p = String(parsed?.currentPath ?? parsed?.data?.currentPath ?? '');
			if (p && (await isRegularFileAsync(p))) return p;
		}
	} catch {
		// ignore (expected under greetd user where $HOME is not the desktop user's)
	}

	for (const candidate of [
		'/var/cache/shell-greeter/wallpaper',
		'/var/cache/shell-greeter/wallpaper.jpg',
		'/var/cache/shell-greeter/wallpaper.png'
	]) {
		if (await isRegularFileAsync(candidate)) return candidate;
	}
	return '';
}

export async function triggerLogindPowerAsync(
	action: 'suspend' | 'reboot' | 'poweroff'
): Promise<void> {
	const method = action === 'suspend' ? 'Suspend' : action === 'reboot' ? 'Reboot' : 'PowerOff';
	await call(
		{
			bus: 'system',
			name: 'org.freedesktop.login1',
			path: '/org/freedesktop/login1',
			iface: 'org.freedesktop.login1.Manager'
		},
		method,
		[true],
		[t.bool],
		AbortSignal.timeout(4000)
	);
}

export async function probeGreeterBatteryAsync(): Promise<GreeterBatterySnapshot> {
	try {
		const props = await getAllProps({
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
		const props = await getAllProps({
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
		const props = await getAllProps({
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
