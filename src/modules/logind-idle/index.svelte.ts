/**
 * Optional Session, Sleep-Inhibit, Idle & System Telemetry Provider (`logind-idle`).
 *
 * Implements {@link SessionContract}:
 * - 100% async `org.freedesktop.login1` D-Bus (ZERO `call_sync` on the main thread).
 * - Direct Unix FD `Inhibit("sleep", ..., "delay")` & `Inhibit("idle", ..., "block")`
 *   via `call_with_unix_fd_list` (ZERO `systemd-inhibit`, `systemctl`, or `loginctl` forks).
 * - Hardened `dist/native/shell-idle` Wayland `ext-idle-notify-v1` monitor with dim/lock/dpms/suspend stages.
 * - 0 Hz event-driven `UPower` (`OnBattery`), `PowerProfiles` (`power-saver`), and
 *   `Gio.MemoryMonitor` (`low-memory-warning`) + paused-when-idle 30s thermal/PSI checks.
 * - ZERO import-time or constructor side effects; all resources start in `start()` and release in `stop()`.
 */

import type { CompositorContract } from '#modules/niri/types';
import type { MemoryPressure, SessionContract, ThermalState } from './types.ts';
import { callDbusMethod, createDbusProxy, unpackVariant, type DbusProxy } from '#gtk/dbus';
import { execAsync, getGI, readFileTextAsync } from '#gtk';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext, type Unsubscribe } from '#host';
import { findNativeBinary } from './util.ts';

interface IdleProfileTimeouts {
	dimTimeoutSec: number;
	lockTimeoutSec: number;
	dpmsTimeoutSec: number;
	suspendTimeoutSec: number;
}

interface SessionProviderConfig {
	lockBeforeSuspend?: boolean;
	idleEnabled?: boolean;
	dimTimeoutSec?: number;
	lockTimeoutSec?: number;
	dpmsTimeoutSec?: number;
	suspendTimeoutSec?: number;
	ac?: Partial<IdleProfileTimeouts>;
	battery?: Partial<IdleProfileTimeouts>;
	fallbackLocker?: string | string[];
	thermalIntervalSec?: number;
}

function readNumOpt(raw: Record<string, unknown>, ...keys: string[]): number | undefined {
	for (const k of keys) {
		const v = raw[k];
		if (typeof v === 'number' && Number.isFinite(v)) return v;
	}
	return undefined;
}

function readBoolOpt(raw: Record<string, unknown>, ...keys: string[]): boolean | undefined {
	for (const k of keys) {
		const v = raw[k];
		if (typeof v === 'boolean') return v;
	}
	return undefined;
}

function normalizeTimeoutOverrides(raw: unknown): Partial<IdleProfileTimeouts> | undefined {
	if (!raw || typeof raw !== 'object') return undefined;
	const obj = raw as Record<string, unknown>;
	const out: Partial<IdleProfileTimeouts> = {};
	const dim = readNumOpt(obj, 'dimTimeoutSec', 'dimTimeout', 'dim-timeout', 'dim-timeout-sec');
	const lock = readNumOpt(obj, 'lockTimeoutSec', 'lockTimeout', 'lock-timeout', 'lock-timeout-sec');
	const dpms = readNumOpt(obj, 'dpmsTimeoutSec', 'dpmsTimeout', 'dpms-timeout', 'dpms-timeout-sec');
	const suspend = readNumOpt(
		obj,
		'suspendTimeoutSec',
		'suspendTimeout',
		'suspend-timeout',
		'suspend-timeout-sec'
	);
	if (dim !== undefined) out.dimTimeoutSec = dim;
	if (lock !== undefined) out.lockTimeoutSec = lock;
	if (dpms !== undefined) out.dpmsTimeoutSec = dpms;
	if (suspend !== undefined) out.suspendTimeoutSec = suspend;
	return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeSessionConfig(rawInput: Record<string, unknown> | undefined): SessionProviderConfig {
	const raw = (rawInput ?? {}) as Record<string, unknown>;
	const top = normalizeTimeoutOverrides(raw) ?? {};
	const fallbackLocker =
		typeof raw.fallbackLocker === 'string' || Array.isArray(raw.fallbackLocker)
			? (raw.fallbackLocker as string | string[])
			: typeof raw['fallback-locker'] === 'string' || Array.isArray(raw['fallback-locker'])
				? (raw['fallback-locker'] as string | string[])
				: undefined;
	return {
		lockBeforeSuspend: readBoolOpt(raw, 'lockBeforeSuspend', 'lock-before-suspend'),
		idleEnabled: readBoolOpt(raw, 'idleEnabled', 'idle-enabled'),
		dimTimeoutSec: top.dimTimeoutSec,
		lockTimeoutSec: top.lockTimeoutSec,
		dpmsTimeoutSec: top.dpmsTimeoutSec,
		suspendTimeoutSec: top.suspendTimeoutSec,
		ac: normalizeTimeoutOverrides(raw.ac),
		battery: normalizeTimeoutOverrides(raw.battery),
		fallbackLocker,
		thermalIntervalSec: readNumOpt(
			raw,
			'thermalIntervalSec',
			'thermalInterval',
			'thermal-interval-sec',
			'thermal-interval'
		)
	};
}

const IDLE_INITIAL_BACKOFF_MS = 500;
const IDLE_MAX_BACKOFF_MS = 30_000;
const IDLE_MAX_RAPID_RESTARTS = 10;
const IDLE_HEALTHY_UPTIME_MS = 10_000;

const DEFAULT_AC_TIMEOUTS: IdleProfileTimeouts = {
	dimTimeoutSec: 300,
	lockTimeoutSec: 600,
	dpmsTimeoutSec: 900,
	suspendTimeoutSec: 0
};

const DEFAULT_BATTERY_TIMEOUTS: IdleProfileTimeouts = {
	dimTimeoutSec: 120,
	lockTimeoutSec: 180,
	dpmsTimeoutSec: 240,
	suspendTimeoutSec: 900
};

const LOGIN1_NAME = 'org.freedesktop.login1';
const LOGIN1_MANAGER_PATH = '/org/freedesktop/login1';
const LOGIN1_MANAGER_IFACE = 'org.freedesktop.login1.Manager';
const LOGIN1_SESSION_IFACE = 'org.freedesktop.login1.Session';

function getCurrentUid(): number {
	const Gio = getGI('Gio', '2.0');
	try {
		const cred = Gio?.Credentials ? new Gio.Credentials() : null;
		const uid = cred?.get_unix_user?.();
		if (typeof uid === 'number' && uid >= 0) return uid;
	} catch {
		// fall through
	}
	return 1000;
}

function createCleanLauncher(Gio: any, GLib: any, flags: number): any {
	const launcher = new Gio.SubprocessLauncher({ flags });
	const curPreload = GLib?.getenv?.('LD_PRELOAD');
	if (
		typeof curPreload === 'string' &&
		(curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))
	) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter((e) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell'));
		if (filtered.length === 0) {
			launcher.unsetenv('LD_PRELOAD');
		} else {
			launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
		}
	}
	return launcher;
}

function closeStreamSafe(stream: any): void {
	if (!stream) return;
	try {
		stream.close?.(null);
	} catch {
		// ignore
	}
}

function removeGlibSource(id: number | null): void {
	if (id === null) return;
	const GLib = getGI('GLib', '2.0');
	try {
		if (GLib?.Source?.remove) GLib.Source.remove(id);
		else GLib?.source_remove?.(id);
	} catch {
		// ignore
	}
}

async function acquireLogin1InhibitorAsync(
	what: string,
	who: string,
	why: string,
	mode: 'delay' | 'block',
	cancellable: any
): Promise<any | null> {
	const Gio = getGI('Gio', '2.0');
	const GioUnix = getGI('GioUnix', '2.0');
	const GLib = getGI('GLib', '2.0');
	const conn = Gio?.DBus?.system;
	if (!conn || typeof conn.call_with_unix_fd_list !== 'function' || !GLib?.Variant) {
		return null;
	}

	const InputStreamCtor = GioUnix?.InputStream ?? Gio.UnixInputStream;
	if (!InputStreamCtor) return null;

	return new Promise<any | null>((resolve) => {
		try {
			conn.call_with_unix_fd_list(
				LOGIN1_NAME,
				LOGIN1_MANAGER_PATH,
				LOGIN1_MANAGER_IFACE,
				'Inhibit',
				new GLib.Variant('(ssss)', [what, who, why, mode]),
				null,
				Gio.DBusCallFlags?.NONE ?? 0,
				5000,
				null,
				cancellable ?? null,
				(source: any, res: any) => {
					try {
						const [reply, outFdList] = source.call_with_unix_fd_list_finish(res);
						const unpacked = unpackVariant(reply);
						const fdIdx = Array.isArray(unpacked) ? Number(unpacked[0] ?? 0) : Number(unpacked ?? 0);
						const fds: number[] = outFdList?.steal_fds?.() ?? [];
						let keptStream: any = null;

						for (let i = 0; i < fds.length; i++) {
							const fd = fds[i];
							if (typeof fd !== 'number' || fd < 0) continue;
							const stream = new InputStreamCtor({ fd, close_fd: true });
							if (i === fdIdx && !keptStream) {
								keptStream = stream;
							} else {
								closeStreamSafe(stream);
							}
						}

						if (cancellable?.is_cancelled?.()) {
							closeStreamSafe(keptStream);
							resolve(null);
							return;
						}
						resolve(keptStream);
					} catch {
						resolve(null);
					}
				}
			);
		} catch {
			resolve(null);
		}
	});
}

async function listDirectoryEntriesAsync(dirPath: string): Promise<string[]> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File?.new_for_path) return [];

	return new Promise<string[]>((resolve) => {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			dir.enumerate_children_async(
				'standard::name',
				Gio.FileQueryInfoFlags?.NONE ?? 0,
				GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
				null,
				(f: any, res: any) => {
					try {
						const enumerator = f.enumerate_children_finish(res);
						const names: string[] = [];
						const readBatch = () => {
							enumerator.next_files_async(
								32,
								GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
								null,
								(en: any, r2: any) => {
									try {
										const list = en.next_files_finish(r2);
										if (!list || list.length === 0) {
											try {
												en.close?.(null);
											} catch {
												// ignore
											}
											resolve(names);
											return;
										}
										for (const info of list) {
											const n = info?.get_name?.();
											if (typeof n === 'string') names.push(n);
										}
										readBatch();
									} catch {
										resolve(names);
									}
								}
							);
						};
						readBatch();
					} catch {
						resolve([]);
					}
				}
			);
		} catch {
			resolve([]);
		}
	});
}

function parsePsiAvg10(raw: string): { some: number; full: number } {
	let some = 0;
	let full = 0;
	for (const line of raw.split('\n')) {
		const m = line.match(/avg10=([0-9.]+)/);
		if (!m) continue;
		const val = Number(m[1]);
		if (!Number.isFinite(val)) continue;
		if (line.startsWith('some ')) some = val;
		else if (line.startsWith('full ')) full = val;
	}
	return { some, full };
}

class LogindIdleSessionProvider implements SessionContract {
	readonly id = 'logind-idle';
	readonly apiVersion = 1 as const;

	locked = $state(false);
	dpmsOff = $state(false);
	suspended = $state(false);
	onBattery = $state(false);
	powerSaver = $state(false);
	thermalState = $state<ThermalState>('nominal');
	memoryPressure = $state<MemoryPressure>('normal');
	idleInhibited = $state(false);
	sessionId = $state<string | null>(null);

	readonly #ctx: ModuleContext;
	readonly #cfg: SessionProviderConfig;

	#started = false;
	#runSeq = 0;
	#cancellable: any = null;
	#sessionPath: string | null = null;

	#managerProxy: DbusProxy | null = null;
	#sessionProxy: DbusProxy | null = null;
	#upowerProxy: DbusProxy | null = null;
	#powerProfilesProxy: DbusProxy | null = null;

	#sleepFdStream: any = null;
	#idleFdStream: any = null;
	#gtkInhibitApp: any = null;
	#gtkInhibitCookie = 0;
	#idleInhibitCancellable: any = null;
	#sleepReleaseTimerId: number | null = null;
	#sleepReleaseFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	#busLockUnsubs: Array<() => void> = [];

	#idleProc: any = null;
	#idleStdin: any = null;
	#idleStdout: any = null;
	#idleCancellable: any = null;
	#idleKillSourceId: number | null = null;
	#idleKillFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	#idleRestartSourceId: number | null = null;
	#idleRestartFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	#idleBackoffMs = IDLE_INITIAL_BACKOFF_MS;
	#idleRestartCount = 0;
	#idleStartedAt = 0;
	#activeIdleKey = '';

	#memMonitor: any = null;
	#memMonitorSignalId: number | null = null;
	#lastMemWarningAt = 0;

	#telemetrySourceId: number | null = null;
	#telemetryFallbackTimer: ReturnType<typeof setInterval> | null = null;
	#telemetryInFlight = false;
	#thermalZonePaths: string[] | null = null;

	readonly #prepareForSleepListeners = new Set<() => Promise<void> | void>();
	readonly #resumeListeners = new Set<() => void>();
	readonly #lockRequestListeners = new Set<() => void>();
	readonly #unlockRequestListeners = new Set<() => void>();

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#cfg = normalizeSessionConfig(ctx.config);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		const Gio = getGI('Gio', '2.0');
		this.#cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

		const isLockProcess = this.#isLockProcess();
		this.#setupLogindManager(seq);

		if (!isLockProcess) {
			const handleBusLockRequest = () => {
				if (this.#started && this.#runSeq === seq) {
					this.#dispatchLockRequest();
				}
			};
			this.#busLockUnsubs.push(
				this.#ctx.on('lock:request', handleBusLockRequest),
				this.#ctx.on('lock:engage', handleBusLockRequest),
				this.#ctx.on('lock:lock', handleBusLockRequest),
				this.#ctx.on('shell:lock', handleBusLockRequest)
			);
			this.#setupUpowerTelemetry(seq);
			this.#setupPowerProfilesTelemetry(seq);
			this.#setupMemoryMonitor();
			this.#startTelemetryTimer(seq);
		}

		await Promise.allSettled([
			this.#discoverSession(seq),
			this.#acquireSleepInhibitor(seq)
		]);

		if (!this.#started || this.#runSeq !== seq) return;
		if (!isLockProcess) {
			this.#startIdleDaemon(seq);
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		for (const unsub of this.#busLockUnsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}

		try {
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

		try {
			this.#idleInhibitCancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#idleInhibitCancellable = null;

		this.#clearSleepReleaseTimer();
		this.#closeSleepInhibitor();
		this.#closeIdleInhibitor();
		this.#stopIdleDaemon();
		this.#stopTelemetryTimer();
		this.#teardownMemoryMonitor();

		this.#sessionProxy?.destroy();
		this.#sessionProxy = null;
		this.#managerProxy?.destroy();
		this.#managerProxy = null;
		this.#upowerProxy?.destroy();
		this.#upowerProxy = null;
		this.#powerProfilesProxy?.destroy();
		this.#powerProfilesProxy = null;

		this.#prepareForSleepListeners.clear();
		this.#resumeListeners.clear();
		this.#lockRequestListeners.clear();
		this.#unlockRequestListeners.clear();
		this.#sessionPath = null;
		this.idleInhibited = false;
		this.suspended = false;
	}

	onPrepareForSleep(cb: () => Promise<void> | void): Unsubscribe {
		this.#prepareForSleepListeners.add(cb);
		if (this.#started && !this.#sleepFdStream && this.#shouldAcquireSleepInhibitor()) {
			void this.#acquireSleepInhibitor(this.#runSeq);
		}
		return () => {
			this.#prepareForSleepListeners.delete(cb);
			if (this.#started && !this.#shouldAcquireSleepInhibitor()) {
				this.#closeSleepInhibitor();
			}
		};
	}

	onResume(cb: () => void): Unsubscribe {
		this.#resumeListeners.add(cb);
		return () => {
			this.#resumeListeners.delete(cb);
		};
	}

	onLockRequest(cb: () => void): Unsubscribe {
		this.#lockRequestListeners.add(cb);
		return () => {
			this.#lockRequestListeners.delete(cb);
		};
	}

	onUnlockRequest(cb: () => void): Unsubscribe {
		this.#unlockRequestListeners.add(cb);
		return () => {
			this.#unlockRequestListeners.delete(cb);
		};
	}

	async setLockedHint(locked: boolean): Promise<void> {
		const next = Boolean(locked);
		this.#applyLockedState(next);

		const paths = this.#sessionPath
			? [this.#sessionPath, '/org/freedesktop/login1/session/auto']
			: ['/org/freedesktop/login1/session/auto'];

		for (const path of paths) {
			try {
				await callDbusMethod({
					bus: 'system',
					name: LOGIN1_NAME,
					path,
					iface: LOGIN1_SESSION_IFACE,
					method: 'SetLockedHint',
					signature: '(b)',
					args: [next],
					timeoutMs: 2000,
					cancellable: this.#cancellable
				});
				return;
			} catch {
				// Try fallback session path
			}
		}
	}

	async setIdleInhibit(enabled: boolean, reason = 'User enabled idle inhibitor'): Promise<void> {
		try {
			this.#idleInhibitCancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#idleInhibitCancellable = null;

		if (!enabled) {
			this.#closeIdleInhibitor();
			this.idleInhibited = false;
			this.#ctx.emit('session:idle-inhibit', { enabled: false });
			return;
		}

		this.#closeIdleInhibitor();
		this.idleInhibited = true;
		const effectiveReason = reason || 'User enabled idle inhibitor';
		this.#acquireGtkIdleInhibitor(effectiveReason);
		this.#ctx.emit('session:idle-inhibit', { enabled: true, reason: effectiveReason });

		const seq = this.#runSeq;
		const Gio = getGI('Gio', '2.0');
		const cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;
		this.#idleInhibitCancellable = cancellable;

		const stream = await acquireLogin1InhibitorAsync(
			'idle',
			'shell',
			effectiveReason,
			'block',
			cancellable
		);

		if (!this.#started || this.#runSeq !== seq || !this.idleInhibited || cancellable?.is_cancelled?.()) {
			closeStreamSafe(stream);
			return;
		}
		this.#idleFdStream = stream;
	}

	async suspend(): Promise<void> {
		await callDbusMethod({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE,
			method: 'Suspend',
			signature: '(b)',
			args: [true],
			timeoutMs: 5000
		});
	}

	async hibernate(): Promise<void> {
		await callDbusMethod({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE,
			method: 'Hibernate',
			signature: '(b)',
			args: [true],
			timeoutMs: 5000
		});
	}

	async reboot(): Promise<void> {
		await callDbusMethod({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE,
			method: 'Reboot',
			signature: '(b)',
			args: [true],
			timeoutMs: 5000
		});
	}

	async powerOff(): Promise<void> {
		await callDbusMethod({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE,
			method: 'PowerOff',
			signature: '(b)',
			args: [true],
			timeoutMs: 5000
		});
	}

	async logout(): Promise<void> {
		if (this.#sessionPath) {
			try {
				await callDbusMethod({
					bus: 'system',
					name: LOGIN1_NAME,
					path: this.#sessionPath,
					iface: LOGIN1_SESSION_IFACE,
					method: 'Terminate',
					timeoutMs: 5000
				});
				return;
			} catch {
				// fall through
			}
		}

		if (this.sessionId) {
			try {
				await callDbusMethod({
					bus: 'system',
					name: LOGIN1_NAME,
					path: LOGIN1_MANAGER_PATH,
					iface: LOGIN1_MANAGER_IFACE,
					method: 'TerminateSession',
					signature: '(s)',
					args: [this.sessionId],
					timeoutMs: 5000
				});
				return;
			} catch {
				// fall through
			}
		}

		const compositor = this.#ctx.useOptional<CompositorContract>('compositor');
		if (compositor?.session?.quit) {
			await compositor.session.quit();
		}
	}

	#setupLogindManager(seq: number): void {
		this.#managerProxy = createDbusProxy({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE
		});

		this.#managerProxy.onSignal('PrepareForSleep', (goingToSleepRaw: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			const goingToSleep = Boolean(goingToSleepRaw);
			this.suspended = goingToSleep;

			if (goingToSleep) {
				this.#ctx.emit('suspend', { timestamp: Date.now() });
				if (!this.#shouldAcquireSleepInhibitor()) {
					this.#closeSleepInhibitor();
					return;
				}
				this.#handlePrepareForSleep();
			} else {
				this.dpmsOff = false;
				void this.#acquireSleepInhibitor(seq);
				this.#ctx.useOptional<CompositorContract>('compositor')?.setOutputsPower(true).catch(() => {});
				for (const cb of [...this.#resumeListeners]) {
					try {
						cb();
					} catch {
						// isolate listener errors
					}
				}
				this.#ctx.emit('resume', { timestamp: Date.now() });
			}
		});
	}

	#handlePrepareForSleep(): void {
		let released = false;
		const releaseOnce = () => {
			if (released) return;
			released = true;
			this.#clearSleepReleaseTimer();
			this.#closeSleepInhibitor();
		};

		// Stay well under systemd-logind's default 5s InhibitDelayMaxSec
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			this.#sleepReleaseTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, 4000, () => {
				this.#sleepReleaseTimerId = null;
				releaseOnce();
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			this.#sleepReleaseFallbackTimer = setTimeout(() => {
				this.#sleepReleaseFallbackTimer = null;
				releaseOnce();
			}, 4000);
		}

		const tasks: Array<Promise<unknown>> = [];
		for (const cb of [...this.#prepareForSleepListeners]) {
			try {
				tasks.push(Promise.resolve(cb()));
			} catch {
				// isolate listener errors
			}
		}

		if (tasks.length === 0 && this.#cfg.fallbackLocker) {
			tasks.push(this.#invokeFallbackLocker());
		}

		Promise.allSettled(tasks).finally(() => {
			releaseOnce();
		});
	}

	async #invokeFallbackLocker(): Promise<void> {
		const cmd = this.#cfg.fallbackLocker;
		if (!cmd) return;
		try {
			await execAsync(cmd);
		} catch {
			// fallback locker unavailable
		}
	}

	#clearSleepReleaseTimer(): void {
		removeGlibSource(this.#sleepReleaseTimerId);
		this.#sleepReleaseTimerId = null;
		if (this.#sleepReleaseFallbackTimer !== null) {
			clearTimeout(this.#sleepReleaseFallbackTimer);
			this.#sleepReleaseFallbackTimer = null;
		}
	}

	#isLockProcess(): boolean {
		const Gio = getGI('Gio', '2.0');
		const appId = String(Gio?.Application?.get_default?.()?.get_application_id?.() ?? '');
		if (appId === 'dev.shell.Lock') return true;
		try {
			const active = this.#ctx.getActiveModules();
			if (active.length === 1 && active[0]?.id === 'lock') return true;
		} catch {
			// ignore
		}
		return false;
	}

	#shouldAcquireSleepInhibitor(): boolean {
		if (this.#cfg.lockBeforeSuspend === false) return false;
		if (this.#isLockProcess()) return true;
		if (this.#prepareForSleepListeners.size > 0) return true;
		if (this.#cfg.fallbackLocker) return true;
		return false;
	}

	#applyLockedState(next: boolean, forceEmit = false): void {
		const prev = this.locked;
		this.locked = next;
		if (prev === next && !forceEmit) return;
		this.#ctx.emit('session:locked', { locked: next });
		if (!this.#isLockProcess()) {
			this.#ctx.emit(next ? 'lock:engaged' : 'lock:released', { timestamp: Date.now() });
		}
	}

	#acquireGtkIdleInhibitor(reason: string): void {
		const Gtk = getGI('Gtk', '4.0');
		const Gio = getGI('Gio', '2.0');
		const app = Gtk?.Application?.get_default?.() ?? Gio?.Application?.get_default?.();
		if (!app || typeof app.inhibit !== 'function') return;
		try {
			const flags = Gtk?.ApplicationInhibitFlags?.IDLE ?? 8;
			const cookie = Number(app.inhibit(null, flags, reason));
			if (Number.isFinite(cookie) && cookie > 0) {
				this.#gtkInhibitApp = app;
				this.#gtkInhibitCookie = cookie;
			}
		} catch {
			// ignore headless / unsupported
		}
	}

	#releaseGtkIdleInhibitor(): void {
		const app = this.#gtkInhibitApp;
		const cookie = this.#gtkInhibitCookie;
		this.#gtkInhibitApp = null;
		this.#gtkInhibitCookie = 0;
		if (app && cookie > 0) {
			try {
				app.uninhibit?.(cookie);
			} catch {
				// ignore
			}
		}
	}

	#closeSleepInhibitor(): void {
		closeStreamSafe(this.#sleepFdStream);
		this.#sleepFdStream = null;
	}

	#closeIdleInhibitor(): void {
		this.#releaseGtkIdleInhibitor();
		closeStreamSafe(this.#idleFdStream);
		this.#idleFdStream = null;
	}

	async #acquireSleepInhibitor(seq: number): Promise<void> {
		this.#closeSleepInhibitor();
		if (!this.#shouldAcquireSleepInhibitor()) return;

		const stream = await acquireLogin1InhibitorAsync(
			'sleep',
			'shell',
			'Lock screen before suspend',
			'delay',
			this.#cancellable
		);
		if (!this.#started || this.#runSeq !== seq || !this.#shouldAcquireSleepInhibitor()) {
			closeStreamSafe(stream);
			return;
		}
		this.#sleepFdStream = stream;
	}

	async #discoverSession(seq: number): Promise<void> {
		const GLib = getGI('GLib', '2.0');
		let resolvedPath: string | null = null;
		let resolvedId: string | null = null;
		let resolvedLocked = false;

		// 1. Try XDG_SESSION_ID via async GetSession
		const envSessionId = GLib?.getenv?.('XDG_SESSION_ID');
		if (typeof envSessionId === 'string' && envSessionId.trim()) {
			try {
				const path = await callDbusMethod<string>({
					bus: 'system',
					name: LOGIN1_NAME,
					path: LOGIN1_MANAGER_PATH,
					iface: LOGIN1_MANAGER_IFACE,
					method: 'GetSession',
					signature: '(s)',
					args: [envSessionId.trim()],
					timeoutMs: 2000,
					cancellable: this.#cancellable
				});
				if (typeof path === 'string' && path.startsWith('/')) {
					resolvedPath = path;
					resolvedId = envSessionId.trim();
				}
			} catch {
				// fall through
			}
		}

		// 2. Try async GetSessionByPID(0) (calling process)
		if (!resolvedPath && this.#started && this.#runSeq === seq) {
			try {
				const path = await callDbusMethod<string>({
					bus: 'system',
					name: LOGIN1_NAME,
					path: LOGIN1_MANAGER_PATH,
					iface: LOGIN1_MANAGER_IFACE,
					method: 'GetSessionByPID',
					signature: '(u)',
					args: [0],
					timeoutMs: 2000,
					cancellable: this.#cancellable
				});
				if (typeof path === 'string' && path.startsWith('/')) {
					resolvedPath = path;
				}
			} catch {
				// Expected inside `systemd --user` services; fall through to ListSessions
			}
		}

		// 3. Fallback: async ListSessions filtered to current UID & scored for active Wayland/X11 seat
		if (!resolvedPath && this.#started && this.#runSeq === seq) {
			try {
				const rows = await callDbusMethod<Array<[string, number, string, string, string]>>({
					bus: 'system',
					name: LOGIN1_NAME,
					path: LOGIN1_MANAGER_PATH,
					iface: LOGIN1_MANAGER_IFACE,
					method: 'ListSessions',
					timeoutMs: 2500,
					cancellable: this.#cancellable
				});
				if (Array.isArray(rows) && this.#started && this.#runSeq === seq) {
					const uid = getCurrentUid();
					const mine = rows.filter((r) => Array.isArray(r) && Number(r[1]) === uid);
					const inspected = await Promise.allSettled(
						mine.map(async ([id, _u, _user, seat, path]) => {
							const props = await callDbusMethod<Record<string, any>>({
								bus: 'system',
								name: LOGIN1_NAME,
								path,
								iface: 'org.freedesktop.DBus.Properties',
								method: 'GetAll',
								signature: '(s)',
								args: [LOGIN1_SESSION_IFACE],
								timeoutMs: 2000,
								cancellable: this.#cancellable
							});
							const type = String(props?.Type ?? '');
							const active = Boolean(props?.Active);
							const sessionClass = String(props?.Class ?? '');
							let score = 0;
							if (seat) score += 20;
							if (type === 'wayland') score += 40;
							else if (type === 'x11') score += 25;
							if (active) score += 30;
							if (sessionClass === 'user') score += 10;
							return {
								score,
								id: String(id),
								path: String(path),
								lockedHint: Boolean(props?.LockedHint)
							};
						})
					);

					let best: { score: number; id: string; path: string; lockedHint: boolean } | null = null;
					for (const item of inspected) {
						if (item.status !== 'fulfilled') continue;
						if (!best || item.value.score > best.score) {
							best = item.value;
						}
					}
					if (best) {
						resolvedPath = best.path;
						resolvedId = best.id;
						resolvedLocked = best.lockedHint;
					}
				}
			} catch {
				// logind unavailable
			}
		} else if (resolvedPath && this.#started && this.#runSeq === seq) {
			try {
				const props = await callDbusMethod<Record<string, any>>({
					bus: 'system',
					name: LOGIN1_NAME,
					path: resolvedPath,
					iface: 'org.freedesktop.DBus.Properties',
					method: 'GetAll',
					signature: '(s)',
					args: [LOGIN1_SESSION_IFACE],
					timeoutMs: 2000,
					cancellable: this.#cancellable
				});
				if (props?.Id && !resolvedId) resolvedId = String(props.Id);
				resolvedLocked = Boolean(props?.LockedHint);
			} catch {
				// keep path without props
			}
		}

		if (!this.#started || this.#runSeq !== seq || !resolvedPath) return;

		this.#sessionPath = resolvedPath;
		this.sessionId = resolvedId;
		this.#applyLockedState(resolvedLocked, resolvedLocked);

		this.#sessionProxy?.destroy();
		this.#sessionProxy = createDbusProxy({
			bus: 'system',
			name: LOGIN1_NAME,
			path: resolvedPath,
			iface: LOGIN1_SESSION_IFACE
		});

		this.#sessionProxy.onSignal('Lock', () => {
			if (!this.#started || this.#runSeq !== seq) return;
			this.#dispatchLockSignal();
		});

		this.#sessionProxy.onSignal('Unlock', () => {
			if (!this.#started || this.#runSeq !== seq) return;
			for (const cb of [...this.#unlockRequestListeners]) {
				try {
					cb();
				} catch {
					// ignore
				}
			}
			this.#ctx.emit('session:unlock-request', { timestamp: Date.now() });
		});

		this.#sessionProxy.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('LockedHint' in changed) {
				this.#applyLockedState(Boolean(changed.LockedHint));
			}
		});
	}

	#dispatchLockSignal(): void {
		let handled = false;
		for (const cb of [...this.#lockRequestListeners]) {
			handled = true;
			try {
				cb();
			} catch {
				// ignore
			}
		}
		this.#ctx.emit('session:lock-request', { timestamp: Date.now() });
		if (!handled && this.#cfg.fallbackLocker) {
			void this.#invokeFallbackLocker();
		}
	}

	#dispatchLockRequest(): void {
		if (this.#lockRequestListeners.size > 0) {
			this.#dispatchLockSignal();
			return;
		}
		this.#ctx.emit('session:lock-request', { timestamp: Date.now() });
		void this.#invokeLogin1SessionLock();
	}

	async #invokeLogin1SessionLock(): Promise<void> {
		const paths = this.#sessionPath
			? [this.#sessionPath, '/org/freedesktop/login1/session/auto']
			: ['/org/freedesktop/login1/session/auto'];

		for (const path of paths) {
			try {
				await callDbusMethod({
					bus: 'system',
					name: LOGIN1_NAME,
					path,
					iface: LOGIN1_SESSION_IFACE,
					method: 'Lock',
					timeoutMs: 2500,
					cancellable: this.#cancellable
				});
				return;
			} catch {
				// Try fallback path
			}
		}

		if (this.#cfg.fallbackLocker) {
			await this.#invokeFallbackLocker();
		}
	}

	#setupUpowerTelemetry(seq: number): void {
		this.#upowerProxy = createDbusProxy({
			bus: 'system',
			name: 'org.freedesktop.UPower',
			path: '/org/freedesktop/UPower',
			iface: 'org.freedesktop.UPower'
		});

		const applyOnBattery = (next: boolean, emitEvent: boolean) => {
			if (this.onBattery === next) return;
			this.onBattery = next;
			if (emitEvent) {
				this.#ctx.emit('session:power-source', { onBattery: next });
			}
			// Re-evaluate AC vs Battery idle timeout profile whenever power source changes
			// (including when initial async UPower hydration resolves OnBattery=true after shell-idle launched!)
			if (this.#started && this.#runSeq === seq && (this.#idleProc || this.#activeIdleKey)) {
				const nextKey = this.#idleTimeoutsKey(this.#resolveIdleTimeouts());
				if (nextKey !== this.#activeIdleKey) {
					this.#idleBackoffMs = IDLE_INITIAL_BACKOFF_MS;
					this.#idleRestartCount = 0;
					this.#startIdleDaemon(seq);
				}
			}
		};

		this.#upowerProxy.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('OnBattery' in changed) {
				applyOnBattery(Boolean(changed.OnBattery), true);
			}
		});

		void this.#upowerProxy
			.get<boolean>('OnBattery', this.#cancellable)
			.then((val) => {
				if (!this.#started || this.#runSeq !== seq) return;
				applyOnBattery(Boolean(val), false);
			})
			.catch(() => {
				// UPower unavailable
			});
	}

	#setupPowerProfilesTelemetry(seq: number): void {
		const bindProxy = (name: string, path: string, iface: string): Promise<boolean> => {
			const proxy = createDbusProxy({ bus: 'system', name, path, iface });
			return proxy
				.get<string>('ActiveProfile', this.#cancellable)
				.then((profile) => {
					if (!this.#started || this.#runSeq !== seq) {
						proxy.destroy();
						return false;
					}
					this.#powerProfilesProxy?.destroy();
					this.#powerProfilesProxy = proxy;
					this.powerSaver = String(profile) === 'power-saver';
					proxy.onPropertiesChanged((changed) => {
						if (!this.#started || this.#runSeq !== seq) return;
						if ('ActiveProfile' in changed) {
							const next = String(changed.ActiveProfile) === 'power-saver';
							if (this.powerSaver !== next) {
								this.powerSaver = next;
								this.#ctx.emit('session:power-saver', {
									powerSaver: next,
									profile: String(changed.ActiveProfile)
								});
							}
						}
					});
					return true;
				})
				.catch(() => {
					proxy.destroy();
					return false;
				});
		};

		void bindProxy(
			'org.freedesktop.UPower.PowerProfiles',
			'/org/freedesktop/UPower/PowerProfiles',
			'org.freedesktop.UPower.PowerProfiles'
		).then((ok) => {
			if (ok || !this.#started || this.#runSeq !== seq) return;
			void bindProxy(
				'net.hadess.PowerProfiles',
				'/net/hadess/PowerProfiles',
				'net.hadess.PowerProfiles'
			);
		});
	}

	#setupMemoryMonitor(): void {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.MemoryMonitor?.dup_default) return;
		try {
			const mon = Gio.MemoryMonitor.dup_default();
			if (!mon || typeof mon.connect !== 'function') return;
			this.#memMonitor = mon;
			this.#memMonitorSignalId = mon.connect(
				'low-memory-warning',
				(_m: any, warningLevel: number) => {
					if (!this.#started) return;
					const levelNum = Number(warningLevel ?? 50);
					const next: MemoryPressure = levelNum >= 200 ? 'critical' : 'warning';
					this.#lastMemWarningAt = Date.now();
					this.memoryPressure = next;
					this.#ctx.emit('memory-pressure', {
						level: next,
						warningLevel: levelNum,
						source: 'gio-memory-monitor'
					});
				}
			);
		} catch {
			// MemoryMonitor unavailable
		}
	}

	#teardownMemoryMonitor(): void {
		if (this.#memMonitor && this.#memMonitorSignalId !== null) {
			try {
				this.#memMonitor.disconnect?.(this.#memMonitorSignalId);
			} catch {
				// ignore
			}
		}
		this.#memMonitor = null;
		this.#memMonitorSignalId = null;
	}

	#startTelemetryTimer(seq: number): void {
		this.#stopTelemetryTimer();
		const intervalSec = Math.max(10, Math.round(this.#cfg.thermalIntervalSec ?? 30));

		// Initial async sample
		void this.#sampleThermalAndPsi(seq);

		const GLib = getGI('GLib', '2.0');
		if (typeof GLib?.timeout_add_seconds === 'function') {
			this.#telemetrySourceId = GLib.timeout_add_seconds(
				GLib.PRIORITY_DEFAULT_IDLE ?? 200,
				intervalSec,
				() => {
					if (!this.#started || this.#runSeq !== seq) {
						this.#telemetrySourceId = null;
						return GLib.SOURCE_REMOVE ?? false;
					}
					if (!this.dpmsOff && !this.locked) {
						void this.#sampleThermalAndPsi(seq);
					}
					return GLib.SOURCE_CONTINUE ?? true;
				}
			);
		} else {
			this.#telemetryFallbackTimer = setInterval(() => {
				if (!this.#started || this.#runSeq !== seq) return;
				if (!this.dpmsOff && !this.locked) {
					void this.#sampleThermalAndPsi(seq);
				}
			}, intervalSec * 1000);
		}
	}

	#stopTelemetryTimer(): void {
		removeGlibSource(this.#telemetrySourceId);
		this.#telemetrySourceId = null;
		if (this.#telemetryFallbackTimer !== null) {
			clearInterval(this.#telemetryFallbackTimer);
			this.#telemetryFallbackTimer = null;
		}
		this.#thermalZonePaths = null;
	}

	async #sampleThermalAndPsi(seq: number): Promise<void> {
		if (this.#telemetryInFlight) return;
		this.#telemetryInFlight = true;
		try {
			// 1. Read cached /sys/class/thermal/thermal_zone*/temp paths asynchronously
			if (this.#thermalZonePaths === null) {
				const entries = await listDirectoryEntriesAsync('/sys/class/thermal');
				if (!this.#started || this.#runSeq !== seq) return;
				this.#thermalZonePaths = entries
					.filter((e) => e.startsWith('thermal_zone'))
					.map((z) => `/sys/class/thermal/${z}/temp`);
			}

			const zones = this.#thermalZonePaths;
			if (zones.length > 0) {
				const temps = await Promise.all(
					zones.map((p) => readFileTextAsync(p, this.#cancellable))
				);
				if (!this.#started || this.#runSeq !== seq) return;

				let maxC = -Infinity;
				for (const raw of temps) {
					if (!raw) continue;
					const mC = Number(raw.trim());
					if (!Number.isFinite(mC) || mC <= 0 || mC > 150_000) continue;
					const c = mC / 1000;
					if (c > maxC) maxC = c;
				}

				if (Number.isFinite(maxC)) {
					const nextThermal: ThermalState =
						maxC >= 95
							? 'critical'
							: maxC >= 85
								? 'serious'
								: maxC >= 72
									? 'fair'
									: 'nominal';
					if (nextThermal !== this.thermalState) {
						this.thermalState = nextThermal;
						this.#ctx.emit('session:thermal', {
							state: nextThermal,
							maxCelsius: Math.round(maxC)
						});
					}
				}
			}

			// 2. Optional /proc/pressure/memory PSI check (also allows graceful recovery to 'normal')
			const psiRaw = await readFileTextAsync('/proc/pressure/memory', this.#cancellable);
			if (!this.#started || this.#runSeq !== seq) return;
			if (psiRaw) {
				const { some, full } = parsePsiAvg10(psiRaw);
				let nextMem: MemoryPressure = 'normal';
				if (some >= 40 || full >= 15) {
					nextMem = 'critical';
				} else if (some >= 15 || full >= 5) {
					nextMem = 'warning';
				} else if (Date.now() - this.#lastMemWarningAt < 60_000 && this.memoryPressure !== 'normal') {
					// Hold recent Gio.MemoryMonitor warning for 60s before relaxing to normal
					nextMem = this.memoryPressure;
				}

				if (nextMem !== this.memoryPressure) {
					this.memoryPressure = nextMem;
					this.#ctx.emit('memory-pressure', {
						level: nextMem,
						psiSomeAvg10: some,
						psiFullAvg10: full,
						source: 'psi'
					});
				}
			}
		} finally {
			this.#telemetryInFlight = false;
		}
	}

	#resolveIdleTimeouts(): IdleProfileTimeouts {
		const base = this.onBattery ? DEFAULT_BATTERY_TIMEOUTS : DEFAULT_AC_TIMEOUTS;
		const profileOverride = this.onBattery ? this.#cfg.battery : this.#cfg.ac;
		return {
			dimTimeoutSec: Math.max(
				0,
				Math.round(profileOverride?.dimTimeoutSec ?? this.#cfg.dimTimeoutSec ?? base.dimTimeoutSec)
			),
			lockTimeoutSec: Math.max(
				0,
				Math.round(profileOverride?.lockTimeoutSec ?? this.#cfg.lockTimeoutSec ?? base.lockTimeoutSec)
			),
			dpmsTimeoutSec: Math.max(
				0,
				Math.round(profileOverride?.dpmsTimeoutSec ?? this.#cfg.dpmsTimeoutSec ?? base.dpmsTimeoutSec)
			),
			suspendTimeoutSec: Math.max(
				0,
				Math.round(
					profileOverride?.suspendTimeoutSec ?? this.#cfg.suspendTimeoutSec ?? base.suspendTimeoutSec
				)
			)
		};
	}

	#idleTimeoutsKey(t: IdleProfileTimeouts): string {
		return `${t.dimTimeoutSec}:${t.lockTimeoutSec}:${t.dpmsTimeoutSec}:${t.suspendTimeoutSec}`;
	}

	#clearIdleRestartTimer(): void {
		removeGlibSource(this.#idleRestartSourceId);
		this.#idleRestartSourceId = null;
		if (this.#idleRestartFallbackTimer !== null) {
			clearTimeout(this.#idleRestartFallbackTimer);
			this.#idleRestartFallbackTimer = null;
		}
	}

	#scheduleIdleRestart(seq: number): void {
		if (!this.#started || this.#runSeq !== seq || this.#cfg.idleEnabled === false) return;
		this.#clearIdleRestartTimer();

		const uptimeMs = this.#idleStartedAt > 0 ? Date.now() - this.#idleStartedAt : 0;
		if (uptimeMs >= IDLE_HEALTHY_UPTIME_MS) {
			this.#idleBackoffMs = IDLE_INITIAL_BACKOFF_MS;
			this.#idleRestartCount = 0;
		}

		if (this.#idleRestartCount >= IDLE_MAX_RAPID_RESTARTS) {
			return;
		}

		const delayMs = this.#idleBackoffMs;
		this.#idleRestartCount += 1;
		this.#idleBackoffMs = Math.min(IDLE_MAX_BACKOFF_MS, this.#idleBackoffMs * 2);

		const restart = () => {
			this.#idleRestartSourceId = null;
			this.#idleRestartFallbackTimer = null;
			if (!this.#started || this.#runSeq !== seq || this.#idleProc) return;
			this.#startIdleDaemon(seq);
		};

		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			this.#idleRestartSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, delayMs, () => {
				restart();
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			this.#idleRestartFallbackTimer = setTimeout(restart, delayMs);
		}
	}

	#startIdleDaemon(seq: number): void {
		this.#stopIdleDaemon();
		if (this.#cfg.idleEnabled === false) return;

		const t = this.#resolveIdleTimeouts();
		if (
			t.dimTimeoutSec <= 0 &&
			t.lockTimeoutSec <= 0 &&
			t.dpmsTimeoutSec <= 0 &&
			t.suspendTimeoutSec <= 0
		) {
			this.#activeIdleKey = '';
			return;
		}

		const bin = findNativeBinary('shell-idle');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!bin || !Gio?.SubprocessLauncher || !Gio?.DataInputStream) return;

		const argv = [bin];
		if (t.dimTimeoutSec > 0) argv.push(`--dim=${t.dimTimeoutSec}`);
		if (t.lockTimeoutSec > 0) argv.push(`--lock=${t.lockTimeoutSec}`);
		if (t.dpmsTimeoutSec > 0) argv.push(`--dpms=${t.dpmsTimeoutSec}`);
		if (t.suspendTimeoutSec > 0) argv.push(`--suspend=${t.suspendTimeoutSec}`);

		try {
			// Pass STDIN_PIPE so shell-idle exits cleanly on POLLHUP if parent terminates
			const launcher = createCleanLauncher(
				Gio,
				GLib,
				Gio.SubprocessFlags.STDIN_PIPE |
					Gio.SubprocessFlags.STDOUT_PIPE |
					Gio.SubprocessFlags.STDERR_SILENCE
			);
			const proc = launcher.spawnv(argv);
			const cancellable = new Gio.Cancellable();
			const stdout = new Gio.DataInputStream({
				base_stream: proc.get_stdout_pipe(),
				close_base_stream: true
			});

			this.#idleProc = proc;
			this.#idleStdin = proc.get_stdin_pipe();
			this.#idleStdout = stdout;
			this.#idleCancellable = cancellable;
			this.#idleStartedAt = Date.now();
			this.#activeIdleKey = this.#idleTimeoutsKey(t);

			proc.wait_async?.(null, () => {
				const unexpected = this.#idleProc === proc;
				if (unexpected) {
					this.#idleProc = null;
					try {
						this.#idleCancellable?.cancel?.();
					} catch {
						// ignore
					}
					this.#idleCancellable = null;
					closeStreamSafe(this.#idleStdin);
					this.#idleStdin = null;
					closeStreamSafe(this.#idleStdout);
					this.#idleStdout = null;
				}
				removeGlibSource(this.#idleKillSourceId);
				this.#idleKillSourceId = null;
				if (this.#idleKillFallbackTimer !== null) {
					clearTimeout(this.#idleKillFallbackTimer);
					this.#idleKillFallbackTimer = null;
				}
				if (unexpected && this.#started && this.#runSeq === seq) {
					this.#scheduleIdleRestart(seq);
				}
			});

			const readNext = () => {
				if (this.#idleProc !== proc || !this.#started || this.#runSeq !== seq) return;
				stdout.read_line_async(
					GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
					cancellable,
					(_s: any, res: any) => {
						if (this.#idleProc !== proc || !this.#started || this.#runSeq !== seq) return;
						try {
							const [line] = stdout.read_line_finish_utf8(res);
							if (line === null) {
								return;
							}
							const trimmed = line.trim();
							if (trimmed) {
								try {
									this.#handleIdleEvent(JSON.parse(trimmed));
								} catch {
									// ignore malformed line
								}
							}
							readNext();
						} catch {
							// Cancelled or EOF; wait_async handles exit & backoff restart
						}
					}
				);
			};
			readNext();
		} catch {
			this.#stopIdleDaemon();
			if (this.#started && this.#runSeq === seq) {
				this.#scheduleIdleRestart(seq);
			}
		}
	}

	#handleIdleEvent(ev: { event?: string; stage?: string }): void {
		if (!ev?.event || !this.#started) return;

		if (ev.event === 'resumed') {
			if (this.dpmsOff) {
				this.dpmsOff = false;
				this.#ctx.useOptional<CompositorContract>('compositor')?.setOutputsPower(true).catch(() => {});
			}
			this.#ctx.emit('session:idle-resumed', { stage: ev.stage ?? 'active' });
			return;
		}

		if (ev.event !== 'idle') return;
		if (this.idleInhibited) return;

		const stage = ev.stage ?? '';
		this.#ctx.emit('session:idle-stage', { stage });

		if (stage === 'lock') {
			if (!this.locked) {
				this.#dispatchLockRequest();
			}
		} else if (stage === 'dpms') {
			this.dpmsOff = true;
			this.#ctx.useOptional<CompositorContract>('compositor')?.setOutputsPower(false).catch(() => {});
		} else if (stage === 'suspend') {
			void this.suspend().catch(() => {});
		}
	}

	#stopIdleDaemon(): void {
		this.#clearIdleRestartTimer();
		this.#activeIdleKey = '';

		removeGlibSource(this.#idleKillSourceId);
		this.#idleKillSourceId = null;
		if (this.#idleKillFallbackTimer !== null) {
			clearTimeout(this.#idleKillFallbackTimer);
			this.#idleKillFallbackTimer = null;
		}

		try {
			this.#idleCancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#idleCancellable = null;

		closeStreamSafe(this.#idleStdin);
		this.#idleStdin = null;

		closeStreamSafe(this.#idleStdout);
		this.#idleStdout = null;

		const proc = this.#idleProc;
		this.#idleProc = null;
		if (!proc) return;

		let sentTerm = false;
		if (typeof proc.send_signal === 'function') {
			try {
				proc.send_signal(15);
				sentTerm = true;
			} catch {
				sentTerm = false;
			}
		}

		if (sentTerm) {
			const GLib = getGI('GLib', '2.0');
			const escalate = () => {
				this.#idleKillSourceId = null;
				this.#idleKillFallbackTimer = null;
				try {
					if (!proc.get_if_exited?.() && !proc.get_if_signaled?.()) {
						proc.force_exit?.();
					}
				} catch {
					// ignore
				}
			};
			if (GLib?.timeout_add) {
				this.#idleKillSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, 500, () => {
					escalate();
					return GLib.SOURCE_REMOVE ?? false;
				});
			} else {
				this.#idleKillFallbackTimer = setTimeout(escalate, 500);
			}
		} else {
			try {
				proc.force_exit?.();
			} catch {
				// ignore
			}
		}
	}
}

async function probeLogin1Owned(): Promise<boolean> {
	try {
		const owned = await callDbusMethod<boolean>({
			bus: 'system',
			name: 'org.freedesktop.DBus',
			path: '/org/freedesktop/DBus',
			iface: 'org.freedesktop.DBus',
			method: 'NameHasOwner',
			signature: '(s)',
			args: [LOGIN1_NAME],
			timeoutMs: 1500
		});
		return Boolean(owned);
	} catch {
		return false;
	}
}

export const logindIdleModule: ModuleBehavior = {
	probe: probeLogin1Owned,
	settings: defineSettings({
		moduleId: 'logind-idle',
		page: 'hardware/power',
		groups: [
			{
				id: 'idle-timers',
				page: 'hardware/power',
				title: 'Idle Timers & Suspend',
				order: 10,
				fields: [
					owned.slider('dimTimeout', 300, {
						label: 'Dim Screen After',
						description: 'Idle seconds before dimming display backlight (0 to disable)',
						icon: 'brightness_low',
						min: 0,
						max: 1800,
						step: 30,
						unit: 's',
						keywords: ['idle', 'dim', 'brightness', 'timeout', 'power']
					}),
					owned.slider('lockTimeout', 600, {
						label: 'Lock Screen After',
						description: 'Idle seconds before engaging the session lock screen (0 to disable)',
						icon: 'lock_clock',
						min: 0,
						max: 3600,
						step: 30,
						unit: 's',
						keywords: ['idle', 'lock', 'timeout', 'security', 'power']
					}),
					owned.slider('dpmsTimeout', 900, {
						label: 'Turn Off Displays After',
						description: 'Idle seconds before powering off monitors via DPMS (0 to disable)',
						icon: 'monitor',
						min: 0,
						max: 3600,
						step: 30,
						unit: 's',
						keywords: ['idle', 'dpms', 'screen off', 'monitor', 'power']
					}),
					owned.slider('suspendTimeout', 0, {
						label: 'Suspend After',
						description: 'Idle seconds before suspending the system (0 to disable)',
						icon: 'bedtime',
						min: 0,
						max: 7200,
						step: 60,
						unit: 's',
						keywords: ['idle', 'suspend', 'sleep', 'timeout', 'power']
					}),
					owned.toggle('lockBeforeSuspend', true, {
						label: 'Lock Before Suspend',
						description: 'Engage the lock screen before the system enters sleep',
						icon: 'shield_lock',
						keywords: ['lock', 'suspend', 'sleep', 'security', 'power']
					})
				]
			}
		]
	}),
	async start(ctx: ModuleContext) {
		const instance = new LogindIdleSessionProvider(ctx);
		await instance.start();
		ctx.provide<SessionContract>('session', instance);
		return () => instance.stop();
	}
};

export default logindIdleModule;
