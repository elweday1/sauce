/**
 * Hardened Lockscreen Module Controller (`src/modules/lock/controller.svelte.ts`).
 *
 * - Uses `createSessionLock()` (`#ui/surface`) with live monitor hotplug & hot-unplug handling.
 * - Owns its hardened PAM/fprintd auth backend (with optional `'auth'` capability override) and
 *   integrates via optional service capability keys (`'session'`, `'compositor'`, `'media'`,
 *   `'battery'`, `'network'`, `'notifications'`, `'input-mode'`, `'portal'`).
 * - Security invariant: NEVER exposes an external `unlock` or `forceReset` IPC command.
 */

import type { AuthContract, FingerprintStatusEvent, PamPromptStyle } from './auth-types.ts';
import type {
	BatteryContract,
	CompositorContract,
	InputModeContract,
	MediaContract,
	NetworkContract,
	NotificationsContract,
	PortalContract,
	SessionContract
} from './deps.types.ts';
import { env } from '#sys/desktop';
import { existsSync, readText, watch } from '#sys/fs';
import { getStateDir } from '#sys/storage';
import { isReducedMotion, scaleDuration } from '#ui/motion';
import {
	createSessionLock,
	getMonitors,
	isSessionLockSupported,
	type SessionLockController
} from '#ui/surface';
import type { ModuleContext } from '#host';
import { evictBlurCache, getSharedWmBusClient, loadBlurredTextureAsync, preloadBlurredBackdrop } from '#ui';

export type LockMode = 'unlocked' | 'locked' | 'preview';

export function getMonitorConnector(monitor: any): string {
	try {
		return String(monitor?.get_connector?.() ?? '').trim();
	} catch {
		return '';
	}
}

export function getMonitorKey(monitor: any, idx: number): string {
	const conn = getMonitorConnector(monitor);
	if (conn) return conn;
	try {
		const model = String(monitor?.get_model?.() ?? '').trim();
		if (model) return `${model}-${idx}`;
	} catch {
		// ignore
	}
	return `mon-${idx}`;
}

class LockModuleController {
	ctx = $state.raw<ModuleContext | null>(null);
	/** Bumped on `host:setting-changed` / `host:config-applied` so config-derived getters re-evaluate live. */
	cfgRev = $state(0);
	auth = $state.raw<AuthContract | null>(null);
	mode = $state<LockMode>('unlocked');
	secure = $state(false);
	unlocking = $state(false);
	monitors = $state.raw<any[]>([]);
	activeMonitorKey = $state<string>('');
	authenticating = $state(false);
	awaitingSecondFactor = $state(false);
	promptStyle = $state<PamPromptStyle>('secret');
	promptLabel = $state('Enter password…');
	infoMessage = $state('');
	errorMessage = $state('');
	errorSeq = $state(0);
	failedAttempts = $state(0);
	lockoutUntilMs = $state(0);
	lockoutRemainingSec = $state(0);
	fingerprintStatus = $state('');
	fingerprintState = $state<string>('idle');
	fingerprintRetryExhausted = $state(false);
	passwordBuffer = $state('');
	showPassword = $state(false);
	dpmsFading = $state(false);
	monitorsOff = $state(false);
	sleeping = $state(false);
	resumeSeq = $state(0);
	wallpaperPath = $state('');
	wallpaperByOutput = $state.raw<Record<string, string>>({});
	a11yOpen = $state(false);
	announcementSeq = $state(0);
	lastAnnouncement = $state<{ text: string; priority: 'low' | 'medium' | 'high' }>({
		text: '',
		priority: 'medium'
	});

	#hostname: string | null = null;
	#app: any = null;

	setApp(app: any): void {
		this.#app = app;
	}

	get hostname(): string {
		if (this.#hostname === null) {
			this.#hostname = env.host || 'linux';
		}
		return this.#hostname;
	}

	isActive = $derived(this.mode !== 'unlocked');
	isPreview = $derived(this.mode === 'preview');
	isLockedOut = $derived(this.lockoutRemainingSec > 0);

	#sessionLock: SessionLockController | null = null;
	#errorTimer: ReturnType<typeof setTimeout> | null = null;
	#lockoutTimer: ReturnType<typeof setInterval> | null = null;
	#dpmsTimer: ReturnType<typeof setTimeout> | null = null;
	#lockIdleTimer: ReturnType<typeof setTimeout> | null = null;
	#sleepFadeTimer: ReturnType<typeof setTimeout> | null = null;
	#sleepSafetyTimer: ReturnType<typeof setTimeout> | null = null;
	#resumeFprintTimer: ReturnType<typeof setTimeout> | null = null;
	#retryTimer: ReturnType<typeof setTimeout> | null = null;
	#fprintRetryTimer: ReturnType<typeof setTimeout> | null = null;
	#unlockAnimTimer: ReturnType<typeof setTimeout> | null = null;
	#unlockFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	#sleepResolveTimer: ReturnType<typeof setTimeout> | null = null;
	#retryCount = 0;
	#fprintNoMatchCount = 0;
	#authSeq = 0;
	#wallpaperLoadSeq = 0;
	#wantOutputsOff = false;
	#sleepWaiters: Array<() => void> = [];
	#lockWindows = new Set<any>();
	readonly #MAX_RETRIES = 3;
	readonly #MAX_FPRINT_RETRIES = 5;

	bindContext(ctx: ModuleContext, auth?: AuthContract | null): () => void {
		this.ctx = ctx;
		this.auth = auth ?? ctx.useOptional<AuthContract>('auth') ?? null;
		if (this.mode === 'locked') {
			ctx.setProtected(true);
		}
		void this.#loadSavedWallpaper();

		const cleanups: Array<() => void> = [];
		const session = ctx.useOptional<SessionContract>('session');
		if (session) {
			if (session.onPrepareForSleep) {
				cleanups.push(session.onPrepareForSleep(() => this.lockForSleep()));
			}
			if (session.onResume) {
				cleanups.push(session.onResume(() => this.#handleResumeFromSleep()));
			}
			if (session.onLockRequest) {
				cleanups.push(session.onLockRequest(() => this.lock()));
			}
			if (session.onUnlockRequest) {
				cleanups.push(
					session.onUnlockRequest(() => {
						// Authorized session-manager unlock (e.g. root `loginctl unlock-session`)
						if (this.mode === 'locked') this.#performUnlock();
					})
				);
			}
			if (session.locked && this.mode === 'unlocked') {
				this.lock();
			}
		}

		const bumpConfig = () => {
			this.cfgRev += 1;
		};
		cleanups.push(
			ctx.on('host:setting-changed', (ev) => {
				if (ev?.moduleId === ctx.id) bumpConfig();
			})
		);
		cleanups.push(ctx.on('host:config-applied', bumpConfig));

		cleanups.push(
			ctx.on('session:locked', (payload) => {
				if (
					payload &&
					typeof payload === 'object' &&
					(payload as { source?: unknown }).source !== 'lock' &&
					(payload as { locked?: unknown }).locked === true &&
					this.mode === 'unlocked'
				) {
					this.lock();
				}
			})
		);

		const handleLockEvent = (payload?: unknown) => {
			if (
				payload &&
				typeof payload === 'object' &&
				(payload as { dpms?: unknown }).dpms === true
			) {
				this.lockAndOutputsOff();
			} else {
				this.lock();
			}
		};
		cleanups.push(ctx.on('lock:request', handleLockEvent));
		cleanups.push(ctx.on('lock:engage', handleLockEvent));
		cleanups.push(ctx.on('lock:lock', handleLockEvent));
		cleanups.push(ctx.on('shell:lock', handleLockEvent));
		cleanups.push(
			ctx.on('wallpaper:changed', (payload) => {
				if (payload && typeof payload === 'object') {
					const p = payload as { path?: string; byOutput?: Record<string, string> };
					if (typeof p.path === 'string') this.wallpaperPath = p.path;
					if (p.byOutput && typeof p.byOutput === 'object') {
						this.wallpaperByOutput = { ...p.byOutput };
					}
					this.#prewarmBackdrops();
				}
			})
		);

		// Watch wallpaper_state.json for cross-process updates from sauce.service
		try {
			const stateDir = getStateDir('shell');
			if (stateDir && existsSync(stateDir)) {
				let reloadTimer: ReturnType<typeof setTimeout> | null = null;
				const unwatch = watch(stateDir, (ev) => {
					if (ev.kind === 'deleted') return;
					const f1 = ev.path.split('/').pop() ?? '';
					const f2 = ev.otherPath?.split('/').pop() ?? '';
					if (f1 !== 'wallpaper_state.json' && f2 !== 'wallpaper_state.json') return;
					if (reloadTimer !== null) clearTimeout(reloadTimer);
					reloadTimer = setTimeout(() => {
						reloadTimer = null;
						void this.#loadSavedWallpaper();
					}, 160);
				});
				cleanups.push(() => {
					if (reloadTimer !== null) {
						clearTimeout(reloadTimer);
						reloadTimer = null;
					}
					unwatch();
				});
			}
		} catch {
			// directory monitor is optional
		}

		return () => {
			for (const fn of cleanups) {
				try {
					fn();
				} catch {
					// ignore
				}
			}
			this.#cleanupLockInstance();
			if (this.ctx === ctx) {
				this.ctx = null;
				this.auth = null;
			}
		};
	}

	get isNativeSessionLock(): boolean {
		return this.mode === 'locked' && Boolean(this.#sessionLock?.isSupported);
	}

	get pamService(): string | undefined {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.pamService ?? cfg?.['pam-service'];
		if (typeof raw === 'string' && raw.trim()) return raw.trim();
		return undefined;
	}

	get showClock(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.showClock ?? cfg?.['show-clock'];
		return raw === undefined ? true : Boolean(raw);
	}

	get showAvatar(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.showAvatar ?? cfg?.['show-avatar'];
		return raw === undefined ? true : Boolean(raw);
	}

	get fingerprintEnabled(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.fingerprint;
		return raw === undefined ? true : Boolean(raw);
	}

	get allowInsecureFallback(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.allowInsecureFallback ?? cfg?.['allow-insecure-fallback'];
		if (raw !== undefined) return Boolean(raw);
		try {
			return env.get('SHELL_LOCK_ALLOW_INSECURE_FALLBACK') === '1';
		} catch {
			return false;
		}
	}

	get showMedia(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.showMedia ?? cfg?.['show-media'];
		return raw === undefined ? true : Boolean(raw);
	}

	get showSsid(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.showSsid ?? cfg?.['show-ssid'];
		return raw === undefined ? false : Boolean(raw);
	}

	get showPowerActions(): boolean {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.showPowerActions ?? cfg?.['show-power-actions'];
		return raw === undefined ? true : Boolean(raw);
	}

	/** Seconds of inactivity on the active lock screen before displays fade off automatically (0 disables). */
	get lockDpmsTimeoutSec(): number {
		void this.cfgRev;
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.lockDpmsTimeout ?? cfg?.['lock-dpms-timeout'];
		if (typeof raw === 'number' && Number.isFinite(raw)) {
			return Math.max(0, Math.round(raw));
		}
		const onBattery = Boolean(this.getSession()?.onBattery);
		return onBattery ? 30 : 45;
	}

	getAuth(explicitCtx?: ModuleContext): AuthContract | null {
		if (explicitCtx) {
			const override = explicitCtx.useOptional<AuthContract>('auth');
			if (override) return override;
		}
		if (this.auth) return this.auth;
		return (explicitCtx ?? this.ctx)?.useOptional<AuthContract>('auth') ?? null;
	}

	getSession(explicitCtx?: ModuleContext): SessionContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<SessionContract>('session');
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return getSharedWmBusClient(explicitCtx ?? this.ctx) as unknown as CompositorContract | undefined;
	}

	getMedia(explicitCtx?: ModuleContext): MediaContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<MediaContract>('media');
	}

	getBattery(explicitCtx?: ModuleContext): BatteryContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<BatteryContract>('battery');
	}

	getNetwork(explicitCtx?: ModuleContext): NetworkContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<NetworkContract>('network');
	}

	getNotifications(explicitCtx?: ModuleContext): NotificationsContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<NotificationsContract>('notifications');
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	getPortal(explicitCtx?: ModuleContext): PortalContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<PortalContract>('portal');
	}

	registerWindow(win: any): () => void {
		if (win) {
			this.#lockWindows.add(win);
			if (this.mode === 'locked' && this.secure && this.#sleepWaiters.length > 0) {
				this.#scheduleSleepWaiterResolve(180);
			}
		}
		return () => {
			if (win) this.#lockWindows.delete(win);
		};
	}

	getLockWindows(): any[] {
		return [...this.#lockWindows];
	}

	emitAnnouncement(text: string, priority: 'low' | 'medium' | 'high' = 'medium'): void {
		if (!text.trim()) return;
		this.lastAnnouncement = { text: text.trim(), priority };
		this.announcementSeq += 1;
	}

	setActiveMonitor(monitor: any, idx: number): void {
		const key = getMonitorKey(monitor, idx);
		if (key && key !== this.activeMonitorKey) {
			this.activeMonitorKey = key;
		}
	}

	resolveWallpaperForMonitor(monitor: any): string {
		const conn = getMonitorConnector(monitor);
		if (conn) {
			const exact = this.wallpaperByOutput[conn];
			if (exact) return exact;
			try {
				const mfr = String(monitor?.get_manufacturer?.() ?? '');
				const mdl = String(monitor?.get_model?.() ?? '');
				const edid = `${mfr}:${mdl}:${conn}`;
				if (this.wallpaperByOutput[edid]) return this.wallpaperByOutput[edid];
			} catch {
				// ignore
			}
		}
		return this.wallpaperPath;
	}

	async #loadSavedWallpaper(): Promise<void> {
		const seq = ++this.#wallpaperLoadSeq;
		try {
			const statePath = `${getStateDir('shell')}/wallpaper_state.json`;
			const raw = await readText(statePath);
			if (!raw || seq !== this.#wallpaperLoadSeq || !this.ctx) return;
			const parsed = JSON.parse(raw) as {
				currentPath?: string;
				byOutput?: Record<string, string>;
				data?: { currentPath?: string; byOutput?: Record<string, string> };
			};
			const src = parsed?.data ?? parsed;
			if (typeof src?.currentPath === 'string' && src.currentPath) {
				this.wallpaperPath = src.currentPath;
			}
			if (src?.byOutput && typeof src.byOutput === 'object') {
				this.wallpaperByOutput = { ...src.byOutput };
			}
			this.#prewarmBackdrops();
		} catch {
			// optional backdrop
		}
	}

	#prewarmBackdrops(): void {
		if (this.mode === 'unlocked') return;
		try {
			const maxW = 960;
			const capDims = (w: number, h: number): { cw: number; ch: number } => {
				if (w <= maxW) return { cw: w, ch: h };
				return {
					cw: maxW,
					ch: Math.max(1, Math.round(h * (maxW / Math.max(1, w))))
				};
			};
			const mons = getMonitors();
			if (mons.length > 0) {
				for (const mon of mons) {
					const path = this.resolveWallpaperForMonitor(mon);
					if (!path) continue;
					const g = mon?.get_geometry?.();
					const w = g && g.width > 0 ? g.width : 1707;
					const h = g && g.height > 0 ? g.height : 1067;
					const { cw, ch } = capDims(w, h);
					preloadBlurredBackdrop(path, cw, ch, 2);
					void loadBlurredTextureAsync(path, cw, ch, 14);
				}
			} else if (this.wallpaperPath) {
				const { cw, ch } = capDims(1707, 1067);
				preloadBlurredBackdrop(this.wallpaperPath, cw, ch, 2);
				void loadBlurredTextureAsync(this.wallpaperPath, cw, ch, 14);
			}
		} catch {
			// ignore headless
		}
	}

	#syncActiveMonitorFromList(): void {
		if (this.monitors.length === 0) {
			this.activeMonitorKey = '';
			return;
		}
		const keys = this.monitors.map((m, i) => getMonitorKey(m, i));
		if (this.activeMonitorKey && keys.includes(this.activeMonitorKey)) {
			return;
		}
		const focusedName = this.getCompositor()?.focusedOutput?.name?.trim() ?? '';
		if (focusedName && keys.includes(focusedName)) {
			this.activeMonitorKey = focusedName;
			return;
		}
		this.activeMonitorKey = keys[0];
	}

	#resolveSleepWaiters(): void {
		if (this.#sleepResolveTimer !== null) {
			clearTimeout(this.#sleepResolveTimer);
			this.#sleepResolveTimer = null;
		}
		const waiters = this.#sleepWaiters;
		this.#sleepWaiters = [];
		for (const fn of waiters) {
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	#scheduleSleepWaiterResolve(delayMs: number): void {
		if (this.#sleepResolveTimer !== null) {
			clearTimeout(this.#sleepResolveTimer);
		}
		this.#sleepResolveTimer = setTimeout(() => {
			this.#sleepResolveTimer = null;
			this.#resolveSleepWaiters();
		}, delayMs);
	}

	#clearLockout(): void {
		if (this.#lockoutTimer !== null) {
			clearInterval(this.#lockoutTimer);
			this.#lockoutTimer = null;
		}
		this.lockoutUntilMs = 0;
		this.lockoutRemainingSec = 0;
	}

	#startLockoutBackoff(seconds: number): void {
		this.#clearLockout();
		if (seconds <= 0) return;
		this.lockoutUntilMs = Date.now() + seconds * 1000;
		this.lockoutRemainingSec = seconds;
		this.#lockoutTimer = setInterval(() => {
			const rem = Math.max(0, Math.ceil((this.lockoutUntilMs - Date.now()) / 1000));
			this.lockoutRemainingSec = rem;
			if (rem <= 0) {
				this.#clearLockout();
			}
		}, 250);
	}

	#clearError(): void {
		if (this.#errorTimer !== null) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = null;
		}
		this.errorMessage = '';
	}

	#setTemporaryError(msg: string, minDurationMs = 3600): void {
		this.errorMessage = msg;
		this.errorSeq += 1;
		this.emitAnnouncement(msg, 'high');
		if (this.#errorTimer !== null) clearTimeout(this.#errorTimer);
		const duration = Math.max(3600, minDurationMs);
		this.#errorTimer = setTimeout(() => {
			this.errorMessage = '';
			this.#errorTimer = null;
		}, duration);
	}

	#startFingerprint(): void {
		if (this.#fprintRetryTimer !== null) {
			clearTimeout(this.#fprintRetryTimer);
			this.#fprintRetryTimer = null;
		}
		const auth = this.getAuth();
		if (!this.fingerprintEnabled || !auth || !auth.fprintAvailable || this.mode !== 'locked') {
			this.fingerprintStatus = '';
			this.fingerprintState = 'idle';
			this.fingerprintRetryExhausted = false;
			return;
		}
		this.fingerprintRetryExhausted = false;

		const handleEvent = (ev: FingerprintStatusEvent) => {
			if (this.mode !== 'locked') return;
			this.fingerprintState = ev.status;
			if (ev.message) {
				this.fingerprintStatus = ev.message;
			}
			if (ev.status === 'matched') {
				this.#fprintNoMatchCount = 0;
				this.fingerprintRetryExhausted = false;
				this.emitAnnouncement('Fingerprint matched. Unlocking session.', 'medium');
				this.#performUnlock();
				return;
			}
			if (ev.status === 'no-match') {
				this.#fprintNoMatchCount += 1;
				if (this.#fprintNoMatchCount >= this.#MAX_FPRINT_RETRIES) {
					this.fingerprintRetryExhausted = true;
					this.fingerprintState = 'locked-out';
					this.fingerprintStatus = 'Fingerprint failed — click or enter password';
					this.emitAnnouncement(this.fingerprintStatus, 'high');
					return;
				}
				if (ev.message) this.emitAnnouncement(ev.message, 'high');
				if (this.#fprintRetryTimer !== null) clearTimeout(this.#fprintRetryTimer);
				this.#fprintRetryTimer = setTimeout(() => {
					this.#fprintRetryTimer = null;
					if (this.mode === 'locked' && !this.fingerprintRetryExhausted) {
						void auth.startFingerprint?.(auth.username, handleEvent);
					}
				}, 700);
				return;
			}
			if (ev.status === 'retry' || ev.status === 'locked-out') {
				if (ev.message) this.emitAnnouncement(ev.message, 'high');
			}
		};

		void auth.startFingerprint?.(auth.username, handleEvent);
	}

	retryFingerprint(): void {
		if (this.mode !== 'locked') return;
		this.#clearError();
		this.#fprintNoMatchCount = 0;
		this.fingerprintRetryExhausted = false;
		this.#startFingerprint();
	}

	#stopFingerprint(): void {
		if (this.#fprintRetryTimer !== null) {
			clearTimeout(this.#fprintRetryTimer);
			this.#fprintRetryTimer = null;
		}
		const auth = this.getAuth();
		if (auth && typeof auth.cancelFingerprint === 'function') {
			void Promise.resolve(auth.cancelFingerprint()).catch(() => {});
		}
		this.#fprintNoMatchCount = 0;
		this.fingerprintRetryExhausted = false;
		this.fingerprintStatus = '';
		this.fingerprintState = 'idle';
	}

	#clearLockIdleTimer(): void {
		if (this.#lockIdleTimer !== null) {
			clearTimeout(this.#lockIdleTimer);
			this.#lockIdleTimer = null;
		}
	}

	#clearSleepTimers(): void {
		if (this.#sleepFadeTimer !== null) {
			clearTimeout(this.#sleepFadeTimer);
			this.#sleepFadeTimer = null;
		}
		if (this.#sleepSafetyTimer !== null) {
			clearTimeout(this.#sleepSafetyTimer);
			this.#sleepSafetyTimer = null;
		}
	}

	/** Reset the automatic display-off timer while locked so idle lock screens turn off cleanly. */
	noteUserActivity(): void {
		if (this.mode !== 'locked' || this.unlocking || this.sleeping) {
			this.#clearLockIdleTimer();
			return;
		}
		const sec = this.lockDpmsTimeoutSec;
		this.#clearLockIdleTimer();
		if (sec <= 0 || this.dpmsFading || this.monitorsOff) return;
		this.#lockIdleTimer = setTimeout(() => {
			this.#lockIdleTimer = null;
			if (this.mode !== 'locked' || this.unlocking || this.sleeping || this.dpmsFading || this.monitorsOff) {
				return;
			}
			// Defer while actively authenticating, adjusting A11y settings, or in lockout backoff
			if (this.authenticating || this.a11yOpen || this.isLockedOut) {
				this.noteUserActivity();
				return;
			}
			this.#beginDpmsFade(440);
		}, sec * 1000);
	}

	cancelDpmsFade(): void {
		if (this.#dpmsTimer !== null) {
			clearTimeout(this.#dpmsTimer);
			this.#dpmsTimer = null;
		}
		this.#wantOutputsOff = false;
		const wasFadingOrOff = this.dpmsFading || this.monitorsOff;
		this.dpmsFading = false;
		if (this.monitorsOff) {
			this.monitorsOff = false;
			const comp = this.getCompositor();
			if (comp && typeof comp.setOutputsPower === 'function') {
				void Promise.resolve(comp.setOutputsPower(true)).catch(() => {});
			}
		}
		if (wasFadingOrOff && this.mode === 'locked' && !this.unlocking && !this.sleeping) {
			this.resumeSeq += 1;
			this.noteUserActivity();
		}
	}

	#beginDpmsFade(graceMs = 440): void {
		if (this.dpmsFading || this.sleeping) return;
		this.#clearLockIdleTimer();
		if (this.#dpmsTimer !== null) {
			clearTimeout(this.#dpmsTimer);
			this.#dpmsTimer = null;
		}
		this.a11yOpen = false;
		this.dpmsFading = true;
		const delay = isReducedMotion() ? 60 : graceMs;
		this.#dpmsTimer = setTimeout(() => {
			this.#dpmsTimer = null;
			if (this.mode !== 'locked' || this.sleeping || !this.dpmsFading) {
				if (!this.sleeping) this.dpmsFading = false;
				return;
			}
			this.monitorsOff = true;
			void this.getCompositor()?.setOutputsPower(false).catch(() => {});
		}, delay);
	}

	/** Single-click smooth Sleep from the lock screen (fade to black -> logind Suspend). */
	suspendFromLock(): Promise<boolean> {
		const session = this.getSession();
		if (!session || this.mode !== 'locked' || this.unlocking || this.sleeping) {
			return Promise.resolve(false);
		}
		this.#clearLockIdleTimer();
		this.#clearSleepTimers();
		this.cancelDpmsFade();
		this.a11yOpen = false;
		this.passwordBuffer = '';
		this.showPassword = false;
		this.sleeping = true;

		const fadeMs = isReducedMotion() ? 40 : 260;
		return new Promise((resolve) => {
			this.#sleepFadeTimer = setTimeout(() => {
				this.#sleepFadeTimer = null;
				if (!this.sleeping) {
					resolve(false);
					return;
				}
				// Safety recovery if suspend is rejected/inhibited and never fires PrepareForSleep(false)
				this.#sleepSafetyTimer = setTimeout(() => {
					this.#sleepSafetyTimer = null;
					if (this.sleeping && !session.suspended) {
						this.sleeping = false;
						this.noteUserActivity();
					}
				}, 6000);
				void session
					.suspend()
					.then(() => resolve(true))
					.catch((err) => {
						this.#clearSleepTimers();
						this.sleeping = false;
						this.#setTemporaryError(
							err instanceof Error ? err.message : 'Unable to enter sleep'
						);
						this.noteUserActivity();
						resolve(false);
					});
			}, fadeMs);
		});
	}

	#cleanupLockInstance(): void {
		this.#authSeq += 1;
		this.#stopFingerprint();
		this.getAuth()?.cancelPamConversation?.();
		this.#clearLockout();
		this.#clearLockIdleTimer();
		this.#clearSleepTimers();
		if (this.#resumeFprintTimer !== null) {
			clearTimeout(this.#resumeFprintTimer);
			this.#resumeFprintTimer = null;
		}
		this.sleeping = false;
		this.cancelDpmsFade();
		if (this.#unlockAnimTimer !== null) {
			clearTimeout(this.#unlockAnimTimer);
			this.#unlockAnimTimer = null;
		}
		if (this.#unlockFallbackTimer !== null) {
			clearTimeout(this.#unlockFallbackTimer);
			this.#unlockFallbackTimer = null;
		}
		if (this.#sleepResolveTimer !== null) {
			clearTimeout(this.#sleepResolveTimer);
			this.#sleepResolveTimer = null;
		}
		if (this.#retryTimer !== null) {
			clearTimeout(this.#retryTimer);
			this.#retryTimer = null;
		}
		if (this.#errorTimer !== null) {
			clearTimeout(this.#errorTimer);
			this.#errorTimer = null;
		}
		if (this.#sessionLock) {
			this.#sessionLock.dispose();
			this.#sessionLock = null;
		}

		const wasLocked = this.mode === 'locked';
		const wasPreview = this.mode === 'preview';
		this.#retryCount = 0;
		this.unlocking = false;
		this.monitors = [];
		this.activeMonitorKey = '';
		this.secure = false;
		this.authenticating = false;
		this.awaitingSecondFactor = false;
		this.promptStyle = 'secret';
		this.promptLabel = 'Enter password…';
		this.infoMessage = '';
		this.#clearError();
		this.errorSeq = 0;
		this.failedAttempts = 0;
		this.passwordBuffer = '';
		this.showPassword = false;
		this.a11yOpen = false;
		this.mode = 'unlocked';
		evictBlurCache();

		void this.getInputMode()?.hideOsk?.().catch(() => {});
		void this.getSession()?.setLockedHint?.(false).catch(() => {});
		this.#resolveSleepWaiters();
		this.ctx?.setProtected(false);
		if (wasLocked) {
			this.ctx?.emit('session:unlocked', {
				locked: false,
				source: 'lock',
				timestamp: Date.now()
			});
		}
		if (wasPreview && env.get('SHELL_LOCK_DEMO') === '1') {
			try {
				const app = this.#app ?? [...this.#lockWindows][0]?.get_application?.();
				app?.quit?.();
			} catch {
				// ignore
			}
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
					this.#syncActiveMonitorFromList();
				}
			},
			onMonitorRemoved: (mon) => {
				if (this.monitors.includes(mon)) {
					this.monitors = this.monitors.filter((m) => m !== mon);
					this.#syncActiveMonitorFromList();
				}
			},
			onLocked: () => {
				console.info(
					`[shell:lock] Native session lock engaged (windows=${this.#lockWindows.size})`
				);
				this.secure = true;
				this.#retryCount = 0;
				void this.getSession()?.setLockedHint?.(true).catch(() => {});
				this.#scheduleSleepWaiterResolve(this.#lockWindows.size > 0 ? 220 : 1200);
				if (this.#wantOutputsOff) {
					this.#wantOutputsOff = false;
					this.#beginDpmsFade(440);
				} else {
					this.noteUserActivity();
				}
			},
			onUnlocked: () => {
				console.info('[shell:lock] Native session lock unlocked by compositor');
				this.#cleanupLockInstance();
			},
			onFailed: () => {
				console.warn(
					`[shell:lock] Native session lock failed (retry=${this.#retryCount}/${this.#MAX_RETRIES})`
				);
				if (this.mode === 'locked' && this.#retryCount < this.#MAX_RETRIES) {
					this.#retryCount += 1;
					if (this.#retryTimer !== null) clearTimeout(this.#retryTimer);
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
		this.#prewarmBackdrops();
		if (this.#sessionLock.lock()) {
			this.#startFingerprint();
			return true;
		}
		this.#sessionLock.dispose();
		this.#sessionLock = null;
		this.mode = 'unlocked';
		return false;
	}

	lock(): void {
		if (this.mode === 'locked') {
			if (this.secure) this.#resolveSleepWaiters();
			return;
		}
		this.#authSeq += 1;
		if (this.#unlockAnimTimer !== null) {
			clearTimeout(this.#unlockAnimTimer);
			this.#unlockAnimTimer = null;
		}
		if (this.#unlockFallbackTimer !== null) {
			clearTimeout(this.#unlockFallbackTimer);
			this.#unlockFallbackTimer = null;
		}
		this.unlocking = false;

		this.ctx?.setProtected(true);
		this.ctx?.emit('session:locked', {
			locked: true,
			source: 'lock',
			timestamp: Date.now()
		});
		this.getAuth()?.cancelPamConversation?.();
		this.awaitingSecondFactor = false;
		this.promptStyle = 'secret';
		this.promptLabel = 'Enter password…';
		this.infoMessage = '';
		this.#clearError();
		this.errorSeq = 0;
		this.failedAttempts = 0;
		this.#clearLockout();
		this.#fprintNoMatchCount = 0;
		this.fingerprintRetryExhausted = false;
		this.authenticating = false;
		this.passwordBuffer = '';
		this.showPassword = false;
		this.a11yOpen = false;
		this.#retryCount = 0;
		void this.#loadSavedWallpaper();

		if (this.#engageNativeLock()) {
			return;
		}

		if (!this.allowInsecureFallback) {
			console.error(
				'[shell:lock] ext-session-lock-v1 is unavailable and allowInsecureFallback is false; refusing insecure LayerShell lock.'
			);
			this.ctx?.emit('lock:failed', { reason: 'session-lock-unsupported' });
			this.ctx?.setProtected(false);
			this.#resolveSleepWaiters();
			return;
		}

		console.warn(
			'[shell:lock] ext-session-lock-v1 unavailable; engaging insecure LayerShell fallback (allowInsecureFallback=true).'
		);
		// Fallback LayerShell lock for nested/dev sessions without ext-session-lock-v1
		const mons = getMonitors();
		this.monitors = mons.length > 0 ? mons : [null];
		this.#syncActiveMonitorFromList();
		this.mode = 'locked';
		this.secure = false;
		void this.getSession()?.setLockedHint?.(true).catch(() => {});
		this.#startFingerprint();
		this.#prewarmBackdrops();
		this.#scheduleSleepWaiterResolve(140);
	}

	lockAndOutputsOff(): void {
		if (this.mode === 'locked' && this.secure) {
			this.#beginDpmsFade(440);
			return;
		}
		this.#wantOutputsOff = true;
		this.lock();
	}

	lockForSleep(): Promise<void> {
		console.info(
			`[shell:lock] lockForSleep() invoked (mode=${this.mode}, secure=${this.secure})`
		);
		this.#clearLockIdleTimer();
		this.#clearSleepTimers();
		if (this.#dpmsTimer !== null) {
			clearTimeout(this.#dpmsTimer);
			this.#dpmsTimer = null;
		}
		this.dpmsFading = false;
		this.a11yOpen = false;
		this.passwordBuffer = '';
		this.showPassword = false;
		if (this.mode === 'locked' && this.secure) return Promise.resolve();
		return new Promise((resolve) => {
			this.#sleepWaiters.push(resolve);
			this.lock();
		});
	}

	#handleResumeFromSleep(): void {
		this.#clearSleepTimers();
		this.sleeping = false;
		this.dpmsFading = false;
		this.monitorsOff = false;
		this.#wantOutputsOff = false;
		if (this.#dpmsTimer !== null) {
			clearTimeout(this.#dpmsTimer);
			this.#dpmsTimer = null;
		}
		void this.getCompositor()?.setOutputsPower(true).catch(() => {});
		if (this.mode === 'locked') {
			if (this.#sessionLock?.isSupported && !this.#sessionLock.isLocked()) {
				this.#retryCount = 0;
				this.secure = false;
				this.#engageNativeLock();
			}
			this.resumeSeq += 1;
			this.noteUserActivity();
			// Re-arm fprintd after brief USB resume settle so fingerprint works cleanly after lid open
			if (this.#resumeFprintTimer !== null) clearTimeout(this.#resumeFprintTimer);
			this.#resumeFprintTimer = setTimeout(() => {
				this.#resumeFprintTimer = null;
				if (this.mode === 'locked' && !this.unlocking && !this.sleeping) {
					this.#fprintNoMatchCount = 0;
					this.fingerprintRetryExhausted = false;
					this.#startFingerprint();
				}
			}, 450);
		}
	}

	openDemo(): void {
		if (this.mode === 'locked') return;
		this.#authSeq += 1;
		if (this.#unlockAnimTimer !== null) {
			clearTimeout(this.#unlockAnimTimer);
			this.#unlockAnimTimer = null;
		}
		if (this.#unlockFallbackTimer !== null) {
			clearTimeout(this.#unlockFallbackTimer);
			this.#unlockFallbackTimer = null;
		}
		this.unlocking = false;
		this.awaitingSecondFactor = false;
		this.promptStyle = 'secret';
		this.promptLabel = 'Enter password…';
		this.infoMessage = '';
		this.#clearError();
		this.errorSeq = 0;
		this.failedAttempts = 0;
		this.authenticating = false;
		this.passwordBuffer = '';
		this.showPassword = false;
		this.a11yOpen = false;
		void this.#loadSavedWallpaper();

		const mons = getMonitors();
		const focusedName = this.getCompositor()?.focusedOutput?.name?.trim() ?? '';
		const target =
			(focusedName ? mons.find((m) => getMonitorConnector(m) === focusedName) : null) ??
			mons[0] ??
			null;
		this.monitors = [target];
		this.#syncActiveMonitorFromList();
		this.mode = 'preview';
		this.secure = false;
		this.#prewarmBackdrops();
	}

	closeDemo(): void {
		if (this.mode !== 'preview' || this.unlocking) return;
		const exitMs = scaleDuration(220);
		if (isReducedMotion() || exitMs <= 0) {
			this.#cleanupLockInstance();
			return;
		}
		this.unlocking = true;
		this.#unlockAnimTimer = setTimeout(() => {
			this.#unlockAnimTimer = null;
			if (this.mode === 'preview') {
				this.#cleanupLockInstance();
			}
		}, exitMs);
	}

	#performUnlock(): void {
		if (this.unlocking) return;
		this.#stopFingerprint();
		this.cancelDpmsFade();
		if (this.mode === 'preview') {
			this.closeDemo();
			return;
		}
		const finishUnlock = () => {
			this.#unlockAnimTimer = null;
			if (this.#sessionLock && this.#sessionLock.isLocked()) {
				this.#sessionLock.unlock();
				if (this.#unlockFallbackTimer !== null) {
					clearTimeout(this.#unlockFallbackTimer);
				}
				this.#unlockFallbackTimer = setTimeout(() => {
					this.#unlockFallbackTimer = null;
					if (this.mode !== 'unlocked') this.#cleanupLockInstance();
				}, 300);
				return;
			}
			this.#cleanupLockInstance();
		};
		const exitMs = scaleDuration(180);
		if (isReducedMotion() || exitMs <= 0) {
			finishUnlock();
			return;
		}
		this.unlocking = true;
		this.#unlockAnimTimer = setTimeout(finishUnlock, exitMs);
	}

	setPasswordBuffer(next: string): void {
		if (this.dpmsFading) this.cancelDpmsFade();
		this.noteUserActivity();
		if (next.length > 0 && this.errorMessage && !this.isLockedOut) {
			this.#clearError();
		}
		this.passwordBuffer = next;
	}

	toggleShowPassword(): void {
		this.showPassword = !this.showPassword;
	}

	cancelPamChallenge(): void {
		this.#authSeq += 1;
		this.authenticating = false;
		this.getAuth()?.cancelPamConversation?.();
		this.awaitingSecondFactor = false;
		this.promptStyle = 'secret';
		this.promptLabel = 'Enter password…';
		this.infoMessage = '';
		this.#clearError();
		this.passwordBuffer = '';
		this.showPassword = false;
	}

	async submitPassword(pwOverride?: string): Promise<boolean> {
		const pw = pwOverride !== undefined ? pwOverride : this.passwordBuffer;
		if (this.authenticating || this.mode === 'unlocked' || this.unlocking) return false;
		this.cancelDpmsFade();

		if (this.lockoutUntilMs > Date.now()) {
			const rem = Math.max(1, Math.ceil((this.lockoutUntilMs - Date.now()) / 1000));
			this.lockoutRemainingSec = rem;
			this.errorSeq += 1;
			this.emitAnnouncement(`Too many attempts. Try again in ${rem} seconds.`, 'high');
			return false;
		}

		if (!pw && (!this.awaitingSecondFactor || this.promptStyle === 'secret')) {
			this.#setTemporaryError(
				this.awaitingSecondFactor
					? `Enter ${this.promptLabel.toLowerCase()} to continue`
					: 'Enter your password to unlock'
			);
			return false;
		}

		const auth = this.getAuth();
		if (!auth) {
			this.#setTemporaryError('Authentication provider unavailable');
			return false;
		}

		const authSeq = ++this.#authSeq;
		this.authenticating = true;
		this.errorMessage = '';

		type DetailedAuth = AuthContract & {
			verifyPasswordDetailed?: (
				user: string,
				password: string,
				service?: string
			) => Promise<{ ok: boolean; code?: number; message?: string }>;
			lastAuthError?: string | null;
		};
		const detailedAuth = auth as DetailedAuth;
		const isStale = () => authSeq !== this.#authSeq || this.mode === 'unlocked' || this.unlocking;
		let ok: boolean;
		let pamMessage: string | undefined;

		try {
			if (typeof auth.submitPamResponse === 'function') {
				const step = await auth.submitPamResponse(auth.username, pw, this.pamService, {
					onInfo: (txt) => {
						if (isStale()) return;
						this.infoMessage = txt;
						this.emitAnnouncement(txt, 'medium');
					},
					onError: (txt) => {
						if (isStale()) return;
						this.errorMessage = txt;
						this.errorSeq += 1;
						this.emitAnnouncement(txt, 'high');
					}
				});

				if (isStale()) {
					return false;
				}

				if (!step.done) {
					// Second or subsequent PAM challenge (e.g. OTP, FIDO2 PIN / security key)
					this.awaitingSecondFactor = true;
					this.promptStyle = step.promptStyle ?? 'secret';
					this.promptLabel =
						step.promptText ||
						(this.promptStyle === 'visible' ? 'Verification code' : 'Password');
					if (step.infoMessage) this.infoMessage = step.infoMessage;
					this.passwordBuffer = '';
					this.showPassword = false;
					this.emitAnnouncement(this.promptLabel, 'high');
					return false;
				}

				ok = Boolean(step.ok);
				pamMessage = typeof step.message === 'string' ? step.message.trim() : undefined;
			} else if (typeof detailedAuth.verifyPasswordDetailed === 'function') {
				const res = await detailedAuth.verifyPasswordDetailed(auth.username, pw, this.pamService);
				if (isStale()) {
					return false;
				}
				ok = Boolean(res?.ok);
				pamMessage = typeof res?.message === 'string' ? res.message.trim() : undefined;
			} else {
				const rawRes = (await auth.verifyPassword(auth.username, pw, this.pamService)) as
					| boolean
					| { ok?: boolean; message?: string };
				if (isStale()) {
					return false;
				}
				if (typeof rawRes === 'object' && rawRes !== null) {
					ok = Boolean(rawRes.ok);
					pamMessage = typeof rawRes.message === 'string' ? rawRes.message.trim() : undefined;
				} else {
					ok = Boolean(rawRes);
					if (!ok && typeof detailedAuth.lastAuthError === 'string' && detailedAuth.lastAuthError.trim()) {
						pamMessage = detailedAuth.lastAuthError.trim();
					}
				}
			}
		} catch (err) {
			if (isStale()) {
				return false;
			}
			ok = false;
			pamMessage = err instanceof Error ? err.message : 'Authentication failed';
		} finally {
			if (authSeq === this.#authSeq) {
				this.authenticating = false;
			}
		}

		if (isStale()) {
			return false;
		}

		this.awaitingSecondFactor = false;
		this.promptStyle = 'secret';
		this.promptLabel = 'Enter password…';
		this.infoMessage = '';

		if (ok) {
			this.failedAttempts = 0;
			this.#clearError();
			this.#clearLockout();
			this.passwordBuffer = '';
			this.emitAnnouncement('Unlocked', 'medium');
			this.#performUnlock();
			return true;
		}

		this.failedAttempts += 1;
		this.passwordBuffer = '';

		const displayError: string =
			!pamMessage || /^authentication failure$/i.test(pamMessage)
				? this.failedAttempts >= 3
					? `Incorrect password (${this.failedAttempts} attempts)`
					: 'Incorrect password'
				: pamMessage;

		if (this.failedAttempts >= 3) {
			const backoffSec = Math.min(8, Math.pow(2, this.failedAttempts - 2));
			this.#startLockoutBackoff(backoffSec);
			this.#setTemporaryError(displayError, backoffSec * 1000 + 800);
		} else {
			this.#setTemporaryError(displayError);
		}
		return false;
	}

	attachSessionLockWindow(win: any, monitor: any): boolean {
		if (this.mode === 'locked' && this.#sessionLock?.isSupported && monitor) {
			return this.#sessionLock.assignWindow(win, monitor);
		}
		return false;
	}
}

export const lockController = new LockModuleController();
