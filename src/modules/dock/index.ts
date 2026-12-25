/**
 * Standalone App Dock Host Container Module (`src/modules/dock/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, parseJsonIpcArg, type ModuleBehavior, type ModuleContext } from '#host';
import { compileStyleRules, createWmBusClient } from '#ui';
import type {
	AudioContract,
	CompositorContract,
	InputModeContract,
	WindowThumbsContract
} from './deps.types.ts';
import { dockStore } from './dock-store.svelte.ts';

export {
	consolidateDockEntries,
	dockStore,
	DockStore,
	FOLDER_SLOT_PREFIX,
	isDockAppFolder,
	makeFolderSlotKey,
	normalizeAppKey,
	parseDockConfig,
	parseFolderSlotKey,
	type DockAppEntry,
	type DockAppFolder,
	type DockConfig,
	type DockFolderAppItem,
	type DockPinnedSlot,
	type DockPinSpec,
	type DockPosition,
	type DockVisibility,
	type ResolvedDesktopApp
} from './dock-store.svelte.ts';

export const dockModule: ModuleBehavior<Record<string, unknown>> = {
	surfaces: {
		overlay: () => import('./DockSurface.svelte')
	},

	style: async () => {
		const m = await import('./styles.ts');
		return compileStyleRules(m.dockStyles, m.dockKeyframes);
	},

	settings: defineSettings({
		moduleId: 'dock',
		page: 'workspace/dock',
		pages: [
			{
				id: 'workspace/dock',
				category: 'workspace',
				label: 'Dock',
				description: 'Edge placement, auto-hide, icon size, folder stacks, and multi-monitor behavior',
				icon: 'dock_to_bottom',
				order: 20,
				keywords: ['app bar', 'pinned apps'],
				relatedPages: ['workspace/layers', 'workspace/launcher', 'look-and-feel/theme']
			}
		],
		groups: [
			{
				id: 'dock-behavior',
				page: 'workspace/dock',
				title: 'Placement & Size',
				description: 'Where the dock sits and how large its icons are. Changes apply instantly.',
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
							icon: 'dock_to_bottom'
						}
					),
					owned.slider('iconSize', 38, {
						label: 'Icon Size',
						description: 'Size of pinned and running application icons',
						icon: 'apps',
						min: 24,
						max: 72,
						step: 2,
						unit: 'px'
					}),
					owned.slider('magnification', 0.28, {
						label: 'Hover Magnification',
						description: 'Extra scale applied to icons under the pointer (0 disables magnification)',
						icon: 'zoom_in',
						min: 0,
						max: 0.6,
						step: 0.02
					}),
					owned.slider('margin', 0, {
						label: 'Edge Margin',
						description: 'Gap between the dock and the screen edge',
						icon: 'margin',
						min: 0,
						max: 32,
						step: 1,
						unit: 'px'
					}),
					owned.toggle('showSeparator', true, {
						label: 'Separator Between Pinned & Running',
						description: 'Draw a divider between pinned apps and running-only apps',
						icon: 'horizontal_rule'
					}),
					owned.toggle('multiMonitor', false, {
						label: 'Show on Every Monitor',
						description: 'Mirror the dock on all displays instead of only the focused one',
						icon: 'monitor'
					})
				]
			},
			{
				id: 'dock-visibility',
				page: 'workspace/dock',
				title: 'Auto-Hide Behavior',
				description: 'Reveal timing applies to Dodge Windows and Auto-Hide modes.',
				order: 20,
				fields: [
					owned.select(
						'visibility',
						'dodge-windows',
						[
							{ value: 'always', label: 'Always Visible', description: 'Reserves screen space' },
							{ value: 'dodge-windows', label: 'Dodge Windows', description: 'Hide when windows overlap' },
							{ value: 'auto-hide', label: 'Auto-Hide', description: 'Reveal on edge hover' }
						],
						{
							label: 'Visibility',
							description: 'Keep the dock visible, hide it only when windows overlap, or always auto-hide',
							icon: 'visibility'
						}
					),
					owned.slider('dwellMs', 60, {
						label: 'Reveal Delay',
						description: 'How long the pointer must rest on the screen edge before the dock slides in',
						icon: 'timer',
						min: 0,
						max: 1000,
						step: 10,
						unit: 'ms',
						advanced: true,
						keywords: ['hot edge'],
						visible: (v) => (v.visibility ?? 'dodge-windows') !== 'always'
					}),
					owned.slider('leaveDelayMs', 220, {
						label: 'Hide Delay',
						description: 'How long the dock stays after the pointer leaves before sliding away',
						icon: 'hourglass_bottom',
						min: 0,
						max: 2000,
						step: 20,
						unit: 'ms',
						advanced: true,
						visible: (v) => (v.visibility ?? 'dodge-windows') !== 'always'
					})
				]
			},
			{
				id: 'dock-stacks',
				page: 'workspace/dock',
				title: 'Recents & Trash',
				description: 'Configure the unified Recents stack, its badge mode, and Trash popup behavior.',
				order: 30,
				fields: [
					owned.toggle('showFolderStacks', true, {
						label: 'Show Recents Stack',
						description: 'Show the unified Recents stack beside Trash',
						icon: 'history'
					}),
					owned.text('folderStacks', '~/Downloads, ~/Pictures/Screenshots', {
						label: 'Watched Folders',
						description: 'Comma-separated folder paths merged into Recents (use ~ for your home folder)',
						icon: 'folder_open',
						placeholder: '~/Downloads, ~/Pictures/Screenshots',
						visible: (v) => v.showFolderStacks !== false
					}),
					owned.select(
						'recentsBadgeMode',
						'unseen',
						[
							{ value: 'unseen', label: 'Unseen + 24h', description: 'Highlight new arrivals, fall back to last 24h count' },
							{ value: '24h', label: 'Last 24h Count', description: 'Always show items modified in the last 24 hours' },
							{ value: 'off', label: 'Off', description: 'Hide the count badge (download spinner still shows)' }
						],
						{
							label: 'Recents Badge',
							description: 'Which count to display on the Recents dock icon',
							icon: 'notifications_active',
							visible: (v) => v.showFolderStacks !== false
						}
					),
					owned.toggle('showTrashStack', true, {
						label: 'Open Trash as Stack Popup',
						description: 'Clicking Trash opens the quick popup with Restore/Empty instead of launching the file manager',
						icon: 'delete'
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext<Record<string, unknown>>) {
		const compositor = createWmBusClient(ctx) as unknown as CompositorContract;
		const inputMode = ctx.useOptional<InputModeContract>('input-mode') ?? null;
		const thumbs = ctx.useOptional<WindowThumbsContract>('window-thumbs') ?? null;
		const audio = ctx.useOptional<AudioContract>('audio') ?? null;

		dockStore.configure(ctx.config, ctx, compositor, inputMode, thumbs, audio);

		const offSettingChanged = ctx.on('host:setting-changed', (ev) => {
			if (ev.moduleId !== 'dock') return;
			dockStore.updateConfig(ctx.config);
		});

		return () => {
			offSettingChanged();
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
			folders: () => ({
				ok: true,
				folders: dockStore.appFolders.map((f) => ({
					id: f.id,
					key: f.key,
					name: f.name,
					apps: f.apps.map((a) => ({ key: a.key, appId: a.appId, name: a.name }))
				}))
			}),
			...(() => {
				const toApps = (raw: unknown): string[] =>
					Array.isArray(raw)
						? raw.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
						: typeof raw === 'string'
							? raw.split(',').map((x) => x.trim()).filter(Boolean)
							: [];
				const readFolderId = (arg: unknown) => {
					const obj = parseJsonIpcArg(arg);
					const id = obj ? String(obj.id ?? obj.folderId ?? '').trim() : String(arg ?? '').trim();
					return { obj, id };
				};
				const createFolder = (arg?: unknown, appsArg?: unknown) => {
					const obj = parseJsonIpcArg(arg);
					const name = obj
						? String(obj.name ?? 'Folder')
						: typeof arg === 'string' && arg.trim()
							? arg.trim()
							: 'Folder';
					return { ok: true, folder: dockStore.createFolder(name, toApps(obj ? obj.apps : appsArg)) };
				};
				const renameFolder = (arg?: unknown, nameArg?: unknown) => {
					const { obj, id } = readFolderId(arg);
					const name = obj ? String(obj.name ?? '') : String(nameArg ?? '');
					if (!id || !name.trim()) return { ok: false, error: 'Usage: dock rename-folder <id> <name>' };
					return { ok: true, renamed: dockStore.renameFolder(id, name), id, name: name.trim() };
				};
				const deleteFolder = (arg?: unknown) => {
					const { id } = readFolderId(arg);
					if (!id) return { ok: false, error: 'Usage: dock delete-folder <id>' };
					return { ok: true, deleted: dockStore.deleteFolder(id), id };
				};
				const ungroupFolder = (arg?: unknown) => {
					const { id } = readFolderId(arg);
					if (!id) return { ok: false, error: 'Usage: dock ungroup-folder <id>' };
					return { ok: true, ungrouped: dockStore.ungroupFolder(id), id };
				};
				const addToFolder = (arg?: unknown, appArg?: unknown, rmArg?: unknown) => {
					const { obj, id } = readFolderId(arg);
					const appId = obj ? String(obj.appId ?? '').trim() : String(appArg ?? '').trim();
					const removeStandalone = obj ? Boolean(obj.removeStandalone) : rmArg === 'true' || rmArg === true;
					if (!id || !appId) return { ok: false, error: 'Usage: dock add-to-folder <id> <appId>' };
					return { ok: true, added: dockStore.addAppToFolder(id, appId, removeStandalone), id, appId };
				};
				const removeFromFolder = (arg?: unknown, appArg?: unknown) => {
					const { obj, id } = readFolderId(arg);
					const appId = obj ? String(obj.appId ?? obj.key ?? '').trim() : String(appArg ?? '').trim();
					if (!id || !appId) return { ok: false, error: 'Usage: dock remove-from-folder <id> <appId>' };
					return { ok: true, removed: dockStore.removeAppFromFolder(id, appId), id, appId };
				};
				const openFolder = (arg?: unknown) => {
					const { obj, id } = readFolderId(arg);
					if (!id) return { ok: false, error: 'Usage: dock open-folder <id>' };
					const opened = dockStore.requestOpenFolder(id, {
						focusRename: Boolean(obj?.focusRename),
						openPicker: Boolean(obj?.openPicker)
					});
					return { ok: true, opened, id };
				};
				return {
					'create-folder': createFolder,
					createFolder,
					'rename-folder': renameFolder,
					renameFolder,
					'delete-folder': deleteFolder,
					deleteFolder,
					'ungroup-folder': ungroupFolder,
					ungroupFolder,
					'add-to-folder': addToFolder,
					addToFolder,
					'remove-from-folder': removeFromFolder,
					removeFromFolder,
					'open-folder': openFolder,
					openFolder
				};
			})(),
			status: () => ({
				visible: dockStore.visible,
				revealed: dockStore.shownOnAnyMonitor,
				forceReveal: dockStore.forceReveal,
				position: dockStore.config.position,
				visibility: dockStore.config.visibility,
				iconSize: dockStore.config.iconSize,
				pinned: dockStore.pinnedIds,
				folders: dockStore.appFolders.map((f) => ({
					id: f.id,
					name: f.name,
					count: f.apps.length
				})),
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
