<script lang="ts">
	/**
	 * Hardened Multi-Monitor Capture Overlay, Countdown Pill, Lens Consent Modal,
	 * Live Recording Pill, and 5-Second Floating Draggable Thumbnail
	 * (`src/modules/capture/CaptureOverlay.svelte`).
	 */
	import { untrack } from 'svelte';
	import {
		announce,
		blurTarget,
		focusTrap,
		getGI,
		isReducedMotion,
		scaleDuration,
		MonitorQuery,
		nativeDragSource,
		setup,
		shortcut,
		stylus
	} from '#gtk';
	import { hasAnyBinary, type ModuleContext } from '#host';
	import { CoverImage, MatIcon } from '#ui';
	import { applyA11yToWindow } from '#ui';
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
	const hasAnnotator = hasAnyBinary(['satty', 'swappy']);
	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const touchFriendly = $derived(Boolean(inputMode?.tabletMode || inputMode?.hasTouch));

	const monitorQuery = new MonitorQuery();
	const displayEntries = $derived.by(() => {
		const snaps = monitorQuery.current;
		if (snaps.length > 0) {
			return snaps.map((s) => ({
				key: s.edidKey || s.connector || 'mon-0',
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
				hint: 'Drag to select · Space or Enter to capture',
				cta: captureEngine.annotateAfter ? 'Annotate' : 'Capture',
				ctaIcon: captureEngine.annotateAfter ? 'draw' : 'camera',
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

	function triggerCommit(connector: string, forceAnnotate = false): void {
		const targetConn = liveSel && liveConnector ? liveConnector : connector || captureEngine.activeOutputConnector;
		const rectToCommit = liveSel ? { ...liveSel } : null;
		void captureEngine.commitSelection(targetConn, rectToCommit, canvasW, canvasH, forceAnnotate);
	}

	function attachBackdropFor(connector: string) {
		return setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			widget.set_can_shrink?.(true);
			widget.set_can_target?.(false);
			if (Gtk?.ContentFit?.FILL !== undefined) {
				widget.set_content_fit?.(Gtk.ContentFit.FILL);
			}
			const info = captureEngine.getOutputInfo(connector);
			widget.set_paintable?.(info.frozenTexture ?? null);
			return () => {
				widget.set_paintable?.(null);
			};
		});
	}

	function attachCanvasFor(connector: string) {
		return setup((widget: any) => {
			activeAreas.set(connector, widget);
			const Gtk = getGI('Gtk', '4.0');
			const Gdk = getGI('Gdk', '4.0');

			const draw = (_w: any, cr: any, width: number, height: number) => {
				if (width <= 2 || height <= 2) return;
				if (connector === liveConnector || !liveConnector) {
					canvasW = width;
					canvasH = height;
				}
				const Pango = getGI('Pango', '1.0');
				const PangoCairo = getGI('PangoCairo', '1.0');
				const [ar, ag, ab] = modeMeta.accent;
				const isSelectedOutput =
					connector === captureEngine.activeOutputConnector || !captureEngine.activeOutputConnector;

				if (captureEngine.scope === 'screen') {
					cr.save();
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
					cr.setSourceRGBA(0.04, 0.05, 0.08, 0.28);
					cr.rectangle(0, 0, width, height);
					cr.fill();
					cr.restore();
					return;
				}

				cr.save();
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
					if (PangoCairo?.create_layout && Pango?.FontDescription) {
						const outInfo = captureEngine.getOutputInfo(connector);
						const physW = Math.round(sel.w * (outInfo.scale || 1));
						const physH = Math.round(sel.h * (outInfo.scale || 1));
						const layout = PangoCairo.create_layout(cr);
						layout.set_font_description(Pango.FontDescription.from_string('Adwaita Mono Medium 9.5'));
						layout.set_text(`${physW} × ${physH}`, -1);
						const [, log] = layout.get_pixel_extents();
						const padX = 9;
						const padY = 4;
						const pillW = log.width + padX * 2;
						const pillH = log.height + padY * 2;
						const pillX = Math.max(8, Math.min(width - pillW - 8, sel.x));
						const pillY = sel.y - pillH - 8 >= 8 ? sel.y - pillH - 8 : sel.y + 8;

						cr.newPath();
						roundedPath(cr, pillX, pillY, pillW, pillH, pillH / 2);
						cr.setSourceRGBA(0.08, 0.09, 0.13, 0.88);
						cr.fill();
						cr.moveTo(pillX + padX, pillY + padY);
						cr.setSourceRGBA(0.95, 0.97, 1, 0.96);
						PangoCairo.show_layout(cr, layout);
					}
				} else {
					cr.setSourceRGBA(0.03, 0.04, 0.07, 0.36);
					cr.rectangle(0, 0, width, height);
					cr.fill();
				}
				cr.restore();
			};

			widget.set_draw_func?.(draw);
			try {
				widget.set_cursor?.(Gdk?.Cursor?.new_from_name?.('crosshair', null) ?? null);
			} catch {
				// ignore
			}

			const drag = Gtk?.GestureDrag ? new Gtk.GestureDrag() : null;
			const rclick = Gtk?.GestureClick ? new Gtk.GestureClick() : null;

			if (rclick) {
				rclick.set_button?.(3);
				rclick.connect('pressed', () => {
					if (liveSel) {
						liveSel = null;
						activeDrag = 'none';
						syncHasSelection();
						redrawAllCanvases();
					} else {
						captureEngine.closeToolbar();
					}
				});
				widget.add_controller?.(rclick);
			}

			if (drag) {
				drag.set_button?.(1);
				drag.connect('drag-begin', (_g: any, sx: number, sy: number) => {
					captureEngine.activeOutputConnector = connector;
					if (captureEngine.scope !== 'region') {
						redrawAllCanvases();
						return;
					}
					const hit = hitTest(connector, sx, sy);
					liveConnector = connector;
					activeDrag = hit;
					dragStartX = sx;
					dragStartY = sy;
					if (hit === 'draw') {
						liveSel = { x: Math.round(sx), y: Math.round(sy), w: 0, h: 0 };
						dragStartRect = { x: Math.round(sx), y: Math.round(sy), w: 0, h: 0 };
					} else if (liveSel) {
						dragStartRect = { ...liveSel };
					}
					redrawAllCanvases();
				});

				drag.connect('drag-update', (_g: any, dx: number, dy: number) => {
					if (activeDrag === 'none') return;
					const w = Math.max(100, widget.get_width?.() || canvasW);
					const h = Math.max(100, widget.get_height?.() || canvasH);
					canvasW = w;
					canvasH = h;
					applyDragOffset(dx, dy, w, h);
					widget.queue_draw?.();
				});

				drag.connect('drag-end', (_g: any, dx: number, dy: number) => {
					if (activeDrag === 'none') return;
					const w = Math.max(100, widget.get_width?.() || canvasW);
					const h = Math.max(100, widget.get_height?.() || canvasH);
					canvasW = w;
					canvasH = h;
					applyDragOffset(dx, dy, w, h);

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
						triggerCommit(connector, false);
						return;
					}
					syncHasSelection();
					widget.queue_draw?.();
				});

				drag.connect('cancel', () => {
					activeDrag = 'none';
					widget.queue_draw?.();
				});

				widget.add_controller?.(drag);
			}

			return () => {
				activeAreas.delete(connector);
				if (drag) widget.remove_controller?.(drag);
				if (rclick) widget.remove_controller?.(rclick);
				widget.set_draw_func?.(null);
			};
		});
	}

	// Paired enter + exit transition lifecycle for Capture Dock & Floating Thumbnail
	let dockMounted = $state(false);
	let dockExiting = $state(false);
	let dockExitTimer: ReturnType<typeof setTimeout> | null = null;

	let renderedThumb = $state(captureEngine.thumbnail);
	let thumbExiting = $state(false);
	let thumbExitTimer: ReturnType<typeof setTimeout> | null = null;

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
		const next = captureEngine.thumbnail;
		untrack(() => {
			if (next) {
				if (thumbExitTimer !== null) {
					clearTimeout(thumbExitTimer);
					thumbExitTimer = null;
				}
				thumbExiting = false;
				renderedThumb = next;
			} else if (renderedThumb) {
				const exitMs = scaleDuration(145);
				if (isReducedMotion() || exitMs <= 0) {
					if (thumbExitTimer !== null) {
						clearTimeout(thumbExitTimer);
						thumbExitTimer = null;
					}
					thumbExiting = false;
					renderedThumb = null;
				} else {
					thumbExiting = true;
					if (thumbExitTimer === null) {
						thumbExitTimer = setTimeout(() => {
							thumbExitTimer = null;
							if (!captureEngine.thumbnail) {
								thumbExiting = false;
								renderedThumb = null;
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
			if (thumbExitTimer !== null) {
				clearTimeout(thumbExitTimer);
				thumbExitTimer = null;
			}
		};
	});

	// Reset local selection when overlay opens/closes or mode/scope switches
	$effect(() => {
		const open = captureEngine.toolbarOpen;
		void captureEngine.mode;
		void captureEngine.scope;
		untrack(() => {
			activeDrag = 'none';
			liveSel = null;
			liveConnector = '';
			hasSelection = false;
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
			{@attach shortcut('Escape', () => captureEngine.closeToolbar())}
			{@attach shortcut('Return', () => triggerCommit(disp.connector, false))}
			{@attach shortcut('KP_Enter', () => triggerCommit(disp.connector, false))}
			{@attach shortcut('space', () => triggerCommit(disp.connector, false))}
			{@attach shortcut(
				'<Control>space',
				() => captureEngine.mode === 'screenshot' && triggerCommit(disp.connector, true)
			)}
		>
			<overlay hexpand vexpand>
				<picture
					type="child"
					class="cap-frozen-bg"
					hexpand
					vexpand
					can-shrink={true}
					can-target={false}
					{@attach attachBackdropFor(disp.connector)}
				/>

				<drawingarea
					type="overlay"
					hexpand
					vexpand
					{@attach attachCanvasFor(disp.connector)}
					{@attach stylus({
						stylusOnly: true,
						onProximity: () => {
							stylusActive = true;
							redrawAllCanvases();
						},
						onDown: (ev) => {
							stylusActive = true;
							captureEngine.activeOutputConnector = disp.connector;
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
							if (activeDrag === 'none') return;
							applyDragOffset(ev.x - dragStartX, ev.y - dragStartY, disp.width, disp.height);
							redrawAllCanvases();
						},
						onUp: () => {
							if (activeDrag === 'none') return;
							activeDrag = 'none';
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

				<!-- Mode Dock (shown on active output) -->
				{#if isPrimaryDockMon}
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
								{#each availableScopes as sc (sc.id)}
									<button
										class="cap-seg-btn"
										class:active={captureEngine.scope === sc.id}
										focusable
										aria-pressed={captureEngine.scope === sc.id}
										aria-label={`Capture ${sc.label}`}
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
									{#if hasAnnotator}
										<button
											class="cap-tool-btn"
											class:on={captureEngine.annotateAfter}
											width-request={32}
											height-request={32}
											focusable
											aria-pressed={captureEngine.annotateAfter}
											aria-label="Annotate after capture"
											tooltip="Annotate in Satty/Swappy after capture (Ctrl+Space)"
											onclick={() => (captureEngine.annotateAfter = !captureEngine.annotateAfter)}
										>
											<MatIcon name="draw" size={15} />
										</button>
									{/if}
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
								onclick={() => triggerCommit(disp.connector, false)}
							>
								<box spacing={6} valign="center">
									<MatIcon name={modeMeta.ctaIcon} size={15} filled />
									<label>{modeMeta.cta}</label>
								</box>
							</button>
						{:else}
							<label class="cap-inline-hint">{modeMeta.hint}</label>
							{#if hasSelection}
								<button
									class={['cap-go-btn', captureEngine.mode]}
									focusable
									onclick={() => triggerCommit(disp.connector, false)}
								>
									<box spacing={5} valign="center">
										<MatIcon name={modeMeta.ctaIcon} size={14} filled />
										<label>{modeMeta.cta}</label>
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
							<MatIcon name="close" size={15} />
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

					<box halign="center" class="cap-lens-preview">
						<CoverImage
							file={lens.cropPath}
							width={336}
							height={160}
							radius={10}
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

<!-- 5. 5-Second Floating Draggable Post-Capture Thumbnail -->
{#if renderedThumb}
	{@const thumb = renderedThumb}
	<window
		class={['shell-capture-window', { 'tablet-mode': isTablet }]}
		namespace="shell-capture-thumb"
		layer="overlay"
		anchor="bottom right"
		layer-margin-bottom={22}
		layer-margin-right={22}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => {
			applyA11yToWindow(w);
			announce(w, `${thumb.label}. ${thumb.detail}`, 'medium');
		})}
	>
		<box
			class={['cap-thumb-card', { exiting: thumbExiting }]}
			orientation="vertical"
			spacing={9}
			width-request={296}
			{@attach blurTarget('modal')}
			onpointerenter={() => captureEngine.setThumbnailHovered(true)}
			onpointerleave={() => captureEngine.setThumbnailHovered(false)}
		>
			<centerbox>
				<box type="start" orientation="vertical" spacing={1}>
					<label xalign={0} class="cap-callout-title">{thumb.label}</label>
					<label xalign={0} class="cap-callout-sub">
						{thumb.statusNote || thumb.detail}
					</label>
				</box>
				<button
					type="end"
					class="cap-close-btn"
					width-request={26}
					height-request={26}
					focusable
					aria-label="Dismiss capture preview"
					onclick={() => captureEngine.dismissThumbnail()}
				>
					<MatIcon name="close" size={14} />
				</button>
			</centerbox>

			<!-- Draggable Preview Thumbnail (`nativeDragSource` drags PNG directly into apps!) -->
			<box
				class="cap-thumb-drag-frame"
				tooltip="Drag screenshot directly into Slack, Discord, Firefox, or editors"
				{@attach nativeDragSource({
					action: 'copy',
					getFiles: () => [thumb.path],
					iconName: 'image-x-generic'
				})}
			>
				<CoverImage
					file={thumb.path}
					width={272}
					height={146}
					radius={10}
					scrim="bottom"
					label="Captured screenshot thumbnail, drag to share"
				/>
			</box>

			<!-- 1-Click Post-Capture Actions: Copy, Annotate, OCR, QR, Save -->
			<box spacing={5} homogeneous>
				<button
					class="cap-thumb-act"
					focusable
					aria-label="Copy screenshot"
					tooltip="Copy image"
					onclick={() => void captureEngine.copyThumbnailToClipboard()}
				>
					<box orientation="vertical" spacing={2} halign="center" valign="center">
						<MatIcon name="content_copy" size={15} />
						<label class="cap-thumb-act-lbl">Copy</label>
					</box>
				</button>
				<button
					class="cap-thumb-act"
					focusable
					aria-label="Annotate screenshot"
					tooltip="Annotate with Satty or Swappy"
					onclick={() => {
						const p = thumb.path;
						captureEngine.dismissThumbnail();
						captureEngine.openAnnotationEditor(p);
					}}
				>
					<box orientation="vertical" spacing={2} halign="center" valign="center">
						<MatIcon name="draw" size={15} />
						<label class="cap-thumb-act-lbl">Edit</label>
					</box>
				</button>
				<button
					class="cap-thumb-act"
					focusable
					aria-label="Extract text with OCR"
					tooltip="Run Tesseract OCR"
					onclick={() => void captureEngine.runOcrOnImageFile(thumb.path)}
				>
					<box orientation="vertical" spacing={2} halign="center" valign="center">
						<MatIcon name="document_scanner" size={15} />
						<label class="cap-thumb-act-lbl">OCR</label>
					</box>
				</button>
				<button
					class="cap-thumb-act"
					focusable
					aria-label="Decode QR code"
					tooltip="Decode QR with zbarimg"
					onclick={() => void captureEngine.runQrOnImageFile(thumb.path)}
				>
					<box orientation="vertical" spacing={2} halign="center" valign="center">
						<MatIcon name="qr_code_scanner" size={15} />
						<label class="cap-thumb-act-lbl">QR</label>
					</box>
				</button>
				<button
					class="cap-thumb-act"
					focusable
					aria-label="Save screenshot"
					tooltip="Save / copy path"
					onclick={() => void captureEngine.saveThumbnailCopy()}
				>
					<box orientation="vertical" spacing={2} halign="center" valign="center">
						<MatIcon name="save" size={15} />
						<label class="cap-thumb-act-lbl">Save</label>
					</box>
				</button>
			</box>
		</box>
	</window>
{/if}

<!-- 6. Ephemeral Capture Feedback Pill -->
{#if captureEngine.feedback && !captureEngine.thumbnail}
	{@const fb = captureEngine.feedback}
	<window
		class={['shell-capture-window', { 'tablet-mode': isTablet }]}
		namespace="shell-capture-feedback"
		layer="overlay"
		anchor="bottom"
		layer-margin-bottom={28}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => {
			applyA11yToWindow(w);
			announce(w, `${fb.title}${fb.body ? `. ${fb.body}` : ''}`, fb.level === 'error' ? 'high' : 'medium');
		})}
	>
		<button
			class={['shell-toast', fb.level]}
			{@attach blurTarget('pill')}
			focusable
			aria-label={`${fb.title}. ${fb.body}. Activate to dismiss`}
			onclick={() => captureEngine.dismissFeedback()}
		>
			<box spacing={10} valign="center">
				<MatIcon
					name={fb.level === 'error'
						? 'error'
						: fb.level === 'warn'
							? 'warning'
							: fb.level === 'success'
								? 'check_circle'
								: 'info'}
					size={17}
					class={fb.level === 'error'
						? 'shell-danger-icon'
						: fb.level === 'warn'
							? 'shell-warn-icon'
							: fb.level === 'success'
								? 'shell-good-icon'
								: 'shell-primary-icon'}
				/>
				<box orientation="vertical" spacing={1}>
					<label xalign={0} class="cap-callout-title">{fb.title}</label>
					{#if fb.body}
						<label xalign={0} class="cap-callout-sub" ellipsize="end" max-width-chars={46}>
							{fb.body}
						</label>
					{/if}
				</box>
			</box>
		</button>
	</window>
{/if}
