/**
 * Bar Host Container Module (`src/modules/bar/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Uses `children(config)` so ONLY the submodules configured in `config.kdl` are ever loaded.
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { createWmBusClient } from '#ui';
import type { CompositorContract, InputModeContract, SessionContract } from './deps.types.ts';
import { barPopouts } from './bar-popouts.svelte.ts';
import {
	barState,
	resolveBarChildren,
	type BarSection
} from './bar-state.svelte.ts';

export { barPopouts, BarPopoutsRegistry } from './bar-popouts.svelte.ts';
export {
	barState,
	BarStateService,
	computeOverflowPartition,
	parseBarConfig,
	resolveBarChildren,
	type BarConfig,
	type BarLayoutState,
	type BarPosition,
	type BarSection,
	type BarVisibility,
	type OverflowPartition
} from './bar-state.svelte.ts';

const VALID_SECTIONS = new Set<string>(['start', 'center', 'end']);

let barFocusHandler: ((monitorKey?: string) => boolean) | null = null;

/** Registers the active BarSurface keyboard-focus handler used by `bar.focus` IPC & `bar:focus` events. */
export function registerBarFocusHandler(fn: (monitorKey?: string) => boolean): () => void {
	barFocusHandler = fn;
	return () => {
		if (barFocusHandler === fn) {
			barFocusHandler = null;
		}
	};
}

function invokeBarFocus(monitorKey?: string): { focused: boolean; monitorKey: string | null } {
	barPopouts.showBar();
	const targetKey = barPopouts.resolveTargetMonitor(monitorKey);
	const focused = barFocusHandler ? Boolean(barFocusHandler(monitorKey ?? targetKey ?? undefined)) : false;
	return { focused, monitorKey: targetKey };
}

export const barModule: ModuleBehavior<Record<string, unknown>> = {
	children(config) {
		return resolveBarChildren(config);
	},

	surfaces: {
		overlay: () => import('./BarSurface.svelte')
	},

	style: async () => (await import('./style.css')).default,

	settings: defineSettings({
		moduleId: 'bar',
		page: 'workspace/bar',
		pages: [
			{
				id: 'workspace/bar',
				category: 'workspace',
				label: 'Bar',
				description: 'Position, height, floating glass, outer margin, and auto-hide',
				icon: 'web_asset',
				order: 10
			}
		],
		groups: [
			{
				id: 'bar-layout',
				page: 'workspace/bar',
				title: 'Bar Layout & Appearance',
				order: 10,
				fields: [
					owned.select(
						'position',
						'top',
						[
							{ value: 'top', label: 'Top' },
							{ value: 'bottom', label: 'Bottom' },
							{ value: 'left', label: 'Left' },
							{ value: 'right', label: 'Right' }
						],
						{
							label: 'Position',
							description: 'Screen edge where the status bar is anchored',
							icon: 'web_asset',
							keywords: ['bar', 'position', 'edge', 'top', 'bottom', 'left', 'right']
						}
					),
					owned.slider('height', 38, {
						label: 'Bar Height',
						description: 'Thickness of the bar in logical pixels',
						icon: 'height',
						min: 28,
						max: 56,
						step: 1,
						unit: 'px',
						keywords: ['bar', 'height', 'size', 'thickness']
					}),
					owned.toggle('floating', true, {
						label: 'Floating Glass',
						description: 'Detach the bar from screen edges with rounded corners',
						icon: 'rounded_corner',
						keywords: ['bar', 'floating', 'pill', 'glass', 'detached']
					}),
					owned.slider('margin', 8, {
						label: 'Outer Margin',
						description: 'Gap between the floating bar and screen edges',
						icon: 'margin',
						min: 0,
						max: 20,
						step: 1,
						unit: 'px',
						keywords: ['bar', 'margin', 'gap', 'padding', 'floating']
					}),
					owned.toggle('defloatOnMaximize', true, {
						label: 'Defloat on Maximize',
						description: 'Dock the floating bar flush against the edge when a window is maximized',
						icon: 'fullscreen',
						keywords: ['bar', 'defloat', 'maximize', 'dock', 'edge']
					}),
					owned.toggle('adaptiveOpacity', true, {
						label: 'Adaptive Opacity',
						description: 'Adjust bar glass opacity based on wallpaper luminance and window overlap',
						icon: 'opacity',
						keywords: ['bar', 'opacity', 'adaptive', 'transparency', 'glass']
					}),
					owned.select(
						'visibility',
						'always',
						[
							{ value: 'always', label: 'Always' },
							{ value: 'auto-hide', label: 'Auto-Hide' },
							{ value: 'dodge-windows', label: 'Dodge' }
						],
						{
							label: 'Visibility',
							description: 'Keep bar visible, auto-hide, or dodge maximized windows',
							icon: 'visibility_off',
							keywords: ['bar', 'autohide', 'auto-hide', 'visibility', 'dodge', 'hide']
						}
					)
				]
			}
		],
		panes: [
			{
				id: 'bar-sections',
				page: 'workspace/bar',
				title: 'Bar Pills & Sections',
				order: 20,
				searchEntries: [
					{
						id: 'bar-pills-sections',
						title: 'Bar Pills & Sections',
						description: 'Reorder bar pills, move between Left / Center / Right, or hide pills',
						keywords: ['bar', 'pills', 'sections', 'reorder', 'widgets', 'layout', 'hide']
					}
				],
				load: () => import('./BarSectionsPane.svelte').then((m) => m.default)
			}
		]
	}),

	start(ctx: ModuleContext<Record<string, unknown>>) {
		const compositor = createWmBusClient(ctx) as unknown as CompositorContract;
		ctx.scope.add(() => (compositor as unknown as { dispose?: () => void }).dispose?.());
		const inputMode = ctx.useOptional<InputModeContract>('input-mode') ?? null;
		const session = ctx.useOptional<SessionContract>('session') ?? null;

		const syncBarGeometryCss = () => {
			const c = barState.config;
			const h = Math.max(24, Math.min(72, Math.round(c.height)));
			const m = Math.max(0, Math.min(32, Math.round(c.margin)));
			const padY = h <= 30 ? 2 : h <= 36 ? 3 : 4;
			const pillH = Math.max(20, h - padY * 2 - 2);
			ctx.registerCss(
				[
					`window.shell-bar-window { --bar-height: ${h}px; --shell-bar-pad-y: ${padY}px; }`,
					`window.shell-bar-window .shell-bar-surface { min-height: ${h}px; padding-top: ${padY}px; padding-bottom: ${padY}px; }`,
					`window.shell-bar-window .shell-bar-surface.vertical { min-width: ${h}px; min-height: 0; padding-left: ${padY}px; padding-right: ${padY}px; }`,
					`window.shell-bar-window .shell-pill, window.shell-bar-window button.bar-fallback-pill { min-height: ${pillH}px; }`,
					`window.shell-bar-window .shell-bar-surface.floating-inset.bar-pos-top { margin: ${m}px ${m}px 0px ${m}px; }`,
					`window.shell-bar-window .shell-bar-surface.floating-inset.bar-pos-bottom { margin: 0px ${m}px ${m}px ${m}px; }`,
					`window.shell-bar-window .shell-bar-surface.floating-inset.bar-pos-left { margin: ${m}px 0px ${m}px ${m}px; }`,
					`window.shell-bar-window .shell-bar-surface.floating-inset.bar-pos-right { margin: ${m}px ${m}px ${m}px 0px; }`
				].join('\n'),
				'bar-geometry'
			);
		};

		barPopouts.setCompositor(compositor);
		barState.configure(ctx.config, ctx, { compositor, inputMode, session });
		syncBarGeometryCss();

		const offSettingChanged = ctx.on('host:setting-changed', (ev) => {
			if (ev.moduleId !== 'bar') return;
			barState.configure(ctx.config, ctx, { compositor, inputMode, session });
			syncBarGeometryCss();
		});

		// Cross-module event bus hooks (Control Center "Pin to Bar", external panel opens, etc.)
		const offOpen = ctx.on('bar:open-panel', (payload) => {
			if (typeof payload === 'string' && payload.trim()) {
				barPopouts.open(payload.trim());
				return;
			}
			if (!payload || typeof payload !== 'object') return;
			const p = payload as { id?: string; subpage?: string; monitorKey?: string };
			if (typeof p.id === 'string' && p.id) {
				barPopouts.open(p.id, p.subpage, { monitorKey: p.monitorKey });
			}
		});

		const offToggle = ctx.on('bar:toggle-panel', (payload) => {
			if (typeof payload === 'string' && payload.trim()) {
				barPopouts.toggle(payload.trim());
				return;
			}
			if (!payload || typeof payload !== 'object') return;
			const p = payload as { id?: string; subpage?: string; monitorKey?: string };
			if (typeof p.id === 'string' && p.id) {
				barPopouts.toggle(p.id, p.subpage, { monitorKey: p.monitorKey });
			}
		});

		const offClose = ctx.on('bar:close-panel', (payload) => {
			if (typeof payload === 'string' && payload.trim()) {
				barPopouts.close(payload.trim());
				return;
			}
			const p =
				payload && typeof payload === 'object'
					? (payload as { id?: string; monitorKey?: string })
					: {};
			barPopouts.close(p.id, p.monitorKey);
		});

		const offPin = ctx.on('bar:pin-submodule', (payload) => {
			if (!payload || typeof payload !== 'object') return;
			const p = payload as { id?: string; section?: string };
			if (typeof p.id === 'string' && p.id) {
				const sec: BarSection =
					p.section && VALID_SECTIONS.has(p.section) ? (p.section as BarSection) : 'end';
				barState.pinSubmodule(p.id, sec);
			}
		});

		const offUnpin = ctx.on('bar:unpin-submodule', (payload) => {
			if (!payload || typeof payload !== 'object') return;
			const p = payload as { id?: string };
			if (typeof p.id === 'string' && p.id) {
				barState.unpinSubmodule(p.id);
			}
		});

		const offEdit = ctx.on('bar:edit', (payload) => {
			if (typeof payload === 'boolean') barState.toggleEditMode(payload);
			else barState.toggleEditMode();
		});

		const offWallpaperLuminance = ctx.on('wallpaper:luminance', (payload) => {
			if (!payload || typeof payload !== 'object') return;
			barState.setWallpaperLuminance(payload);
		});

		const offCloseAll = ctx.on('surface:close-all', () => {
			barPopouts.close();
		});

		const offFocus = ctx.on('bar:focus', (payload) => {
			const monKey =
				typeof payload === 'string'
					? payload.trim() || undefined
					: payload && typeof payload === 'object' && typeof (payload as { monitorKey?: unknown }).monitorKey === 'string'
						? (payload as { monitorKey: string }).monitorKey.trim() || undefined
						: undefined;
			invokeBarFocus(monKey);
		});

		return () => {
			offSettingChanged();
			offOpen();
			offToggle();
			offClose();
			offPin();
			offUnpin();
			offEdit();
			offWallpaperLuminance();
			offCloseAll();
			offFocus();
			barFocusHandler = null;
			barPopouts.reset();
			barState.teardown();
		};
	},

	ipc(_ctx) {
		return {
			toggle: () => ({ visible: barPopouts.toggleBar() }),
			show: () => {
				barPopouts.showBar();
				return { visible: true };
			},
			hide: () => {
				barPopouts.hideBar();
				return { visible: false };
			},
			edit: (arg?: string) => {
				if (arg === 'on' || arg === 'true') {
					barState.toggleEditMode(true);
				} else if (arg === 'off' || arg === 'false') {
					barState.toggleEditMode(false);
				} else if (arg === 'undo') {
					return { undone: barState.undo(), editMode: barState.editMode };
				} else if (arg === 'reset') {
					barState.reset();
					return { reset: true, editMode: barState.editMode };
				} else {
					barState.toggleEditMode();
				}
				return { editMode: barState.editMode, canUndo: barState.canUndo };
			},
			open: (submoduleId?: string, subpage?: string) => {
				if (!submoduleId) {
					return { ok: false, error: 'Usage: bar open <submoduleId> [subpage]' };
				}
				const ok = barPopouts.open(submoduleId, subpage || undefined);
				return {
					ok,
					submoduleId,
					subpage: subpage ?? null,
					monitorKey: barPopouts.resolveTargetMonitor()
				};
			},
			close: (submoduleId?: string) => {
				const closed = barPopouts.close(submoduleId || undefined);
				return { ok: true, closed };
			},
			focus: (monitorKey?: string) => {
				const res = invokeBarFocus(monitorKey?.trim() || undefined);
				return { ok: true, ...res, visible: barPopouts.barVisible };
			},
			status: () => ({
				...barPopouts.snapshot(),
				position: barState.config.position,
				visibility: barState.config.visibility,
				floating: barState.config.floating,
				notchWidth: barState.config.notchWidth,
				editMode: barState.editMode,
				layout: barState.layout,
				pinned: barState.pinnedIds
			})
		};
	}
};

export default barModule;
