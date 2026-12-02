<script lang="ts">
	import type { PortalContract } from '#modules/xdg-portal/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getBgAppsContext, type BgAppsModuleConfig } from './index.ts';

	let {
		span = 4,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel,
		ctx,
		config,
		portal: portalProp
	}: {
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
		ctx?: ModuleContext<BgAppsModuleConfig>;
		config?: BgAppsModuleConfig;
		portal?: PortalContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBgAppsContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const alwaysShow = $derived(Boolean(config?.alwaysShowTile ?? resolvedCtx?.config?.alwaysShowTile));

	const apps = $derived(portal?.backgroundApps ?? []);
	const subtitle = $derived.by(() => {
		if (apps.length === 0) return 'None running';
		if (apps.length === 1) return apps[0].name;
		return `${apps.length} running in background`;
	});
</script>

{#if apps.length > 0 || alwaysShow}
	<ControlTile
		{span}
		icon="deployed_code"
		title="Background Apps"
		shortTitle={`${apps.length} BG`}
		{subtitle}
		active={apps.length > 0}
		{expanded}
		tooltip={apps.length > 0
			? `Background apps: ${apps.map((a) => a.name).join(', ')}`
			: 'No background apps running'}
		onExpand={triggerExpand}
	/>
{/if}
