<script lang="ts">
	/**
	 * Native GTK4 DBusMenu (`com.canonical.dbusmenu`) Context Menu matching upstream
	 * Dux Shell `TrayMenuContent.qml` & `TrayContextMenu.qml`!
	 *
	 * Features:
	 *  - Top visibility/pin header row (`<AppTitle>` + `visibility_off` / `visibility` / `push_pin`)
	 *  - Live `AboutToShow` + `GetLayout` hydration via Svelte 5 async `{await ...}` + `<svelte:boundary>` `pending`
	 *  - Nested submenu stack with `← Back` header row & `$effect.pending()` transition indicator
	 *  - Checkmark & radio toggle indicators, entry icons, disabled states, separators
	 *  - Graceful fallback actions if an app exposes no DBusMenu path
	 */
	import { animatePopover, copyToClipboard, setup } from 'svelte-gjs';
	import MatIcon from '../../components/MatIcon.svelte';
	import { truncate } from '../../lib/format.js';
	import { tray, type DBusMenuEntry, type TrayItem } from '../../services/tray.svelte.ts';

	export interface DBusMenuApi {
		open: () => void;
		close: () => void;
	}

	interface SubmenuFrame {
		id: number;
		inlineChildren: DBusMenuEntry[] | null;
	}

	let {
		item,
		inOverflow = false,
		autohide = true,
		onbind,
		onaction
	}: {
		item: TrayItem;
		inOverflow?: boolean;
		autohide?: boolean;
		onbind?: (api: DBusMenuApi) => void;
		onaction?: () => void;
	} = $props();

	let pop: any = null;
	let openNonce = $state(0);
	let subStack = $state<SubmenuFrame[]>([]);

	const activeFrame = $derived<SubmenuFrame | null>(
		subStack.length > 0 ? subStack[subStack.length - 1] : null
	);
	const isManualHidden = $derived(tray.isManualHidden(item));
	const isAutoOverflow = $derived(inOverflow && tray.isAutoOverflow(item));

	async function loadEntries(
		menuPath: string | null,
		frame: SubmenuFrame | null,
		_nonce: number
	): Promise<DBusMenuEntry[]> {
		if (!menuPath) return [];
		if (frame?.inlineChildren && frame.inlineChildren.length > 0) {
			return frame.inlineChildren;
		}
		return tray.fetchMenu(item, frame ? frame.id : 0);
	}

	function openSubmenu(entry: DBusMenuEntry) {
		if (!entry.hasChildren) return;
		subStack = [
			...subStack,
			{
				id: entry.id,
				inlineChildren: entry.children.length > 0 ? entry.children : null
			}
		];
	}

	function goBack() {
		if (subStack.length > 0) {
			subStack = subStack.slice(0, -1);
		}
	}

	function triggerEntry(entry: DBusMenuEntry) {
		if (!entry.enabled || entry.isSeparator) return;
		if (entry.hasChildren) {
			openSubmenu(entry);
			return;
		}
		pop?.popdown?.();
		tray.activateMenuItem(item, entry.id);
		onaction?.();
	}

	function toggleVisibility() {
		pop?.popdown?.();
		if (isAutoOverflow) {
			tray.promoteToBar(item);
		} else if (isManualHidden) {
			tray.showItem(item);
		} else {
			tray.hideItem(item);
		}
		onaction?.();
	}

	const attachPop = setup((widget: any) => {
		pop = widget;
		onbind?.({
			open: () => {
				subStack = [];
				openNonce++;
				widget.popup?.();
			},
			close: () => widget.popdown?.()
		});
		return () => {
			pop = null;
		};
	});
</script>

<popover
	type="context"
	{@attach attachPop}
	{@attach animatePopover()}
	{autohide}
	class="dms-popover dms-ctx-popover"
	has-arrow={false}
	onclosed={() => {
		subStack = [];
		openNonce = 0;
	}}
>
	<box orientation="vertical" spacing={2} width-request={232}>
		<!-- Upstream TrayMenuContent header: App title + Keep in Bar / Hide toggle -->
		{#if subStack.length === 0}
			<button
				class="dms-list-btn dms-ctx-item"
				tooltip={isAutoOverflow
					? 'Pin to bar'
					: isManualHidden
						? 'Show in bar'
						: 'Hide in overflow'}
				onclick={toggleVisibility}
			>
				<box hexpand spacing={8} valign="center">
					<label hexpand xalign={0} ellipsize="end" max-width-chars={24} class="dms-muted">
						{isAutoOverflow ? `${truncate(item.title, 18)} · Keep in Bar` : truncate(item.title, 24)}
					</label>
					<MatIcon
						name={isAutoOverflow ? 'push_pin' : isManualHidden ? 'visibility' : 'visibility_off'}
						size={15}
						class="dms-muted"
					/>
				</box>
			</button>
			<separator class="dms-ctx-sep" margin-y={2} />
		{:else}
			<button class="dms-list-btn dms-ctx-item" onclick={goBack}>
				<box hexpand spacing={8} valign="center">
					<MatIcon name="arrow_back" size={15} class="dms-primary-icon" />
					<label hexpand xalign={0}>Back{$effect.pending() ? '…' : ''}</label>
				</box>
			</button>
			<separator class="dms-ctx-sep" margin-y={2} />
		{/if}

		<!-- Live DBusMenu entries resolved via Svelte 5 async `{await ...}` -->
		{#if openNonce > 0}
			<svelte:boundary>
				{@const currentEntries = await loadEntries(item.menuPath, activeFrame, openNonce)}
				{#if currentEntries.length > 0}
					{#each currentEntries as entry (entry.id)}
						{#if entry.isSeparator}
							<separator class="dms-ctx-sep" margin-y={2} />
						{:else}
							<button
								class="dms-list-btn dms-ctx-item"
								disabled={!entry.enabled}
								onclick={() => triggerEntry(entry)}
							>
								<box hexpand spacing={8} valign="center">
									{#if entry.toggleType !== 'none'}
										<box
											class={[
												'dms-menu-toggle',
												{
													radio: entry.toggleType === 'radio',
													checked: entry.toggleState === 1
												}
											]}
											halign="center"
											valign="center"
										>
											{#if entry.toggleState === 1}
												<MatIcon
													name={entry.toggleType === 'radio' ? 'circle' : 'check'}
													size={entry.toggleType === 'radio' ? 8 : 11}
													filled
													class="dms-on-primary-icon"
												/>
											{/if}
										</box>
									{:else if entry.iconName}
										<image icon-name={entry.iconName} pixel-size={14} valign="center" />
									{/if}

									<label
										hexpand
										xalign={0}
										ellipsize="end"
										max-width-chars={28}
										class={{ 'dms-muted': !entry.enabled }}
									>
										{entry.label || 'Untitled'}
									</label>

									{#if entry.hasChildren}
										<MatIcon name="chevron_right" size={15} class="dms-muted" />
									{/if}
								</box>
							</button>
						{/if}
					{/each}
				{:else}
					<!-- Fallback when SNI exposes no DBusMenu -->
					<button
						class="dms-list-btn dms-ctx-item"
						onclick={() => {
							pop?.popdown?.();
							tray.activate(item);
						}}
					>
						<box hexpand spacing={8} valign="center">
							<MatIcon name="open_in_new" size={15} class="dms-muted" />
							<label hexpand xalign={0}>Activate</label>
						</box>
					</button>
					<button
						class="dms-list-btn dms-ctx-item"
						onclick={() => {
							pop?.popdown?.();
							tray.contextMenuFallback(item);
						}}
					>
						<box hexpand spacing={8} valign="center">
							<MatIcon name="more_horiz" size={15} class="dms-muted" />
							<label hexpand xalign={0}>App Menu</label>
						</box>
					</button>
					<separator class="dms-ctx-sep" margin-y={2} />
					<button
						class="dms-list-btn dms-ctx-item"
						onclick={() => {
							pop?.popdown?.();
							copyToClipboard(item.title);
						}}
					>
						<box hexpand spacing={8} valign="center">
							<MatIcon name="content_copy" size={15} class="dms-muted" />
							<label hexpand xalign={0}>Copy Title</label>
						</box>
					</button>
				{/if}

				{#snippet pending()}
					<box spacing={8} valign="center" halign="center" margin-y={8}>
						<MatIcon name="hourglass_top" size={14} class="dms-muted" />
						<label class="dms-pop-sub">Loading menu…</label>
					</box>
				{/snippet}

				{#snippet failed(_err, reset)}
					<button class="dms-list-btn dms-ctx-item" onclick={reset}>
						<box hexpand spacing={8} valign="center">
							<MatIcon name="refresh" size={15} class="dms-muted" />
							<label hexpand xalign={0} class="dms-muted">Retry menu</label>
						</box>
					</button>
				{/snippet}
			</svelte:boundary>
		{/if}
	</box>
</popover>
