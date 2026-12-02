/**
 * Real-time Gaussian Magnetic Wave Physics for the Wayland App Dock
 * (`src/modules/dock/magnetic-wave.ts`).
 *
 * Drives continuous cursor-tracked magnification, perpendicular spring lift, subtle
 * neighbor spread, and tactile spring launch bounce on `Gdk.FrameClock` VSync via
 * pure GPU `Gtk.Fixed.set_child_transform(visual, Gsk.Transform)` — ZERO CSS reloads,
 * ZERO style invalidation, ZERO layout passes, and 0.0% idle CPU once settled.
 */

import {
	getGI,
	getRefreshRateDt,
	isReducedMotion,
	scaleSpringDt,
	stepSpring,
	type SpringPhysics,
	type SpringState
} from '#gtk';
import type { DockPosition } from './dock-store.svelte.ts';

interface MagneticItemState {
	key: string;
	button: any;
	fixed: any;
	visual: any;
	scale: SpringState;
	lift: SpringState;
	spread: SpringState;
	bounce: SpringState;
	scaleTarget: number;
	liftTarget: number;
	spreadTarget: number;
	hasTransform: boolean;
}

const WAVE_PHYS: SpringPhysics = {
	stiffness: 340,
	damping: 25,
	posEps: 0.0015,
	velEps: 0.015
};

const LIFT_PHYS: SpringPhysics = {
	stiffness: 320,
	damping: 24,
	posEps: 0.03,
	velEps: 0.2
};

const BOUNCE_PHYS: SpringPhysics = {
	stiffness: 380,
	damping: 15,
	posEps: 0.04,
	velEps: 0.25
};

export class MagneticDockWave {
	private surface: any = null;
	private position: DockPosition = 'bottom';
	private items = new Map<string, MagneticItemState>();
	private tickId: number | null = null;
	private lastUs = 0;
	private pointerMain = -9999;
	private inside = false;
	private disposed = false;

	attachSurface(surface: any, position: DockPosition): void {
		this.surface = surface;
		this.position = position;
	}

	setPosition(position: DockPosition): void {
		this.position = position;
	}

	registerItem(key: string, button: any, fixed: any, visual: any): () => void {
		const Gtk = getGI('Gtk', '4.0');
		if (fixed?.set_overflow && Gtk?.Overflow?.VISIBLE !== undefined) {
			try {
				fixed.set_overflow(Gtk.Overflow.VISIBLE);
			} catch {
				// ignore
			}
		}
		const state: MagneticItemState = {
			key,
			button,
			fixed,
			visual,
			scale: { value: 1, velocity: 0 },
			lift: { value: 0, velocity: 0 },
			spread: { value: 0, velocity: 0 },
			bounce: { value: 0, velocity: 0 },
			scaleTarget: 1,
			liftTarget: 0,
			spreadTarget: 0,
			hasTransform: false
		};
		this.items.set(key, state);
		return () => {
			const cur = this.items.get(key);
			if (cur === state) {
				this.items.delete(key);
				if (state.hasTransform && fixed?.set_child_transform && visual) {
					try {
						fixed.set_child_transform(visual, null);
					} catch {
						// ignore
					}
				}
			}
		};
	}

	onPointerMotion(x: number, y: number): void {
		if (this.disposed || isReducedMotion()) return;
		this.inside = true;
		this.pointerMain = this.position === 'bottom' ? x : y;
		this.recomputeTargets();
		this.ensureTick();
	}

	onPointerLeave(): void {
		if (this.disposed) return;
		this.inside = false;
		this.pointerMain = -9999;
		for (const item of this.items.values()) {
			item.scaleTarget = 1;
			item.liftTarget = 0;
			item.spreadTarget = 0;
		}
		this.ensureTick();
	}

	triggerBounce(key: string, strong = false): void {
		if (this.disposed || isReducedMotion()) return;
		const item = this.items.get(key);
		if (!item) return;
		item.bounce.velocity = strong ? -265 : -135;
		this.ensureTick();
	}

	private recomputeTargets(): void {
		if (!this.surface || !this.inside) return;
		const isVert = this.position === 'left' || this.position === 'right';
		const sigma = 74;
		const twoSigmaSq = 2 * sigma * sigma;

		for (const item of this.items.values()) {
			const btn = item.button;
			if (!btn || typeof btn.compute_bounds !== 'function') continue;
			try {
				const res = btn.compute_bounds(this.surface);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const bounds = Array.isArray(res) ? res[1] : null;
				if (!ok || !bounds) continue;
				const bx = Number(bounds.origin?.x ?? bounds.get_x?.() ?? 0);
				const by = Number(bounds.origin?.y ?? bounds.get_y?.() ?? 0);
				const bw = Number(bounds.size?.width ?? bounds.get_width?.() ?? 0);
				const bh = Number(bounds.size?.height ?? bounds.get_height?.() ?? 0);
				const center = isVert ? by + bh * 0.5 : bx + bw * 0.5;
				const delta = center - this.pointerMain;
				const dist = Math.abs(delta);
				const g = Math.exp(-(dist * dist) / twoSigmaSq);
				item.scaleTarget = 1 + g * 0.16;
				item.liftTarget = g * 5.0;
				const spreadGauss = g * (1 - g) * 4;
				item.spreadTarget = dist > 4 ? Math.sign(delta) * spreadGauss * 1.6 : 0;
			} catch {
				// ignore
			}
		}
	}

	private applyTransforms(): void {
		const Gsk = getGI('Gsk', '4.0');
		const Graphene = getGI('Graphene', '1.0');
		if (!Gsk?.Transform || !Graphene?.Point) return;

		const isVert = this.position === 'left' || this.position === 'right';
		const liftSign = this.position === 'left' ? 1 : -1;

		for (const item of this.items.values()) {
			const { fixed, visual } = item;
			if (!fixed || !visual || typeof fixed.set_child_transform !== 'function') continue;

			const s = item.scale.value;
			const l = item.lift.value - item.bounce.value;
			const sp = item.spread.value;
			const atRest = Math.abs(s - 1) < 0.0015 && Math.abs(l) < 0.04 && Math.abs(sp) < 0.04;

			if (atRest) {
				if (item.hasTransform) {
					item.hasTransform = false;
					try {
						fixed.set_child_transform(visual, null);
					} catch {
						// ignore
					}
				}
				continue;
			}

			const vw = typeof visual.get_width === 'function' ? visual.get_width() : 44;
			const vh = typeof visual.get_height === 'function' ? visual.get_height() : 44;
			const cx = vw * 0.5;
			const cy = vh * 0.5;
			const tx = isVert ? liftSign * l : sp;
			const ty = isVert ? sp : liftSign * l;

			try {
				const pTo = new Graphene.Point();
				pTo.init(cx + tx, cy + ty);
				const pBack = new Graphene.Point();
				pBack.init(-cx, -cy);
				const transform = new Gsk.Transform().translate(pTo).scale(s, s).translate(pBack);
				fixed.set_child_transform(visual, transform);
				item.hasTransform = true;
			} catch {
				// ignore
			}
		}
	}

	private stopTick(): void {
		if (this.tickId !== null && this.surface) {
			const id = this.tickId;
			this.tickId = null;
			try {
				this.surface.remove_tick_callback?.(id);
			} catch {
				// ignore
			}
		}
	}

	private ensureTick(): void {
		if (this.tickId !== null || !this.surface || this.disposed) return;
		if (typeof this.surface.add_tick_callback !== 'function') return;
		const GLib = getGI('GLib', '2.0');
		this.lastUs = 0;
		this.tickId = this.surface.add_tick_callback((_w: any, clock: any) => {
			if (this.disposed) {
				this.tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs = clock?.get_frame_time?.() ?? 0;
			const rawDt =
				this.lastUs > 0 && nowUs > this.lastUs
					? Math.min(0.04, Math.max(0.001, (nowUs - this.lastUs) / 1_000_000))
					: getRefreshRateDt(clock, nowUs, 0.016);
			this.lastUs = nowUs;
			const dt = scaleSpringDt(rawDt);

			let anyMoving = false;
			for (const item of this.items.values()) {
				anyMoving = stepSpring(item.scale, item.scaleTarget, dt, WAVE_PHYS) || anyMoving;
				anyMoving = stepSpring(item.lift, item.liftTarget, dt, LIFT_PHYS) || anyMoving;
				anyMoving = stepSpring(item.spread, item.spreadTarget, dt, LIFT_PHYS) || anyMoving;
				anyMoving = stepSpring(item.bounce, 0, dt, BOUNCE_PHYS) || anyMoving;
			}

			this.applyTransforms();
			if (!anyMoving) {
				this.tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	dispose(): void {
		this.disposed = true;
		this.stopTick();
		for (const item of this.items.values()) {
			if (item.hasTransform && item.fixed?.set_child_transform && item.visual) {
				try {
					item.fixed.set_child_transform(item.visual, null);
				} catch {
					// ignore
				}
			}
		}
		this.items.clear();
		this.surface = null;
	}
}
