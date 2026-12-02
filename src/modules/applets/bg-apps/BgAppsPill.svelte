<script lang="ts">
	import type { BackgroundApp, PortalContract } from '#modules/xdg-portal/types';
	import { animatePopover, announce, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getBgAppsContext, type BgAppsModuleConfig } from './index.ts';
	import BgAppsPanel from './BgAppsPanel.svelte';

	let {
		ctx,
		active = false,
		onOpenPanel,
		onTogglePanel,
		portal: portalProp
	}: {
		ctx?: ModuleContext<BgAppsModuleConfig> | null;
		active?: boolean;
		onOpenPanel?: () => void;
		onTogglePanel?: () => void;
		portal?: PortalContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBgAppsContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const apps = $derived<BackgroundApp[]>(portal?.backgroundApps ?? []);

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;
	let popoverWidget: any = null;
	let popoverOpen = $state(false);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: `Background Apps (${apps.length})`, section: true },
		...apps.slice(0, 6).map((app) => ({
			id: `kill-${app.appId}-${app.instance}`,
			label: `Quit ${app.name}`,
			icon: 'close',
			danger: true,
			action: () => {
				if (!portal) return;
				void portal.killBackgroundApp?.(app.appId, app.instance)?.then(() => {
					announce(pillWidget, `Stopped background app ${app.name}`, 'medium');
				});
			}
		}))
	]);

	function handleClick() {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen && popoverWidget) popoverWidget.popdown?.();
		else popoverOpen = true;
	}

	const attachPill = setup((w: any) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachPopover = setup((w: any) => {
		popoverWidget = w;
		queueMicrotask(() => {
			if (popoverOpen && popoverWidget === w) w.popup?.();
		});
		return () => {
			if (popoverWidget === w) popoverWidget = null;
		};
	});
</script>

{#if apps.length > 0}
	<button
		{@attach attachPill}
		class="shell-pill bgapps-pill"
		class:active={active || popoverOpen}
		valign="center"
		focusable
		aria-label={`${apps.length} background app${apps.length === 1 ? '' : 's'} running`}
		aria-expanded={active || popoverOpen}
		aria-haspopup={true}
		tooltip={`${apps.length} background app${apps.length === 1 ? '' : 's'} running (Click: Inspect · Right-click or long-press: Quick Quit)`}
		onclick={handleClick}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={ctxItems} label="Background apps quick quit" onbind={(api) => (ctxMenu = api)} />

		{#if popoverOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popoverOpen = false)}
			>
				<BgAppsPanel presentation="popover" ctx={resolvedCtx ?? undefined} {portal} />
			</popover>
		{/if}

		<box spacing={5} valign="center">
			<MatIcon name="deployed_code" size={15} class="shell-primary-icon" />
			<label class="shell-num bgapps-count">{apps.length}</label>
		</box>
	</button>
{/if}
