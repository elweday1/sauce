<script lang="ts">
	/**
	 * Hardened Multi-Monitor Capture Overlay, Countdown Pill,
	 * Live Recording Pill, Floating Thumbnail & Pinned Snips
	 * (`src/modules/capture/CaptureOverlay.svelte`).
	 */
	import { untrack } from 'svelte';
	import { announce, focusOnMount, shortcut } from '#ui/a11y';
	import { createWrappedTextLayout, drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { dragGesture, listenContextMenu, longPress, stylus } from '#ui/gestures';
	import { releasePaintable, unwrapPaintableHandle, type PaintableHandle } from '#ui/image';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { MonitorQuery, setWidgetCursor, setup, SignalScope } from '#ui/surface';
	import { blurTarget, desktopStyle, sampleWidgetPalette } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import {
		applyA11yToWindow,
		CoverImage,
		createDismissPolicy,
		dismissTopmostSurface,
		getA11yStore,
		MatIcon,
		registerLayer
	} from '#ui';
	import type { VisibleWindowRect } from './deps.types.ts';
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
		buildSelectedLineRects,
		buildUniformLineSegments,
		computeFloatingPlacement,
		findTextHitForPointer,
		findWordForDragSelection,
		selectWordRange
	} from './cts-analysis.ts';
	import {
		clampSelectionRect,
		computeBoxDragRect,
		cursorForBoxHit,
		hitTestSelectionBox,
		isCornerHit,
		isResizeHit,
		type BoxDragKind
	} from './selection.ts';
	import { filterTranslateLanguages } from './translate.ts';
	import { drawCaptureCanvas } from './draw.ts';
	import CaptureAnnotationToolsRow from './CaptureAnnotationToolsRow.svelte';
	import CaptureCountdownPill from './CaptureCountdownPill.svelte';
	import CaptureRecordingPill from './CaptureRecordingPill.svelte';
	import CapturePinWindow from './CapturePinWindow.svelte';
	import {
		captureEngine,
		type CaptureMode,
		type CaptureRect,
		type CaptureScope
	} from './capture-engine.svelte.ts';

	$effect(() => {
		const offCountdown = registerLayer('capture.countdown', {
			label: 'Capture Countdown',
			description: 'Countdown pill shown before timed screenshots/recordings',
			icon: 'timer',
			group: 'Capture',
			ownerModuleId: 'capture',
			defaults: {
				layer: 'overlay',
				anchor: ['top'],
				margin: { top: 28, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'exclusive',
				inputMode: 'full',
				transition: 'fade',
				durationMs: 140
			}
		});
		const offRecording = registerLayer('capture.recording', {
			label: 'Recording Indicator',
			description: 'Active screen recording timer and stop button',
			icon: 'radio_button_checked',
			group: 'Capture',
			ownerModuleId: 'capture',
			defaults: {
				layer: 'overlay',
				anchor: ['top', 'right'],
				margin: { top: 18, right: 18, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'full',
				transition: 'fade',
				durationMs: 140
			}
		});
		return () => {
			offCountdown();
			offRecording();
		};
	});

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const inputMode = $derived(captureEngine.getInputMode(ctx));
	const audio = $derived(captureEngine.getAudio(ctx));
	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const touchFriendly = $derived(Boolean(a11yStore.current.largeTargets || inputMode?.hasTouch));

	const captureDismissPolicy = createDismissPolicy({
		id: 'capture-overlay',
		onDismiss: () => captureEngine.closeToolbar()
	});
	$effect(() => {
		if (captureEngine.mode !== 'record' && captureEngine.toolbarOpen) captureDismissPolicy.activate();
		else captureDismissPolicy.deactivate();
		return () => captureDismissPolicy.dispose();
	});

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

	const MIN_SEL = 14;
	const MODE_SWITCHER: ReadonlyArray<{ id: CaptureMode; label: string; icon: string }> = [
		{ id: 'screenshot', label: 'Screenshot', icon: 'photo_camera' },
		{ id: 'record', label: 'Record', icon: 'videocam' }
	];

	// Non-reactive drag/hover tracking per active monitor so 120Hz motion has ZERO Svelte re-renders
	let liveSel: CaptureRect | null = null;
	let liveConnector = '';
	let canvasW = 1920;
	let canvasH = 1080;
	let activeDrag: BoxDragKind = 'none';
	let dragStartX = 0;
	let dragStartY = 0;
	let dragBaseX = 0;
	let dragBaseY = 0;
	let lastDragCurX = 0;
	let lastDragCurY = 0;
	let dragStartRect: CaptureRect = { x: 0, y: 0, w: 0, h: 0 };
	let stylusActive = false;
	let shiftHeld = false;
	let spaceHeld = false;

	let hoverConnector = '';
	let hoverX = -1;
	let hoverY = -1;
	let hoveredWinRect: VisibleWindowRect | null = null;
	let snapCandidate: VisibleWindowRect | null = null;

	const cursorByConn = new Map<string, string>();
	const backdropPictures = new Map<string, { widget: any; tex: PaintableHandle | null }>();
	const visibleWindows = new Map<string, VisibleWindowRect[]>();
	let overlayLoadGen = 0;

	function applyAreaCursor(connector: string, cursor: string): void {
		if (cursorByConn.get(connector) === cursor) return;
		const area = activeAreas.get(connector);
		if (!area) return;
		cursorByConn.set(connector, cursor);
		setWidgetCursor(area, cursor);
	}

	function winRectsEqual(a: VisibleWindowRect | null, b: VisibleWindowRect | null): boolean {
		if (a === b) return true;
		if (!a || !b) return false;
		return a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h && a.title === b.title;
	}

	function releaseBackdropTextures(): void {
		for (const entry of backdropPictures.values()) {
			try {
				entry.widget?.set_paintable?.(null);
			} catch {
				// ignore
			}
			if (entry.tex) {
				releasePaintable(entry.tex);
				entry.tex = null;
			}
		}
	}

	let hasSelection = $state(false);
	let dockDodged = $state(false);
	let selBoxState = $state<{
		connector: string;
		x: number;
		y: number;
		w: number;
		h: number;
	} | null>(null);
	let activeAreas = new Map<string, any>();

	// In-place screenshot annotation state (rendered as 2nd row on whichever toolbar is closer to the mouse)
	let annotToolbarOpen = $state(false);
	let annotAnchor = $state<'sel' | 'dock'>('sel');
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

	type InteractionMode =
		| 'idle'
		| 'box-draw'
		| 'box-move'
		| 'box-resize'
		| 'text-select'
		| 'pending-inside'
		| 'pending-outside';

	let langPickerOpen = $state(false);
	let langSearch = $state('');
	let langSearchFocused = $state(false);
	const filteredTranslateLangs = $derived(filterTranslateLanguages(langSearch));

	const lensSegments = $derived.by(() =>
		captureEngine.lens ? buildUniformLineSegments(captureEngine.lens.lines, captureEngine.lens.words) : []
	);
	const lensSelectedRects = $derived.by(() =>
		captureEngine.lens
			? buildSelectedLineRects(
					captureEngine.lens.lines,
					captureEngine.lens.words,
					captureEngine.lens.selectedWordIndices
				)
			: []
	);

	// Non-reactive 180Hz interaction, shimmer, scan sweep, and Live Text tracking (zero Svelte re-renders while dragging)
	let interactionMode: InteractionMode = 'idle';
	let downStartX = 0;
	let downStartY = 0;
	let lensShimmerElapsed = 1;
	let lensScanPhase = 0;
	let lensWordAnchorIdx = -1;
	let lensHoveredSegmentIdx = -1;
	let lensClickCount = 0;
	let lensLastTapTime = 0;
	let lensLastTapX = 0;
	let lensLastTapY = 0;
	let lensAnimStop: (() => void) | null = null;
	let lensSyncedRect: CaptureRect | null = null;

	const currentAnnotColor = $derived(ANNOTATION_COLORS[annotColorIdx] ?? ANNOTATION_COLORS[0]);
	const currentAnnotWidth = $derived(ANNOTATION_WIDTHS[annotWidthIdx] ?? ANNOTATION_WIDTHS[1]);
	const nextCalloutNum = $derived(annotItems.filter((i) => i.tool === 'callout').length + 1);

	function stopLensAnimationLoop(): void {
		if (lensAnimStop) {
			lensAnimStop();
			lensAnimStop = null;
		}
	}

	function ensureLensAnimationLoop(connector?: string): void {
		if (isReducedMotion()) {
			lensShimmerElapsed = 1;
			stopLensAnimationLoop();
			redrawAllCanvases();
			return;
		}
		if (lensAnimStop) return;
		const targetArea =
			(connector ? activeAreas.get(connector) : undefined) ??
			activeAreas.get(captureEngine.activeOutputConnector) ??
			activeAreas.values().next().value;
		if (!targetArea) return;

		lensAnimStop = onFrame(targetArea, (dt) => {
			if (
				!captureEngine.toolbarOpen ||
				captureEngine.mode !== 'screenshot' ||
				!captureEngine.scanEnabled ||
				isReducedMotion()
			) {
				lensShimmerElapsed = 1;
				lensAnimStop = null;
				redrawAllCanvases();
				return false;
			}
			let active = false;
			if (lensShimmerElapsed < 0.52) {
				lensShimmerElapsed = Math.min(0.52, lensShimmerElapsed + dt);
				active = active || lensShimmerElapsed < 0.52;
			}
			if (captureEngine.lens?.analyzing) {
				lensScanPhase = (lensScanPhase + dt * 1.65) % 1;
				active = true;
			}
			redrawAllCanvases();
			if (!active) lensAnimStop = null;
			return active;
		});
	}

	function toggleScan(connector?: string): void {
		const on = captureEngine.toggleScanEnabled();
		langPickerOpen = false;
		langSearch = '';
		langSearchFocused = false;
		lensHoveredSegmentIdx = -1;
		lensWordAnchorIdx = -1;

		const targetConn = liveConnector || connector || captureEngine.activeOutputConnector;
		const area = activeAreas.get(targetConn);
		const w = Math.max(100, area?.get_width?.() || canvasW);
		const h = Math.max(100, area?.get_height?.() || canvasH);

		if (on) {
			if (pendingTextPos) commitPendingText();
			annotTool = 'select';
			lensShimmerElapsed = 0;
			ensureLensAnimationLoop(targetConn);
			if (liveSel && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL) {
				const rect = { ...liveSel };
				lensSyncedRect = { ...rect };
				void captureEngine.analyzeLensRegion(targetConn, rect, w, h);
			} else if (captureEngine.scope === 'screen') {
				void captureEngine.analyzeLensFullScreen(targetConn, w, h);
			}
		} else {
			stopLensAnimationLoop();
			lensShimmerElapsed = 1;
			lensSyncedRect = null;
			if (captureEngine.scope === 'screen') {
				hasSelection = false;
				selBoxState = null;
				liveSel = null;
				liveConnector = '';
			}
		}
		redrawAllCanvases();
	}

	function clearAllLensAndSel(): void {
		interactionMode = 'idle';
		lensWordAnchorIdx = -1;
		lensHoveredSegmentIdx = -1;
		lensClickCount = 0;
		lensSyncedRect = null;
		langPickerOpen = false;
		langSearch = '';
		langSearchFocused = false;
		captureEngine.clearLensAnalysis();
		clearSelection();
	}


	$effect(() => {
		const mode = captureEngine.mode;
		const tool = annotTool;
		const open = captureEngine.toolbarOpen;
		if (!open) return;
		const cursorName = mode === 'screenshot' && tool === 'text' ? 'text' : 'crosshair';
		cursorByConn.clear();
		for (const conn of activeAreas.keys()) {
			applyAreaCursor(conn, cursorName);
		}
	});

	$effect(() => {
		const lens = captureEngine.lens;
		const open = captureEngine.toolbarOpen;
		const mode = captureEngine.mode;
		const scanning = captureEngine.scanEnabled;
		untrack(() => {
			if (!open || mode !== 'screenshot' || !scanning || !lens) {
				lensSyncedRect = null;
				return;
			}
			if (lens.analyzing) {
				ensureLensAnimationLoop(lens.connector);
			}
			const changed =
				!lensSyncedRect ||
				lensSyncedRect.x !== lens.rect.x ||
				lensSyncedRect.y !== lens.rect.y ||
				lensSyncedRect.w !== lens.rect.w ||
				lensSyncedRect.h !== lens.rect.h;
			if (changed && activeDrag === 'none') {
				liveSel = { ...lens.rect };
				liveConnector = lens.connector;
				lensSyncedRect = { ...lens.rect };
				syncHasSelection();
				redrawAllCanvases();
			} else {
				redrawAllCanvases();
			}
		});
	});

	function syncHasSelection(): void {
		const next = Boolean(liveSel && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL);
		if (next !== hasSelection) hasSelection = next;
		if (next && liveSel && activeDrag === 'none') {
			selBoxState = { connector: liveConnector, ...liveSel };
		} else {
			selBoxState = null;
		}
	}

	function clearOverlayCaches(): void {
		cursorByConn.clear();
		releaseBackdropTextures();
		visibleWindows.clear();
	}

	function hitTestWindow(connector: string, x: number, y: number): VisibleWindowRect | null {
		if (captureEngine.scope !== 'region' || hasSelection || annotToolbarOpen) return null;
		const list = visibleWindows.get(connector);
		if (!list || list.length === 0) return null;
		for (const r of list) {
			if (x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h) {
				return r;
			}
		}
		return null;
	}

	function clearSelection(): void {
		activeDrag = 'none';
		dockDodged = false;
		spaceHeld = false;
		liveSel = null;
		liveConnector = '';
		prevSelBeforeDrag = null;
		hoveredWinRect = null;
		snapCandidate = null;
		hasSelection = false;
		selBoxState = null;
		for (const conn of activeAreas.keys()) {
			applyAreaCursor(conn, 'crosshair');
		}
		redrawAllCanvases();
	}

	const modeMeta = $derived.by(() => {
		const scanOn = captureEngine.scanEnabled;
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
				hint: scanOn
					? 'Drag a box to scan text, QR, or translate · O to toggle Scan'
					: 'Drag to select · Right-click or A to annotate · O to scan · Space to capture',
				cta: scanOn ? 'Scan Screen' : annotItems.length > 0 ? 'Save' : 'Capture',
				ctaIcon: scanOn ? 'document_scanner' : annotItems.length > 0 ? 'check' : 'camera',
				accent: [0.68, 0.84, 0.98]
			},
			record: {
				title: 'Record',
				icon: 'videocam',
				hint: 'Drag region or press Space for full screen',
				cta: 'Record',
				ctaIcon: 'radio_button_checked',
				accent: [0.96, 0.34, 0.42]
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
		captureEngine.mode === 'screenshot' && !captureEngine.scanEnabled
			? scopes
			: scopes.filter((s) => s.id !== 'window')
	);

	function handleHitRadius(): number {
		// >= 44px touch/stylus target diameter (22px radius) in tablet/touch/stylus mode!
		return touchFriendly || stylusActive ? 22 : 12;
	}

	function applyDragCursor(curX: number, curY: number, w: number, h: number): void {
		const cx = Math.max(0, Math.min(w, curX));
		const cy = Math.max(0, Math.min(h, curY));
		hoverX = cx;
		hoverY = cy;
		if (activeDrag === 'none') return;

		if (spaceHeld) {
			const prev = liveSel ?? dragStartRect;
			const stepX = cx - lastDragCurX;
			const stepY = cy - lastDragCurY;
			lastDragCurX = cx;
			lastDragCurY = cy;
			const rw = Math.max(0, Math.min(w, prev.w));
			const rh = Math.max(0, Math.min(h, prev.h));
			const nx = Math.round(Math.max(0, Math.min(w - rw, prev.x + stepX)));
			const ny = Math.round(Math.max(0, Math.min(h - rh, prev.y + stepY)));
			const actualShiftX = nx - prev.x;
			const actualShiftY = ny - prev.y;
			liveSel = { x: nx, y: ny, w: rw, h: rh };
			dragStartRect = {
				x: dragStartRect.x + actualShiftX,
				y: dragStartRect.y + actualShiftY,
				w: dragStartRect.w,
				h: dragStartRect.h
			};
			dragBaseX += actualShiftX;
			dragBaseY += actualShiftY;
			return;
		}

		lastDragCurX = cx;
		lastDragCurY = cy;
		liveSel = computeBoxDragRect(activeDrag, dragStartRect, dragBaseX, dragBaseY, cx, cy, w, h, {
			shiftHeld,
			minSize: MIN_SEL
		});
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

	function resolveClosestAnnotAnchor(connector?: string): 'sel' | 'dock' {
		if (!selBoxState) return 'dock';
		const targetConn = connector || selBoxState.connector || captureEngine.activeOutputConnector;
		const disp = displayEntries.find((d) => d.connector === targetConn);
		const area = activeAreas.get(targetConn);
		const monW = disp?.width || area?.get_width?.() || canvasW || 1920;
		const monH = disp?.height || area?.get_height?.() || canvasH || 1080;
		if (hoverY < 0) return 'sel';
		const selPos = computeFloatingPlacement(selBoxState, 500, 46, monW, monH, 92, 'below');
		const selCenterY = selPos.y + 23;
		const dockCenterY = monH - 56;
		return Math.abs(hoverY - selCenterY) <= Math.abs(hoverY - dockCenterY) ? 'sel' : 'dock';
	}

	function toggleAnnotToolbar(connector?: string, preferredAnchor?: 'sel' | 'dock'): void {
		if (captureEngine.mode !== 'screenshot') return;
		if (!annotToolbarOpen) {
			langPickerOpen = false;
			langSearch = '';
			langSearchFocused = false;
			annotAnchor = preferredAnchor
				? hasSelection
					? preferredAnchor
					: 'dock'
				: resolveClosestAnnotAnchor(connector);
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

	function closeAnnotToolbar(): void {
		if (!annotToolbarOpen) return;
		annotToolbarOpen = false;
		annotTool = 'select';
		pendingTextPos = null;
		textDraft = '';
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

	function triggerCommit(
		connector: string,
		opts?: { copyOnly?: boolean; overrideMode?: CaptureMode | 'ocr' | 'qr' }
	): void {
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
			captureEngine.mode === 'screenshot' &&
			opts?.overrideMode === undefined &&
			(!annotConnector || annotConnector === targetConn)
				? [...annotItems]
				: [];
		void captureEngine.commitSelection(targetConn, rectToCommit, w, h, committedAnnots, opts);
	}

	interface CaptureKeyEvent {
		key: string;
		ctrlKey: boolean;
		shiftKey?: boolean;
		preventDefault(): void;
		stopPropagation(): void;
	}

	function handleCaptureKeyUp(ev: CaptureKeyEvent): void {
		if (ev.key === 'Shift') {
			shiftHeld = false;
			if (activeDrag === 'draw') {
				applyDragCursor(lastDragCurX, lastDragCurY, canvasW, canvasH);
				redrawAllCanvases();
			}
			return;
		}
		if (ev.key === ' ') {
			if (spaceHeld) {
				spaceHeld = false;
				if (activeDrag !== 'none') {
					redrawAllCanvases();
				}
			}
			return;
		}
		if (shiftHeld && !ev.shiftKey) {
			shiftHeld = false;
			if (activeDrag === 'draw') {
				applyDragCursor(lastDragCurX, lastDragCurY, canvasW, canvasH);
				redrawAllCanvases();
			}
		}
	}

	function handleCaptureKey(connector: string, ev: CaptureKeyEvent): void {
		if (!captureEngine.toolbarOpen) return;
		const key = ev.key;
		const isCtrl = ev.ctrlKey;

		if (key === 'Shift' || ev.shiftKey) {
			const prev = shiftHeld;
			shiftHeld = true;
			if (!prev && activeDrag === 'draw') {
				applyDragCursor(lastDragCurX, lastDragCurY, canvasW, canvasH);
				redrawAllCanvases();
			}
			if (key === 'Shift') return;
		}

		if (key === 'Escape') {
			ev.preventDefault();
			ev.stopPropagation();
			if (langPickerOpen) {
				langPickerOpen = false;
				langSearch = '';
				langSearchFocused = false;
			} else if (pendingTextPos) {
				pendingTextPos = null;
				textDraft = '';
				redrawAllCanvases();
			} else if (annotToolbarOpen) {
				annotToolbarOpen = false;
				annotTool = 'select';
				redrawAllCanvases();
			} else if (liveSel || captureEngine.lens) {
				clearAllLensAndSel();
			} else if (!dismissTopmostSurface()) {
				captureEngine.closeToolbar();
			}
			return;
		}

		// When the inline text bar or language picker search is focused, let typing/Return go straight into the <entry>.
		if (pendingTextPos || langSearchFocused) return;

		const targetConn = liveConnector || connector || captureEngine.activeOutputConnector;
		const area = activeAreas.get(targetConn);
		const areaW = Math.max(100, area?.get_width?.() || canvasW);
		const areaH = Math.max(100, area?.get_height?.() || canvasH);

		if (isCtrl) {
			const lower = key.toLowerCase();
			if (captureEngine.mode === 'screenshot') {
				if ((lower === 'z' && ev.shiftKey) || lower === 'y') {
					ev.preventDefault();
					ev.stopPropagation();
					redoAnnot();
					return;
				}
				if (lower === 'z') {
					ev.preventDefault();
					ev.stopPropagation();
					undoAnnot();
					return;
				}
				if (key === ' ') {
					ev.preventDefault();
					ev.stopPropagation();
					toggleAnnotToolbar(connector);
					return;
				}
				if (lower === 'c') {
					ev.preventDefault();
					ev.stopPropagation();
					if (!(captureEngine.scanEnabled && captureEngine.copyLensText(false))) {
						if (liveSel || captureEngine.scope === 'screen') {
							triggerCommit(connector, { copyOnly: true });
						}
					}
					return;
				}
				if (lower === 'a' && captureEngine.scanEnabled && (captureEngine.lens?.words.length ?? 0) > 0) {
					ev.preventDefault();
					ev.stopPropagation();
					captureEngine.selectAllLensWords();
					redrawAllCanvases();
					return;
				}
			}
			return;
		}

		if (key === ' ' || key === 'Enter') {
			ev.preventDefault();
			ev.stopPropagation();
			if (key === ' ' && activeDrag !== 'none') {
				spaceHeld = true;
				return;
			}
			if (captureEngine.mode === 'screenshot' && captureEngine.scanEnabled) {
				if (!captureEngine.lens && !liveSel) {
					void captureEngine.analyzeLensFullScreen(targetConn, areaW, areaH);
				} else if (!captureEngine.copyLensText(false)) {
					triggerCommit(connector);
				}
				return;
			}
			triggerCommit(connector);
			return;
		}

		if (captureEngine.mode === 'screenshot') {
			const lower = key.toLowerCase();
			if (lower === 'a') {
				ev.preventDefault();
				ev.stopPropagation();
				toggleAnnotToolbar(connector);
				return;
			}
			if (lower === 'o') {
				ev.preventDefault();
				ev.stopPropagation();
				toggleScan(connector);
				return;
			}
			if (lower === 't' && captureEngine.scanEnabled && captureEngine.lens?.fullText.trim()) {
				ev.preventDefault();
				ev.stopPropagation();
				if (captureEngine.lens.translations.length > 0) {
					captureEngine.toggleLensTranslationOverlay();
				} else {
					void captureEngine.runLensTranslate();
				}
				return;
			}
			if (lower === 'l') {
				const rect =
					liveSel && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL
						? { ...liveSel }
						: captureEngine.lens?.rect
							? { ...captureEngine.lens.rect }
							: captureEngine.scope === 'screen'
								? { x: 0, y: 0, w: areaW, h: areaH }
								: null;
				if (rect) {
					ev.preventDefault();
					ev.stopPropagation();
					void captureEngine.searchRegionWithLens(targetConn, rect, areaW, areaH);
					return;
				}
			}
			if (lower === 'p') {
				const rect =
					liveSel && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL
						? { ...liveSel }
						: captureEngine.lens?.rect
							? { ...captureEngine.lens.rect }
							: null;
				if (rect) {
					ev.preventDefault();
					ev.stopPropagation();
					void captureEngine.pinSelectionRect(targetConn, rect, areaW, areaH);
					return;
				}
			}
			if (annotToolbarOpen) {
				if (key === '0' || lower === 'v') {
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
		}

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
		if (key === '3' && captureEngine.mode === 'screenshot' && !captureEngine.scanEnabled) {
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

	function attachBackdropFor(connector: string) {
		return setup((widget: any) => {
			widget.set_can_shrink?.(true);
			widget.set_can_target?.(false);
			const prev = backdropPictures.get(connector);
			if (prev?.tex) {
				releasePaintable(prev.tex);
			}
			const info = captureEngine.getOutputInfo(connector);
			const nextTex = captureEngine.toolbarOpen ? (info.frozenTexture ?? null) : null;
			const entry: { widget: any; tex: PaintableHandle | null } = {
				widget,
				tex: nextTex
			};
			backdropPictures.set(connector, entry);
			widget.set_paintable?.(
				nextTex ? (unwrapPaintableHandle(nextTex) ?? nextTex) : null
			);

			const scope = new SignalScope();
			scope.connect(widget, 'unmap', () => {
				try {
					widget.set_paintable?.(null);
				} catch {
					// ignore
				}
				if (entry.tex) {
					releasePaintable(entry.tex);
					entry.tex = null;
				}
			});

			return () => {
				scope.dispose();
				try {
					widget.set_paintable?.(null);
				} catch {
					// ignore
				}
				if (entry.tex) {
					releasePaintable(entry.tex);
					entry.tex = null;
				}
				if (backdropPictures.get(connector) === entry) {
					backdropPictures.delete(connector);
				}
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
				drawCaptureCanvas(widget, cr, width, height, connector, {
					liveConnector,
					liveSel,
					activeDrag,
					annotToolbarOpen,
					annotTool,
					hoverConnector,
					hoveredWinRect,
					lensShimmerElapsed,
					lensScanPhase,
					lensSegments,
					lensSelectedRects,
					lensHoveredSegmentIdx,
					touchFriendly,
					stylusActive,
					accent: modeMeta.accent,
					drawAnnotations: drawOverlayAnnotations
				});
			};

			widget.set_draw_func?.(draw);
			applyAreaCursor(connector, 'crosshair');

			const unlistenContextMenu = listenContextMenu(widget, () => {
				if (captureEngine.mode === 'screenshot') {
					toggleAnnotToolbar(connector);
					return;
				}
				if (liveSel) {
					clearAllLensAndSel();
				} else {
					captureEngine.closeToolbar();
				}
			});

			return () => {
				activeAreas.delete(connector);
				cursorByConn.delete(connector);
				unlistenContextMenu();
				widget.set_draw_func?.(null);
			};
		});
	}

	function activeScanSessionFor(connector: string) {
		return captureEngine.mode === 'screenshot' &&
			captureEngine.scanEnabled &&
			captureEngine.lens &&
			captureEngine.lens.connector === connector
			? captureEngine.lens
			: null;
	}

	function updateHoverState(connector: string, x: number, y: number): void {
		if (interactionMode !== 'idle' || activeDrag !== 'none' || annotStrokeActive) return;

		if (langPickerOpen) {
			applyAreaCursor(connector, 'default');
			return;
		}

		if (captureEngine.mode === 'screenshot' && annotTool !== 'select') {
			applyAreaCursor(connector, annotTool === 'text' ? 'text' : 'crosshair');
			let needRedraw = false;
			if (hoveredWinRect !== null) {
				hoveredWinRect = null;
				needRedraw = true;
			}
			if (lensHoveredSegmentIdx !== -1) {
				lensHoveredSegmentIdx = -1;
				needRedraw = true;
			}
			if (needRedraw) activeAreas.get(connector)?.queue_draw?.();
			return;
		}

		const lens = activeScanSessionFor(connector);
		const canPickText = Boolean(
			lens &&
				annotTool === 'select' &&
				!lens.showTranslationOverlay &&
				lensSegments.length > 0 &&
				!lens.analyzing
		);

		if (lens?.fullScreenMode && captureEngine.scope === 'screen') {
			const textHit = canPickText
				? findTextHitForPointer(lens.lines, lens.words, lensSegments, x, y, 6, 4)
				: null;
			applyAreaCursor(connector, textHit ? 'text' : 'crosshair');
			const nextSeg = textHit ? textHit.segmentIndex : -1;
			if (nextSeg !== lensHoveredSegmentIdx) {
				lensHoveredSegmentIdx = nextSeg;
				activeAreas.get(connector)?.queue_draw?.();
			}
			return;
		}

		const hasBox = Boolean(
			captureEngine.scope === 'region' &&
				liveSel &&
				liveConnector === connector &&
				liveSel.w >= MIN_SEL &&
				liveSel.h >= MIN_SEL
		);
		if (hasBox && liveSel) {
			const hit = hitTestSelectionBox(liveSel, x, y, {
				handleRadius: handleHitRadius(),
				minSize: MIN_SEL
			});
			const textHit =
				canPickText && lens && !isCornerHit(hit)
					? findTextHitForPointer(lens.lines, lens.words, lensSegments, x, y, 6, 4)
					: null;
			const effectiveCursor = isCornerHit(hit)
				? cursorForBoxHit(hit)
				: textHit
					? 'text'
					: cursorForBoxHit(hit, { canMoveInside: true });
			applyAreaCursor(connector, effectiveCursor);

			const nextSeg = !isCornerHit(hit) && textHit ? textHit.segmentIndex : -1;
			let needRedraw = false;
			if (nextSeg !== lensHoveredSegmentIdx) {
				lensHoveredSegmentIdx = nextSeg;
				needRedraw = true;
			}
			if (hoveredWinRect !== null) {
				hoveredWinRect = null;
				needRedraw = true;
			}
			if (needRedraw) activeAreas.get(connector)?.queue_draw?.();
			return;
		}

		applyAreaCursor(connector, 'crosshair');
		let needRedraw = false;
		if (lensHoveredSegmentIdx !== -1) {
			lensHoveredSegmentIdx = -1;
			needRedraw = true;
		}
		if (captureEngine.scope === 'region') {
			const nextWin = hitTestWindow(connector, x, y);
			if (!winRectsEqual(nextWin, hoveredWinRect)) {
				hoveredWinRect = nextWin;
				needRedraw = true;
			}
		} else if (hoveredWinRect !== null) {
			hoveredWinRect = null;
			needRedraw = true;
		}
		if (needRedraw) activeAreas.get(connector)?.queue_draw?.();
	}

	function beginTextSelect(
		connector: string,
		lens: NonNullable<typeof captureEngine.lens>,
		textHit: { wordIndex: number; lineId: number; segmentIndex: number },
		sx: number,
		sy: number
	): void {
		const now = Date.now();
		const sameSpot =
			now - lensLastTapTime < 360 && Math.hypot(sx - lensLastTapX, sy - lensLastTapY) <= 14;
		lensClickCount = sameSpot ? lensClickCount + 1 : 1;
		lensLastTapTime = now;
		lensLastTapX = sx;
		lensLastTapY = sy;

		interactionMode = 'text-select';
		lensWordAnchorIdx = textHit.wordIndex;
		if (lensClickCount >= 3) {
			captureEngine.selectAllLensWords();
		} else if (lensClickCount === 2) {
			const lineObj = lens.lines.find((l) => l.id === textHit.lineId);
			if (lineObj && lineObj.wordIndices.length > 0) {
				captureEngine.setLensSelectedWords(lineObj.wordIndices);
			} else {
				captureEngine.setLensSelectedWords([textHit.wordIndex]);
			}
		} else {
			captureEngine.setLensSelectedWords([textHit.wordIndex]);
		}
		applyAreaCursor(connector, 'text');
		redrawAllCanvases();
	}

	function beginPointerInteraction(connector: string, sx: number, sy: number, w: number, h: number): void {
		if (captureEngine.mode === 'screenshot' && annotTool !== 'select') {
			dockDodged = true;
			beginAnnotStroke(connector, sx, sy, w, h);
			return;
		}

		if (langPickerOpen) {
			langPickerOpen = false;
			langSearch = '';
			langSearchFocused = false;
			interactionMode = 'idle';
			activeDrag = 'none';
			dockDodged = false;
			updateHoverState(connector, sx, sy);
			return;
		}

		downStartX = sx;
		downStartY = sy;
		dragStartX = sx;
		dragStartY = sy;
		dragBaseX = sx;
		dragBaseY = sy;
		lastDragCurX = sx;
		lastDragCurY = sy;
		snapCandidate = null;
		hoveredWinRect = null;
		lensHoveredSegmentIdx = -1;

		const lens = activeScanSessionFor(connector);
		const canPickText = Boolean(
			lens &&
				annotTool === 'select' &&
				!lens.showTranslationOverlay &&
				lensSegments.length > 0 &&
				!lens.analyzing
		);

		if (lens?.fullScreenMode && captureEngine.scope === 'screen') {
			const textHit = canPickText
				? findTextHitForPointer(lens.lines, lens.words, lensSegments, sx, sy, 6, 4)
				: null;
			if (textHit) {
				beginTextSelect(connector, lens, textHit, sx, sy);
				return;
			}
			if (lens.selectedWordIndices.length > 0) {
				captureEngine.setLensSelectedWords([]);
				redrawAllCanvases();
			}
			return;
		}

		if (captureEngine.scope !== 'region') {
			redrawAllCanvases();
			return;
		}

		const hasBox = Boolean(
			liveSel && liveConnector === connector && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL
		);
		if (hasBox && liveSel) {
			const hit = hitTestSelectionBox(liveSel, sx, sy, {
				handleRadius: handleHitRadius(),
				minSize: MIN_SEL
			});
			const textHit =
				canPickText && lens && !isCornerHit(hit)
					? findTextHitForPointer(lens.lines, lens.words, lensSegments, sx, sy, 6, 4)
					: null;

			if (isCornerHit(hit)) {
				prevSelBeforeDrag = { ...liveSel };
				interactionMode = 'box-resize';
				activeDrag = hit;
				dockDodged = true;
				selBoxState = null;
				dragStartRect = { ...liveSel };
				applyAreaCursor(connector, cursorForBoxHit(hit));
				redrawAllCanvases();
				return;
			}

			if (textHit && lens) {
				beginTextSelect(connector, lens, textHit, sx, sy);
				return;
			}

			if (isResizeHit(hit)) {
				prevSelBeforeDrag = { ...liveSel };
				interactionMode = 'box-resize';
				activeDrag = hit;
				dockDodged = true;
				selBoxState = null;
				dragStartRect = { ...liveSel };
				applyAreaCursor(connector, cursorForBoxHit(hit));
				redrawAllCanvases();
				return;
			}

			if (hit === 'inside') {
				prevSelBeforeDrag = { ...liveSel };
				if (lens) {
					interactionMode = 'pending-inside';
					dragStartRect = { ...liveSel };
				} else {
					interactionMode = 'box-move';
					activeDrag = 'move';
					liveConnector = connector;
					dockDodged = true;
					selBoxState = null;
					dragStartRect = { ...liveSel };
					applyAreaCursor(connector, 'grabbing');
					redrawAllCanvases();
				}
				return;
			}

			if (lens) {
				interactionMode = 'pending-outside';
				dragStartRect = { ...liveSel };
				return;
			}

			prevSelBeforeDrag = { ...liveSel };
		} else {
			prevSelBeforeDrag = null;
		}

		// Start new rectangular box draw (with window snap candidate on quick click)
		snapCandidate = hitTestWindow(connector, sx, sy);
		liveConnector = connector;
		interactionMode = 'box-draw';
		activeDrag = 'draw';
		dockDodged = true;
		selBoxState = null;
		liveSel = { x: Math.round(sx), y: Math.round(sy), w: 0, h: 0 };
		dragStartRect = { ...liveSel };
		syncHasSelection();
		applyAreaCursor(connector, 'crosshair');
		redrawAllCanvases();
	}

	function movePointerInteraction(connector: string, curX: number, curY: number, w: number, h: number): void {
		if (annotStrokeActive) {
			updateAnnotStroke(curX, curY, w, h);
			return;
		}
		const cx = Math.max(0, Math.min(w, curX));
		const cy = Math.max(0, Math.min(h, curY));
		hoverX = cx;
		hoverY = cy;

		if (interactionMode === 'text-select') {
			const lens = activeScanSessionFor(connector);
			if (!lens) return;
			lastDragCurX = cx;
			lastDragCurY = cy;
			if (lensClickCount >= 3 && Math.hypot(cx - downStartX, cy - downStartY) < 6) {
				return;
			}
			const targetWord = findWordForDragSelection(lens.lines, lens.words, cx, cy);
			if (targetWord >= 0) {
				const range = selectWordRange(lens.words, lensWordAnchorIdx, targetWord);
				const prev = lens.selectedWordIndices;
				if (range.length !== prev.length || range.some((v, idx) => prev[idx] !== v)) {
					captureEngine.setLensSelectedWords(range);
					redrawAllCanvases();
				}
			}
			return;
		}

		if (interactionMode === 'pending-inside') {
			if (Math.hypot(cx - downStartX, cy - downStartY) >= 6) {
				interactionMode = 'box-move';
				activeDrag = 'move';
				dockDodged = true;
				selBoxState = null;
				liveConnector = connector;
				dragBaseX = downStartX;
				dragBaseY = downStartY;
				if (liveSel) dragStartRect = { ...liveSel };
				applyAreaCursor(connector, 'grabbing');
				applyDragCursor(cx, cy, w, h);
				activeAreas.get(connector)?.queue_draw?.();
			}
			return;
		}

		if (interactionMode === 'pending-outside') {
			if (Math.hypot(cx - downStartX, cy - downStartY) >= 6) {
				captureEngine.clearLensAnalysis();
				lensSyncedRect = null;
				snapCandidate = null;
				hoveredWinRect = null;
				liveConnector = connector;
				liveSel = { x: Math.round(downStartX), y: Math.round(downStartY), w: 0, h: 0 };
				dragStartRect = { ...liveSel };
				dragBaseX = downStartX;
				dragBaseY = downStartY;
				interactionMode = 'box-draw';
				activeDrag = 'draw';
				dockDodged = true;
				selBoxState = null;
				applyAreaCursor(connector, 'crosshair');
				applyDragCursor(cx, cy, w, h);
				redrawAllCanvases();
			}
			return;
		}

		if (
			(interactionMode === 'box-draw' || interactionMode === 'box-move' || interactionMode === 'box-resize') &&
			activeDrag !== 'none'
		) {
			applyDragCursor(cx, cy, w, h);
			activeAreas.get(connector)?.queue_draw?.();
		}
	}

	function endPointerInteraction(connector: string, endX: number, endY: number, w: number, h: number): void {
		if (annotStrokeActive) {
			updateAnnotStroke(endX, endY, w, h);
			dockDodged = false;
			finishAnnotStroke();
			return;
		}

		const modeAtEnd = interactionMode;
		interactionMode = 'idle';
		dockDodged = false;

		if (modeAtEnd === 'idle') {
			activeDrag = 'none';
			spaceHeld = false;
			return;
		}

		if (modeAtEnd === 'text-select') {
			activeDrag = 'none';
			spaceHeld = false;
			syncHasSelection();
			redrawAllCanvases();
			updateHoverState(connector, endX, endY);
			return;
		}

		if (modeAtEnd === 'pending-inside') {
			activeDrag = 'none';
			spaceHeld = false;
			prevSelBeforeDrag = null;
			if ((captureEngine.lens?.selectedWordIndices.length ?? 0) > 0) {
				captureEngine.setLensSelectedWords([]);
			}
			syncHasSelection();
			redrawAllCanvases();
			updateHoverState(connector, endX, endY);
			return;
		}

		if (modeAtEnd === 'pending-outside') {
			activeDrag = 'none';
			spaceHeld = false;
			prevSelBeforeDrag = null;
			clearAllLensAndSel();
			updateHoverState(connector, endX, endY);
			return;
		}

		if (activeDrag === 'none') {
			spaceHeld = false;
			return;
		}

		if (!spaceHeld) {
			applyDragCursor(endX, endY, w, h);
		}
		const finished = activeDrag;
		activeDrag = 'none';
		spaceHeld = false;
		prevSelBeforeDrag = null;
		const cand = snapCandidate;
		snapCandidate = null;
		hoveredWinRect = null;
		const clickDist = Math.hypot(endX - downStartX, endY - downStartY);

		if (liveSel && (liveSel.w < MIN_SEL || liveSel.h < MIN_SEL)) {
			if (finished === 'draw' && clickDist < 10 && cand && cand.w >= MIN_SEL && cand.h >= MIN_SEL) {
				liveSel = clampSelectionRect(cand, w, h, MIN_SEL);
			} else {
				liveSel = null;
			}
		}

		if (captureEngine.mode === 'screenshot' && captureEngine.scanEnabled) {
			if (liveSel && liveSel.w >= MIN_SEL && liveSel.h >= MIN_SEL) {
				const finalRect = { ...liveSel };
				lensSyncedRect = { ...finalRect };
				syncHasSelection();
				ensureLensAnimationLoop(connector);
				redrawAllCanvases();
				updateHoverState(connector, endX, endY);
				void captureEngine.analyzeLensRegion(connector, finalRect, w, h);
				return;
			}
			captureEngine.clearLensAnalysis();
			lensSyncedRect = null;
		}

		syncHasSelection();
		redrawAllCanvases();
		updateHoverState(connector, endX, endY);
	}

	function cancelPointerInteraction(connector: string): void {
		interactionMode = 'idle';
		activeDrag = 'none';
		dockDodged = false;
		spaceHeld = false;
		longPressHandled = false;
		snapCandidate = null;
		prevSelBeforeDrag = null;
		cancelAnnotStroke();
		syncHasSelection();
		applyAreaCursor(connector, 'crosshair');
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
				hoverConnector = connector;
				hoverX = sx;
				hoverY = sy;
				dragStartX = sx;
				dragStartY = sy;
				beginPointerInteraction(connector, sx, sy, w, h);
			},
			onMove: (dx, dy) => {
				if (longPressHandled) return;
				const area = activeAreas.get(connector);
				const w = Math.max(100, area?.get_width?.() || canvasW);
				const h = Math.max(100, area?.get_height?.() || canvasH);
				canvasW = w;
				canvasH = h;
				movePointerInteraction(connector, dragStartX + dx, dragStartY + dy, w, h);
			},
			onEnd: (dx, dy) => {
				if (longPressHandled) {
					longPressHandled = false;
					interactionMode = 'idle';
					activeDrag = 'none';
					dockDodged = false;
					spaceHeld = false;
					return;
				}
				const area = activeAreas.get(connector);
				const w = Math.max(100, area?.get_width?.() || canvasW);
				const h = Math.max(100, area?.get_height?.() || canvasH);
				canvasW = w;
				canvasH = h;
				endPointerInteraction(connector, dragStartX + dx, dragStartY + dy, w, h);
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

	let wasOpen = false;
	let prevMode: CaptureMode = captureEngine.mode;
	let prevScope: CaptureScope = captureEngine.scope;
	let prevScan = captureEngine.scanEnabled;

	$effect(() => {
		return () => {
			if (dockExitTimer !== null) {
				clearTimeout(dockExitTimer);
				dockExitTimer = null;
			}
			stopLensAnimationLoop();
			overlayLoadGen += 1;
			clearOverlayCaches();
		};
	});

	// Populate frozen image / visible window caches on open; preserve selection when switching modes live
	$effect(() => {
		const open = captureEngine.toolbarOpen;
		const currentMode = captureEngine.mode;
		const currentScope = captureEngine.scope;
		const currentScan = captureEngine.scanEnabled;
		const entriesSnapshot = displayEntries;
		untrack(() => {
			if (!open) {
				wasOpen = false;
				prevMode = currentMode;
				prevScope = currentScope;
				prevScan = currentScan;
				overlayLoadGen += 1;
				stopLensAnimationLoop();
				clearOverlayCaches();
				activeDrag = 'none';
				dockDodged = false;
				spaceHeld = false;
				shiftHeld = false;
				hoverConnector = '';
				hoverX = -1;
				hoverY = -1;
				hoveredWinRect = null;
				snapCandidate = null;
				liveSel = null;
				liveConnector = '';
				hasSelection = false;
				selBoxState = null;
				prevSelBeforeDrag = null;
				longPressHandled = false;
				interactionMode = 'idle';
				lensWordAnchorIdx = -1;
				lensHoveredSegmentIdx = -1;
				lensClickCount = 0;
				lensShimmerElapsed = 1;
				lensSyncedRect = null;
				langPickerOpen = false;
				langSearch = '';
				langSearchFocused = false;
				cancelAnnotStroke();
				annotItems = [];
				annotRedoStack = [];
				annotConnector = '';
				pendingTextPos = null;
				textDraft = '';
				annotToolbarOpen = false;
				annotAnchor = 'sel';
				annotTool = 'select';
				return;
			}

			if (!wasOpen) {
				wasOpen = true;
				prevMode = currentMode;
				prevScope = currentScope;
				prevScan = currentScan;
				const gen = ++overlayLoadGen;
				clearOverlayCaches();

				const winCap = captureEngine.getCompositor(ctx)?.windowCapture;
				if (winCap?.listVisibleWindowRects) {
					for (const disp of entriesSnapshot) {
						void winCap
							.listVisibleWindowRects(disp.connector)
							.then((rects) => {
								if (gen !== overlayLoadGen || !captureEngine.toolbarOpen) return;
								visibleWindows.set(disp.connector, rects);
								activeAreas.get(disp.connector)?.queue_draw?.();
							})
							.catch(() => {});
					}
				}

				activeDrag = 'none';
				interactionMode = 'idle';
				dockDodged = false;
				spaceHeld = false;
				shiftHeld = false;
				hoverConnector = '';
				hoverX = -1;
				hoverY = -1;
				hoveredWinRect = null;
				snapCandidate = null;
				liveSel = null;
				liveConnector = '';
				hasSelection = false;
				selBoxState = null;
				prevSelBeforeDrag = null;
				longPressHandled = false;
				lensWordAnchorIdx = -1;
				lensHoveredSegmentIdx = -1;
				lensClickCount = 0;
				lensSyncedRect = null;
				langPickerOpen = false;
				langSearch = '';
				langSearchFocused = false;
				cancelAnnotStroke();
				annotItems = [];
				annotRedoStack = [];
				annotConnector = '';
				pendingTextPos = null;
				textDraft = '';
				if (currentMode === 'screenshot' && captureEngine.annotateAfter) {
					annotToolbarOpen = true;
					annotAnchor = 'dock';
					annotTool = lastDrawTool;
				} else {
					annotToolbarOpen = false;
					annotAnchor = 'sel';
					annotTool = 'select';
				}
				if (currentMode === 'screenshot' && currentScan) {
					lensShimmerElapsed = 0;
					queueMicrotask(() => {
						if (captureEngine.toolbarOpen && captureEngine.mode === 'screenshot' && captureEngine.scanEnabled) {
							ensureLensAnimationLoop(captureEngine.activeOutputConnector);
						}
					});
				} else {
					lensShimmerElapsed = 1;
				}
				redrawAllCanvases();
				return;
			}

			// Live mode/scope/scan switch while overlay stays open
			if (currentScope !== prevScope) {
				prevScope = currentScope;
				if (currentScope !== 'region') {
					activeDrag = 'none';
					dockDodged = false;
					liveSel = null;
					liveConnector = '';
					hasSelection = false;
					selBoxState = null;
					hoveredWinRect = null;
					snapCandidate = null;
					captureEngine.clearLensAnalysis();
					lensSyncedRect = null;
				}
			}
			if (currentMode !== prevMode || currentScan !== prevScan) {
				prevMode = currentMode;
				prevScan = currentScan;
				langPickerOpen = false;
				langSearch = '';
				langSearchFocused = false;
				interactionMode = 'idle';
				if (currentMode === 'screenshot' && currentScan) {
					lensShimmerElapsed = 0;
					ensureLensAnimationLoop(captureEngine.activeOutputConnector);
				} else {
					stopLensAnimationLoop();
					lensHoveredSegmentIdx = -1;
					lensWordAnchorIdx = -1;
				}
			}
			if (currentMode !== 'screenshot') {
				annotToolbarOpen = false;
				annotAnchor = 'sel';
				annotTool = 'select';
				pendingTextPos = null;
				textDraft = '';
			}
			redrawAllCanvases();
		});
	});
</script>

<!-- 1. Multi-Monitor Interactive Capture Selection Overlays -->
{#if dockMounted}
	{@const showAnnotInSel = captureEngine.mode === 'screenshot' && annotToolbarOpen && annotAnchor === 'sel'}
	{@const showAnnotInDock = captureEngine.mode === 'screenshot' && annotToolbarOpen && (!hasSelection || annotAnchor === 'dock')}
	{@const safeBottom = showAnnotInDock ? 148 : 92}
	{#each displayEntries as disp (disp.key)}
		{@const isPrimaryDockMon =
			disp.connector === captureEngine.activeOutputConnector ||
			(!captureEngine.activeOutputConnector && disp.key === displayEntries[0]?.key)}
		{@const activeLens =
			captureEngine.mode === 'screenshot' &&
			captureEngine.scanEnabled &&
			captureEngine.lens &&
			captureEngine.lens.connector === disp.connector
				? captureEngine.lens
				: null}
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
			onkeyupcapture={(ev) => handleCaptureKeyUp(ev)}
		>
			<overlay hexpand vexpand>
				<picture
					type="child"
					class="cap-frozen-bg"
					visible={captureEngine.mode !== 'record' && captureEngine.toolbarOpen}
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
					onpointermove={(e) => {
						if (interactionMode !== 'idle' || activeDrag !== 'none' || annotStrokeActive) return;
						hoverConnector = disp.connector;
						hoverX = e.offsetX;
						hoverY = e.offsetY;
						updateHoverState(disp.connector, hoverX, hoverY);
					}}
					onpointerleave={() => {
						if (lensHoveredSegmentIdx !== -1) {
							lensHoveredSegmentIdx = -1;
							activeAreas.get(disp.connector)?.queue_draw?.();
						}
						if (hoverConnector === disp.connector && interactionMode === 'idle' && activeDrag === 'none') {
							hoverConnector = '';
							hoverX = -1;
							hoverY = -1;
							if (hoveredWinRect !== null) {
								hoveredWinRect = null;
								activeAreas.get(disp.connector)?.queue_draw?.();
							}
						}
					}}
					{@attach attachCanvasFor(disp.connector)}
					{@attach attachCanvasDragFor(disp.connector)}
					{@attach longPress({
						button: 1,
						delayFactor: 0.75,
						onPressed: () => {
							if (captureEngine.mode !== 'screenshot') return;
							longPressHandled = true;
							interactionMode = 'idle';
							dockDodged = false;
							spaceHeld = false;
							cancelAnnotStroke();
							if (activeDrag === 'draw' && (!liveSel || liveSel.w < MIN_SEL || liveSel.h < MIN_SEL)) {
								activeDrag = 'none';
								liveSel = prevSelBeforeDrag ? { ...prevSelBeforeDrag } : null;
								syncHasSelection();
							}
							prevSelBeforeDrag = null;
							snapCandidate = null;
							toggleAnnotToolbar(disp.connector);
						}
					})}
					onpointercancel={() => {
						cancelPointerInteraction(disp.connector);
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
							hoverConnector = disp.connector;
							hoverX = ev.x;
							hoverY = ev.y;
							dragStartX = ev.x;
							dragStartY = ev.y;
							beginPointerInteraction(disp.connector, ev.x, ev.y, w, h);
						},
						onMotion: (ev) => {
							const area = activeAreas.get(disp.connector);
							const w = Math.max(100, area?.get_width?.() || disp.width);
							const h = Math.max(100, area?.get_height?.() || disp.height);
							canvasW = w;
							canvasH = h;
							if (interactionMode === 'idle' && activeDrag === 'none' && !annotStrokeActive) {
								hoverConnector = disp.connector;
								hoverX = ev.x;
								hoverY = ev.y;
								updateHoverState(disp.connector, ev.x, ev.y);
								return;
							}
							movePointerInteraction(disp.connector, ev.x, ev.y, w, h);
						},
						onUp: (ev) => {
							const area = activeAreas.get(disp.connector);
							const w = Math.max(100, area?.get_width?.() || disp.width);
							const h = Math.max(100, area?.get_height?.() || disp.height);
							canvasW = w;
							canvasH = h;
							endPointerInteraction(disp.connector, ev?.x ?? lastDragCurX, ev?.y ?? lastDragCurY, w, h);
						}
					})}
				/>

				{#if
					selBoxState &&
					selBoxState.connector === disp.connector &&
					!dockDodged &&
					!pendingTextPos &&
					(captureEngine.scope === 'region' || Boolean(activeLens))
				}
					{@const selBox = selBoxState}
					{@const hasText = Boolean(activeLens?.fullText.trim())}
					{@const hasSelText = Boolean(activeLens && activeLens.selectedWordIndices.length > 0)}
					{@const hasContext = Boolean(activeLens && (activeLens.qrs.length > 0 || activeLens.entities.length > 0))}
					{@const monW = disp.width || 1920}
					{@const monH = disp.height || 1080}
					{@const baseW =
						captureEngine.mode === 'record'
							? 196
							: activeLens
								? hasContext || hasText
									? 640
									: 480
								: 500}
					{@const estW = Math.min(monW - 32, showAnnotInSel ? Math.max(baseW, touchFriendly ? 780 : 690) : baseW)}
					{@const estH = 46 + (hasContext ? 34 : 0) + (showAnnotInSel ? 44 : 0)}
					{@const barPos = computeFloatingPlacement(selBox, estW, estH, monW, monH, safeBottom, 'below')}
					<box
						type="overlay"
						class={['shell-surface-popover', 'cap-sel-bar', captureEngine.mode]}
						orientation="vertical"
						halign="start"
						valign="start"
						margin-start={barPos.x}
						margin-top={barPos.y}
						spacing={6}
						accessible-role="toolbar"
						aria-label={activeLens ? 'Selection and Scan actions' : 'Selection quick actions'}
						{@attach blurTarget('popover')}
					>
						{#if hasContext && activeLens}
							<box class="cap-cts-context-row" spacing={5} valign="center">
								{#each activeLens.qrs as qr, qIdx (`qr-${qIdx}`)}
									{#if qr.kind === 'wifi' && qr.wifi}
										{@const wifiInfo = qr.wifi}
										<button
											class="cap-cts-chip qr"
											focusable
											aria-label={`Join Wi-Fi ${wifiInfo.ssid}`}
											tooltip={qr.detail || 'Connect to Wi-Fi'}
											onclick={() =>
												void captureEngine.connectWifiQr(wifiInfo.ssid, wifiInfo.password)}
										>
											<box spacing={4} valign="center">
												<MatIcon name="wifi" size={13} />
												<label>{qr.label}</label>
											</box>
										</button>
									{:else if qr.url}
										{@const targetUrl = qr.url}
										<button
											class="cap-cts-chip qr"
											focusable
											aria-label={`Open ${qr.label}`}
											tooltip={qr.raw}
											onclick={() => captureEngine.openUrlSafe(targetUrl)}
										>
											<box spacing={4} valign="center">
												<MatIcon name="qr_code_2" size={13} />
												<label>{qr.label}</label>
												<MatIcon name="open_in_new" size={12} />
											</box>
										</button>
									{:else}
										<button
											class="cap-cts-chip qr"
											focusable
											aria-label={`Copy QR ${qr.label}`}
											tooltip={`Copy: ${qr.raw}`}
											onclick={() => captureEngine.copyTextWithNotice(qr.raw, 'QR Copied')}
										>
											<box spacing={4} valign="center">
												<MatIcon name="qr_code_2" size={13} />
												<label>{qr.label}</label>
											</box>
										</button>
									{/if}
								{/each}

								{#each activeLens.entities as ent, eIdx (`ent-${eIdx}`)}
									<button
										class={['cap-cts-chip', ent.kind]}
										focusable
										aria-label={`${ent.kind}: ${ent.label}`}
										tooltip={ent.actionUrl
											? `Open ${ent.copyValue}`
											: `Copy ${ent.copyValue}`}
										onclick={() => {
											if (ent.actionUrl) captureEngine.openUrlSafe(ent.actionUrl);
											else if (ent.kind === 'color') captureEngine.copyHexToClipboard(ent.copyValue);
											else captureEngine.copyTextWithNotice(ent.copyValue, 'Copied');
										}}
									>
										<box spacing={4} valign="center">
											{#if ent.colorHex}
												<box
													class="cap-cts-swatch-dot"
													style={`background-color: ${ent.colorHex};`}
													width-request={11}
													height-request={11}
													hexpand={false}
													vexpand={false}
												/>
											{:else if ent.kind === 'url'}
												<MatIcon name="link" size={13} />
											{:else if ent.kind === 'email'}
												<MatIcon name="mail" size={13} />
											{:else if ent.kind === 'phone'}
												<MatIcon name="call" size={13} />
											{:else if ent.kind === 'math' || ent.kind === 'unit' || ent.kind === 'hexnum'}
												<MatIcon name="calculate" size={13} />
											{:else}
												<MatIcon name="schedule" size={13} />
											{/if}
											<label class={ent.kind === 'math' || ent.kind === 'unit' || ent.kind === 'color' ? 'shell-num' : ''}>
												{ent.label}
											</label>
										</box>
									</button>
								{/each}
							</box>
						{/if}

						<box class="cap-cts-action-row" spacing={4} valign="center">
							{#if captureEngine.mode === 'record'}
								<button
									class={['cap-sel-btn primary', captureEngine.mode]}
									focusable
									aria-label={modeMeta.cta}
									tooltip={`Space / Enter: ${modeMeta.cta}`}
									onclick={() => triggerCommit(disp.connector)}
								>
									<box spacing={5} valign="center">
										<MatIcon name={modeMeta.ctaIcon} size={14} filled />
										<label>{modeMeta.cta}</label>
									</box>
								</button>
								<box class="cap-divider" />
								<button
									class="cap-sel-btn cancel"
									focusable
									aria-label="Clear selection"
									tooltip="Clear selection"
									onclick={clearAllLensAndSel}
								>
									<box spacing={4} valign="center">
										<MatIcon name="close" size={14} />
										<label>Cancel</label>
									</box>
								</button>
							{:else if captureEngine.scanEnabled && activeLens}
								{#if activeLens.analyzing}
									<box class="cap-cts-status-pill" spacing={6} valign="center">
										<spinner spinning={true} width-request={14} height-request={14} />
										<label>Scanning…</label>
									</box>
								{/if}

								{#if hasText}
									<button
										class="cap-sel-btn primary"
										focusable
										aria-label={hasSelText ? 'Copy selected text' : 'Copy detected text'}
										tooltip="Copy text (Ctrl+C)"
										onclick={() => captureEngine.copyLensText(false)}
									>
										<box spacing={5} valign="center">
											<MatIcon name="content_copy" size={14} />
											<label>
												{hasSelText ? `Copy (${activeLens.selectedWordIndices.length})` : 'Copy Text'}
											</label>
										</box>
									</button>

									<box class="cap-cts-translate-group" spacing={2} valign="center">
										<button
											class="cap-sel-btn"
											class:on={activeLens.showTranslationOverlay}
											focusable
											disabled={activeLens.translating}
											aria-label="Translate text in place"
											tooltip="Translate in place (T)"
											onclick={() => {
												if (activeLens.translations.length > 0 && !activeLens.translating) {
													captureEngine.toggleLensTranslationOverlay();
												} else {
													void captureEngine.runLensTranslate();
												}
											}}
										>
											<box spacing={4} valign="center">
												<MatIcon name="translate" size={14} />
												<label>
													{activeLens.translating
														? 'Translating…'
														: activeLens.translations.length > 0
															? activeLens.showTranslationOverlay
																? 'Original'
																: 'Translated'
															: 'Translate'}
												</label>
											</box>
										</button>
										<button
											class="cap-cts-lang-btn"
											class:on={langPickerOpen}
											focusable
											disabled={activeLens.translating}
											aria-expanded={langPickerOpen}
											aria-haspopup="listbox"
											aria-label={`Choose translation language (${activeLens.translateLang.toUpperCase()})`}
											tooltip="Choose target translation language"
											onclick={() => {
												langPickerOpen = !langPickerOpen;
												if (!langPickerOpen) {
													langSearch = '';
													langSearchFocused = false;
												}
											}}
										>
											<box spacing={2} valign="center">
												<label class="shell-num">{activeLens.translateLang.toUpperCase()}</label>
												<MatIcon name={langPickerOpen ? 'expand_less' : 'expand_more'} size={13} />
											</box>
										</button>
									</box>

									<button
										class="cap-sel-btn"
										focusable
										aria-label="Search text on web"
										tooltip="Search text on Google"
										onclick={() => captureEngine.searchLensWeb()}
									>
										<box spacing={4} valign="center">
											<MatIcon name="search" size={14} />
											<label>Search</label>
										</box>
									</button>
								{/if}

								<button
									class={['cap-sel-btn', { primary: !hasText && !activeLens.analyzing }]}
									focusable
									disabled={captureEngine.lensUploading}
									aria-label="Visual Search with Google Lens"
									tooltip="Search image in Google Lens (L)"
									onclick={() => void captureEngine.searchRegionWithLens(disp.connector, selBox, monW, monH)}
								>
									<box spacing={4} valign="center">
										{#if captureEngine.lensUploading}
											<spinner spinning={true} width-request={13} height-request={13} />
											<label>Uploading…</label>
										{:else}
											<MatIcon name="image_search" size={14} />
											<label>Lens</label>
										{/if}
									</box>
								</button>

								<button
									class="cap-sel-btn"
									focusable
									aria-label="Pin cropped snippet above all windows"
									tooltip="Pin snippet on screen (P)"
									onclick={() => void captureEngine.pinSelectionRect(disp.connector, selBox, monW, monH)}
								>
									<box spacing={4} valign="center">
										<MatIcon name="push_pin" size={14} />
										<label>Pin</label>
									</box>
								</button>

								<box class="cap-divider" />

								{#if activeLens.translations.length > 0}
									<button
										class="cap-tool-btn"
										width-request={30}
										height-request={30}
										hexpand={false}
										vexpand={false}
										focusable
										aria-label="Copy translated text"
										tooltip="Copy translated text"
										onclick={() => captureEngine.copyLensTranslation()}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon name="subtitles" size={15} />
										</box>
									</button>
								{/if}

								<button
									class="cap-tool-btn"
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									focusable
									aria-label="Copy cropped image"
									tooltip="Copy image to clipboard"
									onclick={() => triggerCommit(disp.connector, { copyOnly: true })}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="image" size={15} />
									</box>
								</button>

								<button
									class="cap-tool-btn"
									class:on={annotToolbarOpen}
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									focusable
									aria-pressed={annotToolbarOpen}
									aria-label="Annotate this region"
									tooltip="Annotate selection (A)"
									onclick={() => toggleAnnotToolbar(disp.connector, 'sel')}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="draw" size={15} />
									</box>
								</button>

								<button
									class="cap-tool-btn"
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									focusable
									aria-label="Save screenshot to Pictures"
									tooltip="Save screenshot to Pictures"
									onclick={() => triggerCommit(disp.connector)}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="save" size={15} />
									</box>
								</button>

								<button
									class="cap-tool-btn on"
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									focusable
									aria-pressed={true}
									aria-label="Turn off live scan"
									tooltip="Turn off Scan (O)"
									onclick={() => toggleScan(disp.connector)}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="document_scanner" size={15} />
									</box>
								</button>

								<button
									class="cap-close-btn"
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									focusable
									aria-label="Clear selection"
									tooltip="Clear selection (Esc)"
									onclick={clearAllLensAndSel}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="close" size={14} />
									</box>
								</button>
							{:else}
								<button
									class="cap-sel-btn primary"
									focusable
									aria-label="Copy selection to clipboard only"
									tooltip="Copy to clipboard without saving to Pictures"
									onclick={() => triggerCommit(disp.connector, { copyOnly: true })}
								>
									<box spacing={5} valign="center">
										<MatIcon name="content_copy" size={14} />
										<label>Copy</label>
									</box>
								</button>

								<button
									class="cap-sel-btn"
									focusable
									aria-label="Save screenshot to file"
									tooltip="Save file & copy to clipboard (Space / Enter)"
									onclick={() => triggerCommit(disp.connector)}
								>
									<box spacing={5} valign="center">
										<MatIcon name="save" size={14} />
										<label>Save</label>
									</box>
								</button>

								<button
									class="cap-sel-btn"
									class:on={annotToolbarOpen}
									focusable
									aria-pressed={annotToolbarOpen}
									aria-label="Annotate selection"
									tooltip="Annotate selection (A)"
									onclick={() => toggleAnnotToolbar(disp.connector, 'sel')}
								>
									<box spacing={5} valign="center">
										<MatIcon name="draw" size={14} />
										<label>Annotate</label>
									</box>
								</button>

								<button
									class="cap-sel-btn"
									class:on={captureEngine.scanEnabled}
									focusable
									aria-pressed={captureEngine.scanEnabled}
									aria-label="Scan text, QR codes, and translate"
									tooltip="Scan text, QR & translate (O)"
									onclick={() => toggleScan(disp.connector)}
								>
									<box spacing={5} valign="center">
										<MatIcon name="document_scanner" size={14} />
										<label>Scan</label>
									</box>
								</button>

								<button
									class="cap-sel-btn"
									focusable
									disabled={captureEngine.lensUploading}
									aria-label="Visual Search with Google Lens"
									tooltip="Search image in Google Lens (L)"
									onclick={() => void captureEngine.searchRegionWithLens(disp.connector, selBox, monW, monH)}
								>
									<box spacing={4} valign="center">
										{#if captureEngine.lensUploading}
											<spinner spinning={true} width-request={13} height-request={13} />
											<label>Uploading…</label>
										{:else}
											<MatIcon name="image_search" size={14} />
											<label>Lens</label>
										{/if}
									</box>
								</button>

								<button
									class="cap-sel-btn"
									focusable
									aria-label="Pin cropped snippet above all windows"
									tooltip="Pin snippet on screen (P)"
									onclick={() => void captureEngine.pinSelectionRect(disp.connector, selBox, monW, monH)}
								>
									<box spacing={4} valign="center">
										<MatIcon name="push_pin" size={14} />
										<label>Pin</label>
									</box>
								</button>

								<box class="cap-divider" />

								<button
									class="cap-close-btn"
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									focusable
									aria-label="Clear selection"
									tooltip="Clear selection (Esc)"
									onclick={clearAllLensAndSel}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="close" size={14} />
									</box>
								</button>
							{/if}
						</box>

						{#if showAnnotInSel}
							<box class="cap-bar-sep" hexpand />
							<CaptureAnnotationToolsRow
								{annotTool}
								bind:colorIdx={annotColorIdx}
								bind:widthIdx={annotWidthIdx}
								itemCount={annotItems.length}
								redoCount={annotRedoStack.length}
								onSelectTool={selectAnnotTool}
								onUndo={undoAnnot}
								onRedo={redoAnnot}
								onClear={clearAnnots}
								onClose={closeAnnotToolbar}
							/>
						{/if}
					</box>

					{#if activeLens && langPickerOpen}
						{@const pickerW = Math.min(monW - 24, 248)}
						{@const pickerH = 264}
						{@const pickerBelowY = barPos.y + estH + 6}
						{@const pickerAboveY = barPos.y - pickerH - 6}
						{@const pickerX = Math.round(
							Math.max(12, Math.min(monW - pickerW - 12, barPos.x + 88))
						)}
						{@const pickerY = Math.round(
							pickerBelowY + pickerH <= monH - safeBottom
								? pickerBelowY
								: Math.max(12, pickerAboveY)
						)}
						<box
							type="overlay"
							class="shell-surface-popover cap-lang-picker"
							orientation="vertical"
							width-request={pickerW}
							halign="start"
							valign="start"
							margin-start={pickerX}
							margin-top={pickerY}
							spacing={6}
							accessible-role="dialog"
							aria-label="Choose translation language"
							{@attach blurTarget('popover')}
						>
							<entry
								{@attach focusOnMount(25)}
								class="shell-entry cap-lang-search"
								hexpand
								placeholder-text="Search language…"
								aria-label="Search translation languages"
								text={langSearch}
								onfocus={() => (langSearchFocused = true)}
								onblur={() => (langSearchFocused = false)}
								oninput={(v: string) => (langSearch = v ?? '')}
								onactivate={() => {
									const top = filteredTranslateLangs[0];
									if (top) {
										langPickerOpen = false;
										langSearch = '';
										langSearchFocused = false;
										void captureEngine.setLensTranslateLang(top.code);
									}
								}}
							/>

							<scrolledwindow
								class="cap-lang-scroll"
								hscrollbar-policy="never"
								vscrollbar-policy="automatic"
								overlay-scrolling={true}
								propagate-natural-height={true}
								max-content-height={206}
							>
								<box orientation="vertical" spacing={2}>
									{#each filteredTranslateLangs as lang (lang.code)}
										{@const isSelected = activeLens.translateLang.toLowerCase() === lang.code.toLowerCase()}
										<button
											class="cap-lang-item"
											class:active={isSelected}
											focusable
											aria-label={`${lang.name} (${lang.code})`}
											onclick={() => {
												langPickerOpen = false;
												langSearch = '';
												langSearchFocused = false;
												void captureEngine.setLensTranslateLang(lang.code);
											}}
										>
											<box spacing={8} valign="center" hexpand>
												<box orientation="vertical" spacing={0} hexpand>
													<label xalign={0} class="cap-lang-name">{lang.name}</label>
													{#if lang.nativeName !== lang.name}
														<label xalign={0} class="cap-lang-native">{lang.nativeName}</label>
													{/if}
												</box>
												<label class="cap-lang-code shell-num">{lang.code.toUpperCase()}</label>
												{#if isSelected}
													<MatIcon name="check" size={14} class="shell-primary-icon" />
												{/if}
											</box>
										</button>
									{/each}
									{#if filteredTranslateLangs.length === 0}
										<label class="cap-lang-empty">No matching languages</label>
									{/if}
								</box>
							</scrolledwindow>
						</box>
					{/if}
				{/if}

				{#if
					captureEngine.mode === 'screenshot' &&
					pendingTextPos &&
					(annotConnector ? annotConnector === disp.connector : isPrimaryDockMon)
				}
					{@const monW = disp.width || 1920}
					{@const monH = disp.height || 1080}
					{@const textBarW = Math.min(monW - 24, 340)}
					{@const textBarH = 44}
					{@const textBarX = Math.round(
						Math.max(12, Math.min(monW - textBarW - 12, pendingTextPos.x - 16))
					)}
					{@const textBelowY = pendingTextPos.y + 14}
					{@const textAboveY = pendingTextPos.y - textBarH - 14}
					{@const textBarY = Math.round(
						textBelowY + textBarH <= monH - safeBottom
							? textBelowY
							: Math.max(12, textAboveY)
					)}
					<box
						type="overlay"
						class="shell-surface-popover cap-annot-text-bar"
						halign="start"
						valign="start"
						margin-start={textBarX}
						margin-top={textBarY}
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

				{#if captureEngine.mode === 'screenshot' && captureEngine.scope === 'window' && isPrimaryDockMon}
					<box
						type="overlay"
						class="shell-surface-popover cap-window-callout"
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

				<!-- Unified Bottom Capture Dock (renders Annotation tools as Row 2 when closer or idle) -->
				{#if isPrimaryDockMon}
					<box
						type="overlay"
						class={['shell-surface-popover', 'cap-dock', captureEngine.mode, { exiting: dockExiting, dodged: dockDodged }]}
						can-target={!dockDodged}
						orientation="vertical"
						halign="center"
						valign="end"
						{@attach blurTarget('pill')}
						spacing={6}
						accessible-role="toolbar"
						aria-label={`${modeMeta.title} capture toolbar`}
					>
						{#if showAnnotInDock}
							<CaptureAnnotationToolsRow
								{annotTool}
								bind:colorIdx={annotColorIdx}
								bind:widthIdx={annotWidthIdx}
								itemCount={annotItems.length}
								redoCount={annotRedoStack.length}
								onSelectTool={selectAnnotTool}
								onUndo={undoAnnot}
								onRedo={redoAnnot}
								onClear={clearAnnots}
								onClose={closeAnnotToolbar}
							/>
							<box class="cap-bar-sep" hexpand />
						{/if}

						<box class="cap-dock-main" spacing={8} valign="center">
							<box class="cap-seg-track cap-mode-switch" spacing={2} valign="center" aria-label="Capture mode">
								{#each MODE_SWITCHER as m (m.id)}
									<button
										class={['cap-mode-btn', m.id, { active: captureEngine.mode === m.id }]}
										width-request={touchFriendly ? 34 : 28}
										height-request={touchFriendly ? 34 : 28}
										hexpand={false}
										vexpand={false}
										focusable
										aria-pressed={captureEngine.mode === m.id}
										aria-label={m.label}
										tooltip={m.label}
										onclick={() => captureEngine.switchMode(m.id)}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon name={m.icon} size={15} filled={captureEngine.mode === m.id} />
										</box>
									</button>
								{/each}
								{#if displayEntries.length > 1 && disp.connector}
									<label class="shell-badge">{disp.connector}</label>
								{/if}
							</box>

							<box class="cap-divider" />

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
										width-request={30}
										height-request={30}
										focusable
										aria-pressed={annotToolbarOpen}
										aria-label="Toggle in-place annotation tools"
										tooltip="Annotate in place (Right-click, Hold, or A)"
										onclick={() => toggleAnnotToolbar(disp.connector, 'dock')}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon name="draw" size={15} />
										</box>
									</button>

									<button
										class="cap-tool-btn"
										class:on={captureEngine.scanEnabled}
										width-request={30}
										height-request={30}
										focusable
										aria-pressed={captureEngine.scanEnabled}
										aria-label="Toggle text, QR, and translation scan"
										tooltip="Scan text, QR & translate on selection (O)"
										onclick={() => toggleScan(disp.connector)}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon name="document_scanner" size={15} />
										</box>
									</button>
								{:else}
									<!-- Compact System Audio, Mic, FPS, and MP4/GIF Toggles -->
									<button
										class="cap-tool-btn"
										class:on={captureEngine.recordAudio && captureEngine.recordFormat !== 'gif'}
										width-request={30}
										height-request={30}
										focusable
										disabled={captureEngine.recordFormat === 'gif'}
										aria-pressed={captureEngine.recordAudio}
										aria-label={`System audio ${captureEngine.recordAudio ? 'on' : 'off'}`}
										tooltip={captureEngine.recordFormat === 'gif'
											? 'Audio disabled in GIF mode'
											: audio?.defaultSink
												? `System audio (${audio.defaultSink.name})`
												: 'Record system audio'}
										onclick={() => (captureEngine.recordAudio = !captureEngine.recordAudio)}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon
												name={captureEngine.recordAudio && captureEngine.recordFormat !== 'gif'
													? 'volume_up'
													: 'volume_off'}
												size={15}
											/>
										</box>
									</button>

									<button
										class="cap-tool-btn"
										class:on={captureEngine.recordMic && captureEngine.recordFormat !== 'gif'}
										width-request={30}
										height-request={30}
										focusable
										disabled={captureEngine.recordFormat === 'gif'}
										aria-pressed={captureEngine.recordMic}
										aria-label={`Microphone ${captureEngine.recordMic ? 'on' : 'off'}`}
										tooltip={captureEngine.recordFormat === 'gif'
											? 'Microphone disabled in GIF mode'
											: audio?.defaultSource
												? `Microphone (${audio.defaultSource.name})`
												: 'Record microphone'}
										onclick={() => (captureEngine.recordMic = !captureEngine.recordMic)}
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon
												name={captureEngine.recordMic && captureEngine.recordFormat !== 'gif'
													? 'mic'
													: 'mic_off'}
												size={15}
											/>
										</box>
									</button>

									<button
										class="cap-pill-opt"
										focusable
										aria-label={`Recording frame rate ${captureEngine.recordFps} frames per second`}
										tooltip="Toggle 30 / 60 fps"
										onclick={() =>
											(captureEngine.recordFps = captureEngine.recordFps === 60 ? 30 : 60)}
									>
										<label class="shell-num">{captureEngine.recordFps}fps</label>
									</button>

									{#if captureEngine.hasFfmpeg}
										<button
											class="cap-pill-opt"
											class:on={captureEngine.recordFormat === 'gif'}
											focusable
											aria-pressed={captureEngine.recordFormat === 'gif'}
											aria-label={`Recording format ${captureEngine.recordFormat.toUpperCase()}`}
											tooltip="Switch between MP4 video and optimized GIF"
											onclick={() =>
												(captureEngine.recordFormat =
													captureEngine.recordFormat === 'gif' ? 'mp4' : 'gif')}
										>
											<label class="shell-num">
												{captureEngine.recordFormat === 'gif' ? 'GIF' : 'MP4'}
											</label>
										</button>
									{/if}
								{/if}

								<!-- Single Compact Timer Pill (Click or Scroll or D to cycle 0/3/5/10s) -->
								<button
									class="cap-delay-pill"
									class:on={captureEngine.delaySec > 0}
									focusable
									aria-label={captureEngine.delaySec === 0
										? 'No capture delay. Activate to cycle'
										: `${captureEngine.delaySec} second capture delay. Activate to cycle`}
									tooltip="Timer delay · Click, Scroll, or press D (0/3/5/10s)"
									onclick={() => captureEngine.cycleDelay()}
									onscroll={({ dy }: { dy: number }) => {
										if (dy !== 0) captureEngine.cycleDelay();
										return true;
									}}
								>
									<box spacing={4} valign="center">
										<MatIcon name="timer" size={14} />
										<label class="shell-num">{captureEngine.delaySec}s</label>
									</box>
								</button>
							</box>

							<box class="cap-divider" />

							<button
								class={['cap-go-btn', captureEngine.mode]}
								focusable
								aria-label={modeMeta.cta}
								tooltip={`Space / Enter: ${modeMeta.cta}`}
								onclick={() => {
									if (captureEngine.mode === 'screenshot' && captureEngine.scanEnabled && !hasSelection) {
										const targetConn = disp.connector || captureEngine.activeOutputConnector;
										const area = activeAreas.get(targetConn);
										const w = Math.max(100, area?.get_width?.() || disp.width || canvasW);
										const h = Math.max(100, area?.get_height?.() || disp.height || canvasH);
										void captureEngine.analyzeLensFullScreen(targetConn, w, h);
									} else {
										triggerCommit(disp.connector);
									}
								}}
							>
								<box spacing={6} valign="center">
									<MatIcon name={modeMeta.ctaIcon} size={15} filled />
									<label>{modeMeta.cta}</label>
									<label class="cap-go-kbd">Space</label>
								</box>
							</button>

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
					</box>
				{/if}
			</overlay>
		</window>
	{/each}
{/if}

<!-- 2. Live Countdown Pill Overlay -->
{#if captureEngine.countdownRemaining > 0}
	<CaptureCountdownPill {monitor} {isTablet} />
{/if}

<!-- 3. Live Screen Recording Floating Pill -->
{#if captureEngine.recording}
	<CaptureRecordingPill {monitor} {isTablet} />
{/if}

<!-- 5. Floating Always-on-Top Pinned Screen Snippets -->
{#each captureEngine.pinnedSnips as pin (pin.id)}
	<CapturePinWindow
		{pin}
		pinMon={displayEntries.find((d) => d.connector === pin.connector)?.monitor ?? monitor}
		{isTablet}
	/>
{/each}
