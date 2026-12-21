/**
 * Corner Deck Host Module (`src/modules/corner-deck/index.ts`).
 *
 * Floating bottom-left (`+` launcher trigger + auto-hiding media pill) and
 * bottom-right (status capsule opening Control Center) sharing the dock's baseline.
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';

export interface CornerDeckConfig {
	height?: number;
	marginBottom?: number;
	marginSide?: number;
	reserveSpace?: boolean;
	showLauncherButton?: boolean;
	showMediaPill?: boolean;
	showStatusPill?: boolean;
}

let activeCtx: ModuleContext<CornerDeckConfig> | null = null;

export function getCornerDeckContext(): ModuleContext<CornerDeckConfig> | null {
	return activeCtx;
}

export const cornerDeckModule: ModuleBehavior<CornerDeckConfig> = {
	surfaces: {
		overlay: () => import('./CornerDeckSurface.svelte')
	},

	style: async () => (await import('./style.css')).default,

	settings: defineSettings({
		moduleId: 'corner-deck',
		page: 'workspace/corner-deck',
		pages: [
			{
				id: 'workspace/corner-deck',
				category: 'workspace',
				label: 'Corner Deck',
				description: 'Floating bottom-left launcher/media pills and bottom-right status pill',
				icon: 'dock_to_bottom',
				order: 25,
				keywords: ['corner', 'deck', 'bottom', 'pills', 'media', 'status', 'flowerfield'],
				relatedPages: ['workspace/dock', 'workspace/bar', 'workspace/launcher']
			}
		],
		groups: [
			{
				id: 'corner-deck-layout',
				page: 'workspace/corner-deck',
				title: 'Layout & Sizing',
				description: 'Match height and margins to the app dock for one clean baseline.',
				order: 10,
				fields: [
					owned.slider('height', 50, {
						label: 'Pill Height',
						description: 'Height of the launcher button, media pill, and status capsule',
						icon: 'height',
						min: 36,
						max: 72,
						step: 2,
						unit: 'px'
					}),
					owned.slider('marginBottom', 12, {
						label: 'Bottom Margin',
						description: 'Gap from the bottom edge of the screen',
						icon: 'vertical_align_bottom',
						min: 0,
						max: 32,
						step: 2,
						unit: 'px'
					}),
					owned.slider('marginSide', 16, {
						label: 'Side Margin',
						description: 'Gap from the left and right edges of the screen',
						icon: 'space_bar',
						min: 0,
						max: 48,
						step: 2,
						unit: 'px'
					}),
					owned.toggle('reserveSpace', true, {
						label: 'Reserve Bottom Space',
						description: 'Set exclusive bottom zone so tiled windows stay above the corner pills',
						icon: 'crop_free'
					}),
					owned.toggle('showLauncherButton', true, {
						label: 'Launcher Button (+)',
						description: 'Show the circular launcher button on the bottom-left',
						icon: 'add'
					}),
					owned.toggle('showMediaPill', true, {
						label: 'Auto-Hiding Media Pill',
						description: 'Show live media controls next to the launcher button only while playing/active',
						icon: 'music_note'
					}),
					owned.toggle('showStatusPill', true, {
						label: 'Status Pill',
						description: 'Show wifi, volume, battery, and clock on the bottom-right (opens Control Center)',
						icon: 'tune'
					})
				]
			}
		]
	}),

	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	}
};

export default cornerDeckModule;
