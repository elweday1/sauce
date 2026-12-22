<script lang="ts">
	import type { InputModeContract, PortalContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, getA11yStore, useCapability } from '#ui';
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
	const portalCap = useCapability<PortalContract>(() => resolvedCtx, null, 'portal');
	const inputModeCap = useCapability<InputModeContract>(() => resolvedCtx, null, 'input-mode');
	const portal = $derived(portalProp ?? portalCap.value ?? null);
	const inputMode = $derived(inputModeProp ?? inputModeCap.value ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel ?? onOpenSubpage);

	let a11yStore: ReturnType<typeof getA11yStore> | null = null;
	try {
		a11yStore = getA11yStore();
	} catch {
		// ignore outside shell host
	}

	const summary = $derived(getActiveA11yFeatures({ portal, inputMode, store: a11yStore?.current ?? null }));
	const isActive = $derived(summary.hasAny);
</script>

<ControlTile
	{span}
	icon="accessibility_new"
	iconFilled={isActive}
	title="Accessibility"
	shortTitle="A11y"
	subtitle={isActive ? summary.tags.slice(0, 2).join(' · ') : 'Contrast · Text · Motion'}
	active={isActive}
	{expanded}
	tooltip={isActive ? `Active: ${summary.tags.join(', ')}` : 'Vision, motion & assistive tools'}
	onExpand={triggerExpand}
/>
