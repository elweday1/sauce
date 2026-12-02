/**
 * Control Center Host Container Module (`src/modules/control-center/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Uses `children(config)` so ONLY the tile submodules configured in `config.kdl` are ever loaded.
 */

import type { ModuleBehavior, ModuleContext } from '#host';
import type { AudioContract } from '#modules/pipewire/types';
import type { BatteryContract } from '#modules/upower/types';
import type { BluetoothContract } from '#modules/bluez/types';
import type { CompositorContract } from '#modules/niri/types';
import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { NetworkContract } from '#modules/nm/types';
import type { NightLightContract } from '#modules/gamma/types';
import type { NotificationsContract } from '#modules/notifications-daemon/types';
import type { SessionContract } from '#modules/logind-idle/types';
import {
	ccGrid,
	resolveCcChildren
} from './cc-grid.svelte.ts';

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

	style: async () => (await import('./style.css')).default,

	start(ctx: ModuleContext<Record<string, unknown>>) {
		ccGrid.configure(ctx.config, ctx, {
			compositor: ctx.useOptional<CompositorContract>('compositor') ?? null,
			network: ctx.useOptional<NetworkContract>('network') ?? null,
			bluetooth: ctx.useOptional<BluetoothContract>('bluetooth') ?? null,
			audio: ctx.useOptional<AudioContract>('audio') ?? null,
			battery: ctx.useOptional<BatteryContract>('battery') ?? null,
			nightLight: ctx.useOptional<NightLightContract>('night-light') ?? null,
			session: ctx.useOptional<SessionContract>('session') ?? null,
			notifications: ctx.useOptional<NotificationsContract>('notifications') ?? null,
			inputMode: ctx.useOptional<InputModeContract>('input-mode') ?? null
		});

		const offSubpage = ctx.on('cc:subpage', (payload) => {
			if (typeof payload === 'string' && payload) {
				ccGrid.openSubpage(payload);
				ctx.emit('bar:open-panel', { id: 'control-center', subpage: payload });
			}
		});

		const offEdit = ctx.on('cc:edit', (payload) => {
			const enabled = typeof payload === 'boolean' ? payload : undefined;
			ccGrid.toggleEditMode(enabled);
			if (ccGrid.editMode) {
				ctx.emit('bar:open-panel', { id: 'control-center', subpage: 'edit' });
			}
		});

		const offCloseAll = ctx.on('surface:close-all', () => {
			ccGrid.resetSubpages();
			ccGrid.toggleEditMode(false);
			ccGrid.isOpen = false;
			ctx.emit('bar:close-panel', { id: 'control-center' });
		});

		return () => {
			offSubpage();
			offEdit();
			offCloseAll();
			ccGrid.teardown();
		};
	},

	ipc(ctx) {
		return {
			toggle: (subpage?: string) => {
				const cleanSub = subpage?.trim() || undefined;
				if (cleanSub === 'edit') {
					ccGrid.toggleEditMode(true);
				} else if (cleanSub) {
					ccGrid.openSubpage(cleanSub);
				}
				ctx.emit('bar:toggle-panel', { id: 'control-center', subpage: cleanSub });
				return { ok: true, subpage: cleanSub ?? null, editMode: ccGrid.editMode };
			},
			open: (subpage?: string) => {
				const cleanSub = subpage?.trim() || undefined;
				if (cleanSub === 'edit') {
					ccGrid.toggleEditMode(true);
				} else if (cleanSub) {
					ccGrid.openSubpage(cleanSub);
				} else {
					ccGrid.resetSubpages();
				}
				ctx.emit('bar:open-panel', { id: 'control-center', subpage: cleanSub });
				return { ok: true, subpage: cleanSub ?? null, editMode: ccGrid.editMode };
			},
			close: () => {
				ccGrid.resetSubpages();
				ccGrid.toggleEditMode(false);
				ctx.emit('bar:close-panel', { id: 'control-center' });
				return { ok: true };
			},
			edit: (arg?: string) => {
				if (arg === 'undo') {
					return { undone: ccGrid.undo(), editMode: ccGrid.editMode };
				}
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
				if (editMode) {
					ctx.emit('bar:open-panel', { id: 'control-center', subpage: 'edit' });
				}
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
