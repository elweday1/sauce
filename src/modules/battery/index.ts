/**
 * Uniform Battery, Power & Declarative Hardware Applet Module (`src/modules/battery/index.ts`).
 *
 * - Provides `'battery'`, enhances `'hardware'`, `'session'`, and `'brightness'`.
 * - ZERO vendor hardcoding: renders any `HardwareContract` provider (`rog-z13`, `standard-linux`, etc.)
 *   generically via `powerProfiles`, `chargeLimit`, `keyboardBacklight`, `telemetry[]`, and `controls[]`.
 * - ZERO import-time side effects.
 */

import type { BatteryContract, BatteryHistoryPoint, PowerProfileId } from './deps.types.ts';
import {
	createModuleSlot,
	parseIntOption,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { upowerModule } from './upower-provider.svelte.ts';
import { batteryLevelIcon, registerGlance } from '#ui';
import type { BatteryHistoryData, BatterySample } from './battery-history.ts';

export interface BatteryConfig {
	showWatts?: boolean;
	'show-watts'?: boolean;
	lowThreshold?: number;
	lowBatteryThreshold?: number;
	criticalThreshold?: number;
	criticalBatteryThreshold?: number;
}

export function resolveBatteryThresholds(
	propConfig?: Partial<BatteryConfig> | null,
	ctxConfig?: Partial<BatteryConfig> | null
): { lowThreshold: number; criticalThreshold: number } {
	const lowThreshold = parseIntOption(
		propConfig?.lowThreshold ??
			propConfig?.lowBatteryThreshold ??
			ctxConfig?.lowThreshold ??
			ctxConfig?.lowBatteryThreshold,
		20,
		5,
		40
	);
	const criticalThreshold = parseIntOption(
		propConfig?.criticalThreshold ??
			propConfig?.criticalBatteryThreshold ??
			ctxConfig?.criticalThreshold ??
			ctxConfig?.criticalBatteryThreshold,
		8,
		3,
		lowThreshold - 2
	);
	return { lowThreshold, criticalThreshold };
}

const slot = createModuleSlot<BatteryConfig>();
export const getBatteryContext = slot.get;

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

/** Adapts `BatteryContract.history` points into `./BatteryHistoryChart.svelte` samples. */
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
	settings: upowerModule.settings,
	async start(ctx) {
		slot.bind(ctx);
		const stopUpower = await upowerModule.start?.(ctx as unknown as ModuleContext);
		if (typeof stopUpower === 'function') {
			ctx.scope.add(() => void stopUpower());
		}
		ctx.scope.add(
			registerGlance('battery', {
				glance: () => {
					const battery = ctx.useOptional<BatteryContract>('battery');
					if (!battery?.present) return null;
					const pct = Math.max(0, Math.min(100, Math.round(battery.percent)));
					const onBattery = !battery.charging && !battery.pluggedIn;
					const state = battery.charging ? 'Charging' : battery.pluggedIn ? 'Plugged in' : 'On battery';
					return {
						icon: resolveBatteryIcon(pct, battery.charging, battery.pluggedIn),
						label: `${pct}%`,
						progress: pct / 100,
						tone: onBattery && pct <= 12 ? 'danger' : onBattery && pct <= 25 ? 'warning' : 'success',
						active: battery.charging,
						tooltip: `Battery ${pct}% · ${state}`
					};
				}
			})
		);
	}
};

export default batteryModule;
