import type { InputModeContract, PortalContract } from './deps.types.ts';
import { desktopStyle } from '#ui/theme';
import { createModuleSlot, defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { compileStyleRules, applyA11yGlobally, createConfigRevision, getA11yStore, type A11ySettingsState } from '#ui';

export const { configRevision, watchModuleConfig } = createConfigRevision();

export interface A11yModuleConfig {
	showPillWhenDefault?: boolean;
}

/** Resolves whether the bar pill stays visible while every assistive feature is at its default. */
export function resolveShowPillWhenDefault(
	config?: Partial<A11yModuleConfig> | null,
	ctxConfig?: Partial<A11yModuleConfig> | null
): boolean {
	return (config?.showPillWhenDefault ?? ctxConfig?.showPillWhenDefault) !== false;
}

/** Host theme keys that mirror into the a11y store (see `boot.ts`) and must be re-synced to the XDG Portal. */
const THEME_A11Y_KEYS = new Set(['reduceMotion', 'animationScale', 'reduceTransparency', 'highContrast']);

export interface ActiveA11ySummary {
	readonly highContrast: boolean;
	readonly reducedMotion: boolean;
	readonly reducedTransparency: boolean;
	readonly diffNoColor: boolean;
	readonly largeTargets: boolean;
	readonly textScale: number;
	readonly animationSpeed: number;
	readonly screenReader: boolean;
	readonly oskVisible: boolean;
	readonly tags: readonly string[];
	readonly hasAny: boolean;
}

const slot = createModuleSlot<A11yModuleConfig>();
export const getA11yContext = slot.get;

/** Safely reads the persisted A11y store snapshot without throwing in headless test environments. */
export function readA11yStoreSnapshot(): A11ySettingsState | null {
	try {
		return getA11yStore().current;
	} catch {
		return null;
	}
}

/**
 * Computes a unified accessibility status snapshot across XDG Portal, local `a11yStore`,
 * GTK/Adwaita `desktopStyle`, and `InputModeContract` so Pill, Tile, and IPC stay in sync.
 */
export function getActiveA11yFeatures(opts: {
	portal?: PortalContract | null;
	inputMode?: InputModeContract | null;
	store?: A11ySettingsState | null;
	includeDesktopStyle?: boolean;
}): ActiveA11ySummary {
	const { portal = null, inputMode = null, store = null, includeDesktopStyle = true } = opts;
	const highContrast = Boolean(
		portal?.highContrast || store?.highContrast || (includeDesktopStyle && desktopStyle.highContrast)
	);
	const reducedMotion = Boolean(
		portal?.reducedMotion ||
			store?.reduceMotion ||
			(store !== null && store.animationSpeed <= 0) ||
			(includeDesktopStyle && desktopStyle.reducedMotion)
	);
	const reducedTransparency = Boolean(
		portal?.reducedTransparency ||
			store?.reduceTransparency ||
			(includeDesktopStyle && desktopStyle.prefersReducedTransparency)
	);
	const diffNoColor = Boolean(store?.diffNoColor);
	const largeTargets = Boolean(store?.largeTargets);

	let textScale = 1.0;
	if (portal && Math.abs(portal.textScale - 1.0) > 0.01) {
		textScale = portal.textScale;
	} else if (store && Math.abs(store.textScale - 1.0) > 0.01) {
		textScale = store.textScale;
	} else if (includeDesktopStyle) {
		const dtScale = desktopStyle.textScalingFactor;
		if (Number.isFinite(dtScale) && Math.abs(dtScale - 1.0) > 0.01) {
			textScale = dtScale;
		}
	}

	const animationSpeed = reducedMotion ? 0 : (store?.animationSpeed ?? 1.0);
	const screenReader = Boolean(
		store?.screenReader || (includeDesktopStyle && desktopStyle.screenReaderEnabled)
	);
	const oskVisible = Boolean(inputMode?.oskVisible);

	const tags: string[] = [];
	if (highContrast) tags.push('High Contrast');
	if (reducedMotion) tags.push('Reduced Motion');
	else if (Math.abs(animationSpeed - 1.0) > 0.01) tags.push(`${animationSpeed.toFixed(1)}× Motion`);
	if (reducedTransparency) tags.push('Opaque');
	if (diffNoColor) tags.push('Shape Cues');
	if (largeTargets) tags.push('Large Targets');
	if (Math.abs(textScale - 1.0) > 0.01) tags.push(`${textScale.toFixed(1)}× Text`);
	if (screenReader) tags.push('Orca');
	if (oskVisible) tags.push('OSK');

	return {
		highContrast,
		reducedMotion,
		reducedTransparency,
		diffNoColor,
		largeTargets,
		textScale,
		animationSpeed,
		screenReader,
		oskVisible,
		tags,
		hasAny: tags.length > 0
	};
}

function buildA11yEventPayload(state: A11ySettingsState) {
	const effectiveReduceMotion = Boolean(state.reduceMotion || state.animationSpeed <= 0);
	const largeTargets = Boolean(state.largeTargets);
	return {
		highContrast: state.highContrast,
		reduceTransparency: state.reduceTransparency,
		reduceMotion: effectiveReduceMotion,
		diffNoColor: state.diffNoColor,
		largeTargets,
		screenReader: state.screenReader,
		textScale: state.textScale,
		animationScale: effectiveReduceMotion ? 0 : state.animationSpeed,
		classes: {
			'high-contrast': state.highContrast,
			'reduce-transparency': state.reduceTransparency,
			'reduce-motion': effectiveReduceMotion,
			'diff-no-color': state.diffNoColor,
			'tablet-mode': largeTargets
		}
	};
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
	const resolvedCtx = ctx ?? slot.get();
	const portal = portalOverride ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null;
	const payload = buildA11yEventPayload(state);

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
	if (portal.reducedMotion !== payload.reduceMotion && portal.setReducedMotion) {
		ops.push(portal.setReducedMotion(payload.reduceMotion));
	}
	if (Math.abs(portal.textScale - state.textScale) > 0.01 && portal.setTextScale) {
		ops.push(portal.setTextScale(state.textScale));
	}
	if (ops.length > 0) {
		await Promise.allSettled(ops);
	}
}

/**
 * Patches the persistent `a11yStore`, applies GTK4 shell classes/tokens globally,
 * emits shell update events, and syncs to `PortalContract`.
 */
export async function applyA11yPatch(
	patch: Partial<A11ySettingsState>,
	ctx?: ModuleContext<A11yModuleConfig> | null,
	portalOverride?: PortalContract | null
): Promise<A11ySettingsState | null> {
	let nextState: A11ySettingsState | null = null;
	try {
		const store = getA11yStore();
		nextState = { ...store.current, ...patch };
		store.set(nextState);
		applyA11yGlobally(nextState);
	} catch {
		// ignore in headless test environments
	}
	if (nextState) {
		await syncA11yState(nextState, ctx, portalOverride);
	}
	return nextState;
}

function applyExternalPortalPatch(patch: Partial<A11ySettingsState>, ctx: ModuleContext<A11yModuleConfig>): void {
	try {
		const store = getA11yStore();
		const cur = store.current;
		const changed =
			(patch.highContrast !== undefined && patch.highContrast !== cur.highContrast) ||
			(patch.reduceTransparency !== undefined && patch.reduceTransparency !== cur.reduceTransparency) ||
			(patch.reduceMotion !== undefined && patch.reduceMotion !== cur.reduceMotion) ||
			(patch.textScale !== undefined && Math.abs(patch.textScale - cur.textScale) > 0.01);
		if (!changed) return;

		const nextState: A11ySettingsState = { ...cur, ...patch };
		store.set(nextState);
		applyA11yGlobally(nextState);

		const payload = buildA11yEventPayload(nextState);
		ctx.emit('a11y:changed', payload);
		ctx.emit('theme:a11y-updated', payload);
	} catch {
		// ignore in headless test environments
	}
}

export const a11yModule: ModuleBehavior<A11yModuleConfig> = {
	start(ctx) {
		slot.bind(ctx);
		watchModuleConfig(ctx);

		const resyncFromStore = () => {
			queueMicrotask(() => {
				if (ctx.scope.disposed) return;
				const snap = readA11yStoreSnapshot();
				if (snap) void syncA11yState(snap, ctx);
			});
		};
		ctx.on('host:setting-changed', (ev) => {
			if (ev?.moduleId === 'theme' && THEME_A11Y_KEYS.has(ev.key)) resyncFromStore();
		});
		ctx.on('host:config-applied', resyncFromStore);

		ctx.on('portal:high-contrast', (ev: unknown) => {
			const data = ev as { highContrast?: boolean } | null;
			if (typeof data?.highContrast === 'boolean') {
				applyExternalPortalPatch({ highContrast: data.highContrast }, ctx);
			}
		});
		ctx.on('portal:reduced-motion', (ev: unknown) => {
			const data = ev as { reducedMotion?: boolean } | null;
			if (typeof data?.reducedMotion === 'boolean') {
				applyExternalPortalPatch(
					{
						reduceMotion: data.reducedMotion,
						animationSpeed: data.reducedMotion ? 0 : 1.0
					},
					ctx
				);
			}
		});
		ctx.on('portal:reduced-transparency', (ev: unknown) => {
			const data = ev as { reducedTransparency?: boolean } | null;
			if (typeof data?.reducedTransparency === 'boolean') {
				applyExternalPortalPatch({ reduceTransparency: data.reducedTransparency }, ctx);
			}
		});
		ctx.on('portal:text-scale', (ev: unknown) => {
			const data = ev as { textScale?: number } | null;
			if (typeof data?.textScale === 'number' && Number.isFinite(data.textScale)) {
				const clamped = Number(Math.max(1.0, Math.min(2.0, data.textScale)).toFixed(1));
				applyExternalPortalPatch({ textScale: clamped }, ctx);
			}
		});
	},
	surfaces: {
		pill: () => import('./A11yPill.svelte').then((m) => m.default),
		tile: () => import('./A11yTile.svelte').then((m) => m.default),
		panel: () => import('./A11yPanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),
	settings: defineSettings({
		moduleId: 'a11y',
		page: 'accessibility/vision',
		pageSummary: () => {
			const s = getActiveA11yFeatures({ store: readA11yStoreSnapshot() });
			return s.hasAny ? s.tags.join(' · ') : null;
		},
		pages: [
			{
				id: 'accessibility/vision',
				category: 'accessibility',
				label: 'Vision, Hearing & Touch',
				description:
					'High contrast, reduced motion & transparency, text scale, screen reader, mono audio, on-screen keyboard, and large touch targets',
				icon: 'accessibility_new',
				order: 10
			}
		],
		groups: [
			{
				id: 'a11y-indicator',
				page: 'accessibility/vision',
				title: 'Bar Indicator',
				description: 'Quick-access accessibility pill in the status bar',
				order: 20,
				fields: [
					owned.toggle('showPillWhenDefault', true, {
						label: 'Always Show Accessibility Pill',
						description:
							'Keep the accessibility pill in the bar even when every assistive feature is at its default. Turn off to show it only while a feature is active.',
						icon: 'accessibility_new'
					})
				]
			}
		],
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
						description: 'Enable WCAG AAA high-contrast surfaces and borders across shell and apps'
					},
					{
						id: 'reduce-motion',
						title: 'Reduce Motion & Animation Speed',
						description: 'Turn off or slow shell animations and sync reduced motion to GTK, Qt, and Flatpak apps',
						keywords: ['vestibular']
					},
					{
						id: 'reduce-transparency',
						title: 'Reduce Transparency',
						description: 'Replace blurred glass surfaces with opaque backgrounds'
					},
					{
						id: 'diff-no-color',
						title: 'Differentiate Without Color',
						description: 'Add shape and icon cues so state is never conveyed by color alone',
						keywords: ['color blind', 'colorblind']
					},
					{
						id: 'screen-reader',
						title: 'Screen Reader',
						description: 'Toggle Orca / AT-SPI spoken announcements and screen reader support',
						keywords: ['speech', 'tts']
					},
					{
						id: 'mono-audio',
						title: 'Mono Audio',
						description: 'Merge stereo audio channels into mono for single-ear listening'
					},
					{
						id: 'text-scale',
						title: 'Text Scale',
						description: 'Adjust global desktop and shell text scaling factor',
						keywords: ['font', 'zoom']
					},
					{
						id: 'on-screen-keyboard',
						title: 'On-Screen Keyboard',
						description: 'Toggle the virtual touch keyboard for tablet and pointer input',
						keywords: ['osk']
					},
					{
						id: 'large-targets',
						title: 'Large Touch Targets',
						description: 'Enable bigger touch-sized buttons, pills, and tablet spacing across the shell'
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
				const summary = getActiveA11yFeatures({
					portal,
					inputMode,
					store: readA11yStoreSnapshot()
				});
				return {
					highContrast: summary.highContrast,
					reducedMotion: summary.reducedMotion,
					reducedTransparency: summary.reducedTransparency,
					diffNoColor: summary.diffNoColor,
					largeTargets: summary.largeTargets,
					textScale: summary.textScale,
					animationSpeed: summary.animationSpeed,
					screenReader: summary.screenReader,
					oskAvailable: inputMode?.oskAvailable ?? false,
					oskVisible: summary.oskVisible
				};
			},
			toggleHighContrast: async () => {
				const portal = ctx.useOptional<PortalContract>('portal');
				const store = readA11yStoreSnapshot();
				const next = !(portal?.highContrast || store?.highContrast);
				const updated = await applyA11yPatch({ highContrast: next }, ctx, portal);
				if (!updated) {
					if (portal?.setHighContrast) await portal.setHighContrast(next);
					ctx.emit('a11y:changed', { highContrast: next });
				}
				return { highContrast: next };
			},
			toggleLargeTargets: async () => {
				const store = readA11yStoreSnapshot();
				const next = !store?.largeTargets;
				const updated = await applyA11yPatch({ largeTargets: next }, ctx);
				if (!updated) {
					ctx.emit('a11y:changed', { largeTargets: next, classes: { 'tablet-mode': next } });
				}
				return { largeTargets: next };
			}
		};
	}
};

export default a11yModule;
