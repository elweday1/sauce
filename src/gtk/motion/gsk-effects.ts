/**
 * Shared Pure-GPU GTK 4.22 `Gsk` Morph & Effect Primitives (`src/gtk/motion/gsk-effects.ts`).
 *
 * Every primitive in this module:
 * - Renders directly on GTK4's Vulkan/NGL scene graph via `Gtk.Widget.vfunc_snapshot(Gsk)`
 *   or `Gtk.Fixed.set_child_transform(Gsk.Transform)` — ZERO per-frame `CssProvider` reloads!
 * - Locks to `Gdk.FrameClock` VSync and drops to 0.0% idle CPU once all springs settle.
 * - Reads live theme colors from `widget.get_color()` and honors `isReducedMotion()`.
 * - Safely no-ops in headless/Node unit tests when GTK/Gsk GI namespaces are absent.
 */

import { getGI } from '../runtime/gi.js';
import { SignalScope } from '../runtime/signal-scope.js';
import type { GtkElementNode } from '../renderer/nodes.js';
import {
	getRefreshRateDt,
	isReducedMotion,
	scaleSpringDt,
	stepSpring,
	type SpringPhysics,
	type SpringState
} from './index.js';

const FAST_EDGE: SpringPhysics = { stiffness: 460, damping: 27, posEps: 0.25, velEps: 1.5 };
const SLOW_EDGE: SpringPhysics = { stiffness: 175, damping: 21, posEps: 0.25, velEps: 1.5 };
const SMOOTH_SPRING: SpringPhysics = { stiffness: 280, damping: 24, posEps: 0.004, velEps: 0.03 };
const LIQUID_BAR_SPRING: SpringPhysics = { stiffness: 320, damping: 24, posEps: 0.002, velEps: 0.015 };

function readThemeRgb(widget: any, fallback: [number, number, number] = [0.35, 0.68, 0.98]): [number, number, number] {
	try {
		const c = widget?.get_color?.();
		if (c && typeof c.red === 'number') {
			return [c.red, c.green, c.blue];
		}
	} catch {
		// fallback
	}
	return fallback;
}

/* ============================================================================
 * 1. Elastic Bounds Indicator (variable-width items — e.g. Workspaces Bar)
 * ============================================================================ */

export interface ElasticBoundsIndicatorOptions {
	/** Reactive getter returning the active child key (or `null` if none). */
	getActiveKey: () => string | null;
	/** Map from item key -> child GTK widget inside the overlaid row. */
	getItemWidget: (key: string) => any;
	/** Corner radius in px (default: half-height pill). */
	radius?: number;
}

let cachedBoundsIndicatorClass: any = null;

function getElasticBoundsClass(): any {
	if (cachedBoundsIndicatorClass) return cachedBoundsIndicatorClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.RoundedRect || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedBoundsIndicatorClass = GObject.registerClass(
		{ GTypeName: 'ShellGskElasticBoundsPill' },
		class extends Gtk.Widget {
			private _initialized = false;
			private _visible = false;
			private _radius = 0;
			private _left: SpringState = { value: 0, velocity: 0 };
			private _right: SpringState = { value: 0, velocity: 0 };
			private _leftTarget = 0;
			private _rightTarget = 0;
			private _leftPhys: SpringPhysics = FAST_EDGE;
			private _rightPhys: SpringPhysics = FAST_EDGE;
			private _tickId = 0;
			private _lastUs = 0;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_focusable?.(false);
				this.set_hexpand?.(true);
				this.set_vexpand?.(true);
				this.add_css_class?.('shell-elastic-pill-gpu');
			}

			setBoundsTarget(x: number, w: number, radius = 0): void {
				this._radius = radius;
				if (w <= 2) {
					this._visible = false;
					this.queue_draw();
					return;
				}
				this._visible = true;
				const nx0 = x;
				const nx1 = x + w;
				if (!this._initialized || isReducedMotion()) {
					this._initialized = true;
					this._left.value = nx0;
					this._left.velocity = 0;
					this._right.value = nx1;
					this._right.velocity = 0;
					this._leftTarget = nx0;
					this._rightTarget = nx1;
					this.queue_draw();
					return;
				}
				const prevCenter = (this._leftTarget + this._rightTarget) * 0.5;
				const nextCenter = (nx0 + nx1) * 0.5;
				if (Math.abs(nx0 - this._leftTarget) < 0.5 && Math.abs(nx1 - this._rightTarget) < 0.5) {
					return;
				}
				const goingRight = nextCenter >= prevCenter;
				this._leftTarget = nx0;
				this._rightTarget = nx1;
				if (goingRight) {
					this._rightPhys = FAST_EDGE;
					this._leftPhys = SLOW_EDGE;
				} else {
					this._leftPhys = FAST_EDGE;
					this._rightPhys = SLOW_EDGE;
				}
				this._ensureTick();
			}

			hideIndicator(): void {
				this._visible = false;
				this.queue_draw();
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
					const dt = scaleSpringDt(
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 0.016)
					);
					this._lastUs = us;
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
				if (this._initialized) {
					this._left.value = this._leftTarget;
					this._left.velocity = 0;
					this._right.value = this._rightTarget;
					this._right.velocity = 0;
				}
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				if (!this._visible) return;
				const ah = this.get_height();
				if (ah < 6) return;
				const x0 = Math.min(this._left.value, this._right.value - 8);
				const x1 = Math.max(this._right.value, x0 + 8);
				const pw = x1 - x0;
				const targetW = Math.max(8, this._rightTarget - this._leftTarget);
				const stretchRatio = Math.max(0, (pw - targetW) / Math.max(24, targetW));
				const squash = Math.min(stretchRatio * 3.2, ah * 0.14);
				const py = squash * 0.5;
				const ph = Math.max(8, ah - squash);
				const rad =
					this._radius > 0
						? Math.min(this._radius, pw * 0.5, ph * 0.5)
						: Math.min(ph * 0.5, pw * 0.5);

				const rect = new Graphene.Rect();
				rect.init(x0, py, pw, ph);
				const rr = new Gsk.RoundedRect();
				rr.init_from_rect(rect, rad);
				const [ar, ag, ab] = readThemeRgb(this);

				snapshot.append_outset_shadow(rr, new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.3 }), 0, 1, 0, 8);
				snapshot.push_rounded_clip(rr);
				const p0 = new Graphene.Point();
				p0.init(x0, py);
				const p1 = new Graphene.Point();
				p1.init(x0, py + ph);
				snapshot.append_linear_gradient(rect, p0, p1, [
					new Gsk.ColorStop({ offset: 0, color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.34 }) }),
					new Gsk.ColorStop({ offset: 1, color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.18 }) })
				]);
				snapshot.pop();

				if (Gsk.PathBuilder && Gsk.Stroke) {
					const pb = new Gsk.PathBuilder();
					pb.add_rounded_rect(rr);
					snapshot.append_stroke(
						pb.to_path(),
						new Gsk.Stroke(1.2),
						new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.62 })
					);
				}
			}
		}
	);
	return cachedBoundsIndicatorClass;
}

export function elasticBoundsIndicator(
	options: ElasticBoundsIndicatorOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const overlay: any = node?.widget ?? node;
		if (!overlay || typeof overlay.set_child !== 'function') return;
		const Cls = getElasticBoundsClass();
		if (!Cls) return;

		let indicator: any = overlay.__shellElasticBounds ?? null;
		if (!indicator) {
			indicator = new Cls();
			overlay.__shellElasticBounds = indicator;
			overlay.set_child(indicator);
			let child = overlay.get_first_child?.();
			while (child) {
				if (child !== indicator && typeof overlay.set_measure_overlay === 'function') {
					overlay.set_measure_overlay(child, true);
				}
				child = child.get_next_sibling?.();
			}
		}

		const activeKey = options.getActiveKey();
		if (!activeKey) {
			indicator.hideIndicator();
			return;
		}
		const syncBounds = () => {
			const target = options.getItemWidget(activeKey);
			if (!target || typeof target.compute_bounds !== 'function') {
				indicator.hideIndicator();
				return;
			}
			try {
				const res = target.compute_bounds(overlay);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const bounds = Array.isArray(res) ? res[1] : null;
				if (ok && bounds) {
					const bx = Number(bounds.origin?.x ?? bounds.get_x?.() ?? 0);
					const bw = Number(bounds.size?.width ?? bounds.get_width?.() ?? 0);
					if (bw > 2) {
						indicator.setBoundsTarget(bx, bw, options.radius ?? 0);
					}
				}
			} catch {
				// ignore
			}
		};

		syncBounds();
		// Re-sync one tick later in case newly mounted workspace pill just finished allocation
		if (typeof overlay.add_tick_callback === 'function') {
			const GLib = getGI('GLib', '2.0');
			overlay.add_tick_callback(() => {
				syncBounds();
				return GLib?.SOURCE_REMOVE ?? false;
			});
		}
	};
}

/* ============================================================================
 * 2. Specular Glass Spotlight (Cursor-Tracking Fluent/Tahoe Highlight)
 * ============================================================================ */

export interface SpecularSpotlightOptions {
	/** Spotlight radius in logical px (default `150`). */
	radius?: number;
	/** Peak opacity (default `0.15`). */
	intensity?: number;
}

let cachedSpotlightClass: any = null;

function getSpotlightClass(): any {
	if (cachedSpotlightClass) return cachedSpotlightClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.ColorStop || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedSpotlightClass = GObject.registerClass(
		{ GTypeName: 'ShellGskSpecularSpotlight' },
		class extends Gtk.Widget {
			private _x: SpringState = { value: 0, velocity: 0 };
			private _y: SpringState = { value: 0, velocity: 0 };
			private _alpha: SpringState = { value: 0, velocity: 0 };
			private _tx = 0;
			private _ty = 0;
			private _tAlpha = 0;
			private _radius = 150;
			private _intensity = 0.15;
			private _tickId = 0;
			private _lastUs = 0;
			private _hasPos = false;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_focusable?.(false);
				this.set_hexpand?.(true);
				this.set_vexpand?.(true);
				this.add_css_class?.('shell-specular-spotlight-gpu');
			}

			configure(radius: number, intensity: number): void {
				this._radius = radius;
				this._intensity = intensity;
			}

			moveTo(x: number, y: number): void {
				if (isReducedMotion()) return;
				this._tx = x;
				this._ty = y;
				if (!this._hasPos) {
					this._hasPos = true;
					this._x.value = x;
					this._y.value = y;
				}
				this._tAlpha = 1;
				this._ensureTick();
			}

			fadeOut(): void {
				this._tAlpha = 0;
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
					const dt = scaleSpringDt(
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 0.016)
					);
					this._lastUs = us;
					const m1 = stepSpring(this._x, this._tx, dt, SMOOTH_SPRING);
					const m2 = stepSpring(this._y, this._ty, dt, SMOOTH_SPRING);
					const m3 = stepSpring(this._alpha, this._tAlpha, dt, SMOOTH_SPRING);
					this.queue_draw();
					if (!m1 && !m2 && !m3) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}

			vfunc_unmap(): void {
				this._stopTick();
				this._alpha.value = 0;
				this._tAlpha = 0;
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				const a = this._alpha.value;
				if (a < 0.005) return;
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 10 || ah < 10) return;

				const [ar, ag, ab] = readThemeRgb(this);
				const rect = new Graphene.Rect();
				rect.init(0, 0, aw, ah);
				const center = new Graphene.Point();
				center.init(this._x.value, this._y.value);

				snapshot.append_radial_gradient(rect, center, this._radius, this._radius, 0, 1, [
					new Gsk.ColorStop({
						offset: 0,
						color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: this._intensity * a })
					}),
					new Gsk.ColorStop({
						offset: 0.45,
						color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: this._intensity * 0.35 * a })
					}),
					new Gsk.ColorStop({
						offset: 1,
						color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0 })
					})
				]);
			}
		}
	);
	return cachedSpotlightClass;
}

export function specularSpotlight(
	options: SpecularSpotlightOptions = {}
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const overlay: any = node?.widget ?? node;
		const Gtk = getGI('Gtk', '4.0');
		if (!overlay || typeof overlay.add_overlay !== 'function' || !Gtk?.EventControllerMotion) return;
		const Cls = getSpotlightClass();
		if (!Cls) return;

		const spot = new Cls();
		spot.configure(options.radius ?? 155, options.intensity ?? 0.14);
		overlay.add_overlay(spot);
		overlay.set_measure_overlay?.(spot, false);

		const scope = new SignalScope();
		const motion = new Gtk.EventControllerMotion();
		scope.connect(motion, 'enter', (_m: any, x: number, y: number) => spot.moveTo(x, y));
		scope.connect(motion, 'motion', (_m: any, x: number, y: number) => spot.moveTo(x, y));
		scope.connect(motion, 'leave', () => spot.fadeOut());
		overlay.add_controller(motion);
		scope.add(() => overlay.remove_controller?.(motion));
		scope.add(() => {
			try {
				if (typeof spot.get_parent !== 'function' || spot.get_parent() === overlay) {
					overlay.remove_overlay?.(spot);
				}
			} catch {
				// ignore
			}
		});
		return () => scope.dispose();
	};
}

/* ============================================================================
 * 3. Liquid Spring GPU Meter Bar (for OSD Volume / Brightness / Mic)
 * ============================================================================ */

export interface LiquidMeterOptions {
	getFraction: () => number;
	getDanger?: () => boolean;
	getOverdriveRatio?: () => number | null;
}

let cachedLiquidMeterClass: any = null;

function getLiquidMeterClass(): any {
	if (cachedLiquidMeterClass) return cachedLiquidMeterClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.RoundedRect || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedLiquidMeterClass = GObject.registerClass(
		{ GTypeName: 'ShellGskLiquidMeter' },
		class extends Gtk.Widget {
			private _frac: SpringState = { value: 0, velocity: 0 };
			private _glow: SpringState = { value: 0, velocity: 0 };
			private _target = 0;
			private _glowTarget = 0;
			private _danger = false;
			private _overdriveRatio: number | null = null;
			private _initialized = false;
			private _tickId = 0;
			private _lastUs = 0;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_hexpand?.(true);
				this.set_size_request?.(-1, 14);
				this.add_css_class?.('shell-liquid-meter-gpu');
			}

			update(fraction: number, danger: boolean, overdriveRatio: number | null): void {
				const clamped = Math.max(0, Math.min(1, fraction));
				this._danger = danger;
				this._overdriveRatio = overdriveRatio;
				if (!this._initialized || isReducedMotion()) {
					this._initialized = true;
					this._frac.value = clamped;
					this._frac.velocity = 0;
					this._target = clamped;
					this._glow.value = clamped >= 0.99 || clamped <= 0.01 ? 1 : 0.25;
					this._glowTarget = this._glow.value;
					this.queue_draw();
					return;
				}
				this._target = clamped;
				this._glowTarget = clamped >= 0.99 || clamped <= 0.01 || danger ? 1.0 : 0.3;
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
					const dt = scaleSpringDt(
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 0.016)
					);
					this._lastUs = us;
					const m1 = stepSpring(this._frac, this._target, dt, LIQUID_BAR_SPRING);
					const m2 = stepSpring(this._glow, this._glowTarget, dt, SMOOTH_SPRING);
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
				if (this._initialized) {
					this._frac.value = this._target;
					this._frac.velocity = 0;
					this._glow.value = this._glowTarget;
					this._glow.velocity = 0;
				}
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 12 || ah < 6) return;

				const velSquash = Math.min(2.2, Math.abs(this._frac.velocity) * 0.45);
				const barH = Math.max(6, Math.min(8, ah - 4) - velSquash * 0.4);
				const by = (ah - barH) * 0.5;
				const rad = barH * 0.5;

				/* Recessed track */
				const trackRect = new Graphene.Rect();
				trackRect.init(0, by, aw, barH);
				const trackRR = new Gsk.RoundedRect();
				trackRR.init_from_rect(trackRect, rad);
				snapshot.push_rounded_clip(trackRR);
				snapshot.append_color(new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.14 }), trackRect);
				snapshot.pop();

				/* Liquid spring fill */
				const f = Math.max(0, Math.min(1, this._frac.value));
				const fw = f > 0.005 ? Math.max(barH, aw * f) : 0;
				const [ar, ag, ab] = this._danger
					? [0.96, 0.32, 0.42]
					: readThemeRgb(this, [0.35, 0.68, 0.98]);

				if (fw > 0.5) {
					const fillRect = new Graphene.Rect();
					fillRect.init(0, by, fw, barH);
					const fillRR = new Gsk.RoundedRect();
					fillRR.init_from_rect(fillRect, rad);

					const glowA = 0.25 + this._glow.value * 0.45;
					snapshot.append_outset_shadow(
						fillRR,
						new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: glowA }),
						0,
						0,
						1,
						7
					);
					snapshot.push_rounded_clip(fillRR);
					const p0 = new Graphene.Point();
					p0.init(0, by);
					const p1 = new Graphene.Point();
					p1.init(fw, by);
					snapshot.append_linear_gradient(fillRect, p0, p1, [
						new Gsk.ColorStop({ offset: 0, color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.88 }) }),
						new Gsk.ColorStop({
							offset: 1,
							color: new Gdk.RGBA({
								red: Math.min(1, ar + 0.18),
								green: Math.min(1, ag + 0.18),
								blue: Math.min(1, ab + 0.18),
								alpha: 1
							})
						})
					]);
					snapshot.pop();
				}

				/* Optional 100% overdrive notch */
				if (this._overdriveRatio !== null && this._overdriveRatio > 0 && this._overdriveRatio < 1) {
					const nx = aw * this._overdriveRatio - 1;
					const nr = new Graphene.Rect();
					nr.init(nx, by - 1, 2, barH + 2);
					snapshot.append_color(new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.55 }), nr);
				}
			}
		}
	);
	return cachedLiquidMeterClass;
}

export function liquidMeterBar(
	options: LiquidMeterOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const box: any = node?.widget ?? node;
		if (!box || typeof box.append !== 'function') return;
		const Cls = getLiquidMeterClass();
		if (!Cls) return;

		let meter: any = box.__shellLiquidMeter ?? null;
		if (!meter) {
			meter = new Cls();
			box.__shellLiquidMeter = meter;
			box.append(meter);
		}
		meter.update(
			options.getFraction(),
			Boolean(options.getDanger?.()),
			options.getOverdriveRatio?.() ?? null
		);
	};
}

/* ============================================================================
 * 4. GPU Wavy Seekbar + Frosted Ambient Glow (for Live Activity Media)
 * ============================================================================ */

export interface WavySeekbarOptions {
	getProgress: () => number;
	getPlaying: () => boolean;
	onSeek?: (fraction: number) => void;
}

let cachedWavyClass: any = null;

function getWavySeekbarClass(): any {
	if (cachedWavyClass) return cachedWavyClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.PathBuilder || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedWavyClass = GObject.registerClass(
		{ GTypeName: 'ShellGskWavySeekbar' },
		class extends Gtk.Widget {
			private _prog: SpringState = { value: 0, velocity: 0 };
			private _amp: SpringState = { value: 0, velocity: 0 };
			private _progTarget = 0;
			private _ampTarget = 0;
			private _playing = false;
			private _phase = 0;
			private _tickId = 0;
			private _lastUs = 0;
			private _onSeek: ((f: number) => void) | null = null;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_hexpand?.(true);
				this.set_size_request?.(-1, 22);
				this.add_css_class?.('shell-wavy-seekbar-gpu');

				if (Gtk.GestureClick) {
					const click = new Gtk.GestureClick();
					click.connect('pressed', (_g: any, _n: number, x: number) => {
						const w = this.get_width();
						if (w > 12 && this._onSeek) {
							const f = Math.max(0, Math.min(1, (x - 6) / (w - 12)));
							this._progTarget = f;
							this._ensureTick();
							this._onSeek(f);
						}
					});
					this.add_controller(click);
				}
			}

			update(progress: number, playing: boolean, onSeek?: (f: number) => void): void {
				this._onSeek = onSeek ?? null;
				const p = Math.max(0, Math.min(1, progress));
				const reduced = isReducedMotion();
				this._playing = playing && !reduced;
				this._progTarget = p;
				this._ampTarget = this._playing ? 4.2 : 0;
				if (reduced) {
					this._prog.value = p;
					this._amp.value = 0;
					this.queue_draw();
					return;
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
					const dt = scaleSpringDt(
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 0.016)
					);
					this._lastUs = us;
					if (this._playing) this._phase += dt * 4.4;
					const m1 = stepSpring(this._prog, this._progTarget, dt, LIQUID_BAR_SPRING);
					const m2 = stepSpring(this._amp, this._ampTarget, dt, SMOOTH_SPRING);
					this.queue_draw();
					if (!this._playing && !m1 && !m2) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}

			vfunc_unmap(): void {
				this._stopTick();
				this._prog.value = this._progTarget;
				this._prog.velocity = 0;
				this._amp.value = this._ampTarget;
				this._amp.velocity = 0;
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 20 || ah < 10) return;

				const pad = 6;
				const barY = ah * 0.5;
				const x0 = pad;
				const x1 = aw - pad;
				const splitX = x0 + (x1 - x0) * Math.max(0.01, Math.min(0.99, this._prog.value));
				const [ar, ag, ab] = readThemeRgb(this);

				/* Remaining flat track */
				if (splitX + 5 < x1) {
					const restPB = new Gsk.PathBuilder();
					restPB.move_to(splitX + 5, barY);
					restPB.line_to(x1, barY);
					const restStroke = new Gsk.Stroke(2.6);
					restStroke.set_line_cap(Gsk.LineCap.ROUND);
					snapshot.append_stroke(
						restPB.to_path(),
						restStroke,
						new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.22 })
					);
				}

				/* Active wavy path */
				const amp = this._amp.value;
				const wavePB = new Gsk.PathBuilder();
				const steps = Math.max(6, Math.floor((splitX - x0) / 5));
				for (let i = 0; i <= steps; i++) {
					const t = i / steps;
					const x = x0 + (splitX - x0) * t;
					const env = Math.sin(t * Math.PI);
					const y = barY + Math.sin(x * 0.16 - this._phase) * amp * Math.min(1, env * 2.4);
					if (i === 0) wavePB.move_to(x, y);
					else wavePB.line_to(x, y);
				}
				const waveStroke = new Gsk.Stroke(3.0);
				waveStroke.set_line_cap(Gsk.LineCap.ROUND);
				waveStroke.set_line_join(Gsk.LineJoin.ROUND);
				snapshot.append_stroke(
					wavePB.to_path(),
					waveStroke,
					new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.96 })
				);

				/* Vertical pill thumb */
				const thumbRect = new Graphene.Rect();
				thumbRect.init(splitX - 2.5, barY - 7, 5, 14);
				const thumbRR = new Gsk.RoundedRect();
				thumbRR.init_from_rect(thumbRect, 2.5);
				snapshot.push_rounded_clip(thumbRR);
				snapshot.append_color(new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.96 }), thumbRect);
				snapshot.pop();
			}
		}
	);
	return cachedWavyClass;
}

export function wavySeekbar(
	options: WavySeekbarOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const box: any = node?.widget ?? node;
		if (!box || typeof box.append !== 'function') return;
		const Cls = getWavySeekbarClass();
		if (!Cls) return;
		let w: any = box.__shellWavySeekbar ?? null;
		if (!w) {
			w = new Cls();
			box.__shellWavySeekbar = w;
			box.append(w);
		}
		w.update(options.getProgress(), options.getPlaying(), options.onSeek);
	};
}

/* ============================================================================
 * 5. Reactive Lock/Greeter GPU Aura & Keystroke Ripple Backdrop
 * ============================================================================ */

export interface ReactiveAuraOptions {
	/** Monotonic counter incremented on every password keystroke. */
	getKeystrokeSeq: () => number;
	/** Monotonic counter incremented on authentication error. */
	getErrorSeq: () => number;
	/** True while unlocking / authenticated. */
	getUnlocking: () => boolean;
	/** True when display is asleep (DPMS off) — guarantees 0 Hz wakeup. */
	getPaused?: () => boolean;
}

interface RippleWave {
	age: number;
	duration: number;
	tone: 'accent' | 'error' | 'unlock';
}

let cachedAuraClass: any = null;

function getReactiveAuraClass(): any {
	if (cachedAuraClass) return cachedAuraClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.PathBuilder || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedAuraClass = GObject.registerClass(
		{ GTypeName: 'ShellGskReactiveAura' },
		class extends Gtk.Widget {
			private _ripples: RippleWave[] = [];
			private _lastKeySeq = -1;
			private _lastErrSeq = -1;
			private _wasUnlocking = false;
			private _paused = false;
			private _tickId = 0;
			private _lastUs = 0;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_focusable?.(false);
				this.set_hexpand?.(true);
				this.set_vexpand?.(true);
				this.add_css_class?.('shell-reactive-aura-gpu');
			}

			sync(keySeq: number, errSeq: number, unlocking: boolean, paused: boolean): void {
				this._paused = paused;
				if (paused || isReducedMotion()) {
					this._ripples = [];
					this._stopTick();
					this.queue_draw();
					return;
				}
				if (this._lastKeySeq >= 0 && keySeq !== this._lastKeySeq) {
					this._spawn('accent', 0.65);
				}
				this._lastKeySeq = keySeq;

				if (this._lastErrSeq >= 0 && errSeq !== this._lastErrSeq) {
					this._spawn('error', 0.85);
				}
				this._lastErrSeq = errSeq;

				if (unlocking && !this._wasUnlocking) {
					this._spawn('unlock', 0.9);
				}
				this._wasUnlocking = unlocking;
			}

			private _spawn(tone: RippleWave['tone'], duration: number): void {
				if (this._ripples.length >= 6) this._ripples.shift();
				this._ripples.push({ age: 0, duration, tone });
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
				if (this._tickId !== 0 || this._paused) return;
				this._lastUs = 0;
				this._tickId = this.add_tick_callback((_w: any, clock: any) => {
					if (this._paused) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
					const us = clock?.get_frame_time?.() ?? 0;
					const dt =
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 0.016);
					this._lastUs = us;

					for (let i = this._ripples.length - 1; i >= 0; i--) {
						this._ripples[i].age += dt;
						if (this._ripples[i].age >= this._ripples[i].duration) {
							this._ripples.splice(i, 1);
						}
					}
					this.queue_draw();
					if (this._ripples.length === 0) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}

			vfunc_unmap(): void {
				this._stopTick();
				this._ripples = [];
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				if (this._ripples.length === 0) return;
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 20 || ah < 20) return;

				const cx = aw * 0.5;
				const cy = ah * 0.56;
				const maxR = Math.hypot(aw, ah) * 0.45;
				const [ar, ag, ab] = readThemeRgb(this, [0.35, 0.68, 0.98]);
				const fullRect = new Graphene.Rect();
				fullRect.init(0, 0, aw, ah);
				const center = new Graphene.Point();
				center.init(cx, cy);

				for (const rip of this._ripples) {
					const t = Math.min(1, rip.age / rip.duration);
					const eased = 1 - Math.pow(1 - t, 3);
					const fade = Math.pow(1 - t, 1.8);
					const [cr, cg, cb] =
						rip.tone === 'error'
							? [0.97, 0.3, 0.4]
							: rip.tone === 'unlock'
								? [0.25, 0.88, 0.65]
								: [ar, ag, ab];

					const r = 60 + eased * (rip.tone === 'accent' ? maxR * 0.55 : maxR);
					const peakA = (rip.tone === 'accent' ? 0.16 : 0.3) * fade;
					snapshot.append_radial_gradient(fullRect, center, r, r, 0, 1, [
						new Gsk.ColorStop({ offset: 0.72, color: new Gdk.RGBA({ red: cr, green: cg, blue: cb, alpha: 0 }) }),
						new Gsk.ColorStop({ offset: 0.9, color: new Gdk.RGBA({ red: cr, green: cg, blue: cb, alpha: peakA }) }),
						new Gsk.ColorStop({ offset: 1.0, color: new Gdk.RGBA({ red: cr, green: cg, blue: cb, alpha: 0 }) })
					]);
				}
			}
		}
	);
	return cachedAuraClass;
}

export function reactiveAuraBackdrop(
	options: ReactiveAuraOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const overlay: any = node?.widget ?? node;
		if (!overlay || typeof overlay.add_overlay !== 'function') return;
		const Cls = getReactiveAuraClass();
		if (!Cls) return;

		let aura: any = overlay.__shellReactiveAura ?? null;
		if (!aura) {
			aura = new Cls();
			overlay.__shellReactiveAura = aura;
			overlay.add_overlay(aura);
			overlay.set_measure_overlay?.(aura, false);
		}
		aura.sync(
			options.getKeystrokeSeq(),
			options.getErrorSeq(),
			options.getUnlocking(),
			Boolean(options.getPaused?.())
		);
	};
}

/* ============================================================================
 * 6. Concave Dynamic Island Iridescent Rim Backdrop (for Live Activity Panel)
 * ============================================================================ */

let cachedIslandRimClass: any = null;

function getIslandRimClass(): any {
	if (cachedIslandRimClass) return cachedIslandRimClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	const GLib = getGI('GLib', '2.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.PathBuilder || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedIslandRimClass = GObject.registerClass(
		{ GTypeName: 'ShellGskIslandRim' },
		class extends Gtk.Widget {
			private _angle = 0;
			private _tickId = 0;
			private _lastUs = 0;
			private _active = false;

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_focusable?.(false);
				this.set_hexpand?.(true);
				this.set_vexpand?.(true);
				this.add_css_class?.('shell-island-rim-gpu');
			}

			setActive(active: boolean): void {
				this._active = active && !isReducedMotion();
				if (this._active) this._ensureTick();
				else this._stopTick();
				this.queue_draw();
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
					if (!this._active) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
					const us = clock?.get_frame_time?.() ?? 0;
					const dt =
						this._lastUs > 0 && us > this._lastUs
							? Math.min(0.04, (us - this._lastUs) / 1_000_000)
							: getRefreshRateDt(clock, us, 0.016);
					this._lastUs = us;
					this._angle = (this._angle + dt * 36) % 360;
					this.queue_draw();
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}

			vfunc_unmap(): void {
				this._stopTick();
				super.vfunc_unmap();
			}

			vfunc_snapshot(snapshot: any): void {
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 20 || ah < 20) return;
				const [ar, ag, ab] = readThemeRgb(this);
				const rect = new Graphene.Rect();
				rect.init(1, 1, aw - 2, ah - 2);
				const rr = new Gsk.RoundedRect();
				rr.init_from_rect(rect, Math.min(20, ah * 0.5));
				const pb = new Gsk.PathBuilder();
				pb.add_rounded_rect(rr);
				const stroke = new Gsk.Stroke(1.5);
				snapshot.push_stroke(pb.to_path(), stroke);
				const center = new Graphene.Point();
				center.init(aw * 0.5, ah * 0.5);
				snapshot.append_conic_gradient(rect, center, this._angle, [
					new Gsk.ColorStop({ offset: 0, color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.72 }) }),
					new Gsk.ColorStop({ offset: 0.3, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.12 }) }),
					new Gsk.ColorStop({
						offset: 0.55,
						color: new Gdk.RGBA({ red: Math.min(1, ar * 0.6 + 0.4), green: ag * 0.7, blue: Math.min(1, ab + 0.2), alpha: 0.62 })
					}),
					new Gsk.ColorStop({ offset: 0.8, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0.08 }) }),
					new Gsk.ColorStop({ offset: 1, color: new Gdk.RGBA({ red: ar, green: ag, blue: ab, alpha: 0.72 }) })
				]);
				snapshot.pop();
			}
		}
	);
	return cachedIslandRimClass;
}

export function islandIridescentRim(
	getActive: () => boolean
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const overlay: any = node?.widget ?? node;
		if (!overlay || typeof overlay.add_overlay !== 'function') return;
		const Cls = getIslandRimClass();
		if (!Cls) return;
		let rim: any = overlay.__shellIslandRim ?? null;
		if (!rim) {
			rim = new Cls();
			overlay.__shellIslandRim = rim;
			overlay.add_overlay(rim);
			overlay.set_measure_overlay?.(rim, false);
		}
		rim.setActive(getActive());
	};
}
