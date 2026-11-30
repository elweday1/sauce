<script lang="ts">
	/**
	 * 180Hz VSync-locked Spring-Physics Circular Progress Gauge rendered with Cairo.
	 * Springs smoothly from 0 -> target whenever the parent popover maps (or whenever `value` updates),
	 * then removes its tick callback automatically (0.0% idle CPU).
	 */
	import { prefersReducedMotion } from 'svelte/motion';
	import { getGI, setup } from 'svelte-gjs';
	import { themeService } from '../services/theme.svelte.ts';

	let {
		value = 0,
		label = '',
		sublabel = '',
		size = 76,
		color = [0.733, 0.82, 0.898] as [number, number, number],
		triggerKey = 0
	}: {
		value: number;
		label?: string;
		sublabel?: string;
		size?: number;
		color?: [number, number, number];
		triggerKey?: number;
	} = $props();

	let area: any = null;
	let displayVal = 0;
	let vel = 0;
	let tickId: number | null = null;
	let lastUs = 0;
	let lastTrigger = -1;

	function draw(_w: any, cr: any, width: number, height: number) {
		const cx = width / 2;
		const cy = height / 2;
		const stroke = Math.max(5.5, size * 0.085);
		const rad = Math.min(width, height) / 2 - stroke - 2;
		const startAngle = -Math.PI / 2;
		const clamped = Math.max(0, Math.min(100, displayVal));
		const endAngle = startAngle + (Math.PI * 2 * clamped) / 100;

		const light = themeService.isLight;

		// Track ring
		cr.save();
		cr.arc(cx, cy, rad, 0, Math.PI * 2);
		cr.setSourceRGBA(light ? 0 : 1, light ? 0 : 1, light ? 0 : 1, light ? 0.1 : 0.09);
		cr.setLineWidth(stroke);
		cr.stroke();
		cr.restore();

		// Active arc + subtle outer glow
		if (clamped > 0.5) {
			cr.save();
			cr.setLineCap(1); // ROUND
			cr.arc(cx, cy, rad, startAngle, endAngle);
			cr.setSourceRGBA(color[0], color[1], color[2], 0.22);
			cr.setLineWidth(stroke + 5);
			cr.stroke();

			cr.arc(cx, cy, rad, startAngle, endAngle);
			cr.setSourceRGBA(color[0], color[1], color[2], 0.96);
			cr.setLineWidth(stroke);
			cr.stroke();

			// Crisp bright tip highlight
			const tx = cx + Math.cos(endAngle) * rad;
			const ty = cy + Math.sin(endAngle) * rad;
			cr.arc(tx, ty, stroke * 0.34, 0, Math.PI * 2);
			cr.setSourceRGBA(1, 1, 1, 0.85);
			cr.fill();
			cr.restore();
		}

		// Centered value text
		cr.save();
		cr.selectFontFace('Adwaita Mono', 0, 1);
		const mainText = `${Math.round(clamped)}%`;
		const fontSize = size * 0.22;
		cr.setFontSize(fontSize);
		const ext = cr.textExtents(mainText);
		cr.setSourceRGBA(light ? 0.1 : 1, light ? 0.1 : 1, light ? 0.1 : 1, 0.96);
		cr.moveTo(
			cx - ext.width / 2 - ext.xBearing,
			cy + (label ? -1 : ext.height / 2)
		);
		cr.showText(mainText);

		if (label) {
			cr.selectFontFace('Adwaita Mono', 0, 0);
			cr.setFontSize(size * 0.135);
			const lext = cr.textExtents(label);
			cr.setSourceRGBA(light ? 0.36 : 0.76, light ? 0.35 : 0.78, light ? 0.33 : 0.82, 0.88);
			cr.moveTo(cx - lext.width / 2 - lext.xBearing, cy + fontSize * 0.72);
			cr.showText(label);
		}
		if (sublabel) {
			cr.setFontSize(size * 0.11);
			const sext = cr.textExtents(sublabel);
			cr.setSourceRGBA(color[0], color[1], color[2], 0.92);
			cr.moveTo(cx - sext.width / 2 - sext.xBearing, cy + fontSize * 1.28);
			cr.showText(sublabel);
		}
		cr.restore();
	}

	function wakeSpring() {
		if (!area) return;
		if (prefersReducedMotion.current) {
			displayVal = Math.max(0, Math.min(100, value));
			vel = 0;
			area.queue_draw?.();
			return;
		}
		if (tickId !== null || typeof area.add_tick_callback !== 'function') return;
		const GLib = getGI('GLib', '2.0');
		lastUs = 0;

		tickId = area.add_tick_callback((w: any, clock: any) => {
			const nowUs = clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? Date.now() * 1000);
			const dt = lastUs === 0 ? 0.016 : Math.min(0.05, Math.max(0.001, (nowUs - lastUs) / 1_000_000));
			lastUs = nowUs;

			const target = Math.max(0, Math.min(100, value));
			const f = -210 * (displayVal - target) - 18.5 * vel;
			vel += f * dt;
			displayVal += vel * dt;

			const settled = Math.abs(displayVal - target) < 0.12 && Math.abs(vel) < 0.8;
			if (settled) {
				displayVal = target;
				vel = 0;
			}
			w.queue_draw?.();
			if (settled) {
				tickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	const attachDraw = setup((widget: any) => {
		area = widget;
		widget.set_draw_func?.(draw);
		wakeSpring();
		return () => {
			if (tickId !== null) {
				try {
					widget.remove_tick_callback?.(tickId);
				} catch {
					// ignore
				}
				tickId = null;
			}
			widget.set_draw_func?.(null);
			area = null;
		};
	});

	$effect(() => {
		const tk = triggerKey;
		void value;
		if (tk !== lastTrigger) {
			lastTrigger = tk;
			// Spring cleanly from 0 whenever the popover re-opens!
			displayVal = 0;
			vel = 0;
		}
		wakeSpring();
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachDraw}
	width-request={size}
	height-request={size}
	valign="center"
	halign="center"
/>
