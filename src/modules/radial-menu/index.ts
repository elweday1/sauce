/**
 * Radial Action Wheel Module (`src/modules/radial-menu/index.ts`).
 *
 * Two modes sharing one overlay surface:
 * - `half`: semi-circle fan anchored above the bottom-left launcher / physical launcher3 button
 * - `full`: 360° ring centered on screen for stylus/pen use
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';

export type RadialMenuMode = 'half' | 'full';

export interface RadialMenuConfig {
	defaultMode?: RadialMenuMode;
	radius?: number;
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

export const DEFAULT_RADIAL_ACTIONS: ReadonlyArray<RadialActionDef> = Object.freeze([
	{ id: 'lock', label: 'Lock', icon: 'lock' },
	{ id: 'dnd', label: 'DND', icon: 'do_not_disturb_on' },
	{ id: 'color-picker', label: 'Picker', icon: 'colorize' },
	{ id: 'emoji', label: 'Chars', icon: 'mood' },
	{ id: 'media', label: 'Media', icon: 'play_pause' },
	{ id: 'screenshot', label: 'Capture', icon: 'screenshot_region' },
	{ id: 'power', label: 'Power', icon: 'power_settings_new' },
	{ id: 'settings', label: 'Settings', icon: 'settings' }
]);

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
				description: 'Half-circle launcher fan and full-circle stylus quick-action ring',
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
				description: 'Size and default shape when toggled without an explicit mode.',
				order: 10,
				fields: [
					owned.select(
						'defaultMode',
						'full',
						[
							{ value: 'full', label: 'Full Circle (Stylus)' },
							{ value: 'half', label: 'Half Circle (Corner Fan)' }
						],
						{
							label: 'Default Mode',
							description: 'Default wheel shape when invoked with radial:toggle',
							icon: 'donut_large'
						}
					),
					owned.slider('radius', 112, {
						label: 'Wheel Radius',
						description: 'Distance from center to each action button',
						icon: 'radio_button_unchecked',
						min: 84,
						max: 164,
						step: 4,
						unit: 'px'
					})
				]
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
