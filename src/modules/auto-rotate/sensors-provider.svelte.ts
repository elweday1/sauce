/**
 * Optional Tablet Mode, Orientation/ALS Sensors & Wayland OSK Provider (`tablet-sensors`).
 *
 * Implements {@link InputModeContract}:
 * - Hardware tablet-mode switch (`/sys/bus/platform/devices/.../switches/tablet_mode` + evdev SW_TABLET_MODE)
 *   AND detachable-keyboard detection with an explicit virtual `uinput` filter (ignores `keyd`,
 *   `ydotool`, `libei`, `kanata`, `kmonad`, `xremap`, and `/devices/virtual/input/` devices).
 * - Live `Gdk.Seat` capability tracking (`hasTouch`, `hasStylus`) on hotplug.
 * - 0 Hz event-driven `net.hadess.SensorProxy` (`iio-sensor-proxy`) D-Bus for accelerometer
 *   orientation (`ClaimAccelerometer`/`ReleaseAccelerometer`) and ambient light lux
 *   (`ClaimLight`/`ReleaseLight`), rotating internal displays via optional `'compositor'` provider.
 * - Multi-backend Wayland OSK controller: `sm.puri.OSK0` (`phosh-osk-stevia`/`squeekboard`),
 *   `wvkbd-mobintl`/`wvkbd` (`SIGUSR2` show / `SIGUSR1` hide), and `maliit-keyboard` (`org.maliit.server`).
 * - ZERO import-time or constructor side effects; all claims, monitors, and proxies release in `stop()`.
 */

import type { CompositorContract, OutputTransform } from './sensors-deps.types.ts';
import type { DeviceOrientation, InputModeContract } from './types.ts';
import {
	callDbusMethod,
	createDbusClient,
	t,
	watchDbusName,
	type DbusClient
} from '#sys/dbus';
import { seat } from '#sys/desktop';
import { exists, readLink, readText, watch } from '#sys/fs';
import { exec, spawn, type ChildProcess } from '#sys/process';
import type { Unsubscribe } from '#sys/types';
import type { ModuleBehavior, ModuleContext } from '#host';
import { hasBinary, resolveAnyBinary } from '#host/binaries';
import { getSharedWmBusClient } from '#ui';
import { findNativeBinary, listDirNamesAsync } from '#host/native';

interface InputModeProviderConfig {
	autoRotate?: boolean;
	tabletMode?: boolean;
	preferredOsk?: 'sauce-osk' | 'squeekboard' | 'phosh-osk-stevia' | 'wvkbd' | 'maliit';
	wvkbdArgs?: string[];
}

const SENSOR_PROXY_NAME = 'net.hadess.SensorProxy';
const SENSOR_PROXY_PATH = '/net/hadess/SensorProxy';
const SENSOR_PROXY_IFACE = 'net.hadess.SensorProxy';

const PURI_OSK_NAME = 'sm.puri.OSK0';
const PURI_OSK_PATH = '/sm/puri/OSK0';
const PURI_OSK_IFACE = 'sm.puri.OSK0';

const MALIIT_NAME = 'org.maliit.server';
const MALIIT_PATH = '/org/maliit/server';
const MALIIT_IFACE = 'org.maliit.Server';

const SENSOR_PROXY_SCHEMA = {
	methods: {
		ClaimAccelerometer: {},
		ReleaseAccelerometer: {},
		ClaimLight: {},
		ReleaseLight: {}
	},
	properties: {
		HasAccelerometer: { type: t.bool },
		HasAmbientLight: { type: t.bool },
		AccelerometerOrientation: { type: t.str },
		LightLevel: { type: t.f64 }
	}
} as const;

const PURI_OSK_SCHEMA = {
	methods: {
		SetVisible: { args: [t.bool] }
	},
	properties: {
		Visible: { type: t.bool }
	}
} as const;

/** Names of virtual `uinput` daemons that must NEVER be mistaken for a physical keyboard/pointer. */
const VIRTUAL_UINPUT_NAME_RE =
	/\b(keyd|ydotool|libei|uinput|kanata|kmonad|xremap|evremap|dotool|espanso|virtual)\b/i;

const INTERNAL_CONNECTOR_RE = /^(eDP|LVDS|DSI)/i;

function parseSensorOrientation(raw: unknown): DeviceOrientation | null {
	const s = String(raw ?? '').trim().toLowerCase();
	if (s === 'normal' || s === 'left-up' || s === 'right-up' || s === 'bottom-up') {
		return s;
	}
	return null;
}

function orientationToTransform(orient: DeviceOrientation): OutputTransform {
	switch (orient) {
		case 'left-up':
			return '90';
		case 'bottom-up':
			return '180';
		case 'right-up':
			return '270';
		case 'normal':
		default:
			return 'normal';
	}
}

async function readTextSafe(filePath: string, signal?: AbortSignal): Promise<string | null> {
	try {
		return await readText(filePath, signal ? { signal } : undefined);
	} catch {
		return null;
	}
}

async function resolveRealpathAsync(path: string, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) return path;
	const target = await readLink(path, signal ? { signal } : undefined);
	return target || path;
}

async function fileExistsAsync(path: string, signal?: AbortSignal): Promise<boolean> {
	try {
		return await exists(path, signal ? { signal } : undefined);
	} catch {
		return false;
	}
}

/**
 * Checks whether a `/sys/class/input/inputN/capabilities/key` hex bitmap contains
 * standard alphabetic QWERTY keyboard keys (keys 16..38: Q..P, A..L), distinguishing
 * full keyboards / detachable folios from single-key power/volume buttons.
 */
function hasAlphanumericKeyBits(keyCapsRaw: string): boolean {
	const words = keyCapsRaw.trim().split(/\s+/).filter(Boolean);
	if (words.length === 0) return false;
	// Rightmost word covers key codes 0..63 (on 64-bit) or 0..31 (on 32-bit)
	const lastHex = words[words.length - 1];
	try {
		const lowBits = BigInt(`0x${lastHex}`);
		// Bits 16..25 = KEY_Q..KEY_P, bits 30..31 = KEY_A..KEY_S
		const qwertyMask = 0x03ff0000n;
		return (lowBits & qwertyMask) === qwertyMask;
	} catch {
		return false;
	}
}

const PROBE_CACHE_TTL_MS = 10_000;
let cachedPlatformSwitch: { value: string | null; at: number } | null = null;
let cachedEvdevSwitch: { value: boolean; at: number } | null = null;

async function findPlatformTabletSwitchPath(signal?: AbortSignal): Promise<string | null> {
	if (cachedPlatformSwitch && Date.now() - cachedPlatformSwitch.at < PROBE_CACHE_TTL_MS) {
		return cachedPlatformSwitch.value;
	}

	const platformEntries = await listDirNamesAsync('/sys/bus/platform/devices');
	if (signal?.aborted) return null;

	const candidates = platformEntries.map(
		(dev) => `/sys/bus/platform/devices/${dev}/switches/tablet_mode`
	);
	const checks = await Promise.all(candidates.map((p) => fileExistsAsync(p, signal)));
	if (signal?.aborted) return null;

	const idx = checks.indexOf(true);
	const found = idx >= 0 ? candidates[idx] : null;
	cachedPlatformSwitch = { value: found, at: Date.now() };
	return found;
}

/**
 * Checks whether an input device is a virtual `uinput` device (`keyd`, `ydotool`, `libei`, etc.)
 * that must be ignored during physical keyboard / pointer / tablet-mode detection.
 */
function isVirtualUinputDevice(sysfsTarget: string, devName: string, busType: string): boolean {
	if (sysfsTarget.includes('/virtual/input/')) return true;
	// BUS_VIRTUAL = 0x0006
	if (busType === '0006' || busType === '6') return true;
	if (devName && VIRTUAL_UINPUT_NAME_RE.test(devName)) return true;
	return false;
}

/**
 * Checks whether `/sys/class/input/input*` or `/sys/class/input/event*` exposes a non-virtual evdev
 * `SW_TABLET_MODE` switch (`EV_SW` bit 0x20 in `capabilities/ev` and `SW_TABLET_MODE` bit 1 = 0x02 in `capabilities/sw`).
 */
async function hasEvdevTabletModeSwitch(signal?: AbortSignal): Promise<boolean> {
	if (cachedEvdevSwitch && Date.now() - cachedEvdevSwitch.at < PROBE_CACHE_TTL_MS) {
		return cachedEvdevSwitch.value;
	}
	const entries = await listDirNamesAsync('/sys/class/input');
	if (signal?.aborted) return false;

	const checkDeviceCaps = async (
		sysBase: string,
		capsBase: string
	): Promise<boolean> => {
		if (signal?.aborted) return false;
		const [target, nameRaw, busTypeRaw, evRaw, swRaw] = await Promise.all([
			resolveRealpathAsync(sysBase, signal),
			readTextSafe(`${capsBase}/name`, signal),
			readTextSafe(`${capsBase}/id/bustype`, signal),
			readTextSafe(`${capsBase}/capabilities/ev`, signal),
			readTextSafe(`${capsBase}/capabilities/sw`, signal)
		]);
		if (signal?.aborted) return false;
		const devName = (nameRaw ?? '').trim();
		const busType = (busTypeRaw ?? '').trim().toLowerCase();
		if (isVirtualUinputDevice(target, devName, busType)) return false;

		const swWords = (swRaw ?? '').trim().split(/\s+/).filter(Boolean);
		if (swWords.length === 0) return false;
		const swVal = parseInt(swWords[swWords.length - 1] ?? '0', 16);
		if (!Number.isFinite(swVal) || (swVal & 0x02) === 0) return false;

		if (evRaw !== null) {
			const evWords = evRaw.trim().split(/\s+/).filter(Boolean);
			const evVal = parseInt(evWords[evWords.length - 1] ?? '0', 16);
			if (!Number.isFinite(evVal) || (evVal & 0x20) === 0) return false;
		}
		return true;
	};

	const inputs = entries.filter((n) => /^input\d+$/.test(n));
	const inputResults = await Promise.all(
		inputs.map((inputName) =>
			checkDeviceCaps(`/sys/class/input/${inputName}`, `/sys/class/input/${inputName}`)
		)
	);
	if (signal?.aborted) return false;
	let found = inputResults.some(Boolean);

	if (!found) {
		const events = entries.filter((n) => /^event\d+$/.test(n));
		const eventResults = await Promise.all(
			events.map(async (eventName): Promise<boolean> => {
				const sysBase = `/sys/class/input/${eventName}`;
				if (await checkDeviceCaps(sysBase, sysBase)) return true;
				return await checkDeviceCaps(sysBase, `${sysBase}/device`);
			})
		);
		if (signal?.aborted) return false;
		found = eventResults.some(Boolean);
	}

	cachedEvdevSwitch = { value: found, at: Date.now() };
	return found;
}

/**
 * Inspects `/sys/class/input/input*` asynchronously to determine whether a real
 * (non-virtual, non-`uinput`) physical keyboard is currently attached, explicitly ignoring
 * virtual `uinput` keyboards and pointer devices (`keyd`, `ydotool`, `libei`, `/virtual/input/`).
 */
async function detectPhysicalKeyboardAttached(signal?: AbortSignal): Promise<boolean> {
	const entries = await listDirNamesAsync('/sys/class/input');
	if (signal?.aborted) return false;
	const inputs = entries.filter((n) => /^input\d+$/.test(n));
	if (inputs.length === 0) return false;

	const checks = await Promise.all(
		inputs.map(async (inputName): Promise<boolean> => {
			if (signal?.aborted) return false;
			const base = `/sys/class/input/${inputName}`;

			const [target, nameRaw, busTypeRaw, evCapsRaw, keyCapsRaw] = await Promise.all([
				resolveRealpathAsync(base, signal),
				readTextSafe(`${base}/name`, signal),
				readTextSafe(`${base}/id/bustype`, signal),
				readTextSafe(`${base}/capabilities/ev`, signal),
				readTextSafe(`${base}/capabilities/key`, signal)
			]);
			if (signal?.aborted) return false;

			const devName = (nameRaw ?? '').trim();
			const busType = (busTypeRaw ?? '').trim().toLowerCase();

			// Explicit uinput / virtual pointer & keyboard filter (fixes KDE Plasma's keyd trap!)
			if (!devName || isVirtualUinputDevice(target, devName, busType)) return false;

			// Must advertise EV_KEY (bit 1 -> 0x02) and full alphanumeric key range
			const evWords = (evCapsRaw ?? '').trim().split(/\s+/).filter(Boolean);
			const evVal = parseInt(evWords[evWords.length - 1] ?? '0', 16);
			if (!Number.isFinite(evVal) || (evVal & 0x02) === 0) return false;
			if (!keyCapsRaw || !hasAlphanumericKeyBits(keyCapsRaw)) return false;

			return true;
		})
	);

	return checks.some(Boolean);
}

async function checkDbusNameOwned(bus: 'system' | 'session', name: string): Promise<boolean> {
	try {
		const owned = await callDbusMethod<boolean>({
			bus,
			name: 'org.freedesktop.DBus',
			path: '/org/freedesktop/DBus',
			iface: 'org.freedesktop.DBus',
			method: 'NameHasOwner',
			signature: '(s)',
			args: [name],
			timeoutMs: 1200
		});
		return Boolean(owned);
	} catch {
		return false;
	}
}

function findWvkbdBinary(): string | null {
	return resolveAnyBinary(['wvkbd-mobintl', 'wvkbd'])?.path ?? null;
}

class TabletSensorsInputProvider implements InputModeContract {
	readonly id = 'tablet-sensors';
	readonly apiVersion = 1 as const;

	tabletMode = $state(false);
	hasTouch = $state(false);
	hasStylus = $state(false);
	touchpadEnabled = $state<boolean | undefined>(undefined);
	hasAccelerometer = $state(false);
	orientation = $state<DeviceOrientation>('normal');
	autoRotate = $state(false);
	ambientLux = $state<number | null>(null);
	oskVisible = $state(false);
	oskAvailable = $state(false);
	oskBackend = $state<string | null>(null);

	readonly #ctx: ModuleContext;
	readonly #cfg: InputModeProviderConfig;

	#started = false;
	#runSeq = 0;
	#abortController: AbortController | null = null;

	// Seat capability tracking
	#seatUnsub: Unsubscribe | null = null;
	#recheckTimer: ReturnType<typeof setTimeout> | null = null;

	// Hardware tablet-mode switch monitor (sysfs + zero-idle-CPU evdev SW_TABLET_MODE helper)
	#switchPath: string | null = null;
	#switchMonitorUnsub: Unsubscribe | null = null;
	#evdevProc: ChildProcess | null = null;
	#evdevActive = false;
	#evdevTabletState: boolean | null = null;

	// iio-sensor-proxy (`net.hadess.SensorProxy`)
	#sensorProxy: DbusClient<typeof SENSOR_PROXY_SCHEMA> | null = null;
	#unwatchSensorProxy: (() => void) | null = null;
	#claimedAccel = false;
	#claimedLight = false;

	// OSK backends
	#oskProxy: DbusClient<typeof PURI_OSK_SCHEMA> | null = null;
	#unwatchPuriOsk: (() => void) | null = null;
	#unwatchMaliitOsk: (() => void) | null = null;
	#unsubOskState: Unsubscribe | null = null;
	#unsubOskEnable: Unsubscribe | null = null;
	#unsubOskDisable: Unsubscribe | null = null;
	#wvkbdBinary: string | null = null;
	#wvkbdProc: ChildProcess | null = null;
	#wvkbdAlive = false;
	#wvkbdPending: Promise<void> | null = null;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#cfg = (ctx.config ?? {}) as InputModeProviderConfig;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		this.#abortController = new AbortController();

		if (typeof this.#cfg.autoRotate === 'boolean') {
			this.autoRotate = this.#cfg.autoRotate;
		}
		if (typeof this.#cfg.tabletMode === 'boolean') {
			this.tabletMode = this.#cfg.tabletMode;
		}

		this.#bindSeatCapabilities(seq);
		this.#setupSensorProxyWatcher(seq);
		this.#setupOskWatchers(seq);

		await Promise.allSettled([
			this.#setupTabletModeDetection(seq),
			this.#detectOskBackend(seq)
		]);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		try {
			this.#abortController?.abort();
		} catch {
			// ignore
		}
		this.#abortController = null;

		this.#clearRecheckTimer();
		this.#unbindSeatCapabilities();
		this.#stopEvdevSwitchMonitor();
		this.#teardownSwitchMonitor();
		this.#releaseSensorClaims();

		this.#unwatchSensorProxy?.();
		this.#unwatchSensorProxy = null;
		this.#sensorProxy?.dispose();
		this.#sensorProxy = null;

		this.#unwatchPuriOsk?.();
		this.#unwatchPuriOsk = null;
		this.#unwatchMaliitOsk?.();
		this.#unwatchMaliitOsk = null;
		this.#unsubOskState?.();
		this.#unsubOskState = null;
		this.#unsubOskEnable?.();
		this.#unsubOskEnable = null;
		this.#unsubOskDisable?.();
		this.#unsubOskDisable = null;
		this.#oskProxy?.dispose();
		this.#oskProxy = null;

		this.#stopManagedWvkbd();
		this.#wvkbdBinary = null;
		this.hasAccelerometer = false;
		this.ambientLux = null;
		this.oskAvailable = false;
		this.oskBackend = null;
		this.oskVisible = false;
	}

	async setAutoRotate(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.autoRotate = next;
		this.#ctx.emit('input-mode:auto-rotate', { enabled: next });
		if (next) {
			await this.#applyCompositorRotation(this.orientation);
		}
	}

	async showOsk(): Promise<void> {
		if (!this.oskAvailable || !this.oskBackend) return;

		if (this.oskBackend === 'sauce-osk') {
			this.#ctx.emit('osk:show');
			this.oskVisible = true;
			return;
		}

		if (this.oskBackend === 'squeekboard' || this.oskBackend === 'phosh-osk-stevia') {
			try {
				await this.#oskProxy?.call('SetVisible', true);
				this.oskVisible = true;
			} catch {
				// ignore
			}
			return;
		}

		if (this.oskBackend === 'wvkbd') {
			await this.#setWvkbdVisible(true);
			return;
		}

		if (this.oskBackend === 'maliit') {
			try {
				await callDbusMethod({
					bus: 'session',
					name: MALIIT_NAME,
					path: MALIIT_PATH,
					iface: MALIIT_IFACE,
					method: 'Show',
					timeoutMs: 2000
				});
				this.oskVisible = true;
			} catch {
				// ignore
			}
		}
	}

	async hideOsk(): Promise<void> {
		if (!this.oskAvailable || !this.oskBackend) return;

		if (this.oskBackend === 'sauce-osk') {
			this.#ctx.emit('osk:hide');
			this.oskVisible = false;
			return;
		}

		if (this.oskBackend === 'squeekboard' || this.oskBackend === 'phosh-osk-stevia') {
			try {
				await this.#oskProxy?.call('SetVisible', false);
				this.oskVisible = false;
			} catch {
				// ignore
			}
			return;
		}

		if (this.oskBackend === 'wvkbd') {
			await this.#setWvkbdVisible(false);
			return;
		}

		if (this.oskBackend === 'maliit') {
			try {
				await callDbusMethod({
					bus: 'session',
					name: MALIIT_NAME,
					path: MALIIT_PATH,
					iface: MALIIT_IFACE,
					method: 'Hide',
					timeoutMs: 2000
				});
				this.oskVisible = false;
			} catch {
				// ignore
			}
		}
	}

	async toggleOsk(): Promise<void> {
		if (this.oskVisible) {
			await this.hideOsk();
		} else {
			await this.showOsk();
		}
	}

	// -------------------------------------------------------------------------
	// Gdk.Seat & Tablet Mode Detection (with virtual uinput filter)
	// -------------------------------------------------------------------------

	#bindSeatCapabilities(seq: number): void {
		this.#unbindSeatCapabilities();
		const caps = seat.getCapabilities();
		this.hasTouch = caps.hasTouch;
		this.hasStylus = caps.hasStylus;
		this.#seatUnsub = seat.subscribe((next) => {
			if (!this.#started || this.#runSeq !== seq) return;
			this.hasTouch = next.hasTouch;
			this.hasStylus = next.hasStylus;
			this.#scheduleTabletModeRecheck(seq);
		});
	}

	#unbindSeatCapabilities(): void {
		this.#seatUnsub?.();
		this.#seatUnsub = null;
	}

	#clearRecheckTimer(): void {
		if (this.#recheckTimer !== null) {
			clearTimeout(this.#recheckTimer);
			this.#recheckTimer = null;
		}
	}

	#scheduleTabletModeRecheck(seq: number): void {
		this.#clearRecheckTimer();
		this.#recheckTimer = setTimeout(() => {
			this.#recheckTimer = null;
			if (this.#started && this.#runSeq === seq) {
				void this.#evaluateTabletMode(seq);
			}
		}, 250);
	}

	async #setupTabletModeDetection(seq: number): Promise<void> {
		if (typeof this.#cfg.tabletMode === 'boolean') {
			this.#setTabletMode(this.#cfg.tabletMode);
			return;
		}

		const signal = this.#abortController?.signal;
		const [switchPath, hasEvdevSwitch] = await Promise.all([
			findPlatformTabletSwitchPath(signal),
			hasEvdevTabletModeSwitch(signal)
		]);
		if (!this.#started || this.#runSeq !== seq) return;

		this.#switchPath = switchPath;
		// Only spawn the evdev monitor when sysfs inspection confirms a non-virtual SW_TABLET_MODE
		// switch exists so devices without a hardware tablet switch never spawn and pin `tablet-switch`.
		let ready: Promise<void> = Promise.resolve();
		if (hasEvdevSwitch) {
			({ ready } = this.#startEvdevSwitchMonitor(seq));
		} else {
			this.#stopEvdevSwitchMonitor();
			this.#evdevTabletState = null;
		}
		if (switchPath) {
			this.#watchSwitchFile(switchPath, seq);
		}
		await ready;
		if (!this.#started || this.#runSeq !== seq) return;
		await this.#evaluateTabletMode(seq);
	}

	#startEvdevSwitchMonitor(seq: number): { started: boolean; ready: Promise<void> } {
		this.#stopEvdevSwitchMonitor();
		const bin = findNativeBinary('tablet-switch');
		if (!bin) {
			return { started: false, ready: Promise.resolve() };
		}

		let resolveReady!: () => void;
		let readySettled = false;
		let readyTimer: ReturnType<typeof setTimeout> | null = null;
		const settleReady = () => {
			if (readySettled) return;
			readySettled = true;
			if (readyTimer !== null) {
				clearTimeout(readyTimer);
				readyTimer = null;
			}
			resolveReady();
		};
		const ready = new Promise<void>((resolve) => {
			resolveReady = resolve;
		});

		try {
			// #sys/process spawn opens STDIN_PIPE so shell-tablet-switch exits cleanly on POLLHUP if parent terminates
			const proc = spawn([bin], { stdout: 'pipe', stderr: 'ignore' });
			this.#evdevProc = proc;
			this.#evdevActive = true;
			this.#evdevTabletState = null;

			readyTimer = setTimeout(settleReady, 150);

			void proc.exited.then(() => {
				settleReady();
				const unexpected = this.#evdevProc === proc;
				if (unexpected) {
					this.#evdevProc = null;
					this.#evdevActive = false;
					this.#evdevTabletState = null;
				}
				// Seamlessly fall back to sysfs + detachable-keyboard heuristic (e.g. exit code 2: no readable evdev device)
				if (unexpected && this.#started && this.#runSeq === seq) {
					void this.#evaluateTabletMode(seq);
				}
			});

			void (async () => {
				try {
					for await (const line of proc.stdoutLines) {
						if (this.#evdevProc !== proc || !this.#started || this.#runSeq !== seq) {
							break;
						}
						const trimmed = line.trim();
						if (trimmed) {
							try {
								const parsed = JSON.parse(trimmed) as {
									tablet?: unknown;
									touchpadReady?: unknown;
									touchpad?: unknown;
								};
								if (typeof parsed?.tablet === 'boolean') {
									this.#evdevTabletState = parsed.tablet;
									if (typeof this.#cfg.tabletMode !== 'boolean') {
										this.#setTabletMode(parsed.tablet);
									}
								}
								if (parsed?.touchpadReady === true && this.touchpadEnabled === undefined) {
									this.touchpadEnabled = true;
								}
								if (parsed?.touchpad === 'on') {
									this.touchpadEnabled = true;
								} else if (parsed?.touchpad === 'off') {
									this.touchpadEnabled = false;
								} else if (parsed?.touchpad === 'toggle') {
									this.touchpadEnabled = !(this.touchpadEnabled ?? true);
								}
							} catch {
								// ignore malformed line
							}
						}
						settleReady();
					}
				} catch {
					// EOF or cancelled
				} finally {
					settleReady();
				}
			})();

			return { started: true, ready };
		} catch {
			settleReady();
			this.#stopEvdevSwitchMonitor();
			return { started: false, ready };
		}
	}

	#stopEvdevSwitchMonitor(): void {
		this.#evdevActive = false;
		this.#evdevTabletState = null;

		const proc = this.#evdevProc;
		this.#evdevProc = null;
		if (!proc) return;
		void proc.closeStdin().catch(() => {});
		proc.kill('SIGTERM');
	}

	#watchSwitchFile(path: string, seq: number): void {
		this.#teardownSwitchMonitor();
		this.#switchMonitorUnsub = watch(path, () => {
			if (this.#started && this.#runSeq === seq) {
				void this.#evaluateTabletMode(seq);
			}
		});
	}

	#teardownSwitchMonitor(): void {
		if (this.#switchMonitorUnsub) {
			try {
				this.#switchMonitorUnsub();
			} catch {
				// ignore
			}
			this.#switchMonitorUnsub = null;
		}
	}

	async #evaluateTabletMode(seq: number): Promise<void> {
		// Explicit config override wins if provided
		if (typeof this.#cfg.tabletMode === 'boolean') {
			this.#setTabletMode(this.#cfg.tabletMode);
			return;
		}

		// 1. Live evdev SW_TABLET_MODE hinge switch (`shell-tablet-switch`) is authoritative when active
		if (this.#evdevActive && this.#evdevTabletState !== null) {
			this.#setTabletMode(this.#evdevTabletState);
			return;
		}

		const signal = this.#abortController?.signal;

		// 2. Hardware platform tablet_mode sysfs switch fallback
		if (this.#switchPath) {
			const raw = await readTextSafe(this.#switchPath, signal);
			if (!this.#started || this.#runSeq !== seq) return;
			if (this.#evdevActive && this.#evdevTabletState !== null) return;
			if (raw !== null) {
				const trimmed = raw.trim();
				if (trimmed === '1' || trimmed === '0') {
					this.#setTabletMode(trimmed === '1');
					return;
				}
			}
		}

		// 3. Detachable keyboard heuristic (strictly filtering out virtual uinput devices like keyd/ydotool/libei)
		if (!this.hasTouch) {
			this.#setTabletMode(false);
			return;
		}
		const hasRealKeyboard = await detectPhysicalKeyboardAttached(signal);
		if (!this.#started || this.#runSeq !== seq) return;
		if (this.#evdevActive && this.#evdevTabletState !== null) return;
		this.#setTabletMode(!hasRealKeyboard);
	}

	#setTabletMode(active: boolean): void {
		if (this.tabletMode === active) return;
		this.tabletMode = active;
		this.#ctx.emit('input-mode:tablet-mode', {
			tabletMode: active,
			orientation: this.orientation
		});
	}

	// -------------------------------------------------------------------------
	// 0 Hz Event-Driven net.hadess.SensorProxy (iio-sensor-proxy)
	// -------------------------------------------------------------------------

	#setupSensorProxyWatcher(seq: number): void {
		this.#unwatchSensorProxy = watchDbusName(
			SENSOR_PROXY_NAME,
			{
				onAppeared: () => {
					if (this.#started && this.#runSeq === seq) {
						void this.#connectSensorProxy(seq);
					}
				},
				onVanished: () => {
					if (!this.#started || this.#runSeq !== seq) return;
					this.#claimedAccel = false;
					this.#claimedLight = false;
					this.hasAccelerometer = false;
					this.#sensorProxy?.dispose();
					this.#sensorProxy = null;
					this.ambientLux = null;
				}
			},
			'system'
		);
	}

	async #connectSensorProxy(seq: number): Promise<void> {
		this.#sensorProxy?.dispose();
		const proxy = createDbusClient(
			{
				bus: 'system',
				name: SENSOR_PROXY_NAME,
				path: SENSOR_PROXY_PATH,
				iface: SENSOR_PROXY_IFACE
			},
			SENSOR_PROXY_SCHEMA
		);
		this.#sensorProxy = proxy;

		proxy.watchProps((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;

			if ('HasAccelerometer' in changed) {
				this.hasAccelerometer = Boolean(changed.HasAccelerometer);
				if (changed.HasAccelerometer && !this.#claimedAccel) {
					void this.#claimAccelerometer(seq, proxy);
				} else if (!changed.HasAccelerometer) {
					this.#claimedAccel = false;
				}
			}

			if ('HasAmbientLight' in changed) {
				if (changed.HasAmbientLight && !this.#claimedLight) {
					void this.#claimLight(seq, proxy);
				} else if (!changed.HasAmbientLight) {
					this.#claimedLight = false;
					this.ambientLux = null;
				}
			}

			if ('AccelerometerOrientation' in changed) {
				const orient = parseSensorOrientation(changed.AccelerometerOrientation);
				if (orient) this.#handleOrientationUpdate(orient);
			}

			if ('LightLevel' in changed) {
				const lux = Number(changed.LightLevel);
				if (Number.isFinite(lux) && lux >= 0) {
					const rounded = Math.round(lux * 10) / 10;
					if (this.ambientLux !== rounded) {
						this.ambientLux = rounded;
						this.#ctx.emit('input-mode:ambient-lux', { lux: rounded });
					}
				}
			}
		});

		try {
			const signal = this.#abortController?.signal;
			const props = await proxy.getAllProps(signal);
			if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) return;

			this.hasAccelerometer = Boolean(props.HasAccelerometer);
			if (props.HasAccelerometer) {
				await this.#claimAccelerometer(seq, proxy);
			}
			if (props.HasAmbientLight) {
				await this.#claimLight(seq, proxy);
			}

			if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) return;

			const initialOrient = parseSensorOrientation(props.AccelerometerOrientation);
			if (initialOrient) {
				this.#handleOrientationUpdate(initialOrient);
			} else if (this.#claimedAccel) {
				try {
					const rawOrient = await proxy.getProp('AccelerometerOrientation', signal);
					if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) return;
					const claimedOrient = parseSensorOrientation(rawOrient);
					if (claimedOrient) this.#handleOrientationUpdate(claimedOrient);
				} catch {
					// ignore
				}
			}

			if (Boolean(props.HasAmbientLight) && props.LightLevel !== undefined) {
				const lux = Number(props.LightLevel);
				if (Number.isFinite(lux) && lux >= 0) {
					this.ambientLux = Math.round(lux * 10) / 10;
					this.#ctx.emit('input-mode:ambient-lux', { lux: this.ambientLux });
				}
			} else if (this.#claimedLight) {
				try {
					const rawLux = await proxy.getProp('LightLevel', signal);
					if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) return;
					const lux = Number(rawLux);
					if (Number.isFinite(lux) && lux >= 0) {
						this.ambientLux = Math.round(lux * 10) / 10;
						this.#ctx.emit('input-mode:ambient-lux', { lux: this.ambientLux });
					}
				} catch {
					// ignore
				}
			}
		} catch {
			// iio-sensor-proxy unavailable or denied
		}
	}

	async #claimAccelerometer(seq: number, proxy: DbusClient<typeof SENSOR_PROXY_SCHEMA>): Promise<void> {
		try {
			await proxy.call('ClaimAccelerometer');
			if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) {
				void proxy.call('ReleaseAccelerometer').catch(() => {});
				return;
			}
			this.#claimedAccel = true;
		} catch {
			this.#claimedAccel = false;
		}
	}

	async #claimLight(seq: number, proxy: DbusClient<typeof SENSOR_PROXY_SCHEMA>): Promise<void> {
		try {
			await proxy.call('ClaimLight');
			if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) {
				void proxy.call('ReleaseLight').catch(() => {});
				return;
			}
			this.#claimedLight = true;
		} catch {
			this.#claimedLight = false;
		}
	}

	#releaseSensorClaims(): void {
		const proxy = this.#sensorProxy;
		const hadAccel = this.#claimedAccel;
		const hadLight = this.#claimedLight;
		this.#claimedAccel = false;
		this.#claimedLight = false;

		if (hadAccel && proxy) {
			void proxy.call('ReleaseAccelerometer').catch(() => {});
		}
		if (hadLight && proxy) {
			void proxy.call('ReleaseLight').catch(() => {});
		}
	}

	#handleOrientationUpdate(next: DeviceOrientation): void {
		if (this.orientation === next) return;
		this.orientation = next;
		this.#ctx.emit('input-mode:orientation', { orientation: next });
		if (this.autoRotate) {
			void this.#applyCompositorRotation(next);
		}
	}

	async #applyCompositorRotation(orient: DeviceOrientation): Promise<void> {
		const wm = getSharedWmBusClient(this.#ctx);
		const compCap = this.#ctx.useOptional<CompositorContract>('compositor');
		const compositor = wm && wm.outputs.length > 0 ? wm : (compCap ?? wm);
		if (!compositor?.outputConfig?.setTransform) return;

		const outputs = compositor.outputs ?? [];
		const internal =
			outputs.find((o) => o.enabled !== false && INTERNAL_CONNECTOR_RE.test(o.name)) ??
			outputs.find((o) => INTERNAL_CONNECTOR_RE.test(o.name)) ??
			compositor.focusedOutput ??
			outputs[0];
		if (!internal) return;

		try {
			await compositor.outputConfig.setTransform(internal.name, orientationToTransform(orient));
		} catch {
			// Compositor refused transform
		}
	}

	// -------------------------------------------------------------------------
	// Wayland OSK Controller (`sm.puri.OSK0`, `wvkbd`, `org.maliit.server`)
	// -------------------------------------------------------------------------

	#setupOskWatchers(seq: number): void {
		this.#unwatchPuriOsk = watchDbusName(
			PURI_OSK_NAME,
			{
				onAppeared: () => {
					if (this.#started && this.#runSeq === seq) {
						void this.#detectOskBackend(seq);
					}
				},
				onVanished: () => {
					if (
						this.#started &&
						this.#runSeq === seq &&
						(this.oskBackend === 'squeekboard' || this.oskBackend === 'phosh-osk-stevia')
					) {
						this.#oskProxy?.dispose();
						this.#oskProxy = null;
						void this.#detectOskBackend(seq);
					}
				}
			},
			'session'
		);

		this.#unwatchMaliitOsk = watchDbusName(
			MALIIT_NAME,
			{
				onAppeared: () => {
					if (
						this.#started &&
						this.#runSeq === seq &&
						(!this.oskAvailable || this.#cfg.preferredOsk === 'maliit')
					) {
						void this.#detectOskBackend(seq);
					}
				},
				onVanished: () => {
					if (this.#started && this.#runSeq === seq && this.oskBackend === 'maliit') {
						void this.#detectOskBackend(seq);
					}
				}
			},
			'session'
		);

		this.#unsubOskState?.();
		this.#unsubOskState = this.#ctx.on('osk:state', (payload) => {
			if (!this.#started || this.#runSeq !== seq || !payload || typeof payload !== 'object') return;
			const p = payload as { available?: unknown; visible?: unknown };
			if (p.available === true && (!this.oskAvailable || this.oskBackend === 'sauce-osk' || !this.#cfg.preferredOsk)) {
				this.oskAvailable = true;
				this.oskBackend = 'sauce-osk';
				if (typeof p.visible === 'boolean') this.oskVisible = p.visible;
			} else if (this.oskBackend === 'sauce-osk' && typeof p.visible === 'boolean') {
				this.oskVisible = p.visible;
			}
		});
		this.#unsubOskEnable?.();
		this.#unsubOskEnable = this.#ctx.on('host:module-enabled', () => {
			if (this.#started && this.#runSeq === seq && this.#ctx.hasCapability?.('osk')) {
				void this.#detectOskBackend(seq);
			}
		});
		this.#unsubOskDisable?.();
		this.#unsubOskDisable = this.#ctx.on('host:module-disabled', () => {
			if (this.#started && this.#runSeq === seq && this.oskBackend === 'sauce-osk' && !this.#ctx.hasCapability?.('osk')) {
				void this.#detectOskBackend(seq);
			}
		});
	}

	async #detectOskBackend(seq: number): Promise<void> {
		const trySauceOsk = (): boolean => {
			if (!this.#ctx.hasCapability?.('osk')) return false;
			this.#oskProxy?.dispose();
			this.#oskProxy = null;
			this.#wvkbdBinary = null;
			this.oskAvailable = true;
			this.oskBackend = 'sauce-osk';
			return true;
		};

		const tryPuri = async (): Promise<boolean> => {
			const hasPuriOsk = await checkDbusNameOwned('session', PURI_OSK_NAME);
			if (!this.#started || this.#runSeq !== seq) return true;
			if (!hasPuriOsk) return false;
			const backendName = hasBinary('phosh-osk-stevia')
				? 'phosh-osk-stevia'
				: 'squeekboard';
			this.#wvkbdBinary = null;
			this.#bindPuriOsk(seq, backendName);
			return true;
		};

		const tryWvkbd = (): boolean => {
			const wvkbdBin = findWvkbdBinary();
			if (!wvkbdBin) return false;
			this.#oskProxy?.dispose();
			this.#oskProxy = null;
			this.#wvkbdBinary = wvkbdBin;
			this.oskAvailable = true;
			this.oskBackend = 'wvkbd';
			return true;
		};

		const tryMaliit = async (): Promise<boolean> => {
			const hasMaliit = await checkDbusNameOwned('session', MALIIT_NAME);
			if (!this.#started || this.#runSeq !== seq) return true;
			if (!hasMaliit) return false;
			this.#oskProxy?.dispose();
			this.#oskProxy = null;
			this.#wvkbdBinary = null;
			this.oskAvailable = true;
			this.oskBackend = 'maliit';
			return true;
		};

		const order: Array<'sauce-osk' | 'puri' | 'wvkbd' | 'maliit'> =
			this.#cfg.preferredOsk === 'wvkbd'
				? ['wvkbd', 'sauce-osk', 'puri', 'maliit']
				: this.#cfg.preferredOsk === 'maliit'
					? ['maliit', 'sauce-osk', 'puri', 'wvkbd']
					: this.#cfg.preferredOsk === 'squeekboard' || this.#cfg.preferredOsk === 'phosh-osk-stevia'
						? ['puri', 'sauce-osk', 'wvkbd', 'maliit']
						: ['sauce-osk', 'puri', 'wvkbd', 'maliit'];

		for (const candidate of order) {
			const matched =
				candidate === 'sauce-osk'
					? trySauceOsk()
					: candidate === 'puri'
						? await tryPuri()
						: candidate === 'wvkbd'
							? tryWvkbd()
							: await tryMaliit();
			if (matched || !this.#started || this.#runSeq !== seq) return;
		}

		this.#oskProxy?.dispose();
		this.#oskProxy = null;
		this.#wvkbdBinary = null;
		this.oskAvailable = false;
		this.oskBackend = null;
		this.oskVisible = false;
	}

	#bindPuriOsk(seq: number, backendName: string): void {
		this.#oskProxy?.dispose();
		const proxy = createDbusClient(
			{
				bus: 'session',
				name: PURI_OSK_NAME,
				path: PURI_OSK_PATH,
				iface: PURI_OSK_IFACE
			},
			PURI_OSK_SCHEMA
		);
		this.#oskProxy = proxy;
		this.oskAvailable = true;
		this.oskBackend = backendName;

		proxy.watchProps((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('Visible' in changed) {
				this.oskVisible = Boolean(changed.Visible);
			}
		});

		void proxy
			.getProp('Visible', this.#abortController?.signal)
			.then((visible) => {
				if (!this.#started || this.#runSeq !== seq || this.#oskProxy !== proxy) return;
				this.oskVisible = Boolean(visible);
			})
			.catch(() => {
				// ignore
			});
	}

	async #setWvkbdVisible(visible: boolean): Promise<void> {
		const run = async () => {
			// If we already manage a live wvkbd process, signal it directly (0 forks!)
			if (this.#wvkbdProc && this.#wvkbdAlive) {
				try {
					this.#wvkbdProc.kill(visible ? 'SIGUSR2' : 'SIGUSR1');
					this.oskVisible = visible;
					return;
				} catch {
					this.#wvkbdProc = null;
					this.#wvkbdAlive = false;
				}
			}

			const binName = this.#wvkbdBinary?.split('/').pop() ?? 'wvkbd-mobintl';

			// Check if an external wvkbd instance is already running
			try {
				const res = await exec(['pkill', visible ? '-USR2' : '-USR1', '-x', binName]);
				if (res.ok) {
					this.oskVisible = visible;
					return;
				}
			} catch {
				// No running external wvkbd process
			}

			if (!visible || !this.#started) {
				this.oskVisible = false;
				return;
			}

			// Spawn wvkbd cleanly on first show request
			if (this.#wvkbdBinary && !this.#wvkbdProc) {
				try {
					const extraArgs = Array.isArray(this.#cfg.wvkbdArgs)
						? this.#cfg.wvkbdArgs.map(String)
						: [];
					const proc = spawn([this.#wvkbdBinary, ...extraArgs], {
						stdout: 'ignore',
						stderr: 'ignore'
					});
					void proc.closeStdin().catch(() => {});
					this.#wvkbdProc = proc;
					this.#wvkbdAlive = true;
					this.oskVisible = true;
					void proc.exited.then(() => {
						if (this.#wvkbdProc === proc) {
							this.#wvkbdProc = null;
							this.#wvkbdAlive = false;
							this.oskVisible = false;
						}
					});
				} catch {
					this.oskVisible = false;
				}
			}
		};

		const prev = this.#wvkbdPending ?? Promise.resolve();
		const next = prev.then(run, run);
		this.#wvkbdPending = next;
		try {
			await next;
		} finally {
			if (this.#wvkbdPending === next) {
				this.#wvkbdPending = null;
			}
		}
	}

	#stopManagedWvkbd(): void {
		const proc = this.#wvkbdProc;
		this.#wvkbdProc = null;
		this.#wvkbdAlive = false;
		if (!proc) return;
		proc.kill('SIGTERM');
	}
}

async function probeTabletOrSensorsAvailable(): Promise<boolean> {
	// 1. Touch or stylus present on seat? (in-memory, zero I/O)
	try {
		const caps = seat.getCapabilities();
		if (caps.hasTouch || caps.hasStylus) return true;
	} catch {
		// ignore
	}

	// 2. iio-sensor-proxy active?
	if (await checkDbusNameOwned('system', SENSOR_PROXY_NAME)) return true;

	// 3. Hardware tablet_mode switch or evdev SW_TABLET_MODE present?
	if ((await findPlatformTabletSwitchPath()) !== null) return true;
	if (await hasEvdevTabletModeSwitch()) return true;

	// 4. Wayland OSK available?
	if (findWvkbdBinary() !== null) return true;
	if (await checkDbusNameOwned('session', PURI_OSK_NAME)) return true;
	if (await checkDbusNameOwned('session', MALIIT_NAME)) return true;

	return false;
}

export const tabletSensorsModule: ModuleBehavior = {
	probe: probeTabletOrSensorsAvailable,
	async start(ctx: ModuleContext) {
		const instance = new TabletSensorsInputProvider(ctx);
		await instance.start();
		ctx.provide<InputModeContract>('input-mode', instance);
		const emitTabletMode = ctx.register?.('toast', {
			id: 'tablet-mode',
			kind: 'info',
			label: 'Tablet Mode',
			icon: 'tablet_mac',
			durationMs: 1800,
			singleton: true
		});
		let prevTablet: boolean | null = null;
		const stopOsd = $effect.root(() => {
			$effect(() => {
				const tab = instance.tabletMode;
				if (prevTablet !== null && prevTablet !== tab) {
					emitTabletMode?.({
						icon: tab ? 'tablet_mac' : 'laptop_mac',
						label: tab ? 'Tablet Mode' : 'Laptop Mode',
						displayText: tab ? 'Tablet Mode' : 'Laptop Mode'
					});
				}
				prevTablet = tab;
			});
		});
		return () => {
			stopOsd();
			return instance.stop();
		};
	}
};

export default tabletSensorsModule;
