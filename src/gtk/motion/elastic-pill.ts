/**
 * GPU-accelerated Elastic Squash-and-Stretch Tab Pill (`src/gtk/motion/elastic-pill.ts`).
 *
 * Uses GTK4's `Gsk.RoundedRect`, `Gsk.PathBuilder`, and `Gdk.FrameClock` with asymmetric
 * dual-springs (leading edge races ahead, trailing edge follows) so switching tabs stretches
 * the active pill like liquid mercury with zero layout thrashing and 0.0% idle CPU once settled.
 */

import { getGI } from '../runtime/gi.js';
import type { GtkElementNode } from '../renderer/nodes.js';
import {
	getRefreshRateDt,
	isReducedMotion,
	scaleSpringDt,
	stepSpring,
	type SpringPhysics,
	type SpringState
} from './index.js';

export interface ElasticTabIndicatorOptions {
	/** Reactive getter returning the currently active tab index (0-based, or -1 if none). */
	getIndex: () => number;
	/** Reactive getter returning the total number of homogeneous tab slots. */
	getCount: () => number;
	/** Corner radius in px (defaults to pill half-height). */
	radius?: number;
	/** Column gap between homogeneous slots in px (defaults to `3`). */
	gap?: number;
}

const FAST_EDGE: SpringPhysics = {
	stiffness: 460,
	damping: 26,
	posEps: 0.002,
	velEps: 0.01
};

const SLOW_EDGE: SpringPhysics = {
	stiffness: 175,
	damping: 20,
	posEps: 0.002,
	velEps: 0.01
};

let cachedIndicatorClass: any = null;

function getElasticPillWidgetClass(): any {
	if (cachedIndicatorClass) return cachedIndicatorClass;

	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');

	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.RoundedRect || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedIndicatorClass = GObject.registerClass(
		{ GTypeName: 'ShellGskElasticTabPill' },
		class extends Gtk.Widget {
			private _count = 1;
			private _activeIdx = 0;
			private _initialized = false;
			private _gap = 3;
			private _radiusOverride = 0;
			private _left: SpringState = { value: 0, velocity: 0 };
			private _right: SpringState = { value: 1, velocity: 0 };
			private _leftTarget = 0;
			private _rightTarget = 1;
			private _leftPhys: SpringPhysics = FAST_EDGE;
			private _rightPhys: SpringPhysics = FAST_EDGE;
			private _tickId = 0;
			private _lastUs = 0;

			// Pre-allocated GSK/Graphene/Gdk scratch structs reused across 180Hz snapshots
			private _rect = new Graphene.Rect();
			private _sheenRect = new Graphene.Rect();
			private _rr = new Gsk.RoundedRect();
			private _p0 = new Graphene.Point();
			private _p1 = new Graphene.Point();
			private _sp1 = new Graphene.Point();
			private _glowCol = new Gdk.RGBA({ red: 0.38, green: 0.68, blue: 0.98, alpha: 0.16 });
			private _topCol = new Gdk.RGBA({ red: 0.38, green: 0.68, blue: 0.98, alpha: 0.98 });
			private _botCol = new Gdk.RGBA({ red: 0.38, green: 0.68, blue: 0.98, alpha: 0.88 });
			private _borderCol = new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.24 });
			private _gradStops: any[] = [
				new Gsk.ColorStop({
					offset: 0,
					color: new Gdk.RGBA({ red: 0.38, green: 0.68, blue: 0.98, alpha: 0.98 })
				}),
				new Gsk.ColorStop({
					offset: 1,
					color: new Gdk.RGBA({ red: 0.38, green: 0.68, blue: 0.98, alpha: 0.88 })
				})
			];
			private _sheenStops: any[] = [
				new Gsk.ColorStop({
					offset: 0,
					color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.18 })
				}),
				new Gsk.ColorStop({
					offset: 1,
					color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0 })
				})
			];
			private _stroke: any = Gsk.Stroke ? new Gsk.Stroke(1.0) : null;
			private _lastAr = -1;
			private _lastAg = -1;
			private _lastAb = -1;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_focusable?.(false);
				this.set_hexpand?.(true);
				this.set_vexpand?.(true);
				this.add_css_class?.('shell-elastic-pill-gpu');
			}

			configure(index: number, count: number, gap = 3, radius = 0): void {
				const safeCount = Math.max(1, count);
				const safeIdx = index >= 0 && index < safeCount ? index : -1;
				this._count = safeCount;
				this._gap = gap;
				this._radiusOverride = radius;

				if (safeIdx < 0) {
					this._activeIdx = -1;
					this.queue_draw();
					return;
				}

				if (!this._initialized || isReducedMotion()) {
					this._initialized = true;
					this._activeIdx = safeIdx;
					this._left.value = safeIdx;
					this._left.velocity = 0;
					this._right.value = safeIdx + 1;
					this._right.velocity = 0;
					this._leftTarget = safeIdx;
					this._rightTarget = safeIdx + 1;
					this.queue_draw();
					return;
				}

				if (safeIdx === this._activeIdx) {
					this.queue_draw();
					return;
				}

				const goingRight = safeIdx > this._activeIdx;
				this._activeIdx = safeIdx;
				this._leftTarget = safeIdx;
				this._rightTarget = safeIdx + 1;

				if (goingRight) {
					this._rightPhys = FAST_EDGE;
					this._leftPhys = SLOW_EDGE;
				} else {
					this._leftPhys = FAST_EDGE;
					this._rightPhys = SLOW_EDGE;
				}
				this._ensureTick();
			}

			private _stopTick(): void {
				if (this._tickId !== 0) {
					const id = this._tickId;
					this._tickId = 0;
					try {
						this.remove_tick_callback(id);
					} catch {
						// ignore
					}
				}
			}

			private _ensureTick(): void {
				if (this._tickId !== 0) return;
				this._lastUs = 0;
				this._tickId = this.add_tick_callback((_w: any, clock: any) => {
					const us = clock?.get_frame_time?.() ?? 0;
					const rawDt =
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 1 / 60);
					this._lastUs = us;
					const dt = scaleSpringDt(rawDt);

					const m1 = stepSpring(this._left, this._leftTarget, dt, this._leftPhys);
					const m2 = stepSpring(this._right, this._rightTarget, dt, this._rightPhys);
					this.queue_draw();

					if (!m1 && !m2) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}

			vfunc_unmap(): void {
				this._stopTick();
				if (this._initialized && this._activeIdx >= 0) {
					this._left.value = this._leftTarget;
					this._left.velocity = 0;
					this._right.value = this._rightTarget;
					this._right.velocity = 0;
				}
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				if (this._activeIdx < 0 || this._count <= 0) return;
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 8 || ah < 8) return;

				const gap = this._gap;
				const totalGap = gap * Math.max(0, this._count - 1);
				const slotW = (aw - totalGap) / this._count;
				if (slotW <= 2) return;

				const l = Math.min(this._left.value, this._right.value - 0.35);
				const r = Math.max(this._right.value, l + 0.35);
				const stretch = Math.max(0, r - l - 1.0);
				const squash = Math.min(stretch * 2.2, Math.max(0, ah * 0.16));

				const x = l * (slotW + gap);
				const rightX = (r - 1) * (slotW + gap) + slotW;
				const pw = Math.max(8, rightX - x);
				const py = squash * 0.5;
				const ph = Math.max(8, ah - squash);
				const rad =
					this._radiusOverride > 0
						? Math.min(this._radiusOverride, pw * 0.5, ph * 0.5)
						: Math.min(ph * 0.5, pw * 0.5);

				this._rect.init(x, py, pw, ph);
				this._rr.init_from_rect(this._rect, rad);

				/* Theme-aware accent color from CSS `color` on `.shell-elastic-pill-gpu` */
				let ar = 0.38;
				let ag = 0.68;
				let ab = 0.98;
				try {
					const col = this.get_color?.();
					if (col && typeof col.red === 'number') {
						ar = col.red;
						ag = col.green;
						ab = col.blue;
					}
				} catch {
					// fallback
				}

				if (ar !== this._lastAr || ag !== this._lastAg || ab !== this._lastAb) {
					this._lastAr = ar;
					this._lastAg = ag;
					this._lastAb = ab;
					this._glowCol.red = ar;
					this._glowCol.green = ag;
					this._glowCol.blue = ab;
					this._topCol.red = ar;
					this._topCol.green = ag;
					this._topCol.blue = ab;
					this._botCol.red = ar;
					this._botCol.green = ag;
					this._botCol.blue = ab;
					this._gradStops[0].color = this._topCol;
					this._gradStops[1].color = this._botCol;
				}

				snapshot.append_outset_shadow(this._rr, this._glowCol, 0, 1, 0, 3);

				snapshot.push_rounded_clip(this._rr);
				this._p0.init(x, py);
				this._p1.init(x, py + ph);
				snapshot.append_linear_gradient(this._rect, this._p0, this._p1, this._gradStops);

				/* Subtle top inner specular sheen */
				this._sheenRect.init(x, py, pw, Math.max(1, ph * 0.5));
				this._sp1.init(x, py + ph * 0.5);
				snapshot.append_linear_gradient(this._sheenRect, this._p0, this._sp1, this._sheenStops);
				snapshot.pop();

				if (Gsk.PathBuilder && this._stroke) {
					const pb = new Gsk.PathBuilder();
					pb.add_rounded_rect(this._rr);
					snapshot.append_stroke(pb.to_path(), this._stroke, this._borderCol);
				}
			}
		}
	);

	return cachedIndicatorClass;
}

/**
 * Svelte 5 `{@attach}` helper that mounts a GPU `Gsk` Elastic Squash-and-Stretch Pill
 * behind a `Gtk.Overlay`'s tab grid (automatically setting `set_measure_overlay(grid, true)`).
 */
export function elasticTabIndicator(
	options: ElasticTabIndicatorOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const overlay: any = node?.widget ?? node;
		if (!overlay || typeof overlay.set_child !== 'function') return;

		const IndicatorClass = getElasticPillWidgetClass();
		if (!IndicatorClass) return;

		let indicator: any = overlay.__shellElasticIndicator ?? null;
		if (!indicator) {
			indicator = new IndicatorClass();
			overlay.__shellElasticIndicator = indicator;
			overlay.set_child(indicator);

			// Ensure the overlaid tab grid drives the overlay's natural layout dimensions
			let child = overlay.get_first_child?.();
			while (child) {
				if (child !== indicator && typeof overlay.set_measure_overlay === 'function') {
					overlay.set_measure_overlay(child, true);
				}
				child = child.get_next_sibling?.();
			}
		}

		const idx = options.getIndex();
		const count = options.getCount();
		indicator.configure(idx, count, options.gap ?? 3, options.radius ?? 0);

		return () => {
			// Attachment re-runs when reactive getters change; only clear on full unmount
		};
	};
}
