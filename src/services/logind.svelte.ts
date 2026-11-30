/**
 * Native `org.freedesktop.login1` (systemd-logind) Session & Sleep-Inhibitor Service.
 *
 * Guarantees rock-solid lock-before-sleep & session integration on Niri/Wayland:
 *  - Discovers the active graphical `seat0` session via `ListSessions` (works even when
 *    running inside a `systemd --user` service where `GetSessionByPID` fails!).
 *  - Holds a `delay` sleep inhibitor FD (`Inhibit("sleep", "shell", ..., "delay")`) so
 *    closing the laptop lid or running `systemctl suspend` WAITS until `Gtk4SessionLock`
 *    has secured and painted the lockscreen before suspending (zero wake flash!).
 *  - Re-acquires the sleep inhibitor FD immediately on resume (`PrepareForSleep(false)`)
 *    and notifies the lockscreen to verify lock integrity & wake monitors.
 *  - Listens to `Session.Lock` / `Session.Unlock` (`loginctl lock-session` / `unlock-session`)
 *    and syncs `Session.SetLockedHint(true/false)`.
 */

import { getGI } from 'svelte-gjs';
import { createDbusProxy, type DbusProxy } from 'svelte-gjs/dbus';
import { shellHooks } from './hooks.svelte.ts';

export interface LogindHandlers {
	/** Called on `PrepareForSleep(true)`. Return a promise resolving once lockscreen is secured. */
	onPrepareForSleep?: () => Promise<void> | void;
	/** Called on `PrepareForSleep(false)` when waking from suspend. */
	onResumeFromSleep?: () => void;
	/** Called on `loginctl lock-session` / `Session.Lock` signal. */
	onSessionLock?: () => void;
	/** Called on `loginctl unlock-session` / `Session.Unlock` signal. */
	onSessionUnlock?: () => void;
}

interface DiscoveredSession {
	id: string;
	path: string;
	seat: string;
	lockedHint: boolean;
}

function getCurrentUid(): number {
	const Gio = getGI('Gio', '2.0');
	try {
		const cred = new Gio.Credentials();
		const uid = cred.get_unix_user?.();
		if (typeof uid === 'number' && uid >= 0) return uid;
	} catch {
		// fallback
	}
	return 1000;
}

function readSessionProps(sessionPath: string): { type: string; active: boolean; lockedHint: boolean } {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	try {
		const res = Gio.DBus.system.call_sync(
			'org.freedesktop.login1',
			sessionPath,
			'org.freedesktop.DBus.Properties',
			'GetAll',
			new GLib.Variant('(s)', ['org.freedesktop.login1.Session']),
			null,
			Gio.DBusCallFlags.NONE,
			1500,
			null
		);
		const map = res?.deepUnpack?.()?.[0] ?? {};
		const unpack = (k: string, fb: any) => (map[k]?.deepUnpack ? map[k].deepUnpack() : fb);
		return {
			type: String(unpack('Type', '')),
			active: Boolean(unpack('Active', false)),
			lockedHint: Boolean(unpack('LockedHint', false))
		};
	} catch {
		return { type: '', active: false, lockedHint: false };
	}
}

function discoverGraphicalSession(): DiscoveredSession | null {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.DBus?.system?.call_sync) return null;

	const uid = getCurrentUid();
	try {
		const res = Gio.DBus.system.call_sync(
			'org.freedesktop.login1',
			'/org/freedesktop/login1',
			'org.freedesktop.login1.Manager',
			'ListSessions',
			null,
			null,
			Gio.DBusCallFlags.NONE,
			1500,
			null
		);
		const rows: Array<[string, number, string, string, string]> = res?.deepUnpack?.()?.[0] ?? [];
		const mine = rows.filter((r) => Number(r[1]) === uid);
		if (mine.length === 0) return null;

		let best: { score: number; session: DiscoveredSession } | null = null;
		for (const [id, _u, _user, seat, path] of mine) {
			const props = readSessionProps(path);
			let score = 0;
			if (seat) score += 20;
			if (props.type === 'wayland') score += 40;
			else if (props.type === 'x11') score += 25;
			if (props.active) score += 30;
			if (!best || score > best.score) {
				best = {
					score,
					session: { id, path, seat, lockedHint: props.lockedHint }
				};
			}
		}
		return best?.session ?? null;
	} catch {
		return null;
	}
}

export class LogindService {
	sessionId = $state<string>('');
	sessionPath = $state<string>('');
	seat = $state<string>('');
	lockedHint = $state<boolean>(false);
	hasSleepInhibitor = $state<boolean>(false);
	preparingForSleep = $state<boolean>(false);
	lockBeforeSuspend = $state<boolean>(true);
	available = $state<boolean>(false);

	#sleepFdStream: any = null;
	#managerProxy: DbusProxy | null = null;
	#sessionProxy: DbusProxy | null = null;
	#handlers: LogindHandlers = {};
	#started = false;

	#closeSleepInhibitor() {
		if (this.#sleepFdStream) {
			try {
				this.#sleepFdStream.close(null);
			} catch {
				// ignore
			}
			this.#sleepFdStream = null;
		}
		this.hasSleepInhibitor = false;
	}

	#acquireSleepInhibitor(): boolean {
		this.#closeSleepInhibitor();
		if (!this.lockBeforeSuspend) return false;
		const Gio = getGI('Gio', '2.0');
		const GioUnix = getGI('GioUnix', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.DBus?.system?.call_with_unix_fd_list_sync || !GLib?.Variant) return false;

		try {
			const [res, fdList] = Gio.DBus.system.call_with_unix_fd_list_sync(
				'org.freedesktop.login1',
				'/org/freedesktop/login1',
				'org.freedesktop.login1.Manager',
				'Inhibit',
				new GLib.Variant('(ssss)', ['sleep', 'shell', 'Lock screen before system sleep', 'delay']),
				null,
				Gio.DBusCallFlags.NONE,
				2000,
				null,
				null
			);
			const fdIdx = Number(res?.deepUnpack?.()?.[0] ?? 0);
			const fds: number[] = fdList?.steal_fds?.() ?? [];
			const fd = fds[fdIdx];
			if (typeof fd === 'number' && fd >= 0) {
				const InputStreamCtor = GioUnix?.InputStream ?? Gio.UnixInputStream;
				this.#sleepFdStream = new InputStreamCtor({ fd, close_fd: true });
				this.hasSleepInhibitor = true;
				return true;
			}
		} catch {
			// logind inhibit unavailable
		}
		this.hasSleepInhibitor = false;
		return false;
	}

	setLockedHint(locked: boolean) {
		this.lockedHint = locked;
		if (!this.#sessionProxy) return;
		this.#sessionProxy.call('SetLockedHint', '(b)', [Boolean(locked)], 1500).catch(() => {
			// ignore if policy denies
		});
	}

	setLockBeforeSuspend(enabled: boolean) {
		this.lockBeforeSuspend = enabled;
		if (enabled && this.#started) this.#acquireSleepInhibitor();
		else if (!enabled) this.#closeSleepInhibitor();
	}

	start(h: LogindHandlers) {
		this.#handlers = h;
		if (this.#started) return;
		this.#started = true;

		const found = discoverGraphicalSession();
		if (found) {
			this.sessionId = found.id;
			this.sessionPath = found.path;
			this.seat = found.seat;
			this.lockedHint = found.lockedHint;
			this.available = true;

			this.#sessionProxy = createDbusProxy({
				bus: 'system',
				name: 'org.freedesktop.login1',
				path: this.sessionPath,
				iface: 'org.freedesktop.login1.Session'
			});
			this.#sessionProxy.onSignal('Lock', () => this.#handlers.onSessionLock?.());
			this.#sessionProxy.onSignal('Unlock', () => this.#handlers.onSessionUnlock?.());
		}

		this.#managerProxy = createDbusProxy({
			bus: 'system',
			name: 'org.freedesktop.login1',
			path: '/org/freedesktop/login1',
			iface: 'org.freedesktop.login1.Manager'
		});
		this.#managerProxy.onSignal('PrepareForSleep', (goingToSleepRaw: unknown) => {
			const goingToSleep = Boolean(goingToSleepRaw);
			this.preparingForSleep = goingToSleep;
			if (goingToSleep) {
				shellHooks.emit('suspend', { timestamp: Date.now() });
				if (!this.lockBeforeSuspend) {
					this.#closeSleepInhibitor();
					return;
				}
				let released = false;
				const releaseOnce = () => {
					if (released) return;
					released = true;
					this.#closeSleepInhibitor();
				};
				const safetyTimer = setTimeout(releaseOnce, 3800);
				Promise.resolve(this.#handlers.onPrepareForSleep?.())
					.catch(() => {})
					.finally(() => {
						clearTimeout(safetyTimer);
						releaseOnce();
					});
			} else {
				this.#acquireSleepInhibitor();
				this.#handlers.onResumeFromSleep?.();
				shellHooks.emit('resume', { timestamp: Date.now() });
			}
		});

		this.#acquireSleepInhibitor();
	}

	stop() {
		this.#closeSleepInhibitor();
		this.#sessionProxy?.destroy();
		this.#sessionProxy = null;
		this.#managerProxy?.destroy();
		this.#managerProxy = null;
		this.#started = false;
	}
}

export const logind = new LogindService();
