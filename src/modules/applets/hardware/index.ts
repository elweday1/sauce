/**
 * Generic Vendor-Agnostic Hardware Telemetry Bar Applet (`src/modules/applets/hardware/index.ts`).
 *
 * - Requires `'hardware'` (100% vendor-neutral: zero hardware/model hardcoding!).
 * - Renders a sleek bar pill when `hardware.telemetry.length > 0` or `hardware.powerProfiles`
 *   is active, and auto-hides cleanly on machines with neither.
 * - ZERO import-time side effects.
 */

import type { HardwareSensor, PowerProfileId } from '#modules/rog-z13/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface HardwarePillConfig {
	/** Optional preferred sensor ID from `hardware.telemetry` to feature on the bar pill. */
	sensorId?: string;
	'sensor-id'?: string;
}

let activeCtx: ModuleContext<HardwarePillConfig> | null = null;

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
	return `${sensor.value}${sensor.unit ?? ''}`.trim();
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
	start(ctx) {
		activeCtx = ctx;
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
		});
	}
};

export default hardwareModule;
