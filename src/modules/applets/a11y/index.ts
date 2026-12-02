import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { PortalContract } from '#modules/xdg-portal/types';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';
import { applyA11yGlobally, getA11yStore, type A11ySettingsState } from '#ui';

export interface A11yModuleConfig {
	showPillWhenDefault?: boolean;
}

let activeCtx: ModuleContext<A11yModuleConfig> | null = null;

/** Returns the active module context while the a11y module is started. */
export function getA11yContext(): ModuleContext<A11yModuleConfig> | null {
	return activeCtx;
}

/**
 * Emits shell theme/a11y class update events AND synchronizes every supported preference
 * to `PortalContract` so GTK, Qt, Flatpak, Firefox, and Electron apps match in real time.
 */
export async function syncA11yState(
	state: A11ySettingsState,
	ctx?: ModuleContext<A11yModuleConfig> | null,
	portalOverride?: PortalContract | null
): Promise<void> {
	const resolvedCtx = ctx ?? activeCtx;
	const portal = portalOverride ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null;
	const effectiveReduceMotion = Boolean(state.reduceMotion || state.animationSpeed <= 0);

	const payload = {
		highContrast: state.highContrast,
		reduceTransparency: state.reduceTransparency,
		reduceMotion: effectiveReduceMotion,
		diffNoColor: state.diffNoColor,
		screenReader: state.screenReader,
		textScale: state.textScale,
		animationScale: effectiveReduceMotion ? 0 : state.animationSpeed,
		classes: {
			'high-contrast': state.highContrast,
			'reduce-transparency': state.reduceTransparency,
			'reduce-motion': effectiveReduceMotion,
			'diff-no-color': state.diffNoColor
		}
	};

	resolvedCtx?.emit('a11y:changed', payload);
	resolvedCtx?.emit('theme:a11y-updated', payload);

	if (!portal) return;
	const ops: Promise<unknown>[] = [];
	if (portal.highContrast !== state.highContrast && portal.setHighContrast) {
		ops.push(portal.setHighContrast(state.highContrast));
	}
	if (portal.reducedTransparency !== state.reduceTransparency && portal.setReducedTransparency) {
		ops.push(portal.setReducedTransparency(state.reduceTransparency));
	}
	if (portal.reducedMotion !== effectiveReduceMotion && portal.setReducedMotion) {
		ops.push(portal.setReducedMotion(effectiveReduceMotion));
	}
	if (Math.abs(portal.textScale - state.textScale) > 0.01 && portal.setTextScale) {
		ops.push(portal.setTextScale(state.textScale));
	}
	if (ops.length > 0) {
		await Promise.allSettled(ops);
	}
}

export const a11yModule: ModuleBehavior<A11yModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		pill: () => import('./A11yPill.svelte').then((m) => m.default),
		tile: () => import('./A11yTile.svelte').then((m) => m.default),
		panel: () => import('./A11yPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'a11y',
		page: 'accessibility/vision',
		panes: [
			{
				id: 'a11y-panel',
				page: 'accessibility/vision',
				title: 'Accessibility Controls',
				order: 10,
				searchEntries: [
					{
						id: 'high-contrast',
						title: 'High Contrast',
						description: 'Enable WCAG AAA high-contrast surfaces and borders across shell and apps',
						keywords: ['accessibility', 'a11y', 'high contrast', 'wcag', 'vision']
					},
					{
						id: 'screen-reader',
						title: 'Screen Reader',
						description: 'Toggle Orca / AT-SPI spoken announcements and screen reader support',
						keywords: ['accessibility', 'a11y', 'screen reader', 'orca', 'speech', 'vision']
					},
					{
						id: 'mono-audio',
						title: 'Mono Audio',
						description: 'Merge stereo audio channels into mono for single-ear listening',
						keywords: ['accessibility', 'a11y', 'mono', 'audio', 'hearing']
					},
					{
						id: 'text-scale',
						title: 'Text Scale',
						description: 'Adjust global desktop and shell text scaling factor',
						keywords: ['accessibility', 'a11y', 'text', 'font', 'scale', 'zoom', 'vision']
					},
					{
						id: 'on-screen-keyboard',
						title: 'On-Screen Keyboard',
						description: 'Toggle the virtual touch keyboard for tablet and pointer input',
						keywords: ['accessibility', 'a11y', 'osk', 'keyboard', 'touch', 'tablet']
					}
				],
				load: () => import('./A11yPanel.svelte').then((m) => m.default)
			}
		]
	}),
	ipc(ctx) {
		return {
			status: () => {
				const portal = ctx.useOptional<PortalContract>('portal');
				const inputMode = ctx.useOptional<InputModeContract>('input-mode');
				return {
					highContrast: portal?.highContrast ?? false,
					reducedMotion: portal?.reducedMotion ?? false,
					reducedTransparency: portal?.reducedTransparency ?? false,
					textScale: portal?.textScale ?? 1.0,
					oskAvailable: inputMode?.oskAvailable ?? false,
					oskVisible: inputMode?.oskVisible ?? false
				};
			},
			toggleHighContrast: async () => {
				const portal = ctx.useOptional<PortalContract>('portal');
				const store = getA11yStore();
				const next = !(portal?.highContrast ?? store.current.highContrast ?? false);
				if (portal?.setHighContrast) await portal.setHighContrast(next);
				try {
					store.patch({ highContrast: next });
					applyA11yGlobally({ ...store.current, highContrast: next });
				} catch {
					// ignore in headless test environments
				}
				ctx.emit('a11y:changed', { highContrast: next });
				return { highContrast: next };
			}
		};
	}
};

export default a11yModule;
