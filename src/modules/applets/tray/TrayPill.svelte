<script lang="ts">
	import Gtk from 'gi://Gtk?version=4.0';
	import type { TrayContract, TrayItemInfo } from './types.ts';
	import { animatePopover, announce, setup, SignalScope } from '#gtk';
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
	const maxVisible = $derived(
		typeof (config?.maxVisible ?? resolvedCtx?.config?.maxVisible) === 'number'
			? Math.max(1, Number(config?.maxVisible ?? resolvedCtx?.config?.maxVisible))
			: 8
	);

	const allItems = $derived<TrayItemInfo[]>(tray?.items ?? []);
	const activeVisiblePool = $derived(allItems.filter((i) => i.visibility === 'visible'));
	const barItems = $derived(activeVisiblePool.slice(0, maxVisible));
	const autoOverflowItems = $derived(activeVisiblePool.slice(maxVisible));
	const manualHiddenItems = $derived(allItems.filter((i) => i.visibility === 'hidden'));
	const disabledItems = $derived(allItems.filter((i) => i.visibility === 'disabled'));
	const overflowItems = $derived([...autoOverflowItems, ...manualHiddenItems]);
	const hasAnyVisibleUi = $derived(barItems.length > 0 || overflowItems.length > 0 || disabledItems.length > 0);

	let itemMenus: Record<string, DBusMenuApi | null> = {};
	let overflowMenus: Record<string, DBusMenuApi | null> = {};
	let overflowPopover: any = null;
	let pillWidget: any = null;
	let overflowOpen = $state(false);
	let showManageView = $state(false);

	function iconFileFor(item: TrayItemInfo): string | null {
		return item.iconName && item.iconName.startsWith('/') ? item.iconName : null;
	}

	function iconThemeFor(item: TrayItemInfo): string | null {
		return item.iconName && !item.iconName.startsWith('/') ? item.iconName : null;
	}

	async function handlePrimaryClick(item: TrayItemInfo, menuApi: DBusMenuApi | null, closeOverflow = false) {
		if (!tray) return;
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

	function attachTrayInput(item: TrayItemInfo) {
		return setup((w: any) => {
			const scope = new SignalScope();
			const midClick = new Gtk.GestureClick();
			midClick.set_button(2);
			scope.connect(midClick, 'released', (_g: any, _n: number, x: number, y: number) => {
				void tray?.secondaryActivate?.(item.id, x, y);
			});
			w.add_controller(midClick);

			const scrollCtrl = new Gtk.EventControllerScroll({
				flags: Gtk.EventControllerScrollFlags.BOTH_AXES | Gtk.EventControllerScrollFlags.DISCRETE
			});
			scope.connect(scrollCtrl, 'scroll', (_c: any, dx: number, dy: number) => {
				if (Math.abs(dy) >= Math.abs(dx) && dy !== 0) {
					void tray?.scroll?.(item.id, dy > 0 ? -1 : 1, 'vertical');
					return true;
				}
				if (dx !== 0) {
					void tray?.scroll?.(item.id, dx > 0 ? 1 : -1, 'horizontal');
					return true;
				}
				return false;
			});
			w.add_controller(scrollCtrl);

			return () => {
				scope.dispose();
				try {
					w.remove_controller(midClick);
					w.remove_controller(scrollCtrl);
				} catch {
					// widget disposed
				}
			};
		});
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
			if (overflowPopover === w) overflowPopover = null;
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
				aria-haspopup={item.hasMenu ? true : undefined}
				tooltip={`${tip} (Click: Open · Right-click or long-press: Menu & Visibility)`}
				onclick={() => void handlePrimaryClick(item, itemMenus[item.id] ?? null)}
				{@attach attachTrayInput(item)}
				{@attach contextMenuTrigger(() => itemMenus[item.id] ?? null)}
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
				aria-label={`Tray overflow (${overflowItems.length} hidden)`}
				aria-expanded={overflowOpen}
				aria-haspopup={true}
				tooltip={`Hidden & managed tray icons (${overflowItems.length} hidden${disabledItems.length > 0 ? `, ${disabledItems.length} disabled` : ''})`}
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

								<grid column-spacing={4} row-spacing={4}>
									{#each overflowItems as item, idx (item.id)}
										{@const isAuto = item.visibility === 'visible'}
										<button
											col={idx % 5}
											row={Math.floor(idx / 5)}
											class="tray-grid-btn"
											focusable
											aria-label={`${item.title} (${isAuto ? 'auto overflow' : 'hidden'})`}
											aria-haspopup={true}
											tooltip={`${item.title} (Right-click or long-press: Menu · Pin to Bar)`}
											onclick={() => void handlePrimaryClick(item, overflowMenus[item.id] ?? null, true)}
											{@attach contextMenuTrigger(() => overflowMenus[item.id] ?? null)}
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
							</box>
						{/if}
					{/if}
				</popover>
			</menubutton>
		{/if}
	</box>
{/if}
