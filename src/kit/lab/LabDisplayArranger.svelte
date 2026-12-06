<script lang="ts">
	/**
	 * Interactive Draggable Multi-Monitor Cairo Canvas (`src/kit/lab/LabDisplayArranger.svelte`).
	 *
	 * Lets users select monitors by click and drag them across a snapping spatial canvas with
	 * live magnetic edge snapping, scale/rotation badges, and collision outlines.
	 */
	import { dragGesture } from '#ui/gestures';
	import { setup } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette } from '#ui/theme';
	import { labState, type VirtualMonitor } from './lab-state.svelte.ts';

	let area: any = null;
	let draggingId: string | null = null;
	let dragOriginX = 0;
	let dragOriginY = 0;
	let canvasW = 540;
	let canvasH = 270;

	const SNAP_PX = 12;

	function roundRect(cr: any, x: number, y: number, w: number, h: number, r: number): void {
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

	function hitTest(px: number, py: number): VirtualMonitor | null {
		for (let i = labState.monitors.length - 1; i >= 0; i--) {
			const m = labState.monitors[i];
			if (px >= m.x && px <= m.x + m.width && py >= m.y && py <= m.y + m.height) {
				return m;
			}
		}
		return null;
	}

	function applyMagneticSnap(moving: VirtualMonitor, nx: number, ny: number): { x: number; y: number } {
		let bestX = nx;
		let bestY = ny;
		let distX = SNAP_PX + 1;
		let distY = SNAP_PX + 1;

		for (const other of labState.monitors) {
			if (other.id === moving.id) continue;
			const xCandidates = [
				other.x,
				other.x + other.width + 8,
				other.x - moving.width - 8,
				other.x + other.width - moving.width
			];
			for (const c of xCandidates) {
				const d = Math.abs(nx - c);
				if (d < distX) {
					distX = d;
					bestX = c;
				}
			}
			const yCandidates = [
				other.y,
				other.y + other.height + 8,
				other.y - moving.height - 8,
				other.y + other.height - moving.height
			];
			for (const c of yCandidates) {
				const d = Math.abs(ny - c);
				if (d < distY) {
					distY = d;
					bestY = c;
				}
			}
		}

		return {
			x: Math.max(12, Math.min(Math.max(20, canvasW - moving.width - 12), Math.round(bestX))),
			y: Math.max(12, Math.min(Math.max(20, canvasH - moving.height - 12), Math.round(bestY)))
		};
	}

	function drawCanvas(w: any, cr: any, width: number, height: number): void {
		canvasW = width;
		canvasH = height;
		const pal = sampleWidgetPalette(w);
		const [fgR, fgG, fgB] = pal.fg;
		const [pr, pg, pb] = pal.primary;
		const [sr, sg, sb] = pal.secondary;
		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'JetBrains Mono');

		// Background snap grid dots
		cr.save();
		cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.14 : 0.12);
		for (let gx = 16; gx < width; gx += 20) {
			for (let gy = 16; gy < height; gy += 20) {
				cr.arc(gx, gy, 1.0, 0, Math.PI * 2);
				cr.fill();
			}
		}

		const rad = corner === 'sharp' ? 0 : corner === 'crisp' ? 4 : 10;

		for (const mon of labState.monitors) {
			const selected = mon.id === labState.selectedMonitorId;

			// Shadow
			roundRect(cr, mon.x, mon.y + 3, mon.width, mon.height, rad);
			cr.setSourceRGBA(0, 0, 0, selected ? 0.36 : 0.2);
			cr.fill();

			// Monitor surface
			roundRect(cr, mon.x, mon.y, mon.width, mon.height, rad);
			if (selected) {
				cr.setSourceRGBA(pr, pg, pb, pal.isLight ? 0.22 : 0.26);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.08 : 0.08);
			}
			cr.fillPreserve();

			cr.setLineWidth(selected ? 2.2 : 1.2);
			if (selected) cr.setSourceRGBA(pr, pg, pb, 0.96);
			else cr.setSourceRGBA(fgR, fgG, fgB, 0.28);
			cr.stroke();

			// Internal mock wallpaper ribbon inside monitor rectangle
			roundRect(cr, mon.x + 6, mon.y + 6, mon.width - 12, mon.height - 12, Math.max(0, rad - 4));
			cr.setSourceRGBA(selected ? sr : fgR, selected ? sg : fgG, selected ? sb : fgB, 0.1);
			cr.fill();

			// Labels
			cr.selectFontFace(monoFont, 0, 1);
			cr.setFontSize(12);
			cr.setSourceRGBA(fgR, fgG, fgB, 0.95);
			const titleExt = cr.textExtents(mon.id);
			cr.moveTo(mon.x + (mon.width - titleExt.width) * 0.5, mon.y + mon.height * 0.5 - 2);
			cr.showText(mon.id);

			cr.selectFontFace(monoFont, 0, 0);
			cr.setFontSize(10);
			cr.setSourceRGBA(fgR, fgG, fgB, 0.68);
			const meta = `${mon.scale}x · ${mon.refreshHz}Hz${mon.rotation !== '0' ? ` · ${mon.rotation}°` : ''}`;
			const mExt = cr.textExtents(meta);
			cr.moveTo(mon.x + (mon.width - mExt.width) * 0.5, mon.y + mon.height * 0.5 + 14);
			cr.showText(meta);
		}
		cr.restore();
	}

	function attachCanvas() {
		return setup((widget: any) => {
			area = widget;

			widget.set_draw_func?.((w: any, cr: any, width: number, height: number) => {
				drawCanvas(w, cr, width, height);
			});

			return () => {
				if (area === widget) area = null;
			};
		});
	}

	$effect(() => {
		void labState.monitors;
		void labState.selectedMonitorId;
		void labState.themeId;
		void labState.mode;
		area?.queue_draw?.();
	});
</script>

<box class="kit-canvas-frame" orientation="vertical" spacing={6} hexpand={true}>
	<drawingarea
		height-request={260}
		hexpand={true}
		cursor="grab"
		accessible-role="img"
		aria-label="Interactive multi-monitor layout canvas"
		{@attach attachCanvas()}
		{@attach dragGesture({
			onStart: (sx, sy) => {
				const hit = hitTest(sx, sy);
				if (hit) {
					labState.selectedMonitorId = hit.id;
					draggingId = hit.id;
					dragOriginX = hit.x;
					dragOriginY = hit.y;
					area?.queue_draw?.();
				} else {
					draggingId = null;
				}
			},
			onMove: (ox, oy) => {
				if (!draggingId) return;
				const idx = labState.monitors.findIndex((m) => m.id === draggingId);
				if (idx < 0) return;
				const mon = labState.monitors[idx];
				const snapped = applyMagneticSnap(mon, dragOriginX + ox, dragOriginY + oy);
				const next = [...labState.monitors];
				next[idx] = { ...mon, x: snapped.x, y: snapped.y };
				labState.monitors = next;
				area?.queue_draw?.();
			},
			onEnd: () => {
				draggingId = null;
			}
		})}
	/>
</box>
