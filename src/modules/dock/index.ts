/**
 * Standalone App Dock Host Container Module (`src/modules/dock/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { createWmBusClient } from '#ui';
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

	style: async () => (await import('./style.css')).default,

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
				keywords: [
					'dock',
					'taskbar',
					'app bar',
					'pinned apps',
					'launcher',
					'folder stacks',
					'auto-hide',
					'dodge'
				],
				relatedPages: ['workspace/bar', 'workspace/launcher', 'look-and-feel/theme']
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
							icon: 'dock_to_bottom',
							keywords: ['dock', 'taskbar', 'position', 'edge', 'bottom', 'left', 'right', 'side']
						}
					),
					owned.slider('iconSize', 38, {
						label: 'Icon Size',
						description: 'Size of pinned and running application icons',
						icon: 'apps',
						min: 24,
						max: 72,
						step: 2,
						unit: 'px',
						keywords: ['dock', 'icon', 'size', 'scale', 'big', 'small']
					}),
					owned.slider('margin', 0, {
						label: 'Edge Margin',
						description: 'Gap between the dock and the screen edge',
						icon: 'margin',
						min: 0,
						max: 32,
						step: 1,
						unit: 'px',
						keywords: ['dock', 'margin', 'gap', 'padding', 'floating', 'edge']
					}),
					owned.toggle('showSeparator', true, {
						label: 'Separator Between Pinned & Running',
						description: 'Draw a divider between pinned apps and running-only apps',
						icon: 'horizontal_rule',
						keywords: ['dock', 'separator', 'divider', 'pinned', 'running', 'line']
					}),
					owned.toggle('multiMonitor', false, {
						label: 'Show on Every Monitor',
						description: 'Mirror the dock on all displays instead of only the focused one',
						icon: 'monitor',
						keywords: ['dock', 'multi-monitor', 'multiple', 'displays', 'every', 'all screens', 'mirror']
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
							icon: 'visibility',
							keywords: ['dock', 'visibility', 'dodge', 'auto-hide', 'autohide', 'always', 'hide', 'reveal']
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
						keywords: ['dock', 'dwell', 'reveal', 'delay', 'hover', 'hot edge'],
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
						keywords: ['dock', 'leave', 'hide', 'delay', 'timeout'],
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
						icon: 'history',
						keywords: ['dock', 'recents', 'folder', 'stack', 'downloads', 'screenshots']
					}),
					owned.text('folderStacks', '~/Downloads, ~/Pictures/Screenshots', {
						label: 'Watched Folders',
						description: 'Comma-separated folder paths merged into Recents (use ~ for your home folder)',
						icon: 'folder_open',
						placeholder: '~/Downloads, ~/Pictures/Screenshots',
						keywords: ['dock', 'recents', 'folders', 'stacks', 'paths', 'downloads', 'documents'],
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
							keywords: ['dock', 'recents', 'badge', 'count', 'unseen', 'off'],
							visible: (v) => v.showFolderStacks !== false
						}
					),
					owned.toggle('showTrashStack', true, {
						label: 'Open Trash as Stack Popup',
						description: 'Clicking Trash opens the quick popup with Restore/Empty instead of launching the file manager',
						icon: 'delete',
						keywords: ['dock', 'trash', 'stack', 'popup', 'restore']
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
				const parseArg = (raw: unknown): Record<string, unknown> | null => {
					if (!raw) return null;
					if (typeof raw === 'object') return raw as Record<string, unknown>;
					if (typeof raw === 'string') {
						const trimmed = raw.trim();
						if (trimmed.startsWith('{')) {
							try {
								const parsed = JSON.parse(trimmed);
								return parsed && typeof parsed === 'object'
									? (parsed as Record<string, unknown>)
									: null;
							} catch {
								return null;
							}
						}
					}
					return null;
				};
				const toApps = (raw: unknown): string[] => {
					if (Array.isArray(raw)) {
						return raw.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
					}
					if (typeof raw === 'string') {
						return raw.split(',').map((x) => x.trim()).filter(Boolean);
					}
					return [];
				};
				const createFolder = (arg?: unknown, appsArg?: unknown) => {
					const obj = parseArg(arg);
					const name = obj
						? String(obj.name ?? 'Folder')
						: typeof arg === 'string' && arg.trim()
							? arg.trim()
							: 'Folder';
					const appsList = obj ? toApps(obj.apps) : toApps(appsArg);
					const folder = dockStore.createFolder(name, appsList);
					return { ok: true, folder };
				};
				const renameFolder = (arg?: unknown, nameArg?: unknown) => {
					const obj = parseArg(arg);
					const id = obj ? String(obj.id ?? '').trim() : String(arg ?? '').trim();
					const name = obj ? String(obj.name ?? '') : String(nameArg ?? '');
					if (!id || !name.trim()) {
						return { ok: false, error: 'Usage: dock rename-folder <id> <name>' };
					}
					return { ok: true, renamed: dockStore.renameFolder(id, name), id, name: name.trim() };
				};
				const deleteFolder = (arg?: unknown) => {
					const obj = parseArg(arg);
					const id = obj ? String(obj.id ?? '').trim() : String(arg ?? '').trim();
					if (!id) return { ok: false, error: 'Usage: dock delete-folder <id>' };
					return { ok: true, deleted: dockStore.deleteFolder(id), id };
				};
				const ungroupFolder = (arg?: unknown) => {
					const obj = parseArg(arg);
					const id = obj ? String(obj.id ?? '').trim() : String(arg ?? '').trim();
					if (!id) return { ok: false, error: 'Usage: dock ungroup-folder <id>' };
					return { ok: true, ungrouped: dockStore.ungroupFolder(id), id };
				};
				const addToFolder = (arg?: unknown, appArg?: unknown, rmArg?: unknown) => {
					const obj = parseArg(arg);
					const id = obj ? String(obj.id ?? obj.folderId ?? '').trim() : String(arg ?? '').trim();
					const appId = obj ? String(obj.appId ?? '').trim() : String(appArg ?? '').trim();
					const removeStandalone = obj ? Boolean(obj.removeStandalone) : rmArg === 'true' || rmArg === true;
					if (!id || !appId) {
						return { ok: false, error: 'Usage: dock add-to-folder <id> <appId>' };
					}
					return { ok: true, added: dockStore.addAppToFolder(id, appId, removeStandalone), id, appId };
				};
				const removeFromFolder = (arg?: unknown, appArg?: unknown) => {
					const obj = parseArg(arg);
					const id = obj ? String(obj.id ?? obj.folderId ?? '').trim() : String(arg ?? '').trim();
					const appId = obj ? String(obj.appId ?? obj.key ?? '').trim() : String(appArg ?? '').trim();
					if (!id || !appId) {
						return { ok: false, error: 'Usage: dock remove-from-folder <id> <appId>' };
					}
					return { ok: true, removed: dockStore.removeAppFromFolder(id, appId), id, appId };
				};
				const openFolder = (arg?: unknown) => {
					const obj = parseArg(arg);
					const id = obj ? String(obj.id ?? obj.folderId ?? '').trim() : String(arg ?? '').trim();
					if (!id) return { ok: false, error: 'Usage: dock open-folder <id>' };
					const focusRename = Boolean(obj?.focusRename);
					const openPicker = Boolean(obj?.openPicker);
					const opened = dockStore.requestOpenFolder(id, { focusRename, openPicker });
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
