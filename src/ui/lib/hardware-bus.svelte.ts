/**
 * Pure Event-Bus Reactive Hardware Client (`src/ui/lib/hardware-bus.svelte.ts`).
 *
 * Zero `CapabilityRegistry` or `ctx.use('hardware')` coupling:
 * - Reads retained `hardware:power-profiles`, `hardware:telemetry`, `hardware:controls`,
 *   and `hardware:charge-limit` handles from any active hardware module (`standard-linux`, `rog-z13`, etc.).
 * - Dispatches `hardware:set-power-profile`, `hardware:set-charge-limit`, and `hardware:refresh` intents.
 */

import type { ModuleContext } from '#host';
import { createRetainedList, createRetainedValue } from './bus-state.svelte.ts';

export interface HardwareBusClient {
	readonly active: boolean;
	readonly deviceName: string;
	readonly telemetry: readonly any[];
	readonly controls: readonly any[];
	readonly powerProfiles: {
		readonly active: string;
		readonly available: readonly string[];
		readonly performanceDegraded: string | null;
		readonly activeHolds: readonly any[];
		set(profile: string): Promise<void>;
	} | null;
	readonly chargeLimit: {
		readonly supported: boolean;
		readonly enabled: boolean;
		readonly threshold: number;
		readonly availableThresholds?: readonly number[];
		set(enabled: boolean, threshold?: number): Promise<void>;
	} | null;
	refresh(): Promise<void>;
	dispose(): void;
}

export function createHardwareBusClient(
	ctx: Pick<ModuleContext, 'on' | 'emit'> | null | undefined
): HardwareBusClient {
	const pp = createRetainedValue<{
		deviceName?: string;
		active?: string;
		available?: readonly string[];
		performanceDegraded?: string | null;
		activeHolds?: readonly any[];
	}>(ctx, 'hardware:power-profiles', {
		deviceName: 'Linux',
		active: 'balanced',
		available: [],
		performanceDegraded: null,
		activeHolds: []
	});

	const tel = createRetainedList<{ source?: string; sensors?: readonly any[] }>(
		ctx,
		'hardware:telemetry'
	);
	const ctrls = createRetainedList<{ source?: string; controls?: readonly any[] }>(
		ctx,
		'hardware:controls'
	);
	const cl = createRetainedValue<{
		supported?: boolean;
		enabled?: boolean;
		threshold?: number;
		availableThresholds?: readonly number[];
	}>(ctx, 'hardware:charge-limit', {
		supported: false,
		enabled: false,
		threshold: 100,
		availableThresholds: []
	});

	return {
		get active() {
			return pp.active || tel.items.length > 0 || cl.active;
		},
		get deviceName() {
			return pp.value.deviceName || 'Linux';
		},
		get telemetry() {
			return tel.items.flatMap((e) => [...(e.sensors ?? [])]);
		},
		get controls() {
			return ctrls.items.flatMap((e) => [...(e.controls ?? [])]);
		},
		get powerProfiles() {
			const avail = pp.value.available ?? [];
			if (avail.length === 0) return null;
			return {
				active: pp.value.active ?? 'balanced',
				available: avail,
				performanceDegraded: pp.value.performanceDegraded ?? null,
				activeHolds: pp.value.activeHolds ?? [],
				async set(profile: string) {
					ctx?.emit('hardware:set-power-profile', { profile });
				}
			};
		},
		get chargeLimit() {
			if (!cl.value.supported) return null;
			return {
				supported: true,
				enabled: Boolean(cl.value.enabled),
				threshold: cl.value.threshold ?? 100,
				availableThresholds: cl.value.availableThresholds,
				async set(enabled: boolean, threshold?: number) {
					ctx?.emit('hardware:set-charge-limit', { enabled, threshold });
				}
			};
		},
		async refresh() {
			ctx?.emit('hardware:refresh', {});
		},
		dispose() {
			pp.dispose();
			tel.dispose();
			ctrls.dispose();
			cl.dispose();
		}
	};
}
