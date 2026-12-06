<script lang="ts">
	import type { BackgroundApp, PortalContract } from './deps.types.ts';
	import { announce } from '#ui/a11y';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getBgAppsContext, type BgAppsModuleConfig } from './index.ts';
	import BgAppsPanel from './BgAppsPanel.svelte';

	interface PopoverWidgetLike {
		popup?: () => void;
		popdown?: () => void;
		get_visible?: () => boolean;
	}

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
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const delegateOpen = $derived(onTogglePanel ?? onOpenPanel);
	const apps = $derived<BackgroundApp[]>(portal?.backgroundApps ?? []);
	const canKill = $derived(Boolean(portal?.killBackgroundApp));
	const isVertical = $derived(orientation === 'vertical');

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: unknown = null;
	let popoverWidget: PopoverWidgetLike | null = null;
	let popoverOpen = $state(false);

	$effect(() => {
		if ((apps.length === 0 || Boolean(delegateOpen)) && popoverOpen) {
			popoverOpen = false;
		}
	});

	async function killFromMenu(app: BackgroundApp) {
		if (!portal?.killBackgroundApp) return;
		try {
			await portal.killBackgroundApp(app.appId, app.instance);
			if (pillWidget) {
				announce(pillWidget, `Stopped background app ${app.name}`, 'medium');
			}
		} catch {
			if (pillWidget) {
				announce(pillWidget, `Could not stop ${app.name}`, 'high');
			}
		}
	}

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		const items: ContextMenuItem[] = [
			{ id: 'hdr', label: `Background Apps (${apps.length})`, section: true },
			...apps.slice(0, 6).map((app, idx) => ({
				id: `kill-${idx}-${app.appId}-${app.instance}`,
				label: `Quit ${truncate(app.name, 22)}`,
				icon: 'close',
				danger: true,
				disabled: !canKill,
				action: () => void killFromMenu(app)
			}))
		];
		if (apps.length > 6) {
			items.push(
				{ id: 'sep-more', label: '', separator: true },
				{
					id: 'inspect-all',
					label: `Inspect All (${apps.length})…`,
					icon: 'open_in_new',
					action: () => handleClick()
				}
			);
		}
		return items;
	});

	function closePopover() {
		if (popoverWidget && typeof popoverWidget.popdown === 'function') {
			popoverWidget.popdown();
			if (!popoverWidget.get_visible?.()) {
				popoverOpen = false;
			}
		} else {
			popoverOpen = false;
		}
	}

	function handleClick() {
		if (delegateOpen) {
			delegateOpen();
			return;
		}
		if (popoverOpen) closePopover();
		else popoverOpen = true;
	}

	const attachPill = setup((w: unknown) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachPopover = setup((w: PopoverWidgetLike) => {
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
		halign={isVertical ? 'center' : undefined}
		focusable
		aria-label={`${apps.length} background app${apps.length === 1 ? '' : 's'} running`}
		aria-expanded={active || popoverOpen}
		aria-haspopup={true}
		tooltip={`${apps.length} background app${apps.length === 1 ? '' : 's'} running (Click: Inspect · Right-click or long-press: Quick Quit)`}
		onclick={handleClick}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={ctxItems} label="Background apps quick quit" onbind={(api) => (ctxMenu = api)} />

		{#if popoverOpen && !delegateOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position={isVertical ? 'right' : 'bottom'}
				has-arrow={false}
				onkeydown={(e) => {
					if (e.key === 'Escape') {
						e.preventDefault();
						closePopover();
					}
				}}
				onclosed={() => (popoverOpen = false)}
			>
				<BgAppsPanel presentation="popover" active={popoverOpen} ctx={resolvedCtx ?? undefined} {portal} />
			</popover>
		{/if}

		<box
			orientation={isVertical ? 'vertical' : 'horizontal'}
			spacing={isVertical || compact ? 2 : 5}
			halign="center"
			valign="center"
		>
			<MatIcon name="deployed_code" size={15} class="shell-primary-icon" />
			<label class="shell-num bgapps-count">{apps.length}</label>
		</box>
	</button>
{/if}
