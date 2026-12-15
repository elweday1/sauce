<script lang="ts">
	/**
	 * Interactive Multi-Monitor Arrangement Canvas (`src/modules/displays/MonitorLayoutCanvas.svelte`).
	 *
	 * - Theme-adaptive Cairo rendering across Glass, Paper, Ink, and Slate (dark & light) using
	 *   `sampleWidgetPalette`, `desktopStyle`, and `drawCanvasText` (`#ui/canvas-text`).
	 * - Generous 4-sided viewport breathing room with smooth ease-out camera re-centering
	 *   respecting `isReducedMotion()` / `scaleDuration(180)`.
	 * - Live perimeter-gliding snap on every drag frame with magnetic notches for Top / Center /
	 *   Bottom / Left / Right alignment, dashed alignment guide lines, glowing contact-seam
	 *   indicator, and live snap readout.
	 * - 1-click quick-arrangement presets (`Row`, `Center`, `Bottom`, `Stack`) with active state.
	 */
	import { dragGesture } from '#ui/gestures';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { desktopStyle } from '#ui/theme';
	import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { MatIcon, sampleWidgetPalette } from '#ui';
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
		model: string;
		x: number;
		y: number;
		w: number;
		h: number;
		scale: number;
		refreshHz: number;
		transform: OutputInfo['transform'];
		focused: boolean;
		enabled: boolean;
		index: number;
	}

	interface ViewTransform {
		scale: number;
		offsetX: number;
		offsetY: number;
	}

	interface LineSeg {
		x1: number;
		y1: number;
		x2: number;
		y2: number;
	}

	type ArrangementPreset = 'row' | 'align-center' | 'align-bottom' | 'stack';

	let areaWidget: any = null;
	let localSelected = $state<string | null>(null);
	let hoveredName = $state<string | null>(null);
	let isDraggingUi = $state(false);
	let dragStatusText = $state<string | null>(null);
	const activeSelectedName = $derived(focusedOutput ?? localSelected);

	// Plain mutable drag + camera state (zero Svelte reactivity overhead during 120Hz motion)
	let activeDragName: string | null = null;
	let dragStartLogical = { x: 0, y: 0 };
	let dragLivePos: { x: number; y: number } | null = null;
	let dragSeam: LineSeg | null = null;
	let dragGuideLine: LineSeg | null = null;
	let dragFrozenTransform: ViewTransform | null = null;

	// Current rendered camera transform + smooth ease-out re-center animation
	let currentTransform: ViewTransform | null = null;
	let animFrom: ViewTransform | null = null;
	let animTo: ViewTransform | null = null;
	let stopEaseFrame: (() => void) | null = null;
	const ANIM_DURATION_SEC = 0.18;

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
		// Compositors differ: Niri reports logical dimensions, whereas Hyprland reports physical pixels.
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
		outputs.map((o, idx) => {
			const scale = o.scale > 0 ? o.scale : 1;
			const { w, h } = resolveLogicalDimensions(o);
			return {
				name: o.name,
				model: o.model || o.make || '',
				x: Math.round(o.x ?? 0),
				y: Math.round(o.y ?? 0),
				w,
				h,
				scale,
				refreshHz: Math.round(o.refreshHz ?? 60),
				transform: o.transform ?? 'normal',
				focused: Boolean(o.focused),
				enabled: o.enabled !== false,
				index: idx + 1
			};
		})
	);

	const activePreset = $derived.by<ArrangementPreset | null>(() => {
		if (baseRects.length < 2) return null;
		const byX = [...baseRects].sort((a, b) => a.x - b.x || a.name.localeCompare(b.name));
		const byY = [...baseRects].sort((a, b) => a.y - b.y || a.name.localeCompare(b.name));

		// Check vertical stack
		const isStack = byY.every((r, i) => {
			if (i === 0) return true;
			const prev = byY[i - 1];
			return Math.abs(r.y - (prev.y + prev.h)) <= 4 && Math.abs(r.x - prev.x) <= 4;
		});
		if (isStack) return 'stack';

		// Check horizontal flush row variants
		const isRowFlush = byX.every((r, i) => i === 0 || Math.abs(r.x - (byX[i - 1].x + byX[i - 1].w)) <= 4);
		if (!isRowFlush) return null;

		const allTop = byX.every((r) => Math.abs(r.y - byX[0].y) <= 4);
		if (allTop) return 'row';

		const allCenter = byX.every((r) => Math.abs(r.y + r.h / 2 - (byX[0].y + byX[0].h / 2)) <= 6);
		if (allCenter) return 'align-center';

		const allBottom = byX.every((r) => Math.abs(r.y + r.h - (byX[0].y + byX[0].h)) <= 4);
		if (allBottom) return 'align-bottom';

		return null;
	});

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
		if (isReducedMotion() || scaleDuration(180) <= 0) {
			currentTransform = target;
			areaWidget.queue_draw?.();
			return;
		}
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

	function solvePerimeterSnap(
		name: string,
		rawX: number,
		rawY: number,
		scale: number
	): { pos: { x: number; y: number }; seam: LineSeg | null; guideLine: LineSeg | null; snapLabel: string } {
		const me = baseRects.find((r) => r.name === name);
		const others = baseRects.filter((r) => r.name !== name);
		if (!me || others.length === 0) {
			return { pos: { x: Math.round(rawX), y: Math.round(rawY) }, seam: null, guideLine: null, snapLabel: '' };
		}

		const NOTCH = Math.max(64, Math.round(12 / Math.max(0.015, scale)));
		const MIN_CONTACT = Math.min(120, Math.round(Math.min(me.w, me.h) * 0.25));
		const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

		const snapAxis = (
			val: number,
			size: number,
			otherPos: number,
			otherSize: number
		): { pos: number; kind: 'start' | 'end' | 'center' | null; lineCoord: number } => {
			if (Math.abs(val - otherPos) < NOTCH) {
				return { pos: otherPos, kind: 'start', lineCoord: otherPos };
			}
			if (Math.abs(val + size - (otherPos + otherSize)) < NOTCH) {
				return { pos: otherPos + otherSize - size, kind: 'end', lineCoord: otherPos + otherSize };
			}
			const centered = otherPos + (otherSize - size) / 2;
			if (Math.abs(val - centered) < NOTCH) {
				return { pos: Math.round(centered), kind: 'center', lineCoord: Math.round(otherPos + otherSize / 2) };
			}
			return { pos: Math.round(val), kind: null, lineCoord: 0 };
		};

		let bestPos = { x: Math.round(rawX), y: Math.round(rawY) };
		let bestSeam: LineSeg | null = null;
		let bestGuide: LineSeg | null = null;
		let bestLabel = 'Edge Snapped';
		let bestDistSq = Infinity;

		for (const o of others) {
			const minY = o.y - me.h + MIN_CONTACT;
			const maxY = o.y + o.h - MIN_CONTACT;
			const minX = o.x - me.w + MIN_CONTACT;
			const maxX = o.x + o.w - MIN_CONTACT;

			const ySnap = snapAxis(rawY, me.h, o.y, o.h);
			const xSnap = snapAxis(rawX, me.w, o.x, o.w);
			const yAlong = clamp(ySnap.pos, minY, maxY);
			const xAlong = clamp(xSnap.pos, minX, maxX);

			const yGuideActive = ySnap.kind !== null && yAlong === ySnap.pos;
			const xGuideActive = xSnap.kind !== null && xAlong === xSnap.pos;

			const candidates: Array<{
				x: number;
				y: number;
				seam: LineSeg;
				guideLine: LineSeg | null;
				snapLabel: string;
			}> = [
				// Right of o
				{
					x: o.x + o.w,
					y: yAlong,
					seam: {
						x1: o.x + o.w,
						y1: Math.max(o.y, yAlong),
						x2: o.x + o.w,
						y2: Math.min(o.y + o.h, yAlong + me.h)
					},
					guideLine: yGuideActive
						? { x1: o.x, y1: ySnap.lineCoord, x2: o.x + o.w + me.w, y2: ySnap.lineCoord }
						: null,
					snapLabel: yGuideActive
						? ySnap.kind === 'start'
							? 'Aligned Top'
							: ySnap.kind === 'end'
								? 'Aligned Bottom'
								: 'Centered'
						: 'Edge Contact'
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
					},
					guideLine: yGuideActive
						? { x1: o.x - me.w, y1: ySnap.lineCoord, x2: o.x + o.w, y2: ySnap.lineCoord }
						: null,
					snapLabel: yGuideActive
						? ySnap.kind === 'start'
							? 'Aligned Top'
							: ySnap.kind === 'end'
								? 'Aligned Bottom'
								: 'Centered'
						: 'Edge Contact'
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
					},
					guideLine: xGuideActive
						? { x1: xSnap.lineCoord, y1: o.y, x2: xSnap.lineCoord, y2: o.y + o.h + me.h }
						: null,
					snapLabel: xGuideActive
						? xSnap.kind === 'start'
							? 'Aligned Left'
							: xSnap.kind === 'end'
								? 'Aligned Right'
								: 'Centered'
						: 'Edge Contact'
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
					},
					guideLine: xGuideActive
						? { x1: xSnap.lineCoord, y1: o.y - me.h, x2: xSnap.lineCoord, y2: o.y + o.h }
						: null,
					snapLabel: xGuideActive
						? xSnap.kind === 'start'
							? 'Aligned Left'
							: xSnap.kind === 'end'
								? 'Aligned Right'
								: 'Centered'
						: 'Edge Contact'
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
					bestGuide = c.guideLine;
					bestLabel = c.snapLabel;
				}
			}
		}

		return { pos: bestPos, seam: bestSeam, guideLine: bestGuide, snapLabel: bestLabel };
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
		if (currentTransform && (shiftX !== 0 || shiftY !== 0)) {
			currentTransform = {
				...currentTransform,
				offsetX: currentTransform.offsetX + shiftX * currentTransform.scale,
				offsetY: currentTransform.offsetY + shiftY * currentTransform.scale
			};
		}
		onApplyPositions?.(normalized);
	}

	function applyPreset(kind: ArrangementPreset): void {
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
			const maxW = Math.max(...ordered.map((r) => r.w));
			let curY = 0;
			for (const r of ordered) {
				next[r.name] = { x: Math.round((maxW - r.w) / 2), y: curY };
				curY += r.h;
			}
		} else if (kind === 'align-bottom') {
			const maxH = Math.max(...ordered.map((r) => r.h));
			let curX = 0;
			for (const r of ordered) {
				next[r.name] = { x: curX, y: Math.max(0, maxH - r.h) };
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
		const rad = Math.max(0, Math.min(r, w / 2, h / 2));
		if (rad <= 0.25) {
			cr.newSubPath();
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

	function rgba255(r: number, g: number, b: number, a: number): string {
		return `rgba(${Math.round(r * 255)}, ${Math.round(g * 255)}, ${Math.round(b * 255)}, ${a})`;
	}

	function drawCanvas(area: any, cr: any, width: number, height: number): void {
		if (width <= 0 || height <= 0) return;
		const pal = sampleWidgetPalette(area);
		const [fgR, fgG, fgB] = pal.fg;
		const [priR, priG, priB] = pal.primary;
		const [secR, secG, secB] = pal.secondary;

		const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
		const shapeRadius = desktopStyle.getToken<number>('shape.radius', 12);
		const strokeWidth = Math.max(1, desktopStyle.getToken<number>('stroke.width', 1));
		const elevation = desktopStyle.getToken<string>('chrome.elevation', 'glass-rim');
		const materialFinish = desktopStyle.getToken<string>('material.finish', 'glass');
		const sansFont = desktopStyle.getToken<string>('typography.sans', 'Adwaita Sans');
		const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');

		const cardR =
			corner === 'sharp'
				? 0
				: corner === 'crisp'
					? Math.min(4, shapeRadius)
					: Math.min(10, Math.max(4, shapeRadius));
		const priLum = 0.2126 * priR + 0.7152 * priG + 0.0722 * priB;
		const onPri: [number, number, number] = priLum > 0.48 ? [0.05, 0.06, 0.09] : [0.98, 0.98, 0.99];
		const isOffsetTheme = elevation === 'offset';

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
		cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.16 : 0.14);
		const step = 18;
		for (let gx = step; gx < width; gx += step) {
			for (let gy = step; gy < height; gy += step) {
				cr.arc(gx, gy, 1.0, 0, Math.PI * 2);
				cr.fill();
			}
		}

		// Dashed alignment guide line while dragging
		if (activeDragName && dragGuideLine) {
			const gx1 = offsetX + dragGuideLine.x1 * scale;
			const gy1 = offsetY + dragGuideLine.y1 * scale;
			const gx2 = offsetX + dragGuideLine.x2 * scale;
			const gy2 = offsetY + dragGuideLine.y2 * scale;
			cr.save();
			cr.setDash([4, 4], 0);
			cr.setLineWidth(1.5);
			cr.setSourceRGBA(secR, secG, secB, pal.isLight ? 0.85 : 0.9);
			cr.moveTo(gx1, gy1);
			cr.lineTo(gx2, gy2);
			cr.stroke();
			cr.restore();
		}

		// Draw stationary monitors first, dragged monitor on top
		const ordered = activeDragName
			? [...list.filter((r) => r.name !== activeDragName), ...list.filter((r) => r.name === activeDragName)]
			: list;

		for (const r of ordered) {
			const rx = offsetX + r.x * scale;
			const ry = offsetY + r.y * scale;
			const rw = Math.max(54, r.w * scale);
			const rh = Math.max(36, r.h * scale);
			const isSelected = r.name === activeSelectedName;
			const isDragging = r.name === activeDragName;
			const isHovered = r.name === hoveredName && !isDragging;

			// Theme-matched elevation shadow
			if (isOffsetTheme && (isDragging || isSelected) && r.enabled) {
				roundedRect(cr, rx + 2, ry + 2, rw, rh, cardR);
				cr.setSourceRGBA(
					pal.isLight ? 0.07 : 0.18,
					pal.isLight ? 0.07 : 0.18,
					pal.isLight ? 0.08 : 0.22,
					0.88
				);
				cr.fill();
			} else if (isDragging) {
				roundedRect(cr, rx, ry + 3, rw, rh, cardR);
				cr.setSourceRGBA(0, 0, 0, pal.isLight ? 0.16 : 0.28);
				cr.fill();
			}

			// Card surface fill (crisp light/dark contrast across Glass, Paper, Ink, Slate)
			roundedRect(cr, rx, ry, rw, rh, cardR);
			if (!r.enabled) {
				cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.06 : 0.04);
				cr.fill();
			} else if (pal.isLight) {
				cr.setSourceRGBA(1, 1, 1, isDragging ? 0.96 : isSelected ? 0.92 : isHovered ? 0.90 : 0.82);
				cr.fill();
				if (isSelected || isDragging) {
					roundedRect(cr, rx, ry, rw, rh, cardR);
					cr.setSourceRGBA(priR, priG, priB, isDragging ? 0.18 : 0.12);
					cr.fill();
				}
			} else {
				const selAlpha = priLum > 0.7 ? (isDragging ? 0.20 : 0.14) : isDragging ? 0.30 : 0.22;
				if (isSelected || isDragging) {
					cr.setSourceRGBA(priR, priG, priB, selAlpha);
				} else {
					cr.setSourceRGBA(fgR, fgG, fgB, isHovered ? 0.13 : 0.08);
				}
				cr.fill();
			}

			// Glass specular top rim highlight
			if (r.enabled && materialFinish === 'glass') {
				cr.save();
				roundedRect(cr, rx, ry, rw, rh, cardR);
				cr.clip();
				cr.moveTo(rx + cardR * 0.4, ry + 1);
				cr.lineTo(rx + rw - cardR * 0.4, ry + 1);
				cr.setSourceRGBA(1, 1, 1, pal.isLight ? 0.78 : isSelected ? 0.30 : 0.18);
				cr.setLineWidth(1.0);
				cr.stroke();
				cr.restore();
			}

			// Card border
			roundedRect(cr, rx, ry, rw, rh, cardR);
			const bw = isDragging
				? Math.max(2.2, strokeWidth + 0.5)
				: isSelected
					? Math.max(1.8, strokeWidth)
					: Math.max(1.1, strokeWidth * 0.75);
			cr.setLineWidth(bw);
			if (!r.enabled) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.24);
			} else if (isSelected || isDragging) {
				cr.setSourceRGBA(priR, priG, priB, 0.96);
			} else if (isHovered) {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.56);
			} else {
				cr.setSourceRGBA(fgR, fgG, fgB, 0.30);
			}
			cr.stroke();

			// Physical bottom bezel orientation indicator (reflects rotation)
			if (r.enabled && rw >= 48 && rh >= 32) {
				cr.save();
				const barAlpha = isSelected ? 0.85 : 0.34;
				cr.setSourceRGBA(isSelected ? priR : fgR, isSelected ? priG : fgG, isSelected ? priB : fgB, barAlpha);
				cr.setLineWidth(2.0);
				cr.setLineCap(cardR > 0 ? 1 : 0);
				const spanX = Math.min(18, rw * 0.26);
				const spanY = Math.min(16, rh * 0.28);
				if (r.transform === '180' || r.transform === 'flipped-180') {
					cr.moveTo(rx + (rw - spanX) / 2, ry + 4);
					cr.lineTo(rx + (rw + spanX) / 2, ry + 4);
				} else if (r.transform === '90' || r.transform === 'flipped-90') {
					cr.moveTo(rx + rw - 4, ry + (rh - spanY) / 2);
					cr.lineTo(rx + rw - 4, ry + (rh + spanY) / 2);
				} else if (r.transform === '270' || r.transform === 'flipped-270') {
					cr.moveTo(rx + 4, ry + (rh - spanY) / 2);
					cr.lineTo(rx + 4, ry + (rh + spanY) / 2);
				} else {
					cr.moveTo(rx + (rw - spanX) / 2, ry + rh - 4);
					cr.lineTo(rx + (rw + spanX) / 2, ry + rh - 4);
				}
				cr.stroke();
				cr.restore();
			}

			// Monitor Index Badge (top-left, matching Monitor Cards below)
			if (rw >= 52 && rh >= 34) {
				const bx = rx + 5;
				const by = ry + 5;
				const bwBadge = 15;
				const bhBadge = 14;
				const badgeR = corner === 'sharp' ? 0 : 4;
				roundedRect(cr, bx, by, bwBadge, bhBadge, badgeR);
				if (r.enabled && (isSelected || isDragging)) {
					cr.setSourceRGBA(priR, priG, priB, 0.96);
				} else {
					cr.setSourceRGBA(fgR, fgG, fgB, pal.isLight ? 0.12 : 0.16);
				}
				cr.fill();

				const idxColor =
					r.enabled && (isSelected || isDragging)
						? rgba255(onPri[0], onPri[1], onPri[2], 0.98)
						: rgba255(fgR, fgG, fgB, r.enabled ? 0.90 : 0.45);
				drawCanvasText(cr, String(r.index), bx, by + 1, {
					font: `${monoFont} Bold 7`,
					color: idxColor,
					align: 'center',
					maxWidth: bwBadge
				});
			}

			// Primary star / dot indicator (top-right)
			if (r.focused && r.enabled && rw >= 58 && rh >= 36) {
				cr.save();
				cr.arc(rx + rw - 10, ry + 11, 3.2, 0, Math.PI * 2);
				cr.setSourceRGBA(priR, priG, priB, 0.95);
				cr.fill();
				cr.restore();
			}

			// Crisp Pango Typography: Connector Name + Resolution/Scale/State
			const textPadX = 6;
			const maxTextW = Math.max(24, rw - textPadX * 2);
			const titlePt = Math.max(7, Math.min(10, Math.round(rw * 0.08)));
			const titleFont = `${sansFont} Bold ${titlePt}`;
			const titleMetrics = measureCanvasText(cr, r.name, { font: titleFont, maxWidth: maxTextW, ellipsis: true });

			const scaleStr = r.scale === 1 ? '1×' : `${Number(r.scale.toFixed(2))}×`;
			const subText = !r.enabled
				? 'Disabled'
				: rw >= 104
					? `${r.w}×${r.h} · ${r.refreshHz}Hz`
					: `${r.w}×${r.h} · ${scaleStr}`;
			const subPt = Math.max(6, Math.min(8, Math.round(rw * 0.062)));
			const subFont = `${monoFont} ${subPt}`;
			const showSub = rh >= 42 && rw >= 56;
			const subMetrics = showSub
				? measureCanvasText(cr, subText, { font: subFont, maxWidth: maxTextW, ellipsis: true })
				: { width: 0, height: 0 };

			const blockH = titleMetrics.height + (showSub ? subMetrics.height + 1 : 0);
			const startY = ry + Math.max(6, (rh - blockH) / 2) - (r.transform === 'normal' && rh >= 46 ? 1 : 0);

			drawCanvasText(cr, r.name, rx + textPadX, startY, {
				font: titleFont,
				color: rgba255(fgR, fgG, fgB, r.enabled ? 0.96 : 0.48),
				align: 'center',
				maxWidth: maxTextW,
				ellipsis: true
			});

			if (showSub) {
				drawCanvasText(cr, subText, rx + textPadX, startY + titleMetrics.height + 1, {
					font: subFont,
					color: rgba255(fgR, fgG, fgB, r.enabled ? 0.70 : 0.42),
					align: 'center',
					maxWidth: maxTextW,
					ellipsis: true
				});
			}
		}

		// Glowing contact-seam line while dragging
		if (activeDragName && dragSeam) {
			const sx1 = offsetX + dragSeam.x1 * scale;
			const sy1 = offsetY + dragSeam.y1 * scale;
			const sx2 = offsetX + dragSeam.x2 * scale;
			const sy2 = offsetY + dragSeam.y2 * scale;
			cr.save();
			cr.setLineCap(1);
			cr.setLineWidth(4.5);
			cr.setSourceRGBA(priR, priG, priB, 0.34);
			cr.moveTo(sx1, sy1);
			cr.lineTo(sx2, sy2);
			cr.stroke();
			cr.setLineWidth(2.0);
			cr.setSourceRGBA(priR, priG, priB, 1.0);
			cr.moveTo(sx1, sy1);
			cr.lineTo(sx2, sy2);
			cr.stroke();
			cr.restore();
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
			const rw = Math.max(54, r.w * t.scale);
			const rh = Math.max(36, r.h * t.scale);
			if (px >= rx && px <= rx + rw && py >= ry && py <= ry + rh) return r;
		}
		return null;
	}

	function resetDragState(): void {
		activeDragName = null;
		dragLivePos = null;
		dragSeam = null;
		dragGuideLine = null;
		dragFrozenTransform = null;
		isDraggingUi = false;
		dragStatusText = null;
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
			localSelected = hit.name;
			activeDragName = hit.name;
			dragStartLogical = { x: hit.x, y: hit.y };
			dragLivePos = { x: hit.x, y: hit.y };
			dragSeam = null;
			dragGuideLine = null;
			dragFrozenTransform = currentTransform ? { ...currentTransform } : null;
			isDraggingUi = true;
			dragStatusText = `${hit.name} · (${hit.x}, ${hit.y})`;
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
			dragGuideLine = solved.guideLine;
			const nextStatus = `${solved.snapLabel} · (${solved.pos.x}, ${solved.pos.y})`;
			if (dragStatusText !== nextStatus) {
				dragStatusText = nextStatus;
			}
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

	const canvasCursor = $derived(
		isDraggingUi
			? 'grabbing'
			: hoveredName
				? baseRects.length > 1
					? 'grab'
					: 'pointer'
				: 'default'
	);

	const headerMetaText = $derived.by(() => {
		if (dragStatusText) return dragStatusText;
		if (baseRects.length <= 1) {
			const first = baseRects[0];
			return first ? `${first.w}×${first.h}` : '';
		}
		if (activePreset === 'row') return 'Aligned Top · Magnetic snap';
		if (activePreset === 'align-center') return 'Centered · Magnetic snap';
		if (activePreset === 'align-bottom') return 'Aligned Bottom · Magnetic snap';
		if (activePreset === 'stack') return 'Stacked · Magnetic snap';
		return 'Drag to arrange · Magnetic snap';
	});

	$effect(() => {
		void baseRects;
		void activeSelectedName;
		void hoveredName;
		void desktopStyle.themeRevision;
		areaWidget?.queue_draw?.();
	});
</script>

<box class="shell-card compact disp-canvas-card" orientation="vertical" spacing={8} hexpand>
	<centerbox hexpand>
		<box type="start" spacing={6} valign="center">
			<MatIcon name="grid_view" size={14} class="shell-primary-icon" />
			<label class="shell-section-label">
				{baseRects.length > 1 ? 'DISPLAY ARRANGEMENT' : 'DISPLAY LAYOUT'}
			</label>
		</box>
		<label
			type="end"
			class="disp-canvas-status shell-num"
			class:snapped={Boolean(dragStatusText)}
			ellipsize="end"
			width-chars={1}
			max-width-chars={26}
		>
			{headerMetaText}
		</label>
	</centerbox>

	<box class="disp-canvas-well" hexpand>
		<drawingarea
			{@attach attachCanvas}
			{@attach attachDrag}
			cursor={canvasCursor}
			onpointermove={(e: { x: number; y: number }) => {
				if (activeDragName) return;
				const hit = hitTest(e.x, e.y);
				const next = hit?.name ?? null;
				if (next !== hoveredName) {
					hoveredName = next;
				}
			}}
			onpointerleave={() => {
				if (hoveredName !== null) hoveredName = null;
			}}
			onpointercancel={() => {
				if (!activeDragName) return;
				resetDragState();
				areaWidget?.queue_draw?.();
			}}
			hexpand
			height-request={216}
			accessible-role="img"
			aria-label={baseRects.length > 1
				? `Display arrangement canvas with ${baseRects.length} monitors`
				: `Display layout preview for ${baseRects[0]?.name ?? 'display'}`}
			draw={drawCanvas}
		/>
	</box>

	{#if baseRects.length >= 2}
		<grid column-homogeneous column-spacing={4} row-spacing={4} hexpand>
			<button
				col={0}
				row={0}
				class="shell-chip sm disp-arrange-btn"
				class:on={activePreset === 'row'}
				hexpand
				focusable
				aria-pressed={activePreset === 'row'}
				aria-label="Arrange displays side by side aligned at top"
				tooltip="Side by side (Align Tops)"
				onclick={() => applyPreset('row')}
			>
				<box spacing={4} halign="center" valign="center">
					<MatIcon name="view_column" size={13} />
					<label>Row</label>
				</box>
			</button>
			<button
				col={1}
				row={0}
				class="shell-chip sm disp-arrange-btn"
				class:on={activePreset === 'align-center'}
				hexpand
				focusable
				aria-pressed={activePreset === 'align-center'}
				aria-label="Align display vertical centers"
				tooltip="Align vertical centers"
				onclick={() => applyPreset('align-center')}
			>
				<box spacing={4} halign="center" valign="center">
					<MatIcon name="align_vertical_center" size={13} />
					<label>Center</label>
				</box>
			</button>
			<button
				col={2}
				row={0}
				class="shell-chip sm disp-arrange-btn"
				class:on={activePreset === 'align-bottom'}
				hexpand
				focusable
				aria-pressed={activePreset === 'align-bottom'}
				aria-label="Align display bottom edges"
				tooltip="Align bottom edges"
				onclick={() => applyPreset('align-bottom')}
			>
				<box spacing={4} halign="center" valign="center">
					<MatIcon name="align_vertical_bottom" size={13} />
					<label>Bottom</label>
				</box>
			</button>
			<button
				col={3}
				row={0}
				class="shell-chip sm disp-arrange-btn"
				class:on={activePreset === 'stack'}
				hexpand
				focusable
				aria-pressed={activePreset === 'stack'}
				aria-label="Stack displays vertically"
				tooltip="Stack vertically"
				onclick={() => applyPreset('stack')}
			>
				<box spacing={4} halign="center" valign="center">
					<MatIcon name="view_agenda" size={13} />
					<label>Stack</label>
				</box>
			</button>
		</grid>
	{/if}
</box>
