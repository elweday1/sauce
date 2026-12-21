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
	isReducedMotion,
	onFrame,
	scaleSpringDt,
	stepSpring,
	type SpringPhysics,
	type SpringState
} from '#ui/motion';
import { setFixedChildTransform } from '#ui/surface';
import type { DockPosition } from './dock-store.svelte.ts';

interface MagneticItemState {
	key: string;
	button: any;
	fixed: any;
	visual: any;
	scale: SpringState;
	lift: SpringState;
	spread: SpringState;
	dragX: SpringState;
	dragY: SpringState;
	bounce: SpringState;
	scaleTarget: number;
	liftTarget: number;
	spreadTarget: number;
	dragXTarget: number;
	dragYTarget: number;
	dragImmediate: boolean;
	bounceActive: boolean;
	bounceStopAfterHop: number;
	bounceElapsedSec: number;
	bounceHeight: number;
	hasTransform: boolean;
}

const WAVE_PHYS: SpringPhysics = {
	stiffness: 460,
	damping: 32,
	posEps: 0.001,
	velEps: 0.01
};

const LIFT_PHYS: SpringPhysics = {
	stiffness: 420,
	damping: 30,
	posEps: 0.03,
	velEps: 0.2
};

const BOUNCE_PHYS: SpringPhysics = {
	stiffness: 360,
	damping: 14,
	posEps: 0.04,
	velEps: 0.25
};

const MAG_RADIUS = 150;
const MAX_EXTRA_SCALE = 0.52;
const BOUNCE_PERIOD_SEC = 0.56;
const BOUNCE_MAX_HOPS = 3;
const BOUNCE_HEIGHT_PX = 20;

export class MagneticDockWave {
	private surface: any = null;
	private position: DockPosition = 'bottom';
	private items = new Map<string, MagneticItemState>();
	private stopFrame: (() => void) | null = null;
	private pointerMain = -9999;
	private inside = false;
	private targetsDirty = false;
	private disposed = false;

	private draggedKey: string | null = null;
	private draggedUnpinHint = false;

	setDragState(
		draggedKey: string | null,
		dx: number,
		dy: number,
		siblingShifts: ReadonlyMap<string, number>,
		unpinHint = false,
		/** Optional residual offset (in px) to smoothly spring-settle from after a committed reorder. */
		dropResidual?: { key: string; dx: number; dy: number } | null
	): void {
		if (this.disposed) return;
		const isVert = this.position === 'left' || this.position === 'right';
		this.draggedKey = draggedKey;
		this.draggedUnpinHint = unpinHint;
		if (!draggedKey) {
			for (const item of this.items.values()) {
				item.dragImmediate = false;
				item.dragXTarget = 0;
				item.dragYTarget = 0;
				if (dropResidual && item.key === dropResidual.key) {
					// Seed exact remaining pixel offset relative to the NEW slot so drop has zero jump.
					item.dragX.value = dropResidual.dx;
					item.dragX.velocity = 0;
					item.dragY.value = dropResidual.dy;
					item.dragY.velocity = 0;
				} else {
					// Siblings already animated to their shifted positions, which match their new DOM slots.
					item.dragX.value = 0;
					item.dragX.velocity = 0;
					item.dragY.value = 0;
					item.dragY.velocity = 0;
				}
			}
			if (this.inside) {
				this.targetsDirty = true;
			}
			this.ensureTick();
			return;
		}

		// Keep the wave centered on the dragged icon's live position so neighbors expand smoothly
		// using the exact same hover rules with zero jump or separate spring system.
		const dragged = this.items.get(draggedKey);
		if (dragged && !unpinHint && dragged.button && typeof dragged.button.compute_bounds === 'function' && this.surface) {
			try {
				const res = dragged.button.compute_bounds(this.surface);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const bounds = Array.isArray(res) ? res[1] : null;
				if (ok && bounds) {
					const bx = Number(bounds.origin?.x ?? bounds.get_x?.() ?? 0);
					const by = Number(bounds.origin?.y ?? bounds.get_y?.() ?? 0);
					const bw = Number(bounds.size?.width ?? bounds.get_width?.() ?? 0);
					const bh = Number(bounds.size?.height ?? bounds.get_height?.() ?? 0);
					this.inside = true;
					this.pointerMain = isVert ? by + bh * 0.5 + dy : bx + bw * 0.5 + dx;
					this.targetsDirty = true;
				}
			} catch {
				// ignore
			}
		}

		for (const item of this.items.values()) {
			if (item.key === draggedKey) {
				item.dragXTarget = dx;
				item.dragYTarget = dy;
				item.dragX.value = dx;
				item.dragX.velocity = 0;
				item.dragY.value = dy;
				item.dragY.velocity = 0;
				item.dragImmediate = true;
			} else {
				const shift = siblingShifts.get(item.key) ?? 0;
				item.dragXTarget = isVert ? 0 : shift;
				item.dragYTarget = isVert ? shift : 0;
				item.dragImmediate = false;
			}
		}
		this.ensureTick();
	}

	attachSurface(surface: any, position: DockPosition): void {
		if (this.surface && this.surface !== surface) {
			this.stopTick();
		}
		this.surface = surface;
		this.position = position;
	}

	setPosition(position: DockPosition): void {
		this.position = position;
	}

	registerItem(key: string, button: any, fixed: any, visual: any): () => void {
		const state: MagneticItemState = {
			key,
			button,
			fixed,
			visual,
			scale: { value: 1, velocity: 0 },
			lift: { value: 0, velocity: 0 },
			spread: { value: 0, velocity: 0 },
			dragX: { value: 0, velocity: 0 },
			dragY: { value: 0, velocity: 0 },
			bounce: { value: 0, velocity: 0 },
			scaleTarget: 1,
			liftTarget: 0,
			spreadTarget: 0,
			dragXTarget: 0,
			dragYTarget: 0,
			dragImmediate: false,
			bounceActive: false,
			bounceStopAfterHop: BOUNCE_MAX_HOPS,
			bounceElapsedSec: 0,
			bounceHeight: 0,
			hasTransform: false
		};
		this.items.set(key, state);
		return () => {
			const cur = this.items.get(key);
			if (cur === state) {
				this.stopLaunchBounce(key);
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
		this.targetsDirty = true;
		this.ensureTick();
	}

	onPointerLeave(): void {
		if (this.disposed) return;
		this.inside = false;
		this.targetsDirty = false;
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
		item.bounce.velocity = strong ? -300 : -150;
		this.ensureTick();
	}

	/** Starts smooth macOS gravity-arc launch bounce (up to 3 hops or until stopped). */
	startLaunchBounce(key: string): void {
		if (this.disposed || isReducedMotion()) return;
		const item = this.items.get(key);
		if (!item) return;
		item.bounceActive = true;
		item.bounceStopAfterHop = BOUNCE_MAX_HOPS;
		item.bounceElapsedSec = 0;
		item.bounceHeight = 0;
		this.ensureTick();
	}

	/** Lets the active hop finish cleanly at the dock baseline and stops further hops. */
	stopLaunchBounce(key: string): void {
		const item = this.items.get(key);
		if (!item || !item.bounceActive) return;
		const currentHop = Math.floor(item.bounceElapsedSec / BOUNCE_PERIOD_SEC);
		item.bounceStopAfterHop = Math.min(BOUNCE_MAX_HOPS, Math.max(1, currentHop + 1));
	}

	private recomputeTargets(): void {
		if (!this.surface || !this.inside) return;
		const isVert = this.position === 'left' || this.position === 'right';
		const measured: Array<{ item: MagneticItemState; center: number; baseSize: number }> = [];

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
				const vw = (typeof item.visual?.get_width === 'function' ? item.visual.get_width() : 0) || 44;
				const vh = (typeof item.visual?.get_height === 'function' ? item.visual.get_height() : 0) || 44;
				const baseSize = isVert ? vh : vw;

				const dist =
					item.key === this.draggedKey
						? 0
						: Math.abs(center - this.pointerMain);
				const bell =
					item.key === this.draggedKey && this.draggedUnpinHint
						? 0
						: dist < MAG_RADIUS
							? Math.pow(Math.cos((dist / MAG_RADIUS) * Math.PI * 0.5), 2)
							: 0;
				item.scaleTarget =
					item.key === this.draggedKey && this.draggedUnpinHint
						? 0.92
						: 1 + bell * MAX_EXTRA_SCALE;
				item.liftTarget = bell * 6.0;
				item.spreadTarget = 0;
				measured.push({ item, center, baseSize });
			} catch {
				// ignore
			}
		}

		measured.sort((a, b) => a.center - b.center);

		// C0-continuous cumulative neighbor displacement outward from pointer (zero center jump)
		let rightAcc = 0;
		for (let i = 0; i < measured.length; i++) {
			const { item, center, baseSize } = measured[i];
			const half = baseSize * 0.5;
			const delta = center - this.pointerMain;
			const extra = baseSize * (item.scaleTarget - 1);
			if (delta > half) {
				item.spreadTarget = (rightAcc + 0.5 * extra) * 0.55;
				rightAcc += extra;
			} else if (delta >= -half) {
				item.spreadTarget = ((delta / baseSize) * extra) * 0.55;
				rightAcc += (0.5 + delta / baseSize) * extra;
			}
		}

		let leftAcc = 0;
		for (let i = measured.length - 1; i >= 0; i--) {
			const { item, center, baseSize } = measured[i];
			const half = baseSize * 0.5;
			const delta = center - this.pointerMain;
			const extra = baseSize * (item.scaleTarget - 1);
			if (delta < -half) {
				item.spreadTarget = -(leftAcc + 0.5 * extra) * 0.55;
				leftAcc += extra;
			} else if (delta <= half) {
				leftAcc += (0.5 - delta / baseSize) * extra;
			}
		}
	}

	private applyTransforms(): void {
		const isVert = this.position === 'left' || this.position === 'right';
		const liftSign = this.position === 'left' ? 1 : -1;

		for (const item of this.items.values()) {
			const { fixed, visual } = item;
			if (!fixed || !visual) continue;

			const s = item.scale.value;
			const l = item.lift.value - item.bounce.value + item.bounceHeight;
			const sp = item.spread.value;
			const dx = item.dragX.value;
			const dy = item.dragY.value;
			const atRest =
				Math.abs(s - 1) < 0.0015 &&
				Math.abs(l) < 0.04 &&
				Math.abs(sp) < 0.04 &&
				Math.abs(dx) < 0.04 &&
				Math.abs(dy) < 0.04 &&
				!item.dragImmediate &&
				!item.bounceActive;

			if (atRest) {
				if (item.hasTransform) {
					item.hasTransform = false;
					setFixedChildTransform(fixed, visual, null);
				}
				continue;
			}

			const vw = (typeof visual.get_width === 'function' ? visual.get_width() : 0) || 44;
			const vh = (typeof visual.get_height === 'function' ? visual.get_height() : 0) || 44;
			const originX = this.position === 'left' ? 0 : this.position === 'right' ? vw : vw * 0.5;
			const originY = isVert ? vh * 0.5 : vh;
			const tx = (isVert ? liftSign * l : sp) + dx;
			const ty = (isVert ? sp : liftSign * l) + dy;

			setFixedChildTransform(fixed, visual, {
				x: tx,
				y: ty,
				scaleX: s,
				scaleY: s,
				originX,
				originY
			});
			item.hasTransform = true;
		}
	}

	private stopTick(): void {
		if (this.stopFrame) {
			const stop = this.stopFrame;
			this.stopFrame = null;
			stop();
		}
	}

	private ensureTick(): void {
		if (this.stopFrame !== null || !this.surface || this.disposed) return;
		if (typeof this.surface.add_tick_callback !== 'function') return;
		this.stopFrame = onFrame(this.surface, (rawDt) => {
			if (this.disposed) {
				this.stopFrame = null;
				return false;
			}
			if (this.targetsDirty) {
				this.targetsDirty = false;
				if (this.inside) {
					this.recomputeTargets();
				}
			}
			const dt = scaleSpringDt(rawDt);

			let anyMoving = false;
			for (const item of this.items.values()) {
				anyMoving = stepSpring(item.scale, item.scaleTarget, dt, WAVE_PHYS) || anyMoving;
				anyMoving = stepSpring(item.lift, item.liftTarget, dt, LIFT_PHYS) || anyMoving;
				anyMoving = stepSpring(item.spread, item.spreadTarget, dt, LIFT_PHYS) || anyMoving;
				if (!item.dragImmediate) {
					anyMoving = stepSpring(item.dragX, item.dragXTarget, dt, LIFT_PHYS) || anyMoving;
					anyMoving = stepSpring(item.dragY, item.dragYTarget, dt, LIFT_PHYS) || anyMoving;
				} else {
					anyMoving = true;
				}
				anyMoving = stepSpring(item.bounce, 0, dt, BOUNCE_PHYS) || anyMoving;

				if (item.bounceActive) {
					item.bounceElapsedSec += dt;
					const stopAtSec = item.bounceStopAfterHop * BOUNCE_PERIOD_SEC;
					if (item.bounceElapsedSec >= stopAtSec) {
						item.bounceActive = false;
						item.bounceStopAfterHop = BOUNCE_MAX_HOPS;
						item.bounceElapsedSec = 0;
						item.bounceHeight = 0;
					} else {
						const phase = (item.bounceElapsedSec % BOUNCE_PERIOD_SEC) / BOUNCE_PERIOD_SEC;
						item.bounceHeight = BOUNCE_HEIGHT_PX * Math.abs(Math.sin(phase * Math.PI));
						anyMoving = true;
					}
				}
			}

			this.applyTransforms();
			if (!anyMoving && !this.targetsDirty) {
				this.stopFrame = null;
				return false;
			}
			return true;
		});
	}

	dispose(): void {
		this.disposed = true;
		this.targetsDirty = false;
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
