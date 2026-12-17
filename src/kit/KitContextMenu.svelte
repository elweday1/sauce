<script lang="ts">
	/**
	 * Native GTK4 `Gtk.Popover` Right-Click / Programmatic Context Menu (`src/kit/KitContextMenu.svelte`).
	 * Automatically positions at cursor coordinates via `set_pointing_to`, animates cleanly,
	 * and dismisses on click-outside, Escape, or parent popover close.
	 */
	import { rovingTabIndex } from '#ui/a11y';
	import { listenContextMenu } from '#ui/gestures';
	import { animatePopover, isReducedMotion } from '#ui/motion';
	import {
		canUnparentPopover,
		hasLiveNativeSurface,
		setPopoverPointingTo,
		setup,
		type UiAttachment
	} from '#ui/surface';
	import KitIcon from './KitIcon.svelte';
	import type { KitMenuItem } from './types.ts';

	let {
		items,
		targetWidget,
		minWidth = 210,
		reduceMotion = false
	}: {
		items: KitMenuItem[];
		targetWidget?: any;
		minWidth?: number;
		reduceMotion?: boolean;
	} = $props();

	let mounted = $state(false);
	let popRef: any = null;
	let pointRect: { x: number; y: number } | null = null;
	const attachPopAnim = animatePopover({ openDurationMs: 160, closeDurationMs: 105 });
	const attachRoving = rovingTabIndex({ orientation: 'vertical', wrap: true });
	const instantClass = $derived(reduceMotion || isReducedMotion());

	export function openAt(x?: number, y?: number): void {
		if (items.length === 0) return;
		pointRect = typeof x === 'number' && typeof y === 'number' ? { x, y } : null;
		if (mounted && popRef) {
			applyPointingTo(popRef);
			if (hasLiveNativeSurface(popRef.get_parent?.())) {
				popRef.popup?.();
			}
			return;
		}
		mounted = true;
	}

	function applyPointingTo(pop: any): void {
		if (!pop || !pointRect) return;
		setPopoverPointingTo(pop, {
			x: pointRect.x,
			y: pointRect.y,
			width: 1,
			height: 1
		});
	}

	function attachMenuPop(): UiAttachment {
		return setup((pop: any) => {
			popRef = pop;
			if (targetWidget && typeof pop.set_parent === 'function' && pop.get_parent?.() !== targetWidget) {
				try {
					const realizedSurfaceless =
						typeof targetWidget.get_realized === 'function' &&
						targetWidget.get_realized() &&
						!hasLiveNativeSurface(targetWidget);
					if (!realizedSurfaceless) {
						const curParent = pop.get_parent?.();
						if (curParent) {
							if (canUnparentPopover(pop)) pop.unparent?.();
							else return () => {
								if (popRef === pop) popRef = null;
							};
						}
						pop.set_parent(targetWidget);
					}
				} catch {
					// ignore
				}
			}
			applyPointingTo(pop);
			queueMicrotask(() => {
				const p = pop.get_parent?.();
				if (mounted && popRef === pop && p && hasLiveNativeSurface(p)) {
					pop.popup?.();
				}
			});
			return () => {
				if (popRef === pop) popRef = null;
				try {
					if (!pop.in_destruction?.()) {
						const origPopdown = pop.__svelteOrigPopdown;
						if (pop.get_visible?.() && pop.get_parent?.()) {
							if (typeof origPopdown === 'function') origPopdown();
							else pop.popdown?.();
						}
						if (canUnparentPopover(pop)) pop.unparent?.();
					}
				} catch {
					// ignore
				}
			};
		});
	}

	// Hook secondary right-click (button 3) on targetWidget
	$effect(() => {
		const target = targetWidget;
		if (!target) return;
		return listenContextMenu(target, (x, y) => openAt(x, y));
	});

	function selectItem(item: KitMenuItem): void {
		if (item.disabled || item.separator || item.section) return;
		popRef?.popdown?.();
		item.onSelect?.();
	}
</script>

{#if mounted}
	<popover
		{@attach attachPopAnim}
		{@attach attachMenuPop()}
		class="kit-popover kit-ctx-popover blur-r-popover"
		class:reduce-motion={instantClass}
		has-arrow={false}
		autohide={true}
		onclosed={() => queueMicrotask(() => { if (!popRef || !popRef.get_visible?.()) mounted = false; })}
	>
		<box
			orientation="vertical"
			spacing={2}
			width-request={minWidth}
			accessible-role="menu"
			{@attach attachRoving}
		>
			{#each items as item (item.id)}
				{#if item.separator}
					<separator class="kit-menu-sep" accessible-role="separator" margin-y={3} />
				{:else if item.section}
					<label label={item.section} class="kit-menu-section" xalign={0} />
				{:else}
					<button
						class="kit-menu-item"
						class:danger={Boolean(item.danger)}
						sensitive={!item.disabled}
						cursor={item.disabled ? 'default' : 'pointer'}
						hexpand={true}
						onclicked={() => selectItem(item)}
					>
						<box orientation="horizontal" spacing={8} valign="center" hexpand={true}>
							{#if item.icon}
								<KitIcon name={item.icon} size={15} />
							{/if}
							<label
								label={item.label ?? item.id}
								xalign={0}
								hexpand={true}
								ellipsize="end"
							/>
							{#if item.shortcut}
								<box class="kit-kbd" valign="center">
									<label label={item.shortcut} class="kit-mono" />
								</box>
							{/if}
							{#if item.checked}
								<KitIcon name="check" size={14} />
							{/if}
						</box>
					</button>
				{/if}
			{/each}
		</box>
	</popover>
{/if}
