/**
 * Generic Vendor-Agnostic Hardware Telemetry Bar Applet (`src/modules/applets/hardware/index.ts`).
 *
 * - Requires `'hardware'` (100% vendor-neutral: zero hardware/model hardcoding!).
 * - Renders a sleek bar pill when `hardware.telemetry.length > 0` or `hardware.powerProfiles`
 *   is active, and auto-hides cleanly on machines with neither.
 * - ZERO import-time side effects.
 */

import type { HardwareSensor, PowerProfileId } from './deps.types.ts';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { createConfigRevision } from '#ui';

export const { configRevision, watchModuleConfig } = createConfigRevision();

export interface HardwarePillConfig {
	/** Optional preferred sensor ID from `hardware.telemetry` to feature on the bar pill. */
	sensorId?: string;
	'sensor-id'?: string;
}

let activeCtx: ModuleContext<HardwarePillConfig> | null = null;

/** Resolves the user-pinned bar sensor ID (empty / whitespace means automatic selection). */
export function resolvePreferredSensorId(
	config?: Partial<HardwarePillConfig> | null,
	ctxConfig?: Partial<HardwarePillConfig> | null
): string | undefined {
	const raw = config?.sensorId ?? config?.['sensor-id'] ?? ctxConfig?.sensorId ?? ctxConfig?.['sensor-id'];
	const clean = typeof raw === 'string' ? raw.trim() : '';
	return clean || undefined;
}

export function getHardwareContext(): ModuleContext<HardwarePillConfig> | null {
	return activeCtx;
}

/** Picks the highest-priority sensor from `hardware.telemetry` (explicit preference -> alert severity -> first sensor). */
export function selectPrimaryHardwareSensor(
	sensors: readonly HardwareSensor[],
	preferredId?: string
): HardwareSensor | null {
	if (!sensors || sensors.length === 0) return null;
	if (preferredId) {
		const match = sensors.find((s) => s.id === preferredId);
		if (match) return match;
	}
	const danger = sensors.find((s) => s.severity === 'danger');
	if (danger) return danger;
	const warn = sensors.find((s) => s.severity === 'warn');
	if (warn) return warn;
	return sensors[0] ?? null;
}

export function formatHardwareSensorReading(sensor: HardwareSensor): string {
	if (sensor.value === undefined || sensor.value === null) return '';
	return `${sensor.value}${sensor.unit ?? ''}`.trim();
}

export function resolveHardwareCapThresholds(availableThresholds?: readonly number[]): {
	thresholds: number[];
	defaultCap: number;
} {
	const thresholds = Array.from(
		new Set(
			(availableThresholds ?? []).filter(
				(t) => typeof t === 'number' && Number.isFinite(t) && t > 0 && t < 100
			)
		)
	).sort((a, b) => a - b);
	const defaultCap = thresholds.includes(80) ? 80 : (thresholds[0] ?? 80);
	return { thresholds, defaultCap };
}

export function formatHardwareProfileLabel(id: PowerProfileId): string {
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

export function formatHardwareProfileIcon(id: PowerProfileId): string {
	switch (id) {
		case 'power-saver':
			return 'eco';
		case 'balanced':
			return 'balance';
		case 'performance':
			return 'bolt';
		default:
			return 'deployed_code';
	}
}

export const hardwareModule: ModuleBehavior<HardwarePillConfig> = {
	surfaces: {
		pill: () => import('./HardwarePill.svelte').then((m) => m.default)
	},
	settings: defineSettings({
		moduleId: 'hardware',
		page: 'hardware/power',
		groups: [
			{
				id: 'hardware-bar-pill',
				page: 'hardware/power',
				title: 'Bar Telemetry Pill',
				description: 'Choose which platform sensor the hardware pill features in the status bar',
				order: 40,
				fields: [
					owned.text('sensorId', '', {
						label: 'Featured Sensor',
						description:
							'Sensor ID to pin on the bar pill (e.g. a fan, temperature, or GPU sensor listed under Live Hardware Sensors). Leave empty to auto-pick the most urgent sensor.',
						icon: 'sensors',
						placeholder: 'Auto (highest severity)',
						keywords: ['hardware', 'sensor', 'telemetry', 'pill', 'bar', 'temperature', 'fan', 'pin']
					})
				]
			}
		],
		panes: [
			{
				id: 'hardware-power-profiles',
				page: 'hardware/power',
				title: 'Power Profile & Battery Care',
				order: 5,
				seamless: true,
				searchEntries: [
					{
						id: 'power-profile-mode',
						title: 'Power Profile (Power Saver, Balanced, Performance)',
						description: 'Switch system performance and energy profile',
						keywords: ['power', 'profile', 'performance', 'balanced', 'saver', 'eco', 'battery']
					},
					{
						id: 'platform-sensors',
						title: 'Live Hardware Sensors',
						description: 'Live temperature, fan, and vendor telemetry readings',
						keywords: ['sensor', 'telemetry', 'temperature', 'fan', 'thermal', 'hardware']
					},
					{
						id: 'battery-charge-limit',
						title: 'Battery Charge Limit',
						description: 'Cap maximum battery charge percentage to preserve battery health',
						keywords: ['battery', 'charge', 'limit', 'threshold', '80%', 'conservation', 'health']
					}
				],
				load: () => import('./HardwarePowerPane.svelte').then((m) => m.default)
			}
		]
	}),
	start(ctx) {
		activeCtx = ctx;
		// `sensorId` is read reactively by the pill through the shared config revision.
		watchModuleConfig(ctx);
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
		});
	}
};

export default hardwareModule;
