import type { HardwareSensor, PowerProfileId } from './deps.types.ts';
import { createModuleSlot, defineSettings, owned, type ModuleBehavior } from '#host';
import { createConfigRevision } from '#ui';

export const { configRevision, watchModuleConfig } = createConfigRevision();

export interface HardwarePillConfig {
	sensorId?: string;
}

const slot = createModuleSlot<HardwarePillConfig>();
export const getHardwareContext = slot.get;

export function resolvePreferredSensorId(
	config?: Partial<HardwarePillConfig> | null,
	ctxConfig?: Partial<HardwarePillConfig> | null
): string | undefined {
	const raw = config?.sensorId ?? ctxConfig?.sensorId;
	const clean = typeof raw === 'string' ? raw.trim() : '';
	return clean || undefined;
}

export function selectPrimaryHardwareSensor(
	sensors: readonly HardwareSensor[],
	preferredId?: string
): HardwareSensor | null {
	if (!sensors?.length) return null;
	if (preferredId) {
		const match = sensors.find((s) => s.id === preferredId);
		if (match) return match;
	}
	return (
		sensors.find((s) => s.severity === 'danger') ??
		sensors.find((s) => s.severity === 'warn') ??
		sensors[0] ??
		null
	);
}

export function formatHardwareSensorReading(sensor: HardwareSensor): string {
	return sensor.value === undefined || sensor.value === null ? '' : `${sensor.value}${sensor.unit ?? ''}`.trim();
}

export function resolveHardwareCapThresholds(availableThresholds?: readonly number[]): {
	thresholds: number[];
	defaultCap: number;
} {
	const thresholds = Array.from(
		new Set((availableThresholds ?? []).filter((t) => typeof t === 'number' && Number.isFinite(t) && t > 0 && t < 100))
	).sort((a, b) => a - b);
	return { thresholds, defaultCap: thresholds.includes(80) ? 80 : (thresholds[0] ?? 80) };
}

const PROFILE_LABELS: Record<string, string> = { 'power-saver': 'Saver', balanced: 'Balanced', performance: 'Perf' };
const PROFILE_ICONS: Record<string, string> = { 'power-saver': 'eco', balanced: 'balance', performance: 'bolt' };

export function formatHardwareProfileLabel(id: PowerProfileId): string {
	return PROFILE_LABELS[id] ?? String(id).replace(/[-_]+/g, ' ').replace(/\b\w/g, (ch) => ch.toUpperCase());
}

export function formatHardwareProfileIcon(id: PowerProfileId): string {
	return PROFILE_ICONS[id] ?? 'deployed_code';
}

export const hardwareModule: ModuleBehavior<HardwarePillConfig> = {
	surfaces: { pill: () => import('./HardwarePill.svelte').then((m) => m.default) },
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
						placeholder: 'Auto (highest severity)'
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
					{ id: 'power-profile-mode', title: 'Power Profile (Power Saver, Balanced, Performance)', description: 'Switch system performance and energy profile', keywords: ['eco'] },
					{ id: 'platform-sensors', title: 'Live Hardware Sensors', description: 'Live temperature, fan, and vendor telemetry readings', keywords: ['thermal'] },
					{ id: 'battery-charge-limit', title: 'Battery Charge Limit', description: 'Cap maximum battery charge percentage to preserve battery health', keywords: ['80%', 'conservation', 'threshold'] }
				],
				load: () => import('./HardwarePowerPane.svelte').then((m) => m.default)
			}
		]
	}),
	start(ctx) {
		slot.bind(ctx);
		watchModuleConfig(ctx);
	}
};

export default hardwareModule;
