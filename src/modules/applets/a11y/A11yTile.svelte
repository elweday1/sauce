<script lang="ts">
	import type { PortalContract } from '#modules/xdg-portal/types';
	import { desktopStyle } from '#gtk';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getA11yContext, type A11yModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		portal: portalProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<A11yModuleConfig>;
		portal?: PortalContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getA11yContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);

	const activeFeatures = $derived.by(() => {
		const tags: string[] = [];
		if (portal?.highContrast || desktopStyle.highContrast) tags.push('High Contrast');
		if (portal?.reducedMotion) tags.push('Reduced Motion');
		if (portal?.reducedTransparency || desktopStyle.prefersReducedTransparency) tags.push('Opaque');
		if (portal && Math.abs(portal.textScale - 1.0) > 0.01) tags.push(`${portal.textScale.toFixed(1)}×`);
		if (desktopStyle.screenReaderEnabled) tags.push('Orca');
		return tags;
	});

	const isActive = $derived(activeFeatures.length > 0);
	const subtitle = $derived(
		isActive ? activeFeatures.slice(0, 2).join(' · ') : 'Contrast · Text · Motion'
	);
</script>

<ControlTile
	{span}
	icon="accessibility_new"
	title="Accessibility"
	shortTitle="A11y"
	{subtitle}
	active={isActive}
	{expanded}
	tooltip={isActive ? `Active: ${activeFeatures.join(', ')}` : 'Vision, motion & assistive tools'}
	onExpand={triggerExpand}
/>
