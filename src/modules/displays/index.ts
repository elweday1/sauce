/**
 * Uniform Displays, Brightness & Night Light Applet Module (`src/modules/applets/displays/index.ts`).
 *
 * - Requires `'brightness'`, enhances `'compositor'`, `'night-light'`, `'input-mode'`.
 * - IPC commands: `brightness <n>`, `increment <delta>`, `decrement <delta>`,
 *   `night-light [on|off|toggle]`, `kelvin <k>`, `status` (plus convenience `'brightness'` & `'night'` aliases).
 * - ZERO import-time side effects.
 */

import type { BrightnessContract } from './deps.types.ts';
import type { CompositorContract, OutputTransform } from './deps.types.ts';
import type { NightLightContract } from './deps.types.ts';
import { defineSettings, live, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { getSharedWmBusClient } from '#ui';
import { brightnessModule } from './brightness-provider.svelte.ts';

export interface DisplaysConfig {
	/** Brightness step (%) for keys, scroll wheel, and `displays increment|decrement`. */
	stepPercent?: number;
	/** Minimum delay (ms) between DDC/CI writes to an external monitor while dragging. */
	ddcDebounceMs?: number;
	/** Probe and control external monitors via DDC/CI (`ddcutil`). Default on. */
	ddcEnabled?: boolean;
	/** Ambient-light auto-brightness dead-band (%) before the backlight is adjusted. */
	alsHysteresisPercent?: number;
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
	brightness?: BrightnessContract,
	nightLight?: NightLightContract,
	compositor?: CompositorContract
) {
	return {
		primaryPercent: brightness?.primaryPercent ?? 0,
		autoBrightness: brightness?.autoBrightness ?? false,
		displays: (brightness?.displays ?? []).map((d) => ({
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
		pages: [
			{
				id: 'hardware/displays',
				category: 'hardware',
				label: 'Displays & Night Light',
				description: 'Resolution, refresh rate, scale, VRR, rotation, Night Light, brightness, and external monitor (DDC/CI) control',
				icon: 'monitor',
				order: 10,
				keywords: [
					'display',
					'displays',
					'monitor',
					'monitors',
					'screen',
					'resolution',
					'refresh rate',
					'hz',
					'scale',
					'hidpi',
					'vrr',
					'night light',
					'brightness',
					'ddc',
					'auto-rotate'
				],
				relatedPages: ['hardware/power', 'accessibility/vision', 'look-and-feel/theme']
			}
		],
		groups: [
			{
				id: 'display-brightness-controls',
				page: 'hardware/displays',
				title: 'Brightness Controls',
				description: 'Automatic brightness, key step size, and external monitor (DDC/CI) behavior',
				order: 20,
				fields: [
					live.toggle('autoBrightness', {
						label: 'Adaptive Brightness',
						description: 'Adjust the built-in display automatically using the ambient light sensor (when available)',
						icon: 'brightness_auto',
						keywords: ['auto brightness', 'adaptive', 'ambient light', 'als', 'light sensor', 'brightness', 'automatic'],
						get: (ctx) => ctx.useOptional<BrightnessContract>('brightness')?.autoBrightness ?? false,
						set: async (value, ctx) => {
							await ctx.useOptional<BrightnessContract>('brightness')?.setAutoBrightness?.(value);
						},
						disabled: (_values, ctx) => !ctx?.useOptional<BrightnessContract>('brightness')?.setAutoBrightness
					}),
					owned.slider('alsHysteresisPercent', 5, {
						label: 'Adaptive Brightness Sensitivity',
						description: 'Minimum change (%) in target brightness before adaptive brightness reacts; higher means fewer adjustments',
						icon: 'sensors',
						min: 2,
						max: 20,
						step: 1,
						unit: '%',
						advanced: true,
						keywords: ['als', 'hysteresis', 'sensitivity', 'adaptive', 'ambient light', 'flicker']
					}),
					owned.slider('stepPercent', 5, {
						label: 'Brightness Step',
						description: 'Percentage changed per brightness key press, scroll-wheel notch, or `displays increment`',
						icon: 'tune',
						min: 1,
						max: 20,
						step: 1,
						unit: '%',
						keywords: ['brightness', 'step', 'keys', 'scroll', 'increment', 'granularity']
					})
				]
			},
			{
				id: 'display-external-monitors',
				page: 'hardware/displays',
				title: 'External Monitors (DDC/CI)',
				description: 'Hardware brightness control of external monitors over the display cable via `ddcutil`',
				order: 30,
				fields: [
					owned.toggle('ddcEnabled', true, {
						label: 'External Monitor Brightness (DDC/CI)',
						description: 'Detect external monitors and control their brightness. Turn off if probing causes flicker or hangs',
						icon: 'settings_input_hdmi',
						keywords: ['ddc', 'ddcutil', 'external monitor', 'i2c', 'hdmi', 'displayport', 'brightness', 'monitor control']
					}),
					owned.slider('ddcDebounceMs', 500, {
						label: 'DDC Write Delay',
						description: 'Wait this long after the last slider movement before writing to the monitor; raise for slow monitors',
						icon: 'timer',
						min: 500,
						max: 3000,
						step: 100,
						unit: 'ms',
						advanced: true,
						keywords: ['ddc', 'debounce', 'delay', 'latency', 'external monitor', 'slow'],
						disabled: (values) => values.ddcEnabled === false
					})
				]
			}
		],
		panes: [
			{
				id: 'displays-panel',
				page: 'hardware/displays',
				title: 'Displays & Night Light',
				order: 10,
				seamless: true,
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
	async start(ctx) {
		activeCtx = ctx;
		const stopBrightness = await brightnessModule.start?.(ctx as unknown as ModuleContext);
		ctx.on('monitor-hotplug', (payload) => {
			ctx.emit('displays:refresh', payload);
		});
		ctx.scope.add(() => {
			if (typeof stopBrightness === 'function') void stopBrightness();
			if (activeCtx === ctx) activeCtx = null;
		});
	},
	ipc(ctx) {
		const getBright = () => ctx.useOptional<BrightnessContract>('brightness');
		const getNight = () => ctx.useOptional<NightLightContract>('night-light');
		const getComp = () => getSharedWmBusClient(ctx) as unknown as CompositorContract | undefined;
		const resolveDefaultStep = (): number => {
			const ownCfg = ctx.config as Record<string, unknown>;
			const own = Number(
				ownCfg.stepPercent ?? ownCfg['step-percent'] ?? ownCfg.brightnessStep ?? ownCfg['brightness-step']
			);
			if (Number.isFinite(own) && own > 0) return Math.round(own);
			return 5;
		};

		const emitBrightOsd = (b: BrightnessContract) => {
			const pct = Math.max(0, Math.min(100, Math.round(b.primaryPercent)));
			ctx.emit('toast', {
				id: 'brightness',
				kind: 'meter',
				icon: brightnessIcon(pct),
				label: 'Brightness',
				value: pct,
				maxValue: 100,
				displayText: `${pct}%`
			});
		};

		const handlers = {
			async brightness(raw?: string) {
				const b = getBright();
				if (!b) throw new Error('Brightness provider is not active.');
				const n = Number(raw);
				if (!Number.isFinite(n)) {
					throw new Error('Usage: displays brightness <0..100>');
				}
				const primary = b.displays.find((d) => d.kind === 'internal') ?? b.displays[0];
				const minVal = primary?.kind === 'ddc' ? 0 : 1;
				const clamped = Math.max(minVal, Math.min(100, Math.round(n)));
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
				if (!b) throw new Error('Brightness provider is not active.');
				await b.adjustPrimary(parseStep(delta, resolveDefaultStep()));
				emitBrightOsd(b);
				return buildStatus(b, getNight(), getComp());
			},
			async decrement(delta?: string) {
				const b = getBright();
				if (!b) throw new Error('Brightness provider is not active.');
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
