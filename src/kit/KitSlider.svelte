<script lang="ts">
	/**
	 * Custom Cairo Theme-Adaptive Slider (`src/kit/KitSlider.svelte`).
	 * Zero `Gtk.Scale` pop-up grab quirks; smooth drag + keyboard stepping + `step` stops.
	 */
	import { dragGesture } from '#ui/gestures';
	import { setup } from '#ui/surface';
	import { isWidgetFocusVisible, sampleWidgetPalette } from '#ui/theme';

	let {
		value = $bindable(50),
		min = 0,
		max = 100,
		step = 1,
		stops = false,
		size = 'md',
		disabled = false,
		label = 'Slider',
		class: className = '',
		oninput,
		onchange
	}: {
		value?: number;
		min?: number;
		max?: number;
		step?: number;
		stops?: boolean;
		size?: 'sm' | 'md';
		disabled?: boolean;
		label?: string;
		class?: string;
		oninput?: (val: number) => void;
		onchange?: (val: number) => void;
	} = $props();

	let area: any = null;
	let dragging = false;
	let hovered = false;

	function clampSnap(raw: number): number {
		const lo = Math.min(min, max);
		const hi = Math.max(min, max);
		const clamped = Math.min(hi, Math.max(lo, raw));
		const s = step > 0 ? step : 1;
		const snapped = lo + Math.round((clamped - lo) / s) * s;
		return Math.min(hi, Math.max(lo, Number(snapped.toFixed(4))));
	}

	function ratioFor(val: number): number {
		const span = max - min;
		if (span <= 0) return 0;
		return Math.min(1, Math.max(0, (val - min) / span));
	}

	function valueFromX(px: number, width: number): number {
		const pad = size === 'sm' ? 9 : 11;
		const usable = Math.max(1, width - pad * 2);
		const t = Math.min(1, Math.max(0, (px - pad) / usable));
		return clampSnap(min + t * (max - min));
	}

	$effect(() => {
		void value;
		void min;
		void max;
		void disabled;
		void stops;
		area?.queue_draw?.();
	});

	function drawRoundedRect(cr: any, x: number, y: number, w: number, h: number, r: number): void {
		const rad = Math.min(r, w / 2, h / 2);
		if (rad <= 0.2) {
			cr.rectangle(x, y, w, h);
			return;
		}
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function attachSlider() {
		return setup((widget: any) => {
			area = widget;

			if (typeof widget.set_draw_func === 'function') {
				widget.set_draw_func((_w: any, cr: any, width: number, height: number) => {
					const pal = sampleWidgetPalette(widget);
					const [pr, pg, pb] = pal.primary;
					const [onR, onG, onB] = pal.isLight ? [1, 1, 1] : [0.06, 0.08, 0.12];
					const [fgR, fgG, fgB] = pal.fg;

					const pad = size === 'sm' ? 9 : 11;
					const trackH = size === 'sm' ? 5 : 7;
					const trackW = Math.max(10, width - pad * 2);
					const cy = height / 2;
					const ty = cy - trackH / 2;
					const t = ratioFor(value);
					const sharp = widget.has_css_class?.('sharp') || false;
					const trackR = sharp ? 0 : trackH / 2;

					// Trough
					cr.setSourceRGBA(fgR, fgG, fgB, disabled ? 0.08 : 0.16);
					drawRoundedRect(cr, pad, ty, trackW, trackH, trackR);
					cr.fill();

					// Active fill
					const fillW = Math.max(trackH, trackW * t);
					if (t > 0) {
						cr.setSourceRGBA(pr, pg, pb, disabled ? 0.45 : 1.0);
						drawRoundedRect(cr, pad, ty, Math.min(trackW, fillW), trackH, trackR);
						cr.fill();
					}

					// Optional discrete stop markers
					if (stops && step > 0) {
						const count = Math.floor((max - min) / step);
						if (count > 0 && count <= 24) {
							for (let i = 0; i <= count; i++) {
								const sx = pad + (trackW * i) / count;
								cr.setSourceRGBA(fgR, fgG, fgB, i / count <= t ? 0.35 : 0.45);
								cr.arc(sx, cy, 1.5, 0, Math.PI * 2);
								cr.fill();
							}
						}
					}

					// Thumb
					const thumbX = pad + trackW * t;
					const thumbR = (size === 'sm' ? 7 : 8.5) + (dragging ? 1.5 : hovered ? 0.7 : 0);
					if (isWidgetFocusVisible(widget)) {
						cr.setSourceRGBA(pr, pg, pb, 0.38);
						cr.arc(thumbX, cy, thumbR + 4, 0, Math.PI * 2);
						cr.fill();
					}
					cr.setSourceRGBA(fgR, fgG, fgB, disabled ? 0.5 : 1);
					cr.arc(thumbX, cy, thumbR, 0, Math.PI * 2);
					cr.fill();
					cr.setSourceRGBA(pr, pg, pb, disabled ? 0.45 : 1);
					cr.setLineWidth(2);
					cr.arc(thumbX, cy, thumbR - 1, 0, Math.PI * 2);
					cr.stroke();
					void onR;
					void onG;
					void onB;
				});
			}

			return () => {
				if (area === widget) area = null;
			};
		});
	}

	function handleKeyDown(e: { key: string; preventDefault: () => void; stopPropagation: () => void }): boolean {
		if (disabled) return false;
		const s = step > 0 ? step : 1;
		const big = Math.max(s, Math.round((max - min) * 0.1));
		let next: number | null = null;
		if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = clampSnap(value - s);
		else if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = clampSnap(value + s);
		else if (e.key === 'PageDown') next = clampSnap(value - big);
		else if (e.key === 'PageUp') next = clampSnap(value + big);
		else if (e.key === 'Home') next = min;
		else if (e.key === 'End') next = max;
		if (next === null) return false;
		e.preventDefault();
		e.stopPropagation();
		if (next !== value) {
			value = next;
			oninput?.(next);
			onchange?.(next);
		}
		return true;
	}
</script>

<drawingarea
	class="kit-slider {size} {className}"
	height-request={size === 'sm' ? 24 : 30}
	hexpand={true}
	focusable={!disabled}
	sensitive={!disabled}
	cursor={disabled ? 'default' : 'pointer'}
	accessible-role="slider"
	aria-label={label}
	aria-valuenow={value}
	aria-valuemin={min}
	aria-valuemax={max}
	onpointerenter={() => {
		hovered = true;
		area?.queue_draw?.();
	}}
	onpointerleave={() => {
		hovered = false;
		area?.queue_draw?.();
	}}
	onkeydown={handleKeyDown}
	{@attach attachSlider()}
	{@attach dragGesture({
		button: 1,
		onStart: (sx) => {
			if (disabled) return;
			dragging = true;
			const next = valueFromX(sx, Number(area?.get_width?.() ?? 200));
			if (next !== value) {
				value = next;
				oninput?.(next);
			}
			area?.queue_draw?.();
		},
		onMove: (_dx, _dy, x) => {
			if (!dragging || disabled) return;
			const next = valueFromX(x, Number(area?.get_width?.() ?? 200));
			if (next !== value) {
				value = next;
				oninput?.(next);
			}
			area?.queue_draw?.();
		},
		onEnd: () => {
			if (!dragging) return;
			dragging = false;
			onchange?.(value);
			area?.queue_draw?.();
		}
	})}
/>
