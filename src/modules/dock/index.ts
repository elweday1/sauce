/**
 * Standalone App Dock Host Container Module (`src/modules/dock/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { createWmBusClient } from '#ui';
import type {
	CompositorContract,
	InputModeContract,
	WindowThumbsContract
} from './deps.types.ts';
import { dockStore } from './dock-store.svelte.ts';

export {
	consolidateDockEntries,
	dockStore,
	DockStore,
	normalizeAppKey,
	parseDockConfig,
	type DockAppEntry,
	type DockConfig,
	type DockPosition,
	type DockVisibility,
	type ResolvedDesktopApp
} from './dock-store.svelte.ts';

export const dockModule: ModuleBehavior<Record<string, unknown>> = {
	surfaces: {
		overlay: () => import('./DockSurface.svelte')
	},

	style: async () => (await import('./style.css')).default,

	settings: defineSettings({
		moduleId: 'dock',
		page: 'workspace/dock',
		pages: [
			{
				id: 'workspace/dock',
				category: 'workspace',
				label: 'Dock',
				description: 'Edge placement, dodge-windows, icon size, and magnification',
				icon: 'dock_to_bottom',
				order: 20
			}
		],
		groups: [
			{
				id: 'dock-behavior',
				page: 'workspace/dock',
				title: 'Dock Placement & Sizing',
				order: 10,
				fields: [
					owned.select(
						'position',
						'bottom',
						[
							{ value: 'bottom', label: 'Bottom' },
							{ value: 'left', label: 'Left' },
							{ value: 'right', label: 'Right' }
						],
						{
							label: 'Position',
							description: 'Screen edge where the app dock is anchored',
							icon: 'dock_to_bottom',
							keywords: ['dock', 'position', 'edge', 'bottom', 'left', 'right']
						}
					),
					owned.select(
						'visibility',
						'dodge-windows',
						[
							{ value: 'always', label: 'Always Visible' },
							{ value: 'dodge-windows', label: 'Dodge Windows' },
							{ value: 'auto-hide', label: 'Auto-Hide' }
						],
						{
							label: 'Visibility',
							description: 'Control when the dock automatically hides or dodges overlapping windows',
							icon: 'visibility',
							keywords: ['dock', 'visibility', 'dodge', 'auto-hide', 'always']
						}
					),
					owned.slider('iconSize', 44, {
						label: 'Icon Size',
						description: 'Size of pinned and running application icons in pixels',
						icon: 'apps',
						min: 32,
						max: 64,
						step: 2,
						unit: 'px',
						keywords: ['dock', 'icon', 'size', 'scale']
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext<Record<string, unknown>>) {
		const compositor = createWmBusClient(ctx) as unknown as CompositorContract;
		const inputMode = ctx.useOptional<InputModeContract>('input-mode') ?? null;
		const thumbs = ctx.useOptional<WindowThumbsContract>('window-thumbs') ?? null;

		dockStore.configure(ctx.config, ctx, compositor, inputMode, thumbs);

		ctx.on('host:setting-changed', (ev) => {
			if (ev.moduleId !== 'dock') return;
			dockStore.updateConfig(ctx.config);
		});

		return () => {
			(compositor as unknown as { dispose?: () => void }).dispose?.();
			dockStore.teardown();
		};
	},

	ipc(_ctx) {
		return {
			toggle: (force?: string) => {
				const parsed =
					force === 'on' || force === 'true'
						? true
						: force === 'off' || force === 'false'
							? false
							: undefined;
				const revealed = dockStore.toggleVisible(parsed);
				return { visible: dockStore.visible, revealed };
			},
			pin: (appId?: string) => {
				if (!appId?.trim()) {
					return { ok: false, error: 'Usage: dock pin <appId>' };
				}
				const added = dockStore.pin(appId);
				return { ok: true, added, appId: appId.trim(), pinned: dockStore.pinnedIds };
			},
			unpin: (appId?: string) => {
				if (!appId?.trim()) {
					return { ok: false, error: 'Usage: dock unpin <appId>' };
				}
				const removed = dockStore.unpin(appId);
				return { ok: true, removed, appId: appId.trim(), pinned: dockStore.pinnedIds };
			},
			focus: (monitorKey?: string) => {
				const focused = dockStore.requestFocus(monitorKey?.trim() || undefined);
				return {
					ok: true,
					focused,
					visible: dockStore.visible,
					revealed: dockStore.shownOnAnyMonitor || dockStore.forceReveal
				};
			},
			status: () => ({
				visible: dockStore.visible,
				revealed: dockStore.shownOnAnyMonitor,
				forceReveal: dockStore.forceReveal,
				position: dockStore.config.position,
				visibility: dockStore.config.visibility,
				iconSize: dockStore.config.iconSize,
				pinned: dockStore.pinnedIds,
				items: dockStore.entries.map((e) => ({
					key: e.key,
					appId: e.appId,
					name: e.name,
					pinned: e.pinned,
					runningCount: e.runningCount,
					focused: e.focused,
					urgent: e.urgent
				}))
			})
		};
	}
};

export default dockModule;
