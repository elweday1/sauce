<script lang="ts">
	import type { BackgroundApp, PortalContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import type { ModuleContext } from '#host';
	import { MatIcon, StatusPill, truncate, useCapability, type ContextMenuItem } from '#ui';
	import { getBgAppsContext, type BgAppsModuleConfig } from './index.ts';
	import BgAppsPanel from './BgAppsPanel.svelte';

	let {
		ctx,
		active = false,
		orientation = 'horizontal',
		compact = false,
		onOpenPanel,
		onTogglePanel,
		portal: portalProp
	}: {
		ctx?: ModuleContext<BgAppsModuleConfig> | null;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		compact?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		portal?: PortalContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBgAppsContext());
	const portalCap = useCapability<PortalContract>(() => resolvedCtx, null, 'portal');
	const portal = $derived(portalProp ?? portalCap.value ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const apps = $derived<BackgroundApp[]>(portal?.backgroundApps ?? []);
	const canKill = $derived(Boolean(portal?.killBackgroundApp));
	const isVertical = $derived(orientation === 'vertical');

	let pillWidget: unknown = null;
	let popoverOpen = $state(false);

	$effect(() => {
		if ((apps.length === 0 || Boolean(delegateOpen)) && popoverOpen) popoverOpen = false;
	});

	async function killFromMenu(app: BackgroundApp) {
		if (!portal?.killBackgroundApp) return;
		try {
			await portal.killBackgroundApp(app.appId, app.instance);
			if (pillWidget) announce(pillWidget, `Stopped background app ${app.name}`, 'medium');
		} catch {
			if (pillWidget) announce(pillWidget, `Could not stop ${app.name}`, 'high');
		}
	}

	const ctxItems = $derived.by<ContextMenuItem[]>(() => [
		{ id: 'hdr', label: `Background Apps (${apps.length})`, section: true },
		...apps.slice(0, 6).map((app, idx) => ({
			id: `kill-${idx}-${app.appId}-${app.instance}`,
			label: `Quit ${truncate(app.name, 22)}`,
			icon: 'close',
			danger: true,
			disabled: !canKill,
			action: () => void killFromMenu(app)
		})),
		...(apps.length > 6
			? [
					{ id: 'sep-more', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'inspect-all',
						label: `Inspect All (${apps.length})…`,
						icon: 'open_in_new',
						action: () => (delegateOpen ? delegateOpen() : (popoverOpen = !popoverOpen))
					} satisfies ContextMenuItem
				]
			: [])
	]);
</script>

{#if apps.length > 0}
	<StatusPill
		bind:open={popoverOpen}
		class="bgapps-pill"
		{active}
		popoverPosition={isVertical ? 'right' : 'bottom'}
		ariaLabel={`${apps.length} background app${apps.length === 1 ? '' : 's'} running`}
		tooltip={`${apps.length} background app${apps.length === 1 ? '' : 's'} running (Click: Inspect · Right-click or long-press: Quick Quit)`}
		onOpenPanel={delegateOpen}
		menuItems={ctxItems}
		menuLabel="Background apps quick quit"
		onbind={(w) => (pillWidget = w)}
	>
		{#snippet popover()}
			<BgAppsPanel presentation="popover" active ctx={resolvedCtx ?? undefined} {portal} />
		{/snippet}

		<box
			orientation={isVertical ? 'vertical' : 'horizontal'}
			spacing={isVertical || compact ? 2 : 5}
			halign="center"
			valign="center"
		>
			<MatIcon name="deployed_code" size={15} class="shell-primary-icon" />
			<label class="shell-num bgapps-count">{apps.length}</label>
		</box>
	</StatusPill>
{/if}
