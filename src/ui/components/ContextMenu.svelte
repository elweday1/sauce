<script module lang="ts">
	export {
		contextMenuTrigger,
		type ContextMenuTriggerOptions
	} from '../lib/context-menu-trigger.ts';
</script>

<script lang="ts">
	/**
	 * Lazy-Mounted Accessible Frosted-Glass Context Menu (`src/ui/ContextMenu.svelte`).
	 *
	 * - TRUE LAZY MOUNTING: renders ZERO GTK4 widgets until `open()` is called (`{#if isOpen}`),
	 *   and unmounts `<popover>` cleanly as soon as it closes.
	 * - Full WAI-ARIA / AT-SPI2 semantics: `accessible-role="menu"`, `menu-item` / `menu-item-checkbox`,
	 *   `rovingTabIndex({ orientation: 'vertical' })`, Escape dismiss, auto-focus first item.
	 * - Pairs with `contextMenuTrigger(() => api)` for touch `longPress` + right-click triggers.
	 */
	import { tick } from 'svelte';
	import {
		animatePopover,
		collectFocusableChildren,
		getGI,
		rovingTabIndex,
		safeRemoveController,
		setup,
		SignalScope
	} from '#gtk';
	import MatIcon from './Icon.svelte';
	import type { ContextMenuApi, ContextMenuItem } from '../lib/types.ts';

	export type { ContextMenuApi, ContextMenuItem };

	let {
		items = [],
		minWidth = 210,
		label = 'Context menu',
		autohide = true,
		onpointerenter,
		onpointerleave,
		onbind,
		onclose
	}: {
		items: ContextMenuItem[] | (() => ContextMenuItem[]);
		minWidth?: number;
		label?: string;
		autohide?: boolean;
		onpointerenter?: () => void;
		onpointerleave?: () => void;
		onbind?: (api: ContextMenuApi) => void;
		onclose?: () => void;
	} = $props();

	let isOpen = $state(false);
	let pop: any = null;
	const resolvedItems = $derived<ContextMenuItem[]>(
		!isOpen ? [] : typeof items === 'function' ? items() : items
	);
	const attachMenuRoving = rovingTabIndex({ orientation: 'vertical', wrap: true });

	function open() {
		const list = typeof items === 'function' ? items() : items;
		if (list.length === 0) return;
		isOpen = true;
		if (pop) {
			void tick().then(() => {
				if (isOpen && pop) {
					try {
						pop.popup?.();
					} catch (err) {
						console.warn('[ContextMenu] pop.popup() failed:', err);
					}
				}
			});
		}
	}

	function close() {
		if (pop && typeof pop.popdown === 'function') {
			pop.popdown();
			// In headless mocks where popdown() doesn't emit 'closed', close synchronously
			if (!pop.get_visible?.()) {
				isOpen = false;
			}
		} else {
			isOpen = false;
		}
	}

	const api: ContextMenuApi = {
		open,
		close,
		isOpen: () => isOpen
	};

	$effect(() => {
		onbind?.(api);
	});

	function handleClosed() {
		isOpen = false;
		onclose?.();
	}

	const attachPop = setup((widget: any) => {
		pop = widget;
		const scope = new SignalScope();
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');

		// Explicit Escape dismiss fallback (in addition to animatePopover)
		if (Gtk?.EventControllerKey && Gdk && typeof widget.add_controller === 'function') {
			const keyCtrl = new Gtk.EventControllerKey();
			scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number) => {
				if (keyval === Gdk.KEY_Escape) {
					close();
					return true;
				}
				return false;
			});
			widget.add_controller(keyCtrl);
			scope.add(() => safeRemoveController(widget, keyCtrl));
		}

		// Focus first enabled menu item once mapped for immediate arrow-key navigation
		scope.connect(widget, 'map', () => {
			queueMicrotask(() => {
				if (!isOpen || pop !== widget) return;
				const itemsList = collectFocusableChildren(widget);
				itemsList[0]?.grab_focus?.();
			});
		});

		// Present the newly mounted lazy popover
		const showNow = () => {
			if (isOpen && pop === widget) {
				try {
					widget.popup?.();
				} catch {
					// ignore if unparented before tick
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

<popover
	type="context"
	{@attach attachPop}
	class="shell-popover shell-ctx-popover"
	{autohide}
	has-arrow={false}
	{onpointerenter}
	{onpointerleave}
	onclosed={handleClosed}
>
	{#if isOpen}
		<scrolledwindow
			hscrollbar-policy="never"
			vscrollbar-policy="automatic"
			propagate-natural-width={true}
			propagate-natural-height={true}
			max-content-height={460}
		>
		<box
			orientation="vertical"
			spacing={2}
			width-request={minWidth}
			accessible-role="menu"
			aria-label={label}
			{@attach attachMenuRoving}
		>
			{#each resolvedItems as item (item.id)}
				{#if item.separator}
					<separator class="shell-ctx-sep" accessible-role="separator" margin-y={3} />
				{:else if item.section}
					<label xalign={0} class="shell-ctx-section" accessible-role="presentation">{item.label}</label>
				{:else if item.iconRow && item.iconRow.length > 0}
					<box class="shell-ctx-icon-row" orientation="horizontal" spacing={2} homogeneous hexpand>
						{#each item.iconRow as act (act.id)}
							<button
								class="shell-list-btn shell-ctx-icon-btn"
								disabled={act.disabled}
								tooltip-text={act.label}
								aria-label={act.label}
								hexpand
								onclick={() => {
									close();
									act.action();
								}}
							>
								<MatIcon name={act.icon} size={16} />
							</button>
						{/each}
					</box>
				{:else}
					<button
						class="shell-list-btn shell-ctx-item"
						class:danger={item.danger}
						disabled={item.disabled}
						role={item.checked !== undefined ? 'menuitemcheckbox' : 'menuitem'}
						aria-checked={item.checked !== undefined ? item.checked : undefined}
						aria-disabled={item.disabled || undefined}
						aria-label={item.subtitle ? `${item.label}, ${item.subtitle}` : item.label}
						onclick={() => {
							close();
							item.action?.();
						}}
					>
						<box hexpand spacing={8} valign="center">
							{#if item.icon}
								<MatIcon
									name={item.icon}
									size={15}
									class={item.danger ? 'shell-danger-icon' : item.checked ? 'shell-primary-icon' : 'shell-muted'}
								/>
							{/if}
							<label hexpand xalign={0} class={item.danger ? 'shell-danger-icon' : ''}>{item.label}</label>
							{#if item.subtitle}
								<label class="shell-pop-sub shell-num">{item.subtitle}</label>
							{/if}
							{#if item.checked}
								<MatIcon name="check" size={14} class="shell-primary-icon" />
							{/if}
						</box>
					</button>
				{/if}
			{/each}
		</box>
		</scrolledwindow>
	{/if}
</popover>
