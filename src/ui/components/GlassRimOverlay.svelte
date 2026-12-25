<script lang="ts">
	/**
	 * Seamless Token-Driven Surface Rim & Inner Glow Overlay (`src/ui/components/GlassRimOverlay.svelte`).
	 *
	 * Draws a continuous, zero-seam opposing top/bottom Fresnel specular stroke plus a subtle
	 * soft white inset shadow via GPU `Gtk.Snapshot` (`Gsk`), completely avoiding GTK CSS
	 * 4-sided border 45° seams and cardinal corner dots.
	 *
	 * 100% generic and decoupled: callers do not inspect material tokens. All appearance is
	 * driven solely by `desktopStyle` (`material.finish`, `material.sheen`, `material.glow`,
	 * `stroke.width`, `shape.corner`, `shape.radius`). Renders nothing for non-glass themes.
	 */
	import { desktopStyle } from '#ui/theme';
	import { getGI } from '#gtk';
	import {
		createGskCanvasController,
		gskBuildRoundedRectPath,
		gskRect,
		gskRgba,
		gskStrokeOpposingGradient,
		type Rgb01
	} from '../lib/gsk.ts';
	import { resolveSurfaceMaterial } from '../lib/surface-material.ts';

	let {
		type,
		radiusOverride,
		active = false,
		enabled = true
	}: {
		/** Optional GTK container slot (e.g. `"overlay"`). */
		type?: string;
		/** Optional explicit radius (e.g. `999` for full circle/stadium pills). */
		radiusOverride?: number;
		active?: boolean;
		enabled?: boolean;
	} = $props();

	const WHITE: Rgb01 = [1, 1, 1];
	const BLACK: Rgb01 = [0, 0, 0];

	function snapshotDraw(_widget: any, snapshot: any, width: number, height: number): void {
		if (!enabled || !snapshot || width <= 4 || height <= 4) return;

		const desc = resolveSurfaceMaterial(
			(path, fallback) => desktopStyle.getToken(path, fallback),
			{ width, height, active, radiusOverride }
		);
		if (!desc.rim && !desc.innerGlow) return;

		const inset = desc.strokeWidth * 0.5;
		const rw = Math.max(2, width - inset * 2);
		const rh = Math.max(2, height - inset * 2);

		if (desc.innerGlow && typeof snapshot.append_inset_shadow === 'function') {
			const Gsk = getGI('Gsk', '4.0');
			const outerRect = gskRect(0, 0, width, height);
			const glowRgb = desc.innerGlow.mode === 'dark' ? BLACK : WHITE;
			if (Gsk?.RoundedRect && outerRect) {
				const rr = new Gsk.RoundedRect();
				rr.init_from_rect(outerRect, Math.min(desc.radius + inset, Math.min(width, height) * 0.5));
				const ambientRgba = gskRgba(glowRgb, desc.innerGlow.ambientAlpha);
				if (ambientRgba) {
					snapshot.append_inset_shadow(rr, ambientRgba, 0, 0, 0, desc.innerGlow.ambientBlur);
				}
				const topRgba = gskRgba(glowRgb, desc.innerGlow.lipAlpha);
				if (topRgba) {
					snapshot.append_inset_shadow(rr, topRgba, 0, desc.innerGlow.lipOffsetY, 0, desc.innerGlow.lipBlur);
				}
			}
		}

		if (desc.rim) {
			const path = gskBuildRoundedRectPath(inset, inset, rw, rh, desc.radius);
			const bounds = gskRect(-2, -2, width + 4, height + 4);
			if (!path || !bounds) return;

			gskStrokeOpposingGradient(
				snapshot,
				path,
				desc.rim.strokeWidth,
				inset,
				rh,
				desc.rim.topAlpha,
				desc.rim.midAlpha,
				desc.rim.bottomAlpha,
				bounds,
				WHITE,
				desc.rim.lightAngleDeg,
				inset,
				rw
			);
		}
	}

	const canvas = createGskCanvasController(snapshotDraw);

	$effect(() => {
		void radiusOverride;
		void active;
		void enabled;
		void desktopStyle.themeRevision;
		canvas.queueDraw();
	});
</script>

<gsk-canvas
	{type}
	class="shell-glass-rim-overlay"
	hexpand
	vexpand
	halign="fill"
	valign="fill"
	can-target={false}
	{@attach canvas.attach}
/>
