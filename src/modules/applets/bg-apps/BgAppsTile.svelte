<script lang="ts">
	import type { PortalContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability } from '#ui';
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
	const portalCap = useCapability<PortalContract>(() => resolvedCtx, null, 'portal');
	const portal = $derived(portalProp ?? portalCap.value ?? null);
	const triggerExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const alwaysShow = $derived(Boolean(config?.alwaysShowTile ?? resolvedCtx?.config?.alwaysShowTile));

	const apps = $derived(portal?.backgroundApps ?? []);
	const subtitle = $derived(
		!portal ? 'Unavailable' : apps.length === 0 ? 'None running' : apps.length === 1 ? apps[0].name : `${apps.length} running in background`
	);
	const tooltipText = $derived.by(() => {
		if (!portal) return 'Background monitor unavailable (xdg-desktop-portal inactive)';
		if (apps.length === 0) return 'No background apps running';
		const preview = apps.slice(0, 5).map((a) => a.name).join(', ');
		return `Background apps: ${preview}${apps.length > 5 ? `, +${apps.length - 5} more` : ''}`;
	});
</script>

{#if apps.length > 0 || alwaysShow}
	<ControlTile
		{span}
		icon="deployed_code"
		iconFilled={apps.length > 0}
		title="Background Apps"
		shortTitle={apps.length > 0 ? `${apps.length} BG` : 'BG'}
		{subtitle}
		active={apps.length > 0}
		{expanded}
		tooltip={tooltipText}
		onExpand={triggerExpand}
	/>
{/if}
