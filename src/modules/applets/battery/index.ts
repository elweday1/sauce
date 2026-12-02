/**
 * Uniform Battery, Power & Declarative Hardware Applet Module (`src/modules/applets/battery/index.ts`).
 *
 * - Requires `'battery'`, enhances `'hardware'`, `'session'`, and `'brightness'`.
 * - ZERO vendor hardcoding: renders any `HardwareContract` provider (`rog-z13`, `standard-linux`, etc.)
 *   generically via `powerProfiles`, `chargeLimit`, `keyboardBacklight`, `telemetry[]`, and `controls[]`.
 * - ZERO import-time side effects.
 */

import type { BatteryHistoryPoint } from '#modules/upower/types';
import type { PowerProfileId } from '#modules/rog-z13/types';
import type { ModuleBehavior, ModuleContext } from '#host';
import { batteryLevelIcon } from '#ui';
import type { BatteryHistoryData, BatterySample } from './battery-history.ts';

export interface BatteryConfig {
	showWatts?: boolean;
	'show-watts'?: boolean;
	lowThreshold?: number;
	'low-threshold'?: number;
	criticalThreshold?: number;
	'critical-threshold'?: number;
}

let activeCtx: ModuleContext<BatteryConfig> | null = null;

export function getBatteryContext(): ModuleContext<BatteryConfig> | null {
	return activeCtx;
}

export function resolveBatteryIcon(percent: number, charging: boolean, pluggedIn: boolean): string {
	if (charging) return 'battery_charging_full';
	if (pluggedIn && percent >= 95) return 'battery_full';
	return batteryLevelIcon(percent);
}

export function formatRemainingTime(seconds: number | null, charging: boolean): string {
	if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return '';
	const totalMins = Math.round(seconds / 60);
	const h = Math.floor(totalMins / 60);
	const m = totalMins % 60;
	const span = h > 0 ? `${h}h ${m}m` : `${m}m`;
	return charging ? `${span} until full` : `${span} remaining`;
}

export function formatProfileLabel(id: PowerProfileId): string {
	switch (id) {
		case 'power-saver':
			return 'Saver';
		case 'balanced':
			return 'Balanced';
		case 'performance':
			return 'Perf';
		default:
			return String(id)
				.replace(/[-_]+/g, ' ')
				.replace(/\b\w/g, (ch) => ch.toUpperCase());
	}
}

export function formatProfileIcon(id: PowerProfileId): string {
	switch (id) {
		case 'power-saver':
			return 'eco';
		case 'balanced':
			return 'balance';
		case 'performance':
			return 'bolt';
		default:
			return 'tune';
	}
}

/** Adapts `BatteryContract.history` points into `#ui/BatteryHistoryChart` samples. */
export function toBatteryHistoryChartData(points: readonly BatteryHistoryPoint[]): BatteryHistoryData {
	const nowSec = Math.floor(Date.now() / 1000);
	if (points.length === 0) {
		return { samples: [], rangeStart: nowSec - 14400, rangeEnd: nowSec };
	}
	const samples: BatterySample[] = points
		.filter((p) => Number.isFinite(p.timestampMs) && Number.isFinite(p.percent))
		.map((p) => ({
			timeSec: Math.round(p.timestampMs / 1000),
			percent: Math.max(0, Math.min(100, p.percent)),
			state: p.charging ? (p.percent >= 99 ? 4 : 1) : 2
		}))
		.sort((a, b) => a.timeSec - b.timeSec);

	const rangeStart = samples[0]?.timeSec ?? nowSec - 14400;
	const rangeEnd = Math.max(nowSec, samples[samples.length - 1]?.timeSec ?? nowSec);
	return { samples, rangeStart, rangeEnd };
}

export const batteryModule: ModuleBehavior<BatteryConfig> = {
	surfaces: {
		pill: () => import('./BatteryPill.svelte').then((m) => m.default),
		tile: () => import('./BatteryTile.svelte').then((m) => m.default),
		panel: () => import('./BatteryPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	start(ctx) {
		activeCtx = ctx;
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
		});
	}
};

export default batteryModule;
