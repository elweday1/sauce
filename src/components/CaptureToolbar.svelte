<script lang="ts">
	/**
	 * One-Screen Interactive Native Wayland Capture Overlay (`CaptureToolbar.svelte`).
	 *
	 * - NOT tabbed: each mode (`screenshot`, `record`, `ocr`, `lens`) is launched by its own
	 *   dedicated IPC and shows only that mode's focused controls in a shared frosted glass dock.
	 * - True one-screen UX (zero external `slurp` handoff):
	 *   - Fullscreen LayerShell Cairo canvas draws the frozen frame (or live transparent screen for Record),
	 *     dimmed scrim with crisp rounded cutout, corner resize handles, rule-of-thirds guides, and live `W × H` badge.
	 *   - Drag anywhere to draw, drag edges/corners to resize, drag inside to move, or switch Scope/Options
	 *     live right on the same screen.
	 *   - `ocr` & `lens` execute immediately on drag-release for fluid 1-motion capture.
	 */
	import { untrack } from 'svelte';
	import { blurTarget, getGI, setup, shortcut } from 'svelte-gjs';
	import { MatIcon } from '../shell/index.js';
	import {
		capture,
		type CaptureMode,
		type CaptureRect,
		type CaptureScope
	} from '../services/capture.svelte.ts';
	import type { CairoContextLike, GtkDrawingAreaLike } from '../lib/gtk-types.js';

	let { monitor }: { monitor: unknown } = $props();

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

	const HANDLE_HIT = 11;
	const MIN_SEL = 14;

	// Live non-reactive drag state so 120Hz pointer movement triggers ZERO Svelte DOM updates!
	let liveSel: CaptureRect | null = null;
	let canvasW = 1706;
	let canvasH = 1066;
	let activeDrag: DragKind = 'none';

	// Minimal reactive flag only for toggling CTA button visibility when selection changes
	let hasSelection = $state(false);

	let area: GtkDrawingAreaLike | null = null;
	let backdropPic: any = null;
	let dragStartX = 0;
	let dragStartY = 0;
	let dragStartRect: CaptureRect = { x: 0, y: 0, w: 0, h: 0 };
	let lastClickTs = 0;
	let lastClickX = 0;
	let lastClickY = 0;
	let lastCursor = '';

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
				hint: 'Drag to select · Double-click or Space to capture',
				cta: capture.annotateAfter ? 'Annotate' : 'Capture',
				ctaIcon: capture.annotateAfter ? 'draw' : 'camera',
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
				hint: 'Drag over text to copy instantly',
				cta: 'Scan',
				ctaIcon: 'content_copy',
				accent: [0.46, 0.86, 0.84]
			},
			lens: {
				title: 'Visual Lens',
				icon: 'image_search',
				hint: 'Drag over anything to search with Lens',
				cta: 'Search',
				ctaIcon: 'travel_explore',
				accent: [0.76, 0.66, 0.98]
			}
		};
		return map[capture.mode];
	});

	const scopes: Array<{ id: CaptureScope; label: string; icon: string }> = [
		{ id: 'region', label: 'Region', icon: 'crop_free' },
		{ id: 'screen', label: 'Screen', icon: 'monitor' },
		{ id: 'window', label: 'Window', icon: 'web_asset' }
	];

	const availableScopes = $derived(
		capture.mode === 'screenshot' ? scopes : scopes.filter((s) => s.id !== 'window')
	);

	function setWidgetCursor(w: any, name: string): void {
		if (!w || name === lastCursor) return;
		lastCursor = name;
		try {
			const Gdk = getGI('Gdk', '4.0');
			const cur = Gdk?.Cursor?.new_from_name?.(name, null) ?? null;
			w.set_cursor?.(cur);
		} catch {
			// ignore
		}
	}

	function hitTest(x: number, y: number): DragKind {
		if (capture.scope !== 'region' || !liveSel || liveSel.w < MIN_SEL || liveSel.h < MIN_SEL) {
			return 'draw';
		}
		const { x: rx, y: ry, w: rw, h: rh } = liveSel;
		// Scale edge hit-zone proportionally on small rects so interior always remains movable
		const edgeHit = Math.min(HANDLE_HIT, Math.max(4, Math.floor(Math.min(rw, rh) / 4)));
		const cornerHit = Math.min(HANDLE_HIT + 2, Math.max(6, Math.floor(Math.min(rw, rh) / 3)));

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

	function cursorForHit(kind: DragKind): string {
		switch (kind) {
			case 'nw':
			case 'se':
				return 'nwse-resize';
			case 'ne':
			case 'sw':
				return 'nesw-resize';
			case 'n':
			case 's':
				return 'ns-resize';
			case 'e':
			case 'w':
				return 'ew-resize';
			case 'move':
				return activeDrag === 'move' ? 'grabbing' : 'grab';
			default:
				return 'crosshair';
		}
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

	function roundedPath(cr: CairoContextLike, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function draw(_w: GtkDrawingAreaLike, cr: CairoContextLike, width: number, height: number) {
		if (width <= 2 || height <= 2) return;
		canvasW = width;
		canvasH = height;

		const Pango = getGI('Pango', '1.0');
		const PangoCairo = getGI('PangoCairo', '1.0');
		const [ar, ag, ab] = modeMeta.accent;

		// 1. Full-screen scope highlight (lifts scrim & draws glowing perimeter frame!)
		if (capture.scope === 'screen') {
			cr.save();
			cr.setSourceRGBA(ar, ag, ab, 0.08);
			cr.rectangle(0, 0, width, height);
			cr.fill();

			cr.setSourceRGBA(ar, ag, ab, 0.88);
			cr.setLineWidth(4);
			cr.rectangle(2, 2, width - 4, height - 4);
			cr.stroke();
			cr.restore();
			return;
		}

		// 2. Active window scope callout
		if (capture.scope === 'window') {
			cr.save();
			cr.setSourceRGBA(0.04, 0.05, 0.08, 0.28);
			cr.rectangle(0, 0, width, height);
			cr.fill();
			cr.restore();
			return;
		}

		// 3. Region mode: soft dimmed scrim with crystal-clear rounded cutout (`EVEN_ODD` fill rule)
		cr.save();
		const sel = liveSel;
		const hasRect = Boolean(sel && sel.w >= 4 && sel.h >= 4);
		if (hasRect && sel) {
			cr.setFillRule?.(1); // CAIRO_FILL_RULE_EVEN_ODD
			cr.newPath();
			cr.rectangle(0, 0, width, height);
			roundedPath(cr, sel.x, sel.y, sel.w, sel.h, 8);
			cr.setSourceRGBA(0.03, 0.04, 0.07, 0.48);
			cr.fill();
			cr.setFillRule?.(0);

			// Subtle rule-of-thirds guides while actively dragging/resizing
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

			// Crisp glowing selection border
			cr.newPath();
			roundedPath(cr, sel.x + 0.5, sel.y + 0.5, sel.w - 1, sel.h - 1, 8);
			cr.setSourceRGBA(ar, ag, ab, 0.94);
			cr.setLineWidth(2);
			cr.stroke();

			// Sleek corner + subtle mid-edge resize handles (Screenshot & Record)
			if ((capture.mode === 'screenshot' || capture.mode === 'record') && sel.w >= MIN_SEL && sel.h >= MIN_SEL) {
				const corners = [
					[sel.x, sel.y],
					[sel.x + sel.w, sel.y],
					[sel.x, sel.y + sel.h],
					[sel.x + sel.w, sel.y + sel.h]
				];
				for (const [cx, cy] of corners) {
					cr.newSubPath();
					cr.arc(cx, cy, 5.5, 0, Math.PI * 2);
					cr.setSourceRGBA(0.08, 0.1, 0.14, 0.92);
					cr.fill();

					cr.newSubPath();
					cr.arc(cx, cy, 4.0, 0, Math.PI * 2);
					cr.setSourceRGBA(1, 1, 1, 0.96);
					cr.fill();

					cr.newSubPath();
					cr.arc(cx, cy, 4.0, 0, Math.PI * 2);
					cr.setSourceRGBA(ar, ag, ab, 0.95);
					cr.setLineWidth(1.5);
					cr.stroke();
				}

				if (sel.w >= 72) {
					const mx = sel.x + sel.w / 2;
					for (const ey of [sel.y, sel.y + sel.h]) {
						cr.newPath();
						roundedPath(cr, mx - 9, ey - 2.5, 18, 5, 2.5);
						cr.setSourceRGBA(1, 1, 1, 0.92);
						cr.fill();
					}
				}
				if (sel.h >= 72) {
					const my = sel.y + sel.h / 2;
					for (const ex of [sel.x, sel.x + sel.w]) {
						cr.newPath();
						roundedPath(cr, ex - 2.5, my - 9, 5, 18, 2.5);
						cr.setSourceRGBA(1, 1, 1, 0.92);
						cr.fill();
					}
				}
			}

			// Floating `W × H` physical-pixel badge right above cutout
			if (PangoCairo?.create_layout && Pango?.FontDescription) {
				const scale = capture.outputGeo.scale || 1;
				const physW = Math.round(sel.w * scale);
				const physH = Math.round(sel.h * scale);
				const dimText = `${physW} × ${physH}`;
				const layout = PangoCairo.create_layout(cr);
				layout.set_font_description(Pango.FontDescription.from_string('Adwaita Mono Medium 9.5'));
				layout.set_text(dimText, -1);
				const [, log] = layout.get_pixel_extents();
				const padX = 9;
				const padY = 4;
				const pillW = log.width + padX * 2;
				const pillH = log.height + padY * 2;
				const pillX = Math.max(8, Math.min(width - pillW - 8, sel.x));
				const pillY = sel.y - pillH - 8 >= 8 ? sel.y - pillH - 8 : sel.y + 8;

				cr.newPath();
				roundedPath(cr, pillX, pillY, pillW, pillH, pillH / 2);
				cr.setSourceRGBA(0.08, 0.09, 0.13, 0.86);
				cr.fill();

				cr.newPath();
				roundedPath(cr, pillX + 0.5, pillY + 0.5, pillW - 1, pillH - 1, pillH / 2);
				cr.setSourceRGBA(1, 1, 1, 0.16);
				cr.setLineWidth(1);
				cr.stroke();

				cr.moveTo(pillX + padX, pillY + padY);
				cr.setSourceRGBA(0.95, 0.97, 1, 0.95);
				PangoCairo.show_layout(cr, layout);
			}
		} else {
			// Fresh clean canvas: soft dimmed scrim ready for instant drag anywhere
			cr.setSourceRGBA(0.03, 0.04, 0.07, 0.36);
			cr.rectangle(0, 0, width, height);
			cr.fill();
		}
		cr.restore();
	}

	function triggerCommit(forceAnnotate = false) {
		const rectToCommit = liveSel ? { ...liveSel } : null;
		void capture.commitSelection(rectToCommit, canvasW, canvasH, forceAnnotate);
	}

	const attachBackdrop = setup((widget: any) => {
		backdropPic = widget;
		const Gtk = getGI('Gtk', '4.0');
		widget.set_can_shrink?.(true);
		widget.set_can_target?.(false);
		if (Gtk?.ContentFit?.FILL !== undefined) {
			widget.set_content_fit?.(Gtk.ContentFit.FILL);
		}
		widget.set_paintable?.(capture.frozenTexture ?? null);
		return () => {
			widget.set_paintable?.(null);
			backdropPic = null;
		};
	});

	const attachCanvas = setup((widget: GtkDrawingAreaLike) => {
		area = widget;
		widget.set_draw_func?.(draw);
		setWidgetCursor(widget, 'crosshair');

		const Gtk = getGI('Gtk', '4.0');
		const motion = Gtk?.EventControllerMotion ? new Gtk.EventControllerMotion() : null;
		const drag = Gtk?.GestureDrag ? new Gtk.GestureDrag() : null;
		const rclick = Gtk?.GestureClick ? new Gtk.GestureClick() : null;

		if (motion) {
			motion.connect('motion', (_m: any, x: number, y: number) => {
				if (activeDrag !== 'none') return;
				const hit = hitTest(x, y);
				setWidgetCursor(widget, cursorForHit(hit));
			});
			widget.add_controller?.(motion);
		}

		// Right-click clears active selection (or closes if already empty)
		if (rclick) {
			rclick.set_button?.(3);
			rclick.connect('pressed', () => {
				if (liveSel) {
					liveSel = null;
					activeDrag = 'none';
					syncHasSelection();
					setWidgetCursor(widget, 'crosshair');
					widget.queue_draw?.();
				} else {
					capture.closeToolbar();
				}
			});
			widget.add_controller?.(rclick);
		}

		if (drag) {
			drag.set_button?.(1);
			drag.connect('drag-begin', (_g: any, sx: number, sy: number) => {
				if (capture.scope !== 'region') return;
				const hit = hitTest(sx, sy);

				// Double-click inside region in Screenshot mode captures immediately!
				const now = Date.now();
				const nearPrev = Math.hypot(sx - lastClickX, sy - lastClickY) < 8;
				if (hit === 'move' && capture.mode === 'screenshot' && nearPrev && now - lastClickTs < 320) {
					lastClickTs = 0;
					triggerCommit(false);
					return;
				}
				lastClickTs = hit === 'move' ? now : 0;
				lastClickX = sx;
				lastClickY = sy;

				activeDrag = hit;
				dragStartX = sx;
				dragStartY = sy;
				if (hit === 'draw') {
					liveSel = { x: Math.round(sx), y: Math.round(sy), w: 0, h: 0 };
					dragStartRect = { x: Math.round(sx), y: Math.round(sy), w: 0, h: 0 };
				} else if (liveSel) {
					dragStartRect = { ...liveSel };
				}
				setWidgetCursor(widget, cursorForHit(hit));
				widget.queue_draw?.();
			});

			drag.connect('drag-update', (_g: any, dx: number, dy: number) => {
				if (activeDrag === 'none') return;
				const w = Math.max(100, widget.get_width?.() || canvasW);
				const h = Math.max(100, widget.get_height?.() || canvasH);
				applyDragOffset(dx, dy, w, h);
				widget.queue_draw?.();
			});

			drag.connect('drag-end', (_g: any, dx: number, dy: number) => {
				if (activeDrag === 'none') return;
				const w = Math.max(100, widget.get_width?.() || canvasW);
				const h = Math.max(100, widget.get_height?.() || canvasH);
				// Apply final release offset so fast drags never truncate!
				applyDragOffset(dx, dy, w, h);

				const finishedKind = activeDrag;
				activeDrag = 'none';

				if (liveSel && (liveSel.w < MIN_SEL || liveSel.h < MIN_SEL)) {
					if (finishedKind === 'draw') {
						liveSel = null;
					}
				} else if (liveSel && (capture.mode === 'ocr' || capture.mode === 'lens')) {
					// Instant 1-motion capture for OCR & Visual Lens on drag release!
					syncHasSelection();
					triggerCommit(false);
					return;
				}

				syncHasSelection();
				setWidgetCursor(widget, 'crosshair');
				widget.queue_draw?.();
			});

			// Cancel NEVER triggers capture!
			drag.connect('cancel', () => {
				activeDrag = 'none';
				widget.queue_draw?.();
			});

			widget.add_controller?.(drag);
		}

		return () => {
			if (motion) widget.remove_controller?.(motion);
			if (drag) widget.remove_controller?.(drag);
			if (rclick) widget.remove_controller?.(rclick);
			widget.set_draw_func?.(null);
			area = null;
			lastCursor = '';
		};
	});

	// Keep GPU backdrop texture & clean canvas in sync ONLY when overlay opens or mode/scope changes.
	// Use `untrack` for body mutations so writing/reading `hasSelection` NEVER re-triggers this reset!
	$effect(() => {
		const open = capture.toolbarOpen;
		void capture.mode;
		void capture.scope;
		const tex = capture.frozenTexture;
		untrack(() => {
			backdropPic?.set_paintable?.(open ? (tex ?? null) : null);
			activeDrag = 'none';
			liveSel = null;
			hasSelection = false;
			if (open) {
				area?.queue_draw?.();
			}
		});
	});
</script>

{#if capture.toolbarOpen}
	<window
		class="shell-capture-window"
		namespace="shell-capture"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="exclusive"
		{monitor}
		decorated={false}
		{@attach shortcut('Escape', () => capture.closeToolbar())}
		{@attach shortcut('Return', () => triggerCommit(false))}
		{@attach shortcut('KP_Enter', () => triggerCommit(false))}
		{@attach shortcut('space', () => triggerCommit(false))}
		{@attach shortcut('<Control>space', () => capture.mode === 'screenshot' && triggerCommit(true))}
	>
		<overlay hexpand vexpand>
			<!-- Layer 0: GPU-Textured Fullscreen Frozen Backdrop (zero per-frame CPU upload!) -->
			<picture
				type="child"
				class="cap-frozen-bg"
				hexpand
				vexpand
				can-shrink={true}
				can-target={false}
				{@attach attachBackdrop}
			/>

			<!-- Layer 1: Lightweight 120fps Interactive Selection Canvas -->
			<drawingarea type="overlay" hexpand vexpand {@attach attachCanvas} />

			<!-- Optional Centered Window-Scope Callout -->
			{#if capture.mode === 'screenshot' && capture.scope === 'window'}
				<box
					type="overlay"
					class="cap-window-callout"
					halign="center"
					valign="center"
					can-target={false}
					spacing={10}
					{@attach blurTarget(18)}
				>
					<MatIcon name="web_asset" size={20} class="dms-primary-icon" />
					<box orientation="vertical" spacing={1}>
						<label xalign={0} class="cap-callout-title">Active Window</label>
						<label xalign={0} class="cap-callout-sub">Press Space or click Capture</label>
					</box>
				</box>
			{/if}

			<!-- Layer 2: Shared Minimal Frosted Glass Mode Dock (ZERO Tabs — Mode-Focused!) -->
			<box
				type="overlay"
				class={['cap-dock', capture.mode]}
				halign="center"
				valign="end"
				{@attach blurTarget(22)}
				spacing={8}
			>
					<!-- Mode Identity Badge (shared visual language across all 4 IPC modes) -->
					<box class="cap-mode-badge" spacing={7} valign="center">
						<box
							class={['cap-mode-icon', capture.mode]}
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
					</box>

					<box class="cap-divider" />

					<!-- Mode-Specific Controls (NO tabs!) -->
					{#if capture.mode === 'screenshot' || capture.mode === 'record'}
						<box class="cap-seg-track" spacing={2} valign="center">
							{#each availableScopes as sc (sc.id)}
								<button
									class="cap-seg-btn"
									class:active={capture.scope === sc.id}
									tooltip="Capture {sc.label}"
									onclick={() => (capture.scope = sc.id)}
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
							{#if capture.mode === 'screenshot'}
								<button
									class="cap-tool-btn"
									class:on={capture.annotateAfter}
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									tooltip="Annotate in Satty after capture (Ctrl+Space)"
									onclick={() => (capture.annotateAfter = !capture.annotateAfter)}
								>
									<MatIcon name="draw" size={15} />
								</button>
							{:else}
								<button
									class="cap-tool-btn"
									class:on={capture.recordAudio}
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									tooltip={capture.recordAudio ? 'System audio ON' : 'System audio OFF'}
									onclick={() => (capture.recordAudio = !capture.recordAudio)}
								>
									<MatIcon name={capture.recordAudio ? 'volume_up' : 'volume_off'} size={15} />
								</button>
								<button
									class="cap-tool-btn"
									class:on={capture.recordMic}
									width-request={30}
									height-request={30}
									hexpand={false}
									vexpand={false}
									tooltip={capture.recordMic ? 'Microphone ON' : 'Microphone OFF'}
									onclick={() => (capture.recordMic = !capture.recordMic)}
								>
									<MatIcon name={capture.recordMic ? 'mic' : 'mic_off'} size={15} />
								</button>
								<button
									class="cap-pill-opt"
									tooltip="Toggle recording FPS"
									onclick={() => (capture.recordFps = capture.recordFps === 60 ? 30 : 60)}
								>
									<label class="dms-num">{capture.recordFps}fps</label>
								</button>
							{/if}

							<button
								class="cap-pill-opt"
								class:on={capture.delaySec > 0}
								tooltip="Countdown delay ({capture.delaySec}s)"
								onclick={() => capture.cycleDelay()}
							>
								<box spacing={3} valign="center">
									<MatIcon name="timer" size={13} />
									<label class="dms-num">{capture.delaySec}s</label>
								</box>
							</button>
						</box>

						<box class="cap-divider" />

						<button
							class={['cap-go-btn', capture.mode]}
							tooltip="Space / Enter: {modeMeta.cta}"
							onclick={() => triggerCommit(false)}
						>
							<box spacing={6} valign="center">
								<MatIcon name={modeMeta.ctaIcon} size={15} filled />
								<label>{modeMeta.cta}</label>
							</box>
						</button>
					{:else}
						<!-- Ultra-clean 1-motion OCR / Visual Lens bar -->
						<label class="cap-inline-hint">{modeMeta.hint}</label>
						{#if hasSelection}
							<button
								class={['cap-go-btn', capture.mode]}
								onclick={() => triggerCommit(false)}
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
						tooltip="Cancel (Esc)"
						onclick={() => capture.closeToolbar()}
					>
						<MatIcon name="close" size={15} />
					</button>
			</box>
		</overlay>
	</window>
{/if}