/**
 * Floating & PiP Window Chrome Module (`src/modules/floating-chrome/index.ts`).
 *
 * Pure Layer-2 UI module built on `<ContainerChrome>`:
 * - Zero GTK / GI imports and zero compositor coupling.
 * - Attaches a zero-reflow floating action pill (drag, sticky, above-fullscreen, tile, close)
 *   and an independent bottom-right native resize grip to eligible floating windows.
 */

import { defineSettings, owned, type ModuleBehavior } from '#host';

export const floatingChromeModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./FloatingChromeHost.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'floating-chrome',
		page: 'workspace/floating-chrome',
		pages: [
			{
				id: 'workspace/floating-chrome',
				category: 'workspace',
				label: 'Floating Window Chrome',
				description: 'Zero-reflow PiP & floating window controls and corner resize grip',
				icon: 'picture_in_picture_alt',
				order: 46
			}
		],
		groups: [
			{
				id: 'floating-chrome-controls',
				page: 'workspace/floating-chrome',
				title: 'Floating & PiP Controls',
				order: 10,
				fields: [
					owned.toggle('enabled', true, {
						label: 'Enable Floating Window Chrome',
						description: 'Attach unobtrusive hover controls and a resize grip to floating & PiP windows',
						icon: 'picture_in_picture_alt',
						keywords: ['floating', 'pip', 'chrome', 'sticky', 'resize', 'window']
					}),
					owned.toggle('showControls', true, {
						label: 'Show Top-Right Control Pill',
						description: 'Show drag, sticky, above-fullscreen, snap-to-tile, and close buttons',
						icon: 'tune',
						keywords: ['floating', 'controls', 'sticky', 'pip', 'buttons']
					}),
					owned.toggle('showResizeGrip', true, {
						label: 'Show Bottom-Right Resize Grip',
						description: 'Show a subtle corner handle to resize borderless floating windows by mouse or touch',
						icon: 'open_in_full',
						keywords: ['floating', 'resize', 'grip', 'corner', 'touch']
					}),
					owned.toggle('autoHide', true, {
						label: 'Dim Controls Until Hovered',
						description: 'Keep controls subtle while idle and bring them to full contrast on hover',
						icon: 'visibility',
						keywords: ['floating', 'autohide', 'opacity', 'hover']
					})
				]
			}
		]
	})
};

export default floatingChromeModule;
