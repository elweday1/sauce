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

import type { CompositorContract, OutputTransform } from '#modules/niri/types';
import type { DeviceOrientation, InputModeContract } from './types.ts';
import {
	callDbusMethod,
	createDbusProxy,
	watchDbusName,
	type DbusProxy
} from '#gtk/dbus';
import { execAsync, getGI, readFileTextAsync } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';

interface InputModeProviderConfig {
	autoRotate?: boolean;
	tabletMode?: boolean;
	preferredOsk?: 'squeekboard' | 'phosh-osk-stevia' | 'wvkbd' | 'maliit';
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

/** Names of virtual `uinput` daemons that must NEVER be mistaken for a physical keyboard/pointer. */
const VIRTUAL_UINPUT_NAME_RE =
	/\b(keyd|ydotool|libei|uinput|kanata|kmonad|xremap|evremap|dotool|espanso|virtual)\b/i;

const INTERNAL_CONNECTOR_RE = /^(eDP|LVDS|DSI)/i;

// POSIX signal numbers on Linux
const SIGUSR1 = 10; // wvkbd: hide
const SIGUSR2 = 12; // wvkbd: show
const SIGTERM = 15;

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

function isExecutableFile(filePath: string): boolean {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return false;
	try {
		return (
			Boolean(GLib.file_test(filePath, GLib.FileTest.IS_EXECUTABLE)) &&
			!GLib.file_test(filePath, GLib.FileTest.IS_DIR)
		);
	} catch {
		return false;
	}
}

function normalizePosixPath(raw: string): string {
	const parts = raw.split('/');
	const out: string[] = [];
	const absolute = raw.startsWith('/');
	for (const p of parts) {
		if (!p || p === '.') continue;
		if (p === '..') {
			if (out.length > 0 && out[out.length - 1] !== '..') out.pop();
			else if (!absolute) out.push('..');
		} else {
			out.push(p);
		}
	}
	return `${absolute ? '/' : ''}${out.join('/')}`;
}

function findNativeBinary(name: string): string | null {
	if (!name || name.includes('/') || name.includes('\\') || name.includes('..')) {
		return null;
	}

	const GLib = getGI('GLib', '2.0');
	const readEnv = (k: string): string =>
		String(GLib?.getenv?.(k) ?? (typeof process !== 'undefined' ? (process.env?.[k] ?? '') : '')).trim();
	const homeDir =
		(typeof GLib?.get_home_dir === 'function' ? String(GLib.get_home_dir()) : readEnv('HOME')) || '';

	const candidates: string[] = [];
	const pushCandidate = (p: string) => {
		const norm = normalizePosixPath(p);
		if (norm && !candidates.includes(norm)) candidates.push(norm);
	};

	const envDir = readEnv('SHELL_NATIVE_DIR');
	if (envDir) {
		pushCandidate(`${envDir.replace(/\/+$/, '')}/${name}`);
	}

	const programPath = (globalThis as Record<string, any>).imports?.system?.programPath;
	if (typeof programPath === 'string' && programPath.trim()) {
		const dir =
			typeof GLib?.path_get_dirname === 'function'
				? String(GLib.path_get_dirname(programPath))
				: programPath.replace(/\/[^/]*$/, '') || '.';
		pushCandidate(`${dir}/native/${name}`);
		pushCandidate(`${dir}/dist/native/${name}`);
		pushCandidate(`${dir}/../dist/native/${name}`);
		pushCandidate(`${dir}/../native/${name}`);
	}

	const cwd =
		typeof GLib?.get_current_dir === 'function'
			? String(GLib.get_current_dir())
			: typeof process !== 'undefined' && typeof process.cwd === 'function'
				? process.cwd()
				: '';
	if (cwd) {
		pushCandidate(`${cwd}/dist/native/${name}`);
	}

	const userConfigDir =
		typeof GLib?.get_user_config_dir === 'function'
			? String(GLib.get_user_config_dir())
			: readEnv('XDG_CONFIG_HOME') || (homeDir ? `${homeDir}/.config` : '');
	if (userConfigDir) {
		pushCandidate(`${userConfigDir}/shell/native/${name}`);
	}

	const userDataDir =
		typeof GLib?.get_user_data_dir === 'function'
			? String(GLib.get_user_data_dir())
			: readEnv('XDG_DATA_HOME') || (homeDir ? `${homeDir}/.local/share` : '');
	if (userDataDir) {
		pushCandidate(`${userDataDir}/shell/native/${name}`);
	}
	if (homeDir) {
		pushCandidate(`${homeDir}/.local/share/shell/native/${name}`);
	}
	pushCandidate(`/usr/local/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/local/lib/shell/native/${name}`);
	pushCandidate(`/usr/lib/shell/dist/native/${name}`);
	pushCandidate(`/usr/lib/shell/native/${name}`);

	for (const candidate of candidates) {
		if (isExecutableFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

async function listDirNamesAsync(dirPath: string): Promise<string[]> {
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
						const en = f.enumerate_children_finish(res);
						const out: string[] = [];
						const nextBatch = () => {
							en.next_files_async(
								64,
								GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
								null,
								(e2: any, r2: any) => {
									try {
										const list = e2.next_files_finish(r2);
										if (!list || list.length === 0) {
											try {
												e2.close?.(null);
											} catch {
												// ignore
											}
											resolve(out);
											return;
										}
										for (const info of list) {
											const name = info?.get_name?.();
											if (typeof name === 'string') out.push(name);
										}
										nextBatch();
									} catch {
										resolve(out);
									}
								}
							);
						};
						nextBatch();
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

function resolveRealpathSafe(path: string): string {
	const Gio = getGI('Gio', '2.0');
	try {
		const f = Gio?.File?.new_for_path?.(path);
		if (!f) return path;
		const info = f.query_info?.(
			'standard::is-symlink,standard::symlink-target',
			Gio.FileQueryInfoFlags?.NOFOLLOW_SYMLINKS ?? 1,
			null
		);
		if (info?.has_attribute?.('standard::symlink-target')) {
			const target = info.get_symlink_target?.();
			if (typeof target === 'string' && target) return target;
		}
	} catch {
		// ignore
	}
	return path;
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

async function findPlatformTabletSwitchPath(): Promise<string | null> {
	if (cachedPlatformSwitch && Date.now() - cachedPlatformSwitch.at < PROBE_CACHE_TTL_MS) {
		return cachedPlatformSwitch.value;
	}
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;

	const platformEntries = await listDirNamesAsync('/sys/bus/platform/devices');
	for (const dev of platformEntries) {
		const candidate = `/sys/bus/platform/devices/${dev}/switches/tablet_mode`;
		try {
			if (GLib.file_test(candidate, GLib.FileTest.EXISTS)) {
				cachedPlatformSwitch = { value: candidate, at: Date.now() };
				return candidate;
			}
		} catch {
			// ignore
		}
	}
	cachedPlatformSwitch = { value: null, at: Date.now() };
	return null;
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
 * Checks whether `/sys/class/input/input*` exposes a non-virtual evdev `SW_TABLET_MODE` switch
 * (EV_SW bit 0x20 in `capabilities/ev` and SW_TABLET_MODE bit 1 = 0x02 in `capabilities/sw`).
 */
async function hasEvdevTabletModeSwitch(cancellable: any): Promise<boolean> {
	if (cachedEvdevSwitch && Date.now() - cachedEvdevSwitch.at < PROBE_CACHE_TTL_MS) {
		return cachedEvdevSwitch.value;
	}
	const entries = await listDirNamesAsync('/sys/class/input');
	const inputs = entries.filter((n) => /^input\d+$/.test(n));
	for (const inputName of inputs) {
		const base = `/sys/class/input/${inputName}`;
		const target = resolveRealpathSafe(base);
		const [nameRaw, busTypeRaw, evRaw, swRaw] = await Promise.all([
			readFileTextAsync(`${base}/name`, cancellable),
			readFileTextAsync(`${base}/id/bustype`, cancellable),
			readFileTextAsync(`${base}/capabilities/ev`, cancellable),
			readFileTextAsync(`${base}/capabilities/sw`, cancellable)
		]);
		const devName = (nameRaw ?? '').trim();
		const busType = (busTypeRaw ?? '').trim().toLowerCase();
		if (isVirtualUinputDevice(target, devName, busType)) continue;

		const evWords = (evRaw ?? '').trim().split(/\s+/).filter(Boolean);
		const swWords = (swRaw ?? '').trim().split(/\s+/).filter(Boolean);
		const evVal = parseInt(evWords[evWords.length - 1] ?? '0', 16);
		const swVal = parseInt(swWords[swWords.length - 1] ?? '0', 16);
		if (Number.isFinite(evVal) && Number.isFinite(swVal) && (evVal & 0x20) !== 0 && (swVal & 0x02) !== 0) {
			cachedEvdevSwitch = { value: true, at: Date.now() };
			return true;
		}
	}
	cachedEvdevSwitch = { value: false, at: Date.now() };
	return false;
}

/**
 * Inspects `/sys/class/input/input*` asynchronously to determine whether a real
 * (non-virtual, non-`uinput`) physical keyboard is currently attached, explicitly ignoring
 * virtual `uinput` keyboards and pointer devices (`keyd`, `ydotool`, `libei`, `/virtual/input/`).
 */
async function detectPhysicalKeyboardAttached(cancellable: any): Promise<boolean> {
	const entries = await listDirNamesAsync('/sys/class/input');
	const inputs = entries.filter((n) => /^input\d+$/.test(n));
	if (inputs.length === 0) return false;

	const checks = await Promise.all(
		inputs.map(async (inputName): Promise<boolean> => {
			const base = `/sys/class/input/${inputName}`;
			const target = resolveRealpathSafe(base);

			const [nameRaw, busTypeRaw, evCapsRaw, keyCapsRaw] = await Promise.all([
				readFileTextAsync(`${base}/name`, cancellable),
				readFileTextAsync(`${base}/id/bustype`, cancellable),
				readFileTextAsync(`${base}/capabilities/ev`, cancellable),
				readFileTextAsync(`${base}/capabilities/key`, cancellable)
			]);

			const devName = (nameRaw ?? '').trim();
			const busType = (busTypeRaw ?? '').trim().toLowerCase();

			// Explicit uinput / virtual pointer & keyboard filter (fixes KDE Plasma's keyd trap!)
			if (!devName || isVirtualUinputDevice(target, devName, busType)) return false;

			// Must advertise EV_KEY (bit 1 -> 0x02) and full alphanumeric key range
			const evVal = parseInt((evCapsRaw ?? '0').trim(), 16);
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
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.find_program_in_path) return null;
	return (
		GLib.find_program_in_path('wvkbd-mobintl') ||
		GLib.find_program_in_path('wvkbd') ||
		null
	);
}

class TabletSensorsInputProvider implements InputModeContract {
	readonly id = 'tablet-sensors';
	readonly apiVersion = 1 as const;

	tabletMode = $state(false);
	hasTouch = $state(false);
	hasStylus = $state(false);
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
	#cancellable: any = null;

	// Gdk.Seat tracking
	#display: any = null;
	#displaySignalIds: number[] = [];
	#seat: any = null;
	#seatSignalIds: number[] = [];
	#recheckTimerId: number | null = null;
	#recheckFallbackTimer: ReturnType<typeof setTimeout> | null = null;

	// Hardware tablet-mode switch monitor (sysfs + zero-idle-CPU evdev SW_TABLET_MODE helper)
	#switchPath: string | null = null;
	#switchMonitor: any = null;
	#switchMonitorSignalId: number | null = null;
	#evdevProc: any = null;
	#evdevStdin: any = null;
	#evdevStdout: any = null;
	#evdevCancellable: any = null;
	#evdevActive = false;
	#evdevTabletState: boolean | null = null;

	// iio-sensor-proxy (`net.hadess.SensorProxy`)
	#sensorProxy: DbusProxy | null = null;
	#unwatchSensorProxy: (() => void) | null = null;
	#claimedAccel = false;
	#claimedLight = false;

	// OSK backends
	#oskProxy: DbusProxy | null = null;
	#unwatchPuriOsk: (() => void) | null = null;
	#unwatchMaliitOsk: (() => void) | null = null;
	#wvkbdBinary: string | null = null;
	#wvkbdProc: any = null;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#cfg = (ctx.config ?? {}) as InputModeProviderConfig;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		const Gio = getGI('Gio', '2.0');
		this.#cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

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
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

		this.#clearRecheckTimer();
		this.#unbindSeatCapabilities();
		this.#stopEvdevSwitchMonitor();
		this.#teardownSwitchMonitor();
		this.#releaseSensorClaims();

		this.#unwatchSensorProxy?.();
		this.#unwatchSensorProxy = null;
		this.#sensorProxy?.destroy();
		this.#sensorProxy = null;

		this.#unwatchPuriOsk?.();
		this.#unwatchPuriOsk = null;
		this.#unwatchMaliitOsk?.();
		this.#unwatchMaliitOsk = null;
		this.#oskProxy?.destroy();
		this.#oskProxy = null;

		this.#stopManagedWvkbd();
		this.hasAccelerometer = false;
		this.ambientLux = null;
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

		if (this.oskBackend === 'squeekboard' || this.oskBackend === 'phosh-osk-stevia') {
			try {
				await this.#oskProxy?.call('SetVisible', '(b)', [true], 2000);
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

		if (this.oskBackend === 'squeekboard' || this.oskBackend === 'phosh-osk-stevia') {
			try {
				await this.#oskProxy?.call('SetVisible', '(b)', [false], 2000);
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
		const Gdk = getGI('Gdk', '4.0');
		const display = Gdk?.Display?.get_default?.();
		if (!display) return;
		this.#display = display;

		const readCaps = () => {
			const seat = display.get_default_seat?.();
			const caps = Number(seat?.get_capabilities?.() ?? 0);
			const Caps = Gdk?.SeatCapabilities;
			const TOUCH = Caps?.TOUCH ?? 2;
			const TABLET_STYLUS = Caps?.TABLET_STYLUS ?? 4;
			this.hasTouch = (caps & TOUCH) !== 0;
			this.hasStylus = (caps & TABLET_STYLUS) !== 0;
		};

		const rebindSeat = () => {
			this.#unbindCurrentSeat();
			const seat = display.get_default_seat?.();
			readCaps();
			if (!seat || typeof seat.connect !== 'function') return;
			this.#seat = seat;
			for (const sig of ['device-added', 'device-removed', 'tool-added', 'tool-removed']) {
				try {
					this.#seatSignalIds.push(
						seat.connect(sig, () => {
							if (!this.#started || this.#runSeq !== seq) return;
							readCaps();
							this.#scheduleTabletModeRecheck(seq);
						})
					);
				} catch {
					// ignore
				}
			}
		};

		rebindSeat();
		if (typeof display.connect === 'function') {
			for (const sig of ['seat-added', 'seat-removed']) {
				try {
					this.#displaySignalIds.push(
						display.connect(sig, () => {
							if (!this.#started || this.#runSeq !== seq) return;
							rebindSeat();
							this.#scheduleTabletModeRecheck(seq);
						})
					);
				} catch {
					// ignore
				}
			}
		}
	}

	#unbindCurrentSeat(): void {
		if (this.#seat) {
			for (const id of this.#seatSignalIds) {
				try {
					this.#seat.disconnect?.(id);
				} catch {
					// ignore
				}
			}
		}
		this.#seatSignalIds = [];
		this.#seat = null;
	}

	#unbindSeatCapabilities(): void {
		this.#unbindCurrentSeat();
		if (this.#display) {
			for (const id of this.#displaySignalIds) {
				try {
					this.#display.disconnect?.(id);
				} catch {
					// ignore
				}
			}
		}
		this.#displaySignalIds = [];
		this.#display = null;
	}

	#clearRecheckTimer(): void {
		removeGlibSource(this.#recheckTimerId);
		this.#recheckTimerId = null;
		if (this.#recheckFallbackTimer !== null) {
			clearTimeout(this.#recheckFallbackTimer);
			this.#recheckFallbackTimer = null;
		}
	}

	#scheduleTabletModeRecheck(seq: number): void {
		this.#clearRecheckTimer();
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			this.#recheckTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 250, () => {
				this.#recheckTimerId = null;
				if (this.#started && this.#runSeq === seq) {
					void this.#evaluateTabletMode(seq);
				}
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			this.#recheckFallbackTimer = setTimeout(() => {
				this.#recheckFallbackTimer = null;
				if (this.#started && this.#runSeq === seq) {
					void this.#evaluateTabletMode(seq);
				}
			}, 250);
		}
	}

	async #setupTabletModeDetection(seq: number): Promise<void> {
		if (typeof this.#cfg.tabletMode === 'boolean') {
			this.#setTabletMode(this.#cfg.tabletMode);
			return;
		}

		const [switchPath, hasEvdevSwitch] = await Promise.all([
			findPlatformTabletSwitchPath(),
			hasEvdevTabletModeSwitch(this.#cancellable)
		]);
		if (!this.#started || this.#runSeq !== seq) return;

		this.#switchPath = switchPath;
		if (hasEvdevSwitch) {
			this.#startEvdevSwitchMonitor(seq);
		}
		if (switchPath) {
			this.#watchSwitchFile(switchPath, seq);
		}
		await this.#evaluateTabletMode(seq);
	}

	#startEvdevSwitchMonitor(seq: number): boolean {
		this.#stopEvdevSwitchMonitor();
		const bin = findNativeBinary('shell-tablet-switch');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!bin || !Gio?.SubprocessLauncher || !Gio?.DataInputStream) {
			return false;
		}

		try {
			// Pass STDIN_PIPE so shell-tablet-switch exits cleanly on POLLHUP if parent terminates
			const launcher = createCleanLauncher(
				Gio,
				GLib,
				Gio.SubprocessFlags.STDIN_PIPE |
					Gio.SubprocessFlags.STDOUT_PIPE |
					Gio.SubprocessFlags.STDERR_SILENCE
			);
			const proc = launcher.spawnv([bin]);
			const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
			const stdout = new Gio.DataInputStream({
				base_stream: proc.get_stdout_pipe(),
				close_base_stream: true
			});

			this.#evdevProc = proc;
			this.#evdevStdin = proc.get_stdin_pipe();
			this.#evdevStdout = stdout;
			this.#evdevCancellable = cancellable;
			this.#evdevActive = true;
			this.#evdevTabletState = null;

			proc.wait_async?.(null, () => {
				const unexpected = this.#evdevProc === proc;
				if (unexpected) {
					this.#evdevProc = null;
					this.#evdevActive = false;
					this.#evdevTabletState = null;
					try {
						this.#evdevCancellable?.cancel?.();
					} catch {
						// ignore
					}
					this.#evdevCancellable = null;
					closeStreamSafe(this.#evdevStdin);
					this.#evdevStdin = null;
					closeStreamSafe(this.#evdevStdout);
					this.#evdevStdout = null;
				}
				// Seamlessly fall back to sysfs + detachable-keyboard heuristic (e.g. exit code 2: no readable evdev device)
				if (unexpected && this.#started && this.#runSeq === seq) {
					void this.#evaluateTabletMode(seq);
				}
			});

			const readNext = () => {
				if (this.#evdevProc !== proc || !this.#started || this.#runSeq !== seq) return;
				stdout.read_line_async(
					GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
					cancellable,
					(_s: any, res: any) => {
						if (this.#evdevProc !== proc || !this.#started || this.#runSeq !== seq) return;
						try {
							const [line] = stdout.read_line_finish_utf8(res);
							if (line === null) return;
							const trimmed = line.trim();
							if (trimmed) {
								try {
									const parsed = JSON.parse(trimmed) as { tablet?: unknown };
									if (typeof parsed?.tablet === 'boolean') {
										this.#evdevTabletState = parsed.tablet;
										if (typeof this.#cfg.tabletMode !== 'boolean') {
											this.#setTabletMode(parsed.tablet);
										}
									}
								} catch {
									// ignore malformed line
								}
							}
							readNext();
						} catch {
							// Cancelled or EOF; wait_async handles fallback cleanly
						}
					}
				);
			};
			readNext();
			return true;
		} catch {
			this.#stopEvdevSwitchMonitor();
			return false;
		}
	}

	#stopEvdevSwitchMonitor(): void {
		this.#evdevActive = false;
		this.#evdevTabletState = null;

		try {
			this.#evdevCancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#evdevCancellable = null;

		closeStreamSafe(this.#evdevStdin);
		this.#evdevStdin = null;
		closeStreamSafe(this.#evdevStdout);
		this.#evdevStdout = null;

		const proc = this.#evdevProc;
		this.#evdevProc = null;
		if (!proc) return;
		try {
			proc.send_signal?.(SIGTERM);
		} catch {
			try {
				proc.force_exit?.();
			} catch {
				// ignore
			}
		}
	}

	#watchSwitchFile(path: string, seq: number): void {
		this.#teardownSwitchMonitor();
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.File?.new_for_path) return;
		try {
			const file = Gio.File.new_for_path(path);
			const mon = file.monitor_file(Gio.FileMonitorFlags?.NONE ?? 0, null);
			this.#switchMonitor = mon;
			this.#switchMonitorSignalId = mon.connect('changed', () => {
				if (this.#started && this.#runSeq === seq) {
					void this.#evaluateTabletMode(seq);
				}
			});
		} catch {
			// sysfs inotify may not be supported on some platform drivers
		}
	}

	#teardownSwitchMonitor(): void {
		if (this.#switchMonitor) {
			if (this.#switchMonitorSignalId !== null) {
				try {
					this.#switchMonitor.disconnect?.(this.#switchMonitorSignalId);
				} catch {
					// ignore
				}
			}
			try {
				this.#switchMonitor.cancel?.();
			} catch {
				// ignore
			}
		}
		this.#switchMonitor = null;
		this.#switchMonitorSignalId = null;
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

		// 2. Hardware platform tablet_mode sysfs switch fallback
		if (this.#switchPath) {
			const raw = await readFileTextAsync(this.#switchPath, this.#cancellable);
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
		const hasRealKeyboard = await detectPhysicalKeyboardAttached(this.#cancellable);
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
					this.#sensorProxy?.destroy();
					this.#sensorProxy = null;
					this.ambientLux = null;
				}
			},
			'system'
		);
	}

	async #connectSensorProxy(seq: number): Promise<void> {
		this.#sensorProxy?.destroy();
		const proxy = createDbusProxy({
			bus: 'system',
			name: SENSOR_PROXY_NAME,
			path: SENSOR_PROXY_PATH,
			iface: SENSOR_PROXY_IFACE
		});
		this.#sensorProxy = proxy;

		proxy.onPropertiesChanged((changed) => {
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
			const props = await proxy.getAll(this.#cancellable);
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
			}
			if (Boolean(props.HasAmbientLight) && props.LightLevel !== undefined) {
				const lux = Number(props.LightLevel);
				if (Number.isFinite(lux) && lux >= 0) {
					this.ambientLux = Math.round(lux * 10) / 10;
					this.#ctx.emit('input-mode:ambient-lux', { lux: this.ambientLux });
				}
			}
		} catch {
			// iio-sensor-proxy unavailable or denied
		}
	}

	async #claimAccelerometer(seq: number, proxy: DbusProxy): Promise<void> {
		try {
			await proxy.call('ClaimAccelerometer', undefined, undefined, 2500, this.#cancellable);
			if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) {
				void proxy.call('ReleaseAccelerometer', undefined, undefined, 1500).catch(() => {});
				return;
			}
			this.#claimedAccel = true;
		} catch {
			this.#claimedAccel = false;
		}
	}

	async #claimLight(seq: number, proxy: DbusProxy): Promise<void> {
		try {
			await proxy.call('ClaimLight', undefined, undefined, 2500, this.#cancellable);
			if (!this.#started || this.#runSeq !== seq || this.#sensorProxy !== proxy) {
				void proxy.call('ReleaseLight', undefined, undefined, 1500).catch(() => {});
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
			void proxy.call('ReleaseAccelerometer', undefined, undefined, 1500).catch(() => {});
		}
		if (hadLight && proxy) {
			void proxy.call('ReleaseLight', undefined, undefined, 1500).catch(() => {});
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
		const compositor = this.#ctx.useOptional<CompositorContract>('compositor');
		if (!compositor?.outputConfig?.setTransform) return;

		const outputs = compositor.outputs ?? [];
		const internal =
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
						this.#oskProxy?.destroy();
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
					if (this.#started && this.#runSeq === seq && !this.oskAvailable) {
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
	}

	async #detectOskBackend(seq: number): Promise<void> {
		const GLib = getGI('GLib', '2.0');

		// 1. Prefer `sm.puri.OSK0` (phosh-osk-stevia / squeekboard)
		const hasPuriOsk = await checkDbusNameOwned('session', PURI_OSK_NAME);
		if (!this.#started || this.#runSeq !== seq) return;
		if (hasPuriOsk) {
			const backendName = GLib?.find_program_in_path?.('phosh-osk-stevia')
				? 'phosh-osk-stevia'
				: 'squeekboard';
			this.#bindPuriOsk(seq, backendName);
			return;
		}

		// 2. `wvkbd-mobintl` / `wvkbd`
		const wvkbdBin = findWvkbdBinary();
		if (wvkbdBin) {
			this.#oskProxy?.destroy();
			this.#oskProxy = null;
			this.#wvkbdBinary = wvkbdBin;
			this.oskAvailable = true;
			this.oskBackend = 'wvkbd';
			return;
		}

		// 3. `maliit-keyboard` (`org.maliit.server`)
		const hasMaliit = await checkDbusNameOwned('session', MALIIT_NAME);
		if (!this.#started || this.#runSeq !== seq) return;
		if (hasMaliit) {
			this.#oskProxy?.destroy();
			this.#oskProxy = null;
			this.oskAvailable = true;
			this.oskBackend = 'maliit';
			return;
		}

		this.#oskProxy?.destroy();
		this.#oskProxy = null;
		this.oskAvailable = false;
		this.oskBackend = null;
		this.oskVisible = false;
	}

	#bindPuriOsk(seq: number, backendName: string): void {
		this.#oskProxy?.destroy();
		const proxy = createDbusProxy({
			bus: 'session',
			name: PURI_OSK_NAME,
			path: PURI_OSK_PATH,
			iface: PURI_OSK_IFACE
		});
		this.#oskProxy = proxy;
		this.oskAvailable = true;
		this.oskBackend = backendName;

		proxy.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('Visible' in changed) {
				this.oskVisible = Boolean(changed.Visible);
			}
		});

		void proxy
			.get<boolean>('Visible', this.#cancellable)
			.then((visible) => {
				if (!this.#started || this.#runSeq !== seq || this.#oskProxy !== proxy) return;
				this.oskVisible = Boolean(visible);
			})
			.catch(() => {
				// ignore
			});
	}

	async #setWvkbdVisible(visible: boolean): Promise<void> {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');

		// If we already manage a live wvkbd process, signal it directly (0 forks!)
		if (this.#wvkbdProc && typeof this.#wvkbdProc.send_signal === 'function') {
			try {
				if (!this.#wvkbdProc.get_if_exited?.() && !this.#wvkbdProc.get_if_signaled?.()) {
					this.#wvkbdProc.send_signal(visible ? SIGUSR2 : SIGUSR1);
					this.oskVisible = visible;
					return;
				}
			} catch {
				this.#wvkbdProc = null;
			}
		}

		const binName = this.#wvkbdBinary?.split('/').pop() ?? 'wvkbd-mobintl';

		// Check if an external wvkbd instance is already running
		try {
			await execAsync(['pkill', visible ? '-USR2' : '-USR1', '-x', binName]);
			this.oskVisible = visible;
			return;
		} catch {
			// No running external wvkbd process
		}

		if (!visible) {
			this.oskVisible = false;
			return;
		}

		// Spawn wvkbd cleanly on first show request
		if (this.#wvkbdBinary && Gio?.SubprocessLauncher) {
			try {
				const launcher = createCleanLauncher(
					Gio,
					GLib,
					Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
				);
				const extraArgs = Array.isArray(this.#cfg.wvkbdArgs)
					? this.#cfg.wvkbdArgs.map(String)
					: [];
				const proc = launcher.spawnv([this.#wvkbdBinary, ...extraArgs]);
				this.#wvkbdProc = proc;
				this.oskVisible = true;
				proc.wait_async?.(null, () => {
					if (this.#wvkbdProc === proc) {
						this.#wvkbdProc = null;
						this.oskVisible = false;
					}
				});
			} catch {
				this.oskVisible = false;
			}
		}
	}

	#stopManagedWvkbd(): void {
		const proc = this.#wvkbdProc;
		this.#wvkbdProc = null;
		if (!proc) return;
		try {
			proc.send_signal?.(SIGTERM);
		} catch {
			try {
				proc.force_exit?.();
			} catch {
				// ignore
			}
		}
	}
}

async function probeTabletOrSensorsAvailable(): Promise<boolean> {
	// 1. iio-sensor-proxy active?
	if (await checkDbusNameOwned('system', SENSOR_PROXY_NAME)) return true;

	// 2. Touch or stylus present on GDK seat?
	try {
		const Gdk = getGI('Gdk', '4.0');
		const seat = Gdk?.Display?.get_default?.()?.get_default_seat?.();
		const caps = Number(seat?.get_capabilities?.() ?? 0);
		const TOUCH = Gdk?.SeatCapabilities?.TOUCH ?? 2;
		const STYLUS = Gdk?.SeatCapabilities?.TABLET_STYLUS ?? 4;
		if ((caps & (TOUCH | STYLUS)) !== 0) return true;
	} catch {
		// ignore
	}

	// 3. Hardware tablet_mode switch or evdev SW_TABLET_MODE present?
	if ((await findPlatformTabletSwitchPath()) !== null) return true;
	if (await hasEvdevTabletModeSwitch(null)) return true;

	// 4. Wayland OSK available?
	if (await checkDbusNameOwned('session', PURI_OSK_NAME)) return true;
	if (findWvkbdBinary() !== null) return true;
	if (await checkDbusNameOwned('session', MALIIT_NAME)) return true;

	return false;
}

export const tabletSensorsModule: ModuleBehavior = {
	probe: probeTabletOrSensorsAvailable,
	async start(ctx: ModuleContext) {
		const instance = new TabletSensorsInputProvider(ctx);
		await instance.start();
		ctx.provide<InputModeContract>('input-mode', instance);
		return () => instance.stop();
	}
};

export default tabletSensorsModule;
