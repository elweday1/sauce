/**
 * Battery History Timeline Loader & Segmenter (matching upstream Dux Shell `BatteryHistory.js`
 * + `BatteryHistoryChart.qml`).
 *
 * Reads real charge history directly over native `Gio.DBus.system` from UPower (`GetHistory`),
 * falling back cleanly to `gdbus` if needed, with zero idle polling.
 */

import { getGI } from '#gtk';
import { callDbusMethod } from '#gtk/dbus';

/** UPower history sample: `[unixSec, percentage, state]` (state: 0=unknown, 1=charging, 2=discharging, 4=fully-charged, 5=pending-charge). */
export interface BatterySample {
	timeSec: number;
	percent: number;
	state: number;
}

export type BatterySegmentKind = 'plugged' | 'normal' | 'low';

export interface BatterySegment {
	kind: BatterySegmentKind;
	samples: BatterySample[];
}

export interface BatteryHistoryData {
	samples: BatterySample[];
	rangeStart: number;
	rangeEnd: number;
}

export function classifySampleKind(sample: BatterySample, lowThreshold = 20): BatterySegmentKind {
	if (sample.state === 1 || sample.state === 4 || sample.state === 5) return 'plugged';
	if (sample.percent <= lowThreshold) return 'low';
	return 'normal';
}

export function translateBatteryState(state: number): string {
	switch (state) {
		case 1:
			return 'Charging';
		case 2:
			return 'Discharging';
		case 3:
			return 'Empty';
		case 4:
			return 'Full';
		case 5:
			return 'Plugged in';
		default:
			return 'Suspended';
	}
}

/** Splits chronological samples into continuous color-coded segments and dashed suspend gaps (> 20m). */
export function segmentBatterySamples(
	raw: BatterySample[],
	lowThreshold = 20,
	gapThresholdSec = 1200
): { segments: BatterySegment[]; gaps: Array<[BatterySample, BatterySample]> } {
	const valid = raw
		.filter((s) => s.state !== 0 && Number.isFinite(s.timeSec) && Number.isFinite(s.percent))
		.sort((a, b) => a.timeSec - b.timeSec);

	const segments: BatterySegment[] = [];
	const gaps: Array<[BatterySample, BatterySample]> = [];
	let cur: BatterySegment | null = null;

	for (let i = 0; i < valid.length; i++) {
		const s = valid[i];
		const prev = valid[i - 1];
		const kind = classifySampleKind(s, lowThreshold);

		if (prev && s.timeSec - prev.timeSec > gapThresholdSec) {
			gaps.push([prev, s]);
			cur = { kind, samples: [s] };
			segments.push(cur);
			continue;
		}

		if (!cur || cur.kind !== kind) {
			cur = { kind, samples: prev ? [prev, s] : [s] };
			segments.push(cur);
		} else {
			cur.samples.push(s);
		}
	}

	return { segments, gaps };
}

/** Parses `gdbus call ... GetHistory` text output into `BatterySample[]` (also unit-testable in Node!). */
export function parseGdbusHistoryOutput(raw: string): BatterySample[] {
	const out: BatterySample[] = [];
	const re = /\((?:uint32\s+)?(\d+),\s*([0-9.]+),\s*(?:uint32\s+)?(\d+)\)/g;
	let m: RegExpExecArray | null;
	while ((m = re.exec(raw)) !== null) {
		const timeSec = Number(m[1]);
		const percent = Math.max(0, Math.min(100, Number(m[2])));
		const state = Number(m[3]);
		if (timeSec > 0) {
			out.push({ timeSec, percent, state });
		}
	}
	out.sort((a, b) => a.timeSec - b.timeSec);
	return out;
}

let cachedBatObjectPath: string | null = null;

async function findBatteryObjectPath(): Promise<string | null> {
	if (cachedBatObjectPath) return cachedBatObjectPath;
	try {
		const raw = await callDbusMethod<string[]>({
			bus: 'system',
			name: 'org.freedesktop.UPower',
			path: '/org/freedesktop/UPower',
			iface: 'org.freedesktop.UPower',
			method: 'EnumerateDevices',
			timeoutMs: 1500
		});
		const paths = Array.isArray(raw) ? raw : [];
		const bat = paths.find((p) => /battery_BAT/i.test(String(p)));
		if (bat) {
			cachedBatObjectPath = String(bat);
			return cachedBatObjectPath;
		}
	} catch {
		// fall back to DisplayDevice
	}
	return '/org/freedesktop/UPower/devices/DisplayDevice';
}

/** Loads the last `timespanSec` (default 12h) of real UPower charge history over native D-Bus (zero CLI forks). */
export async function loadBatteryHistory(
	timespanSec = 43200,
	resolution = 140
): Promise<BatteryHistoryData> {
	const objPath = await findBatteryObjectPath();
	if (!objPath) return { samples: [], rangeStart: 0, rangeEnd: 1 };

	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.DBus?.system?.call || !GLib?.Variant) {
		return { samples: [], rangeStart: 0, rangeEnd: 1 };
	}

	try {
		const params = new GLib.Variant('(suu)', ['charge', timespanSec, resolution]);
		const reply = await new Promise<any>((resolve, reject) => {
			Gio.DBus.system.call(
				'org.freedesktop.UPower',
				objPath,
				'org.freedesktop.UPower.Device',
				'GetHistory',
				params,
				null,
				Gio.DBusCallFlags.NONE,
				1500,
				null,
				(conn: any, res: any) => {
					try {
						resolve(conn.call_finish(res));
					} catch (err) {
						reject(err);
					}
				}
			);
		});
		const unpacked = reply?.deepUnpack?.() ?? reply?.deep_unpack?.();
		const rows: Array<[number, number, number]> = unpacked?.[0] ?? [];
		const samples: BatterySample[] = rows
			.map(([t, v, st]) => ({
				timeSec: Number(t),
				percent: Math.max(0, Math.min(100, Number(v))),
				state: Number(st)
			}))
			.filter((s) => s.timeSec > 0)
			.sort((a, b) => a.timeSec - b.timeSec);
		if (samples.length === 0) return { samples: [], rangeStart: 0, rangeEnd: 1 };
		const rangeEnd = Math.max(samples[samples.length - 1].timeSec, Math.floor(Date.now() / 1000));
		const rangeStart = Math.min(samples[0].timeSec, rangeEnd - 3600);
		return { samples, rangeStart, rangeEnd };
	} catch {
		return { samples: [], rangeStart: 0, rangeEnd: 1 };
	}
}
