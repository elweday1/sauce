/**
 * Column Tab Bar Module (`src/modules/tab-bar/index.ts`).
 *
 * Pure Layer-2 UI module:
 * - Zero direct GTK / GObject Introspection imports and zero compositor-specific code.
 * - Subscribes to `wm:columns` over `#ui`'s `WmBusClient` and mounts reusable `<ContainerChrome>`
 *   surfaces attached to scrolling columns via Wayland `ext_container_chrome_v1`.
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
				description: 'Container-attached tab bar style, edge, sizing, icons, and tab actions',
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
						'mode',
						'docked',
						[
							{ value: 'docked', label: 'Docked Bar' },
							{ value: 'pill', label: 'Floating Pill' },
							{ value: 'rail', label: 'Side Rail' },
							{ value: 'corner', label: 'Corner Badge' }
						],
						{
							label: 'Chrome Style',
							description: 'Choose between a fused docked bar, zero-reflow floating pill, vertical side rail, or compact corner badge',
							icon: 'view_compact',
							keywords: ['tabs', 'mode', 'style', 'docked', 'pill', 'rail', 'corner']
						}
					),
					owned.select(
						'edge',
						'top',
						[
							{ value: 'top', label: 'Top' },
							{ value: 'bottom', label: 'Bottom' }
						],
						{
							label: 'Attached Edge',
							description: 'Which horizontal edge hosts the bar, pill, or corner badge',
							icon: 'vertical_align_top',
							keywords: ['tabs', 'edge', 'position', 'top', 'bottom']
						}
					),
					owned.select(
						'railSide',
						'left',
						[
							{ value: 'left', label: 'Left' },
							{ value: 'right', label: 'Right' }
						],
						{
							label: 'Rail Side',
							description: 'Which vertical edge hosts the sidebar rail in Side Rail mode',
							icon: 'dock_to_left',
							keywords: ['tabs', 'rail', 'sidebar', 'left', 'right']
						}
					),
					owned.slider('railWidth', 44, {
						label: 'Side Rail Width',
						description: 'Width in logical pixels for Side Rail mode (44px compact icons, 140px+ full titles)',
						icon: 'width',
						min: 40,
						max: 220,
						step: 8,
						unit: 'px',
						keywords: ['tabs', 'rail', 'width', 'sidebar']
					}),
					owned.slider('height', 32, {
						label: 'Tab Bar Height',
						description: 'Thickness in logical pixels for horizontal tab bars',
						icon: 'height',
						min: 26,
						max: 44,
						step: 2,
						unit: 'px',
						keywords: ['tabs', 'height', 'size', 'thickness']
					}),
					owned.slider('gap', 0, {
						label: 'Gap Between Chrome & Window',
						description: 'Spacing in logical pixels (0 merges seamlessly into the column frame)',
						icon: 'space_bar',
						min: 0,
						max: 16,
						step: 1,
						unit: 'px',
						keywords: ['tabs', 'gap', 'spacing', 'margin']
					}),
					owned.toggle('hideWhenSingleTab', true, {
						label: 'Hide on Single-Window Columns',
						description: 'Fold chrome away cleanly when a column contains only one window',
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
					})
				]
			}
		]
	})
};

export default tabBarModule;
