<script lang="ts">
	import type { InputModeContract, PortalContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, getA11yStore } from '#ui';
	import { getA11yContext, getActiveA11yFeatures, type A11yModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		onOpenSubpage,
		ctx,
		portal: portalProp,
		inputMode: inputModeProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		onOpenSubpage?: () => void;
		ctx?: ModuleContext<A11yModuleConfig>;
		portal?: PortalContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getA11yContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const inputMode = $derived(inputModeProp ?? resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel ?? onOpenSubpage);

	const a11yStore = (() => {
		try {
			return getA11yStore();
		} catch {
			return null;
		}
	})();

	const summary = $derived(
		getActiveA11yFeatures({
			portal,
			inputMode,
			store: a11yStore?.current ?? null
		})
	);
	const isActive = $derived(summary.hasAny);
	const subtitle = $derived(
		isActive ? summary.tags.slice(0, 2).join(' · ') : 'Contrast · Text · Motion'
	);
</script>

<ControlTile
	{span}
	icon="accessibility_new"
	iconFilled={isActive}
	title="Accessibility"
	shortTitle="A11y"
	{subtitle}
	active={isActive}
	{expanded}
	tooltip={isActive ? `Active: ${summary.tags.join(', ')}` : 'Vision, motion & assistive tools'}
	onExpand={triggerExpand}
/>
