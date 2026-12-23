/**
 * Control Center Host Container Module (`src/modules/control-center/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Uses `children(config)` so ONLY the tile submodules configured in `config.kdl` are ever loaded.
 */

import { bindEvents, type ModuleBehavior, type ModuleContext } from '#host';
import { compileStyleRules, getSharedWmBusClient } from '#ui';
import type {
	AudioContract,
	BatteryContract,
	BluetoothContract,
	CompositorContract,
	InputModeContract,
	NetworkContract,
	NightLightContract,
	NotificationsContract,
	SessionContract
} from './deps.types.ts';
import { ADD_SUBPAGE_ID, ccGrid, resolveCcChildren } from './cc-grid.svelte.ts';

export {
	CC_GRID_COLS,
	ccGrid,
	CcGridStore,
	computeResponsiveGridWidth,
	DEFAULT_CC_CATALOG_EXTRAS,
	DEFAULT_CC_TILES,
	parseCcConfig,
	resolveCcChildren,
	snapCcSpan,
	type CcConfig,
	type CcTileItem,
	type CcTileSpan
} from './cc-grid.svelte.ts';

export const controlCenterModule: ModuleBehavior<Record<string, unknown>> = {
	children(config) {
		return resolveCcChildren(config);
	},

	surfaces: {
		pill: () => import('./ControlCenterPill.svelte'),
		panel: () => import('./ControlCenterPanel.svelte')
	},

	style: async () => compileStyleRules((await import('./styles.ts')).controlCenterStyles),

	start(ctx: ModuleContext<Record<string, unknown>>) {
		ccGrid.configure(ctx.config, ctx, {
			compositor: (getSharedWmBusClient(ctx) as unknown as CompositorContract) ?? null,
			network: ctx.useOptional<NetworkContract>('network') ?? null,
			bluetooth: ctx.useOptional<BluetoothContract>('bluetooth') ?? null,
			audio: ctx.useOptional<AudioContract>('audio') ?? null,
			battery: ctx.useOptional<BatteryContract>('battery') ?? null,
			nightLight: ctx.useOptional<NightLightContract>('night-light') ?? null,
			session: ctx.useOptional<SessionContract>('session') ?? null,
			notifications: ctx.useOptional<NotificationsContract>('notifications') ?? null,
			inputMode: ctx.useOptional<InputModeContract>('input-mode') ?? null
		});

		const offEvents = bindEvents(ctx, {
			'cc:subpage': (payload) => {
				if (typeof payload === 'string' && payload) {
					ccGrid.openSubpage(payload);
					ctx.emit('panel:open', { id: 'control-center', subpage: payload });
				}
			},
			'cc:edit': (payload) => {
				ccGrid.toggleEditMode(typeof payload === 'boolean' ? payload : undefined);
				if (ccGrid.editMode) ctx.emit('panel:open', { id: 'control-center', subpage: 'edit' });
			},
			'surface:close-all': () => {
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
				ccGrid.isOpen = false;
				ctx.emit('panel:close', { id: 'control-center' });
			}
		});

		return () => {
			offEvents();
			ccGrid.teardown();
		};
	},

	ipc(ctx) {
		const routeSubpage = (topic: 'panel:toggle' | 'panel:open', subpage?: string, resetEmpty = false) => {
			const cleanSub = subpage?.trim() || undefined;
			if (cleanSub === 'edit') ccGrid.toggleEditMode(true);
			else if (cleanSub === 'add') ccGrid.openSubpage(ADD_SUBPAGE_ID);
			else if (cleanSub) ccGrid.openSubpage(cleanSub);
			else if (resetEmpty) ccGrid.resetSubpages();
			ctx.emit(topic, { id: 'control-center', subpage: cleanSub });
			return { ok: true, subpage: cleanSub ?? null, editMode: ccGrid.editMode };
		};
		return {
			toggle: (subpage?: string) => routeSubpage('panel:toggle', subpage),
			open: (subpage?: string) => routeSubpage('panel:open', subpage, true),
			close: () => {
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
				ctx.emit('panel:close', { id: 'control-center' });
				return { ok: true };
			},
			edit: (arg?: string) => {
				if (arg === 'undo') return { undone: ccGrid.undo(), editMode: ccGrid.editMode };
				if (arg === 'reset') {
					ccGrid.reset();
					return { reset: true, editMode: ccGrid.editMode };
				}
				const force =
					arg === 'on' || arg === 'true'
						? true
						: arg === 'off' || arg === 'false'
							? false
							: undefined;
				const editMode = ccGrid.toggleEditMode(force);
				if (editMode) ctx.emit('panel:open', { id: 'control-center', subpage: 'edit' });
				return { editMode, canUndo: ccGrid.canUndo };
			},
			status: () => ({
				open: ccGrid.isOpen,
				activeSubpage: ccGrid.activeSubpage,
				editMode: ccGrid.editMode,
				tiles: ccGrid.activeItems,
				pinnedToBar: ccGrid.pinnedToBar
			})
		};
	}
};

export default controlCenterModule;
