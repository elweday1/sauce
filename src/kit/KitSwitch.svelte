<script lang="ts">
	/**
	 * VSync Spring-Animated Cairo Switch Primitive (`src/kit/KitSwitch.svelte`).
	 *
	 * Replaces stock `Gtk.Switch` so crisp/brutalist radii, `0ms` reduced motion, and
	 * fluid spring knob travel render identically across all themes while sleeping at 0% idle CPU.
	 */
	import { untrack } from 'svelte';
	import { clickGesture } from '#ui/gestures';
	import { setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette } from '#ui/theme';
	import {
		isReducedMotion,
		onFrame,
		scaleSpringDt,
		stepSpring,
		type SpringPhysics,
		type SpringState
	} from '#ui/motion';

	let {
		checked = $bindable(false),
		disabled = false,
		reduceMotion = false,
		label = 'Toggle',
		class: className = '',
		onchange
	}: {
		checked?: boolean;
		disabled?: boolean;
		reduceMotion?: boolean;
		label?: string;
		class?: string;
		onchange?: (next: boolean) => void;
	} = $props();

	let areaRef: any = null;
	let hovered = false;
	let stopFrame: (() => void) | null = null;
	const initialPos = untrack(() => (checked ? 1 : 0));
	const springState: SpringState = { value: initialPos, velocity: 0 };
	let targetPos = initialPos;

	const PHYSICS: SpringPhysics = {
		stiffness: 440,
		damping: 30,
		posEps: 0.004,
		velEps: 0.04
	};

	const isInstant = $derived(reduceMotion || isReducedMotion());

	function stopTick(): void {
		if (stopFrame) {
			stopFrame();
			stopFrame = null;
		}
	}

	function kickAnimation(nextTarget: number): void {
		targetPos = nextTarget;
		const w = areaRef;
		if (!w) {
			springState.value = nextTarget;
			springState.velocity = 0;
			return;
		}
		if (isInstant || typeof w.add_tick_callback !== 'function' || !w.get_mapped?.()) {
			stopTick();
			springState.value = nextTarget;
			springState.velocity = 0;
			w.queue_draw?.();
			return;
		}
		if (stopFrame !== null) return;
		stopFrame = onFrame(w, (dt) => {
			const moving = stepSpring(springState, targetPos, scaleSpringDt(dt), PHYSICS);
			w.queue_draw?.();
			if (!moving) {
				stopFrame = null;
				return false;
			}
			return true;
		});
	}

	$effect(() => {
		const nextTarget = checked ? 1 : 0;
		kickAnimation(nextTarget);
	});

	function drawRoundedRect(cr: any, x: number, y: number, w: number, h: number, r: number): void {
		const rad = Math.max(0, Math.min(r, Math.min(w, h) * 0.5));
		if (rad <= 0.5) {
			cr.rectangle(x, y, w, h);
			return;
		}
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (Math.PI * 3) / 2);
		cr.closePath();
	}

	function drawSwitch(w: any, cr: any, width: number, height: number): void {
		if (width <= 4 || height <= 4) return;
		const pal = sampleWidgetPalette(w);
		const [fgR, fgG, fgB] = pal.fg;
		const [pr, pg, pb] = pal.primary;
		const [onR, onG, onB] = pal.isLight ? [1, 1, 1] : [0.06, 0.08, 0.12];
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');

		const t = Math.max(0, Math.min(1, springState.value));
		const overshoot = Math.max(-0.15, Math.min(1.15, springState.value));
		const pad = 1.5;
		const trackW = width - pad * 2;
		const trackH = height - pad * 2;
		const trackR = corner === 'sharp' ? 0 : corner === 'crisp' ? 3 : trackH * 0.5;

		// Track fill
		const offR = pal.isLight ? fgR * 0.12 + 0.72 : fgR * 0.16;
		const offG = pal.isLight ? fgG * 0.12 + 0.74 : fgG * 0.16;
		const offB = pal.isLight ? fgB * 0.12 + 0.78 : fgB * 0.18;
		const tr = offR + (pr - offR) * t;
		const tg = offG + (pg - offG) * t;
		const tb = offB + (pb - offB) * t;
		const baseAlpha = disabled ? 0.42 : (0.28 + 0.68 * t + (hovered ? 0.06 : 0));

		drawRoundedRect(cr, pad, pad, trackW, trackH, trackR);
		cr.setSourceRGBA(tr, tg, tb, Math.min(1, baseAlpha));
		cr.fillPreserve();

		// Hairline rim
		cr.setLineWidth(1);
		cr.setSourceRGBA(
			t > 0.5 ? pr : fgR,
			t > 0.5 ? pg : fgG,
			t > 0.5 ? pb : fgB,
			disabled ? 0.2 : t > 0.5 ? 0.7 : 0.24 + (hovered ? 0.16 : 0)
		);
		cr.stroke();

		// Thumb geometry (subtle pill stretch near midpoint + hover lift)
		const inset = 3.5;
		const knobH = trackH - inset * 2;
		const stretch = Math.sin(t * Math.PI) * 3.5;
		const knobW = knobH + stretch + (hovered && !disabled ? 1.0 : 0);
		const minX = pad + inset;
		const maxX = pad + trackW - inset - knobW;
		const knobX = minX + (maxX - minX) * overshoot;
		const knobY = pad + inset;
		const knobR = corner === 'sharp' ? 0 : corner === 'crisp' ? 2 : knobH * 0.5;

		// Soft knob drop shadow
		if (!pal.highContrast) {
			drawRoundedRect(cr, knobX, knobY + 1, knobW, knobH, knobR);
			cr.setSourceRGBA(0, 0, 0, disabled ? 0.12 : 0.28);
			cr.fill();
		}

		// Knob body
		drawRoundedRect(cr, knobX, knobY, knobW, knobH, knobR);
		const kr = fgR * (1 - t) + onR * t;
		const kg = fgG * (1 - t) + onG * t;
		const kb = fgB * (1 - t) + onB * t;
		cr.setSourceRGBA(kr, kg, kb, disabled ? 0.5 : 0.96);
		cr.fill();
	}

	function toggle(): void {
		if (disabled) return;
		const next = !checked;
		checked = next;
		onchange?.(next);
	}

	function attachCanvas() {
		return setup((widget: any) => {
			areaRef = widget;
			const scope = new SignalScope();
			widget.set_draw_func?.((w: any, cr: any, width: number, height: number) => {
				drawSwitch(w, cr, width, height);
			});
			scope.connect(widget, 'map', () => {
				if (Math.abs(springState.value - targetPos) > 0.004) {
					kickAnimation(targetPos);
				} else {
					widget.queue_draw?.();
				}
			});
			scope.connect(widget, 'unmap', () => stopTick());
			scope.add(() => {
				stopTick();
				if (areaRef === widget) areaRef = null;
			});
			return () => scope.dispose();
		});
	}
</script>

<box
	class="kit-switch {className}"
	class:disabled
	focusable={!disabled}
	sensitive={!disabled}
	accessible-role="switch"
	aria-label={label}
	aria-checked={checked}
	cursor={disabled ? 'default' : 'pointer'}
	valign="center"
	halign="end"
	{@attach clickGesture(toggle)}
	onkeydown={(e) => {
		if (disabled) return false;
		if (e.key === ' ' || e.key === 'Enter') {
			e.preventDefault();
			toggle();
			return true;
		}
		return false;
	}}
	onpointerenter={() => {
		hovered = true;
		areaRef?.queue_draw?.();
	}}
	onpointerleave={() => {
		hovered = false;
		areaRef?.queue_draw?.();
	}}
>
	<drawingarea
		width-request={46}
		height-request={26}
		{@attach attachCanvas()}
	/>
</box>
