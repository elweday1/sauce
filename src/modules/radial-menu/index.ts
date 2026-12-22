/**
 * Radial Action Wheel Module (`src/modules/radial-menu/index.ts`).
 *
 * Two modes sharing one overlay surface with bundled hollow-donut GLSL shader
 * (`assets/radial-donut.glsl`):
 * - `half`: left-facing 180° semicircle flush on the right screen edge beside the physical side button
 * - `full`: 360° hollow Flowerfield ring centered on screen for mouse/touch/stylus use
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { env, paths } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import {
	createDefaultFullActions,
	createDefaultHalfActions,
	radialActionsStore
} from './actions-store.svelte.ts';

export type RadialMenuMode = 'half' | 'full';

export interface RadialMenuConfig {
	defaultMode?: RadialMenuMode;
	radius?: number;
	halfYPercent?: number;
}

export interface RadialMenuState {
	open: boolean;
	mode: RadialMenuMode;
	openSeq: number;
}

export interface RadialActionDef {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
}

interface CompositorRulesLike {
	getState?(): Promise<{ layer_rules?: Array<Record<string, any>> }>;
	patchState?(patch: { layer_rules?: Array<Record<string, any>> }, opts?: { ephemeral?: boolean }): Promise<void>;
	updateLayerRules?(
		updater: (current: Array<Record<string, any>>) => Array<Record<string, any>> | null | undefined,
		opts?: { ephemeral?: boolean; save?: boolean }
	): Promise<boolean>;
	saveState?(): Promise<string>;
}

const NS_FULL = '^shell-radial-menu-full$';
const NS_HALF = '^shell-radial-menu-half$';

export const DEFAULT_RADIAL_ACTIONS: ReadonlyArray<RadialActionDef> = Object.freeze(
	createDefaultFullActions().map((it) => ({ id: it.action, label: it.label, icon: it.icon }))
);

export const DEFAULT_HALF_ACTIONS: ReadonlyArray<RadialActionDef> = Object.freeze(
	createDefaultHalfActions().map((it) => ({ id: it.action, label: it.label, icon: it.icon }))
);

let activeCtx: ModuleContext<RadialMenuConfig> | null = null;
let state: RadialMenuState = { open: false, mode: 'full', openSeq: 0 };
const listeners = new Set<(next: RadialMenuState) => void>();

function notify() {
	const snap = { ...state };
	for (const cb of [...listeners]) {
		try {
			cb(snap);
		} catch {
			// isolate listener errors
		}
	}
}

export function getRadialMenuContext(): ModuleContext<RadialMenuConfig> | null {
	return activeCtx;
}

export function subscribeRadialMenu(cb: (next: RadialMenuState) => void): () => void {
	listeners.add(cb);
	cb({ ...state });
	return () => listeners.delete(cb);
}

export function openRadialMenu(mode?: RadialMenuMode): { open: boolean; mode: RadialMenuMode } {
	if (!rulesSynced && activeCtx) void syncCompositorRadialRules(activeCtx);
	const nextMode: RadialMenuMode =
		mode === 'half' || mode === 'full' ? mode : (activeCtx?.config?.defaultMode ?? 'full');
	state = { open: true, mode: nextMode, openSeq: state.openSeq + 1 };
	notify();
	return { open: true, mode: nextMode };
}

export function closeRadialMenu(): { open: boolean } {
	if (!state.open) return { open: false };
	state = { ...state, open: false };
	notify();
	return { open: false };
}

export function toggleRadialMenu(mode?: RadialMenuMode): { open: boolean; mode: RadialMenuMode } {
	const targetMode: RadialMenuMode =
		mode === 'half' || mode === 'full' ? mode : (activeCtx?.config?.defaultMode ?? 'full');
	if (state.open && state.mode === targetMode) {
		closeRadialMenu();
		return { open: false, mode: targetMode };
	}
	return openRadialMenu(targetMode);
}

function resolveBundledShaderPath(ctx?: ModuleContext<RadialMenuConfig> | null): string | null {
	const candidates: string[] = [];
	if (ctx?.moduleDir) {
		candidates.push(`${ctx.moduleDir}/assets/radial-donut.glsl`);
	}
	try {
		const metaUrl = import.meta?.url ?? '';
		if (metaUrl.startsWith('file://')) {
			const clean = decodeURIComponent(metaUrl.slice('file://'.length).split('?')[0]);
			const dir = clean.slice(0, clean.lastIndexOf('/'));
			const parent = dir.slice(0, dir.lastIndexOf('/'));
			candidates.push(`${dir}/assets/radial-donut.glsl`);
			if (parent) candidates.push(`${parent}/assets/radial-donut.glsl`);
		}
	} catch {
		// ignore
	}
	const pwd = env.get('PWD') ?? '';
	if (pwd) {
		candidates.push(`${pwd}/dist/modules/radial-menu/assets/radial-donut.glsl`);
		candidates.push(`${pwd}/src/modules/radial-menu/assets/radial-donut.glsl`);
	}
	candidates.push(paths.config('shell', 'modules', 'radial-menu', 'assets', 'radial-donut.glsl'));
	candidates.push(paths.data('sauce', 'modules', 'radial-menu', 'assets', 'radial-donut.glsl'));

	for (const p of candidates) {
		try {
			if (p && existsSync(p)) return p;
		} catch {
			// ignore
		}
	}
	return null;
}

function buildRadialLayerRule(namespace: string, shaderPath: string, isHalf: boolean): Record<string, any> {
	return {
		namespace,
		blur: true,
		xray: false,
		blur_noise: 0.006,
		blur_saturation: 1.4,
		shadow_off: true,
		open_animation_off: false,
		close_animation_off: false,
		animation_style: 'scale',
		backdrop_shader: {
			enabled: true,
			pad: 16.0,
			path: shaderPath,
			uniforms: {
				half_mode: { Float: isHalf ? 1.0 : 0.0 },
				inner_ratio: { Float: 0.42 },
				edge_pad: { Float: 2.0 },
				tint_alpha: { Float: 0.36 },
				rim_strength: { Float: 1.0 },
				light_mode: { Float: 0.0 }
			}
		}
	};
}

let rulesSynced = false;

async function syncCompositorRadialRules(ctx: ModuleContext<RadialMenuConfig>): Promise<void> {
	if (rulesSynced) return;
	const comp = ctx.useOptional<CompositorRulesLike>('compositor');
	if (!comp?.updateLayerRules && (!comp?.getState || !comp?.patchState)) return;
	const shaderPath = resolveBundledShaderPath(ctx);
	if (!shaderPath) {
		console.warn('[radial-menu] Bundled assets/radial-donut.glsl not found');
		return;
	}

	const applyUpdate = (current: Array<Record<string, any>>): Array<Record<string, any>> | null => {
		const fullRule = buildRadialLayerRule(NS_FULL, shaderPath, false);
		const halfRule = buildRadialLayerRule(NS_HALF, shaderPath, true);

		const existingFull = current.find((r) => r?.namespace === NS_FULL);
		const existingHalf = current.find((r) => r?.namespace === NS_HALF);
		const upToDate =
			existingFull?.backdrop_shader?.path === shaderPath &&
			existingFull?.animation_style === 'scale' &&
			existingHalf?.backdrop_shader?.path === shaderPath &&
			existingHalf?.animation_style === 'scale' &&
			current.filter((r) => r?.namespace === NS_FULL || r?.namespace === NS_HALF).length === 2;

		if (upToDate) return null;

		const filtered = current.filter((r) => r?.namespace !== NS_FULL && r?.namespace !== NS_HALF);
		return [...filtered, fullRule, halfRule];
	};

	try {
		if (typeof comp.updateLayerRules === 'function') {
			await comp.updateLayerRules(applyUpdate, { ephemeral: false });
		} else if (comp.getState && comp.patchState) {
			const live = await comp.getState();
			const current = Array.isArray(live?.layer_rules) ? live.layer_rules : [];
			const next = applyUpdate(current);
			if (next) {
				await comp.patchState({ layer_rules: next }, { ephemeral: false });
				await comp.saveState?.();
			}
		} else {
			return;
		}
		rulesSynced = true;
	} catch (err) {
		console.warn('[radial-menu] Failed to sync compositor radial-donut rules:', err);
	}
}

export const radialMenuModule: ModuleBehavior<RadialMenuConfig> = {
	surfaces: {
		overlay: () => import('./RadialMenuOverlay.svelte')
	},

	style: async () => (await import('./style.css')).default,

	settings: defineSettings({
		moduleId: 'radial-menu',
		page: 'workspace/radial-menu',
		pages: [
			{
				id: 'workspace/radial-menu',
				category: 'workspace',
				label: 'Radial Wheel',
				description: 'Right-edge half-circle button wheel and full-circle stylus quick-action ring',
				icon: 'donut_large',
				order: 26,
				keywords: ['radial', 'wheel', 'pie', 'stylus', 'pen', 'launcher3', 'quick actions'],
				relatedPages: ['workspace/corner-deck', 'workspace/launcher']
			}
		],
		groups: [
			{
				id: 'radial-layout',
				page: 'workspace/radial-menu',
				title: 'Wheel Appearance',
				description: 'Size, default mode, and right-edge alignment with your physical side button.',
				order: 10,
				fields: [
					owned.select(
						'defaultMode',
						'full',
						[
							{ value: 'full', label: 'Full Circle (Stylus)' },
							{ value: 'half', label: 'Half Circle (Side Button)' }
						],
						{
							label: 'Default Mode',
							description: 'Default wheel shape when invoked with radial:toggle',
							icon: 'donut_large'
						}
					),
					owned.slider('radius', 124, {
						label: 'Wheel Radius',
						description: 'Mid-ring radius of the action wheel (scales inner & outer rings proportionally)',
						icon: 'radio_button_unchecked',
						min: 96,
						max: 168,
						step: 4,
						unit: 'px'
					}),
					owned.slider('halfYPercent', 37, {
						label: 'Half-Wheel Button Height',
						description: 'Vertical position along the right screen edge to align with your physical side button',
						icon: 'vertical_align_center',
						min: 15,
						max: 85,
						step: 1,
						unit: '%'
					})
				]
			}
		],
		panes: [
			{
				id: 'radial-actions',
				page: 'workspace/radial-menu',
				title: 'Wheel Slices & Icons',
				order: 20,
				searchEntries: [
					{
						id: 'radial-wheel-slices',
						title: 'Wheel Slices & Icons',
						description: 'Customize full and half radial wheel actions, apps, commands, labels, and icons',
						keywords: ['radial', 'wheel', 'slices', 'icons', 'actions', 'apps', 'commands', 'customize', 'pie']
					}
				],
				load: () => import('./RadialActionsPane.svelte').then((m) => m.default)
			}
		]
	}),

	ipc() {
		return {
			toggle: () => toggleRadialMenu(),
			half: () => toggleRadialMenu('half'),
			full: () => toggleRadialMenu('full'),
			close: () => closeRadialMenu()
		};
	},

	start(ctx) {
		activeCtx = ctx;
		radialActionsStore.init();

		void syncCompositorRadialRules(ctx);

		const offToggle = ctx.on('radial:toggle', (payload: any) => {
			const mode = payload?.mode === 'half' || payload?.mode === 'full' ? payload.mode : undefined;
			toggleRadialMenu(mode);
		});
		const offOpen = ctx.on('radial:open', (payload: any) => {
			const mode = payload?.mode === 'half' || payload?.mode === 'full' ? payload.mode : undefined;
			openRadialMenu(mode);
		});
		const offClose = ctx.on('radial:close', () => {
			closeRadialMenu();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			closeRadialMenu();
		});

		return () => {
			offToggle();
			offOpen();
			offClose();
			offCloseAll();
			if (activeCtx === ctx) activeCtx = null;
		};
	}
};

export default radialMenuModule;
