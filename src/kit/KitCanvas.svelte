<script lang="ts">
	/**
	 * VSync-Locked Cairo Animation Canvas Primitive (`src/kit/KitCanvas.svelte`).
	 *
	 * - Binds directly to `Gtk.Widget::add_tick_callback` so animation paces against the monitor
	 *   frame clock cleanly and automatically suspends whenever unmapped or `paused={true}` (0% CPU idle).
	 * - Exposes live palette sampled from active OKLCH CSS tokens plus measured FPS telemetry.
	 */
	import { drawCanvasText, measureCanvasText } from '#ui/canvas-text';
	import { drawImageToCairo } from '#ui/image';
	import { onFrame } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { sampleWidgetPalette } from '#ui/theme';
	import type { KitCanvasDrawContext } from './types.ts';

	let {
		height = 96,
		width,
		paused = false,
		animate = true,
		label = 'Canvas visualization',
		class: className = '',
		onDraw,
		onFps
	}: {
		height?: number;
		width?: number;
		paused?: boolean;
		animate?: boolean;
		label?: string;
		class?: string;
		onDraw: (ctx: KitCanvasDrawContext) => void;
		onFps?: (fps: number) => void;
	} = $props();

	let area: any = null;
	let stopFrame: (() => void) | null = null;
	let lastDt = 0.016;
	let elapsedSec = 0;
	let fpsFrames = 0;
	let fpsWindowStartMs = 0;

	function stopTicker(): void {
		if (stopFrame) {
			stopFrame();
			stopFrame = null;
		}
	}

	function startTicker(target: any): void {
		if (!target || stopFrame !== null || paused || !animate) return;
		if (typeof target.get_mapped === 'function' && !target.get_mapped()) return;
		if (typeof target.add_tick_callback !== 'function') return;

		fpsFrames = 0;
		fpsWindowStartMs = Date.now();

		stopFrame = onFrame(target, (dt, elapsed) => {
			if (paused || !animate || (typeof target.get_mapped === 'function' && !target.get_mapped())) {
				stopFrame = null;
				return false;
			}
			lastDt = dt;
			elapsedSec = elapsed;

			fpsFrames++;
			const nowMs = Date.now();
			const span = nowMs - fpsWindowStartMs;
			if (span >= 500) {
				onFps?.(Math.round((fpsFrames * 1000) / span));
				fpsFrames = 0;
				fpsWindowStartMs = nowMs;
			}

			target.queue_draw?.();
			return true;
		});
	}

	function reportZeroFps(): void {
		if (!onFps) return;
		queueMicrotask(() => {
			if (!area || paused || !animate || !area.get_mapped?.()) {
				onFps?.(0);
			}
		});
	}

	$effect(() => {
		const isPaused = paused;
		const isAnim = animate;
		if (!area) return;
		if (isPaused || !isAnim) {
			stopTicker();
			reportZeroFps();
			area.queue_draw?.();
		} else {
			startTicker(area);
		}
	});

	function attachCanvas() {
		return setup((widget: any) => {
			area = widget;
			const scope = new SignalScope();

			if (typeof widget.set_draw_func === 'function') {
				widget.set_draw_func((w: any, cr: any, wPx: number, hPx: number) => {
					const palette = sampleWidgetPalette(w);
					onDraw({
						cr,
						width: wPx,
						height: hPx,
						dt: lastDt,
						elapsed: elapsedSec,
						palette,
						drawText: (text, x, y, style) => drawCanvasText(cr, text, x, y, style),
						measureText: (text, style) => measureCanvasText(cr, text, style),
						drawImage: (img, x, y, iw, ih) => drawImageToCairo(cr, img, x, y, iw, ih)
					});
				});
			}

			scope.connect(widget, 'map', () => startTicker(widget));
			scope.connect(widget, 'unmap', () => {
				stopTicker();
				reportZeroFps();
			});

			if (widget?.get_mapped?.()) {
				startTicker(widget);
			}

			scope.add(() => {
				stopTicker();
				area = null;
			});
			return () => scope.dispose();
		});
	}
</script>

<drawingarea
	class="kit-canvas {className}"
	height-request={height}
	width-request={width}
	hexpand={width == null}
	accessible-role="img"
	aria-label={label}
	{@attach attachCanvas()}
/>
