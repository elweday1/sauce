/**
 * Hardware GPU `Gsk.Path` Squircle Container Widget (`<squircle-box>`).
 *
 * Subclasses `Gtk.Box` and overrides `vfunc_snapshot` to clip children to a
 * G2 superellipse (`n = 4.5`) path via `snapshot.push_fill` (with `push_mask` fallback)
 * and optionally stroke a crisp 1px squircle border.
 */

import { getGI } from '../runtime/gi.js';
import { gskBuildSquirclePath, gskCreateStroke, gskFillSolid, gskStrokeSolid } from './gsk-draw.js';
import type { GtkWidgetLike } from './types.js';

let cachedSquircleBoxClass: (new () => any) | null | undefined;
let cachedBorderStroke: any = null;

function getSquircleBoxClass(): (new () => any) | null {
	if (cachedSquircleBoxClass !== undefined) return cachedSquircleBoxClass;

	const Gtk = getGI('Gtk', '4.0');
	const GObject = getGI('GObject', '2.0');
	if (!Gtk?.Box || !GObject?.registerClass) {
		cachedSquircleBoxClass = null;
		return null;
	}

	try {
		cachedSquircleBoxClass = GObject.registerClass(
			{
				GTypeName: 'SauceSquircleBox'
			},
			class extends Gtk.Box {
				_squircleRadius = 16;
				_squircleBorderAlpha = 0;
				_squirclePath: any = null;
				_borderPath: any = null;
				_cacheW = -1;
				_cacheH = -1;
				_cacheR = -1;

				set_squircle_radius(val: any): void {
					const next = Math.max(0, Number(val) || 0);
					if (this._squircleRadius === next) return;
					this._squircleRadius = next;
					this._squirclePath = null;
					this._borderPath = null;
					this.queue_draw?.();
				}

				set_squircle_border_alpha(val: any): void {
					const num = Number(val);
					const next = Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
					if (this._squircleBorderAlpha === next) return;
					this._squircleBorderAlpha = next;
					this.queue_draw?.();
				}

				vfunc_snapshot(snapshot: any): void {
					const w = typeof this.get_width === 'function' ? Number(this.get_width()) || 0 : 0;
					const h = typeof this.get_height === 'function' ? Number(this.get_height()) || 0 : 0;
					if (w <= 0 || h <= 0) {
						return;
					}
					const r = Number(this._squircleRadius) || 0;
					const Gsk = getGI('Gsk', '4.0');
					const canPushFill = Boolean(snapshot?.push_fill && Gsk?.FillRule?.WINDING !== undefined);
					const canPushMask = Boolean(snapshot?.push_mask && Gsk?.MaskMode?.ALPHA !== undefined);
					if (w <= 2 || h <= 2 || r <= 0 || !snapshot?.pop || (!canPushFill && !canPushMask)) {
						super.vfunc_snapshot(snapshot);
						return;
					}

					const clampedR = Math.min(r, Math.min(w, h) * 0.5);
					if (
						!this._squirclePath ||
						this._cacheW !== w ||
						this._cacheH !== h ||
						this._cacheR !== clampedR
					) {
						this._squirclePath = gskBuildSquirclePath(0, 0, w, h, clampedR, 4.5);
						this._borderPath = gskBuildSquirclePath(
							0.5,
							0.5,
							w - 1,
							h - 1,
							Math.max(0, clampedR - 0.5),
							4.5
						);
						this._cacheW = w;
						this._cacheH = h;
						this._cacheR = clampedR;
					}

					const path = this._squirclePath;
					if (!path) {
						super.vfunc_snapshot(snapshot);
						return;
					}

					if (canPushFill) {
						snapshot.push_fill(path, Gsk.FillRule.WINDING);
						super.vfunc_snapshot(snapshot);
						snapshot.pop();
					} else {
						snapshot.push_mask(Gsk.MaskMode.ALPHA);
						gskFillSolid(snapshot, path, [1, 1, 1], 1);
						snapshot.pop();
						super.vfunc_snapshot(snapshot);
						snapshot.pop();
					}

					const borderAlpha = Number(this._squircleBorderAlpha ?? 0);
					if (borderAlpha > 0 && this._borderPath) {
						cachedBorderStroke ??= gskCreateStroke(1);
						if (cachedBorderStroke) {
							gskStrokeSolid(snapshot, this._borderPath, cachedBorderStroke, [1, 1, 1], borderAlpha);
						}
					}
				}
			}
		);
	} catch {
		cachedSquircleBoxClass = null;
	}

	return cachedSquircleBoxClass ?? null;
}

/** Handles custom `<squircle-box>` attributes before falling back to GTK box props. */
export function setSquircleBoxProp(widget: GtkWidgetLike, rawKey: string, value: any): boolean {
	if (!widget) return false;
	if (rawKey === 'squircle-radius' || rawKey === 'squircleRadius' || rawKey === 'squircle_radius') {
		if (typeof widget.set_squircle_radius === 'function') {
			widget.set_squircle_radius(value);
		} else {
			widget._squircleRadius = Math.max(0, Number(value) || 0);
		}
		return true;
	}
	if (
		rawKey === 'squircle-border-alpha' ||
		rawKey === 'squircleBorderAlpha' ||
		rawKey === 'squircle_border_alpha'
	) {
		const num = Number(value);
		const next = Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
		if (typeof widget.set_squircle_border_alpha === 'function') {
			widget.set_squircle_border_alpha(next);
		} else {
			widget._squircleBorderAlpha = next;
		}
		return true;
	}
	return false;
}

/** Creates a hardware `<squircle-box>` widget or a headless mock in Node tests. */
export function createSquircleBoxWidget(): any {
	const Ctor = getSquircleBoxClass();
	if (Ctor) {
		return new Ctor();
	}
	const children: any[] = [];
	return {
		_tag: 'squircle-box',
		_squircleRadius: 16,
		_squircleBorderAlpha: 0,
		children,
		set_squircle_radius(val: any) {
			this._squircleRadius = Math.max(0, Number(val) || 0);
		},
		set_squircle_border_alpha(val: any) {
			const num = Number(val);
			this._squircleBorderAlpha = Number.isFinite(num) ? Math.max(0, Math.min(1, num)) : 0;
		},
		queue_draw() {},
		insert_child_after(child: any) {
			if (!children.includes(child)) children.push(child);
		},
		append(child: any) {
			if (!children.includes(child)) children.push(child);
		},
		remove(child: any) {
			const idx = children.indexOf(child);
			if (idx >= 0) children.splice(idx, 1);
		},
		get_first_child() {
			return children[0] ?? null;
		}
	};
}
