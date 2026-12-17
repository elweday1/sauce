<script lang="ts" generics="T">
	/**
	 * Declarative Svelte 5 Virtualized List (`src/ui/components/VirtualList.svelte`).
	 *
	 * Wraps GTK4's `<listview>` + `Gtk.SignalListItemFactory` so each recycled `Gtk.ListItem`
	 * mounts `<VirtualListSlot>` ONCE onto a lightweight `<box>` container with a `$state.raw`
	 * cell (`{ item, index, bound, row }`). Scrolling across 10,000+ rows updates bound slots
	 * in place with ZERO GTK widget creation/destruction, and calls `unmount()` ONLY during
	 * permanent `teardownRow` disposal.
	 */
	import { flushSync, getAllContexts, mount, untrack, unmount, type Snippet } from 'svelte';
	import { getGI, ref } from '#gtk';
	import { createRootNode, renderer } from '#gtk/renderer';
	import {
		scrollToIndex as scrollListToIndex,
		virtualList,
		type ScrollToIndexOptions
	} from '#gtk/virtual-list';
	import VirtualListSlot, { VirtualListSlotState } from './VirtualListSlot.svelte';

	let {
		items,
		row,
		selection = 'none',
		selectedIndex,
		onselect,
		onactivate,
		class: className = '',
		scrollClass = '',
		boxed = false,
		showSeparators = false,
		singleClickActivate = false,
		ariaLabel,
		vexpand = false,
		hexpand = false,
		heightRequest,
		minContentHeight,
		maxContentHeight,
		propagateNaturalHeight,
		vscrollbarPolicy = 'automatic',
		hscrollbarPolicy = 'never'
	}: {
		items: readonly T[];
		row: Snippet<[T, number]>;
		selection?: 'none' | 'single';
		selectedIndex?: number;
		onselect?: (item: T | null, index: number) => void;
		onactivate?: (item: T, index: number) => void;
		class?: string;
		scrollClass?: string;
		boxed?: boolean;
		showSeparators?: boolean;
		singleClickActivate?: boolean;
		ariaLabel?: string;
		vexpand?: boolean;
		hexpand?: boolean;
		heightRequest?: number;
		minContentHeight?: number;
		maxContentHeight?: number;
		propagateNaturalHeight?: boolean;
		vscrollbarPolicy?: string;
		hscrollbarPolicy?: string;
	} = $props();

	interface MountedRowSlot {
		slot: VirtualListSlotState<T>;
		mounted: Record<string, any>;
	}

	const parentContext = getAllContexts();
	const slotsByBox = new Map<any, MountedRowSlot>();
	let listViewWidget: any = null;
	let insideAttachRun = false;

	const isBoxed = $derived(boxed || className.split(/\s+/).includes('shell-virtual-boxed'));
	const resolvedPropagateNaturalHeight = $derived(
		propagateNaturalHeight !== undefined
			? propagateNaturalHeight
			: maxContentHeight !== undefined && !vexpand
	);
	const resolvedScrollClass = $derived(
		[
			'shell-virtual-scroll',
			isBoxed ? 'shell-virtual-boxed' : '',
			scrollClass
		]
			.filter(Boolean)
			.join(' ')
	);
	const resolvedListClass = $derived(
		[
			'shell-virtual-list',
			isBoxed ? 'shell-virtual-boxed' : '',
			selection === 'single' ? 'shell-virtual-selection' : '',
			className
		]
			.filter(Boolean)
			.join(' ')
	);

	function createFallbackBox(): any {
		const children: any[] = [];
		return {
			_tag: 'box',
			orientation: 'vertical',
			children,
			append(child: any) {
				children.push(child);
			},
			insert_child_after(child: any, prev: any) {
				const prevIdx = prev ? children.indexOf(prev) : -1;
				if (prevIdx >= 0) children.splice(prevIdx + 1, 0, child);
				else children.unshift(child);
			},
			reorder_child_after(child: any, prev: any) {
				const curIdx = children.indexOf(child);
				if (curIdx >= 0) children.splice(curIdx, 1);
				const prevIdx = prev ? children.indexOf(prev) : -1;
				if (prevIdx >= 0) children.splice(prevIdx + 1, 0, child);
				else children.unshift(child);
			},
			remove(child: any) {
				const idx = children.indexOf(child);
				if (idx >= 0) children.splice(idx, 1);
			}
		};
	}

	function createRow(): any {
		const Gtk = getGI('Gtk', '4.0');
		const box = Gtk?.Box
			? new Gtk.Box({
					orientation: Gtk.Orientation?.VERTICAL ?? 1,
					hexpand: true
				})
			: createFallbackBox();

		const slot = new VirtualListSlotState<T>(row);
		const target = createRootNode({ widget: box, container: 'box' });
		const mounted = mount(VirtualListSlot as any, {
			target: target as any,
			renderer: renderer as any,
			props: { slot },
			context: parentContext
		}) as Record<string, any>;

		slotsByBox.set(box, { slot, mounted });
		return box;
	}

	function bindRow(box: any, item: T, index: number): void {
		const entry = slotsByBox.get(box);
		if (!entry) return;
		const { slot } = entry;
		const changed = untrack(() => {
			if (
				slot.bound &&
				Object.is(slot.item, item) &&
				slot.index === index &&
				slot.row === row
			) {
				return false;
			}
			slot.row = row;
			slot.item = item;
			slot.index = index;
			slot.bound = true;
			return true;
		});
		if (changed && !insideAttachRun) {
			flushSync();
		}
	}

	function teardownRow(box: any): void {
		const entry = slotsByBox.get(box);
		if (!entry) return;
		slotsByBox.delete(box);
		try {
			void unmount(entry.mounted);
		} catch {
			// Ignore teardown errors during cascade disposal
		}
	}

	function managedVirtualList() {
		const attach = virtualList({
			items: () => items,
			createRow,
			bindRow,
			teardownRow,
			selection,
			selectedIndex: selectedIndex !== undefined ? () => selectedIndex : undefined,
			onSelect: onselect,
			onActivate: onactivate
		});
		return (node: any) => {
			insideAttachRun = true;
			try {
				return attach(node);
			} finally {
				insideAttachRun = false;
			}
		};
	}

	// Keep live recycled slots synchronized if the parent snippet reference changes.
	$effect(() => {
		const nextRow = row;
		if (slotsByBox.size === 0) return;
		untrack(() => {
			for (const entry of slotsByBox.values()) {
				if (entry.slot.row !== nextRow) {
					entry.slot.row = nextRow;
				}
			}
		});
	});

	// Fallback cleanup if the parent destroys without running the widget disposer.
	$effect(() => {
		return () => {
			for (const box of Array.from(slotsByBox.keys())) {
				teardownRow(box);
			}
		};
	});

	/** Scrolls the underlying `Gtk.ListView` so `index` is visible. */
	export function scrollToIndex(index: number, options?: ScrollToIndexOptions): void {
		if (listViewWidget) {
			scrollListToIndex(listViewWidget, index, options);
		}
	}

	/** Returns the underlying `Gtk.ListView` widget instance (if materialized). */
	export function getListView(): any {
		return listViewWidget;
	}
</script>

<scrolledwindow
	class={resolvedScrollClass}
	{hexpand}
	{vexpand}
	overflow={isBoxed ? 'hidden' : undefined}
	height-request={heightRequest}
	min-content-height={minContentHeight}
	max-content-height={maxContentHeight}
	propagate-natural-height={resolvedPropagateNaturalHeight}
	vscrollbar-policy={vscrollbarPolicy}
	hscrollbar-policy={hscrollbarPolicy}
>
	<listview
		class={resolvedListClass}
		{hexpand}
		{vexpand}
		show-separators={showSeparators}
		single-click-activate={singleClickActivate}
		accessible-role="list"
		aria-label={ariaLabel}
		{@attach ref((w) => {
			listViewWidget = w;
		})}
		{@attach managedVirtualList()}
	/>
</scrolledwindow>

<style>
	scrolledwindow.shell-virtual-scroll {
		background-color: transparent;
		border: none;
		box-shadow: none;
	}

	scrolledwindow.shell-virtual-scroll.shell-virtual-boxed {
		background-color: var(--shell-card-bg);
		border: 1px solid var(--shell-border);
		border-radius: var(--shell-radius-card);
	}

	listview.shell-virtual-list {
		background-color: transparent;
		border: none;
		box-shadow: none;
	}

	listview.shell-virtual-list > :global(row) {
		padding: 0;
		margin: 0;
		background-color: transparent;
		border-radius: 0;
	}

	listview.shell-virtual-list > :global(row:hover) {
		background-color: transparent;
	}

	listview.shell-virtual-list.shell-virtual-selection > :global(row:selected) {
		background-color: var(--shell-pill-active-bg);
		border-radius: var(--shell-radius-control);
	}

	listview.shell-virtual-list.shell-virtual-custom-selection > :global(row:selected) {
		background-color: transparent;
	}

	listview.shell-virtual-list.shell-virtual-boxed > :global(row) :global(row) {
		background-color: transparent;
		min-height: 54px;
	}

	listview.shell-virtual-list.shell-virtual-boxed > :global(row) :global(row:hover) {
		background-color: var(--shell-tint-2);
	}

	listview.shell-virtual-list.shell-virtual-boxed :global(label.title) {
		font-weight: 600;
		color: var(--shell-fg);
	}

	listview.shell-virtual-list.shell-virtual-boxed :global(label.subtitle) {
		font-size: var(--shell-text-xs);
		color: var(--shell-fg-muted);
	}
</style>
