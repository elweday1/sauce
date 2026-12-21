/**
 * VSync-locked GTK4 animation engine (`SpringValue`, `TweenValue`, `frameClock`, Apple WWDC
 * fluid utilities, and M3 Expressive easings).
 *
 * Uses GTK4's native `gtk_widget_add_tick_callback` when bound to a widget (locking to the
 * display's native refresh rate—60Hz, 120Hz, 180Hz—with zero timer drift), or the coalesced
 * `Gdk.FrameClock`-backed `requestAnimationFrame` when driving detached reactive values.
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';
import { safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { desktopStyle } from '../reactivity/desktop.js';
import type { GtkElementNode } from '../renderer/nodes.js';
import { getRefreshRateDt } from './animator.js';

type RafFn = (cb: (now: number) => void) => number;
type CafFn = (id: number) => void;

const raf: RafFn = (cb) => {
	const g = globalThis as any;
	if (typeof g.requestAnimationFrame === 'function') {
		return g.requestAnimationFrame(cb);
	}
	return setTimeout(() => cb(performance.now()), 16) as unknown as number;
};

const caf: CafFn = (id) => {
	const g = globalThis as any;
	if (typeof g.cancelAnimationFrame === 'function') {
		g.cancelAnimationFrame(id);
	} else {
		clearTimeout(id as any);
	}
};

/**
 * Returns `true` when the desktop accessibility preference requests reduced motion
 * (`GtkSettings:gtk-enable-animations === false` or `(prefers-reduced-motion: reduce)`).
 */
export function isReducedMotion(): boolean {
	if (desktopStyle.reducedMotion) return true;
	const factor = Number(desktopStyle.animationDurationFactor);
	if (Number.isFinite(factor) && factor <= 0) return true;
	if (desktopStyle.getToken<string>('motion.feel', 'smooth') === 'instant') return true;
	try {
		return Boolean((globalThis as any).matchMedia?.('(prefers-reduced-motion: reduce)')?.matches);
	} catch {
		return false;
	}
}

/**
 * Returns the live animation duration multiplier (`0` under reduced motion, `1` normal,
 * `< 1` snappier, `> 1` slower).
 */
export function getAnimationScale(): number {
	if (isReducedMotion()) return 0;
	const factor = Number(desktopStyle.animationDurationFactor);
	if (!Number.isFinite(factor) || factor <= 0) return 0;
	return Math.max(0.05, Math.min(5, factor));
}

/**
 * Scales an animation/transition duration (ms) by the live `animationDurationFactor`,
 * returning `0` when reduced motion is active.
 */
export function scaleDuration(ms: number): number {
	if (!Number.isFinite(ms) || ms <= 0) return 0;
	const scale = getAnimationScale();
	if (scale <= 0) return 0;
	return Math.max(1, Math.round(ms * scale));
}

/**
 * Scales frame `dt` (seconds) inversely by the live `animationDurationFactor` so
 * spring physics stay time-synchronized with CSS `--shell-anim-scale` and `<revealer>`
 * durations while staying within `stepSpring`'s sub-stepped stability envelope.
 */
export function scaleSpringDt(dt: number): number {
	if (!Number.isFinite(dt) || dt <= 0) return 0;
	const scale = getAnimationScale();
	if (scale <= 0) return 0.1;
	return Math.min(0.1, Math.max(0.0005, dt / scale));
}

export type EasingFn = (t: number) => number;

/** Cubic-bezier solver (Newton-Raphson + bisection fallback) for Material 3 Expressive curves. */
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): EasingFn {
	const cx = 3 * x1;
	const bx = 3 * (x2 - x1) - cx;
	const ax = 1 - cx - bx;

	const cy = 3 * y1;
	const by = 3 * (y2 - y1) - cy;
	const ay = 1 - cy - by;

	const sampleX = (t: number) => ((ax * t + bx) * t + cx) * t;
	const sampleY = (t: number) => ((ay * t + by) * t + cy) * t;
	const sampleDX = (t: number) => (3 * ax * t + 2 * bx) * t + cx;

	return (x: number): number => {
		if (x <= 0) return 0;
		if (x >= 1) return 1;
		let t = x;
		for (let i = 0; i < 6; i++) {
			const dx = sampleX(t) - x;
			if (Math.abs(dx) < 1e-5) return sampleY(t);
			const d = sampleDX(t);
			if (Math.abs(d) < 1e-6) break;
			t -= dx / d;
		}
		let lo = 0;
		let hi = 1;
		t = x;
		for (let i = 0; i < 12; i++) {
			const cur = sampleX(t);
			if (Math.abs(cur - x) < 1e-5) break;
			if (cur < x) lo = t;
			else hi = t;
			t = (lo + hi) * 0.5;
		}
		return sampleY(t);
	};
}

export const easings = {
	linear: (t: number) => t,
	easeOutCubic: (t: number) => 1 - Math.pow(1 - t, 3),
	easeOutQuart: (t: number) => 1 - Math.pow(1 - t, 4),
	easeOutExpo: (t: number) => (t === 1 ? 1 : 1 - Math.pow(2, -10 * t)),
	easeInOutCubic: (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
	/** Material 3 Expressive Standard easing (matches DMS `Theme.standardEasing`) */
	expressiveStandard: cubicBezier(0.2, 0.0, 0.0, 1.0),
	/** Material 3 Expressive Fast Spatial easing (matches DMS `Theme.expressiveFastSpatial`) */
	expressiveFastSpatial: cubicBezier(0.42, 1.67, 0.21, 0.9)
} as const;

export interface SpringOptions {
	stiffness?: number;
	damping?: number;
	precision?: number;
}

export interface SpringPhysics {
	stiffness: number;
	damping: number;
	posEps?: number;
	velEps?: number;
}

export interface SpringState {
	value: number;
	velocity: number;
}

/** Shared Material 3 Expressive spring presets used by `svelte-gjs/motion` and `svelte-gjs/dnd`. */
export const springPresets = {
	/** Snappy spatial reflow (tiles parting, height settle). */
	spatial: { stiffness: 420, damping: 33, posEps: 0.25, velEps: 2.0 },
	/** Fast direct-manipulation follow (lifted cards, continuous fluid resize). */
	direct: { stiffness: 980, damping: 56, posEps: 0.3, velEps: 2.5 },
	/** Crisp drop-settle and snap-preview framing. */
	settle: { stiffness: 480, damping: 35, posEps: 0.3, velEps: 2.5 },
	/** Subtle scale pop / tactile press feedback. */
	scale: { stiffness: 520, damping: 28, posEps: 0.001, velEps: 0.012 },
	/** Gentle organic velocity tilt. */
	tilt: { stiffness: 260, damping: 24, posEps: 0.04, velEps: 0.4 }
} as const satisfies Record<string, SpringPhysics>;

/**
 * Apple WWDC "Designing Fluid Interfaces" velocity projection:
 * computes the resting displacement (px) after decelerating from `initialVelocity` (px/sec)
 * at per-millisecond `decelerationRate` (`0.998` normal, `0.99` fast).
 */
export function project(initialVelocity: number, decelerationRate = 0.998): number {
	if (!Number.isFinite(initialVelocity) || initialVelocity === 0) return 0;
	const rate = Math.min(0.9999, Math.max(0.0001, decelerationRate));
	return ((initialVelocity / 1000) * rate) / (1 - rate);
}

/**
 * Apple WWDC rubber-band resistance function:
 * compresses out-of-bounds `offset` asymptotically toward `dimension` (preserving sign).
 */
export function rubberBand(offset: number, dimension: number, coefficient = 0.55): number {
	if (!Number.isFinite(offset) || offset === 0) return 0;
	const abs = Math.abs(offset);
	const dim = Math.max(1, Math.abs(dimension));
	const c = Math.max(0, coefficient);
	const damped = (abs * dim * c) / (dim + c * abs);
	return offset < 0 ? -damped : damped;
}

/**
 * Apple WWDC 2023 perceptual spring constructor (`duration` in seconds, `bounce` in `[-1, 1]`).
 * `bounce = 0` is critically damped (smooth), `bounce > 0` adds playful overshoot,
 * and `bounce < 0` produces a flattened overdamped curve.
 */
export function springFromDurationBounce(duration: number, bounce = 0): SpringPhysics {
	const dur = Math.max(0.05, Number.isFinite(duration) ? duration : 0.4);
	const b = Math.max(-0.99, Math.min(0.99, Number.isFinite(bounce) ? bounce : 0));
	const omega = (2 * Math.PI) / dur;
	const stiffness = omega * omega;
	const damping = b >= 0 ? 2 * (1 - b) * omega : (2 * omega) / (1 + b);
	return { stiffness, damping, posEps: 0.25, velEps: 2.0 };
}

/** Fixed sub-step ceiling (4 ms) eliminating Euler divergence on stiff springs during frame hitches. */
const SPRING_MAX_SUBSTEP_SEC = 0.004;

/**
 * Pure semi-implicit Euler spring integrator with fixed 4 ms sub-stepping, shared across
 * `svelte-gjs/motion` and `svelte-gjs/dnd`.
 * Mutates `state` in place and returns `true` while still moving, or snaps cleanly and returns `false`.
 */
export function stepSpring(
	state: SpringState,
	target: number,
	dt: number,
	physics: SpringPhysics
): boolean {
	const posEps = physics.posEps ?? 0.25;
	const velEps = physics.velEps ?? 2.0;

	let remaining = Math.max(0, Math.min(0.1, Number.isFinite(dt) ? dt : 0));
	while (remaining > 0) {
		const step = remaining > SPRING_MAX_SUBSTEP_SEC ? SPRING_MAX_SUBSTEP_SEC : remaining;
		const force = -physics.stiffness * (state.value - target) - physics.damping * state.velocity;
		state.velocity += force * step;
		state.value += state.velocity * step;
		remaining -= step;
	}

	if (Math.abs(state.value - target) > posEps || Math.abs(state.velocity) > velEps) {
		return true;
	}
	state.value = target;
	state.velocity = 0;
	return false;
}

/**
 * Reactive damped-spring physics value driven at display VSync.
 * Stops ticking automatically once settled OR when unobserved, and snaps instantaneously
 * when `prefers-reduced-motion` is enabled.
 */
export class SpringValue {
	private _state: SpringState;
	private _target: number;
	private _physics: SpringPhysics;
	private _rafId: number | null = null;
	private _lastTime = 0;
	private _notify: (() => void) | null = null;
	private _subscribe: () => void;

	constructor(initial: number, options: SpringOptions = {}) {
		this._state = { value: initial, velocity: 0 };
		this._target = initial;
		const precision = options.precision ?? 0.005;
		this._physics = {
			stiffness: options.stiffness ?? 260,
			damping: options.damping ?? 24,
			posEps: precision,
			velEps: precision * 10
		};

		this._subscribe = createSubscriber((update) => {
			this._notify = update;
			if (this._state.value !== this._target) {
				this._start();
			}
			return () => {
				this._notify = null;
				this._stop();
			};
		});
	}

	get current(): number {
		this._subscribe();
		return this._state.value;
	}

	get target(): number {
		return this._target;
	}

	set target(value: number) {
		if (this._target === value) return;
		this._target = value;
		if (isReducedMotion()) {
			this.snap(value);
			return;
		}
		this._start();
	}

	snap(value: number): void {
		this._stop();
		this._state.value = value;
		this._state.velocity = 0;
		this._target = value;
		this._notify?.();
	}

	private _start(): void {
		if (isReducedMotion()) {
			this._stop();
			this._state.value = this._target;
			this._state.velocity = 0;
			this._notify?.();
			return;
		}
		if (this._rafId !== null) return;
		this._lastTime = 0;
		const step = (now: number) => {
			this._rafId = null;
			if (isReducedMotion()) {
				this._state.value = this._target;
				this._state.velocity = 0;
				this._notify?.();
				return;
			}
			const dt =
				this._lastTime === 0
					? 0
					: Math.min(0.05, Math.max(0.001, (now - this._lastTime) / 1000));
			this._lastTime = now;

			const moving = stepSpring(this._state, this._target, scaleSpringDt(dt), this._physics);
			this._notify?.();

			if (moving && this._notify) {
				this._rafId = raf(step);
			}
		};
		this._rafId = raf(step);
	}

	private _stop(): void {
		if (this._rafId !== null) {
			caf(this._rafId);
			this._rafId = null;
		}
		this._lastTime = 0;
	}
}

export interface TweenOptions {
	duration?: number;
	easing?: EasingFn;
}

/**
 * Reactive eased tween value driven at display VSync.
 * Automatically honors `prefers-reduced-motion` by snapping instantaneously.
 */
export class TweenValue {
	private _current: number;
	private _from: number;
	private _target: number;
	private _duration: number;
	private _easing: EasingFn;
	private _startTime = 0;
	private _rafId: number | null = null;
	private _notify: (() => void) | null = null;
	private _subscribe: () => void;

	constructor(initial: number, options: TweenOptions = {}) {
		this._current = initial;
		this._from = initial;
		this._target = initial;
		this._duration = options.duration ?? 220;
		this._easing = options.easing ?? easings.expressiveStandard;

		this._subscribe = createSubscriber((update) => {
			this._notify = update;
			if (this._current !== this._target) {
				this._start();
			}
			return () => {
				this._notify = null;
				this._stop();
			};
		});
	}

	get current(): number {
		this._subscribe();
		return this._current;
	}

	get target(): number {
		return this._target;
	}

	set target(value: number) {
		if (this._target === value) return;
		if (isReducedMotion() || this._duration <= 0) {
			this.snap(value);
			return;
		}
		this._from = this._current;
		this._target = value;
		this._startTime = performance.now();
		this._start();
	}

	snap(value: number): void {
		this._stop();
		this._current = value;
		this._from = value;
		this._target = value;
		this._notify?.();
	}

	private _start(): void {
		if (isReducedMotion() || this._duration <= 0) {
			this._stop();
			this._current = this._target;
			this._from = this._target;
			this._notify?.();
			return;
		}
		if (this._rafId !== null) return;
		const step = (now: number) => {
			this._rafId = null;
			if (isReducedMotion()) {
				this._current = this._target;
				this._from = this._target;
				this._notify?.();
				return;
			}
			const elapsed = now - this._startTime;
			const scaledDur = scaleDuration(this._duration);
			const rawT = scaledDur <= 0 ? 1 : Math.min(1, Math.max(0, elapsed / scaledDur));
			const eased = this._easing(rawT);
			this._current = this._from + (this._target - this._from) * eased;
			this._notify?.();

			if (rawT < 1 && this._notify) {
				this._rafId = raf(step);
			}
		};
		this._rafId = raf(step);
	}

	private _stop(): void {
		if (this._rafId !== null) {
			caf(this._rafId);
			this._rafId = null;
		}
	}
}

/**
 * Svelte 5 `{@attach frameClock((widget, dtSeconds, nowSeconds) => boolean)}` attachment.
 *
 * Hooks directly into GTK4's native `gtk_widget_add_tick_callback` (locked to 60/120/180Hz VSync!).
 * Return `true` to keep ticking or `false` to stop. Automatically cleans up on unmount.
 */
export function frameClock(
	callback: (widget: any, dtSeconds: number, nowSeconds: number) => boolean | void
): (node: GtkElementNode) => void | (() => void) {
	return (node: GtkElementNode) => {
		const widget = node?.widget ?? node;
		if (!widget || typeof widget.add_tick_callback !== 'function') return;

		const GLib = getGI('GLib', '2.0');
		const scope = new SignalScope();
		let lastUs = 0;
		let tickId: number | null = null;
		let stopped = false;

		const isMapped = (): boolean => {
			if (typeof widget.get_mapped !== 'function') return true;
			try {
				return Boolean(widget.get_mapped());
			} catch {
				return true;
			}
		};

		const stopTick = () => {
			if (tickId !== null) {
				const id = tickId;
				tickId = null;
				try {
					widget.remove_tick_callback?.(id);
				} catch {
					// Widget already destroyed
				}
			}
			lastUs = 0;
		};

		const startTick = () => {
			if (stopped || tickId !== null || !isMapped()) return;
			lastUs = 0;
			tickId = widget.add_tick_callback((w: any, clock: any) => {
				if (stopped || !isMapped()) {
					tickId = null;
					lastUs = 0;
					return GLib?.SOURCE_REMOVE ?? false;
				}
				const nowUs =
					clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
				const dt =
					lastUs === 0
						? getRefreshRateDt(clock, nowUs, 0)
						: Math.min(0.1, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
				lastUs = nowUs;
				const keepGoing = callback(w, dt, nowUs / 1_000_000);
				if (keepGoing === false) {
					stopped = true;
					tickId = null;
					lastUs = 0;
					return GLib?.SOURCE_REMOVE ?? false;
				}
				return GLib?.SOURCE_CONTINUE ?? true;
			});
		};

		if (typeof widget.connect === 'function') {
			scope.connect(widget, 'map', startTick);
			scope.connect(widget, 'unmap', stopTick);
		}
		startTick();

		return () => {
			stopped = true;
			stopTick();
			scope.dispose();
		};
	};
}

export interface AnimatePopoverOptions {
	/** CSS class applied while hidden / animating in-out (default `'pop-hidden'`). */
	hiddenClass?: string;
	/** CSS class applied while open (default `'pop-open'`). */
	openClass?: string;
	/** CSS class applied during animated close (default `'pop-closing'`). */
	closeClass?: string;
	/** Entrance animation duration in ms (default `195`). */
	openDurationMs?: number;
	/** Exit animation duration in ms before unmapping (default `125`). */
	closeDurationMs?: number;
	/**
	 * When `true`, delegate popover open/close transitions to the Wayland compositor's
	 * native `xdg_popup` shader hooks (`popup-open` / `popup-close`) instead of running
	 * client-side opacity/scale springs or delaying `popdown()`. Defaults to auto-detecting
	 * Niri via `NIRI_SOCKET`. Set to `false` to force client-side springs.
	 */
	compositorDriven?: boolean;
}

function isCompositorPopupDriven(GLib: any, opts: AnimatePopoverOptions): boolean {
	if (opts.compositorDriven === true) return true;
	if (opts.compositorDriven === false) return false;
	try {
		return Boolean(GLib?.getenv?.('SAUCE_COMPOSITOR_SOCKET') || GLib?.getenv?.('NIRI_SOCKET'));
	} catch {
		return false;
	}
}

function monotonicNowUs(GLib: any, clock?: any): number {
	return clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
}

/**
 * Svelte 5 `{@attach animatePopover(classNameOrOptions?)}` attachment for `Gtk.Popover`.
 *
 * Drives both entrance and exit animations (including Escape, parent `Gtk.MenuButton`
 * re-clicks, and outside-clicks on the parent window) through ONE unified VSync-locked
 * `stepSpring` driver backed by `springFromDurationBounce` (0.0% idle CPU once settled),
 * with clean `SignalScope` teardown for all widget signals and controllers.
 */
export function animatePopover(
	classNameOrOptions: string | AnimatePopoverOptions = 'pop-open'
): (node: GtkElementNode) => void | (() => void) {
	const opts: AnimatePopoverOptions =
		typeof classNameOrOptions === 'string'
			? { openClass: classNameOrOptions }
			: classNameOrOptions;
	const hiddenClass = opts.hiddenClass ?? 'pop-hidden';
	const openClass = opts.openClass ?? 'pop-open';
	const closeClass = opts.closeClass ?? 'pop-closing';
	const openDurationMs = opts.openDurationMs ?? 180;
	const closeDurationMs = opts.closeDurationMs ?? 115;

	return (node: GtkElementNode) => {
		const widget: any = node?.widget ?? node;
		if (!widget || typeof widget.connect !== 'function') return;

		const GLib = getGI('GLib', '2.0');
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		const scope = new SignalScope();
		const compositorDriven = isCompositorPopupDriven(GLib, opts);

		const DIR_CLASSES = ['pop-from-top', 'pop-from-bottom', 'pop-from-left', 'pop-from-right'] as const;

		function syncDirectionClass() {
			if (typeof widget.get_position !== 'function') return;
			try {
				const pos = widget.get_position();
				const Pos = Gtk?.PositionType;
				const active =
					pos === (Pos?.TOP ?? 2)
						? 'pop-from-bottom'
						: pos === (Pos?.RIGHT ?? 1)
							? 'pop-from-left'
							: pos === (Pos?.LEFT ?? 0)
								? 'pop-from-right'
								: 'pop-from-top';
				for (const cls of DIR_CLASSES) {
					if (cls === active) widget.add_css_class?.(cls);
					else widget.remove_css_class?.(cls);
				}
			} catch {
				// ignore mock widgets
			}
		}

		function syncNoBlur() {
			if (desktopStyle.getToken<boolean>('material.blur.enabled', true)) {
				widget.remove_css_class?.('no-blur');
			} else {
				widget.add_css_class?.('no-blur');
			}
		}

		const origPopdown = typeof widget.popdown === 'function' ? widget.popdown.bind(widget) : null;
		const origPopup = typeof widget.popup === 'function' ? widget.popup.bind(widget) : null;

		if (compositorDriven) {
			let outsideScope: SignalScope | null = null;

			const unhookOutsideDismiss = () => {
				if (outsideScope) {
					outsideScope.dispose();
					outsideScope = null;
				}
			};

			const isSameWindowPillOrToggle = (win: any, x: number, y: number): boolean => {
				if (typeof widget.compute_bounds === 'function') {
					try {
						const res = widget.compute_bounds(win);
						const ok = Array.isArray(res) ? Boolean(res[0]) : false;
						const rect = Array.isArray(res) ? res[1] : null;
						if (ok && rect) {
							const rx = rect.origin?.x ?? 0;
							const ry = rect.origin?.y ?? 0;
							const rw = rect.size?.width ?? 0;
							const rh = rect.size?.height ?? 0;
							if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) {
								return true;
							}
						}
					} catch {
						// separate native surface on Wayland
					}
				}
				if (typeof win.pick !== 'function') return false;
				try {
					const popParent = widget.get_parent?.();
					const isMenuBtnParent =
						Boolean(popParent && Gtk?.MenuButton) && popParent instanceof Gtk.MenuButton;
					let target = win.pick(x, y, Gtk?.PickFlags?.DEFAULT ?? 0);
					for (let depth = 0; depth < 14 && target && target !== win; depth += 1) {
						if (isMenuBtnParent && target === popParent) {
							return true;
						}
						if (
							target.has_css_class?.('shell-pill') ||
							target.has_css_class?.('shell-pill-slot') ||
							target.has_css_class?.('bar-pill-slot') ||
							target.has_css_class?.('bar-fallback-pill') ||
							target.has_css_class?.('media-pill')
						) {
							return true;
						}
						target = target.get_parent?.();
					}
				} catch {
					// ignore
				}
				return false;
			};

			const hookOutsideDismiss = () => {
				unhookOutsideDismiss();
				if (!Gtk?.GestureClick) return;
				const autohide =
					typeof widget.get_autohide === 'function' ? widget.get_autohide() : true;
				if (!autohide) return;

				const rs = new SignalScope();
				outsideScope = rs;
				const hookedWindows = new Set<any>();

				const attachWindowDismiss = (win: any, isRootWin: boolean) => {
					if (
						!win ||
						win === widget ||
						hookedWindows.has(win) ||
						typeof win.add_controller !== 'function'
					) {
						return;
					}
					hookedWindows.add(win);

					const ctrl = new Gtk.GestureClick({ button: 0 });
					if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
						ctrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
					}
					rs.connect(ctrl, 'pressed', (g: any, _n: number, x: number, y: number) => {
						if (!widget.get_visible?.() || !widget.get_mapped?.()) return;
						try {
							const evSurface = g?.get_current_event?.()?.get_surface?.();
							const winSurface = win.get_surface?.();
							if (evSurface && winSurface && evSurface !== winSurface) return;
						} catch {
							// ignore
						}
						if (isRootWin && isSameWindowPillOrToggle(win, x, y)) return;
						// Leave sequence unclaimed so taps on sibling windows (dock, tab bar, pills) still trigger immediately.
						const dismiss = origPopdown ?? widget.popdown?.bind(widget);
						dismiss?.();
					});
					win.add_controller(ctrl);
					rs.add(() => {
						hookedWindows.delete(win);
						safeRemoveController(win, ctrl);
					});
				};

				const root = widget.get_root?.();
				if (root) attachWindowDismiss(root, true);

				const syncToplevels = () => {
					try {
						const toplevels = Gtk?.Window?.get_toplevels?.();
						if (!toplevels || typeof toplevels.get_n_items !== 'function') return;
						const count = Number(toplevels.get_n_items());
						for (let i = 0; i < count; i++) {
							const win = toplevels.get_item?.(i);
							if (!win) continue;
							attachWindowDismiss(win, win === root);
						}
					} catch {
						// ignore headless / teardown
					}
				};

				syncToplevels();
				try {
					const toplevels = Gtk?.Window?.get_toplevels?.();
					if (toplevels && typeof toplevels.connect === 'function') {
						rs.connect(toplevels, 'items-changed', syncToplevels);
					}
				} catch {
					// ignore
				}
			};

			const syncCompositorReady = () => {
				syncDirectionClass();
				syncNoBlur();
				widget.remove_css_class?.(hiddenClass);
				widget.remove_css_class?.(closeClass);
				widget.remove_css_class?.('pop-animating');
				widget.remove_css_class?.('compositor-alpha-driven');
				widget.set_opacity?.(1);
				widget.set_can_target?.(true);
			};

			const syncCompositorOpen = () => {
				syncCompositorReady();
				widget.add_css_class?.(openClass);
			};

			const syncCompositorClosed = () => {
				unhookOutsideDismiss();
				syncNoBlur();
				widget.remove_css_class?.(openClass);
				widget.remove_css_class?.(closeClass);
				widget.remove_css_class?.(hiddenClass);
				widget.remove_css_class?.('pop-animating');
				widget.set_opacity?.(1);
				widget.set_can_target?.(true);
			};

			if (origPopup) {
				widget.__svelteOrigPopup = origPopup;
				widget.popup = () => {
					syncCompositorOpen();
					origPopup();
				};
				scope.add(() => {
					widget.popup = origPopup;
					delete widget.__svelteOrigPopup;
				});
			}

			if (origPopdown) {
				widget.__svelteOrigPopdown = origPopdown;
				widget.popdown = () => {
					origPopdown();
				};
				scope.add(() => {
					widget.popdown = origPopdown;
					delete widget.__svelteOrigPopdown;
				});
			}

			scope.connect(widget, 'map', () => {
				syncCompositorOpen();
				hookOutsideDismiss();
			});
			scope.connect(widget, 'hide', syncCompositorClosed);
			scope.connect(widget, 'unmap', syncCompositorClosed);
			scope.connect(widget, 'closed', syncCompositorClosed);

			syncCompositorReady();

			return () => {
				unhookOutsideDismiss();
				scope.dispose();
			};
		}

		const openPhysics: SpringPhysics = {
			...springFromDurationBounce(Math.max(0.05, openDurationMs / 1000), 0.12),
			posEps: 0.005,
			velEps: 0.05
		};
		const closePhysics: SpringPhysics = {
			...springFromDurationBounce(Math.max(0.05, closeDurationMs / 1000), -0.08),
			posEps: 0.012,
			velEps: 0.1
		};

		let animTickId: number | null = null;
		let fallbackTimerDispose: (() => void) | null = null;
		let deferredMapDispose: (() => void) | null = null;
		let rootScope: SignalScope | null = null;
		let isClosing = false;
		let savedAutohide: boolean | null = null;
		let alphaDriver: any = null;
		let alphaParent: any = null;
		let alphaViaOverlay = false;
		const springState: SpringState = { value: 0.16, velocity: 0 };

		function isInstantPopover(): boolean {
			return (
				isReducedMotion() ||
				getAnimationScale() <= 0 ||
				desktopStyle.getToken<string>('motion.feel', 'smooth') === 'instant'
			);
		}

		function ensureAlphaDriver(): boolean {
			if (alphaDriver) return true;
			if (isInstantPopover() || !Gtk?.Box || !widget.has_css_class?.('compositor-alpha')) return false;
			const child = widget.get_child?.();
			if (!child) return false;
			const canOverlay = typeof child.add_overlay === 'function';
			const canAppend = !canOverlay && typeof child.append === 'function';
			if (!canOverlay && !canAppend) return false;
			try {
				const driver = new Gtk.Box();
				driver.add_css_class?.('blur-alpha-driver');
				driver.set_visible?.(false);
				driver.set_can_target?.(false);
				driver.set_opacity?.(1);
				if (canOverlay) {
					child.add_overlay(driver);
					alphaViaOverlay = true;
				} else {
					child.append(driver);
					alphaViaOverlay = false;
				}
				alphaDriver = driver;
				alphaParent = child;
				widget.add_css_class?.('compositor-alpha-driven');
				widget.set_opacity?.(1);
				return true;
			} catch {
				return false;
			}
		}

		function hasValidAllocation(): boolean {
			if (widget.in_destruction?.()) return false;
			if (typeof widget.get_width === 'function' && !(Number(widget.get_width()) > 0)) return false;
			if (typeof widget.get_height === 'function' && !(Number(widget.get_height()) > 0)) return false;
			return true;
		}

		function teardownAlphaDriver() {
			const destroyed = Boolean(widget.in_destruction?.());
			if (alphaDriver && alphaParent && !destroyed) {
				try {
					if (
						!alphaDriver.in_destruction?.() &&
						!alphaParent.in_destruction?.() &&
						(typeof alphaDriver.get_parent !== 'function' || alphaDriver.get_parent() === alphaParent)
					) {
						if (alphaViaOverlay) alphaParent.remove_overlay?.(alphaDriver);
						else alphaParent.remove?.(alphaDriver);
					}
				} catch {
					// ignore
				}
			}
			alphaDriver = null;
			alphaParent = null;
			alphaViaOverlay = false;
			if (!destroyed && !widget.in_destruction?.()) {
				widget.remove_css_class?.('compositor-alpha-driven');
			}
		}

		function applyOpacityFrame(t: number) {
			if (!hasValidAllocation()) return;
			if (alphaDriver) {
				if (alphaDriver.in_destruction?.()) return;
				const clampedOp = Math.max(0, Math.min(1, t));
				alphaDriver.set_opacity?.(clampedOp);
				widget.set_opacity?.(1);
				widget.queue_draw?.();
			} else {
				const clampedOp = Math.max(0.01, Math.min(1, t));
				widget.set_opacity?.(clampedOp);
			}
		}

		function getCurrentOpacity(): number {
			if (alphaDriver && typeof alphaDriver.get_opacity === 'function') {
				return Number(alphaDriver.get_opacity());
			}
			return typeof widget.get_opacity === 'function' ? Number(widget.get_opacity()) : 1;
		}

		function stopAnim() {
			if (deferredMapDispose) {
				const d = deferredMapDispose;
				deferredMapDispose = null;
				d();
			}
			if (animTickId !== null) {
				const id = animTickId;
				animTickId = null;
				try {
					widget.remove_tick_callback?.(id);
				} catch {
					// ignore
				}
			}
			if (fallbackTimerDispose) {
				const d = fallbackTimerDispose;
				fallbackTimerDispose = null;
				d();
			}
		}

		function unhookRootOutsideClick() {
			if (rootScope) {
				rootScope.dispose();
				rootScope = null;
			}
		}

		function resetClosedState() {
			stopAnim();
			unhookRootOutsideClick();
			isClosing = false;
			if (savedAutohide !== null) {
				widget.set_autohide?.(savedAutohide);
				savedAutohide = null;
			}
			springState.value = alphaDriver ? 0.02 : 0.16;
			springState.velocity = 0;
			widget.remove_css_class?.(openClass);
			widget.remove_css_class?.(closeClass);
			widget.remove_css_class?.('pop-animating');
			syncNoBlur();
			widget.add_css_class?.(hiddenClass);
			widget.set_opacity?.(1);
			if (alphaDriver) alphaDriver.set_opacity?.(1);
			if (typeof widget.set_can_target === 'function') {
				widget.set_can_target(true);
			}
		}

		/** Single unified VSync spring driver (ZERO display-wide CssProvider mutations!). */
		function driveOpacitySpring(
			target: number,
			physics: SpringPhysics,
			onFirstFrame: (() => void) | null,
			onSettled: () => void
		) {
			stopAnim();
			if (widget.in_destruction?.()) return;
			let lastUs = 0;
			let firstFrame = true;
			widget.add_css_class?.('pop-animating');

			const step = (nowUs: number, clock?: any): boolean => {
				if (widget.in_destruction?.()) {
					stopAnim();
					return false;
				}
				if (!widget.get_visible?.() || !widget.get_parent?.() || !widget.get_mapped?.()) {
					resetClosedState();
					return false;
				}
				if (!hasValidAllocation()) {
					return true;
				}
				if (firstFrame) {
					firstFrame = false;
					lastUs = nowUs;
					onFirstFrame?.();
					if (onFirstFrame) {
						applyOpacityFrame(springState.value);
						return true;
					}
				}
				const rawDt =
					lastUs === 0
						? getRefreshRateDt(clock, nowUs, 0.016)
						: Math.min(0.04, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
				lastUs = nowUs;

				const moving = stepSpring(springState, target, scaleSpringDt(rawDt), physics);
				applyOpacityFrame(springState.value);
				if (!moving) {
					if (!widget.in_destruction?.()) {
						widget.remove_css_class?.('pop-animating');
						onSettled();
					}
					return false;
				}
				return true;
			};

			if (typeof widget.add_tick_callback === 'function') {
				if (widget.get_mapped?.()) {
					animTickId = widget.add_tick_callback((_w: any, clock: any) => {
						if (widget.in_destruction?.()) {
							animTickId = null;
							return GLib?.SOURCE_REMOVE ?? false;
						}
						const keep = step(monotonicNowUs(GLib, clock), clock);
						if (!keep) {
							animTickId = null;
							return GLib?.SOURCE_REMOVE ?? false;
						}
						return GLib?.SOURCE_CONTINUE ?? true;
					});
				} else {
					deferredMapDispose = scope.connect(widget, 'map', () => {
						if (deferredMapDispose) {
							const d = deferredMapDispose;
							deferredMapDispose = null;
							d();
						}
						if (widget.in_destruction?.()) return;
						driveOpacitySpring(target, physics, onFirstFrame, onSettled);
					});
				}
				return;
			}

			// Headless / mock fallback when `add_tick_callback` is unavailable
			fallbackTimerDispose = scope.timeout(16, () => {
				if (widget.in_destruction?.()) {
					fallbackTimerDispose = null;
					return false;
				}
				const keep = step(monotonicNowUs(GLib));
				if (!keep) fallbackTimerDispose = null;
				return keep;
			});
		}

		function startOpenAnimation(fromCurrent = false) {
			stopAnim();
			isClosing = false;
			syncDirectionClass();
			const hasCompositorAlpha = ensureAlphaDriver();
			widget.remove_css_class?.(closeClass);
			syncNoBlur();
			if (typeof widget.set_can_target === 'function') {
				widget.set_can_target(true);
			}

			if (openDurationMs <= 0 || isInstantPopover()) {
				springState.value = 1;
				springState.velocity = 0;
				widget.remove_css_class?.(hiddenClass);
				widget.remove_css_class?.('pop-animating');
				widget.add_css_class?.(openClass);
				applyOpacityFrame(1);
				return;
			}

			if (fromCurrent) {
				// Interruptible mid-flight reversal from closing -> open!
				widget.remove_css_class?.(hiddenClass);
				widget.add_css_class?.(openClass);
				springState.value = Math.max(0.02, Math.min(1, getCurrentOpacity()));
				springState.velocity = Math.max(0, springState.velocity);
				driveOpacitySpring(1, openPhysics, null, () => {
					applyOpacityFrame(1);
				});
				return;
			}

			widget.add_css_class?.(hiddenClass);
			const initOp = hasCompositorAlpha ? 0.02 : 0.16;
			const frame1Op = hasCompositorAlpha ? 0.08 : 0.24;
			springState.value = initOp;
			springState.velocity = 0;
			applyOpacityFrame(initOp);

			driveOpacitySpring(
				1,
				openPhysics,
				() => {
					widget.remove_css_class?.(hiddenClass);
					widget.add_css_class?.(openClass);
					springState.value = frame1Op;
					applyOpacityFrame(frame1Op);
				},
				() => {
					applyOpacityFrame(1);
				}
			);
		}

		function animatedPopup() {
			if (!origPopup) return;
			syncDirectionClass();
			if (openDurationMs <= 0 || isInstantPopover()) {
				stopAnim();
				isClosing = false;
				springState.value = 1;
				springState.velocity = 0;
				widget.remove_css_class?.(hiddenClass);
				widget.remove_css_class?.(closeClass);
				widget.remove_css_class?.('pop-animating');
				widget.add_css_class?.(openClass);
				syncNoBlur();
				widget.set_opacity?.(1);
				if (alphaDriver) alphaDriver.set_opacity?.(1);
			}
			if (isClosing && widget.get_visible?.() && widget.get_mapped?.()) {
				if (savedAutohide !== null) {
					widget.set_autohide?.(savedAutohide);
					savedAutohide = null;
				}
				hookParentMenuButton();
				hookRootOutsideClick();
				startOpenAnimation(true);
				return;
			}
			origPopup();
		}

		function animatedPopdown() {
			if (!origPopdown) return;
			if (
				!widget.get_visible?.() ||
				!widget.get_parent?.() ||
				!widget.get_mapped?.() ||
				closeDurationMs <= 0 ||
				isInstantPopover()
			) {
				resetClosedState();
				if (widget.get_visible?.() && widget.get_parent?.()) {
					try {
						origPopdown();
					} catch {
						// ignore
					}
				}
				return;
			}
			if (isClosing) return;
			stopAnim();
			unhookRootOutsideClick();
			isClosing = true;
			if (savedAutohide === null && typeof widget.get_autohide === 'function' && widget.get_autohide()) {
				savedAutohide = true;
				widget.set_autohide?.(false);
			}
			widget.remove_css_class?.(openClass);
			widget.add_css_class?.(closeClass);
			widget.add_css_class?.(hiddenClass);
			if (typeof widget.set_can_target === 'function') {
				widget.set_can_target(false);
			}

			const currentOpacity = getCurrentOpacity();
			springState.value = Math.max(0.02, Math.min(1, currentOpacity));
			springState.velocity = Math.min(0, springState.velocity);

			driveOpacitySpring(0, closePhysics, null, () => {
				animTickId = null;
				fallbackTimerDispose = null;
				isClosing = false;
				widget.remove_css_class?.(closeClass);
				if (typeof widget.set_can_target === 'function') {
					widget.set_can_target(true);
				}
				if (widget.get_visible?.() && widget.get_parent?.()) {
					try {
						origPopdown();
					} catch {
						// ignore
					}
				}
				if (savedAutohide !== null) {
					widget.set_autohide?.(savedAutohide);
					savedAutohide = null;
				}
				widget.set_opacity?.(1);
				if (alphaDriver) alphaDriver.set_opacity?.(1);
			});
		}

		if (origPopup) {
			widget.__svelteOrigPopup = origPopup;
			widget.popup = animatedPopup;
			scope.add(() => {
				widget.popup = origPopup;
				delete widget.__svelteOrigPopup;
			});
		}

		if (origPopdown) {
			widget.__svelteOrigPopdown = origPopdown;
			widget.popdown = animatedPopdown;
			scope.add(() => {
				widget.popdown = origPopdown;
				delete widget.__svelteOrigPopdown;
			});
		}

		// Intercept Escape key for animated close (managed via SignalScope!)
		if (Gtk?.EventControllerKey && typeof widget.add_controller === 'function') {
			const keyCtrl = new Gtk.EventControllerKey();
			const escVal = Gdk?.KEY_Escape ?? 0xff1b;
			scope.connect(keyCtrl, 'key-pressed', (_c: any, keyval: number) => {
				if (keyval === escVal && widget.get_visible?.()) {
					animatedPopdown();
					return true;
				}
				return false;
			});
			widget.add_controller(keyCtrl);
			scope.add(() => safeRemoveController(widget, keyCtrl));
		}

		// Intercept outside-clicks on the parent window while mapped so autohide closes animate too
		function hookRootOutsideClick() {
			unhookRootOutsideClick();
			if (isInstantPopover()) return;
			if (!Gtk?.GestureClick) return;
			const autohide = typeof widget.get_autohide === 'function' ? widget.get_autohide() : true;
			if (!autohide) return;
			const root = widget.get_root?.();
			if (!root || root === widget || typeof root.add_controller !== 'function') return;

			const rs = new SignalScope();
			rootScope = rs;
			const rootClickCtrl = new Gtk.GestureClick({ button: 0 });
			if (Gtk.PropagationPhase?.CAPTURE !== undefined) {
				rootClickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			}
			rs.connect(rootClickCtrl, 'pressed', (g: any, _n: number, x: number, y: number) => {
				if (!widget.get_visible?.() || !widget.get_mapped?.() || isClosing) return;
				// Verify click is outside popover bounds (on Wayland popovers are separate surfaces,
				// so root clicks are outside, but compute_bounds guards inline/mock cases too)
				try {
					if (typeof widget.compute_bounds === 'function') {
						const res = widget.compute_bounds(root);
						const ok = Array.isArray(res) ? Boolean(res[0]) : false;
						const rect = Array.isArray(res) ? res[1] : null;
						if (ok && rect) {
							const rx = rect.origin?.x ?? 0;
							const ry = rect.origin?.y ?? 0;
							const rw = rect.size?.width ?? 0;
							const rh = rect.size?.height ?? 0;
							if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) return;
						}
					}
					if (typeof root.pick === 'function') {
						let target = root.pick(x, y, Gtk?.PickFlags?.DEFAULT ?? 0);
						for (let depth = 0; depth < 14 && target; depth += 1) {
							if (
								target.has_css_class?.('shell-pill') ||
								target.has_css_class?.('shell-pill-slot') ||
								target.has_css_class?.('bar-pill-slot') ||
								target.has_css_class?.('bar-fallback-pill') ||
								target.has_css_class?.('media-pill')
							) {
								return;
							}
							target = target.get_parent?.();
						}
					}
				} catch {
					// separate surface — treat root click as outside
				}
				if (Gtk.EventSequenceState?.CLAIMED !== undefined) {
					g.set_state?.(Gtk.EventSequenceState.CLAIMED);
				}
				animatedPopdown();
			});
			root.add_controller(rootClickCtrl);
			rs.add(() => safeRemoveController(root, rootClickCtrl));
		}

		// Intercept parent Gtk.MenuButton toggle click while open so clicking the pill also animates closed!
		let parentHooked = false;
		function hookParentMenuButton() {
			if (parentHooked || !Gtk?.GestureClick) return;
			const p = widget.get_parent?.();
			if (!p || !Gtk?.MenuButton || !(p instanceof Gtk.MenuButton)) return;
			const toggle = p.get_first_child?.();
			if (!toggle || typeof toggle.add_controller !== 'function') return;
			parentHooked = true;
			const parentClickCtrl = new Gtk.GestureClick({ button: 1 });
			if (Gtk?.PropagationPhase?.CAPTURE !== undefined) {
				parentClickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			}
			scope.connect(parentClickCtrl, 'pressed', (g: any) => {
				if (widget.get_visible?.() && !isClosing) {
					if (Gtk?.EventSequenceState?.CLAIMED !== undefined) {
						g.set_state?.(Gtk.EventSequenceState.CLAIMED);
					}
					animatedPopdown();
				}
			});
			toggle.add_controller(parentClickCtrl);
			scope.add(() => safeRemoveController(toggle, parentClickCtrl));
		}

		// NOTE: GtkWidget::show is G_SIGNAL_RUN_FIRST, so GTK's C class handler runs
		// gtk_widget_map() BEFORE user 'show' handlers run! Drive entrance exclusively from 'map'.
		scope.connect(widget, 'map', () => {
			hookParentMenuButton();
			hookRootOutsideClick();
			startOpenAnimation();
		});
		scope.connect(widget, 'hide', () => {
			resetClosedState();
		});
		scope.connect(widget, 'unmap', () => {
			resetClosedState();
		});
		scope.connect(widget, 'closed', () => {
			if (!isClosing) resetClosedState();
		});

		widget.add_css_class?.(hiddenClass);

		return () => {
			stopAnim();
			unhookRootOutsideClick();
			teardownAlphaDriver();
			scope.dispose();
		};
	};
}

export {
	createWidgetAnimator,
	getRefreshRateDt,
	type WidgetAnimator,
	type WidgetAnimatorOptions
} from './animator.js';
export {
	elasticTabIndicator,
	type ElasticTabIndicatorOptions
} from './elastic-pill.js';
export {
	specularSpotlight,
	liquidMeterBar,
	wavySeekbar,
	liquidGlassBackdrop,
	type SpecularSpotlightOptions,
	type LiquidMeterOptions,
	type WavySeekbarOptions,
	type LiquidGlassBackdropOptions
} from './gsk-effects.js';
import { clearWidgetChildOffset, setWidgetChildOffset } from './child-transform.js';

export { clearWidgetChildOffset, setWidgetChildOffset };

export interface AnimateMountOptions {
	/** Initial opacity before settling to 1 (default `0.01`). */
	fromOpacity?: number;
	/** Optional initial GPU horizontal offset in pixels before settling to 0. */
	fromX?: number;
	/** Optional initial GPU vertical offset in pixels before settling to 0. */
	fromY?: number;
	/** Spring stiffness (default `340`, overridden when `duration` is set). */
	stiffness?: number;
	/** Spring damping (default `28`, overridden when `duration` is set). */
	damping?: number;
	/** Optional perceptual duration in seconds (computed via `springFromDurationBounce`). */
	duration?: number;
	/** Optional perceptual bounce in `[-1, 1]` when `duration` is set (default `0`). */
	bounce?: number;
	/** CSS class applied before entrance and removed on first frame (e.g. `'enter-from'`). */
	fromClass?: string;
	/** Only play the entrance animation once per widget mount (ignores subsequent re-maps, default `false`). */
	once?: boolean;
}

export interface AnimateWidgetExitOptions {
	/** Target GPU horizontal offset in pixels (default `0`). */
	toX?: number;
	/** Target GPU vertical offset in pixels (default `0`). */
	toY?: number;
	/** Exit animation duration in milliseconds before animation scaling (default `170`). */
	durationMs?: number;
}

/**
 * Interruptible GPU slide+fade exit animation using the shared child-transform driver.
 * Resolves immediately under `prefers-reduced-motion` or when `widget` has no tick callback.
 */
export function animateWidgetExit(
	widget: any,
	options: AnimateWidgetExitOptions = {}
): Promise<void> {
	const toX = options.toX ?? 0;
	const toY = options.toY ?? 0;
	const durationMs = scaleDuration(options.durationMs ?? 170);
	if (
		!widget ||
		durationMs <= 0 ||
		isReducedMotion() ||
		typeof widget.add_tick_callback !== 'function' ||
		!widget.get_mapped?.()
	) {
		return Promise.resolve();
	}

	const GLib = getGI('GLib', '2.0');
	const durationSec = Math.max(0.04, durationMs / 1000);
	return new Promise<void>((resolve) => {
		let finished = false;
		let elapsed = 0;
		let lastUs = 0;
		let tickId: number | null = null;
		let unmapId: number | null = null;

		const done = () => {
			if (finished) return;
			finished = true;
			if (tickId !== null) {
				try {
					widget.remove_tick_callback?.(tickId);
				} catch {
					// ignore
				}
				tickId = null;
			}
			if (unmapId !== null) {
				try {
					widget.disconnect?.(unmapId);
				} catch {
					// ignore
				}
				unmapId = null;
			}
			clearWidgetChildOffset(widget, 'exit');
			resolve();
		};

		try {
			if (typeof widget.connect === 'function') {
				unmapId = widget.connect('unmap', done);
			}
		} catch {
			unmapId = null;
		}

		tickId = widget.add_tick_callback((_w: any, clock: any) => {
			if (finished || widget.in_destruction?.()) {
				done();
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs = monotonicNowUs(GLib, clock);
			const dt =
				lastUs === 0
					? getRefreshRateDt(clock, nowUs, 0)
					: Math.min(0.04, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;
			elapsed += dt;
			const t = Math.min(1, elapsed / durationSec);
			const eased = 1 - Math.pow(1 - t, 3);
			if (toX !== 0 || toY !== 0) {
				setWidgetChildOffset(widget, 'exit', toX * eased, toY * eased);
			}
			widget.set_opacity?.(Math.max(0, 1 - t));
			if (t >= 1) {
				done();
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	});
}

/**
 * Interruptible spring-driven entrance animation for any GTK4 widget or modal overlay.
 * Automatically honors `prefers-reduced-motion`, cancels cleanly on `unmap`, and sleeps
 * at 0.0% CPU once settled (zero per-frame `queue_allocate()` overhead).
 */
export function animateMount(
	options: AnimateMountOptions = {}
): (node: GtkElementNode) => void | (() => void) {
	const fromOpacity = options.fromOpacity ?? 0.01;
	const fromX = options.fromX ?? 0;
	const fromY = options.fromY ?? 0;
	const hasOffset = fromX !== 0 || fromY !== 0;
	const perceptual =
		options.duration !== undefined
			? springFromDurationBounce(options.duration, options.bounce ?? 0)
			: null;
	const stiffness = perceptual?.stiffness ?? options.stiffness ?? 340;
	const damping = perceptual?.damping ?? options.damping ?? 28;
	const fromClass = options.fromClass;
	const once = options.once ?? false;

	return (node: GtkElementNode) => {
		const widget: any = node?.widget ?? node;
		if (!widget || typeof widget.set_opacity !== 'function') return;

		const GLib = getGI('GLib', '2.0');
		const scope = new SignalScope();
		const physics: SpringPhysics = {
			stiffness,
			damping,
			posEps: 0.004,
			velEps: 0.05
		};

		let timerDispose: (() => void) | null = null;
		let tickId: number | null = null;
		let hasPlayed = false;
		const springState: SpringState = { value: hasOffset ? 0 : fromOpacity, velocity: 0 };
		let lastUs = 0;

		function stop() {
			if (tickId !== null) {
				const id = tickId;
				tickId = null;
				try {
					widget.remove_tick_callback?.(id);
				} catch {
					// ignore
				}
			}
			if (timerDispose) {
				const d = timerDispose;
				timerDispose = null;
				d();
			}
			if (hasOffset) {
				clearWidgetChildOffset(widget, 'mount');
			}
			lastUs = 0;
		}

		function start() {
			if (once && hasPlayed) return;
			hasPlayed = true;
			stop();

			if (isReducedMotion()) {
				if (fromClass) widget.remove_css_class?.(fromClass);
				if (hasOffset) clearWidgetChildOffset(widget, 'mount');
				widget.set_opacity(1);
				return;
			}

			springState.value = hasOffset ? 0 : fromOpacity;
			springState.velocity = 0;
			widget.set_opacity(fromOpacity);
			if (hasOffset) {
				setWidgetChildOffset(widget, 'mount', fromX, fromY);
			}
			if (fromClass) widget.add_css_class?.(fromClass);

			let firstFrame = true;
			const hasBlur =
				Boolean(widget.has_css_class?.('blur-target')) ||
				Boolean(widget.get_first_child?.()?.has_css_class?.('blur-target'));
			// Sync blur geometry once on mount — NEVER call queue_allocate() per frame at 180Hz!
			if (hasBlur) widget.queue_allocate?.();

			const stepFrame = (dt: number): boolean => {
				if (firstFrame) {
					firstFrame = false;
					if (fromClass) widget.remove_css_class?.(fromClass);
				}
				const moving = stepSpring(springState, 1, scaleSpringDt(dt), physics);
				if (hasOffset) {
					const p = springState.value;
					const rem = 1 - p;
					setWidgetChildOffset(widget, 'mount', fromX * rem, fromY * rem);
					const op = fromOpacity + (1 - fromOpacity) * Math.max(0, Math.min(1, p));
					widget.set_opacity(Math.max(0.01, Math.min(1, op)));
				} else {
					const clamped = Math.max(0.01, Math.min(1, springState.value));
					widget.set_opacity(clamped);
				}

				if (!moving) {
					if (hasOffset) clearWidgetChildOffset(widget, 'mount');
					widget.set_opacity(1);
					if (hasBlur) widget.queue_allocate?.();
					tickId = null;
					timerDispose = null;
					return false;
				}
				return true;
			};

			if (typeof widget.add_tick_callback === 'function' && widget.get_mapped?.()) {
				lastUs = 0;
				tickId = widget.add_tick_callback((_w: any, clock: any) => {
					const nowUs = monotonicNowUs(GLib, clock);
					const dt =
						lastUs === 0
							? getRefreshRateDt(clock, nowUs, 0)
							: Math.min(0.04, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
					lastUs = nowUs;
					return stepFrame(dt) ? (GLib?.SOURCE_CONTINUE ?? true) : (GLib?.SOURCE_REMOVE ?? false);
				});
				return;
			}

			// Headless / mock fallback
			lastUs = monotonicNowUs(GLib);
			timerDispose = scope.timeout(16, () => {
				const nowUs = monotonicNowUs(GLib);
				const dt = Math.min(0.04, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
				lastUs = nowUs;
				const keep = stepFrame(dt);
				if (!keep) timerDispose = null;
				return keep;
			});
		}

		scope.connect(widget, 'map', start);
		scope.connect(widget, 'unmap', () => {
			stop();
			if (fromClass) widget.remove_css_class?.(fromClass);
		});

		if (widget.get_mapped?.()) {
			start();
		} else if (isReducedMotion()) {
			widget.set_opacity(1);
		}

		return () => {
			stop();
			scope.dispose();
		};
	};
}
