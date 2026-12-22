/**
 * Tablet Window Handle Module (`src/modules/tablet-handle/index.ts`).
 *
 * Pure Layer-2 UI module built on `<ContainerChrome>`:
 * - Zero GTK / GI imports and zero compositor coupling.
 * - Auto-mounts an iPadOS-style centered touch grab pill on windows when tablet mode is active
 *   (e.g. keyboard detached on a 2-in-1), handing 1-finger drags directly to native `MoveGrab`
 *   and opening a touch-sized quick-action sheet on tap.
 */

import { defineSettings, owned, type ModuleBehavior } from '#host';

export const tabletHandleModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./TabletHandleHost.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'tablet-handle',
		page: 'workspace/tablet-handle',
		pages: [
			{
				id: 'workspace/tablet-handle',
				category: 'workspace',
				label: 'Tablet Window Handle',
				description: 'iPadOS-style touch drag pill and quick actions on windows in tablet mode',
				icon: 'tablet',
				order: 47
			}
		],
		groups: [
			{
				id: 'tablet-handle-behavior',
				page: 'workspace/tablet-handle',
				title: 'Touch Window Handle',
				order: 10,
				fields: [
					owned.toggle('enabled', true, {
						label: 'Enable Tablet Window Handle',
						description: 'Attach a centered grab pill to windows for 1-finger drag and quick touch actions',
						icon: 'tablet',
						keywords: ['tablet', 'touch', 'handle', 'pill', 'ipad', 'drag', 'window']
					}),
					owned.select(
						'visibility',
						'tablet',
						[
							{ value: 'tablet', label: 'Tablet Mode Only (Auto)' },
							{ value: 'always', label: 'Always Visible' }
						],
						{
							label: 'When to Show',
							description: 'Automatically show only when keyboard is detached, or keep visible on desktop too',
							icon: 'visibility',
							keywords: ['tablet', 'visibility', 'auto', 'always', 'mode']
						}
					),
					owned.select(
						'position',
						'top',
						[
							{ value: 'top', label: 'Top Center' },
							{ value: 'bottom', label: 'Bottom Center' }
						],
						{
							label: 'Handle Edge',
							description: 'Which centered edge of each window hosts the touch pill',
							icon: 'vertical_align_top',
							keywords: ['tablet', 'position', 'edge', 'top', 'bottom']
						}
					),
					owned.toggle('showOnTiled', true, {
						label: 'Show on Tiled Windows',
						description: 'Attach touch handles to scrolling tiled windows',
						icon: 'view_column',
						keywords: ['tablet', 'tiled', 'columns']
					}),
					owned.toggle('showOnFloating', true, {
						label: 'Show on Floating Windows',
						description: 'Attach touch handles to floating windows',
						icon: 'picture_in_picture_alt',
						keywords: ['tablet', 'floating', 'pip']
					})
				]
			}
		]
	})
};

export default tabletHandleModule;
