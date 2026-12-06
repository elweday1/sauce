/**
 * Cairo + VSync Frame-Clock Liquid-Wave Hold-to-Fill Overlay (`src/modules/powermenu/hold-fill.ts`).
 *
 * Renders onto a `<drawingarea>` inside each power card's `<overlay>`:
 * - Multi-harmonic dual-layer animated wave rising smoothly from bottom to top of the card.
 * - Vertical gradient body + luminous caustic crest stroke + soft radial crest bloom.
 * - Locked to `#ui/motion` `onFrame` VSync ticker and drops to 0.0% idle CPU when settled.
 * - Drains back smoothly if released early; invokes `onComplete()` the instant fill hits 1.0.
 */

import Cairo from 'cairo';
import { isReducedMotion, onFrame } from '#ui/motion';
import { theme } from '#ui/theme';

export type HoldFillTone = 'neutral' | 'warn' | 'danger';

export interface HoldFillController {
	bindWidget: (widget: any) => () => void;
	startHold: () => void;
	cancelHold: () => void;
	reset: () => void;
	setTone: (tone: HoldFillTone) => void;
	dispose: () => void;
}

export interface HoldFillOptions {
	tone: HoldFillTone;
	durationMs?: number;
	radius?: number;
	onComplete: () => void;
	onProgress?: (p: number) => void;
}

const TONE_RGB: Record<HoldFillTone, [number, number, number]> = {
	neutral: [0.42, 0.66, 0.98],
	warn: [0.95, 0.67, 0.24],
	danger: [0.94, 0.33, 0.36]
};

function traceRoundedRect(cr: any, w: number, h: number, radius: number): void {
	const r = Math.max(0, Math.min(radius, w * 0.5, h * 0.5));
	cr.newSubPath();
	cr.arc(w - r, r, r, -Math.PI / 2, 0);
	cr.arc(w - r, h - r, r, 0, Math.PI / 2);
	cr.arc(r, h - r, r, Math.PI / 2, Math.PI);
	cr.arc(r, r, r, Math.PI, (3 * Math.PI) / 2);
	cr.closePath();
}

function traceWavePath(
	cr: any,
	w: number,
	h: number,
	baseY: number,
	amp: number,
	phase: number,
	phaseOffset: number,
	freqScale: number
): void {
	const steps = 24;
	cr.newSubPath();
	cr.moveTo(0, h);
	for (let i = 0; i <= steps; i++) {
		const t = i / steps;
		const x = t * w;
		const wave =
			Math.sin(t * Math.PI * 2.1 * freqScale + phase + phaseOffset) * amp +
			Math.cos(t * Math.PI * 3.6 * freqScale - phase * 1.35 + phaseOffset) * (amp * 0.42);
		const y = Math.max(0, Math.min(h, baseY + wave));
		cr.lineTo(x, y);
	}
	cr.lineTo(w, h);
	cr.closePath();
}

function traceCrestPath(cr: any, w: number, h: number, baseY: number, amp: number, phase: number): void {
	const steps = 24;
	cr.newSubPath();
	for (let i = 0; i <= steps; i++) {
		const t = i / steps;
		const x = t * w;
		const wave =
			Math.sin(t * Math.PI * 2.1 + phase) * amp +
			Math.cos(t * Math.PI * 3.6 - phase * 1.35) * (amp * 0.42);
		const y = Math.max(0, Math.min(h, baseY + wave));
		if (i === 0) cr.moveTo(x, y);
		else cr.lineTo(x, y);
	}
}

/**
 * Creates a liquid-wave hold-to-fill animation controller bound to a `<drawingarea>` inside a card's `<overlay>`.
 */
export function createHoldFill(opts: HoldFillOptions): HoldFillController {
	let widget: any = null;
	let progress = 0;
	let holding = false;
	let completed = false;
	let disposed = false;
	let phase = 0;
	let stopFrame: (() => void) | null = null;

	const durationSec = opts.durationMs !== undefined ? Math.max(0.15, opts.durationMs / 1000) : 0.65;
	const drainSec = 0.22;
	const radius = opts.radius ?? 16;
	let tone: HoldFillTone = opts.tone;
	let onComplete: (() => void) | null = opts.onComplete;
	let onProgress: ((p: number) => void) | null = opts.onProgress ?? null;

	function stopTick(): void {
		if (stopFrame) {
			const fn = stopFrame;
			stopFrame = null;
			fn();
		}
	}

	function ensureTick(): void {
		if (stopFrame !== null || !widget || disposed) return;
		stopFrame = onFrame(widget, (dt) => {
			if (disposed || !widget) {
				stopFrame = null;
				return false;
			}

			phase += dt * 7.2;

			if (holding) {
				// Still require a brief deliberate hold even under reduced motion
				const effDuration = isReducedMotion() ? Math.max(durationSec, 0.45) : durationSec;
				progress = Math.min(1, progress + dt / effDuration);
				onProgress?.(progress);
				widget.queue_draw?.();
				if (progress >= 1 && !completed) {
					completed = true;
					holding = false;
					stopFrame = null;
					const cb = onComplete;
					if (cb) queueMicrotask(cb);
					return false;
				}
				return true;
			}

			// Drain smoothly back to 0 when released early
			if (progress > 0) {
				progress = Math.max(0, progress - dt / drainSec);
				onProgress?.(progress);
				widget.queue_draw?.();
				if (progress <= 0.001) {
					progress = 0;
					onProgress?.(0);
					stopFrame = null;
					widget.queue_draw?.();
					return false;
				}
				return true;
			}

			stopFrame = null;
			return false;
		});
	}

	function draw(cr: any, w: number, h: number): void {
		const p = progress;
		if (p <= 0.001 || w <= 2 || h <= 2) return;

		const corner = theme.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = theme.getToken<number>('shape.radius', radius);
		const finish = theme.getToken<string>('material.finish', 'glass');
		const glowAmt = theme.getToken<number>('material.glow', 0.35);
		const motionFeel = theme.getToken<string>('motion.feel', 'smooth');

		const clipRad =
			corner === 'sharp' ? 0 : corner === 'crisp' ? Math.min(4, shapeRadius) : shapeRadius;
		const [r, g, b] = TONE_RGB[tone];

		cr.save();
		if (clipRad > 0.5) {
			traceRoundedRect(cr, w, h, clipRad);
			cr.clip();
		}

		// Visual eased progress: rises from bottom (h) to top (0)
		const fillY = h * (1 - p);
		const edgeTaper = Math.sin(Math.min(1, Math.max(0, p)) * Math.PI);
		const allowWave =
			!isReducedMotion() &&
			motionFeel !== 'instant' &&
			corner !== 'sharp' &&
			(finish === 'glass' || finish === 'tonal');
		const amp = allowWave ? Math.max(0, 5.5 * edgeTaper) : 0;

		// 1. Back translucent wave layer for liquid depth
		if (amp > 0.2) {
			traceWavePath(cr, w, h, Math.max(0, fillY - 2.5), amp * 0.85, phase, 2.1, 0.9);
			cr.setSourceRGBA(r, g, b, 0.28);
			cr.fill();
		}

		// 2. Main liquid body with vertical luminous gradient
		traceWavePath(cr, w, h, fillY, amp, phase, 0, 1.0);
		const grad = new Cairo.LinearGradient(w * 0.5, Math.max(0, fillY - amp), w * 0.5, h);
		grad.addColorStopRGBA(
			0,
			Math.min(1, r * 1.18),
			Math.min(1, g * 1.18),
			Math.min(1, b * 1.18),
			0.72 + 0.18 * p
		);
		grad.addColorStopRGBA(0.45, r, g, b, 0.62 + 0.2 * p);
		grad.addColorStopRGBA(1, r * 0.82, g * 0.82, b * 0.82, 0.48 + 0.28 * p);
		cr.setSource(grad);

		// Subtle radial caustic bloom riding along the wave crest (only when glow > 0.05)
		if (glowAmt > 0.05) {
			cr.fillPreserve();
			cr.save();
			cr.clip();
			const shimmerX = w * (0.5 + 0.28 * Math.sin(phase * 0.65));
			const bloomR = Math.max(w * 0.65, 48);
			cr.translate(shimmerX, fillY + 4);
			cr.scale(1, 0.55);
			const rg = new Cairo.RadialGradient(0, 0, 0, 0, 0, bloomR);
			rg.addColorStopRGBA(0, 1, 1, 1, 0.28 * edgeTaper);
			rg.addColorStopRGBA(1, 1, 1, 1, 0);
			cr.setSource(rg);
			cr.paint();
			cr.restore();
			cr.newPath();
		} else {
			cr.fill();
		}

		// 3. Crisp specular highlight along the top crest of the wave
		if (edgeTaper > 0.04) {
			traceCrestPath(cr, w, h, fillY, amp, phase);
			cr.setLineWidth(1.8);
			cr.setSourceRGBA(1, 1, 1, 0.58 * edgeTaper);
			cr.stroke();
		}

		cr.restore();
	}

	return {
		bindWidget(target: any) {
			widget = target;
			target?.set_draw_func?.((_w: any, cr: any, w: number, h: number) => {
				draw(cr, w, h);
			});
			if (holding || progress > 0.001) {
				ensureTick();
			}
			return () => {
				stopTick();
				try {
					target?.set_draw_func?.(null);
				} catch {
					// ignore
				}
				if (widget === target) widget = null;
			};
		},

		startHold() {
			if (holding || completed || disposed) return;
			holding = true;
			ensureTick();
		},

		cancelHold() {
			if (!holding) return;
			holding = false;
			if (progress > 0.001) {
				ensureTick();
			}
		},

		reset() {
			holding = false;
			completed = false;
			progress = 0;
			stopTick();
			onProgress?.(0);
			widget?.queue_draw?.();
		},

		setTone(nextTone: HoldFillTone) {
			if (tone !== nextTone) {
				tone = nextTone;
				if (progress > 0.001) widget?.queue_draw?.();
			}
		},

		dispose() {
			disposed = true;
			holding = false;
			onComplete = null;
			onProgress = null;
			stopTick();
			widget = null;
		}
	};
}
