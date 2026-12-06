<script lang="ts">
	/**
	 * Interactive Multi-Monitor Arrangement Canvas (`src/modules/displays/MonitorLayoutCanvas.svelte`).
	 *
	 * Implements desktop-grade (GNOME `CcDisplayArrangement` / macOS) display arrangement:
	 * - Generous 4-sided viewport breathing room so monitors can be dragged freely to any side
	 *   (left, right, top, bottom) without clipping or camera-zoom feedback loops.
	 * - Live perimeter-gliding snap on every drag frame (zero overlap, zero floating gap,
	 *   zero teleportation on drop) with magnetic notches for Top / Center / Bottom / Left / Right
	 *   alignment and a glowing accent contact-seam indicator.
	 * - Zero Svelte reactive churn during 120Hz pointer motion (mutable drag state -> 1 `queue_draw`).
	 * - Smooth VSync-paced ease-out camera re-centering on `drag-end` and preset selection.
	 */
	import { dragGesture } from '#ui/gestures';
	import { onFrame } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { sampleWidgetPalette } from '#ui';
	import type { OutputInfo } from './deps.types.ts';

	let {
		outputs = [],
		focusedOutput = null,
		onSelectOutput,
		onApplyPositions
	}: {
		outputs: readonly OutputInfo[];
		focusedOutput?: string | null;
		onSelectOutput?: (name: string) => void;
		onApplyPositions?: (positions: Record<string, { x: number; y: number }>) => void;
	} = $props();

	interface Rect {
		name: string;
		x: number;
		y: number;
		w: number;
		h: number;
		scale: number;
		refreshHz: number;
		enabled: boolean;
	}

	interface ViewTransform {
		scale: number;
		offsetX: number;
		offsetY: number;
	}

	interface ContactSeam {
		x1: number;
		y1: number;
		x2: number;
		y2: number;
	}

	let areaWidget: any = null;
	let selectedName = $state<string | null>(null);

	// Plain mutable drag + camera state (zero Svelte reactivity overhead during 120Hz motion)
	let activeDragName: string | null = null;
	let dragStartLogical = { x: 0, y: 0 };
	let dragLivePos: { x: number; y: number } | null = null;
	let dragSeam: ContactSeam | null = null;
	let dragFrozenTransform: ViewTransform | null = null;

	// Current rendered camera transform + smooth ease-out re-center animation
	let currentTransform: ViewTransform | null = null;
	let animFrom: ViewTransform | null = null;
	let animTo: ViewTransform | null = null;
	let stopEaseFrame: (() => void) | null = null;
	const ANIM_DURATION_SEC = 0.18; // 180ms smooth ease-out

	function isRotatedTransform(transform: OutputInfo['transform']): boolean {
		return (
			transform === '90' ||
			transform === '270' ||
			transform === 'flipped-90' ||
			transform === 'flipped-270'
		);
	}

	function resolveLogicalDimensions(o: OutputInfo): { w: number; h: number } {
		const scale = o.scale > 0 ? o.scale : 1;
		const explicitW = (o as { logicalWidth?: number }).logicalWidth;
		const explicitH = (o as { logicalHeight?: number }).logicalHeight;
		if (explicitW && explicitW > 0 && explicitH && explicitH > 0) {
			return { w: Math.max(320, Math.round(explicitW)), h: Math.max(200, Math.round(explicitH)) };
		}

		let rawW = o.width;
		let rawH = o.height;
		// Compositors differ: Niri reports already-logical `width`/`height`, whereas Hyprland reports
		// physical pixels. Detect physical dimensions by comparing against the active/preferred mode.
		if (scale > 1.01 && rawW > 0 && rawH > 0 && Array.isArray(o.modes) && o.modes.length > 0) {
			const curMode = o.modes.find((m) => m.current) ?? o.modes.find((m) => m.preferred) ?? o.modes[0];
			if (curMode && curMode.width > 0 && curMode.height > 0) {
				const rotated = isRotatedTransform(o.transform);
				const physW = rotated ? curMode.height : curMode.width;
				const physH = rotated ? curMode.width : curMode.height;
				if (Math.abs(rawW - physW) <= 2 && Math.abs(rawH - physH) <= 2) {
					rawW = rawW / scale;
					rawH = rawH / scale;
				}
			}
		}

		return {
			w: Math.max(320, Math.round(rawW || 1920)),
			h: Math.max(200, Math.round(rawH || 1080))
		};
	}

	const baseRects = $derived.by<Rect[]>(() =>
		outputs.map((o) => {
			const scale = o.scale > 0 ? o.scale : 1;
			const { w, h } = resolveLogicalDimensions(o);
			return {
				name: o.name,
				x: Math.round(o.x ?? 0),
				y: Math.round(o.y ?? 0),
				w,
				h,
				scale,
				refreshHz: Math.round(o.refreshHz ?? 60),
				enabled: o.enabled !== false
			};
		})
	);

	/** Returns the live rects including the currently dragged monitor's preview position. */
	function getRenderRects(): Rect[] {
		if (!activeDragName || !dragLivePos) return baseRects;
		return baseRects.map((r) =>
			r.name === activeDragName ? { ...r, x: dragLivePos!.x, y: dragLivePos!.y } : r
		);
	}

	/**
	 * Computes a centered viewport transform with generous 4-sided breathing room so monitors
	 * can always be dragged above, below, left, or right of stationary displays without clipping.
	 */
	function computeTargetTransform(canvasW: number, canvasH: number, list: readonly Rect[]): ViewTransform {
		if (list.length === 0) return { scale: 0.06, offsetX: canvasW / 2, offsetY: canvasH / 2 };
		let minX = Infinity;
		let minY = Infinity;
		let maxX = -Infinity;
		let maxY = -Infinity;
		let maxMonW = 0;
		let maxMonH = 0;
		for (const r of list) {
			minX = Math.min(minX, r.x);
			minY = Math.min(minY, r.y);
			maxX = Math.max(maxX, r.x + r.w);
			maxY = Math.max(maxY, r.y + r.h);
			maxMonW = Math.max(maxMonW, r.w);
			maxMonH = Math.max(maxMonH, r.h);
		}
		const spanW = Math.max(640, maxX - minX);
		const spanH = Math.max(400, maxY - minY);
		// Reserve extra space around the arrangement for smooth 4-sided orbiting when 2+ monitors exist
		const virtualW = list.length > 1 ? Math.max(spanW + maxMonW * 0.85, maxMonW * 2.6) : spanW * 1.4;
		const virtualH = list.length > 1 ? Math.max(spanH + maxMonH * 1.15, maxMonH * 2.4) : spanH * 1.6;
		const pad = 16;
		const scale = Math.min((canvasW - pad * 2) / virtualW, (canvasH - pad * 2) / virtualH, 0.095);
		const centerX = (minX + maxX) / 2;
		const centerY = (minY + maxY) / 2;
		return {
			scale,
			offsetX: canvasW / 2 - centerX * scale,
			offsetY: canvasH / 2 - centerY * scale
		};
	}

	function stopCameraEase(): void {
		if (stopEaseFrame) {
			stopEaseFrame();
			stopEaseFrame = null;
		}
		animFrom = null;
		animTo = null;
	}

	function startCameraEase(): void {
		if (!areaWidget) return;
		stopCameraEase();
		const w = areaWidget.get_width?.() ?? 0;
		const h = areaWidget.get_height?.() ?? 0;
		if (w <= 0 || h <= 0 || !currentTransform) {
			areaWidget.queue_draw?.();
			return;
		}
		const target = computeTargetTransform(w, h, baseRects);
		const from = { ...currentTransform };
		const delta =
			Math.abs(target.scale - from.scale) * 1000 +
			Math.abs(target.offsetX - from.offsetX) +
			Math.abs(target.offsetY - from.offsetY);
		if (delta < 0.8) {
			currentTransform = target;
			areaWidget.queue_draw?.();
			return;
		}
		animFrom = from;
		animTo = target;
		stopEaseFrame = onFrame(areaWidget, (_dt, elapsedSec) => {
			const rawT = Math.min(1, Math.max(0, elapsedSec / ANIM_DURATION_SEC));
			// Cubic ease-out
			const eased = 1 - Math.pow(1 - rawT, 3);
			if (animFrom && animTo) {
				currentTransform = {
					scale: animFrom.scale + (animTo.scale - animFrom.scale) * eased,
					offsetX: animFrom.offsetX + (animTo.offsetX - animFrom.offsetX) * eased,
					offsetY: animFrom.offsetY + (animTo.offsetY - animFrom.offsetY) * eased
				};
			}
			areaWidget?.queue_draw?.();
			if (rawT >= 1) {
				stopEaseFrame = null;
				animFrom = null;
				animTo = null;
				return false;
			}
			return true;
		});
	}

	/**
	 * GNOME `CcDisplayArrangement` / macOS perimeter-gliding solver:
	 * Given the raw pointer-driven target position `(rawX, rawY)` for `name`, projects it onto
	 * the closest non-overlapping flush edge of the stationary monitors, with magnetic alignment
	 * notches for Top, Center, Bottom (horizontal edges) and Left, Center, Right (vertical edges).
	 */
	function solvePerimeterSnap(
		name: string,
		rawX: number,
		rawY: number,
		scale: number
	): { pos: { x: number; y: number }; seam: ContactSeam | null } {
		const me = baseRects.find((r) => r.name === name);
		const others = baseRects.filter((r) => r.name !== name);
		if (!me || others.length === 0) {
			return { pos: { x: Math.round(rawX), y: Math.round(rawY) }, seam: null };
		}

		// Magnetic notch threshold (~12 canvas pixels in logical units)
		const NOTCH = Math.max(64, Math.round(12 / Math.max(0.015, scale)));
		const MIN_CONTACT = Math.min(120, Math.round(Math.min(me.w, me.h) * 0.25));
		const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

		const snapAxis = (val: number, size: number, otherPos: number, otherSize: number): number => {
			// Start aligned (Top / Left)
			if (Math.abs(val - otherPos) < NOTCH) return otherPos;
			// End aligned (Bottom / Right)
			if (Math.abs(val + size - (otherPos + otherSize)) < NOTCH) return otherPos + otherSize - size;
			// Center aligned
			const centered = otherPos + (otherSize - size) / 2;
			if (Math.abs(val - centered) < NOTCH) return Math.round(centered);
			return Math.round(val);
		};

		let bestPos = { x: Math.round(rawX), y: Math.round(rawY) };
		let bestSeam: ContactSeam | null = null;
		let bestDistSq = Infinity;

		for (const o of others) {
			const minY = o.y - me.h + MIN_CONTACT;
			const maxY = o.y + o.h - MIN_CONTACT;
			const minX = o.x - me.w + MIN_CONTACT;
			const maxX = o.x + o.w - MIN_CONTACT;

			const yAlong = clamp(snapAxis(rawY, me.h, o.y, o.h), minY, maxY);
			const xAlong = clamp(snapAxis(rawX, me.w, o.x, o.w), minX, maxX);

			const candidates: Array<{ x: number; y: number; seam: ContactSeam }> = [
				// Right of o
				{
					x: o.x + o.w,
					y: yAlong,
					seam: {
						x1: o.x + o.w,
						y1: Math.max(o.y, yAlong),
						x2: o.x + o.w,
						y2: Math.min(o.y + o.h, yAlong + me.h)
					}
				},
				// Left of o
				{
					x: o.x - me.w,
					y: yAlong,
					seam: {
						x1: o.x,
						y1: Math.max(o.y, yAlong),
						x2: o.x,
						y2: Math.min(o.y + o.h, yAlong + me.h)
					}
				},
				// Below o
				{
					x: xAlong,
					y: o.y + o.h,
					seam: {
						x1: Math.max(o.x, xAlong),
						y1: o.y + o.h,
						x2: Math.min(o.x + o.w, xAlong + me.w),
						y2: o.y + o.h
					}
				},
				// Above o
				{
					x: xAlong,
					y: o.y - me.h,
					seam: {
						x1: Math.max(o.x, xAlong),
						y1: o.y,
						x2: Math.min(o.x + o.w, xAlong + me.w),
						y2: o.y
					}
				}
			];

			for (const c of candidates) {
				const overlaps = others.some(
					(other) =>
						c.x < other.x + other.w &&
						c.x + me.w > other.x &&
						c.y < other.y + other.h &&
						c.y + me.h > other.y
				);
				if (overlaps) continue;
				const dx = c.x - rawX;
				const dy = c.y - rawY;
				const distSq = dx * dx + dy * dy;
				if (distSq < bestDistSq) {
					bestDistSq = distSq;
					bestPos = { x: Math.round(c.x), y: Math.round(c.y) };
					bestSeam = c.seam;
				}
			}
		}

		return { pos: bestPos, seam: bestSeam };
	}

	function normalizeAndCommit(nextMap: Record<string, { x: number; y: number }>): void {
		const merged: Record<string, { x: number; y: number }> = {};
		let minX = Infinity;
		let minY = Infinity;
		for (const r of baseRects) {
			const pos = nextMap[r.name] ?? { x: r.x, y: r.y };
			merged[r.name] = pos;
			minX = Math.min(minX, pos.x);
			minY = Math.min(minY, pos.y);
		}
		const shiftX = Number.isFinite(minX) ? minX : 0;
		const shiftY = Number.isFinite(minY) ? minY : 0;
		const normalized: Record<string, { x: number; y: number }> = {};
		for (const [name, pos] of Object.entries(merged)) {
			normalized[name] = {
				x: Math.round(pos.x - shiftX),
				y: Math.round(pos.y - shiftY)
			};
		}
		// Compensate currentTransform for the normalization origin shift so the monitors
		// remain at the exact same canvas pixels on frame 0 of the re-center ease.
		if (currentTransform && (shiftX !== 0 || shiftY !== 0)) {
			currentTransform = {
				...currentTransform,
				offsetX: currentTransform.offsetX + shiftX * currentTransform.scale,
				offsetY: currentTransform.offsetY + shiftY * currentTransform.scale
			};
		}
		onApplyPositions?.(normalized);
	}

	function applyPreset(kind: 'row' | 'stack' | 'align-top' | 'align-center'): void {
		if (baseRects.length < 2) return;
		const ordered = [...baseRects].sort((a, b) => a.x - b.x || a.name.localeCompare(b.name));
		const next: Record<string, { x: number; y: number }> = {};
		if (kind === 'row') {
			let curX = 0;
			for (const r of ordered) {
				next[r.name] = { x: curX, y: 0 };
				curX += r.w;
			}
		} else if (kind === 'stack') {
			let curY = 0;
			for (const r of ordered) {
				next[r.name] = { x: 0, y: curY };
				curY += r.h;
			}
		} else if (kind === 'align-top') {
			let curX = 0;
			for (const r of ordered) {
				next[r.name] = { x: curX, y: 0 };
				curX += r.w;
			}
		} else {
			const maxH = Math.max(...ordered.map((r) => r.h));
			let curX = 0;
			for (const r of ordered) {
				next[r.name] = { x: curX, y: Math.round((maxH - r.h) / 2) };
				curX += r.w;
			}
		}
		normalizeAndCommit(next);
		startCameraEase();
	}

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function drawCanvas(area: any, cr: any, width: number, height: number): void {
		if (width <= 0 || height <= 0) return;
		const pal = sampleWidgetPalette(area);
		const [fgR, fgG, fgB] = pal.fg;
		const [priR, priG, priB] = pal.primary;

		const list = getRenderRects();
		let t: ViewTransform;
		if (activeDragName && dragFrozenTransform) {
			t = dragFrozenTransform;
		} else if (stopEaseFrame && currentTransform) {
			t = currentTransform;
		} else {
			t = computeTargetTransform(width, height, list);
			currentTransform = t;
		}
		const { scale, offsetX, offsetY } = t;

		// Subtle engineering dot grid
		cr.setSourceRGBA(fgR, fgG, fgB, 0.13);
		const step = 18;
		for (let gx = step; gx < width; gx += step) {
			for (let gy = step; gy < height; gy += step) {
				cr.arc(gx, gy, 1.0, 0, Math.PI * 2);
				cr.fill();
			}
		}

		// Draw stationary monitors first, dragged monitor on top
		const ordered = activeDragName
			? [...list.filter((r) => r.name !== activeDragName), ...list.filter((r) => r.name === activeDragName)]
			: list;

		for (const r of ordered) {
			const rx = offsetX + r.x * scale;
			const ry = offsetY + r.y * scale;
			const rw = Math.max(52, r.w * scale);
			const rh = Math.max(34, r.h * scale);
			const isSelected = r.name === (selectedName ?? focusedOutput);
			const isDragging = r.name === activeDragName;

			// Soft elevation shadow while dragging
			if (isDragging) {
				roundedRect(cr, rx, ry + 3, rw, rh, 10);
				cr.setSourceRGBA(0, 0, 0, 0.24);
				cr.fill();
			}

			// Card fill
			roundedRect(cr, rx, ry, rw, rh, 10);
			if (!r.enabled) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.04);
			} else if (isDragging) {
				cr.setSourceRGBA(priR, priG, priB, 0.34);
			} else if (isSelected) {
				cr.setSourceRGBA(priR, priG, priB, 0.2);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.09);
			}
			cr.fillPreserve();

			// Card border
			cr.setLineWidth(isDragging ? 2.2 : isSelected ? 1.8 : 1.2);
			if (!r.enabled) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.2);
			} else if (isSelected || isDragging) {
				cr.setSourceRGBA(priR, priG, priB, 0.95);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.32);
			}
			cr.stroke();

			// Monitor label & resolution
			cr.selectFontFace('Sans', 0, 1);
			cr.setFontSize(Math.min(12.5, Math.max(9.5, rw * 0.105)));
			cr.setSourceRGBA(fgR, fgG, fgB, r.enabled ? 0.96 : 0.48);
			const ext1 = cr.textExtents(r.name);
			cr.moveTo(rx + (rw - ext1.width) / 2, ry + rh / 2 - 2);
			cr.showText(r.name);

			const sub = r.enabled
				? `${r.w}×${r.h} · ${r.scale.toFixed(r.scale % 1 === 0 ? 0 : 2)}×`
				: 'Disabled';
			cr.selectFontFace('Sans', 0, 0);
			cr.setFontSize(Math.min(10, Math.max(8, rw * 0.078)));
			cr.setSourceRGBA(fgR, fgG, fgB, r.enabled ? 0.68 : 0.42);
			const ext2 = cr.textExtents(sub);
			if (ext2.width < rw - 10) {
				cr.moveTo(rx + (rw - ext2.width) / 2, ry + rh / 2 + 12);
				cr.showText(sub);
			}
		}

		// Glowing contact-seam line while dragging
		if (activeDragName && dragSeam) {
			const sx1 = offsetX + dragSeam.x1 * scale;
			const sy1 = offsetY + dragSeam.y1 * scale;
			const sx2 = offsetX + dragSeam.x2 * scale;
			const sy2 = offsetY + dragSeam.y2 * scale;
			cr.setLineCap(1); // CAIRO_LINE_CAP_ROUND
			cr.setLineWidth(4.0);
			cr.setSourceRGBA(priR, priG, priB, 0.35);
			cr.moveTo(sx1, sy1);
			cr.lineTo(sx2, sy2);
			cr.stroke();
			cr.setLineWidth(2.0);
			cr.setSourceRGBA(priR, priG, priB, 1.0);
			cr.moveTo(sx1, sy1);
			cr.lineTo(sx2, sy2);
			cr.stroke();
		}
	}

	function hitTest(px: number, py: number): Rect | null {
		const t = currentTransform;
		if (!t) return null;
		const list = getRenderRects();
		for (let i = list.length - 1; i >= 0; i--) {
			const r = list[i];
			const rx = t.offsetX + r.x * t.scale;
			const ry = t.offsetY + r.y * t.scale;
			const rw = Math.max(52, r.w * t.scale);
			const rh = Math.max(34, r.h * t.scale);
			if (px >= rx && px <= rx + rw && py >= ry && py <= ry + rh) return r;
		}
		return null;
	}

	function resetDragState(): void {
		activeDragName = null;
		dragLivePos = null;
		dragSeam = null;
		dragFrozenTransform = null;
	}

	const attachCanvas = setup((widget: any) => {
		areaWidget = widget;
		return () => {
			stopCameraEase();
			resetDragState();
			if (areaWidget === widget) areaWidget = null;
		};
	});

	const attachDrag = dragGesture({
		onStart: (startX, startY) => {
			stopCameraEase();
			const hit = hitTest(startX, startY);
			if (!hit) {
				resetDragState();
				return;
			}
			selectedName = hit.name;
			activeDragName = hit.name;
			dragStartLogical = { x: hit.x, y: hit.y };
			dragLivePos = { x: hit.x, y: hit.y };
			dragSeam = null;
			dragFrozenTransform = currentTransform ? { ...currentTransform } : null;
			onSelectOutput?.(hit.name);
			areaWidget?.queue_draw?.();
		},
		onMove: (dx, dy) => {
			if (!activeDragName || baseRects.length < 2) return;
			const t = dragFrozenTransform ?? currentTransform;
			if (!t || t.scale <= 0) return;
			const rawX = dragStartLogical.x + dx / t.scale;
			const rawY = dragStartLogical.y + dy / t.scale;
			const solved = solvePerimeterSnap(activeDragName, rawX, rawY, t.scale);
			dragLivePos = solved.pos;
			dragSeam = solved.seam;
			areaWidget?.queue_draw?.();
		},
		onEnd: () => {
			if (!activeDragName) return;
			const movedName = activeDragName;
			const finalPos = dragLivePos;
			const didMove =
				finalPos !== null &&
				(finalPos.x !== dragStartLogical.x || finalPos.y !== dragStartLogical.y);
			resetDragState();
			if (didMove && finalPos && baseRects.length >= 2) {
				normalizeAndCommit({ [movedName]: finalPos });
				startCameraEase();
			} else {
				areaWidget?.queue_draw?.();
			}
		}
	});

	$effect(() => {
		void baseRects;
		void selectedName;
		areaWidget?.queue_draw?.();
	});
</script>

<box class="shell-card compact" orientation="vertical" spacing={8} hexpand>
	<centerbox hexpand>
		<label
			type="start"
			class="shell-section-title"
			label={baseRects.length > 1 ? 'Display Arrangement (Drag to Rearrange)' : 'Display Layout'}
		/>
		<label
			type="end"
			class="shell-pop-sub"
			label={baseRects.length > 1 ? 'Magnetic edge snap' : `${baseRects[0]?.w ?? 0}×${baseRects[0]?.h ?? 0}`}
		/>
	</centerbox>

	<drawingarea
		{@attach attachCanvas}
		{@attach attachDrag}
		onpointercancel={() => {
			if (!activeDragName) return;
			resetDragState();
			areaWidget?.queue_draw?.();
		}}
		hexpand
		height-request={230}
		accessible-role="img"
		aria-label={baseRects.length > 1
			? `Display arrangement canvas with ${baseRects.length} monitors`
			: `Display layout preview for ${baseRects[0]?.name ?? 'display'}`}
		draw={drawCanvas}
	/>

	{#if baseRects.length >= 2}
		<box spacing={6} halign="center">
			<button
				class="shell-chip sm"
				focusable
				aria-label="Arrange displays side by side in a row"
				tooltip="Arrange displays side by side"
				onclick={() => applyPreset('row')}
			>
				<label>Row</label>
			</button>
			<button
				class="shell-chip sm"
				focusable
				aria-label="Stack displays vertically"
				tooltip="Stack displays vertically"
				onclick={() => applyPreset('stack')}
			>
				<label>Stack</label>
			</button>
			<button
				class="shell-chip sm"
				focusable
				aria-label="Align display top edges"
				tooltip="Align top edges horizontally"
				onclick={() => applyPreset('align-top')}
			>
				<label>Align Tops</label>
			</button>
			<button
				class="shell-chip sm"
				focusable
				aria-label="Align display vertical centers"
				tooltip="Align vertical centers horizontally"
				onclick={() => applyPreset('align-center')}
			>
				<label>Align Centers</label>
			</button>
		</box>
	{/if}
</box>
