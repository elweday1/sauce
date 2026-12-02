/**
 * First-class `libastal` integration for Svelte 5 + GJS.
 *
 * - `loadAstal(name)` / `getAstalService(name)` safely load any `gi://Astal*` library
 * - `astalBinding(obj, prop, transform?)` is a Svelte 5 reactive counterpart to Astal's `createBinding`
 * - `astalReactive(obj, props)` wraps any Astal singleton service with lazy Svelte 5 reactive getters
 * - Built-in desktop shell helpers (`createMonitors`, `createClock`, `createSystemStats`,
 *   `createBattery`, `createAudio`, `createWorkspaces`) automatically use real `libastal` services
 *   when installed, and fall back gracefully to native Linux/GLib/PipeWire/Niri/Hyprland probes!
 */

import { getGI } from '../runtime/gi.js';
import {
	execAsync,
	glist,
	gprop,
	poll,
	readFileText,
	readFileTextAsync,
	type ReactiveBox,
	type WritableReactiveBox
} from '../reactivity/gobject.js';

export type AstalModuleName =
	| 'Astal'
	| 'AstalIO'
	| 'AstalBattery'
	| 'AstalWp'
	| 'AstalNetwork'
	| 'AstalHyprland'
	| 'AstalMpris'
	| 'AstalNotifd'
	| 'AstalTray'
	| 'AstalBluetooth'
	| 'AstalApps'
	| 'AstalPowerProfiles'
	| 'AstalRiver'
	| 'AstalCava'
	| 'AstalAuth'
	| (string & {});

const DEFAULT_ASTAL_VERSIONS: Record<string, string> = {
	Astal: '4.0',
	AstalIO: '0.1',
	AstalBattery: '0.1',
	AstalWp: '0.1',
	AstalNetwork: '0.1',
	AstalHyprland: '0.1',
	AstalMpris: '0.1',
	AstalNotifd: '0.1',
	AstalTray: '0.1',
	AstalBluetooth: '0.1',
	AstalApps: '0.1',
	AstalPowerProfiles: '0.1',
	AstalRiver: '0.1',
	AstalCava: '0.1',
	AstalAuth: '0.1'
};

/**
 * Safely loads an Astal GI library (e.g. `loadAstal('AstalBattery')`).
 * Returns `null` if the corresponding `libastal` typelib is not installed.
 */
export function loadAstal(moduleName: AstalModuleName, version?: string): any | null {
	return getGI(moduleName, version ?? DEFAULT_ASTAL_VERSIONS[moduleName]);
}

/**
 * Loads an Astal module and returns its default singleton (`get_default()`), or `null` if unavailable.
 */
export function getAstalService(moduleName: AstalModuleName, version?: string): any | null {
	const mod = loadAstal(moduleName, version);
	if (!mod) return null;
	if (typeof mod.get_default === 'function') return mod.get_default();
	// Many Astal modules expose a primary class with `.get_default()` (e.g. `AstalBattery.Device.get_default()`)
	for (const key of Object.keys(mod)) {
		const cls = mod[key];
		if (typeof cls?.get_default === 'function') {
			return cls.get_default();
		}
	}
	return mod;
}

/**
 * Drop-in Svelte 5 reactive counterpart to Astal's `createBinding`.
 */
export function astalBinding<T = any>(
	obj: any,
	prop: string
): WritableReactiveBox<T>;
export function astalBinding<T = any, R = T>(
	obj: any,
	prop: string,
	transform: (val: T) => R
): ReactiveBox<R>;
export function astalBinding<T = any, R = T>(
	obj: any,
	prop: string,
	transform?: (val: T) => R
): WritableReactiveBox<T> | ReactiveBox<R> {
	return transform ? gprop<T, R>(obj, prop, transform) : gprop<T>(obj, prop);
}

/**
 * Wraps any GObject / Astal service into a plain object whose properties are lazy Svelte 5
 * reactive getters (and setters) connected to `notify::<prop>`.
 *
 * ```ts
 * const battery = astalReactive(AstalBattery.get_default(), ['percentage', 'charging', 'isPresent']);
 * // In Svelte: {Math.round(battery.percentage * 100)}%
 * ```
 */
export function astalReactive<K extends string>(
	obj: any,
	propNames: readonly K[]
): Record<K, any> & { readonly raw: any } {
	const boxes = new Map<string, WritableReactiveBox<any>>();
	const wrapper: Record<string, any> = {
		get raw() {
			return obj;
		}
	};

	for (const prop of propNames) {
		const box = gprop(obj, prop);
		boxes.set(prop, box);
		Object.defineProperty(wrapper, prop, {
			enumerable: true,
			get() {
				return box.current;
			},
			set(v: any) {
				box.current = v;
			}
		});
	}

	return wrapper as Record<K, any> & { readonly raw: any };
}

/**
 * Reactive list of connected `Gdk.Monitor` objects (auto-updates when monitors are plugged/unplugged).
 */
export function createMonitors(): ReactiveBox<any[]> {
	const Gdk = getGI('Gdk', '4.0');
	const display = Gdk?.Display?.get_default?.();
	const model = display?.get_monitors?.();
	return glist(model);
}

/**
 * Reactive clock powered by `poll()`.
 */
export function createClock(intervalMs = 1000, format?: (d: Date) => string): ReactiveBox<string> {
	const fmt =
		format ??
		((d: Date) =>
			d.toLocaleTimeString([], {
				hour: '2-digit',
				minute: '2-digit',
				second: intervalMs <= 1000 ? '2-digit' : undefined
			}));
	return poll(intervalMs, fmt(new Date()), () => fmt(new Date()));
}

export interface SystemStats {
	cpuPercent: number;
	memPercent: number;
	memUsedGb: number;
	memTotalGb: number;
	uptimeMinutes: number;
}

async function readProcOrSysAsync(path: string): Promise<string | null> {
	if (getGI('Gio', '2.0')?.File?.new_for_path) {
		return readFileTextAsync(path);
	}
	return readFileText(path);
}

/**
 * Reactive Linux CPU / Memory / Uptime telemetry read directly from `/proc` (zero external deps).
 */
export function createSystemStats(intervalMs = 1500): ReactiveBox<SystemStats> {
	let prevIdle = 0;
	let prevTotal = 0;

	const parse = (
		statText: string | null,
		memText: string | null,
		upText: string | null
	): SystemStats => {
		let cpuPercent = 0;
		if (statText) {
			const firstLine = statText.split('\n')[0] ?? '';
			const parts = firstLine.trim().split(/\s+/).slice(1).map(Number);
			if (parts.length >= 4) {
				const idle = parts[3] + (parts[4] ?? 0);
				const total = parts.reduce((a, b) => a + b, 0);
				if (prevTotal > 0 && total > prevTotal) {
					cpuPercent = Math.round(((total - prevTotal - (idle - prevIdle)) / (total - prevTotal)) * 100);
				}
				prevIdle = idle;
				prevTotal = total;
			}
		}

		let memPercent = 0;
		let memUsedGb = 0;
		let memTotalGb = 0;
		if (memText) {
			const totalMatch = memText.match(/MemTotal:\s+(\d+)/);
			const availMatch = memText.match(/MemAvailable:\s+(\d+)/);
			if (totalMatch && availMatch) {
				const totalKb = Number(totalMatch[1]);
				const availKb = Number(availMatch[1]);
				const usedKb = Math.max(0, totalKb - availKb);
				memTotalGb = +(totalKb / 1024 / 1024).toFixed(1);
				memUsedGb = +(usedKb / 1024 / 1024).toFixed(1);
				memPercent = Math.round((usedKb / totalKb) * 100);
			}
		}

		let uptimeMinutes = 0;
		if (upText) {
			uptimeMinutes = Math.floor(Number(upText.split(/\s+/)[0] || 0) / 60);
		}

		return { cpuPercent, memPercent, memUsedGb, memTotalGb, uptimeMinutes };
	};

	const initial = parse(
		readFileText('/proc/stat'),
		readFileText('/proc/meminfo'),
		readFileText('/proc/uptime')
	);

	const readAsync = async (): Promise<SystemStats> => {
		const [statText, memText, upText] = await Promise.all([
			readProcOrSysAsync('/proc/stat'),
			readProcOrSysAsync('/proc/meminfo'),
			readProcOrSysAsync('/proc/uptime')
		]);
		return parse(statText, memText, upText);
	};

	return poll(intervalMs, initial, readAsync);
}

export interface BatteryState {
	present: boolean;
	percentage: number;
	charging: boolean;
	iconName: string;
	source: 'astal' | 'sysfs' | 'none';
}

/**
 * Reactive battery state: uses `AstalBattery` automatically if installed,
 * otherwise reads `/sys/class/power_supply/BAT*` cleanly without blocking the GTK main loop.
 */
export function createBattery(intervalMs = 5000): ReactiveBox<BatteryState> {
	const astalBat = getAstalService('AstalBattery');
	if (astalBat) {
		const pct = gprop<number>(astalBat, 'percentage');
		const charging = gprop<boolean>(astalBat, 'charging');
		const present = gprop<boolean>(astalBat, 'is-present');
		const icon = gprop<string>(astalBat, 'battery-icon-name');
		return {
			get current(): BatteryState {
				return {
					present: Boolean(present.current),
					percentage: Math.round((pct.current ?? 0) * 100),
					charging: Boolean(charging.current),
					iconName: icon.current || 'battery-good-symbolic',
					source: 'astal'
				};
			}
		};
	}

	const formatBattery = (cap: string | null, rawStatus: string | null): BatteryState | null => {
		if (cap === null) return null;
		const percentage = Math.max(0, Math.min(100, Number(cap.trim()) || 0));
		const status = (rawStatus ?? '').trim();
		const charging = status === 'Charging' || status === 'Full';
		const level =
			percentage >= 90 ? 'full' : percentage >= 60 ? 'good' : percentage >= 25 ? 'low' : 'caution';
		const iconName = charging ? `battery-${level}-charging-symbolic` : `battery-${level}-symbolic`;
		return { present: true, percentage, charging, iconName, source: 'sysfs' };
	};

	const fallbackBattery: BatteryState = {
		present: false,
		percentage: 100,
		charging: false,
		iconName: 'ac-adapter-symbolic',
		source: 'none'
	};

	const readSysfsSync = (): BatteryState => {
		for (const name of ['BAT0', 'BAT1', 'BATT']) {
			const parsed = formatBattery(
				readFileText(`/sys/class/power_supply/${name}/capacity`),
				readFileText(`/sys/class/power_supply/${name}/status`)
			);
			if (parsed) return parsed;
		}
		return fallbackBattery;
	};

	const readSysfsAsync = async (): Promise<BatteryState> => {
		for (const name of ['BAT0', 'BAT1', 'BATT']) {
			const cap = await readProcOrSysAsync(`/sys/class/power_supply/${name}/capacity`);
			if (cap !== null) {
				const status = await readProcOrSysAsync(`/sys/class/power_supply/${name}/status`);
				const parsed = formatBattery(cap, status);
				if (parsed) return parsed;
			}
		}
		return fallbackBattery;
	};

	return poll(intervalMs, readSysfsSync(), readSysfsAsync);
}

export interface AudioState {
	volume: number; // 0..100
	muted: boolean;
	source: 'astal' | 'wpctl' | 'mock';
	setVolume: (percent: number) => void;
	toggleMute: () => void;
}

/**
 * Reactive default speaker audio control: uses `AstalWp` (WirePlumber) when installed,
 * otherwise uses `wpctl` asynchronously (or local state fallback).
 */
export function createAudio(intervalMs = 2000): ReactiveBox<AudioState> {
	const wp = getAstalService('AstalWp');
	const speaker = wp?.audio?.default_speaker ?? wp?.get_default_speaker?.();

	if (speaker) {
		const vol = gprop<number>(speaker, 'volume');
		const muted = gprop<boolean>(speaker, 'mute');
		return {
			get current(): AudioState {
				return {
					volume: Math.round((vol.current ?? 0) * 100),
					muted: Boolean(muted.current),
					source: 'astal',
					setVolume: (pct: number) => {
						speaker.volume = Math.max(0, Math.min(1.5, pct / 100));
					},
					toggleMute: () => {
						speaker.mute = !speaker.mute;
					}
				};
			}
		};
	}

	let fallbackVol = 65;
	let fallbackMuted = false;

	const box = poll(intervalMs, { volume: fallbackVol, muted: fallbackMuted }, async (prev) => {
		try {
			const out = await execAsync(['wpctl', 'get-volume', '@DEFAULT_AUDIO_SINK@']);
			const m = out.match(/Volume:\s*([0-9.]+)/);
			if (m) {
				const volume = Math.round(Number(m[1]) * 100);
				const muted = out.includes('[MUTED]');
				fallbackVol = volume;
				fallbackMuted = muted;
				return { volume, muted };
			}
		} catch {
			// wpctl unavailable; keep local state
		}
		return prev;
	});

	return {
		get current(): AudioState {
			const cur = box.current;
			return {
				volume: cur.volume,
				muted: cur.muted,
				source: 'wpctl',
				setVolume: (pct: number) => {
					const clamped = Math.max(0, Math.min(100, Math.round(pct)));
					fallbackVol = clamped;
					execAsync(['wpctl', 'set-volume', '@DEFAULT_AUDIO_SINK@', `${clamped}%`]).catch(() => {});
				},
				toggleMute: () => {
					fallbackMuted = !fallbackMuted;
					execAsync(['wpctl', 'set-mute', '@DEFAULT_AUDIO_SINK@', 'toggle']).catch(() => {});
				}
			};
		}
	};
}
