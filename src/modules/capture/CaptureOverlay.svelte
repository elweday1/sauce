<script lang="ts">
	/**
	 * Hardened Multi-Monitor Capture Overlay, Countdown Pill, Lens Consent Modal,
	 * Live Recording Pill, and 5-Second Floating Draggable Thumbnail
	 * (`src/modules/capture/CaptureOverlay.svelte`).
	 */
	import { untrack } from 'svelte';
	import { announce, focusOnMount, focusTrap, shortcut } from '#ui/a11y';
	import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { dragGesture, listenContextMenu, longPress, stylus } from '#ui/gestures';
	import { unwrapPaintableHandle } from '#ui/image';
	import { isReducedMotion, scaleDuration } from '#ui/motion';
	import { MonitorQuery, setWidgetCursor, setup } from '#ui/surface';
	import { blurTarget, desktopStyle } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import { applyA11yToWindow, CoverImage, MatIcon } from '#ui';
	import {
		ANNOTATION_COLORS,
		ANNOTATION_TOOLS,
		ANNOTATION_WIDTHS,
		renderAnnotationsToCairo,
		type AnnotationItem,
		type AnnotationPoint,
		type AnnotationTool
	} from './annotate.ts';
	import {
		captureEngine,
		type CaptureDelay,
		type CaptureMode,
		type CaptureRect,
		type CaptureScope
	} from './capture-engine.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const inputMode = $derived(captureEngine.getInputMode(ctx));
	const audio = $derived(captureEngine.getAudio(ctx));
	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const touchFriendly = $derived(Boolean(inputMode?.tabletMode || inputMode?.hasTouch));

	const monitorQuery = new MonitorQuery();
	const displayEntries = $derived.by(() => {
		const snaps = monitorQuery.current;
		if (snaps.length > 0) {
			return snaps.map((s, idx) => ({
				key: s.edidKey || s.connector || `mon-${idx}`,
				connector: s.connector,
				monitor: s.monitor,
				width: s.width || 1920,
				height: s.height || 1080
			}));
		}
		return [
			{
				key: 'primary-0',
				connector: captureEngine.outputs[0]?.connector ?? '',
				monitor,
				width: 1920,
				height: 1080
			}
		];
	});

	type DragKind =
		| 'none'
		| 'draw'
		| 'move'
		| 'nw'
		| 'ne'
		| 'sw'
		| 'se'
		| 'n'
		| 's'
		| 'e'
		| 'w';

	const MIN_SEL = 14;
	const DELAY_OPTIONS: readonly CaptureDelay[] = [0, 3, 5, 10];

	// Non-reactive drag tracking per active monitor so 120Hz dragging has ZERO Svelte re-renders
	let liveSel: CaptureRect | null = null;
	let liveConnector = '';
	let canvasW = 1920;
	let canvasH = 1080;
	let activeDrag: DragKind = 'none';
	let dragStartX = 0;
	let dragStartY = 0;
	let dragStartRect: CaptureRect = { x: 0, y: 0, w: 0, h: 0 };
	let stylusActive = false;

	let hasSelection = $state(false);
	let activeAreas = new Map<string, any>();

	// In-place screenshot annotation state (toggled by right-click, long-press, or Draw button)
	let annotToolbarOpen = $state(false);
	let annotTool = $state<'select' | AnnotationTool>('select');
	let lastDrawTool = $state<AnnotationTool>('arrow');
	let annotColorIdx = $state(0);
	let annotWidthIdx = $state(1);
	let annotItems = $state<AnnotationItem[]>([]);
	let annotRedoStack = $state<AnnotationItem[]>([]);
	let annotDraft = $state<AnnotationItem | null>(null);
	let annotConnector = $state('');
	let pendingTextPos = $state<AnnotationPoint | null>(null);
	let textDraft = $state('');

	let annotNextId = 1;
	let annotStrokeActive = false;
	let longPressHandled = false;
	let prevSelBeforeDrag: CaptureRect | null = null;

	const currentAnnotColor = $derived(ANNOTATION_COLORS[annotColorIdx] ?? ANNOTATION_COLORS[0]);
	const currentAnnotWidth = $derived(ANNOTATION_WIDTHS[annotWidthIdx] ?? ANNOTATION_WIDTHS[1]);
	const nextCalloutNum = $derived(annotItems.filter((i) => i.tool === 'callout').length + 1);

	$effect(() => {
		const mode = captureEngine.mode;
		const tool = annotTool;
		const open = captureEngine.toolbarOpen;
		if (!open) return;
		const cursorName = mode === 'screenshot' && tool === 'text' ? 'text' : 'crosshair';
		for (const area of activeAreas.values()) {
			setWidgetCursor(area, cursorName);
		}
	});

	function syncHasSelection(): void {
		const next = Boolean(liveSel && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL);
		if (next !== hasSelection) hasSelection = next;
	}

	const modeMeta = $derived.by(() => {
		const map: Record<
			CaptureMode,
			{
				title: string;
				icon: string;
				hint: string;
				cta: string;
				ctaIcon: string;
				accent: [number, number, number];
			}
		> = {
			screenshot: {
				title: 'Screenshot',
				icon: 'photo_camera',
				hint: 'Drag to select · Right-click or hold to annotate · Space to capture',
				cta: annotItems.length > 0 ? 'Save' : 'Capture',
				ctaIcon: annotItems.length > 0 ? 'check' : 'camera',
				accent: [0.68, 0.84, 0.98]
			},
			record: {
				title: 'Record',
				icon: 'videocam',
				hint: 'Drag region or press Space for full screen',
				cta: 'Record',
				ctaIcon: 'radio_button_checked',
				accent: [0.96, 0.34, 0.42]
			},
			ocr: {
				title: 'OCR',
				icon: 'document_scanner',
				hint: 'Drag over text to copy locally',
				cta: 'Scan Text',
				ctaIcon: 'content_copy',
				accent: [0.46, 0.86, 0.84]
			},
			qr: {
				title: 'QR Scan',
				icon: 'qr_code_scanner',
				hint: 'Drag over a QR code to decode locally',
				cta: 'Decode QR',
				ctaIcon: 'qr_code_2',
				accent: [0.44, 0.9, 0.68]
			},
			lens: {
				title: 'Visual Lens',
				icon: 'image_search',
				hint: 'Drag region · Confirmation required before upload',
				cta: 'Review Crop',
				ctaIcon: 'travel_explore',
				accent: [0.76, 0.66, 0.98]
			}
		};
		return map[captureEngine.mode];
	});

	const scopes: Array<{ id: CaptureScope; label: string; icon: string }> = [
		{ id: 'region', label: 'Region', icon: 'crop_free' },
		{ id: 'screen', label: 'Screen', icon: 'monitor' },
		{ id: 'window', label: 'Window', icon: 'web_asset' }
	];

	const availableScopes = $derived(
		captureEngine.mode === 'screenshot' ? scopes : scopes.filter((s) => s.id !== 'window')
	);

	function handleHitRadius(): number {
		// >= 44px touch/stylus target diameter (22px radius) in tablet/touch/stylus mode!
		return touchFriendly || stylusActive ? 22 : 12;
	}

	function hitTest(connector: string, x: number, y: number): DragKind {
		if (
			captureEngine.scope !== 'region' ||
			!liveSel ||
			liveConnector !== connector ||
			liveSel.w < MIN_SEL ||
			liveSel.h < MIN_SEL
		) {
			return 'draw';
		}
		const { x: rx, y: ry, w: rw, h: rh } = liveSel;
		const base = handleHitRadius();
		const edgeHit = Math.min(base, Math.max(5, Math.floor(Math.min(rw, rh) / 3)));
		const cornerHit = Math.min(base + 2, Math.max(7, Math.floor(Math.min(rw, rh) / 2.5)));

		const nearL = Math.abs(x - rx) <= cornerHit;
		const nearR = Math.abs(x - (rx + rw)) <= cornerHit;
		const nearT = Math.abs(y - ry) <= cornerHit;
		const nearB = Math.abs(y - (ry + rh)) <= cornerHit;

		if (nearL && nearT) return 'nw';
		if (nearR && nearT) return 'ne';
		if (nearL && nearB) return 'sw';
		if (nearR && nearB) return 'se';

		const inX = x >= rx - edgeHit && x <= rx + rw + edgeHit;
		const inY = y >= ry - edgeHit && y <= ry + rh + edgeHit;
		if (Math.abs(y - ry) <= edgeHit && inX) return 'n';
		if (Math.abs(y - (ry + rh)) <= edgeHit && inX) return 's';
		if (Math.abs(x - rx) <= edgeHit && inY) return 'w';
		if (Math.abs(x - (rx + rw)) <= edgeHit && inY) return 'e';
		if (x >= rx && x <= rx + rw && y >= ry && y <= ry + rh) return 'move';
		return 'draw';
	}

	function clampRect(r: CaptureRect, w: number, h: number): CaptureRect {
		const cw = Math.round(Math.max(MIN_SEL, Math.min(w, r.w)));
		const ch = Math.round(Math.max(MIN_SEL, Math.min(h, r.h)));
		const cx = Math.round(Math.max(0, Math.min(w - cw, r.x)));
		const cy = Math.round(Math.max(0, Math.min(h - ch, r.y)));
		return { x: cx, y: cy, w: cw, h: ch };
	}

	function applyDragOffset(dx: number, dy: number, w: number, h: number): void {
		if (activeDrag === 'none') return;
		const curX = Math.max(0, Math.min(w, dragStartX + dx));
		const curY = Math.max(0, Math.min(h, dragStartY + dy));
		const r0 = dragStartRect;

		if (activeDrag === 'draw') {
			const x = Math.round(Math.min(dragStartX, curX));
			const y = Math.round(Math.min(dragStartY, curY));
			const x2 = Math.round(Math.max(dragStartX, curX));
			const y2 = Math.round(Math.max(dragStartY, curY));
			liveSel = { x, y, w: x2 - x, h: y2 - y };
		} else if (activeDrag === 'move') {
			liveSel = clampRect({ x: r0.x + dx, y: r0.y + dy, w: r0.w, h: r0.h }, w, h);
		} else {
			let left = r0.x;
			let top = r0.y;
			let right = r0.x + r0.w;
			let bottom = r0.y + r0.h;
			if (activeDrag.includes('w')) left = Math.round(Math.min(right - MIN_SEL, Math.max(0, r0.x + dx)));
			if (activeDrag.includes('e')) right = Math.round(Math.max(left + MIN_SEL, Math.min(w, r0.x + r0.w + dx)));
			if (activeDrag.includes('n')) top = Math.round(Math.min(bottom - MIN_SEL, Math.max(0, r0.y + dy)));
			if (activeDrag.includes('s')) bottom = Math.round(Math.max(top + MIN_SEL, Math.min(h, r0.y + r0.h + dy)));
			liveSel = { x: left, y: top, w: right - left, h: bottom - top };
		}
	}

	function roundedPath(cr: any, x: number, y: number, w: number, h: number, r: number): void {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function redrawAllCanvases(): void {
		for (const area of activeAreas.values()) {
			area?.queue_draw?.();
		}
	}

	function selectAnnotTool(tool: 'select' | AnnotationTool): void {
		if (tool !== 'select') lastDrawTool = tool;
		annotTool = tool;
		if (tool !== 'text' && pendingTextPos) {
			commitPendingText();
		}
	}

	function toggleAnnotToolbar(connector?: string): void {
		if (captureEngine.mode !== 'screenshot') return;
		if (!annotToolbarOpen) {
			annotToolbarOpen = true;
			annotTool = lastDrawTool;
			if (!annotConnector && connector) annotConnector = connector;
		} else {
			annotToolbarOpen = false;
			annotTool = 'select';
			pendingTextPos = null;
			textDraft = '';
		}
		redrawAllCanvases();
	}

	function clampPoint(sx: number, sy: number, w: number, h: number): AnnotationPoint {
		return {
			x: Math.max(0, Math.min(w, sx)),
			y: Math.max(0, Math.min(h, sy))
		};
	}

	function beginAnnotStroke(connector: string, sx: number, sy: number, w: number, h: number): void {
		if (captureEngine.mode !== 'screenshot' || annotTool === 'select') return;
		if (!annotConnector) annotConnector = connector;

		const pt = clampPoint(sx, sy, w, h);
		if (annotTool === 'text') {
			pendingTextPos = pt;
			textDraft = '';
			redrawAllCanvases();
			return;
		}

		if (pendingTextPos) commitPendingText();

		if (annotTool === 'callout') {
			annotItems = [
				...annotItems,
				{
					id: annotNextId++,
					tool: 'callout',
					color: currentAnnotColor.rgba,
					strokeWidth: currentAnnotWidth.px,
					x1: pt.x,
					y1: pt.y,
					calloutNumber: nextCalloutNum
				}
			];
			annotRedoStack = [];
			redrawAllCanvases();
			return;
		}

		const id = annotNextId++;
		const color = currentAnnotColor.rgba;
		const strokeWidth = currentAnnotWidth.px;
		annotStrokeActive = true;

		if (annotTool === 'pen' || annotTool === 'highlighter') {
			annotDraft = { id, tool: annotTool, color, strokeWidth, points: [pt] };
		} else {
			annotDraft = {
				id,
				tool: annotTool,
				color,
				strokeWidth,
				x1: pt.x,
				y1: pt.y,
				x2: pt.x,
				y2: pt.y
			};
		}
		redrawAllCanvases();
	}

	function updateAnnotStroke(sx: number, sy: number, w: number, h: number): void {
		if (!annotStrokeActive || !annotDraft) return;
		const pt = clampPoint(sx, sy, w, h);
		if (annotDraft.tool === 'pen' || annotDraft.tool === 'highlighter') {
			const pts = annotDraft.points ?? [];
			const last = pts[pts.length - 1];
			if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
				annotDraft = { ...annotDraft, points: [...pts, pt] };
				redrawAllCanvases();
			}
		} else {
			annotDraft = { ...annotDraft, x2: pt.x, y2: pt.y };
			redrawAllCanvases();
		}
	}

	function finishAnnotStroke(): void {
		if (!annotStrokeActive || !annotDraft) return;
		annotStrokeActive = false;
		const finished = annotDraft;
		annotDraft = null;

		const isFreehand = finished.tool === 'pen' || finished.tool === 'highlighter';
		const valid = isFreehand
			? (finished.points?.length ?? 0) >= 1
			: Math.hypot((finished.x2 ?? 0) - (finished.x1 ?? 0), (finished.y2 ?? 0) - (finished.y1 ?? 0)) >= 3;

		if (valid) {
			annotItems = [...annotItems, finished];
			annotRedoStack = [];
		}
		redrawAllCanvases();
	}

	function cancelAnnotStroke(): void {
		annotStrokeActive = false;
		annotDraft = null;
		redrawAllCanvases();
	}

	function commitPendingText(): void {
		const pos = pendingTextPos;
		const clean = textDraft.trim();
		pendingTextPos = null;
		textDraft = '';
		if (pos && clean) {
			annotItems = [
				...annotItems,
				{
					id: annotNextId++,
					tool: 'text',
					color: currentAnnotColor.rgba,
					strokeWidth: currentAnnotWidth.px,
					x1: pos.x,
					y1: pos.y,
					text: clean
				}
			];
			annotRedoStack = [];
		}
		redrawAllCanvases();
	}

	function undoAnnot(): void {
		if (annotItems.length === 0) return;
		const last = annotItems[annotItems.length - 1];
		annotItems = annotItems.slice(0, -1);
		annotRedoStack = [...annotRedoStack, last];
		redrawAllCanvases();
	}

	function redoAnnot(): void {
		if (annotRedoStack.length === 0) return;
		const next = annotRedoStack[annotRedoStack.length - 1];
		annotRedoStack = annotRedoStack.slice(0, -1);
		annotItems = [...annotItems, next];
		redrawAllCanvases();
	}

	function clearAnnots(): void {
		if (annotItems.length === 0) return;
		annotRedoStack = [...annotItems].reverse();
		annotItems = [];
		redrawAllCanvases();
	}

	function drawOverlayAnnotations(cr: any, width: number, height: number, connector: string): void {
		if (captureEngine.mode !== 'screenshot') return;
		if (annotConnector && annotConnector !== connector) return;
		const combined = annotDraft ? [...annotItems, annotDraft] : annotItems;
		if (combined.length > 0) {
			renderAnnotationsToCairo(cr, combined, width, height, drawCanvasText, measureCanvasText);
		}
		if (pendingTextPos) {
			const [crR, crG, crB] = currentAnnotColor.rgba;
			cr.save();
			cr.setSourceRGBA(crR, crG, crB, 0.95);
			cr.setLineWidth(2);
			cr.newPath();
			cr.arc(pendingTextPos.x, pendingTextPos.y, 5, 0, Math.PI * 2);
			cr.stroke();
			cr.restore();
		}
	}

	function triggerCommit(connector: string): void {
		if (pendingTextPos) commitPendingText();
		const targetConn =
			(liveSel && liveConnector ? liveConnector : '') ||
			annotConnector ||
			connector ||
			captureEngine.activeOutputConnector;
		const area = activeAreas.get(targetConn);
		const w = Math.max(100, area?.get_width?.() || canvasW);
		const h = Math.max(100, area?.get_height?.() || canvasH);
		const rectToCommit = liveSel ? { ...liveSel } : null;
		const committedAnnots =
			captureEngine.mode === 'screenshot' && (!annotConnector || annotConnector === targetConn)
				? [...annotItems]
				: [];
		void captureEngine.commitSelection(targetConn, rectToCommit, w, h, committedAnnots);
	}

	interface CaptureKeyEvent {
		key: string;
		ctrlKey: boolean;
		shiftKey?: boolean;
		preventDefault(): void;
		stopPropagation(): void;
	}

	function handleCaptureKey(connector: string, ev: CaptureKeyEvent): void {
		if (!captureEngine.toolbarOpen) return;
		const key = ev.key;
		const isCtrl = ev.ctrlKey;

		if (key === 'Escape') {
			ev.preventDefault();
			ev.stopPropagation();
			if (pendingTextPos) {
				pendingTextPos = null;
				textDraft = '';
				redrawAllCanvases();
			} else if (annotToolbarOpen) {
				annotToolbarOpen = false;
				annotTool = 'select';
				redrawAllCanvases();
			} else {
				captureEngine.closeToolbar();
			}
			return;
		}

		// When the inline text bar is open, let typing/Return go straight into the <entry>.
		if (pendingTextPos) return;

		if (isCtrl) {
			const lower = key.toLowerCase();
			if (captureEngine.mode === 'screenshot' && lower === 'z' && ev.shiftKey) {
				ev.preventDefault();
				ev.stopPropagation();
				redoAnnot();
				return;
			}
			if (captureEngine.mode === 'screenshot' && lower === 'z') {
				ev.preventDefault();
				ev.stopPropagation();
				undoAnnot();
				return;
			}
			if (captureEngine.mode === 'screenshot' && lower === 'y') {
				ev.preventDefault();
				ev.stopPropagation();
				redoAnnot();
				return;
			}
			if (key === ' ' && captureEngine.mode === 'screenshot') {
				ev.preventDefault();
				ev.stopPropagation();
				toggleAnnotToolbar(connector);
			}
			return;
		}

		if (key === ' ' || key === 'Enter') {
			ev.preventDefault();
			ev.stopPropagation();
			triggerCommit(connector);
			return;
		}

		if (captureEngine.mode === 'screenshot' && (key === 'a' || key === 'A')) {
			ev.preventDefault();
			ev.stopPropagation();
			toggleAnnotToolbar(connector);
			return;
		}

		if (captureEngine.mode === 'screenshot' && annotToolbarOpen) {
			if (key === '0' || key === 'v' || key === 'V') {
				ev.preventDefault();
				ev.stopPropagation();
				selectAnnotTool('select');
				return;
			}
			const toolIdx = ANNOTATION_TOOLS.findIndex((t) => t.shortcut === key);
			if (toolIdx >= 0) {
				ev.preventDefault();
				ev.stopPropagation();
				selectAnnotTool(ANNOTATION_TOOLS[toolIdx].id);
				return;
			}
		}

		if (captureEngine.mode === 'screenshot' || captureEngine.mode === 'record') {
			if (key === '1') {
				ev.preventDefault();
				ev.stopPropagation();
				captureEngine.scope = 'region';
				return;
			}
			if (key === '2') {
				ev.preventDefault();
				ev.stopPropagation();
				captureEngine.scope = 'screen';
				return;
			}
			if (key === '3' && captureEngine.mode === 'screenshot') {
				ev.preventDefault();
				ev.stopPropagation();
				captureEngine.scope = 'window';
				return;
			}
			if (key === 'd' || key === 'D') {
				ev.preventDefault();
				ev.stopPropagation();
				captureEngine.cycleDelay();
			}
		}
	}

	function attachBackdropFor(connector: string) {
		return setup((widget: any) => {
			widget.set_can_shrink?.(true);
			widget.set_can_target?.(false);
			const info = captureEngine.getOutputInfo(connector);
			widget.set_paintable?.(
				info.frozenTexture ? (unwrapPaintableHandle(info.frozenTexture) ?? info.frozenTexture) : null
			);
			return () => {
				widget.set_paintable?.(null);
			};
		});
	}

	function attachCanvasFor(connector: string) {
		return setup((widget: any) => {
			activeAreas.set(connector, widget);

			const draw = (_w: any, cr: any, width: number, height: number) => {
				if (width <= 2 || height <= 2) return;
				if (connector === liveConnector || !liveConnector) {
					canvasW = width;
					canvasH = height;
				}
				const [ar, ag, ab] = modeMeta.accent;
				const isSelectedOutput =
					connector === captureEngine.activeOutputConnector || !captureEngine.activeOutputConnector;

				if (captureEngine.scope === 'screen') {
					cr.save();
					drawOverlayAnnotations(cr, width, height, connector);
					if (isSelectedOutput) {
						cr.setSourceRGBA(ar, ag, ab, 0.08);
						cr.rectangle(0, 0, width, height);
						cr.fill();
						cr.setSourceRGBA(ar, ag, ab, 0.9);
						cr.setLineWidth(4);
						cr.rectangle(2, 2, width - 4, height - 4);
						cr.stroke();
					} else {
						cr.setSourceRGBA(0.03, 0.04, 0.07, 0.42);
						cr.rectangle(0, 0, width, height);
						cr.fill();
					}
					cr.restore();
					return;
				}

				if (captureEngine.scope === 'window') {
					cr.save();
					drawOverlayAnnotations(cr, width, height, connector);
					cr.setSourceRGBA(0.04, 0.05, 0.08, 0.28);
					cr.rectangle(0, 0, width, height);
					cr.fill();
					cr.restore();
					return;
				}

				cr.save();
				drawOverlayAnnotations(cr, width, height, connector);
				const sel = liveConnector === connector ? liveSel : null;
				const hasRect = Boolean(sel && sel.w >= 4 && sel.h >= 4);
				if (hasRect && sel) {
					cr.setFillRule?.(1); // EVEN_ODD
					cr.newPath();
					cr.rectangle(0, 0, width, height);
					roundedPath(cr, sel.x, sel.y, sel.w, sel.h, 8);
					cr.setSourceRGBA(0.03, 0.04, 0.07, 0.48);
					cr.fill();
					cr.setFillRule?.(0);

					// Rule-of-thirds guides during drag
					if (activeDrag !== 'none' && sel.w >= 80 && sel.h >= 80) {
						cr.setSourceRGBA(1, 1, 1, 0.16);
						cr.setLineWidth(1);
						for (let k = 1; k <= 2; k++) {
							const gx = Math.round(sel.x + (sel.w * k) / 3) + 0.5;
							const gy = Math.round(sel.y + (sel.h * k) / 3) + 0.5;
							cr.moveTo(gx, sel.y + 4);
							cr.lineTo(gx, sel.y + sel.h - 4);
							cr.moveTo(sel.x + 4, gy);
							cr.lineTo(sel.x + sel.w - 4, gy);
						}
						cr.stroke();
					}

					// Glowing border
					cr.newPath();
					roundedPath(cr, sel.x + 0.5, sel.y + 0.5, sel.w - 1, sel.h - 1, 8);
					cr.setSourceRGBA(ar, ag, ab, 0.95);
					cr.setLineWidth(2);
					cr.stroke();

					// Touch/Stylus-friendly resize handles (larger visual grips on touch/tablet!)
					const rOuter = touchFriendly || stylusActive ? 9.5 : 5.5;
					const rInner = touchFriendly || stylusActive ? 7.0 : 4.0;
					if (sel.w >= MIN_SEL && sel.h >= MIN_SEL) {
						const corners = [
							[sel.x, sel.y],
							[sel.x + sel.w, sel.y],
							[sel.x, sel.y + sel.h],
							[sel.x + sel.w, sel.y + sel.h]
						];
						for (const [cx, cy] of corners) {
							cr.newSubPath();
							cr.arc(cx, cy, rOuter, 0, Math.PI * 2);
							cr.setSourceRGBA(0.08, 0.1, 0.14, 0.92);
							cr.fill();

							cr.newSubPath();
							cr.arc(cx, cy, rInner, 0, Math.PI * 2);
							cr.setSourceRGBA(1, 1, 1, 0.96);
							cr.fill();

							cr.newSubPath();
							cr.arc(cx, cy, rInner, 0, Math.PI * 2);
							cr.setSourceRGBA(ar, ag, ab, 0.96);
							cr.setLineWidth(1.6);
							cr.stroke();
						}
					}

					// Dimension badge
					{
						const outInfo = captureEngine.getOutputInfo(connector);
						const physW = Math.round(sel.w * (outInfo.scale || 1));
						const physH = Math.round(sel.h * (outInfo.scale || 1));
						const monoFont = desktopStyle.getToken<string>('typography.mono', 'Adwaita Mono');
						const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
						const badgeText = `${physW} × ${physH}`;
						const font = `${monoFont} Medium 9.5`;
						const metrics = measureCanvasText(cr, badgeText, { font });
						if (metrics.width > 0 && metrics.height > 0) {
							const padX = 9;
							const padY = 4;
							const pillW = metrics.width + padX * 2;
							const pillH = metrics.height + padY * 2;
							const pillX = Math.max(8, Math.min(width - pillW - 8, sel.x));
							const pillY = sel.y - pillH - 8 >= 8 ? sel.y - pillH - 8 : sel.y + 8;

							cr.newPath();
							const badgeRad = corner === 'sharp' ? 0 : corner === 'crisp' ? 3 : pillH / 2;
							roundedPath(cr, pillX, pillY, pillW, pillH, badgeRad);
							cr.setSourceRGBA(0.08, 0.09, 0.13, 0.88);
							cr.fill();
							drawCanvasText(cr, badgeText, pillX + padX, pillY + padY, {
								font,
								color: 'rgba(242, 247, 255, 0.96)'
							});
						}
					}
				} else {
					cr.setSourceRGBA(0.03, 0.04, 0.07, 0.36);
					cr.rectangle(0, 0, width, height);
					cr.fill();
				}
				cr.restore();
			};

			widget.set_draw_func?.(draw);
			setWidgetCursor(widget, 'crosshair');

			const unlistenContextMenu = listenContextMenu(widget, () => {
				if (captureEngine.mode === 'screenshot') {
					toggleAnnotToolbar(connector);
					return;
				}
				if (liveSel) {
					liveSel = null;
					activeDrag = 'none';
					syncHasSelection();
					redrawAllCanvases();
				} else {
					captureEngine.closeToolbar();
				}
			});

			return () => {
				activeAreas.delete(connector);
				unlistenContextMenu();
				widget.set_draw_func?.(null);
			};
		});
	}

	function attachCanvasDragFor(connector: string) {
		return dragGesture({
			button: 1,
			onStart: (sx, sy) => {
				longPressHandled = false;
				captureEngine.activeOutputConnector = connector;
				const area = activeAreas.get(connector);
				const w = Math.max(100, area?.get_width?.() || canvasW);
				const h = Math.max(100, area?.get_height?.() || canvasH);
				canvasW = w;
				canvasH = h;
				dragStartX = sx;
				dragStartY = sy;

				if (captureEngine.mode === 'screenshot' && annotTool !== 'select') {
					beginAnnotStroke(connector, sx, sy, w, h);
					return;
				}
				if (captureEngine.scope !== 'region') {
					redrawAllCanvases();
					return;
				}
				prevSelBeforeDrag = liveSel ? { ...liveSel } : null;
				const hit = hitTest(connector, sx, sy);
				liveConnector = connector;
				activeDrag = hit;
				if (hit === 'draw') {
					liveSel = { x: Math.round(sx), y: Math.round(sy), w: 0, h: 0 };
					dragStartRect = { ...liveSel };
				} else if (liveSel) {
					dragStartRect = { ...liveSel };
				}
				redrawAllCanvases();
			},
			onMove: (dx, dy) => {
				if (longPressHandled) return;
				const area = activeAreas.get(connector);
				const w = Math.max(100, area?.get_width?.() || canvasW);
				const h = Math.max(100, area?.get_height?.() || canvasH);
				canvasW = w;
				canvasH = h;

				if (annotStrokeActive) {
					updateAnnotStroke(dragStartX + dx, dragStartY + dy, w, h);
					return;
				}
				if (activeDrag === 'none') return;
				applyDragOffset(dx, dy, w, h);
				area?.queue_draw?.();
			},
			onEnd: (dx, dy) => {
				if (longPressHandled) {
					longPressHandled = false;
					return;
				}
				const area = activeAreas.get(connector);
				const w = Math.max(100, area?.get_width?.() || canvasW);
				const h = Math.max(100, area?.get_height?.() || canvasH);
				canvasW = w;
				canvasH = h;

				if (annotStrokeActive) {
					updateAnnotStroke(dragStartX + dx, dragStartY + dy, w, h);
					finishAnnotStroke();
					return;
				}
				if (activeDrag === 'none') return;
				applyDragOffset(dx, dy, w, h);

				const finished = activeDrag;
				activeDrag = 'none';
				prevSelBeforeDrag = null;
				if (liveSel && (liveSel.w < MIN_SEL || liveSel.h < MIN_SEL)) {
					if (finished === 'draw') liveSel = null;
				} else if (
					liveSel &&
					(captureEngine.mode === 'ocr' ||
						captureEngine.mode === 'qr' ||
						captureEngine.mode === 'lens')
				) {
					syncHasSelection();
					triggerCommit(connector);
					return;
				}
				syncHasSelection();
				area?.queue_draw?.();
			}
		});
	}

	// Paired enter + exit transition lifecycle for Capture Dock
	let dockMounted = $state(false);
	let dockExiting = $state(false);
	let dockExitTimer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		const open = captureEngine.toolbarOpen;
		untrack(() => {
			if (open) {
				if (dockExitTimer !== null) {
					clearTimeout(dockExitTimer);
					dockExitTimer = null;
				}
				dockExiting = false;
				dockMounted = true;
			} else if (dockMounted) {
				const exitMs = scaleDuration(115);
				if (
					isReducedMotion() ||
					exitMs <= 0 ||
					captureEngine.countdownRemaining > 0 ||
					captureEngine.recording
				) {
					if (dockExitTimer !== null) {
						clearTimeout(dockExitTimer);
						dockExitTimer = null;
					}
					dockExiting = false;
					dockMounted = false;
				} else {
					dockExiting = true;
					if (dockExitTimer === null) {
						dockExitTimer = setTimeout(() => {
							dockExitTimer = null;
							if (!captureEngine.toolbarOpen) {
								dockExiting = false;
								dockMounted = false;
							}
						}, exitMs);
					}
				}
			}
		});
	});

	$effect(() => {
		return () => {
			if (dockExitTimer !== null) {
				clearTimeout(dockExitTimer);
				dockExitTimer = null;
			}
		};
	});

	// Reset local selection and in-place annotations when overlay opens/closes or mode switches
	$effect(() => {
		const open = captureEngine.toolbarOpen;
		const currentMode = captureEngine.mode;
		void captureEngine.scope;
		untrack(() => {
			activeDrag = 'none';
			liveSel = null;
			liveConnector = '';
			hasSelection = false;
			prevSelBeforeDrag = null;
			longPressHandled = false;
			cancelAnnotStroke();
			annotItems = [];
			annotRedoStack = [];
			annotConnector = '';
			pendingTextPos = null;
			textDraft = '';
			if (open && currentMode === 'screenshot' && captureEngine.annotateAfter) {
				annotToolbarOpen = true;
				annotTool = lastDrawTool;
			} else {
				annotToolbarOpen = false;
				annotTool = 'select';
			}
			if (open) redrawAllCanvases();
		});
	});
</script>

<!-- 1. Multi-Monitor Interactive Capture Selection Overlays -->
{#if dockMounted}
	{#each displayEntries as disp (disp.key)}
		{@const isPrimaryDockMon =
			disp.connector === captureEngine.activeOutputConnector ||
			(!captureEngine.activeOutputConnector && disp.key === displayEntries[0]?.key)}
		<window
			class={['shell-capture-window', { 'tablet-mode': isTablet }]}
			namespace="shell-capture"
			layer="overlay"
			anchor="top bottom left right"
			exclusivity="ignore"
			keymode={dockExiting ? 'none' : isPrimaryDockMon ? 'exclusive' : 'on-demand'}
			monitor={disp.monitor}
			decorated={false}
			{@attach setup((w: any) => applyA11yToWindow(w))}
			onkeydowncapture={(ev) => handleCaptureKey(disp.connector, ev)}
		>
			<overlay hexpand vexpand>
				<picture
					type="child"
					class="cap-frozen-bg"
					hexpand
					vexpand
					content-fit="fill"
					can-shrink={true}
					can-target={false}
					{@attach attachBackdropFor(disp.connector)}
				/>

				<drawingarea
					type="overlay"
					hexpand
					vexpand
					{@attach attachCanvasFor(disp.connector)}
					{@attach attachCanvasDragFor(disp.connector)}
					{@attach longPress({
						button: 1,
						delayFactor: 0.75,
						onPressed: () => {
							if (captureEngine.mode !== 'screenshot') return;
							longPressHandled = true;
							cancelAnnotStroke();
							if (activeDrag === 'draw' && (!liveSel || liveSel.w < MIN_SEL || liveSel.h < MIN_SEL)) {
								activeDrag = 'none';
								liveSel = prevSelBeforeDrag ? { ...prevSelBeforeDrag } : null;
								syncHasSelection();
							}
							prevSelBeforeDrag = null;
							toggleAnnotToolbar(disp.connector);
						}
					})}
					onpointercancel={() => {
						activeDrag = 'none';
						longPressHandled = false;
						cancelAnnotStroke();
						activeAreas.get(disp.connector)?.queue_draw?.();
					}}
					{@attach stylus({
						stylusOnly: true,
						onProximity: () => {
							stylusActive = true;
							redrawAllCanvases();
						},
						onDown: (ev) => {
							stylusActive = true;
							captureEngine.activeOutputConnector = disp.connector;
							const area = activeAreas.get(disp.connector);
							const w = Math.max(100, area?.get_width?.() || disp.width);
							const h = Math.max(100, area?.get_height?.() || disp.height);
							canvasW = w;
							canvasH = h;
							if (captureEngine.mode === 'screenshot' && annotTool !== 'select') {
								beginAnnotStroke(disp.connector, ev.x, ev.y, w, h);
								return;
							}
							if (captureEngine.scope !== 'region') return;
							liveConnector = disp.connector;
							const hit = hitTest(disp.connector, ev.x, ev.y);
							activeDrag = hit;
							dragStartX = ev.x;
							dragStartY = ev.y;
							if (hit === 'draw') {
								liveSel = { x: Math.round(ev.x), y: Math.round(ev.y), w: 0, h: 0 };
								dragStartRect = { ...liveSel };
							} else if (liveSel) {
								dragStartRect = { ...liveSel };
							}
							redrawAllCanvases();
						},
						onMotion: (ev) => {
							const area = activeAreas.get(disp.connector);
							const w = Math.max(100, area?.get_width?.() || disp.width);
							const h = Math.max(100, area?.get_height?.() || disp.height);
							canvasW = w;
							canvasH = h;
							if (annotStrokeActive) {
								updateAnnotStroke(ev.x, ev.y, w, h);
								return;
							}
							if (activeDrag === 'none') return;
							applyDragOffset(ev.x - dragStartX, ev.y - dragStartY, w, h);
							redrawAllCanvases();
						},
						onUp: () => {
							if (annotStrokeActive) {
								finishAnnotStroke();
								return;
							}
							if (activeDrag === 'none') return;
							const finished = activeDrag;
							activeDrag = 'none';
							if (liveSel && (liveSel.w < MIN_SEL || liveSel.h < MIN_SEL)) {
								if (finished === 'draw') liveSel = null;
							} else if (
								liveSel &&
								(captureEngine.mode === 'ocr' ||
									captureEngine.mode === 'qr' ||
									captureEngine.mode === 'lens')
							) {
								syncHasSelection();
								triggerCommit(disp.connector);
								return;
							}
							syncHasSelection();
							redrawAllCanvases();
						}
					})}
				/>

				{#if captureEngine.mode === 'screenshot' && captureEngine.scope === 'window' && isPrimaryDockMon}
					<box
						type="overlay"
						class="cap-window-callout"
						halign="center"
						valign="center"
						can-target={false}
						spacing={10}
						{@attach blurTarget('popover')}
					>
						<MatIcon name="web_asset" size={20} class="shell-primary-icon" />
						<box orientation="vertical" spacing={1}>
							<label xalign={0} class="cap-callout-title">Active Window</label>
							<label xalign={0} class="cap-callout-sub">Press Space or click Capture</label>
						</box>
					</box>
				{/if}

				<!-- Mode Dock & In-Place Annotation Toolbar (shown on active output) -->
				{#if isPrimaryDockMon}
					{#if captureEngine.mode === 'screenshot' && pendingTextPos}
						<box
							type="overlay"
							class="cap-annot-text-bar"
							halign="center"
							valign="end"
							margin-bottom={annotToolbarOpen ? 138 : 84}
							spacing={6}
							{@attach blurTarget('pill')}
						>
							<entry
								{@attach focusOnMount(40)}
								class="shell-entry cap-annot-entry"
								width-chars={26}
								placeholder-text="Type label…"
								aria-label="Annotation text"
								text={textDraft}
								oninput={(v: string) => (textDraft = v ?? '')}
								onactivate={commitPendingText}
							/>
							<button
								class="cap-go-btn screenshot"
								focusable
								aria-label="Place text annotation"
								onclick={commitPendingText}
							>
								Place
							</button>
							<button
								class="cap-close-btn"
								width-request={30}
								height-request={30}
								focusable
								aria-label="Cancel text input"
								onclick={() => {
									pendingTextPos = null;
									textDraft = '';
									redrawAllCanvases();
								}}
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="close" size={14} />
								</box>
							</button>
						</box>
					{/if}

					{#if captureEngine.mode === 'screenshot' && annotToolbarOpen}
						<box
							type="overlay"
							class="cap-annot-bar"
							halign="center"
							valign="end"
							margin-bottom={84}
							{@attach blurTarget('pill')}
							spacing={8}
							accessible-role="toolbar"
							aria-label="In-place annotation toolbar"
						>
							<button
								class="cap-tool-btn"
								class:on={annotTool === 'select'}
								width-request={30}
								height-request={30}
								hexpand={false}
								vexpand={false}
								focusable
								aria-pressed={annotTool === 'select'}
								aria-label="Select and resize region"
								tooltip="Select / Resize Region (V or 0)"
								onclick={() => selectAnnotTool('select')}
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="crop_free" size={16} />
								</box>
							</button>

							<box class="cap-divider" />

							<box spacing={4} valign="center">
								{#each ANNOTATION_TOOLS as tool (tool.id)}
									<button
										class="cap-tool-btn"
										class:on={annotTool === tool.id}
										width-request={30}
										height-request={30}
										hexpand={false}
										vexpand={false}
										focusable
										aria-pressed={annotTool === tool.id}
										aria-label={tool.label}
										tooltip={`${tool.label} (${tool.shortcut})`}
										onclick={() => selectAnnotTool(tool.id)}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon name={tool.icon} size={16} />
										</box>
									</button>
								{/each}
							</box>

							<box class="cap-divider" />

							<box spacing={4} valign="center">
								{#each ANNOTATION_COLORS as col, idx (col.id)}
									<button
										class="cap-annot-swatch"
										class:active={annotColorIdx === idx}
										width-request={22}
										height-request={22}
										hexpand={false}
										vexpand={false}
										focusable
										aria-pressed={annotColorIdx === idx}
										aria-label={`${col.label} ink`}
										tooltip={col.label}
										onclick={() => (annotColorIdx = idx)}
									>
										<box
											class="cap-annot-swatch-dot"
											style={`background-color: ${col.hex};`}
											width-request={14}
											height-request={14}
											hexpand={false}
											vexpand={false}
											halign="center"
											valign="center"
										/>
									</button>
								{/each}

								<button
									class="cap-pill-opt"
									focusable
									aria-label={`Stroke size ${currentAnnotWidth.label}`}
									tooltip="Cycle stroke thickness"
									onclick={() => (annotWidthIdx = (annotWidthIdx + 1) % ANNOTATION_WIDTHS.length)}
								>
									<label class="shell-num">{currentAnnotWidth.label}</label>
								</button>
							</box>

							<box class="cap-divider" />

							<box spacing={4} valign="center">
								<button
									class="cap-tool-btn"
									width-request={30}
									height-request={30}
									focusable
									disabled={annotItems.length === 0}
									aria-label="Undo annotation"
									tooltip="Undo (Ctrl+Z)"
									onclick={undoAnnot}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="undo" size={16} />
									</box>
								</button>
								<button
									class="cap-tool-btn"
									width-request={30}
									height-request={30}
									focusable
									disabled={annotRedoStack.length === 0}
									aria-label="Redo annotation"
									tooltip="Redo (Ctrl+Shift+Z)"
									onclick={redoAnnot}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="redo" size={16} />
									</box>
								</button>
								<button
									class="cap-tool-btn"
									width-request={30}
									height-request={30}
									focusable
									disabled={annotItems.length === 0}
									aria-label="Clear annotations"
									tooltip="Clear all"
									onclick={clearAnnots}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="delete_sweep" size={16} />
									</box>
								</button>
							</box>

							<button
								class="cap-close-btn"
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								focusable
								aria-label="Hide annotation toolbar"
								tooltip="Back to region select (Esc)"
								onclick={() => {
									annotToolbarOpen = false;
									annotTool = 'select';
									pendingTextPos = null;
									textDraft = '';
									redrawAllCanvases();
								}}
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="close" size={14} />
								</box>
							</button>
						</box>
					{/if}

					<box
						type="overlay"
						class={['cap-dock', captureEngine.mode, { exiting: dockExiting }]}
						halign="center"
						valign="end"
						{@attach blurTarget('pill')}
						spacing={8}
						accessible-role="toolbar"
						aria-label={`${modeMeta.title} capture toolbar`}
					>
						<box class="cap-mode-badge" spacing={7} valign="center">
							<box
								class={['cap-mode-icon', captureEngine.mode]}
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								valign="center"
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name={modeMeta.icon} size={15} filled />
								</box>
							</box>
							<label class="cap-mode-title">{modeMeta.title}</label>
							{#if displayEntries.length > 1 && disp.connector}
								<label class="shell-badge">{disp.connector}</label>
							{/if}
						</box>

						<box class="cap-divider" />

						{#if captureEngine.mode === 'screenshot' || captureEngine.mode === 'record'}
							<box class="cap-seg-track" spacing={2} valign="center">
								{#each availableScopes as sc, idx (sc.id)}
									<button
										class="cap-seg-btn"
										class:active={captureEngine.scope === sc.id}
										focusable
										aria-pressed={captureEngine.scope === sc.id}
										aria-label={`Capture ${sc.label}`}
										tooltip={`${sc.label} (${idx + 1})`}
										onclick={() => (captureEngine.scope = sc.id)}
									>
										<box spacing={4} valign="center">
											<MatIcon name={sc.icon} size={14} />
											<label>{sc.label}</label>
										</box>
									</button>
								{/each}
							</box>

							<box class="cap-divider" />

							<box spacing={4} valign="center">
								{#if captureEngine.mode === 'screenshot'}
									<button
										class="cap-tool-btn"
										class:on={annotToolbarOpen}
										width-request={32}
										height-request={32}
										focusable
										aria-pressed={annotToolbarOpen}
										aria-label="Toggle in-place annotation toolbar"
										tooltip="Annotate in place (Right-click, Hold, or A)"
										onclick={() => toggleAnnotToolbar(disp.connector)}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon name="draw" size={15} />
										</box>
									</button>
								{:else}
									<!-- Explicit System Audio & Microphone Toggles -->
									<button
										class="cap-pill-opt"
										class:on={captureEngine.recordAudio}
										focusable
										aria-pressed={captureEngine.recordAudio}
										aria-label={`System audio ${captureEngine.recordAudio ? 'on' : 'off'}`}
										tooltip={audio?.defaultSink
											? `System audio (${audio.defaultSink.name})`
											: 'Record system audio'}
										onclick={() => (captureEngine.recordAudio = !captureEngine.recordAudio)}
									>
										<box spacing={4} valign="center">
											<MatIcon
												name={captureEngine.recordAudio ? 'volume_up' : 'volume_off'}
												size={14}
											/>
											<label>System</label>
										</box>
									</button>

									<button
										class="cap-pill-opt"
										class:on={captureEngine.recordMic}
										focusable
										aria-pressed={captureEngine.recordMic}
										aria-label={`Microphone ${captureEngine.recordMic ? 'on' : 'off'}`}
										tooltip={audio?.defaultSource
											? `Microphone (${audio.defaultSource.name})`
											: 'Record microphone'}
										onclick={() => (captureEngine.recordMic = !captureEngine.recordMic)}
									>
										<box spacing={4} valign="center">
											<MatIcon name={captureEngine.recordMic ? 'mic' : 'mic_off'} size={14} />
											<label>Mic</label>
										</box>
									</button>

									<button
										class="cap-pill-opt"
										focusable
										aria-label={`Recording frame rate ${captureEngine.recordFps} frames per second`}
										tooltip="Toggle recording FPS"
										onclick={() =>
											(captureEngine.recordFps = captureEngine.recordFps === 60 ? 30 : 60)}
									>
										<label class="shell-num">{captureEngine.recordFps}fps</label>
									</button>
								{/if}

								<!-- Explicit Delay Selector (`0s | 3s | 5s | 10s`) -->
								<box class="cap-seg-track" spacing={2} valign="center" aria-label="Capture delay">
									{#each DELAY_OPTIONS as sec (sec)}
										<button
											class="cap-delay-btn"
											class:active={captureEngine.delaySec === sec}
											focusable
											aria-pressed={captureEngine.delaySec === sec}
											aria-label={sec === 0 ? 'No delay' : `${sec} second delay`}
											tooltip={sec === 0 ? 'No delay (D to cycle)' : `${sec}s delay (D to cycle)`}
											onclick={() => captureEngine.setDelay(sec)}
										>
											<label class="shell-num">{sec}s</label>
										</button>
									{/each}
								</box>
							</box>

							<box class="cap-divider" />

							<button
								class={['cap-go-btn', captureEngine.mode]}
								focusable
								aria-label={modeMeta.cta}
								tooltip={`Space / Enter: ${modeMeta.cta}`}
								onclick={() => triggerCommit(disp.connector)}
							>
								<box spacing={6} valign="center">
									<MatIcon name={modeMeta.ctaIcon} size={15} filled />
									<label>{modeMeta.cta}</label>
									<label class="cap-go-kbd">Space</label>
								</box>
							</button>
						{:else}
							<label class="cap-inline-hint">{modeMeta.hint}</label>
							{#if hasSelection}
								<button
									class={['cap-go-btn', captureEngine.mode]}
									focusable
									aria-label={modeMeta.cta}
									tooltip={`Space / Enter: ${modeMeta.cta}`}
									onclick={() => triggerCommit(disp.connector)}
								>
									<box spacing={6} valign="center">
										<MatIcon name={modeMeta.ctaIcon} size={14} filled />
										<label>{modeMeta.cta}</label>
										<label class="cap-go-kbd">Space</label>
									</box>
								</button>
							{/if}
						{/if}

						<button
							class="cap-close-btn"
							width-request={30}
							height-request={30}
							hexpand={false}
							vexpand={false}
							focusable
							aria-label="Cancel capture"
							tooltip="Cancel (Esc)"
							onclick={() => captureEngine.closeToolbar()}
						>
							<box hexpand vexpand halign="center" valign="center">
								<MatIcon name="close" size={15} />
							</box>
						</button>
					</box>
				{/if}
			</overlay>
		</window>
	{/each}
{/if}

<!-- 2. Live Countdown Pill Overlay -->
{#if captureEngine.countdownRemaining > 0}
	<window
		class={['shell-capture-window', { 'tablet-mode': isTablet }]}
		namespace="shell-capture-countdown"
		layer="overlay"
		anchor="top"
		layer-margin-top={28}
		exclusivity="ignore"
		keymode="on-demand"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => {
			applyA11yToWindow(w);
			announce(w, `Capturing in ${captureEngine.countdownRemaining} seconds`, 'high');
		})}
		{@attach shortcut('Escape', () => captureEngine.cancelCountdown())}
	>
		<box class="cap-countdown-pill" spacing={10} valign="center" {@attach blurTarget('pill')}>
			<MatIcon name="timer" size={18} class="shell-primary-icon" />
			<label class="cap-countdown-text shell-num">
				Capturing in {captureEngine.countdownRemaining}s…
			</label>
			<button
				class="shell-chip sm"
				focusable
				aria-label="Cancel capture countdown"
				onclick={() => captureEngine.cancelCountdown()}
			>
				Cancel
			</button>
		</box>
	</window>
{/if}

<!-- 3. Explicit Visual Lens Upload Confirmation Modal (NEVER silent exfiltration!) -->
{#if captureEngine.lensConfirm}
	{@const lens = captureEngine.lensConfirm}
	<window
		class={['shell-capture-window', { 'tablet-mode': isTablet }]}
		namespace="shell-capture-lens-confirm"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="exclusive"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => {
			applyA11yToWindow(w);
			announce(
				w,
				'Confirm visual lens upload. Uploading sends this cropped image to an external host.',
				'high'
			);
		})}
		{@attach shortcut('Escape', () => captureEngine.cancelLensConfirm())}
	>
		<overlay hexpand vexpand>
			<button
				class="cap-modal-backdrop"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				aria-label="Cancel visual lens upload"
				onclick={() => captureEngine.cancelLensConfirm()}
			/>
			<box type="overlay" halign="center" valign="center">
				<box
					class="cap-lens-modal"
					orientation="vertical"
					spacing={12}
					width-request={384}
					accessible-role="alert-dialog"
					aria-label="Confirm image upload for Visual Lens"
					{@attach blurTarget('modal')}
					{@attach focusTrap({ onEscape: () => captureEngine.cancelLensConfirm() })}
				>
					<box spacing={10} valign="center">
						<MatIcon name="image_search" size={24} class="shell-primary-icon" />
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="cap-modal-title">Upload image to external host?</label>
							<label xalign={0} class="shell-pop-sub shell-num">
								Crop {lens.width} × {lens.height} px
							</label>
						</box>
					</box>

					<box halign="center" class="cap-lens-preview" overflow="hidden">
						<CoverImage
							file={lens.cropPath}
							width={336}
							height={160}
							radius={9}
							label="Cropped image preview"
						/>
					</box>

					<label xalign={0} wrap max-width-chars={44} class="cap-modal-body">
						Visual Lens uploads this cropped image to a temporary public image host so Google Lens can
						search it. Choose "Copy Only" to paste manually without uploading to a third-party host.
					</label>

					<box spacing={8} halign="end">
						<button
							class="shell-btn ghost"
							focusable
							disabled={lens.uploading}
							onclick={() => captureEngine.cancelLensConfirm()}
						>
							Cancel
						</button>
						<button
							class="shell-btn"
							focusable
							disabled={lens.uploading}
							onclick={() => void captureEngine.openLensLocalOnly()}
						>
							Copy Only
						</button>
						<button
							class="shell-btn primary"
							focusable
							disabled={lens.uploading}
							onclick={() => void captureEngine.confirmLensUpload()}
						>
							{lens.uploading ? 'Uploading…' : 'Upload & Search'}
						</button>
					</box>
				</box>
			</box>
		</overlay>
	</window>
{/if}

<!-- 4. Live Screen Recording Floating Pill -->
{#if captureEngine.recording}
	<window
		class={['shell-capture-window', { 'tablet-mode': isTablet }]}
		namespace="shell-capture-recording"
		layer="overlay"
		anchor="top right"
		layer-margin-top={18}
		layer-margin-right={18}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => applyA11yToWindow(w))}
	>
		<button
			class="cap-rec-pill"
			{@attach blurTarget('pill')}
			focusable
			aria-label={`Recording ${captureEngine.elapsedFormatted}. Activate to stop recording`}
			tooltip="Click to stop recording"
			onclick={() => captureEngine.stopRecording()}
		>
			<box spacing={8} valign="center">
				<MatIcon name="radio_button_checked" size={16} class="shell-danger-icon" />
				<label class="cap-rec-time shell-num">{captureEngine.elapsedFormatted}</label>
				<label class="cap-rec-stop">Stop</label>
			</box>
		</button>
	</window>
{/if}
