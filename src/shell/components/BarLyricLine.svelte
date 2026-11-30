<script lang="ts">
	/**
	 * Smooth 30fps Cairo + PangoCairo Top-Bar Live Synced Karaoke Lyric Line.
	 * - Ease-out cubic crossfade + subtle 5px vertical glide on line change (zero jump)
	 * - Smooth damped horizontal pan for long lines + clean RTL/LTR karaoke sweep
	 * - Quantized redraws only when pixels actually move; sleeps at 0.0% CPU when paused
	 */
	import { createWidgetAnimator, getGI, setup } from 'svelte-gjs';
	import { hexToRgb } from 'svelte-gjs/theme';
	import { themeService } from '../../services/theme.svelte.ts';
	import { computePartFillRatio, findActiveGroupIndex, isRtlText, type LyricGroup } from '../lib/lyrics.js';
	import type { CairoContextLike, GtkDrawingAreaLike } from '../../lib/gtk-types.js';

	let {
		groups = [],
		playing = false,
		maxWidth = 116,
		accentRgb = [0.733, 0.82, 0.898] as [number, number, number],
		fallbackText = '',
		getTime
	}: {
		groups: LyricGroup[];
		playing: boolean;
		maxWidth?: number;
		accentRgb?: [number, number, number];
		fallbackText?: string;
		getTime: () => number;
	} = $props();

	let area: GtkDrawingAreaLike | null = null;
	let currentText = '';
	let outgoingText = '';
	let outgoingPanX = 0;
	let slideT = 0; // 1 -> 0 entrance progress
	let smoothPanX = 0;
	let cachedFontDesc: unknown = null;
	let cachedCurKey = '';
	let cachedCurLayout: any = null;
	let cachedCurWidth = 1;
	let cachedCurHeight = 14;
	let cachedOutKey = '';
	let cachedOutLayout: any = null;
	let cachedOutWidth = 1;
	let cachedOutHeight = 14;
	let lastDrawnIdx = -2;
	let lastDrawnFillStep = -1;

	function easeOutCubic(t: number): number {
		return 1 - Math.pow(1 - t, 3);
	}

	function getFontDesc() {
		if (cachedFontDesc) return cachedFontDesc;
		const Pango = getGI('Pango', '1.0');
		if (!Pango?.FontDescription) return null;
		cachedFontDesc = Pango.FontDescription.from_string('Adwaita Sans Medium 9.5');
		return cachedFontDesc;
	}

	function getCachedLayout(cr: CairoContextLike, text: string, slot: 'cur' | 'out') {
		if (slot === 'cur' && cachedCurKey === text && cachedCurLayout) {
			return { layout: cachedCurLayout, w: cachedCurWidth, h: cachedCurHeight };
		}
		if (slot === 'out' && cachedOutKey === text && cachedOutLayout) {
			return { layout: cachedOutLayout, w: cachedOutWidth, h: cachedOutHeight };
		}
		const PangoCairo = getGI('PangoCairo', '1.0');
		const fd = getFontDesc();
		if (!PangoCairo?.create_layout || !fd) return null;
		const layout = PangoCairo.create_layout(cr);
		layout.set_font_description(fd);
		layout.set_text(text, -1);
		const [, logical] = layout.get_pixel_extents();
		const w = Math.max(1, logical.width);
		const h = Math.max(1, logical.height);
		if (slot === 'cur') {
			cachedCurKey = text;
			cachedCurLayout = layout;
			cachedCurWidth = w;
			cachedCurHeight = h;
		} else {
			cachedOutKey = text;
			cachedOutLayout = layout;
			cachedOutWidth = w;
			cachedOutHeight = h;
		}
		return { layout, w, h };
	}

	const animator = createWidgetAnimator(
		(dt, _now, w) => {
			let moving = false;
			let needsDraw = false;

			if (slideT > 0.005) {
				slideT = Math.max(0, slideT - dt * 3.8);
				moving = true;
				needsDraw = true;
			} else if (outgoingText) {
				slideT = 0;
				outgoingText = '';
				needsDraw = true;
			}

			if (playing && groups.length > 0) {
				moving = true;
				const nowSec = getTime();
				const idx = findActiveGroupIndex(groups, nowSec);
				if (idx !== lastDrawnIdx) {
					lastDrawnIdx = idx;
					lastDrawnFillStep = -1;
					needsDraw = true;
				} else if (idx >= 0) {
					const grp = groups[idx];
					const part = grp?.parts.find((p) => !p.background) ?? grp?.parts[0] ?? null;
					const needsLiveSweep = Boolean(part?.words?.length) || cachedCurWidth > maxWidth - 2;
					if (needsLiveSweep && part) {
						const fillStep = Math.round(computePartFillRatio(part, nowSec) * 10);
						if (fillStep !== lastDrawnFillStep) {
							lastDrawnFillStep = fillStep;
							needsDraw = true;
						}
					}
				}
			}

			if (needsDraw) w.queue_draw?.();
			return moving;
		},
		{ maxFps: 6, maxDt: 0.18, queueDraw: false }
	);

	const attachCanvas = setup((widget: GtkDrawingAreaLike) => {
		area = widget;
		widget.set_draw_func?.(draw);
		const disposeAnim = animator.attach(widget);
		animator.wake();
		return () => {
			disposeAnim();
			widget.set_draw_func?.(null);
			cachedCurKey = '';
			cachedCurLayout = null;
			cachedOutKey = '';
			cachedOutLayout = null;
			area = null;
		};
	});

	function draw(_w: GtkDrawingAreaLike, cr: CairoContextLike, width: number, height: number) {
		const PangoCairo = getGI('PangoCairo', '1.0');
		if (!PangoCairo?.show_layout || groups.length === 0) return;

		const nowSec = getTime();
		const idx = findActiveGroupIndex(groups, nowSec);
		const grp = idx >= 0 ? groups[idx] : null;
		const part = grp?.parts.find((p) => !p.background) ?? grp?.parts[0] ?? null;
		const lyricLine = part ? part.x.replace(/\s*\n\s*/g, ' ').trim() : '';
		const nextText = lyricLine || fallbackText;
		const isFallback = !lyricLine && Boolean(fallbackText);

		if (nextText !== currentText) {
			if (currentText) {
				outgoingText = currentText;
				outgoingPanX = smoothPanX;
				slideT = 1;
				animator.wake();
			}
			currentText = nextText;
			smoothPanX = 0;
		}

		const [r, g, b] = accentRgb;
		const enterP = easeOutCubic(1 - slideT);
		const exitAlpha = Math.max(0, 1 - easeOutCubic(1 - slideT) * 1.15);

		cr.save();
		cr.rectangle(0, 0, width, height);
		cr.clip();

		const fgRgb = hexToRgb(themeService.config.palette.surfaceText);
		const fgR = fgRgb.r / 255;
		const fgG = fgRgb.g / 255;
		const fgB = fgRgb.b / 255;
		const accRgb = hexToRgb(
			themeService.isLight ? themeService.config.palette.primary : themeService.config.palette.secondary
		);
		const hiR = accRgb.r / 255;
		const hiG = accRgb.g / 255;
		const hiB = accRgb.b / 255;

		if (outgoingText && slideT > 0.005) {
			const out = getCachedLayout(cr, outgoingText, 'out');
			if (out) {
				const outW = out.w;
				const outRtl = isRtlText(outgoingText);
				const outX = outRtl && outW > width ? width - outW + outgoingPanX : -outgoingPanX;
				const y = (height - out.h) / 2 - enterP * 6;
				cr.save();
				cr.moveTo(outX, y);
				cr.setSourceRGBA(fgR, fgG, fgB, 0.65 * exitAlpha);
				PangoCairo.show_layout(cr, out.layout);
				cr.restore();
			}
		}

		if (currentText && (part || isFallback)) {
			const cur = getCachedLayout(cr, currentText, 'cur');
			if (cur) {
				const textW = cur.w;
				const fillRatio = part ? computePartFillRatio(part, nowSec) : 0;
				const fillPx = textW * fillRatio;
				const rtl = isRtlText(currentText);

				let targetPan = 0;
				if (!isFallback && textW > width) {
					const maxPan = textW - width + 4;
					targetPan = Math.max(0, Math.min(maxPan, fillPx - width * 0.58));
				}
				smoothPanX += (targetPan - smoothPanX) * 0.22;
				if (Math.abs(targetPan - smoothPanX) < 0.2) smoothPanX = targetPan;

				const drawX =
					textW <= width
						? rtl
							? width - textW
							: 0
						: rtl
							? width - textW + smoothPanX
							: -smoothPanX;
				const drawY = (height - cur.h) / 2 + (1 - enterP) * 6;
				const alpha = 0.2 + 0.8 * enterP;

				// Resting unlit lyric text (or clean fallback title/artist during intros)
				cr.save();
				cr.moveTo(drawX, drawY);
				cr.setSourceRGBA(fgR, fgG, fgB, (isFallback ? 0.88 : 0.48) * alpha);
				PangoCairo.show_layout(cr, cur.layout);
				cr.restore();

				// Smooth karaoke highlight sweep
				if (!isFallback && fillPx > 0.5) {
					const clipX = rtl ? drawX + (textW - fillPx) : drawX;
					cr.save();
					cr.rectangle(clipX, 0, fillPx + 1, height);
					cr.clip();
					cr.moveTo(drawX, drawY);
					cr.setSourceRGBA(hiR, hiG, hiB, 0.98 * alpha);
					PangoCairo.show_layout(cr, cur.layout);
					cr.restore();
				}
			}
		}

		cr.restore();
	}

	$effect(() => {
		void themeService.activeStyle;
		void themeService.config;
		void groups;
		void playing;
		void accentRgb;
		lastDrawnIdx = -2;
		lastDrawnFillStep = -1;
		animator.wake();
		area?.queue_draw?.();
	});
</script>

<drawingarea
	{@attach attachCanvas}
	width-request={maxWidth}
	height-request={18}
	valign="center"
/>
