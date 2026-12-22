/**
 * Optional Session, Sleep-Inhibit, Idle & System Telemetry Provider (`logind-idle`).
 *
 * Implements {@link SessionContract}:
 * - 100% async `org.freedesktop.login1` D-Bus (ZERO `call_sync` on the main thread).
 * - Direct Unix FD `Inhibit("sleep", ..., "delay")` & `Inhibit("idle", ..., "block")`
 *   via `call_with_unix_fd_list` (ZERO `systemd-inhibit`, `systemctl`, or `loginctl` forks).
 * - Hardened `dist/native/idle` Wayland `ext-idle-notify-v1` monitor with dim/lock/dpms/suspend stages.
 * - 0 Hz event-driven `UPower` (`OnBattery`), `PowerProfiles` (`power-saver`), and
 *   `Gio.MemoryMonitor` (`low-memory-warning`) + paused-when-idle 30s thermal/PSI checks.
 * - Live settings reactivity (`host:setting-changed` & `host:config-applied`) with debounced daemon restarts.
 * - ZERO import-time or constructor side effects; all resources start in `start()` and release in `stop()`.
 */

import type { MemoryPressure, SessionContract, ThermalState } from './types.ts';
import {
	acquireUnixFdCall,
	call,
	createDbusClient,
	getAllProps,
	t,
	type DbusClient,
	type UnixFdHandle
} from '#sys/dbus';
import { env, getAppId, inhibit, memoryPressure, paths } from '#sys/desktop';
import { listDir, readText } from '#sys/fs';
import { exec } from '#sys/process';
import { SignalScope } from '#ui/surface';
import {
	defineSettings,
	owned,
	type EventHandle,
	type ModuleBehavior,
	type ModuleContext,
	type Unsubscribe
} from '#host';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from '#host/native';

interface IdleProfileTimeouts {
	dimTimeoutSec: number;
	lockTimeoutSec: number;
	dpmsTimeoutSec: number;
	suspendTimeoutSec: number;
}

interface SessionProviderConfig {
	lockBeforeSuspend?: boolean;
	idleEnabled?: boolean;
	dimPercent?: number;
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
		dimPercent: readNumOpt(raw, 'dimPercent', 'dim-percent'),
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
const IDLE_CONFIG_DEBOUNCE_MS = 250;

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

function withTimeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	if (!parent || typeof AbortSignal.any !== 'function') {
		return parent ?? timeoutSig;
	}
	return AbortSignal.any([parent, timeoutSig]);
}

async function readFileTextAsync(filePath: string, signal?: AbortSignal): Promise<string | null> {
	if (signal?.aborted) return null;
	try {
		return await readText(filePath, signal ? { signal } : undefined);
	} catch {
		return null;
	}
}

function splitShellCommand(command: string): string[] {
	const args: string[] = [];
	let cur = '';
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let hasToken = false;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i]!;
		if (escaped) {
			cur += ch;
			escaped = false;
			hasToken = true;
			continue;
		}
		if (ch === '\\' && !inSingle) {
			escaped = true;
			hasToken = true;
			continue;
		}
		if (ch === "'" && !inDouble) {
			inSingle = !inSingle;
			hasToken = true;
			continue;
		}
		if (ch === '"' && !inSingle) {
			inDouble = !inDouble;
			hasToken = true;
			continue;
		}
		if (!inSingle && !inDouble && /\s/.test(ch)) {
			if (hasToken) {
				args.push(cur);
				cur = '';
				hasToken = false;
			}
			continue;
		}
		cur += ch;
		hasToken = true;
	}
	if (hasToken) args.push(cur);
	return args;
}

async function execCommandAsync(command: string | readonly string[]): Promise<string> {
	const argv = typeof command === 'string' ? splitShellCommand(command) : [...command];
	if (argv.length === 0) throw new Error('Empty command');
	const res = await exec(argv);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

async function getCurrentUidAsync(signal?: AbortSignal): Promise<number> {
	const status = await readFileTextAsync('/proc/self/status', signal);
	if (status) {
		const match = status.match(/^Uid:\s+(\d+)/m);
		if (match) {
			const uid = Number(match[1]);
			if (Number.isFinite(uid) && uid >= 0) return uid;
		}
	}
	try {
		if (typeof process !== 'undefined' && typeof process.getuid === 'function') {
			const uid = process.getuid();
			if (typeof uid === 'number' && uid >= 0) return uid;
		}
	} catch {
		// fall through
	}
	const runtimeMatch = paths.runtime().match(/\/run\/user\/(\d+)/);
	if (runtimeMatch) {
		const uid = Number(runtimeMatch[1]);
		if (Number.isFinite(uid) && uid >= 0) return uid;
	}
	return 1000;
}

function closeStreamSafe(stream: UnixFdHandle | null): void {
	stream?.close?.();
}

async function acquireLogin1InhibitorAsync(
	what: string,
	who: string,
	why: string,
	mode: 'delay' | 'block',
	signal?: AbortSignal
): Promise<UnixFdHandle | null> {
	return acquireUnixFdCall({
		bus: 'system',
		name: LOGIN1_NAME,
		path: LOGIN1_MANAGER_PATH,
		iface: LOGIN1_MANAGER_IFACE,
		method: 'Inhibit',
		args: [what, who, why, mode],
		codecs: [t.str, t.str, t.str, t.str],
		timeoutMs: 5000,
		signal
	});
}

async function listDirectoryEntriesAsync(dirPath: string, signal?: AbortSignal): Promise<string[]> {
	if (signal?.aborted) return [];
	try {
		const entries = await listDir(dirPath, signal ? { signal } : undefined);
		return entries.map((e) => e.name);
	} catch {
		return [];
	}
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
	#cfg: SessionProviderConfig;

	#started = false;
	#runSeq = 0;
	#scope = new SignalScope();
	#abortController: AbortController | null = null;
	#sessionPath: string | null = null;

	#managerClient: DbusClient | null = null;
	#sessionClient: DbusClient | null = null;
	#upowerClient: DbusClient | null = null;
	#powerProfilesClient: DbusClient | null = null;

	#sleepFdStream: any = null;
	#sleepInhibitAbort: AbortController | null = null;
	#sleepInhibitSeq = 0;
	#sleepReleaseCancel: (() => void) | null = null;

	#idleFdStream: any = null;
	#unsubDesktopInhibit: (() => void) | null = null;
	#idleInhibitAbort: AbortController | null = null;
	#manualIdleInhibit = false;
	#manualIdleInhibitReason = 'User enabled idle inhibitor';
	#currentInhibitReason: string | null = null;
	#externalIdleInhibits = new Set<EventHandle<Record<string, unknown>>>();

	#idleDaemon: NdjsonDaemonHandle | null = null;
	#idleConfigDebounceCancel: (() => void) | null = null;
	#activeIdleKey = '';

	#lastMemWarningAt = 0;

	#telemetryTimerCancel: (() => void) | null = null;
	#activeTelemetryIntervalSec = 0;
	#telemetryInFlight = false;
	#telemetryHostSupported = true;
	#thermalZonePaths: string[] | null = null;

	readonly #prepareForSleepListeners = new Set<() => Promise<void> | void>();
	readonly #resumeListeners = new Set<() => void>();
	readonly #lockRequestListeners = new Set<() => void>();
	readonly #unlockRequestListeners = new Set<() => void>();

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#cfg = normalizeSessionConfig(ctx.config);
	}

	get #signal(): AbortSignal | undefined {
		return this.#abortController?.signal;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		this.#scope.dispose();
		this.#scope = new SignalScope();
		this.#cfg = normalizeSessionConfig(this.#ctx.config);

		this.#abortController = new AbortController();

		const isLockProcess = this.#isLockProcess();
		this.#setupLogindManager(seq);

		this.#scope.add(
			this.#ctx.on('host:setting-changed', (ev) => {
				if (ev?.moduleId === 'logind-idle' || ev?.moduleId === this.#ctx.id) {
					this.#handleConfigChanged(seq);
				}
			})
		);
		this.#scope.add(
			this.#ctx.on('host:config-applied', () => {
				this.#handleConfigChanged(seq);
			})
		);

		if (!isLockProcess) {
			const handleBusLockRequest = () => {
				if (this.#started && this.#runSeq === seq) {
					this.#dispatchLockRequest();
				}
			};
			this.#scope.add(this.#ctx.on('lock:request', handleBusLockRequest));
			this.#scope.add(this.#ctx.on('lock:engage', handleBusLockRequest));
			this.#scope.add(this.#ctx.on('lock:lock', handleBusLockRequest));
			this.#scope.add(this.#ctx.on('shell:lock', handleBusLockRequest));

			this.#scope.add(
				this.#ctx.on('idle-inhibit', (_data, ev) => {
					if (!this.#started || this.#runSeq !== seq || ev.disposed || ev.cancelled) return;
					this.#externalIdleInhibits.add(ev);
					void this.#reconcileIdleInhibit();
					const offUpdate = ev.onUpdate(() => {
						if (this.#started && this.#runSeq === seq && this.#externalIdleInhibits.has(ev)) {
							void this.#reconcileIdleInhibit();
						}
					});
					const offDispose = ev.onDispose(() => {
						offUpdate();
						if (this.#externalIdleInhibits.delete(ev) && this.#started && this.#runSeq === seq) {
							void this.#reconcileIdleInhibit();
						}
					});
					this.#scope.add(offUpdate);
					this.#scope.add(offDispose);
				})
			);

			this.#setupUpowerTelemetry(seq);
			this.#setupPowerProfilesTelemetry(seq);
			this.#setupMemoryMonitor();
			this.#telemetryHostSupported = true;
			this.#reconcileTelemetryTimer(seq, true);
		}

		await Promise.allSettled([
			this.#discoverSession(seq),
			this.#acquireSleepInhibitor(seq)
		]);

		if (!this.#started || this.#runSeq !== seq) return;
		if (!isLockProcess) {
			this.#reconcileTelemetryTimer(seq, false);
			this.#reconcileIdleDaemon(seq);
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		this.#abortController?.abort();
		this.#abortController = null;

		this.#idleInhibitAbort?.abort();
		this.#idleInhibitAbort = null;

		this.#sleepInhibitAbort?.abort();
		this.#sleepInhibitAbort = null;

		this.#clearSleepReleaseTimer();
		this.#closeSleepInhibitor();
		this.#closeIdleInhibitor();
		this.#stopIdleDaemon();
		this.#stopTelemetryTimer();

		this.#scope.dispose();
		this.#idleConfigDebounceCancel = null;

		this.#sessionClient?.dispose();
		this.#sessionClient = null;
		this.#managerClient?.dispose();
		this.#managerClient = null;
		this.#upowerClient?.dispose();
		this.#upowerClient = null;
		this.#powerProfilesClient?.dispose();
		this.#powerProfilesClient = null;

		this.#externalIdleInhibits.clear();
		this.#manualIdleInhibit = false;
		this.#currentInhibitReason = null;

		this.#prepareForSleepListeners.clear();
		this.#resumeListeners.clear();
		this.#lockRequestListeners.clear();
		this.#unlockRequestListeners.clear();
		this.#sessionPath = null;
		this.idleInhibited = false;
		this.dpmsOff = false;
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

		const candidatePaths = this.#sessionPath
			? [this.#sessionPath, '/org/freedesktop/login1/session/auto']
			: ['/org/freedesktop/login1/session/auto'];

		for (const path of candidatePaths) {
			try {
				await call(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path,
						iface: LOGIN1_SESSION_IFACE
					},
					'SetLockedHint',
					[next],
					[t.bool],
					withTimeoutSignal(this.#signal, 2000)
				);
				return;
			} catch {
				// Try fallback session path
			}
		}
	}

	async setIdleInhibit(enabled: boolean, reason = 'User enabled idle inhibitor'): Promise<void> {
		this.#manualIdleInhibit = Boolean(enabled);
		this.#manualIdleInhibitReason = reason.trim() || 'User enabled idle inhibitor';
		await this.#reconcileIdleInhibit();
	}

	async #reconcileIdleInhibit(): Promise<void> {
		if (!this.#started) {
			this.#idleInhibitAbort?.abort();
			this.#idleInhibitAbort = null;
			this.#closeIdleInhibitor();
			this.#currentInhibitReason = null;
			this.idleInhibited = false;
			return;
		}

		const shouldInhibit = this.#manualIdleInhibit || this.#externalIdleInhibits.size > 0;
		if (!shouldInhibit) {
			this.#idleInhibitAbort?.abort();
			this.#idleInhibitAbort = null;
			const wasInhibited = this.idleInhibited;
			this.#closeIdleInhibitor();
			this.#currentInhibitReason = null;
			this.idleInhibited = false;
			if (wasInhibited) {
				this.#ctx.emit('session:idle-inhibit', { enabled: false });
			}
			return;
		}

		let effectiveReason = this.#manualIdleInhibitReason;
		if (!this.#manualIdleInhibit) {
			const first = this.#externalIdleInhibits.values().next().value;
			const extReason = first?.data?.reason ?? first?.data?.label;
			if (typeof extReason === 'string' && extReason.trim()) {
				effectiveReason = extReason.trim();
			} else {
				effectiveReason = 'Active shell task';
			}
		}

		// Avoid tearing down and re-acquiring active inhibitors if reason and state haven't changed
		if (
			this.idleInhibited &&
			this.#currentInhibitReason === effectiveReason &&
			(this.#idleFdStream || this.#idleInhibitAbort || this.#unsubDesktopInhibit)
		) {
			return;
		}

		this.#idleInhibitAbort?.abort();
		this.#idleInhibitAbort = null;
		this.#closeIdleInhibitor();

		this.#currentInhibitReason = effectiveReason;
		this.idleInhibited = true;
		this.#unsubDesktopInhibit = inhibit(effectiveReason, ['idle']);
		this.#ctx.emit('session:idle-inhibit', { enabled: true, reason: effectiveReason });

		const seq = this.#runSeq;
		const ac = new AbortController();
		this.#idleInhibitAbort = ac;

		const stream = await acquireLogin1InhibitorAsync(
			'idle',
			'shell',
			effectiveReason,
			'block',
			ac.signal
		);

		if (
			!this.#started ||
			this.#runSeq !== seq ||
			!this.idleInhibited ||
			ac.signal.aborted ||
			this.#idleInhibitAbort !== ac
		) {
			closeStreamSafe(stream);
			return;
		}
		this.#idleInhibitAbort = null;
		closeStreamSafe(this.#idleFdStream);
		this.#idleFdStream = stream;
	}

	async suspend(): Promise<void> {
		await call(
			{
				bus: 'system',
				name: LOGIN1_NAME,
				path: LOGIN1_MANAGER_PATH,
				iface: LOGIN1_MANAGER_IFACE
			},
			'Suspend',
			[true],
			[t.bool],
			AbortSignal.timeout(5000)
		);
	}

	async hibernate(): Promise<void> {
		await call(
			{
				bus: 'system',
				name: LOGIN1_NAME,
				path: LOGIN1_MANAGER_PATH,
				iface: LOGIN1_MANAGER_IFACE
			},
			'Hibernate',
			[true],
			[t.bool],
			AbortSignal.timeout(5000)
		);
	}

	async reboot(): Promise<void> {
		await call(
			{
				bus: 'system',
				name: LOGIN1_NAME,
				path: LOGIN1_MANAGER_PATH,
				iface: LOGIN1_MANAGER_IFACE
			},
			'Reboot',
			[true],
			[t.bool],
			AbortSignal.timeout(5000)
		);
	}

	async powerOff(): Promise<void> {
		await call(
			{
				bus: 'system',
				name: LOGIN1_NAME,
				path: LOGIN1_MANAGER_PATH,
				iface: LOGIN1_MANAGER_IFACE
			},
			'PowerOff',
			[true],
			[t.bool],
			AbortSignal.timeout(5000)
		);
	}

	async logout(): Promise<void> {
		if (this.#sessionPath) {
			try {
				await call(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path: this.#sessionPath,
						iface: LOGIN1_SESSION_IFACE
					},
					'Terminate',
					undefined,
					undefined,
					AbortSignal.timeout(5000)
				);
				return;
			} catch {
				// fall through
			}
		}

		if (this.sessionId) {
			try {
				await call(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path: LOGIN1_MANAGER_PATH,
						iface: LOGIN1_MANAGER_IFACE
					},
					'TerminateSession',
					[this.sessionId],
					[t.str],
					AbortSignal.timeout(5000)
				);
				return;
			} catch {
				// fall through
			}
		}

		this.#ctx.emit('wm:quit', {});
	}

	#handleConfigChanged(seq: number): void {
		if (!this.#started || this.#runSeq !== seq) return;
		this.#cfg = normalizeSessionConfig(this.#ctx.config);

		if (this.#shouldAcquireSleepInhibitor()) {
			if (!this.#sleepFdStream) {
				void this.#acquireSleepInhibitor(seq);
			}
		} else {
			this.#closeSleepInhibitor();
		}

		if (this.#isLockProcess()) return;

		this.#reconcileTelemetryTimer(seq, false);

		this.#idleConfigDebounceCancel?.();
		this.#idleConfigDebounceCancel = this.#scope.timeout(IDLE_CONFIG_DEBOUNCE_MS, () => {
			this.#idleConfigDebounceCancel = null;
			if (this.#started && this.#runSeq === seq) {
				this.#reconcileIdleDaemon(seq);
			}
		});
	}

	#setupLogindManager(seq: number): void {
		this.#managerClient = createDbusClient({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE
		});

		this.#managerClient.watchSignal('PrepareForSleep', (goingToSleepRaw: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			const goingToSleep = Boolean(goingToSleepRaw);
			this.suspended = goingToSleep;

			if (goingToSleep) {
				this.#reconcileTelemetryTimer(seq, false);
				this.#ctx.emit('suspend', { timestamp: Date.now() });
				if (!this.#shouldAcquireSleepInhibitor()) {
					this.#closeSleepInhibitor();
					return;
				}
				this.#handlePrepareForSleep();
			} else {
				this.#clearSleepReleaseTimer();
				this.dpmsOff = false;
				void this.#acquireSleepInhibitor(seq);
				this.#ctx.emit('wm:outputs-power', { on: true });
				for (const cb of [...this.#resumeListeners]) {
					try {
						cb();
					} catch {
						// isolate listener errors
					}
				}
				this.#ctx.emit('resume', { timestamp: Date.now() });
				this.#reconcileTelemetryTimer(seq, true);
			}
		});
	}

	#handlePrepareForSleep(): void {
		this.#clearSleepReleaseTimer();
		let released = false;
		const releaseOnce = () => {
			if (released) return;
			released = true;
			this.#clearSleepReleaseTimer();
			this.#closeSleepInhibitor();
		};

		// Stay well under systemd-logind's default 5s InhibitDelayMaxSec
		this.#sleepReleaseCancel = this.#scope.timeout(4000, () => {
			this.#sleepReleaseCancel = null;
			releaseOnce();
		});

		const isLockProc = this.#isLockProcess();
		if (isLockProc) {
			console.info(
				`[shell:logind-idle] PrepareForSleep(true) in lock process (listeners=${this.#prepareForSleepListeners.size})`
			);
		}

		const tasks: Array<Promise<unknown>> = [];
		for (const cb of [...this.#prepareForSleepListeners]) {
			try {
				tasks.push(Promise.resolve(cb()));
			} catch {
				// isolate listener errors
			}
		}

		if (tasks.length === 0 && isLockProc) {
			this.#ctx.emit('lock:request', { source: 'prepare-for-sleep' });
			tasks.push(
				new Promise<void>((resolve) => {
					this.#scope.timeout(300, () => resolve());
				})
			);
		} else if (tasks.length === 0 && this.#cfg.fallbackLocker) {
			tasks.push(this.#invokeFallbackLocker());
		}

		Promise.allSettled(tasks).finally(() => {
			releaseOnce();
		});
	}

	async #invokeFallbackLocker(): Promise<void> {
		const cmd = this.#cfg.fallbackLocker;
		if (!cmd) return;
		if (Array.isArray(cmd) && cmd.length === 0) return;
		if (typeof cmd === 'string' && !cmd.trim()) return;
		try {
			await execCommandAsync(cmd);
		} catch {
			// fallback locker unavailable
		}
	}

	#clearSleepReleaseTimer(): void {
		this.#sleepReleaseCancel?.();
		this.#sleepReleaseCancel = null;
	}

	#isLockProcess(): boolean {
		const appId = getAppId();
		if (appId === 'dev.sauce.Lock' || appId === 'dev.shell.Lock') return true;
		try {
			const active = this.#ctx.getActiveModules();
			if (active.length === 1 && active[0]?.provides?.includes('session-lock')) return true;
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
		if (prev !== next) {
			this.#reconcileTelemetryTimer(this.#runSeq, !next);
		}
		if (prev === next && !forceEmit) return;
		this.#ctx.emit(next ? 'session:locked' : 'session:unlocked', {
			locked: next,
			source: 'logind',
			timestamp: Date.now()
		});
	}

	#closeSleepInhibitor(): void {
		this.#sleepInhibitAbort?.abort();
		this.#sleepInhibitAbort = null;
		closeStreamSafe(this.#sleepFdStream);
		this.#sleepFdStream = null;
	}

	#closeIdleInhibitor(): void {
		this.#unsubDesktopInhibit?.();
		this.#unsubDesktopInhibit = null;
		closeStreamSafe(this.#idleFdStream);
		this.#idleFdStream = null;
	}

	async #acquireSleepInhibitor(seq: number): Promise<void> {
		this.#closeSleepInhibitor();
		if (!this.#shouldAcquireSleepInhibitor()) return;

		const inhibitSeq = ++this.#sleepInhibitSeq;
		const ac = new AbortController();
		this.#sleepInhibitAbort = ac;

		const stream = await acquireLogin1InhibitorAsync(
			'sleep',
			'shell',
			'Lock screen before suspend',
			'delay',
			ac.signal
		);
		if (
			!this.#started ||
			this.#runSeq !== seq ||
			this.#sleepInhibitSeq !== inhibitSeq ||
			ac.signal.aborted ||
			!this.#shouldAcquireSleepInhibitor()
		) {
			closeStreamSafe(stream);
			return;
		}
		this.#sleepInhibitAbort = null;
		closeStreamSafe(this.#sleepFdStream);
		this.#sleepFdStream = stream;
	}

	async #discoverSession(seq: number): Promise<void> {
		let resolvedPath: string | null = null;
		let resolvedId: string | null = null;
		let resolvedLocked = false;

		// 1. Try XDG_SESSION_ID via async GetSession
		const envSessionId = env.get('XDG_SESSION_ID');
		if (typeof envSessionId === 'string' && envSessionId.trim()) {
			try {
				const path = await call<string>(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path: LOGIN1_MANAGER_PATH,
						iface: LOGIN1_MANAGER_IFACE
					},
					'GetSession',
					[envSessionId.trim()],
					[t.str],
					withTimeoutSignal(this.#signal, 2000)
				);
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
				const path = await call<string>(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path: LOGIN1_MANAGER_PATH,
						iface: LOGIN1_MANAGER_IFACE
					},
					'GetSessionByPID',
					[0],
					[t.u32],
					withTimeoutSignal(this.#signal, 2000)
				);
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
				const rows = await call<Array<[string, number, string, string, string]>>(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path: LOGIN1_MANAGER_PATH,
						iface: LOGIN1_MANAGER_IFACE
					},
					'ListSessions',
					undefined,
					undefined,
					withTimeoutSignal(this.#signal, 2500)
				);
				if (Array.isArray(rows) && this.#started && this.#runSeq === seq) {
					const uid = await getCurrentUidAsync(this.#signal);
					if (!this.#started || this.#runSeq !== seq) return;
					const mine = rows.filter(
						(r) =>
							Array.isArray(r) &&
							Number(r[1]) === uid &&
							typeof r[4] === 'string' &&
							r[4].startsWith('/')
					);
					const inspected = await Promise.allSettled(
						mine.map(async ([id, _u, _user, seat, path]) => {
							const props = await getAllProps(
								{
									bus: 'system',
									name: LOGIN1_NAME,
									path,
									iface: LOGIN1_SESSION_IFACE
								},
								withTimeoutSignal(this.#signal, 2000)
							);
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
				const props = await getAllProps(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path: resolvedPath,
						iface: LOGIN1_SESSION_IFACE
					},
					withTimeoutSignal(this.#signal, 2000)
				);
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

		this.#sessionClient?.dispose();
		this.#sessionClient = createDbusClient({
			bus: 'system',
			name: LOGIN1_NAME,
			path: resolvedPath,
			iface: LOGIN1_SESSION_IFACE
		});

		this.#sessionClient.watchSignal('Lock', () => {
			if (!this.#started || this.#runSeq !== seq) return;
			this.#dispatchLockSignal();
		});

		this.#sessionClient.watchSignal('Unlock', () => {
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

		this.#sessionClient.watchProps((changed) => {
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
		const candidatePaths = this.#sessionPath
			? [this.#sessionPath, '/org/freedesktop/login1/session/auto']
			: ['/org/freedesktop/login1/session/auto'];

		for (const path of candidatePaths) {
			try {
				await call(
					{
						bus: 'system',
						name: LOGIN1_NAME,
						path,
						iface: LOGIN1_SESSION_IFACE
					},
					'Lock',
					undefined,
					undefined,
					withTimeoutSignal(this.#signal, 2500)
				);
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
		const client = createDbusClient(
			{
				bus: 'system',
				name: 'org.freedesktop.UPower',
				path: '/org/freedesktop/UPower',
				iface: 'org.freedesktop.UPower'
			},
			{ properties: { OnBattery: { type: t.bool } } }
		);
		this.#upowerClient = client;

		const applyOnBattery = (next: boolean, emitEvent: boolean) => {
			if (this.onBattery === next) return;
			this.onBattery = next;
			if (emitEvent) {
				this.#ctx.emit('session:power-source', { onBattery: next });
			}
			// Re-evaluate AC vs Battery idle timeout profile whenever power source changes
			// (including when initial async UPower hydration resolves OnBattery=true after shell-idle launched)
			if (this.#started && this.#runSeq === seq) {
				this.#reconcileIdleDaemon(seq);
			}
		};

		client.watchProps((changed, invalidated) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('OnBattery' in changed) {
				applyOnBattery(Boolean(changed.OnBattery), true);
			} else if (invalidated.includes('OnBattery')) {
				void client
					.getProp('OnBattery', this.#signal)
					.then((val) => {
						if (this.#started && this.#runSeq === seq) {
							applyOnBattery(Boolean(val), true);
						}
					})
					.catch(() => {});
			}
		});

		void client
			.getProp('OnBattery', this.#signal)
			.then((val) => {
				if (!this.#started || this.#runSeq !== seq) return;
				applyOnBattery(Boolean(val), false);
			})
			.catch(() => {
				// UPower unavailable
			});
	}

	#setupPowerProfilesTelemetry(seq: number): void {
		const bindClient = (name: string, path: string, iface: string): Promise<boolean> => {
			const client = createDbusClient(
				{ bus: 'system', name, path, iface },
				{ properties: { ActiveProfile: { type: t.str } } }
			);
			return client
				.getProp('ActiveProfile', this.#signal)
				.then((profile) => {
					if (!this.#started || this.#runSeq !== seq) {
						client.dispose();
						return false;
					}
					this.#powerProfilesClient?.dispose();
					this.#powerProfilesClient = client;

					const emitPowerProfile = this.#ctx.register?.('toast', {
						id: 'power-profile',
						kind: 'info',
						label: 'Power Profile',
						icon: 'speed',
						durationMs: 1800,
						singleton: true
					});

					let lastProfile = '';
					const applyProfile = (rawValue: unknown, notifyToast: boolean) => {
						const raw =
							typeof rawValue === 'string'
								? rawValue.trim()
								: String(rawValue ?? '').trim();
						if (!raw) return;
						const next = raw === 'power-saver';
						if (notifyToast && raw !== lastProfile) {
							const label =
								raw === 'performance'
									? 'Performance Mode'
									: raw === 'power-saver'
										? 'Power Saver'
										: 'Balanced Mode';
							const icon =
								raw === 'performance'
									? 'rocket_launch'
									: raw === 'power-saver'
										? 'eco'
										: 'balance';
							emitPowerProfile?.({ icon, displayText: label, title: label });
						}
						lastProfile = raw;
						if (this.powerSaver !== next) {
							this.powerSaver = next;
							if (notifyToast) {
								this.#ctx.emit('session:power-saver', {
									powerSaver: next,
									profile: raw
								});
							}
						}
					};

					applyProfile(profile, false);

					client.watchProps((changed, invalidated) => {
						if (!this.#started || this.#runSeq !== seq) return;
						if ('ActiveProfile' in changed) {
							applyProfile(changed.ActiveProfile, true);
						} else if (invalidated.includes('ActiveProfile')) {
							void client
								.getProp('ActiveProfile', this.#signal)
								.then((nextVal) => {
									if (this.#started && this.#runSeq === seq && this.#powerProfilesClient === client) {
										applyProfile(nextVal, true);
									}
								})
								.catch(() => {});
						}
					});
					return true;
				})
				.catch(() => {
					client.dispose();
					return false;
				});
		};

		void bindClient(
			'org.freedesktop.UPower.PowerProfiles',
			'/org/freedesktop/UPower/PowerProfiles',
			'org.freedesktop.UPower.PowerProfiles'
		).then((ok) => {
			if (ok || !this.#started || this.#runSeq !== seq) return;
			void bindClient(
				'net.hadess.PowerProfiles',
				'/net/hadess/PowerProfiles',
				'net.hadess.PowerProfiles'
			);
		});
	}

	#setupMemoryMonitor(): void {
		this.#scope.add(
			memoryPressure.subscribe((warningLevel: number) => {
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
			})
		);
	}

	#isTelemetryPaused(): boolean {
		return this.locked || this.dpmsOff || this.suspended;
	}

	#pauseTelemetryTimer(): void {
		this.#telemetryTimerCancel?.();
		this.#telemetryTimerCancel = null;
		this.#activeTelemetryIntervalSec = 0;
	}

	#reconcileTelemetryTimer(seq = this.#runSeq, triggerImmediateSample = false): void {
		if (
			!this.#started ||
			this.#runSeq !== seq ||
			this.#isLockProcess() ||
			!this.#telemetryHostSupported ||
			this.#isTelemetryPaused()
		) {
			this.#pauseTelemetryTimer();
			return;
		}

		const nextIntervalSec = Math.max(10, Math.round(this.#cfg.thermalIntervalSec ?? 30));
		if (
			this.#telemetryTimerCancel !== null &&
			nextIntervalSec === this.#activeTelemetryIntervalSec
		) {
			if (triggerImmediateSample) {
				void this.#sampleThermalAndPsi(seq);
			}
			return;
		}

		this.#startTelemetryTimer(seq, triggerImmediateSample);
	}

	#startTelemetryTimer(seq: number, triggerImmediateSample = true): void {
		this.#pauseTelemetryTimer();
		if (
			!this.#started ||
			this.#runSeq !== seq ||
			this.#isLockProcess() ||
			!this.#telemetryHostSupported ||
			this.#isTelemetryPaused()
		) {
			return;
		}
		const intervalSec = Math.max(10, Math.round(this.#cfg.thermalIntervalSec ?? 30));
		this.#activeTelemetryIntervalSec = intervalSec;

		this.#telemetryTimerCancel = this.#scope.timeoutSeconds(intervalSec, () => {
			if (
				!this.#started ||
				this.#runSeq !== seq ||
				!this.#telemetryHostSupported ||
				this.#isTelemetryPaused()
			) {
				this.#telemetryTimerCancel = null;
				this.#activeTelemetryIntervalSec = 0;
				return false;
			}
			void this.#sampleThermalAndPsi(seq);
			return true;
		});

		if (triggerImmediateSample) {
			// Initial async sample (may disable timer if host has neither thermal zones nor PSI)
			void this.#sampleThermalAndPsi(seq);
		}
	}

	#stopTelemetryTimer(): void {
		this.#pauseTelemetryTimer();
		this.#thermalZonePaths = null;
	}

	async #sampleThermalAndPsi(seq: number): Promise<void> {
		if (this.#telemetryInFlight) return;
		this.#telemetryInFlight = true;
		try {
			// 1. Read cached /sys/class/thermal/thermal_zone*/temp paths asynchronously
			if (this.#thermalZonePaths === null) {
				const entries = await listDirectoryEntriesAsync('/sys/class/thermal', this.#signal);
				if (!this.#started || this.#runSeq !== seq) return;
				this.#thermalZonePaths = entries
					.filter((e) => e.startsWith('thermal_zone'))
					.map((z) => `/sys/class/thermal/${z}/temp`);
			}

			const zones = this.#thermalZonePaths;
			if (zones.length > 0) {
				const temps = await Promise.all(
					zones.map((p) => readFileTextAsync(p, this.#signal))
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
			const psiRaw = await readFileTextAsync('/proc/pressure/memory', this.#signal);
			if (!this.#started || this.#runSeq !== seq) return;
			if (psiRaw !== null && psiRaw !== undefined) {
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
			} else if (zones.length === 0) {
				// Neither sysfs thermal zones nor kernel PSI is available on this host -> 0 Hz
				this.#telemetryHostSupported = false;
				this.#stopTelemetryTimer();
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

	#reconcileIdleDaemon(seq: number): void {
		if (!this.#started || this.#runSeq !== seq) return;
		if (this.#cfg.idleEnabled === false) {
			this.#stopIdleDaemon();
			return;
		}
		const t = this.#resolveIdleTimeouts();
		if (
			t.dimTimeoutSec <= 0 &&
			t.lockTimeoutSec <= 0 &&
			t.dpmsTimeoutSec <= 0 &&
			t.suspendTimeoutSec <= 0
		) {
			this.#stopIdleDaemon();
			return;
		}
		const nextKey = this.#idleTimeoutsKey(t);
		if (this.#idleDaemon?.running && this.#activeIdleKey === nextKey) {
			return;
		}
		this.#startIdleDaemon(seq);
	}

	#startIdleDaemon(seq: number): void {
		this.#stopIdleDaemon();
		if (!this.#started || this.#runSeq !== seq || this.#cfg.idleEnabled === false) return;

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

		const bin = findNativeBinary('idle');
		if (!bin) return;

		const argv = [bin];
		if (t.dimTimeoutSec > 0) argv.push(`--dim=${t.dimTimeoutSec}`);
		if (t.lockTimeoutSec > 0) argv.push(`--lock=${t.lockTimeoutSec}`);
		if (t.dpmsTimeoutSec > 0) argv.push(`--dpms=${t.dpmsTimeoutSec}`);
		if (t.suspendTimeoutSec > 0) argv.push(`--suspend=${t.suspendTimeoutSec}`);

		this.#activeIdleKey = this.#idleTimeoutsKey(t);
		const daemon = spawnNdjsonDaemon({
			argv,
			stdin: true,
			quitCommand: null,
			maxRestarts: IDLE_MAX_RAPID_RESTARTS,
			initialBackoffMs: IDLE_INITIAL_BACKOFF_MS,
			maxBackoffMs: IDLE_MAX_BACKOFF_MS,
			stableResetMs: IDLE_HEALTHY_UPTIME_MS,
			onMessage: (msg) => {
				if (this.#started && this.#runSeq === seq && this.#idleDaemon === daemon) {
					this.#handleIdleEvent(msg as { event?: string; stage?: string });
				}
			},
			onExit: (info) => {
				if (this.#idleDaemon !== daemon) return;
				if (!info.intentional && info.status === 2) {
					daemon.stop();
					this.#idleDaemon = null;
					this.#activeIdleKey = '';
				} else if (!info.willRestart) {
					this.#idleDaemon = null;
					this.#activeIdleKey = '';
				}
			}
		});
		this.#idleDaemon = daemon;
	}

	#handleIdleEvent(ev: { event?: string; stage?: string }): void {
		if (!ev?.event || !this.#started) return;

		if (ev.event === 'resumed') {
			const wasDpmsOff = this.dpmsOff;
			if (this.dpmsOff) {
				this.dpmsOff = false;
				this.#ctx.emit('wm:outputs-power', { on: true });
			}
			this.#reconcileTelemetryTimer(this.#runSeq, wasDpmsOff);
			this.#ctx.emit('session:idle-resumed', { stage: ev.stage ?? 'active' });
			return;
		}

		if (ev.event !== 'idle') return;
		if (this.idleInhibited) return;

		const stage = ev.stage ?? '';
		if (stage === 'dim') {
			const dimPercent = Math.max(5, Math.min(100, Math.round(this.#cfg.dimPercent ?? 25)));
			this.#ctx.emit('session:idle-stage', { stage, dimPercent });
		} else {
			this.#ctx.emit('session:idle-stage', { stage });
		}

		if (stage === 'lock') {
			if (!this.locked) {
				this.#dispatchLockRequest();
			}
		} else if (stage === 'dpms') {
			this.dpmsOff = true;
			this.#reconcileTelemetryTimer(this.#runSeq, false);
			this.#ctx.emit('wm:outputs-power', { on: false });
		} else if (stage === 'suspend') {
			void this.suspend().catch(() => {});
		}
	}

	#stopIdleDaemon(): void {
		this.#activeIdleKey = '';
		const daemon = this.#idleDaemon;
		this.#idleDaemon = null;
		daemon?.stop();
	}
}

async function probeLogin1Owned(): Promise<boolean> {
	try {
		const owned = await call<boolean>(
			{
				bus: 'system',
				name: 'org.freedesktop.DBus',
				path: '/org/freedesktop/DBus',
				iface: 'org.freedesktop.DBus'
			},
			'NameHasOwner',
			[LOGIN1_NAME],
			[t.str],
			AbortSignal.timeout(1500)
		);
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
		pages: [
			{
				id: 'hardware/power',
				category: 'hardware',
				label: 'Power & Idle',
				description: 'Idle timers, auto-lock and suspend, battery alerts, power profiles, and keep-awake',
				icon: 'battery_charging_full',
				order: 30,
				keywords: [
					'power',
					'idle',
					'battery',
					'sleep',
					'suspend',
					'dim',
					'dpms',
					'screen off',
					'auto lock',
					'timeout',
					'charge',
					'profile',
					'keep awake'
				],
				relatedPages: ['security-privacy/screen-security', 'hardware/displays', 'accessibility/vision']
			}
		],
		groups: [
			{
				id: 'idle-master',
				page: 'hardware/power',
				title: 'Idle Actions',
				description:
					'Master switch for the inactivity timers below. Timers apply live; without custom values, shorter built-in defaults are used on battery.',
				order: 8,
				fields: [
					owned.toggle('idleEnabled', true, {
						label: 'Enable Idle Timers',
						description: 'Dim, lock, turn off displays, and suspend automatically after inactivity',
						icon: 'timer',
						keywords: ['idle', 'inactivity', 'timeout', 'auto', 'sleep', 'screen saver', 'power']
					})
				]
			},
			{
				id: 'display-idle',
				page: 'hardware/power',
				title: 'Dim & Screen Off',
				description: 'Reduce brightness, then switch monitors off while you are away',
				order: 10,
				fields: [
					owned.slider('dimTimeout', 300, {
						label: 'Dim Screen After',
						description: 'Idle seconds before dimming the display backlight (0 to disable)',
						icon: 'brightness_low',
						min: 0,
						max: 1800,
						step: 30,
						unit: 's',
						disabled: (values) => values.idleEnabled === false,
						keywords: ['idle', 'dim', 'brightness', 'timeout', 'backlight', 'power']
					}),
					owned.slider('dimPercent', 25, {
						label: 'Dimmed Brightness Level',
						description: 'Backlight percentage used while the screen is dimmed',
						icon: 'brightness_medium',
						min: 5,
						max: 80,
						step: 5,
						unit: '%',
						disabled: (values) => values.idleEnabled === false,
						keywords: ['dim', 'brightness', 'percent', 'level', 'backlight', 'power']
					}),
					owned.slider('dpmsTimeout', 900, {
						label: 'Turn Off Displays After',
						description: 'Idle seconds before powering off monitors (0 to disable)',
						icon: 'monitor',
						min: 0,
						max: 3600,
						step: 30,
						unit: 's',
						disabled: (values) => values.idleEnabled === false,
						keywords: ['idle', 'dpms', 'screen off', 'monitor', 'display off', 'blank', 'power']
					})
				]
			},
			{
				id: 'sleep-security',
				page: 'hardware/power',
				title: 'Lock & Suspend',
				description: 'Automatically secure the session and sleep when idle',
				order: 20,
				fields: [
					owned.slider('lockTimeout', 600, {
						label: 'Lock Screen After',
						description: 'Idle seconds before engaging the session lock screen (0 to disable)',
						icon: 'lock_clock',
						min: 0,
						max: 3600,
						step: 30,
						unit: 's',
						disabled: (values) => values.idleEnabled === false,
						keywords: ['idle', 'lock', 'auto lock', 'timeout', 'security', 'screen lock', 'power']
					}),
					owned.slider('suspendTimeout', 0, {
						label: 'Suspend After',
						description: 'Idle seconds before suspending the system (0 to disable)',
						icon: 'bedtime',
						min: 0,
						max: 7200,
						step: 60,
						unit: 's',
						disabled: (values) => values.idleEnabled === false,
						keywords: ['idle', 'suspend', 'sleep', 'timeout', 'power']
					}),
					owned.toggle('lockBeforeSuspend', true, {
						label: 'Lock Before Suspend',
						description: 'Engage the lock screen before the system enters sleep (lid close, manual suspend)',
						icon: 'shield_lock',
						keywords: ['lock', 'suspend', 'sleep', 'lid', 'security', 'power']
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
