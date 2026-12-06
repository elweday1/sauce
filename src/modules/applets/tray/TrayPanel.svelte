<script lang="ts">
	import type { TrayContract, TrayItemInfo, TrayItemVisibility } from './types.ts';
	import { announce } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PopoverHeader,
		SegmentedControl,
		TrayIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem,
		type SegmentOption
	} from '#ui';
	import {
		getTrayContext,
		getTrayService,
		pixmapToPixbuf,
		type TrayModuleConfig
	} from './index.ts';

	let {
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		ctx,
		tray: trayProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<TrayModuleConfig>;
		tray?: TrayContract | null;
	} = $props();

	let listReady = $state(false);
	$effect(() => {
		if (!active) {
			listReady = false;
			return;
		}
		const tid = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(tid);
	});

	type FilterTier = 'all' | TrayItemVisibility;

	const resolvedCtx = $derived(ctx ?? getTrayContext());
	const tray = $derived(
		trayProp ?? resolvedCtx?.useOptional<TrayContract>('tray') ?? getTrayService() ?? null
	);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && (presentation === 'subpage' || presentation === 'popover')));

	let filterTier = $state<FilterTier>('all');
	let panelWidget: any = null;
	let rowMenus: Record<string, ContextMenuApi | null> = {};

	const items = $derived<TrayItemInfo[]>(tray?.items ?? []);
	const visibleCount = $derived(items.filter((i) => i.visibility === 'visible').length);
	const hiddenCount = $derived(items.filter((i) => i.visibility === 'hidden').length);
	const disabledCount = $derived(items.filter((i) => i.visibility === 'disabled').length);
	const headerSubtitle = $derived(
		!tray
			? 'Tray service inactive'
			: items.length === 0
				? 'No active tray apps'
				: `${visibleCount} bar · ${hiddenCount} overflow · ${disabledCount} off`
	);

	const filteredItems = $derived(
		filterTier === 'all' ? items : items.filter((i) => i.visibility === filterTier)
	);

	const FILTER_OPTS = $derived<Array<SegmentOption<FilterTier>>>([
		{ id: 'all', label: `All (${items.length})` },
		{ id: 'visible', label: `Bar (${visibleCount})` },
		{ id: 'hidden', label: `Hidden (${hiddenCount})` },
		{ id: 'disabled', label: `Off (${disabledCount})` }
	]);

	const TIERS: ReadonlyArray<{ id: TrayItemVisibility; label: string; icon: string }> = [
		{ id: 'visible', label: 'Show in bar', icon: 'visibility' },
		{ id: 'hidden', label: 'Hide in overflow', icon: 'expand_more' },
		{ id: 'disabled', label: 'Disable icon', icon: 'visibility_off' }
	];

	function iconFileFor(item: TrayItemInfo): string | null {
		return item.iconName && item.iconName.startsWith('/') ? item.iconName : null;
	}

	function iconThemeFor(item: TrayItemInfo): string | null {
		return item.iconName && !item.iconName.startsWith('/') ? item.iconName : null;
	}

	async function setItemVisibility(item: TrayItemInfo, vis: TrayItemVisibility) {
		if (!tray || item.visibility === vis) return;
		await tray.setVisibility?.(item.normalizedId, vis);
		const desc = vis === 'visible' ? 'visible in bar' : vis === 'hidden' ? 'hidden in overflow' : 'disabled';
		announce(panelWidget, `${item.title} set to ${desc}`, 'medium');
	}

	const rowCleanupAttachments = new Map<string, ReturnType<typeof setup>>();
	const rowCtxTriggerAttachments = new Map<string, ReturnType<typeof contextMenuTrigger>>();
	function attachRowCleanup(itemId: string) {
		let fn = rowCleanupAttachments.get(itemId);
		if (!fn) {
			fn = setup(() => () => {
				rowCleanupAttachments.delete(itemId);
				rowCtxTriggerAttachments.delete(itemId);
				delete rowMenus[itemId];
			});
			rowCleanupAttachments.set(itemId, fn);
		}
		return fn;
	}

	function attachRowContextTrigger(itemId: string) {
		let fn = rowCtxTriggerAttachments.get(itemId);
		if (!fn) {
			fn = contextMenuTrigger(() => rowMenus[itemId] ?? null);
			rowCtxTriggerAttachments.set(itemId, fn);
		}
		return fn;
	}

	function buildRowMenu(item: TrayItemInfo): ContextMenuItem[] {
		return [
			{ id: 'hdr', label: truncate(item.title, 22), section: true },
			{
				id: 'activate',
				label: 'Activate App',
				icon: 'open_in_new',
				action: () => void tray?.activate(item.id, 0, 0)
			},
			{ id: 'sep', label: '', separator: true },
			{
				id: 'vis-visible',
				label: 'Visible in Bar',
				icon: 'visibility',
				checked: item.visibility === 'visible',
				action: () => void setItemVisibility(item, 'visible')
			},
			{
				id: 'vis-hidden',
				label: 'Hidden in Overflow',
				icon: 'expand_more',
				checked: item.visibility === 'hidden',
				action: () => void setItemVisibility(item, 'hidden')
			},
			{
				id: 'vis-disabled',
				label: 'Disabled',
				icon: 'visibility_off',
				checked: item.visibility === 'disabled',
				danger: true,
				action: () => void setItemVisibility(item, 'disabled')
			}
		];
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="tray-panel"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={10}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	width-request={presentation === 'popover' ? 324 : undefined}
	accessible-role="region"
	aria-label="System tray manager"
>
	<PopoverHeader
		title="System Tray"
		subtitle={headerSubtitle}
		icon="apps"
		{showBack}
		onback={handleBack}
	/>

	<SegmentedControl
		options={FILTER_OPTS}
		value={filterTier}
		label="Filter tray icons by visibility tier"
		onchange={(v: FilterTier) => (filterTier = v)}
	/>

	<scrolledwindow
		vexpand={presentation === 'tab'}
		max-content-height={presentation === 'popover' || presentation === 'subpage' ? 240 : undefined}
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box class="shell-card compact" orientation="vertical" spacing={4} valign="start">
			{#if !tray}
				<box orientation="vertical" spacing={6} halign="center" margin={20}>
					<MatIcon name="apps" size={24} class="shell-muted" />
					<label class="shell-muted">System tray backend unavailable</label>
					<label class="shell-pop-sub">Enable the tray module to manage StatusNotifier icons</label>
				</box>
			{:else if !listReady}
				<box orientation="vertical" spacing={6} halign="center" margin={20}>
					<MatIcon name="apps" size={24} class="shell-muted" />
					<label class="shell-muted">Loading tray icons…</label>
				</box>
			{:else if filteredItems.length === 0}
				<box orientation="vertical" spacing={6} halign="center" margin={20}>
					<MatIcon name="apps" size={24} class="shell-muted" />
					<label class="shell-muted">
						{items.length === 0 ? 'No active tray apps' : 'No icons in this tier'}
					</label>
				</box>
			{:else}
				{#each filteredItems as item (item.id)}
					{@const tip = item.tooltip ? `${item.title} — ${item.tooltip}` : item.title}
					<box
						class="tray-mgr-row"
						class:tray-row-disabled={item.visibility === 'disabled'}
						spacing={8}
						valign="center"
						{@attach attachRowCleanup(item.id)}
						{@attach attachRowContextTrigger(item.id)}
					>
						<ContextMenu
							items={() => buildRowMenu(item)}
							label={`${item.title} visibility actions`}
							onbind={(api) => (rowMenus[item.id] = api)}
						/>

						<button
							class="shell-list-btn tray-mgr-main"
							hexpand
							focusable
							aria-label={`Activate ${item.title}`}
							tooltip={tip}
							onclick={() => void tray?.activate(item.id, 0, 0)}
						>
							<box spacing={8} valign="center">
								<TrayIcon
									pixbuf={pixmapToPixbuf(item.iconPixmap)}
									file={iconFileFor(item)}
									iconName={iconThemeFor(item)}
									fallbackMatIcon="apps"
									size={18}
									radius={4}
								/>
								<box orientation="vertical" spacing={1} hexpand valign="center">
									<label
										xalign={0}
										class="tray-mgr-title"
										ellipsize="end"
										max-width-chars={presentation === 'popover' ? 18 : undefined}
									>
										{item.title}
									</label>
									<label
										xalign={0}
										class="shell-pop-sub"
										ellipsize="end"
										max-width-chars={presentation === 'popover' ? 20 : undefined}
									>
										{item.normalizedId}
									</label>
								</box>
							</box>
						</button>

						<box spacing={3} valign="center">
							{#each TIERS as tier (tier.id)}
								{@const active = item.visibility === tier.id}
								<button
									class="shell-icon-btn sm tray-tier-btn"
									class:on={active}
									focusable
									aria-pressed={active}
									aria-label={`${tier.label} for ${item.title}`}
									tooltip={tier.label}
									onclick={() => void setItemVisibility(item, tier.id)}
								>
									<MatIcon name={tier.icon} size={14} />
								</button>
							{/each}
						</box>
					</box>
				{/each}
			{/if}
		</box>
	</scrolledwindow>
</box>
