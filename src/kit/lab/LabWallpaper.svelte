<script lang="ts">
	/**
	 * 0%-CPU Demo Wallpaper Backdrop (`src/kit/lab/LabWallpaper.svelte`).
	 *
	 * Renders onto a pass-through `background` LayerSurface with `blur={false}` so
	 * Wayland `ext-background-effect-v1` frosted glass blur behind `LabBar` and every
	 * `LayerPopover` is vividly visible with zero idle frame ticks.
	 */
	import Cairo from 'cairo';
	import { setup, type UiAttachment } from '#ui/surface';
	import { sampleWidgetPalette } from '#ui/theme';
	import LayerSurface from '../LayerSurface.svelte';
	import { labState } from './lab-state.svelte.ts';

	let areaRef: any = null;

	function drawBackdrop(w: any, cr: any, width: number, height: number): void {
		if (width <= 0 || height <= 0) return;

		const pal = sampleWidgetPalette(w);
		const [pcR, pcG, pcB] = pal.primaryContainer;
		const [pr, pg, pb] = pal.primary;
		const [sr, sg, sb] = pal.secondary;
		const isLight = labState.mode === 'light';
		const [bgR, bgG, bgB] = isLight ? [0.91, 0.94, 0.98] : [0.07, 0.09, 0.14];

		// Diagonal multi-stop base canvas gradient
		const baseGrad = new Cairo.LinearGradient(0, 0, width, height);
		if (isLight) {
			baseGrad.addColorStopRGBA(0, Math.min(1, bgR * 0.85 + pr * 0.16), Math.min(1, bgG * 0.85 + pg * 0.16), Math.min(1, bgB * 0.85 + pb * 0.18), 1);
			baseGrad.addColorStopRGBA(0.5, Math.min(1, bgR * 0.88 + pcR * 0.12), Math.min(1, bgG * 0.88 + pcG * 0.12), Math.min(1, bgB * 0.88 + pcB * 0.12), 1);
			baseGrad.addColorStopRGBA(1, Math.min(1, bgR * 0.8 + pr * 0.2), Math.min(1, bgG * 0.82 + sg * 0.18), Math.min(1, bgB * 0.84 + pb * 0.16), 1);
		} else {
			baseGrad.addColorStopRGBA(0, bgR * 0.65 + pcR * 0.35 + pr * 0.14, bgG * 0.65 + pcG * 0.35 + pg * 0.14, bgB * 0.65 + pcB * 0.35 + pb * 0.2, 1);
			baseGrad.addColorStopRGBA(0.52, bgR * 0.72 + sr * 0.14, bgG * 0.72 + sg * 0.16, bgB * 0.76 + sb * 0.2, 1);
			baseGrad.addColorStopRGBA(1, bgR * 0.6 + pcR * 0.28 + sr * 0.2, bgG * 0.58 + pcG * 0.28 + pg * 0.14, bgB * 0.66 + pcB * 0.32 + pb * 0.24, 1);
		}
		cr.setSource(baseGrad);
		cr.rectangle(0, 0, width, height);
		cr.fill();

		// Vivid radial color orbs positioned along top/bottom/side bars + center for readable frosted blur testing
		const orbs: Array<[number, number, number, [number, number, number, number]]> = [
			[width * 0.18, height * 0.88, Math.min(width, height) * 0.46, [pr, pg, pb, isLight ? 0.26 : 0.34]],
			[width * 0.82, height * 0.84, Math.min(width, height) * 0.44, [sr, sg, sb, isLight ? 0.24 : 0.3]],
			[width * 0.5, height * 0.58, Math.min(width, height) * 0.54, [Math.min(1, pr * 0.65 + 0.35), pg * 0.85, Math.min(1, pb * 0.75 + 0.25), isLight ? 0.2 : 0.24]],
			[width * 0.32, height * 0.14, Math.min(width, height) * 0.38, [sr, sg, sb, isLight ? 0.22 : 0.28]],
			[width * 0.9, height * 0.22, Math.min(width, height) * 0.36, [pr, pg, pb, isLight ? 0.2 : 0.26]]
		];

		for (const [cx, cy, rad, rgba] of orbs) {
			const rg = new Cairo.RadialGradient(cx, cy, 4, cx, cy, rad);
			rg.addColorStopRGBA(0, rgba[0], rgba[1], rgba[2], rgba[3]);
			rg.addColorStopRGBA(0.55, rgba[0], rgba[1], rgba[2], rgba[3] * 0.42);
			rg.addColorStopRGBA(1, rgba[0], rgba[1], rgba[2], 0);
			cr.setSource(rg);
			cr.arc(cx, cy, rad, 0, Math.PI * 2);
			cr.fill();
		}

		// Crisp geometric light ribbons so Wayland blur diffraction is unmistakable behind bars/popovers
		cr.save();
		const stripeCount = 7;
		for (let i = 0; i < stripeCount; i++) {
			const t = i / (stripeCount - 1);
			const x0 = width * (-0.1 + t * 1.15);
			cr.setSourceRGBA(isLight ? 0.12 : 1, isLight ? 0.16 : 1, isLight ? 0.25 : 1, i % 2 === 0 ? 0.08 : 0.045);
			cr.moveTo(x0, 0);
			cr.lineTo(x0 + width * 0.11, 0);
			cr.lineTo(x0 - width * 0.22, height);
			cr.lineTo(x0 - width * 0.33, height);
			cr.closePath();
			cr.fill();
		}

		// Accent horizon lines near top & bottom bar zones to showcase frosted blur edges
		cr.setLineWidth(1.5);
		cr.setSourceRGBA(pr, pg, pb, 0.34);
		cr.moveTo(0, height * 0.92);
		cr.curveTo(width * 0.3, height * 0.85, width * 0.68, height * 0.98, width, height * 0.88);
		cr.stroke();

		cr.setSourceRGBA(sr, sg, sb, 0.3);
		cr.moveTo(0, height * 0.09);
		cr.curveTo(width * 0.35, height * 0.16, width * 0.72, height * 0.04, width, height * 0.12);
		cr.stroke();
		cr.restore();
	}

	function attachDraw(): UiAttachment {
		return setup((widget: any) => {
			areaRef = widget;
			widget.set_draw_func?.((w: any, cr: any, width: number, height: number) => {
				drawBackdrop(w, cr, width, height);
			});
			return () => {
				if (areaRef === widget) areaRef = null;
			};
		});
	}

	$effect(() => {
		void labState.themeId;
		void labState.mode;
		void labState.wallpaperEnabled;
		areaRef?.queue_draw?.();
	});
</script>

<LayerSurface
	open={labState.wallpaperEnabled}
	class="kit-wallpaper-window"
	namespace="sauce-kit-lab-wallpaper"
	layer="background"
	anchor="top right bottom left"
	exclusivity="ignore"
	keymode="none"
	passthrough={true}
	blur={false}
	resizable={true}
>
	<drawingarea hexpand={true} vexpand={true} {@attach attachDraw()} />
</LayerSurface>
