/**
 * Shared GPU `Gtk.LayoutManager` + `Gsk.Transform.translate()` child-offset driver
 * (`src/gtk/motion/child-transform.ts`).
 *
 * Supports independent named offset channels (`'mount'`, `'swipe'`, `'exit'`, ...) per child
 * widget so entrance springs, interactive swipe-to-dismiss, and exit transitions compose cleanly
 * on ONE parent layout manager while keeping `gtk_widget_compute_bounds` / Wayland frosted blur
 * locked 1:1. Restores the parent's original layout manager as soon as all offsets clear.
 */

import { getGI } from '../runtime/gi.js';
import { registerWidgetDisposer } from '../renderer/disposers.js';

interface ChildOffset {
	dx: number;
	dy: number;
}

type ChildChannelMap = Map<string, ChildOffset>;
type ParentOffsetsMap = Map<any, ChildChannelMap>;

interface ParentDriver {
	parent: any;
	origLayout: any;
	layout: any;
	kind: 'box' | 'bin' | 'generic';
}

let cachedBoxLayoutClass: any = null;
let cachedBinLayoutClass: any = null;
let cachedGenericLayoutClass: any = null;

const driversByParent = new WeakMap<object, ParentDriver>();
const parentByChild = new WeakMap<object, object>();

registerWidgetDisposer((widget) => {
	// If this widget had active child offsets on a parent, clear them even if already detached
	const trackedParent = parentByChild.get(widget);
	if (trackedParent) {
		parentByChild.delete(widget);
		const driver = driversByParent.get(trackedParent);
		if (driver && driver.layout._offsets.delete(widget)) {
			cleanupDriverIfEmpty(trackedParent, driver);
		}
	}
	// If this widget was itself a parent with an active wrapper layout manager, release references
	const ownDriver = driversByParent.get(widget);
	if (ownDriver) {
		driversByParent.delete(widget);
		for (const child of ownDriver.layout._offsets.keys()) {
			if (child && typeof child === 'object') {
				parentByChild.delete(child);
			}
		}
		ownDriver.layout._offsets.clear();
		if (ownDriver.kind === 'generic') {
			ownDriver.layout._inner = null;
		}
	}
});

function sumChannels(channels: ChildChannelMap): ChildOffset {
	let dx = 0;
	let dy = 0;
	for (const off of channels.values()) {
		dx += off.dx;
		dy += off.dy;
	}
	return { dx, dy };
}

function applyChildOffsets(
	Gtk: any,
	Gsk: any,
	Graphene: any,
	parent: any,
	offsets: ParentOffsetsMap
): void {
	for (const [child, channels] of offsets) {
		const { dx, dy } = sumChannels(channels);
		if (Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01) continue;
		if (child.get_parent?.() !== parent || !child.should_layout?.()) continue;
		try {
			const [ok, rect] = child.compute_bounds(parent);
			if (!ok || !rect) continue;
			const isRtl =
				Gtk?.TextDirection?.RTL !== undefined &&
				child.get_direction?.() === Gtk.TextDirection.RTL;
			const ms = child.get_margin_start?.() ?? 0;
			const me = child.get_margin_end?.() ?? 0;
			const mt = child.get_margin_top?.() ?? 0;
			const mb = child.get_margin_bottom?.() ?? 0;
			const leftMargin = isRtl ? me : ms;
			const w = Math.max(1, Math.round(rect.size.width + ms + me));
			const h = Math.max(1, Math.round(rect.size.height + mt + mb));
			const tr = new Gsk.Transform().translate(
				new Graphene.Point({
					x: rect.origin.x - leftMargin + dx,
					y: rect.origin.y - mt + dy
				})
			);
			child.allocate(w, h, -1, tr);
		} catch {
			// ignore if child was detached mid-allocation
		}
	}
}

function getBoxLayoutClass(): any {
	if (cachedBoxLayoutClass) return cachedBoxLayoutClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk?.BoxLayout || !GObject || !Gsk || !Graphene) return null;

	cachedBoxLayoutClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsSwipeBoxLayout' },
		class SvelteGjsSwipeBoxLayout extends Gtk.BoxLayout {
			_offsets: ParentOffsetsMap = new Map();

			vfunc_allocate(widget: any, width: number, height: number, baseline: number) {
				super.vfunc_allocate(widget, width, height, baseline);
				applyChildOffsets(Gtk, Gsk, Graphene, widget, this._offsets);
			}
		}
	);
	return cachedBoxLayoutClass;
}

function getBinLayoutClass(): any {
	if (cachedBinLayoutClass) return cachedBinLayoutClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk?.BinLayout || !GObject || !Gsk || !Graphene) return null;

	cachedBinLayoutClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsSwipeBinLayout' },
		class SvelteGjsSwipeBinLayout extends Gtk.BinLayout {
			_offsets: ParentOffsetsMap = new Map();

			vfunc_allocate(widget: any, width: number, height: number, baseline: number) {
				super.vfunc_allocate(widget, width, height, baseline);
				applyChildOffsets(Gtk, Gsk, Graphene, widget, this._offsets);
			}
		}
	);
	return cachedBinLayoutClass;
}

function getGenericLayoutClass(): any {
	if (cachedGenericLayoutClass) return cachedGenericLayoutClass;
	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	const Gsk = getGI('Gsk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!Gtk?.LayoutManager || !GObject || !Gsk || !Graphene) return null;

	cachedGenericLayoutClass = GObject.registerClass(
		{ GTypeName: 'SvelteGjsSwipeGenericLayout' },
		class SvelteGjsSwipeGenericLayout extends Gtk.LayoutManager {
			_inner: any = null;
			_requestMode: any = null;
			_offsets: ParentOffsetsMap = new Map();

			vfunc_get_request_mode() {
				return this._requestMode ?? Gtk.SizeRequestMode?.CONSTANT_SIZE ?? 0;
			}

			vfunc_measure(widget: any, orientation: any, forSize: number) {
				if (this._inner) {
					return this._inner.measure(widget, orientation, forSize);
				}
				return [0, 0, -1, -1];
			}

			vfunc_allocate(widget: any, width: number, height: number, baseline: number) {
				if (this._inner) {
					this._inner.allocate(widget, width, height, baseline);
				}
				applyChildOffsets(Gtk, Gsk, Graphene, widget, this._offsets);
			}
		}
	);
	return cachedGenericLayoutClass;
}

function cleanupDriverIfEmpty(parent: any, driver: ParentDriver): void {
	if (driver.layout._offsets.size > 0) {
		driver.layout.layout_changed?.();
		return;
	}
	driversByParent.delete(parent);
	try {
		if (driver.kind === 'box' && driver.origLayout) {
			driver.origLayout.set_orientation?.(driver.layout.get_orientation());
			driver.origLayout.set_spacing?.(driver.layout.get_spacing());
			driver.origLayout.set_homogeneous?.(driver.layout.get_homogeneous());
			driver.origLayout.set_baseline_position?.(driver.layout.get_baseline_position());
		}
		if (driver.kind === 'generic') {
			driver.layout._inner = null;
		}
		if (parent.get_layout_manager?.() === driver.layout) {
			parent.set_layout_manager(driver.origLayout);
		}
	} catch {
		// parent may already be disposed
	}
}

/** Sets a named GPU translation channel `(dx, dy)` on `widget` via its parent's layout manager. */
export function setWidgetChildOffset(widget: any, channel: string, dx: number, dy = 0): void {
	const clearing = Math.abs(dx) < 0.01 && Math.abs(dy) < 0.01;
	const liveParent = widget?.get_parent?.() ?? null;
	const trackedParent = widget && typeof widget === 'object' ? (parentByChild.get(widget) ?? null) : null;
	const parent = liveParent ?? (clearing ? trackedParent : null);
	if (!parent || typeof parent.set_layout_manager !== 'function') return;

	if (trackedParent && liveParent && trackedParent !== liveParent) {
		const oldDriver = driversByParent.get(trackedParent);
		if (oldDriver && oldDriver.layout._offsets.delete(widget)) {
			cleanupDriverIfEmpty(trackedParent, oldDriver);
		}
		parentByChild.delete(widget);
	}

	const existing = driversByParent.get(parent);
	if (clearing) {
		if (!existing) {
			if (widget && typeof widget === 'object') parentByChild.delete(widget);
			return;
		}
		const channels = existing.layout._offsets.get(widget);
		if (!channels) {
			if (widget && typeof widget === 'object') parentByChild.delete(widget);
			return;
		}
		channels.delete(channel);
		if (channels.size === 0) {
			existing.layout._offsets.delete(widget);
			if (widget && typeof widget === 'object') parentByChild.delete(widget);
		}
		cleanupDriverIfEmpty(parent, existing);
		return;
	}

	const Gtk = getGI('Gtk', '4.0');
	let driver = existing;
	if (!driver) {
		const origLayout = parent.get_layout_manager?.();
		if (!origLayout) return;

		let layout: any = null;
		let kind: 'box' | 'bin' | 'generic' = 'generic';

		if (Gtk?.BoxLayout && origLayout instanceof Gtk.BoxLayout) {
			const Cls = getBoxLayoutClass();
			if (Cls) {
				layout = new Cls({
					orientation: origLayout.get_orientation(),
					spacing: origLayout.get_spacing(),
					homogeneous: origLayout.get_homogeneous(),
					baseline_position: origLayout.get_baseline_position()
				});
				const bChild = origLayout.get_baseline_child?.();
				if (typeof bChild === 'number' && bChild >= 0) {
					layout.set_baseline_child?.(bChild);
				}
				kind = 'box';
			}
		} else if (Gtk?.BinLayout && origLayout instanceof Gtk.BinLayout) {
			const Cls = getBinLayoutClass();
			if (Cls) {
				layout = new Cls();
				kind = 'bin';
			}
		} else {
			const Cls = getGenericLayoutClass();
			if (Cls) {
				layout = new Cls();
				layout._requestMode =
					typeof origLayout.get_request_mode === 'function'
						? origLayout.get_request_mode()
						: (Gtk?.SizeRequestMode?.CONSTANT_SIZE ?? 0);
				layout._inner = origLayout;
				kind = 'generic';
			}
		}

		if (!layout) return;
		driver = { parent, origLayout, layout, kind };
		driversByParent.set(parent, driver);
		parent.set_layout_manager(layout);
	}

	let channels = driver.layout._offsets.get(widget);
	if (!channels) {
		channels = new Map<string, ChildOffset>();
		driver.layout._offsets.set(widget, channels);
	}
	channels.set(channel, { dx, dy });
	if (widget && typeof widget === 'object') {
		parentByChild.set(widget, parent);
	}
	driver.layout.layout_changed?.();
}

/** Clears a named GPU translation channel on `widget`, restoring `origLayout` if unused. */
export function clearWidgetChildOffset(widget: any, channel: string): void {
	setWidgetChildOffset(widget, channel, 0, 0);
}
