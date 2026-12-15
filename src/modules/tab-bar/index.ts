/**
 * Column Tab Bar Module (`src/modules/tab-bar/index.ts`).
 *
 * Pure Layer-2 UI module:
 * - Zero direct GTK / GObject Introspection imports and zero compositor-specific code.
 * - Subscribes to `wm:columns` over `#ui`'s `WmBusClient` and renders chromeless
 *   `shell-column-chrome:<colId>:<edge>:<thickness>:<gap>` surfaces via Wayland
 *   `ext_column_chrome_v1`.
 */

import { defineSettings, owned, type ModuleBehavior } from '#host';

export const tabBarModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./TabBarHost.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'tab-bar',
		page: 'workspace/tab-bar',
		pages: [
			{
				id: 'workspace/tab-bar',
				category: 'workspace',
				label: 'Column Tab Bars',
				description: 'Compositor-attached column tab bar edge, sizing, icons, and tab actions',
				icon: 'tab',
				order: 45
			}
		],
		groups: [
			{
				id: 'tab-bar-appearance',
				page: 'workspace/tab-bar',
				title: 'Attached Column Tab Bar',
				order: 10,
				fields: [
					owned.toggle('enabled', true, {
						label: 'Enable Column Tab Bars',
						description: 'Show desktop-styled tab chrome attached to tabbed scrolling columns',
						icon: 'tab',
						keywords: ['tabs', 'tab-bar', 'columns', 'chrome', 'window']
					}),
					owned.select(
						'edge',
						'top',
						[
							{ value: 'top', label: 'Top' },
							{ value: 'bottom', label: 'Bottom' }
						],
						{
							label: 'Attached Edge',
							description: 'Which column edge hosts the attached tab bar',
							icon: 'vertical_align_top',
							keywords: ['tabs', 'edge', 'position', 'top', 'bottom']
						}
					),
					owned.slider('height', 34, {
						label: 'Tab Bar Height',
						description: 'Thickness in logical pixels reserved for attached tab bars',
						icon: 'height',
						min: 26,
						max: 44,
						step: 2,
						unit: 'px',
						keywords: ['tabs', 'height', 'size', 'thickness']
					}),
					owned.slider('gap', 5, {
						label: 'Gap Between Bar & Window',
						description: 'Spacing in logical pixels between the tab chrome and the column window',
						icon: 'space_bar',
						min: 0,
						max: 16,
						step: 1,
						unit: 'px',
						keywords: ['tabs', 'gap', 'spacing', 'margin']
					}),
					owned.toggle('hideWhenSingleTab', true, {
						label: 'Hide on Single-Window Columns',
						description: 'Only attach a tab bar when a column contains multiple windows or is explicitly tabbed',
						icon: 'filter_1',
						keywords: ['tabs', 'single', 'hide', 'minimal']
					}),
					owned.toggle('showIcons', true, {
						label: 'Show Application Icons',
						description: 'Display window or app icons next to each tab title',
						icon: 'apps',
						keywords: ['tabs', 'icons', 'app']
					}),
					owned.toggle('showCloseButton', true, {
						label: 'Show Tab Close Button',
						description: 'Show a close button on non-pinned tabs in addition to middle-click close',
						icon: 'close',
						keywords: ['tabs', 'close', 'button']
					}),
					owned.toggle('showPreviews', true, {
						label: 'Show Live Hover Previews',
						description: 'Preview inactive tab contents on hover when live thumbnails are available',
						icon: 'preview',
						keywords: ['tabs', 'preview', 'thumbnail', 'hover']
					}),
					owned.toggle('showColumnActions', true, {
						label: 'Show Column Quick Actions',
						description: 'Show absorb (+), width cycle, and column menu buttons on the right edge',
						icon: 'tune',
						keywords: ['tabs', 'actions', 'column', 'absorb', 'width']
					})
				]
			}
		]
	})
};

export default tabBarModule;
