/**
 * Uniform Displays, Brightness & Night Light Applet Module (`src/modules/applets/displays/index.ts`).
 *
 * - Requires `'brightness'`, enhances `'compositor'`, `'night-light'`, `'input-mode'`.
 * - IPC commands: `brightness <n>`, `increment <delta>`, `decrement <delta>`,
 *   `night-light [on|off|toggle]`, `kelvin <k>`, `status` (plus convenience `'brightness'` & `'night'` aliases).
 * - ZERO import-time side effects.
 */

import type { BrightnessContract } from '#modules/brightness/types';
import type { CompositorContract, OutputTransform } from '#modules/niri/types';
import type { NightLightContract } from '#modules/gamma/types';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';

export interface DisplaysConfig {
	stepPercent?: number;
	ddcDebounceMs?: number;
}

let activeCtx: ModuleContext<DisplaysConfig> | null = null;

export function getDisplaysContext(): ModuleContext<DisplaysConfig> | null {
	return activeCtx;
}

export function brightnessIcon(percent: number): string {
	if (percent <= 25) return 'brightness_low';
	if (percent <= 65) return 'brightness_medium';
	return 'brightness_high';
}

const ROTATION_CYCLE: readonly OutputTransform[] = ['normal', '90', '180', '270'];

export function nextOutputTransform(current: OutputTransform): OutputTransform {
	const idx = ROTATION_CYCLE.indexOf(current);
	return ROTATION_CYCLE[(idx + 1) % ROTATION_CYCLE.length] ?? 'normal';
}

export function formatTransformLabel(transform: OutputTransform): string {
	switch (transform) {
		case 'normal':
			return '0°';
		case '90':
			return '90°';
		case '180':
			return '180°';
		case '270':
			return '270°';
		default:
			return transform;
	}
}

function parseToggle(arg: string | undefined, current: boolean): boolean {
	const clean = (arg ?? 'toggle').trim().toLowerCase();
	if (clean === 'on' || clean === 'true' || clean === '1') return true;
	if (clean === 'off' || clean === 'false' || clean === '0') return false;
	return !current;
}

function parseStep(arg: string | undefined, fallback: number): number {
	if (!arg) return fallback;
	const n = Number(arg);
	return Number.isFinite(n) && n > 0 ? Math.round(n) : fallback;
}

function buildStatus(
	brightness: BrightnessContract,
	nightLight?: NightLightContract,
	compositor?: CompositorContract
) {
	return {
		primaryPercent: brightness.primaryPercent,
		autoBrightness: brightness.autoBrightness,
		displays: brightness.displays.map((d) => ({
			id: d.id,
			name: d.name,
			kind: d.kind,
			percent: d.percent
		})),
		nightLight: nightLight
			? {
					enabled: nightLight.enabled,
					kelvin: nightLight.kelvin,
					scheduleMode: nightLight.scheduleMode,
					hdrConflict: nightLight.hdrConflict
				}
			: null,
		outputsCount: compositor?.outputs.length ?? 0
	};
}

export const displaysModule: ModuleBehavior<DisplaysConfig> = {
	surfaces: {
		tile: () => import('./DisplaysTile.svelte').then((m) => m.default),
		panel: () => import('./DisplaysPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'displays',
		page: 'hardware/displays',
		panes: [
			{
				id: 'displays-panel',
				page: 'hardware/displays',
				title: 'Displays & Night Light',
				order: 10,
				searchEntries: [
					{
						id: 'display-resolution',
						title: 'Resolution',
						description: 'Choose output mode resolution per connected monitor',
						keywords: ['display', 'monitor', 'resolution', 'mode', 'screen']
					},
					{
						id: 'display-refresh-rate',
						title: 'Refresh Rate',
						description: 'Select display refresh rate in Hz',
						keywords: ['display', 'refresh', 'rate', 'hz', 'fps']
					},
					{
						id: 'display-scale',
						title: 'Scale',
						description: 'Adjust fractional or integer UI scaling per monitor',
						keywords: ['display', 'scale', 'dpi', 'hidpi', 'fractional']
					},
					{
						id: 'display-vrr',
						title: 'VRR',
						description: 'Toggle Variable Refresh Rate (Adaptive Sync / FreeSync)',
						keywords: ['display', 'vrr', 'adaptive sync', 'freesync', 'gsync']
					},
					{
						id: 'display-night-light',
						title: 'Night Light',
						description: 'Warm color temperature filter and sunset schedule',
						keywords: ['night light', 'blue light', 'kelvin', 'gamma', 'warm']
					},
					{
						id: 'display-auto-rotate',
						title: 'Auto-Rotate',
						description: 'Rotate screen orientation automatically on 2-in-1 and tablet hardware',
						keywords: ['rotate', 'auto-rotate', 'orientation', 'tablet', 'transform']
					},
					{
						id: 'display-brightness',
						title: 'Brightness',
						description: 'Adjust internal backlight and external DDC/CI monitor brightness',
						keywords: ['brightness', 'backlight', 'ddc', 'dim', 'luminance']
					}
				],
				load: () => import('./DisplaysPanel.svelte').then((m) => m.default)
			}
		]
	}),
	start(ctx) {
		activeCtx = ctx;
		ctx.on('monitor-hotplug', (payload) => {
			ctx.emit('displays:refresh', payload);
		});
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
		});
	},
	ipc(ctx) {
		const getBright = () => ctx.use<BrightnessContract>('brightness');
		const getNight = () => ctx.useOptional<NightLightContract>('night-light');
		const getComp = () => ctx.useOptional<CompositorContract>('compositor');
		const resolveDefaultStep = (): number => {
			const ownCfg = ctx.config as Record<string, unknown>;
			const own = Number(
				ownCfg.stepPercent ?? ownCfg['step-percent'] ?? ownCfg.brightnessStep ?? ownCfg['brightness-step']
			);
			if (Number.isFinite(own) && own > 0) return Math.round(own);
			const osdMod = ctx.getActiveModules().find((m) => m.id === 'osd');
			const osdCfg = osdMod?.config as Record<string, unknown> | undefined;
			const fromOsd = Number(osdCfg?.brightnessStep ?? osdCfg?.['brightness-step']);
			if (Number.isFinite(fromOsd) && fromOsd > 0) return Math.round(fromOsd);
			return 5;
		};

		const emitBrightOsd = (b: BrightnessContract) => {
			const pct = Math.max(0, Math.min(100, Math.round(b.primaryPercent)));
			ctx.emit('osd:show', {
				kind: 'meter',
				icon: pct < 30 ? 'brightness_low' : pct < 70 ? 'brightness_medium' : 'brightness_high',
				label: 'Brightness',
				value: pct,
				maxValue: 100,
				displayText: `${pct}%`
			});
		};

		const handlers = {
			async brightness(raw?: string) {
				const b = getBright();
				const n = Number(raw);
				if (!Number.isFinite(n)) {
					throw new Error('Usage: displays brightness <0..100>');
				}
				const clamped = Math.max(1, Math.min(100, Math.round(n)));
				const primary = b.displays.find((d) => d.kind === 'internal') ?? b.displays[0];
				if (primary) {
					await b.setDisplay(primary.id, clamped);
				} else {
					await b.adjustPrimary(clamped - b.primaryPercent);
				}
				emitBrightOsd(b);
				return buildStatus(b, getNight(), getComp());
			},
			async increment(delta?: string) {
				const b = getBright();
				await b.adjustPrimary(parseStep(delta, resolveDefaultStep()));
				emitBrightOsd(b);
				return buildStatus(b, getNight(), getComp());
			},
			async decrement(delta?: string) {
				const b = getBright();
				await b.adjustPrimary(-parseStep(delta, resolveDefaultStep()));
				emitBrightOsd(b);
				return buildStatus(b, getNight(), getComp());
			},
			async 'night-light'(mode?: string) {
				const nl = getNight();
				if (!nl) {
					throw new Error('Night Light provider is not active.');
				}
				const want = parseToggle(mode, nl.enabled);
				await nl.setEnabled(want);
				return buildStatus(getBright(), nl, getComp());
			},
			async kelvin(raw?: string) {
				const nl = getNight();
				if (!nl) {
					throw new Error('Night Light provider is not active.');
				}
				const k = Number(raw);
				if (!Number.isFinite(k)) {
					throw new Error('Usage: displays kelvin <2000..6500>');
				}
				await nl.setKelvin(Math.max(2000, Math.min(6500, Math.round(k))));
				return buildStatus(getBright(), nl, getComp());
			},
			status() {
				return buildStatus(getBright(), getNight(), getComp());
			}
		};

		ctx.registerIpc?.(
			{
				set: (raw?: string) => handlers.brightness(raw),
				brightness: (raw?: string) => handlers.brightness(raw),
				increment: (delta?: string) => handlers.increment(delta),
				decrement: (delta?: string) => handlers.decrement(delta),
				status: () => handlers.status()
			},
			'brightness'
		);

		ctx.registerIpc?.(
			{
				toggle: () => handlers['night-light']('toggle'),
				on: () => handlers['night-light']('on'),
				off: () => handlers['night-light']('off'),
				kelvin: (raw?: string) => handlers.kelvin(raw),
				status: () => handlers.status()
			},
			'night'
		);

		return handlers;
	}
};

export default displaysModule;
