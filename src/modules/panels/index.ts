/**
 * Panels Host Module (`src/modules/panels/index.ts`).
 *
 * The bottom panel: one OverlayShell row of launcher, media, dock, systray, control center,
 * time and notifications items, with spacers. The row order comes from `panels-layout.svelte.ts`.
 */

import {
	createModuleSlot,
	defineSettings,
	owned,
	type ModuleBehavior
} from '#host';
import { panelModuleIds, TOP_BAR_PANEL_PRESET } from './panels-layout.svelte.ts';

export interface PanelsConfig {
	height?: number;
	topBarHeight?: number;
	pillHeight?: number;
	itemSpacing?: number;
	iconSize?: number;
	marginBottom?: number;
	marginSide?: number;
	reserveSpace?: boolean;
	showBottomPanel?: boolean;
	showTopBarMirror?: boolean;
}

const slot = createModuleSlot<PanelsConfig>();
export const getPanelsContext = slot.get;

export const panelsModule: ModuleBehavior<PanelsConfig> = {
	/** Starts exactly the modules the active panel rows show. */
	children(config) {
		return panelModuleIds(config?.showTopBarMirror !== false ? [TOP_BAR_PANEL_PRESET.items] : []);
	},

	surfaces: {
		overlay: () => import('./PanelsSurface.svelte')
	},

	style: async () => (await import('./style.css')).default,

	settings: defineSettings({
		moduleId: 'panels',
		page: 'workspace/panels',
		pages: [
			{
				id: 'workspace/panels',
				category: 'workspace',
				label: 'Panels',
				description: 'Edge panel strip that hosts module glances, strips and views',
				icon: 'dock_to_bottom',
				order: 25,
				keywords: ['panels', 'bottom bar', 'strip', 'dock'],
				relatedPages: ['workspace/layers', 'workspace/dock', 'workspace/launcher']
			}
		],
		groups: [
			{
				id: 'panels-layout',
				page: 'workspace/panels',
				title: 'Layout & Sizing',
				description: 'Match height and margins to the app dock for one clean baseline.',
				order: 10,
				fields: [
					owned.slider('height', 64, {
						label: 'Island Height',
						description: 'Height of floating panel islands (match dock height)',
						icon: 'height',
						min: 40,
						max: 84,
						step: 2,
						unit: 'px'
					}),
					owned.slider('topBarHeight', 46, {
						label: 'Top Bar Height',
						description: 'Outer height of the continuous top bar panel',
						icon: 'view_stream',
						min: 32,
						max: 72,
						step: 2,
						unit: 'px'
					}),
					owned.slider('pillHeight', 30, {
						label: 'Pill Height',
						description: 'Uniform height applied to every pill inside a continuous panel',
						icon: 'crop_16_9',
						min: 22,
						max: 48,
						step: 2,
						unit: 'px'
					}),
					owned.slider('itemSpacing', 6, {
						label: 'Item Spacing',
						description: 'Horizontal gap between items on a panel strip',
						icon: 'space_bar',
						min: 2,
						max: 16,
						step: 1,
						unit: 'px'
					}),
					owned.slider('iconSize', 14, {
						label: 'Icon Size',
						description: 'Icon size used by pills and controls inside continuous panels',
						icon: 'photo_size_select_small',
						min: 10,
						max: 24,
						step: 1,
						unit: 'px'
					}),
					owned.slider('marginBottom', 4, {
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
						description: 'Set exclusive bottom zone so tiled windows stay above the panel',
						icon: 'crop_free'
					}),
					owned.toggle('showBottomPanel', false, {
						label: 'Show Bottom Panel',
						description: 'Mount the legacy floating bottom islands panel',
						icon: 'dock_to_bottom'
					}),
					owned.toggle('showTopBarMirror', true, {
						label: 'Show Top Bar Panel',
						description: 'Mount the continuous top-edge panel built with the panels system',
						icon: 'view_stream'
					})
				]
			}
		],

		panes: [
			{
				id: 'panels-layout',
				page: 'workspace/panels',
				title: 'Panel Items',
				order: 10,
				searchEntries: [
					{
						id: 'panels-layout',
						title: 'Panel Items',
						description: 'Order, spacers and items of the bottom panel',
						keywords: ['bottom bar', 'spacer', 'layout']
					}
				],
				load: () => import('./PanelsLayoutPane.svelte').then((m) => m.default)
			}
		]
	}),

	start(ctx) {
		const unbind = slot.bind(ctx);
		return unbind;
	}
};

export default panelsModule;
