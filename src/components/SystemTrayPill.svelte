<script lang="ts">
	import { animatePopover, setup } from 'svelte-gjs';
	import {
		DBusMenuPopover,
		MatIcon,
		TrayIcon,
		shouldAutoOpen,
		type DBusMenuApi
	} from '../shell/index.js';
	import { tray, type TrayItem } from '../services/tray.svelte.ts';

	const visibleItems = $derived(tray.visibleItems);
	const overflowItems = $derived(tray.overflowItems);
	const allItems = $derived(tray.items);

	let itemMenus: Record<string, DBusMenuApi | null> = {};
	let overflowMenus: Record<string, DBusMenuApi | null> = {};
	let overflowPopover: any = null;
	let didAutoOpenMenu = false;

	const autoOpenTrayMenu = shouldAutoOpen('tray-menu');
	const autoOpenOverflow = shouldAutoOpen('tray-overflow');

	$effect(() => {
		if (!autoOpenTrayMenu || didAutoOpenMenu) return;
		const first = visibleItems[0];
		if (!first) return;
		didAutoOpenMenu = true;
		setTimeout(() => {
			itemMenus[first.id]?.open();
		}, 350);
	});

	function onPrimaryClick(item: TrayItem, menuApi: DBusMenuApi | null, closeOverflow = false) {
		if (item.itemIsMenu && item.menuPath) {
			menuApi?.open();
			return;
		}
		if (closeOverflow) overflowPopover?.popdown?.();
		tray.activate(item);
	}

	function attachOverflowPop(w: any) {
		overflowPopover = w;
		let t: any = null;
		if (autoOpenOverflow) {
			t = setTimeout(() => w.popup?.(), 650);
		}
		return () => {
			if (t) clearTimeout(t);
			overflowPopover = null;
		};
	}
</script>

{#if allItems.length > 0}
	<box class="dms-pill dms-tray-pill" spacing={2} valign="center">
		{#each visibleItems as item (item.id)}
			<button
				class="dms-tray-btn"
				tooltip={item.tooltipBody ? `${item.title}\n${item.tooltipBody}` : item.title}
				onclick={() => onPrimaryClick(item, itemMenus[item.id] ?? null)}
				onrightclick={() => itemMenus[item.id]?.open()}
			>
				<DBusMenuPopover
					{item}
					autohide={!autoOpenTrayMenu}
					onbind={(api) => (itemMenus[item.id] = api)}
				/>
				<TrayIcon
					pixbuf={item.pixbuf}
					file={item.iconFile}
					iconName={item.iconName}
					fallbackMatIcon={item.fallbackMatIcon}
					size={17}
					radius={3}
				/>
			</button>
		{/each}

		{#if overflowItems.length > 0}
			<menubutton
				class="dms-tray-overflow-btn"
				tooltip="Hidden & overflow tray icons ({overflowItems.length})"
			>
				<MatIcon name="keyboard_arrow_down" size={16} class="dms-muted" />
				<popover
					{@attach animatePopover()}
					{@attach setup(attachOverflowPop)}
					autohide={!autoOpenOverflow}
					class="dms-popover dms-tray-overflow-popover"
					position="bottom" has-arrow={false}
				>
					<box orientation="vertical" spacing={6}>
						<!-- Compact 5-column TrayOverflowGrid matching upstream TrayOverflowGrid.qml -->
						<grid column-spacing={4} row-spacing={4}>
							{#each overflowItems as item, idx (item.id)}
								<button
									col={idx % 5}
									row={Math.floor(idx / 5)}
									class="dms-tray-grid-btn"
									tooltip="{item.title} (Right-click: Menu · Pin)"
									onclick={() => onPrimaryClick(item, overflowMenus[item.id] ?? null, true)}
									onrightclick={() => overflowMenus[item.id]?.open()}
								>
									<DBusMenuPopover
										{item}
										inOverflow
										onbind={(api) => (overflowMenus[item.id] = api)}
										onaction={() => overflowPopover?.popdown?.()}
									/>
									<TrayIcon
										pixbuf={item.pixbuf}
										file={item.iconFile}
										iconName={item.iconName}
										fallbackMatIcon={item.fallbackMatIcon}
										size={19}
										radius={4}
									/>
								</button>
							{/each}
						</grid>
					</box>
				</popover>
			</menubutton>
		{/if}
	</box>
{/if}
