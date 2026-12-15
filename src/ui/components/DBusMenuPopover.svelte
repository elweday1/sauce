<script lang="ts">
	/**
	 * Lazy-Mounted Accessible Native GTK4 DBusMenu (`com.canonical.dbusmenu`) Context Menu (`src/ui/DBusMenuPopover.svelte`).
	 *
	 * - TRUE LAZY MOUNTING: renders NOTHING until `open()` is called, unmounts `<popover>` on close.
	 * - Full keyboard navigation with `rovingTabIndex({ orientation: 'vertical' })`, Escape dismiss,
	 *   and Left/Backspace submenu back-navigation.
	 * - Full AT-SPI2 semantics: `accessible-role="menu"`, `menu-item` / `menu-item-checkbox` / `menu-item-radio`.
	 * - Decoupled from legacy services: works directly with `#contracts/tray` (`TrayContract`) OR
	 *   explicit callback props (`loadEntries`, `onActivateEntry`, `onToggleVisibility`, etc.).
	 */
	import {
		animatePopover,
		collectFocusableChildren,
		copyToClipboard,
		getGI,
		rovingTabIndex,
		safeRemoveController,
		setup,
		SignalScope
	} from '#gtk';
	import MatIcon from './Icon.svelte';
	import { truncate } from '../lib/format.ts';
	import type {
		DBusMenuApi,
		DBusMenuBackendLike,
		DBusMenuEntryLike,
		DBusMenuTrayItemLike
	} from '../lib/types.ts';

	export type { DBusMenuApi };

	interface SubmenuFrame {
		id: number;
		title: string;
		inlineChildren: DBusMenuEntryLike[] | null;
	}

	let {
		item,
		contract = null,
		inOverflow = false,
		isManualHidden = false,
		isAutoOverflow = false,
		autohide = true,
		loadEntries: customLoadEntries,
		onActivateEntry,
		onActivateItem,
		onFallbackMenu,
		onToggleVisibility,
		onbind,
		onaction
	}: {
		item: DBusMenuTrayItemLike;
		contract?: DBusMenuBackendLike | null;
		inOverflow?: boolean;
		isManualHidden?: boolean;
		isAutoOverflow?: boolean;
		autohide?: boolean;
		loadEntries?: (item: DBusMenuTrayItemLike, parentId: number) => Promise<DBusMenuEntryLike[]>;
		onActivateEntry?: (item: DBusMenuTrayItemLike, entryId: number) => void | Promise<void>;
		onActivateItem?: (item: DBusMenuTrayItemLike) => void | Promise<void>;
		onFallbackMenu?: (item: DBusMenuTrayItemLike) => void | Promise<void>;
		onToggleVisibility?: (item: DBusMenuTrayItemLike) => void | Promise<void>;
		onbind?: (api: DBusMenuApi) => void;
		onaction?: () => void;
	} = $props();

	let isOpen = $state(false);
	let pop: any = null;
	let openNonce = $state(0);
	let subStack = $state<SubmenuFrame[]>([]);

	const activeFrame = $derived<SubmenuFrame | null>(
		subStack.length > 0 ? subStack[subStack.length - 1] : null
	);
	const effectiveHidden = $derived(isManualHidden || item.visibility === 'hidden');
	const effectiveAutoOverflow = $derived(inOverflow && isAutoOverflow);

	function open() {
		subStack = [];
		openNonce++;
		if (isOpen && pop) {
			pop.popup?.();
			return;
		}
		isOpen = true;
	}

	function close() {
		if (pop && typeof pop.popdown === 'function') {
			pop.popdown();
			if (!pop.get_visible?.()) {
				isOpen = false;
			}
		} else {
			isOpen = false;
		}
	}

	const api: DBusMenuApi = {
		open,
		close,
		isOpen: () => isOpen
	};

	$effect(() => {
		onbind?.(api);
	});

	function hasSubmenu(entry: DBusMenuEntryLike): boolean {
		return Boolean(entry.hasChildren || (entry.children && entry.children.length > 0));
	}

	async function resolveEntries(
		frame: SubmenuFrame | null,
		_nonce: number
	): Promise<DBusMenuEntryLike[]> {
		if (frame?.inlineChildren && frame.inlineChildren.length > 0) {
			return frame.inlineChildren.filter((e) => e.visible !== false);
		}
		if (customLoadEntries) {
			const list = await customLoadEntries(item, frame ? frame.id : 0);
			return list.filter((e) => e.visible !== false);
		}
		if (contract && (item.hasMenu !== false || item.menuPath)) {
			const res = await contract.contextMenu(item.id);
			if (Array.isArray(res)) {
				return res.filter((e) => e.visible !== false);
			}
		}
		return [];
	}

	function openSubmenu(entry: DBusMenuEntryLike) {
		if (!hasSubmenu(entry)) return;
		subStack = [
			...subStack,
			{
				id: entry.id,
				title: entry.label || 'Submenu',
				inlineChildren: entry.children.length > 0 ? entry.children : null
			}
		];
	}

	function goBack() {
		if (subStack.length > 0) {
			subStack = subStack.slice(0, -1);
		}
	}

	function triggerEntry(entry: DBusMenuEntryLike) {
		if (!entry.enabled || entry.isSeparator) return;
		if (hasSubmenu(entry)) {
			openSubmenu(entry);
			return;
		}
		close();
		if (onActivateEntry) {
			void onActivateEntry(item, entry.id);
		} else if (contract?.invokeMenuItem) {
			void contract.invokeMenuItem(item.id, entry.id);
		}
		onaction?.();
	}

	function toggleVisibility() {
		close();
		if (onToggleVisibility) {
			void onToggleVisibility(item);
		} else if (contract) {
			const key = item.normalizedId ?? item.itemKey ?? item.id;
			const nextVis = effectiveHidden || effectiveAutoOverflow ? 'visible' : 'hidden';
			void (contract.setVisibility?.(key, nextVis) ?? contract.setItemVisibility?.(key, nextVis));
		}
		onaction?.();
	}

	function handleClosed() {
		subStack = [];
		openNonce = 0;
		isOpen = false;
	}

	const attachPop = setup((widget: any) => {
		pop = widget;
		const scope = new SignalScope();
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');

		if (Gtk?.EventControllerKey && Gdk && typeof widget.add_controller === 'function') {
			const keyCtrl = new Gtk.EventControllerKey();
			scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number) => {
				if (keyval === Gdk.KEY_Escape) {
					if (subStack.length > 0) {
						goBack();
						return true;
					}
					close();
					return true;
				}
				if (
					subStack.length > 0 &&
					(keyval === Gdk.KEY_Left || keyval === Gdk.KEY_BackSpace)
				) {
					goBack();
					return true;
				}
				return false;
			});
			widget.add_controller(keyCtrl);
			scope.add(() => safeRemoveController(widget, keyCtrl));
		}

		scope.connect(widget, 'map', () => {
			queueMicrotask(() => {
				if (!isOpen || pop !== widget) return;
				const focusables = collectFocusableChildren(widget);
				focusables[0]?.grab_focus?.();
			});
		});

		const showNow = () => {
			if (isOpen && pop === widget) {
				try {
					widget.popup?.();
				} catch {
					// ignore
				}
			}
		};
		if (widget.get_parent?.()) {
			showNow();
		} else {
			queueMicrotask(showNow);
		}

		return () => {
			scope.dispose();
			if (pop === widget) pop = null;
		};
	});
</script>

{#if isOpen}
	<popover
		type="context"
		{@attach animatePopover()}
		{@attach attachPop}
		{autohide}
		class="shell-popover shell-ctx-popover"
		has-arrow={false}
		onclosed={handleClosed}
	>
		<box
			orientation="vertical"
			spacing={2}
			width-request={232}
			accessible-role="menu"
			aria-label={`${item.title || 'App'} menu`}
			{@attach rovingTabIndex({ orientation: 'vertical', wrap: true })}
		>
			{#if subStack.length === 0}
				<button
					class="shell-list-btn shell-ctx-item"
					accessible-role="menu-item"
					aria-label={effectiveAutoOverflow
						? `Keep ${item.title} in bar`
						: effectiveHidden
							? `Show ${item.title} in bar`
							: `Hide ${item.title} in overflow`}
					tooltip={effectiveAutoOverflow
						? 'Pin to bar'
						: effectiveHidden
							? 'Show in bar'
							: 'Hide in overflow'}
					onclick={toggleVisibility}
				>
					<box hexpand spacing={8} valign="center">
						<label hexpand xalign={0} ellipsize="end" max-width-chars={24} class="shell-muted">
							{effectiveAutoOverflow ? `${truncate(item.title, 18)} · Keep in Bar` : truncate(item.title, 24)}
						</label>
						<MatIcon
							name={effectiveAutoOverflow ? 'push_pin' : effectiveHidden ? 'visibility' : 'visibility_off'}
							size={15}
							class="shell-muted"
						/>
					</box>
				</button>
				<separator class="shell-ctx-sep" accessible-role="separator" margin-y={2} />
			{:else}
				<button
					class="shell-list-btn shell-ctx-item"
					accessible-role="menu-item"
					aria-label="Back to parent menu"
					onclick={goBack}
				>
					<box hexpand spacing={8} valign="center">
						<MatIcon name="arrow_back" size={15} class="shell-primary-icon" />
						<label hexpand xalign={0}>Back{$effect.pending() ? '…' : ''}</label>
					</box>
				</button>
				<separator class="shell-ctx-sep" accessible-role="separator" margin-y={2} />
			{/if}

			{#if openNonce > 0}
				<svelte:boundary>
					{@const currentEntries = await resolveEntries(activeFrame, openNonce)}
					{#if currentEntries.length > 0}
						{#each currentEntries as entry (entry.id)}
							{#if entry.isSeparator}
								<separator class="shell-ctx-sep" accessible-role="separator" margin-y={2} />
							{:else}
								{@const isSub = hasSubmenu(entry)}
								<button
									class="shell-list-btn shell-ctx-item"
									disabled={!entry.enabled}
									role={entry.toggleType === 'radio'
										? 'menuitemradio'
										: entry.toggleType === 'checkmark'
											? 'menuitemcheckbox'
											: 'menuitem'}
									aria-checked={entry.toggleType !== 'none' ? entry.toggleState === 1 : undefined}
									aria-haspopup={isSub ? true : undefined}
									aria-disabled={!entry.enabled || undefined}
									aria-label={entry.label || 'Untitled'}
									onclick={() => triggerEntry(entry)}
								>
									<box hexpand spacing={8} valign="center">
										{#if entry.toggleType !== 'none'}
											<box
												class={[
													'shell-menu-toggle',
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
														class="shell-on-primary-icon"
													/>
												{/if}
											</box>
										{:else if entry.iconName}
											<image
												icon-name={entry.iconName}
												pixel-size={14}
												valign="center"
												accessible-role="presentation"
											/>
										{/if}

										<label
											hexpand
											xalign={0}
											ellipsize="end"
											max-width-chars={28}
											class={{ 'shell-muted': !entry.enabled }}
										>
											{entry.label || 'Untitled'}
										</label>

										{#if isSub}
											<MatIcon name="chevron_right" size={15} class="shell-muted" />
										{/if}
									</box>
								</button>
							{/if}
						{/each}
					{:else}
						<button
							class="shell-list-btn shell-ctx-item"
							accessible-role="menu-item"
							aria-label={`Activate ${item.title}`}
							onclick={() => {
								close();
								if (onActivateItem) void onActivateItem(item);
								else if (contract?.activate) void contract.activate(item.id, 0, 0);
								onaction?.();
							}}
						>
							<box hexpand spacing={8} valign="center">
								<MatIcon name="open_in_new" size={15} class="shell-muted" />
								<label hexpand xalign={0}>Activate</label>
							</box>
						</button>
						{#if onFallbackMenu}
							<button
								class="shell-list-btn shell-ctx-item"
								accessible-role="menu-item"
								aria-label={`Open ${item.title} application menu`}
								onclick={() => {
									close();
									void onFallbackMenu(item);
									onaction?.();
								}}
							>
								<box hexpand spacing={8} valign="center">
									<MatIcon name="more_horiz" size={15} class="shell-muted" />
									<label hexpand xalign={0}>App Menu</label>
								</box>
							</button>
						{/if}
						<separator class="shell-ctx-sep" accessible-role="separator" margin-y={2} />
						<button
							class="shell-list-btn shell-ctx-item"
							accessible-role="menu-item"
							aria-label={`Copy ${item.title}`}
							onclick={() => {
								close();
								copyToClipboard(item.title);
							}}
						>
							<box hexpand spacing={8} valign="center">
								<MatIcon name="content_copy" size={15} class="shell-muted" />
								<label hexpand xalign={0}>Copy Title</label>
							</box>
						</button>
					{/if}

					{#snippet pending()}
						<box spacing={8} valign="center" halign="center" margin-y={8}>
							<MatIcon name="hourglass_top" size={14} class="shell-muted" />
							<label class="shell-pop-sub">Loading menu…</label>
						</box>
					{/snippet}

					{#snippet failed(_err, reset)}
						<button
							class="shell-list-btn shell-ctx-item"
							accessible-role="menu-item"
							aria-label="Retry loading menu"
							onclick={reset}
						>
							<box hexpand spacing={8} valign="center">
								<MatIcon name="refresh" size={15} class="shell-muted" />
								<label hexpand xalign={0} class="shell-muted">Retry menu</label>
							</box>
						</button>
					{/snippet}
				</svelte:boundary>
			{/if}
		</box>
	</popover>
{/if}
