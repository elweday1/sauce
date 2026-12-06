<script lang="ts">
	import type { TrayContract, TrayItemInfo } from './types.ts';
	import { announce } from '#ui/a11y';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		contextMenuTrigger,
		DBusMenuPopover,
		MatIcon,
		TrayIcon,
		type DBusMenuApi
	} from '#ui';
	import {
		getTrayContext,
		getTrayService,
		pixmapToPixbuf,
		type TrayModuleConfig
	} from './index.ts';
	import TrayPanel from './TrayPanel.svelte';

	let {
		ctx,
		config,
		tray: trayProp
	}: {
		ctx?: ModuleContext<TrayModuleConfig>;
		config?: TrayModuleConfig;
		tray?: TrayContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getTrayContext());
	const tray = $derived(
		trayProp ?? resolvedCtx?.useOptional<TrayContract>('tray') ?? getTrayService() ?? null
	);
	const maxVisible = $derived.by(() => {
		const raw = config?.maxVisible ?? resolvedCtx?.config?.maxVisible;
		if (raw === undefined || raw === null) return 8;
		const n = Number(raw);
		return Number.isFinite(n) ? Math.max(1, Math.floor(n)) : 8;
	});

	const allItems = $derived<TrayItemInfo[]>(tray?.items ?? []);
	const activeVisiblePool = $derived(allItems.filter((i) => i.visibility === 'visible'));
	const barItems = $derived(activeVisiblePool.slice(0, maxVisible));
	const autoOverflowItems = $derived(activeVisiblePool.slice(maxVisible));
	const manualHiddenItems = $derived(allItems.filter((i) => i.visibility === 'hidden'));
	const disabledItems = $derived(allItems.filter((i) => i.visibility === 'disabled'));
	const overflowItems = $derived([...autoOverflowItems, ...manualHiddenItems]);
	const hasAnyVisibleUi = $derived(barItems.length > 0 || overflowItems.length > 0 || disabledItems.length > 0);
	const overflowSummary = $derived(
		`${overflowItems.length} hidden${disabledItems.length > 0 ? `, ${disabledItems.length} disabled` : ''}`
	);

	let itemMenus: Record<string, DBusMenuApi | null> = {};
	let overflowMenus: Record<string, DBusMenuApi | null> = {};
	let overflowPopover: any = null;
	let pillWidget: any = null;
	let overflowOpen = $state(false);
	let showManageView = $state(false);

	const trayCleanupAttachments = new Map<string, ReturnType<typeof setup>>();
	const ctxTriggerAttachments = new Map<string, ReturnType<typeof contextMenuTrigger>>();

	function iconFileFor(item: TrayItemInfo): string | null {
		return item.iconName && item.iconName.startsWith('/') ? item.iconName : null;
	}

	function iconThemeFor(item: TrayItemInfo): string | null {
		return item.iconName && !item.iconName.startsWith('/') ? item.iconName : null;
	}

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
		if (fn) return fn;

		fn = setup(() => () => {
			trayCleanupAttachments.delete(key);
			ctxTriggerAttachments.delete(key);
			if (slot === 'bar') delete itemMenus[itemId];
			else delete overflowMenus[itemId];
		});

		trayCleanupAttachments.set(key, fn);
		return fn;
	}

	function handleItemWheel(
		itemId: string,
		e: { deltaX: number; deltaY: number; preventDefault: () => void }
	): boolean {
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

	function attachContextTrigger(slot: 'bar' | 'overflow', itemId: string) {
		const key = `${slot}:${itemId}`;
		let fn = ctxTriggerAttachments.get(key);
		if (!fn) {
			const menus = slot === 'bar' ? itemMenus : overflowMenus;
			fn = contextMenuTrigger(() => menus[itemId] ?? null);
			ctxTriggerAttachments.set(key, fn);
		}
		return fn;
	}

	const attachPill = setup((w: any) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});

	const attachOverflowPop = setup((w: any) => {
		overflowPopover = w;
		return () => {
			if (overflowPopover === w) {
				overflowPopover = null;
				queueMicrotask(() => {
					if (!overflowPopover) {
						overflowOpen = false;
						showManageView = false;
					}
				});
			}
		};
	});
</script>

{#if hasAnyVisibleUi}
	<box
		{@attach attachPill}
		class="shell-pill tray-pill"
		spacing={2}
		valign="center"
		accessible-role="toolbar"
		aria-label="System tray"
	>
		{#each barItems as item (item.id)}
			{@const tip = item.tooltip ? `${item.title} — ${item.tooltip}` : item.title}
			<button
				class="tray-item-btn"
				focusable
				aria-label={`${item.title} tray icon`}
				aria-haspopup={true}
				tooltip={`${tip} (Click: ${item.itemIsMenu ? 'Menu' : 'Open'} · Right-click or long-press: Menu & Visibility)`}
				onclick={() => void handlePrimaryClick(item, itemMenus[item.id] ?? null)}
				onpointerup={(e: { button: number; offsetX: number; offsetY: number; preventDefault(): void }) => {
					if (e.button === 1) {
						e.preventDefault();
						void tray?.secondaryActivate?.(item.id, e.offsetX, e.offsetY);
					}
				}}
				onwheel={(e: { deltaX: number; deltaY: number; preventDefault(): void }) => handleItemWheel(item.id, e)}
				{@attach attachTrayCleanup('bar', item.id)}
				{@attach attachContextTrigger('bar', item.id)}
			>
				<DBusMenuPopover
					{item}
					contract={tray}
					onToggleVisibility={() => handleToggleVisibility(item)}
					onbind={(api) => (itemMenus[item.id] = api)}
				/>
				<TrayIcon
					pixbuf={pixmapToPixbuf(item.iconPixmap)}
					file={iconFileFor(item)}
					iconName={iconThemeFor(item)}
					fallbackMatIcon="apps"
					size={17}
					radius={3}
				/>
			</button>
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
					<MatIcon
						name={overflowOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down'}
						size={16}
						class="shell-muted"
					/>
				</box>

				<popover
					{@attach animatePopover()}
					{@attach attachOverflowPop}
					class="shell-popover tray-overflow-popover"
					position="bottom"
					has-arrow={false}
					onmap={() => {
						overflowOpen = true;
						showManageView = false;
					}}
					onclosed={() => {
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

								<scrolledwindow
									max-content-height={220}
									propagate-natural-height
									vscrollbar-policy="automatic"
									hscrollbar-policy="never"
								>
									<grid column-spacing={4} row-spacing={4}>
										{#each overflowItems as item, idx (item.id)}
											{@const isAuto = item.visibility === 'visible'}
											{@const tip = item.tooltip ? `${item.title} — ${item.tooltip}` : item.title}
											<button
												col={idx % 5}
												row={Math.floor(idx / 5)}
												class="tray-grid-btn"
												focusable
												aria-label={`${item.title} (${isAuto ? 'auto overflow' : 'hidden'})`}
												aria-haspopup={true}
												tooltip={`${tip} (Right-click or long-press: Menu · Pin to Bar)`}
												onclick={() => void handlePrimaryClick(item, overflowMenus[item.id] ?? null, true)}
												onpointerup={(e: { button: number; offsetX: number; offsetY: number; preventDefault(): void }) => {
													if (e.button === 1) {
														e.preventDefault();
														void tray?.secondaryActivate?.(item.id, e.offsetX, e.offsetY);
													}
												}}
												onwheel={(e: { deltaX: number; deltaY: number; preventDefault(): void }) => handleItemWheel(item.id, e)}
												{@attach attachTrayCleanup('overflow', item.id)}
												{@attach attachContextTrigger('overflow', item.id)}
											>
												<DBusMenuPopover
													{item}
													contract={tray}
													inOverflow
													isManualHidden={item.visibility === 'hidden'}
													isAutoOverflow={isAuto}
													onToggleVisibility={() => handleToggleVisibility(item)}
													onbind={(api) => (overflowMenus[item.id] = api)}
													onaction={() => overflowPopover?.popdown?.()}
												/>
												<TrayIcon
													pixbuf={pixmapToPixbuf(item.iconPixmap)}
													file={iconFileFor(item)}
													iconName={iconThemeFor(item)}
													fallbackMatIcon="apps"
													size={19}
													radius={4}
												/>
											</button>
										{/each}
									</grid>
								</scrolledwindow>
							</box>
						{/if}
					{/if}
				</popover>
			</menubutton>
		{/if}
	</box>
{/if}
