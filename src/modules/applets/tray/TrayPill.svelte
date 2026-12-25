<script lang="ts">
	import type { TrayContract, TrayItemInfo } from './types.ts';
	import { announce } from '#ui/a11y';
	import { ref, setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		contextMenuTrigger,
		DBusMenuPopover,
		MatIcon,
		PillPopover,
		SurfaceFrame,
		TrayIcon,
		useCapability,
		type DBusMenuApi
	} from '#ui';
	import { getTrayContext, getTrayService, pixmapToPixbuf, type TrayModuleConfig } from './index.ts';
	import TrayPanel from './TrayPanel.svelte';

	let {
		ctx,
		config,
		tray: trayProp,
		popoverPosition = 'bottom'
	}: {
		ctx?: ModuleContext<TrayModuleConfig>;
		config?: TrayModuleConfig;
		tray?: TrayContract | null;
		popoverPosition?: 'top' | 'bottom' | 'left' | 'right';
	} = $props();

	const resolvedCtx = $derived(ctx ?? getTrayContext());
	const trayCap = useCapability<TrayContract>(() => resolvedCtx, null, 'tray');
	const tray = $derived(trayProp ?? trayCap.value ?? getTrayService() ?? null);
	const maxVisible = $derived.by(() => {
		const raw = config?.maxVisible ?? resolvedCtx?.config?.maxVisible;
		const n = raw === undefined || raw === null ? 8 : Number(raw);
		return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 8;
	});

	const allItems = $derived<TrayItemInfo[]>(tray?.items ?? []);
	const activeVisiblePool = $derived(allItems.filter((i) => i.visibility === 'visible'));
	const barItems = $derived(activeVisiblePool.slice(0, maxVisible));
	const manualHiddenItems = $derived(allItems.filter((i) => i.visibility === 'hidden'));
	const disabledItems = $derived(allItems.filter((i) => i.visibility === 'disabled'));
	const overflowItems = $derived([...activeVisiblePool.slice(maxVisible), ...manualHiddenItems]);
	const hasAnyVisibleUi = $derived(barItems.length > 0 || overflowItems.length > 0 || disabledItems.length > 0);
	const overflowSummary = $derived(
		`${overflowItems.length} hidden${disabledItems.length > 0 ? `, ${disabledItems.length} disabled` : ''}`
	);

	const menus: Record<'bar' | 'overflow', Record<string, DBusMenuApi | null>> = { bar: {}, overflow: {} };
	let overflowPopover: any = null;
	let pillWidget: any = null;
	let overflowOpen = $state(false);
	let showManageView = $state(false);

	const trayCleanupAttachments = new Map<string, ReturnType<typeof setup>>();
	const ctxTriggerAttachments = new Map<string, ReturnType<typeof contextMenuTrigger>>();

	const iconFileFor = (item: TrayItemInfo) => (item.iconName?.startsWith('/') ? item.iconName : null);
	const iconThemeFor = (item: TrayItemInfo) => (item.iconName && !item.iconName.startsWith('/') ? item.iconName : null);

	async function handlePrimaryClick(item: TrayItemInfo, menuApi: DBusMenuApi | null, closeOverflow = false) {
		if (!tray) return;
		if (item.itemIsMenu && menuApi) {
			menuApi.open();
			return;
		}
		if (closeOverflow) overflowPopover?.popdown?.();
		try {
			await tray.activate(item.id, 0, 0);
		} catch {
			menuApi?.open();
		}
	}

	async function handleToggleVisibility(item: TrayItemInfo) {
		if (!tray) return;
		const nextVis = item.visibility === 'visible' ? 'hidden' : 'visible';
		await tray.setVisibility?.(item.normalizedId, nextVis);
		announce(
			pillWidget,
			`${item.title} ${nextVis === 'hidden' ? 'moved to tray overflow' : 'pinned to top bar'}`,
			'medium'
		);
	}

	function attachTrayCleanup(slot: 'bar' | 'overflow', itemId: string) {
		const key = `${slot}:${itemId}`;
		let fn = trayCleanupAttachments.get(key);
		if (!fn) {
			fn = setup(() => () => {
				trayCleanupAttachments.delete(key);
				ctxTriggerAttachments.delete(key);
				delete menus[slot][itemId];
			});
			trayCleanupAttachments.set(key, fn);
		}
		return fn;
	}

	function attachContextTrigger(slot: 'bar' | 'overflow', itemId: string) {
		const key = `${slot}:${itemId}`;
		let fn = ctxTriggerAttachments.get(key);
		if (!fn) {
			fn = contextMenuTrigger(() => menus[slot][itemId] ?? null);
			ctxTriggerAttachments.set(key, fn);
		}
		return fn;
	}

	function handleItemWheel(itemId: string, e: { deltaX: number; deltaY: number; preventDefault: () => void }): boolean {
		if (Math.abs(e.deltaY) >= Math.abs(e.deltaX) && e.deltaY !== 0) {
			e.preventDefault();
			void tray?.scroll?.(itemId, e.deltaY > 0 ? -1 : 1, 'vertical');
			return true;
		}
		if (e.deltaX !== 0) {
			e.preventDefault();
			void tray?.scroll?.(itemId, e.deltaX > 0 ? 1 : -1, 'horizontal');
			return true;
		}
		return false;
	}

	function handleOverflowBind(w: any | null) {
		overflowPopover = w;
		if (!w) {
			queueMicrotask(() => {
				if (!overflowPopover) {
					overflowOpen = false;
					showManageView = false;
				}
			});
		}
	}
</script>

{#snippet trayItemButton(item: TrayItemInfo, slot: 'bar' | 'overflow', col?: number, row?: number)}
	{@const inOverflow = slot === 'overflow'}
	{@const isAuto = item.visibility === 'visible'}
	{@const tip = item.tooltip ? `${item.title} — ${item.tooltip}` : item.title}
	<button
		{col}
		{row}
		class={inOverflow ? 'tray-grid-btn' : 'tray-item-btn'}
		focusable
		aria-label={inOverflow ? `${item.title} (${isAuto ? 'auto overflow' : 'hidden'})` : `${item.title} tray icon`}
		aria-haspopup={true}
		tooltip={inOverflow
			? `${tip} (Right-click or long-press: Menu · Pin to Bar)`
			: `${tip} (Click: ${item.itemIsMenu ? 'Menu' : 'Open'} · Right-click or long-press: Menu & Visibility)`}
		onclick={() => void handlePrimaryClick(item, menus[slot][item.id] ?? null, inOverflow)}
		onpointerup={(e: { button: number; offsetX: number; offsetY: number; preventDefault(): void }) => {
			if (e.button === 1) {
				e.preventDefault();
				void tray?.secondaryActivate?.(item.id, e.offsetX, e.offsetY);
			}
		}}
		onwheel={(e: { deltaX: number; deltaY: number; preventDefault(): void }) => handleItemWheel(item.id, e)}
		{@attach attachTrayCleanup(slot, item.id)}
		{@attach attachContextTrigger(slot, item.id)}
	>
		<DBusMenuPopover
			{item}
			contract={tray}
			{inOverflow}
			isManualHidden={inOverflow ? item.visibility === 'hidden' : undefined}
			isAutoOverflow={inOverflow ? isAuto : undefined}
			onToggleVisibility={() => handleToggleVisibility(item)}
			onbind={(api) => (menus[slot][item.id] = api)}
			onaction={inOverflow ? () => overflowPopover?.popdown?.() : undefined}
		/>
		<TrayIcon
			pixbuf={pixmapToPixbuf(item.iconPixmap)}
			file={iconFileFor(item)}
			iconName={iconThemeFor(item)}
			fallbackMatIcon="apps"
			size={inOverflow ? 19 : 17}
			radius={inOverflow ? 4 : 3}
		/>
	</button>
{/snippet}

{#if hasAnyVisibleUi}
	<SurfaceFrame class="shell-pill-frame" hexpand={false} vexpand={false} valign="center">
	<box
		type="child"
		{@attach ref((w) => (pillWidget = w))}
		class="shell-pill tray-pill"
		spacing={2}
		valign="center"
		accessible-role="toolbar"
		aria-label="System tray"
	>
		{#each barItems as item (item.id)}
			{@render trayItemButton(item, 'bar')}
		{/each}

		{#if overflowItems.length > 0 || disabledItems.length > 0}
			<menubutton
				class="tray-overflow-btn"
				focusable
				aria-label={`Tray overflow (${overflowSummary})`}
				aria-expanded={overflowOpen}
				aria-haspopup={true}
				tooltip={`Hidden & managed tray icons (${overflowSummary})`}
			>
				<box spacing={2} valign="center" halign="center">
					<MatIcon name={overflowOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down'} size={16} class="shell-muted" />
				</box>

				<PillPopover
					eager
					bind:open={overflowOpen}
					class="tray-overflow-popover"
					position={popoverPosition}
					hasArrow={false}
					trapFocus={false}
					onbind={handleOverflowBind}
					onmap={() => {
						overflowOpen = true;
						showManageView = false;
					}}
					onclose={() => {
						overflowOpen = false;
						showManageView = false;
					}}
				>
					{#if overflowOpen}
						{#if showManageView || overflowItems.length === 0}
							<TrayPanel
								presentation="popover"
								active={overflowOpen}
								ctx={resolvedCtx ?? undefined}
								{tray}
								onBack={overflowItems.length > 0 ? () => (showManageView = false) : undefined}
							/>
						{:else}
							<box orientation="vertical" spacing={8} width-request={232}>
								<centerbox>
									<label type="start" class="shell-section-label">HIDDEN TRAY ({overflowItems.length})</label>
									<button
										type="end"
										class="shell-chip sm"
										focusable
										aria-label="Manage all tray icon visibility rules"
										onclick={() => (showManageView = true)}
									>
										Manage
									</button>
								</centerbox>

								<scrolledwindow max-content-height={220} propagate-natural-height vscrollbar-policy="automatic" hscrollbar-policy="never">
									<grid column-spacing={4} row-spacing={4}>
										{#each overflowItems as item, idx (item.id)}
											{@render trayItemButton(item, 'overflow', idx % 5, Math.floor(idx / 5))}
										{/each}
									</grid>
								</scrolledwindow>
							</box>
						{/if}
					{/if}
				</PillPopover>
			</menubutton>
		{/if}
	</box>
	</SurfaceFrame>
{/if}
