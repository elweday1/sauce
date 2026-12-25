/**
 * Hardware-Accelerated GTK4 Custom `GskRenderNode` Surface (`src/gtk/renderer/gsk-surface.ts`).
 *
 * Subclasses `Gtk.Widget` and overrides `vfunc_snapshot(snapshot)` using a WeakMap-backed
 * callback registry so GJS closures never form circular references with GObjects.
 */

import { getGI } from '../runtime/gi.js';
import { logGtkError } from '../runtime/log.js';

export type GskSnapshotCallback = (widget: any, snapshot: any, width: number, height: number) => void;

const snapshotCallbacks = new WeakMap<object, GskSnapshotCallback>();

let cachedCanvasClass: (new () => any) | null | undefined;

function getGskCanvasClass(): (new () => any) | null {
	if (cachedCanvasClass !== undefined) return cachedCanvasClass;

	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	if (!Gtk?.Widget || !GObject?.registerClass) {
		cachedCanvasClass = null;
		return null;
	}

	try {
		cachedCanvasClass = GObject.registerClass(
			{
				GTypeName: 'SauceGskCanvas'
			},
			class extends Gtk.Widget {
				vfunc_measure(_orientation: number, _forSize: number): [number, number, number, number] {
					return [0, 0, -1, -1];
				}

				vfunc_snapshot(snapshot: any): void {
					const cb = snapshotCallbacks.get(this);
					if (!cb || !snapshot) return;
					const w = typeof this.get_width === 'function' ? Number(this.get_width()) || 0 : 0;
					const h = typeof this.get_height === 'function' ? Number(this.get_height()) || 0 : 0;
					if (w <= 0 || h <= 0) return;
					try {
						cb(this, snapshot, w, h);
					} catch (err) {
						logGtkError('gsk-surface', 'snapshot callback error:', err);
					}
				}
			}
		);
	} catch {
		cachedCanvasClass = null;
	}

	return cachedCanvasClass ?? null;
}

/** Creates a lightweight hardware `Gtk.Widget` (`<gsk-canvas>`) or a headless mock in Node. */
export function createGskCanvasWidget(): any {
	const Ctor = getGskCanvasClass();
	if (Ctor) {
		return new Ctor();
	}
	return {
		_tag: 'gsk-canvas',
		queue_draw() {},
		get_width() {
			return 0;
		},
		get_height() {
			return 0;
		},
		get_mapped() {
			return false;
		},
		get_style_context() {
			return null;
		},
		get_color() {
			return { red: 1, green: 1, blue: 1, alpha: 1 };
		}
	};
}

/** Attaches (or clears when `null`) a GPU snapshot callback to `<gsk-canvas>`. */
export function setGskSnapshotFunc(widget: any, fn: GskSnapshotCallback | null): void {
	if (!widget || typeof widget !== 'object') return;
	if (fn === null) {
		snapshotCallbacks.delete(widget);
	} else {
		snapshotCallbacks.set(widget, fn);
		widget.queue_draw?.();
	}
}

/** Removes any bound GPU snapshot callback during widget teardown. */
export function clearGskSnapshotFunc(widget: any): void {
	if (!widget || typeof widget !== 'object') return;
	snapshotCallbacks.delete(widget);
}
