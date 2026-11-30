/**
 * Production-grade Wayland Lockscreen Service (`Gtk4SessionLock-1.0` / `ext-session-lock-v1`)
 * deeply integrated with Niri and systemd-logind:
 *
 *  - Atomic lock-before-sleep via `logind` delay inhibitor FD (guarantees lockscreen is
 *    compositor-secured and rendered before suspend — zero screen flash on wake!).
 *  - Syncs `org.freedesktop.login1.Session.SetLockedHint` and honors `loginctl lock-session`
 *    & `loginctl unlock-session` signals.
 *  - Automatic compositor retry (up to 3x) & resume relock verification if an output change
 *    or suspend/resume cycle drops the lock unexpectedly.
 *  - `lockAndOutputsOff()` with smooth cancellable fade-to-DPMS via Niri `power-off-monitors`
 *    / `power-on-monitors`.
 *  - Shared password buffer across multi-monitor lock surfaces.
 *  - Non-blocking `unix_chkpwd` PAM verification (password piped on stdin, never in argv)
 *    + optional `fprintd-verify` fingerprint unlock.
 *  - Safe Escape-dismissible Preview Mode (`lock demo`).
 */

import {
	createSessionLock,
	execAsync,
	getGI,
	getMonitors,
	isSessionLockSupported,
	type SessionLockController
} from 'svelte-gjs';
import { shouldAutoOpen } from '../lib/theme.js';
import { logind } from './logind.svelte.ts';
import { popouts } from './popouts.svelte.ts';
import { osd } from './osd.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';

export type LockMode = 'unlocked' | 'locked' | 'preview';

function findPamHelper(): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;
	const prog = (globalThis as any).imports?.system?.programPath;
	if (prog) {
		const dir = GLib.path_get_dirname(prog);
		for (const c of [`${dir}/native/shell-pam`, `${dir}/../dist/native/shell-pam`]) {
			if (GLib.file_test(c, GLib.FileTest.IS_EXECUTABLE)) return c;
		}
	}
	return null;
}

function runAuthHelper(argv: string[], stdinPayload: string): Promise<boolean> {
	return new Promise((resolve) => {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!Gio?.Subprocess || !GLib?.Bytes) {
			resolve(false);
			return;
		}
		try {
			const proc = new Gio.Subprocess({
				argv,
				flags:
					Gio.SubprocessFlags.STDIN_PIPE |
					Gio.SubprocessFlags.STDOUT_SILENCE |
					Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			const encoder = new TextEncoder();
			const bytes = new GLib.Bytes(encoder.encode(stdinPayload));
			proc.communicate_async(bytes, null, (_p: any, res: any) => {
				try {
					proc.communicate_finish(res);
					resolve(Boolean(proc.get_successful()));
				} catch {
					resolve(false);
				}
			});
		} catch {
			resolve(false);
		}
	});
}

async function verifyUnixPassword(username: string, password: string): Promise<boolean> {
	const GLib = getGI('GLib', '2.0');
	// 1. Prefer full native PAM stack (`shell-pam` -> libpam.so.0 -> system-auth/login)
	const pamHelper = findPamHelper();
	if (pamHelper) {
		const ok = await runAuthHelper([pamHelper, username, 'login'], `${password}\0`);
		if (ok) return true;
	}
	// 2. Fallback to setuid unix_chkpwd directly (handles shadow/yescrypt even if PAM stack differs)
	const chk = GLib?.find_program_in_path?.('unix_chkpwd') || '/usr/bin/unix_chkpwd';
	return await runAuthHelper([chk, username, 'nullok'], `${password}\0`);
}

export class LockService {
	readonly #GLib = getGI('GLib', '2.0');
	readonly username = this.#GLib?.get_user_name?.() ?? 'user';
	readonly realName = this.#GLib?.get_real_name?.() || this.username;
	readonly hostname = this.#GLib?.get_host_name?.() ?? 'linux';

	mode = $state<LockMode>('unlocked');
	secure = $state<boolean>(false);
	monitors = $state<any[]>([]);
	authenticating = $state<boolean>(false);
	errorMessage = $state<string>('');
	failedAttempts = $state<number>(0);
	fingerprintStatus = $state<string>('');
	passwordBuffer = $state<string>('');
	showPassword = $state<boolean>(false);
	dpmsFading = $state<boolean>(false);
	monitorsOff = $state<boolean>(false);

	isActive = $derived(this.mode !== 'unlocked');
	isPreview = $derived(this.mode === 'preview');

	#sessionLock: SessionLockController | null = null;
	#fprintProc: any = null;
	#fprintRetries = 0;
	#errorTimer: ReturnType<typeof setTimeout> | null = null;
	#dpmsTimer: ReturnType<typeof setTimeout> | null = null;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#retryCount = 0;
	#wantOutputsOff = false;
	#sleepWaiters: Array<() => void> = [];
	readonly #MAX_RETRIES = 3;

	constructor() {
		if (shouldAutoOpen('lock-preview')) {
			setTimeout(() => this.openPreview(), 450);
		}
	}

	get isNativeSessionLock(): boolean {
		return this.mode === 'locked' && Boolean(this.#sessionLock?.isSupported);
	}

	#resolveSleepWaiters() {
		const list = this.#sleepWaiters;
		this.#sleepWaiters = [];
		for (const fn of list) {
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	#stopFingerprint() {
		if (this.#fprintProc) {
			try {
				this.#fprintProc.force_exit?.();
			} catch {
				// ignore
			}
			this.#fprintProc = null;
		}
		this.#fprintRetries = 0;
		this.fingerprintStatus = '';
	}

	cancelDpmsFade() {
		if (this.#dpmsTimer) {
			clearTimeout(this.#dpmsTimer);
			this.#dpmsTimer = null;
		}
		this.#wantOutputsOff = false;
		this.dpmsFading = false;
		if (this.monitorsOff) {
			this.monitorsOff = false;
			execAsync(['niri', 'msg', 'action', 'power-on-monitors']).catch(() => {});
		}
	}

	#beginDpmsFade(graceMs = 2200) {
		this.cancelDpmsFade();
		this.dpmsFading = true;
		this.#dpmsTimer = setTimeout(() => {
			this.#dpmsTimer = null;
			if (this.mode !== 'locked') {
				this.dpmsFading = false;
				return;
			}
			this.monitorsOff = true;
			execAsync(['niri', 'msg', 'action', 'power-off-monitors']).catch(() => {});
		}, graceMs);
	}

	#spawnFingerprintVerify() {
		if (this.mode !== 'locked') return;
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Subprocess) return;
		try {
			const proc = new Gio.Subprocess({
				argv: ['fprintd-verify', this.username],
				flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			proc.init(null);
			this.#fprintProc = proc;
			proc.communicate_utf8_async(null, null, (_p: any, res: any) => {
				try {
					const [, stdout] = proc.communicate_utf8_finish(res);
					if (this.#fprintProc === proc) this.#fprintProc = null;
					if (this.mode === 'locked' && typeof stdout === 'string' && stdout.includes('verify-match')) {
						this.unlock();
					} else if (this.mode === 'locked') {
						this.#fprintRetries++;
						if (this.#fprintRetries < 3) {
							this.fingerprintStatus = 'Try fingerprint again';
							setTimeout(() => this.#spawnFingerprintVerify(), 600);
						} else {
							this.fingerprintStatus = 'Use password to unlock';
						}
					}
				} catch {
					if (this.#fprintProc === proc) this.#fprintProc = null;
				}
			});
		} catch {
			this.fingerprintStatus = '';
		}
	}

	#startFingerprintIfEnrolled() {
		this.#stopFingerprint();
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Subprocess || !this.#GLib?.find_program_in_path?.('fprintd-list')) return;
		execAsync(['fprintd-list', this.username])
			.then((out) => {
				if (this.mode !== 'locked') return;
				if (!out || out.includes('has no fingers enrolled') || out.includes('No devices') || !out.includes('- ')) {
					return;
				}
				this.fingerprintStatus = 'Touch fingerprint sensor';
				this.#spawnFingerprintVerify();
			})
			.catch(() => {});
	}

	#setTemporaryError(msg: string) {
		this.errorMessage = msg;
		if (this.#errorTimer) clearTimeout(this.#errorTimer);
		this.#errorTimer = setTimeout(() => {
			this.errorMessage = '';
			this.#errorTimer = null;
		}, 3200);
	}

	#cleanupLockInstance() {
		this.#stopFingerprint();
		this.cancelDpmsFade();
		if (this.#retryTimer) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = null;
		}
		if (this.#sessionLock) {
			this.#sessionLock.dispose();
			this.#sessionLock = null;
		}
		const wasLocked = this.mode === 'locked';
		this.monitors = [];
		this.secure = false;
		this.authenticating = false;
		this.errorMessage = '';
		this.passwordBuffer = '';
		this.showPassword = false;
		this.mode = 'unlocked';
		logind.setLockedHint(false);
		this.#resolveSleepWaiters();
		if (wasLocked) {
			shellHooks.emit('unlock', { timestamp: Date.now() });
		}
	}

	#engageNativeLock(): boolean {
		if (!isSessionLockSupported()) return false;
		this.monitors = [];
		this.#sessionLock?.dispose();
		this.#sessionLock = createSessionLock({
			onMonitor: (mon) => {
				if (!this.monitors.includes(mon)) {
					this.monitors = [...this.monitors, mon];
				}
			},
			onLocked: () => {
				this.secure = true;
				this.#retryCount = 0;
				logind.setLockedHint(true);
				setTimeout(() => this.#resolveSleepWaiters(), 120);
				if (this.#wantOutputsOff) {
					this.#wantOutputsOff = false;
					this.#beginDpmsFade(2200);
				}
			},
			onUnlocked: () => {
				this.#cleanupLockInstance();
			},
			onFailed: () => {
				if (this.mode === 'locked' && this.#retryCount < this.#MAX_RETRIES) {
					this.#retryCount++;
					if (this.#retryTimer) clearTimeout(this.#retryTimer);
					this.#retryTimer = setTimeout(() => {
						this.#retryTimer = null;
						if (this.mode === 'locked' && !this.secure) {
							if (!this.#engageNativeLock()) this.#cleanupLockInstance();
						}
					}, 320);
					return;
				}
				this.#cleanupLockInstance();
			}
		});

		this.mode = 'locked';
		if (this.#sessionLock.lock()) {
			this.#startFingerprintIfEnrolled();
			return true;
		}
		return false;
	}

	lock() {
		if (this.mode === 'locked') {
			if (this.secure) this.#resolveSleepWaiters();
			return;
		}
		popouts.closeAll();
		osd.hide();

		this.errorMessage = '';
		this.failedAttempts = 0;
		this.authenticating = false;
		this.passwordBuffer = '';
		this.showPassword = false;
		this.#retryCount = 0;

		if (this.#engageNativeLock()) {
			shellHooks.emit('lock', { timestamp: Date.now() });
			return;
		}

		const mons = getMonitors();
		this.monitors = mons.length > 0 ? mons : [null];
		this.mode = 'locked';
		this.secure = false;
		logind.setLockedHint(true);
		shellHooks.emit('lock', { timestamp: Date.now() });
		this.#startFingerprintIfEnrolled();
		setTimeout(() => this.#resolveSleepWaiters(), 150);
	}

	lockAndOutputsOff() {
		if (this.mode === 'locked' && this.secure) {
			this.#beginDpmsFade(1500);
			return;
		}
		this.#wantOutputsOff = true;
		this.lock();
	}

	lockForSleep(): Promise<void> {
		if (this.mode === 'locked' && this.secure) return Promise.resolve();
		return new Promise((resolve) => {
			this.#sleepWaiters.push(resolve);
			this.lock();
		});
	}

	#handleResumeFromSleep() {
		this.cancelDpmsFade();
		execAsync(['niri', 'msg', 'action', 'power-on-monitors']).catch(() => {});
		if (this.mode === 'locked' && this.#sessionLock?.isSupported && !this.#sessionLock.isLocked()) {
			this.#retryCount = 0;
			this.secure = false;
			this.#engageNativeLock();
		}
	}

	openPreview() {
		if (this.mode === 'locked') return;
		popouts.closeAll();
		this.errorMessage = '';
		this.failedAttempts = 0;
		this.authenticating = false;
		this.passwordBuffer = '';
		this.showPassword = false;
		const mons = getMonitors();
		this.monitors = mons.length > 0 ? [mons[0]] : [null];
		this.mode = 'preview';
		this.secure = false;
	}

	closePreview() {
		if (this.mode === 'preview') this.#cleanupLockInstance();
	}

	unlock() {
		this.#stopFingerprint();
		this.cancelDpmsFade();
		if (this.mode === 'preview') {
			this.#cleanupLockInstance();
			return;
		}
		if (this.#sessionLock && this.#sessionLock.isLocked()) {
			this.#sessionLock.unlock();
			setTimeout(() => {
				if (this.mode !== 'unlocked') this.#cleanupLockInstance();
			}, 300);
			return;
		}
		this.#cleanupLockInstance();
	}

	forceReset() {
		this.#cleanupLockInstance();
	}

	setPasswordBuffer(next: string) {
		if (this.dpmsFading) this.cancelDpmsFade();
		this.passwordBuffer = next;
	}

	toggleShowPassword() {
		this.showPassword = !this.showPassword;
	}

	async submitPassword(pwOverride?: string): Promise<boolean> {
		const pw = pwOverride !== undefined ? pwOverride : this.passwordBuffer;
		if (this.authenticating) return false;
		this.cancelDpmsFade();
		if (!pw) {
			this.#setTemporaryError('Enter your password to unlock');
			return false;
		}
		this.authenticating = true;
		this.errorMessage = '';

		const ok = await verifyUnixPassword(this.username, pw);
		this.authenticating = false;
		if (ok) {
			this.failedAttempts = 0;
			this.passwordBuffer = '';
			this.unlock();
			return true;
		}
		this.failedAttempts += 1;
		this.passwordBuffer = '';
		this.#setTemporaryError(
			this.failedAttempts >= 3
				? `Incorrect password (${this.failedAttempts} attempts)`
				: 'Incorrect password'
		);
		return false;
	}

	attachSessionLockWindow(win: any, monitor: any) {
		if (this.mode === 'locked' && this.#sessionLock?.isSupported && monitor) {
			this.#sessionLock.assignWindow(win, monitor);
		}
	}

	initLogindIntegration() {
		logind.start({
			onPrepareForSleep: () => this.lockForSleep(),
			onResumeFromSleep: () => this.#handleResumeFromSleep(),
			onSessionLock: () => this.lock(),
			onSessionUnlock: () => {
				if (this.mode === 'locked') this.unlock();
			}
		});
		if (logind.lockedHint && this.mode === 'unlocked') {
			this.lock();
		}
	}
}

export const lockService = new LockService();
