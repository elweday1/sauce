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
import { desktopStyle } from '../reactivity/desktop.js';
import { registerWidgetDisposer } from '../renderer/disposers.js';
import type { GtkElementNode } from '../renderer/nodes.js';
import {
	getRefreshRateDt,
	isReducedMotion,
	scaleSpringDt,
	stepSpring,
	type SpringPhysics,
	type SpringState
} from './index.js';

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
			private _rect = new Graphene.Rect();
			private _fillRect = new Graphene.Rect();
			private _rr = new Gsk.RoundedRect();
			private _fillRR = new Gsk.RoundedRect();
			private _p0 = new Graphene.Point();
			private _p1 = new Graphene.Point();
			private _col = new Gdk.RGBA({ red: 0, green: 0, blue: 0, alpha: 1 });
			private _trackCol = new Gdk.RGBA({ red: 0.6, green: 0.6, blue: 0.65, alpha: 0.18 });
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
					if (!this.in_destruction?.() && this.get_mapped?.() !== false) this.queue_draw();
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
					if (this.in_destruction?.() || this.get_mapped?.() === false) {
						this._tickId = 0;
						return GLib?.SOURCE_REMOVE ?? false;
					}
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

			dispose(): void {
				this._stopTick();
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

				const form = desktopStyle.getToken<string>('indicator.form', 'continuous');
				const thickness = desktopStyle.getToken<number>('indicator.thickness', 8);
				const segments = desktopStyle.getToken<number>('indicator.segments', 16);
				const stops = desktopStyle.getToken<boolean>('indicator.stops', false);
				const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
				const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
				const finish = desktopStyle.getToken<string>('material.finish', 'glass');
				const glowAmt = desktopStyle.getToken<number>('material.glow', 0.3);

				const f = Math.max(0, Math.min(1, this._frac.value));
				const [ar, ag, ab] = this._danger
					? [0.96, 0.32, 0.42]
					: readThemeRgb(this, [0.35, 0.68, 0.98]);

				/* Variant 1: Segmented Industrial LED Meter */
				if (form === 'segmented') {
					const segCount = Math.max(6, Math.min(32, Number(segments) || 16));
					const gap = 3;
					const barH = Math.max(8, Math.min(thickness, ah - 2));
					const by = (ah - barH) * 0.5;
					const segW = Math.max(3, (aw - gap * (segCount - 1)) / segCount);
					const lit = Math.round(f * segCount);
					const rad = corner === 'sharp' ? 0 : Math.min(2, shapeRadius);
					for (let i = 0; i < segCount; i++) {
						const sx = i * (segW + gap);
						this._rect.init(sx, by, segW, barH);
						this._rr.init_from_rect(this._rect, rad);
						snapshot.push_rounded_clip(this._rr);
						if (i < lit) {
							this._col.red = ar; this._col.green = ag; this._col.blue = ab; this._col.alpha = 1.0;
							snapshot.append_color(this._col, this._rect);
						} else {
							this._trackCol.red = 0.5; this._trackCol.green = 0.5; this._trackCol.blue = 0.54; this._trackCol.alpha = 0.24;
							snapshot.append_color(this._trackCol, this._rect);
						}
						snapshot.pop();
					}
					return;
				}

				/* Variant 2: Hairline Minimal Meter (0px corners, razor thin) */
				if (form === 'hairline') {
					const barH = Math.max(2, Math.min(thickness, 4, ah - 2));
					const by = (ah - barH) * 0.5;
					this._rect.init(0, by, aw, barH);
					this._trackCol.red = 0.55; this._trackCol.green = 0.55; this._trackCol.blue = 0.6; this._trackCol.alpha = 0.25;
					snapshot.append_color(this._trackCol, this._rect);
					const fw = aw * f;
					if (fw > 0.5) {
						this._fillRect.init(0, by, fw, barH);
						this._col.red = ar; this._col.green = ag; this._col.blue = ab; this._col.alpha = 1.0;
						snapshot.append_color(this._col, this._fillRect);
					}
					return;
				}

				/* Variant 3: Expressive Chunky Pill / Matte Solid Pill / Glass Liquid */
				const isExpressive = form === 'expressive' || form === 'wavy';
				const isLiquid = finish === 'glass' && glowAmt > 0.08 && !isExpressive;
				const velSquash = isLiquid ? Math.min(2.2, Math.abs(this._frac.velocity) * 0.45) : 0;
				const barH = Math.max(4, Math.min(thickness, ah - 2) - velSquash * 0.4);
				const by = (ah - barH) * 0.5;
				const rad =
					corner === 'sharp'
						? 0
						: corner === 'crisp'
							? Math.min(shapeRadius, barH * 0.5)
							: barH * 0.5;

				/* Recessed track */
				this._rect.init(0, by, aw, barH);
				this._rr.init_from_rect(this._rect, rad);
				snapshot.push_rounded_clip(this._rr);
				this._trackCol.red = isExpressive ? ar : 0.6;
				this._trackCol.green = isExpressive ? ag : 0.6;
				this._trackCol.blue = isExpressive ? ab : 0.65;
				this._trackCol.alpha = isExpressive ? 0.22 : 0.18;
				snapshot.append_color(this._trackCol, this._rect);
				snapshot.pop();

				const fw = f > 0.005 ? Math.max(barH, aw * f) : 0;
				if (fw > 0.5) {
					this._fillRect.init(0, by, fw, barH);
					this._fillRR.init_from_rect(this._fillRect, rad);
					const fillRect = this._fillRect;
					const fillRR = this._fillRR;

					if (isLiquid) {
						const glowA = Math.min(0.75, glowAmt * (0.6 + this._glow.value * 0.8));
						this._col.red = ar; this._col.green = ag; this._col.blue = ab; this._col.alpha = glowA;
						snapshot.append_outset_shadow(fillRR, this._col, 0, 0, 1, 7);
						snapshot.push_rounded_clip(fillRR);
						this._p0.init(0, by);
						this._p1.init(fw, by);
						snapshot.append_linear_gradient(fillRect, this._p0, this._p1, [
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
					} else {
						snapshot.push_rounded_clip(fillRR);
						this._col.red = ar; this._col.green = ag; this._col.blue = ab; this._col.alpha = 1.0;
						snapshot.append_color(this._col, fillRect);
						snapshot.pop();
					}
				}

				/* Expressive trailing stop dot */
				if (stops && aw - fw > barH) {
					const dotSize = 3.5;
					this._rect.init(aw - barH * 0.5 - dotSize * 0.5, ah * 0.5 - dotSize * 0.5, dotSize, dotSize);
					this._rr.init_from_rect(this._rect, dotSize * 0.5);
					snapshot.push_rounded_clip(this._rr);
					this._col.red = ar; this._col.green = ag; this._col.blue = ab; this._col.alpha = 0.85;
					snapshot.append_color(this._col, this._rect);
					snapshot.pop();
				}

				/* Optional 100% overdrive notch */
				if (this._overdriveRatio !== null && this._overdriveRatio > 0 && this._overdriveRatio < 1) {
					const nx = aw * this._overdriveRatio - 1;
					this._rect.init(nx, by - 1, 2, barH + 2);
					this._trackCol.red = 1; this._trackCol.green = 1; this._trackCol.blue = 1; this._trackCol.alpha = 0.55;
					snapshot.append_color(this._trackCol, this._rect);
				}
			}
		}
	);
	return cachedLiquidMeterClass;
}

const liquidMeterByBox = new WeakMap<object, any>();

registerWidgetDisposer((widget) => {
	const meter = liquidMeterByBox.get(widget);
	if (!meter) return;
	liquidMeterByBox.delete(widget);
	try {
		meter.dispose?.();
		if (!widget.in_destruction?.() && meter.get_parent?.() === widget) {
			widget.remove?.(meter);
		}
	} catch {
		// ignore already-disposed box/meter
	}
});

export function liquidMeterBar(
	options: LiquidMeterOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const box: any = node?.widget ?? node;
		if (!box || typeof box.append !== 'function') return;
		const Cls = getLiquidMeterClass();
		if (!Cls) return;

		let meter: any = liquidMeterByBox.get(box) ?? null;
		if (!meter) {
			meter = new Cls();
			liquidMeterByBox.set(box, meter);
			box.append(meter);
		}
		void desktopStyle.themeRevision;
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

export interface LiquidGlassBackdropOptions {
	/** Fullscreen stage widget whose coordinate space matches the backdrop texture. */
	getStage: () => any;
	/** Pre-blurred `Gdk.Texture` for the stage (or `null` while loading). */
	getTexture: () => any;
	/** Corner radius in logical px (`>= 999` produces a full stadium pill / circle). */
	radius: number;
	/** Surface elevation tint matching `glass.css` tokens (default `'card'`). */
	surface?: 'pill' | 'card' | 'modal';
	/** Optional optical rim state (eliminates double CSS borders on focused/error glass inputs). */
	getState?: () => 'idle' | 'focused' | 'error' | 'pulse';
	/** Optional explicit light-mode override (auto-detects from live `--shell-fg` luma if omitted). */
	isLight?: () => boolean;
}

let cachedLiquidGlassClass: any = null;

function getLiquidGlassClass(): any {
	if (cachedLiquidGlassClass) return cachedLiquidGlassClass;
	const GObject = getGI('GObject', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gsk = getGI('Gsk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const Graphene = getGI('Graphene', '1.0');
	if (!GObject?.registerClass || !Gtk?.Widget || !Gsk?.RoundedRect || !Graphene?.Rect || !Gdk?.RGBA) {
		return null;
	}

	cachedLiquidGlassClass = GObject.registerClass(
		{ GTypeName: 'ShellGskLiquidGlass' },
		class extends Gtk.Widget {
			private _getStage: (() => any) | null = null;
			private _getTexture: (() => any) | null = null;
			private _getState: (() => 'idle' | 'focused' | 'error' | 'pulse') | null = null;
			private _isLight: (() => boolean) | null = null;
			private _radius = 24;
			private _surface: 'pill' | 'card' | 'modal' = 'card';
			private _rect = new Graphene.Rect();
			private _texRect = new Graphene.Rect();
			private _outerRect = new Graphene.Rect();
			private _innerRect = new Graphene.Rect();
			private _rr = new Gsk.RoundedRect();
			private _outerRr = new Gsk.RoundedRect();
			private _innerRr = new Gsk.RoundedRect();
			private _stroke = Gsk.Stroke ? new Gsk.Stroke(1.0) : null;
			private _col = new Gdk.RGBA({ red: 0, green: 0, blue: 0, alpha: 1 });

			constructor(params?: Record<string, unknown>) {
				super(params as any);
				this.set_can_target?.(false);
				this.set_focusable?.(false);
				this.set_hexpand?.(false);
				this.set_vexpand?.(false);
				this.set_halign?.(Gtk.Align?.FILL ?? 0);
				this.set_valign?.(Gtk.Align?.FILL ?? 0);
				this.add_css_class?.('shell-liquid-glass-gpu');
			}

			setConfig(opts: LiquidGlassBackdropOptions): void {
				this._getStage = opts.getStage;
				this._getTexture = opts.getTexture;
				this._getState = opts.getState ?? null;
				this._isLight = opts.isLight ?? null;
				this._radius = opts.radius;
				this._surface = opts.surface ?? 'card';
				if (!this.in_destruction?.() && this.get_mapped?.() !== false) this.queue_draw();
			}

			clearConfig(): void {
				this._getStage = null;
				this._getTexture = null;
				this._getState = null;
				this._isLight = null;
			}

			vfunc_snapshot(snapshot: any): void {
				const aw = this.get_width();
				const ah = this.get_height();
				if (aw < 4 || ah < 4) return;

				const root = this.get_root?.();
				if (
					root?.has_css_class?.('high-contrast') ||
					root?.has_css_class?.('reduce-transparency') ||
					desktopStyle.getToken<string>('material.finish', 'glass') !== 'glass' ||
					!desktopStyle.getToken<boolean>('material.blur.enabled', true)
				) {
					return;
				}

				const rad =
					this._radius >= 999
						? Math.min(aw, ah) * 0.5
						: Math.min(this._radius, aw * 0.5, ah * 0.5);

				let isLight: boolean;
				if (this._isLight) {
					isLight = Boolean(this._isLight());
				} else {
					const [fr, fg, fb] = readThemeRgb(this, [1, 1, 1]);
					isLight = 0.2126 * fr + 0.7152 * fg + 0.0722 * fb < 0.45;
				}

				this._rect.init(0, 0, aw, ah);
				const rect = this._rect;
				this._rr.init_from_rect(rect, rad);
				const rr = this._rr;

				snapshot.push_rounded_clip(rr);

				// 1. Pixel-aligned frosted wallpaper texture behind this surface
				const stage = this._getStage?.() ?? null;
				const tex = this._getTexture?.() ?? null;
				if (tex && stage && typeof this.compute_bounds === 'function') {
					try {
						const stageW = Number(stage.get_width?.() ?? 0);
						const stageH = Number(stage.get_height?.() ?? 0);
						if (stageW > 0 && stageH > 0) {
							const res = this.compute_bounds(stage);
							const ok = Array.isArray(res) ? res[0] : false;
							const bounds = Array.isArray(res) ? res[1] : null;
							if (ok && bounds?.origin) {
								this._texRect.init(-bounds.origin.x, -bounds.origin.y, stageW, stageH);
								snapshot.append_texture(tex, this._texRect);
							}
						}
					} catch {
						// fallback cleanly to translucent veil
					}
				}

				const rimState = this._getState?.() ?? 'idle';

				// 2. Unified optical smoked-glass veil (exact same blur & frost across input, selector, status, and power pills)
				const veilAlpha = isLight
					? rimState === 'focused'
						? 0.62
						: 0.56
					: rimState === 'focused'
						? 0.46
						: 0.40;
				const veil =
					rimState === 'error' || rimState === 'pulse'
						? new Gdk.RGBA({
								red: 0.28,
								green: 0.06,
								blue: 0.08,
								alpha: rimState === 'pulse' ? 0.58 : 0.48
							})
						: isLight
							? new Gdk.RGBA({ red: 0.975, green: 0.985, blue: 1.0, alpha: veilAlpha })
							: new Gdk.RGBA({ red: 0.055, green: 0.068, blue: 0.10, alpha: veilAlpha });
				snapshot.append_color(veil, rect);

				// 3. Overhead convex lens sheen + soft bottom bounce light
				const arcH = Math.min(ah * 0.48, 30);
				const arcRect = new Graphene.Rect();
				arcRect.init(0, 0, aw, arcH);
				const topP = new Graphene.Point();
				topP.init(0, 0);
				const botP = new Graphene.Point();
				botP.init(0, arcH);
				snapshot.append_linear_gradient(arcRect, topP, botP, [
					new Gsk.ColorStop({
						offset: 0,
						color: new Gdk.RGBA({
							red: 1,
							green: 1,
							blue: 1,
							alpha: isLight ? 0.24 : rimState === 'focused' ? 0.125 : 0.075
						})
					}),
					new Gsk.ColorStop({
						offset: 1,
						color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0 })
					})
				]);

				if (!isLight && ah >= 20) {
					const botH = Math.min(ah * 0.28, 14);
					const bRect = new Graphene.Rect();
					bRect.init(0, ah - botH, aw, botH);
					const bTop = new Graphene.Point();
					bTop.init(0, ah - botH);
					const bBot = new Graphene.Point();
					bBot.init(0, ah);
					snapshot.append_linear_gradient(bRect, bTop, bBot, [
						new Gsk.ColorStop({ offset: 0, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0 }) }),
						new Gsk.ColorStop({
							offset: 1,
							color: new Gdk.RGBA({
								red: 0.78,
								green: 0.88,
								blue: 1.0,
								alpha: rimState === 'focused' ? 0.06 : 0.03
							})
						})
					]);
				}

				snapshot.pop();

				// 4. Single razor-sharp optical Fresnel rim (state-aware: idle / focused / error / pulse)
				if (Gsk.PathBuilder && Gsk.Stroke && typeof snapshot.push_stroke === 'function') {
					const pTL = new Graphene.Point();
					pTL.init(0, 0);
					const pBR = new Graphene.Point();
					pBR.init(aw, ah);

					const isErr = rimState === 'error' || rimState === 'pulse';
					const isFocused = rimState === 'focused';
					const strokeW = isErr ? 1.35 : isFocused ? 1.2 : 1.0;
					const inset = strokeW * 0.55;

					this._outerRect.init(inset, inset, Math.max(1, aw - inset * 2), Math.max(1, ah - inset * 2));
					this._outerRr.init_from_rect(this._outerRect, Math.max(0, rad - inset));
					const outerPb = new Gsk.PathBuilder();
					outerPb.add_rounded_rect(this._outerRr);

					if (isLight && !isErr) {
						this._stroke.set_line_width?.(1.0);
						this._col.red = 0.08; this._col.green = 0.095; this._col.blue = 0.13; this._col.alpha = isFocused ? 0.24 : 0.12;
						snapshot.append_stroke(outerPb.to_path(), this._stroke, this._col);
					}

					this._stroke.set_line_width?.(strokeW);
					snapshot.push_stroke(outerPb.to_path(), this._stroke);
					if (isErr) {
						const errA = rimState === 'pulse' ? 0.90 : 0.68;
						snapshot.append_linear_gradient(rect, pTL, pBR, [
							new Gsk.ColorStop({ offset: 0, color: new Gdk.RGBA({ red: 1, green: 0.52, blue: 0.56, alpha: errA }) }),
							new Gsk.ColorStop({ offset: 0.5, color: new Gdk.RGBA({ red: 0.92, green: 0.28, blue: 0.34, alpha: errA * 0.72 }) }),
							new Gsk.ColorStop({ offset: 1, color: new Gdk.RGBA({ red: 1, green: 0.46, blue: 0.50, alpha: errA * 0.85 }) })
						]);
					} else {
						const hiA = isLight ? (isFocused ? 0.92 : 0.72) : isFocused ? 0.46 : 0.24;
						const midA = isLight ? (isFocused ? 0.36 : 0.20) : isFocused ? 0.20 : 0.08;
						const lowA = isLight ? (isFocused ? 0.30 : 0.16) : isFocused ? 0.16 : 0.06;
						const endA = isLight ? (isFocused ? 0.68 : 0.48) : isFocused ? 0.32 : 0.16;
						snapshot.append_linear_gradient(rect, pTL, pBR, [
							new Gsk.ColorStop({ offset: 0, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: hiA }) }),
							new Gsk.ColorStop({ offset: 0.35, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: midA }) }),
							new Gsk.ColorStop({ offset: 0.7, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: lowA }) }),
							new Gsk.ColorStop({ offset: 1, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: endA }) })
						]);
					}
					snapshot.pop();

					// Whisper-thin inner rim reflection
					if (aw > 24 && ah > 24 && !isErr) {
						this._innerRect.init(1.6, 1.6, Math.max(1, aw - 3.2), Math.max(1, ah - 3.2));
						this._innerRr.init_from_rect(this._innerRect, Math.max(0, rad - 1.6));
						const innerPb = new Gsk.PathBuilder();
						innerPb.add_rounded_rect(this._innerRr);
						this._stroke.set_line_width?.(0.85);
						snapshot.push_stroke(innerPb.to_path(), this._stroke);
						snapshot.append_linear_gradient(rect, pTL, pBR, [
							new Gsk.ColorStop({
								offset: 0,
								color: new Gdk.RGBA({
									red: 1,
									green: 1,
									blue: 1,
									alpha: isLight ? 0.22 : isFocused ? 0.11 : 0.07
								})
							}),
							new Gsk.ColorStop({ offset: 0.45, color: new Gdk.RGBA({ red: 1, green: 1, blue: 1, alpha: 0 }) }),
							new Gsk.ColorStop({
								offset: 1,
								color: new Gdk.RGBA({
									red: 1,
									green: 1,
									blue: 1,
									alpha: isLight ? 0.12 : isFocused ? 0.06 : 0.04
								})
							})
						]);
						snapshot.pop();
					}
				}
			}
		}
	);
	return cachedLiquidGlassClass;
}

const liquidGlassByOverlay = new WeakMap<object, any>();

registerWidgetDisposer((widget) => {
	const glass = liquidGlassByOverlay.get(widget);
	if (!glass) return;
	liquidGlassByOverlay.delete(widget);
	try {
		glass.clearConfig?.();
		if (!widget.in_destruction?.() && widget.get_child?.() === glass) {
			widget.set_child?.(null);
		}
	} catch {
		// ignore already-disposed overlay/glass
	}
});

/**
 * Attaches a pure-GPU Liquid Glass backdrop (`ShellGskLiquidGlass`) as the base child
 * of a `<overlay>` widget so every lockscreen/greeter capsule & card renders pixel-aligned
 * frosted wallpaper refraction + dual-lobe Fresnel specular rim behind its overlay content.
 */
export function liquidGlassBackdrop(
	options: LiquidGlassBackdropOptions
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const overlay: any = node?.widget ?? node;
		if (!overlay || typeof overlay.set_child !== 'function') return;
		const Cls = getLiquidGlassClass();
		if (!Cls) return;

		let glass: any = liquidGlassByOverlay.get(overlay) ?? null;
		if (!glass) {
			glass = new Cls();
			liquidGlassByOverlay.set(overlay, glass);
			overlay.set_child(glass);
		}
		let child = overlay.get_first_child?.();
		while (child) {
			if (child !== glass && typeof overlay.set_measure_overlay === 'function') {
				overlay.set_measure_overlay(child, true);
			}
			child = child.get_next_sibling?.();
		}
		glass.setConfig(options);
	};
}
