/**
 * Bar Host Container Module (`src/modules/bar/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 * Uses `children(config)` so ONLY the submodules configured in `config.kdl` are ever loaded.
 */

import {
	defineSettings,
	normalizeCapabilityKey,
	owned,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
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

/** Config keys (camelCase + KDL kebab-case) that define pill layout rather than look/behavior. */
const LAYOUT_KEYS = new Set<string>([
	'start',
	'center',
	'end',
	'pinned',
	'centerLeft',
	'center-left',
	'centerRight',
	'center-right'
]);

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
				description:
					'Edge, size, floating glass, spacing, auto-hide behavior, display notch, and pill layout',
				icon: 'web_asset',
				order: 10,
				keywords: [
					'bar',
					'panel',
					'topbar',
					'top bar',
					'status bar',
					'statusbar',
					'pills',
					'notch',
					'floating',
					'auto-hide',
					'widgets'
				],
				relatedPages: ['workspace/dock', 'workspace/clock-weather', 'look-and-feel/theme']
			}
		],
		groups: [
			{
				id: 'bar-layout',
				page: 'workspace/bar',
				title: 'Position & Size',
				description: 'Where the bar sits and how thick it is. Changes apply instantly.',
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
							description: 'Screen edge where the bar is anchored (Left / Right gives a vertical bar)',
							icon: 'web_asset',
							keywords: ['bar', 'panel', 'position', 'edge', 'top', 'bottom', 'left', 'right', 'vertical']
						}
					),
					owned.slider('height', 36, {
						label: 'Bar Height',
						description: 'Thickness of the bar in logical pixels',
						icon: 'height',
						min: 24,
						max: 72,
						step: 1,
						unit: 'px',
						keywords: ['bar', 'height', 'size', 'thickness', 'width', 'compact', 'large']
					}),
					owned.slider('spacing', 4, {
						label: 'Pill Spacing',
						description: 'Gap between neighboring pills inside the bar',
						icon: 'space_bar',
						min: 0,
						max: 24,
						step: 1,
						unit: 'px',
						keywords: ['bar', 'spacing', 'gap', 'pills', 'density', 'padding']
					}),
					owned.slider('notchWidth', 0, {
						label: 'Display Notch Width',
						description:
							'Reserve a gap in the center of a horizontal bar for a camera notch or cutout (0 disables)',
						icon: 'smartphone',
						min: 0,
						max: 800,
						step: 10,
						unit: 'px',
						advanced: true,
						keywords: ['bar', 'notch', 'cutout', 'camera', 'macbook', 'center gap'],
						visible: (v) => v.position !== 'left' && v.position !== 'right'
					}),
					owned.slider('narrowThresholdPx', 1100, {
						label: 'Narrow-Screen Threshold',
						description:
							'Screens narrower than this collapse lower-priority pills into the overflow menu',
						icon: 'devices',
						min: 480,
						max: 2560,
						step: 20,
						unit: 'px',
						advanced: true,
						keywords: ['bar', 'overflow', 'narrow', 'portrait', 'responsive', 'collapse', 'threshold']
					})
				]
			},
			{
				id: 'bar-appearance',
				page: 'workspace/bar',
				title: 'Floating Glass & Opacity',
				order: 20,
				fields: [
					owned.toggle('floating', true, {
						label: 'Floating Glass',
						description: 'Detach the bar from screen edges as a rounded glass pill',
						icon: 'rounded_corner',
						keywords: ['bar', 'floating', 'pill', 'glass', 'detached', 'rounded', 'island']
					}),
					owned.slider('margin', 6, {
						label: 'Outer Margin',
						description: 'Gap between the floating bar and screen edges',
						icon: 'margin',
						min: 0,
						max: 32,
						step: 1,
						unit: 'px',
						keywords: ['bar', 'margin', 'gap', 'padding', 'floating', 'inset'],
						visible: (v) => v.floating !== false
					}),
					owned.toggle('defloatOnMaximize', false, {
						label: 'Defloat on Maximize',
						description: 'Snap the floating bar flush to the edge while a window is maximized',
						icon: 'fullscreen',
						keywords: ['bar', 'defloat', 'maximize', 'dock', 'edge', 'flush', 'fullscreen'],
						visible: (v) => v.floating !== false
					}),
					owned.toggle('adaptiveOpacity', false, {
						label: 'Adaptive Opacity',
						description:
							'Adapt bar glass to wallpaper brightness and make it more opaque over maximized windows',
						icon: 'opacity',
						keywords: ['bar', 'opacity', 'adaptive', 'transparency', 'glass', 'luminance', 'light wallpaper']
					}),
					owned.toggle('dimInactiveOutputs', true, {
						label: 'Dim Bars on Other Monitors',
						description: 'Fade the bar on monitors that do not have keyboard focus (multi-monitor only)',
						icon: 'monitor',
						keywords: ['bar', 'dim', 'inactive', 'monitor', 'multi-monitor', 'focus', 'secondary display']
					})
				]
			},
			{
				id: 'bar-visibility',
				page: 'workspace/bar',
				title: 'Auto-Hide & Behavior',
				description: 'Reveal timing for Auto-Hide and Dodge modes, plus popover memory caching.',
				order: 30,
				fields: [
					owned.select(
						'visibility',
						'always',
						[
							{ value: 'always', label: 'Always Visible', description: 'Reserves screen space' },
							{ value: 'auto-hide', label: 'Auto-Hide', description: 'Reveal on edge hover' },
							{ value: 'dodge-windows', label: 'Dodge Windows', description: 'Hide when windows overlap' }
						],
						{
							label: 'Visibility',
							description: 'Keep the bar visible, auto-hide it, or hide only when windows overlap it',
							icon: 'visibility_off',
							keywords: ['bar', 'autohide', 'auto-hide', 'visibility', 'dodge', 'hide', 'reveal', 'fullscreen']
						}
					),
					owned.slider('dwellMs', 150, {
						label: 'Reveal Delay',
						description: 'How long the pointer must rest on the screen edge before the bar slides in',
						icon: 'timer',
						min: 0,
						max: 1000,
						step: 10,
						unit: 'ms',
						advanced: true,
						keywords: ['bar', 'dwell', 'reveal', 'delay', 'hover', 'hot edge', 'auto-hide'],
						visible: (v) => (v.visibility ?? 'always') !== 'always'
					}),
					owned.slider('leaveDelayMs', 320, {
						label: 'Hide Delay',
						description: 'How long the bar stays after the pointer leaves before sliding away',
						icon: 'hourglass_bottom',
						min: 0,
						max: 2000,
						step: 20,
						unit: 'ms',
						advanced: true,
						keywords: ['bar', 'leave', 'hide', 'delay', 'timeout', 'auto-hide'],
						visible: (v) => (v.visibility ?? 'always') !== 'always'
					}),
					owned.slider('idleUnmountMs', 30000, {
						label: 'Popover Cache Lifetime',
						description:
							'How long a closed bar popover stays warm in memory before being released (0 frees immediately)',
						icon: 'memory',
						min: 0,
						max: 600000,
						step: 1000,
						unit: 'ms',
						advanced: true,
						keywords: ['bar', 'popover', 'idle', 'unmount', 'memory', 'cache', 'panel', 'ram']
					})
				]
			}
		],
		panes: [
			{
				id: 'bar-sections',
				page: 'workspace/bar',
				title: 'Bar Pills & Sections',
				order: 50,
				searchEntries: [
					{
						id: 'bar-pills-sections',
						title: 'Bar Pills & Sections',
						description: 'Reorder bar pills, move between Left / Center / Right, or hide pills',
						keywords: ['bar', 'pills', 'sections', 'reorder', 'widgets', 'layout', 'hide', 'edit mode', 'tray', 'clock']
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

		// Live-apply every owned bar setting. Layout-defining keys (sections / pinned pills) rebuild the
		// persisted layout; all appearance + behavior knobs only refresh the reactive config (keeps undo history).
		const offSettingChanged = ctx.on('host:setting-changed', (ev) => {
			if (ev.moduleId !== 'bar') return;
			if (LAYOUT_KEYS.has(ev.key)) {
				barState.configure(ctx.config, ctx, { compositor, inputMode, session });
			} else {
				barState.updateConfig(ctx.config);
			}
			syncBarGeometryCss();
		});

		// Cross-module panel bus hooks (normalized capability-first `panel:*` + legacy `bar:*-panel` aliases)
		const resolvePanelTarget = (
			payload: unknown
		): { id: string; subpage?: string; monitorKey?: string } | null => {
			if (typeof payload === 'string' && payload.trim()) {
				return { id: payload.trim() };
			}
			if (!payload || typeof payload !== 'object') return null;
			const p = payload as {
				id?: unknown;
				capability?: unknown;
				subpage?: unknown;
				monitorKey?: unknown;
			};
			let targetId = typeof p.id === 'string' ? p.id.trim() : '';
			if (!targetId && typeof p.capability === 'string' && p.capability.trim()) {
				const cap = normalizeCapabilityKey(p.capability);
				const provider = ctx.getActiveModules().find((m) => m.provides.includes(cap));
				if (provider) targetId = provider.id;
			}
			if (!targetId) return null;
			return {
				id: targetId,
				subpage: typeof p.subpage === 'string' ? p.subpage : undefined,
				monitorKey: typeof p.monitorKey === 'string' ? p.monitorKey : undefined
			};
		};

		const handleOpenPanel = (payload: unknown): void => {
			const target = resolvePanelTarget(payload);
			if (target) {
				barPopouts.open(target.id, target.subpage, { monitorKey: target.monitorKey });
			}
		};

		const handleTogglePanel = (payload: unknown): void => {
			const target = resolvePanelTarget(payload);
			if (target) {
				barPopouts.toggle(target.id, target.subpage, { monitorKey: target.monitorKey });
			}
		};

		const handleClosePanel = (payload: unknown): void => {
			const target = resolvePanelTarget(payload);
			if (target) {
				barPopouts.close(target.id, target.monitorKey);
				return;
			}
			if (
				payload &&
				typeof payload === 'object' &&
				typeof (payload as { capability?: unknown }).capability === 'string'
			) {
				return;
			}
			const monitorKey =
				payload &&
				typeof payload === 'object' &&
				typeof (payload as { monitorKey?: unknown }).monitorKey === 'string'
					? (payload as { monitorKey: string }).monitorKey
					: undefined;
			barPopouts.close(undefined, monitorKey);
		};

		const offPanelOpen = ctx.on('panel:open', handleOpenPanel);
		const offPanelToggle = ctx.on('panel:toggle', handleTogglePanel);
		const offPanelClose = ctx.on('panel:close', handleClosePanel);
		const offOpen = ctx.on('bar:open-panel', handleOpenPanel);
		const offToggle = ctx.on('bar:toggle-panel', handleTogglePanel);
		const offClose = ctx.on('bar:close-panel', handleClosePanel);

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

		const offGestureScrub = ctx.on<{
			target?: string;
			phase?: string;
			progress?: number;
		}>('compositor:gesture-scrub', (ev) => {
			if (!ev || ev.phase !== 'End') return;
			const t = String(ev.target ?? '').trim();
			if (
				(t === 'control-center' || t === 'dash' || t === 'notifications') &&
				Number(ev.progress ?? 0) >= 0.42
			) {
				barPopouts.toggle(t);
			}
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
			offPanelOpen();
			offPanelToggle();
			offPanelClose();
			offOpen();
			offToggle();
			offClose();
			offGestureScrub();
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
