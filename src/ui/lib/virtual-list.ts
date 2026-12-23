/**
 * Thin Layer-0 Virtual List Facade (`src/ui/lib/virtual-list.ts`).
 *
 * Isolates `#gtk`, `#gtk/renderer`, and `#gtk/virtual-list` so `VirtualList.svelte`
 * stays 100% backend-agnostic.
 */

import { mount } from 'svelte';
import { getGI } from '#gtk';
import { createRootNode, renderer } from '#gtk/renderer';
import {
	scrollToIndex,
	virtualList,
	type ScrollToIndexOptions,
	type VirtualListOptions
} from '#gtk/virtual-list';

export { scrollToIndex, virtualList, type ScrollToIndexOptions, type VirtualListOptions };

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

/** Creates a vertical row container box (native `Gtk.Box` or headless fallback) and mounts a Svelte slot component into it. */
export function mountVirtualRowSlot(
	Component: any,
	props: Record<string, any>,
	context: Map<any, any>
): { box: any; mounted: Record<string, any> } {
	const Gtk = getGI('Gtk', '4.0');
	const box = Gtk?.Box
		? new Gtk.Box({
				orientation: Gtk.Orientation?.VERTICAL ?? 1,
				hexpand: true
			})
		: createFallbackBox();

	const target = createRootNode({ widget: box, container: 'box' });
	const mounted = mount(Component, {
		target: target as any,
		renderer: renderer as any,
		props,
		context
	}) as Record<string, any>;

	return { box, mounted };
}
