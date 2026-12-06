<script lang="ts">
	/**
	 * Declarative Wayland LayerShell (`Gtk4LayerShell-1.0`) Window Primitive (`src/kit/LayerSurface.svelte`).
	 *
	 * - Treats Wayland layer properties (`layer`, `anchor`, `exclusivity`, `keymode`, `namespace`,
	 *   margins, monitor) as reactive Svelte props.
	 * - When `hostPopovers={true}`, acts as a `POPOVER_HOST_KEY` portal host rendering:
	 *   1) A shared fullscreen dismiss scrim (`layer="overlay"`) with Cairo input-region holes for
	 *      the host bar and every open popover window so clicks outside close cleanly everywhere.
	 *   2) Individual top-level `layer="overlay"` popover windows positioned by `@floating-ui/core`
	 *      with independent Wayland frosted blur and VSync GPU fade animations.
	 */
	import { setContext, untrack, type Snippet } from 'svelte';
	import { shortcut } from '#ui/a11y';
	import {
		setup,
		SignalScope,
		type EdgeName,
		type ExclusivityMode,
		type KeyboardMode,
		type LayerName,
		type UiAttachment
	} from '#ui/surface';
	import { getMonitorWorkarea, type Rect } from './anchoring.ts';
	import {
		applyEmptyInputRegion,
		applyScrimWithHoles,
		clearInputRegion
	} from './input-region.ts';
	import {
		createPopoverCoordinator,
		POPOVER_HOST_KEY,
		type PopoverHostContext,
		type PopoverTelemetry
	} from './popover-context.ts';

	let {
		open = true,
		layer = 'top',
		anchor = '',
		exclusivity = 'normal',
		exclusiveEdge = null,
		respectClose = true,
		keymode = 'on-demand',
		namespace = 'sauce-kit',
		monitor,
		marginTop = 0,
		marginBottom = 0,
		marginLeft = 0,
		marginRight = 0,
		defaultWidth,
		defaultHeight,
		resizable,
		passthrough = false,
		scrimHoles = null,
		scrimViewport = null,
		blur = true,
		reduceMotion = false,
		hostPopovers = false,
		class: className = '',
		onEscape,
		onWindowRef,
		onTelemetry: _onTelemetry,
		children
	}: {
		open?: boolean;
		layer?: LayerName;
		anchor?: EdgeName | EdgeName[] | string;
		exclusivity?: ExclusivityMode;
		exclusiveEdge?: EdgeName | null;
		respectClose?: boolean;
		keymode?: KeyboardMode;
		namespace?: string;
		monitor?: any;
		marginTop?: number;
		marginBottom?: number;
		marginLeft?: number;
		marginRight?: number;
		defaultWidth?: number;
		defaultHeight?: number;
		resizable?: boolean;
		passthrough?: boolean;
		scrimHoles?: Rect[] | null;
		scrimViewport?: Rect | null;
		blur?: boolean;
		reduceMotion?: boolean;
		hostPopovers?: boolean;
		class?: string;
		onEscape?: () => void;
		onWindowRef?: (win: any | null) => void;
		onTelemetry?: (info: PopoverTelemetry) => void;
		children?: Snippet;
	} = $props();

	let winRef: any = null;
	let lastAnchorSig: string | null = null;

	const coordinator = createPopoverCoordinator();

	if (untrack(() => hostPopovers)) {
		const hostCtx: PopoverHostContext = {
			mode: 'layer',
			getRootWindow: () => winRef,
			registerPopover: (id, close, parentId = null) =>
				coordinator.registerPopover(id, close, parentId),
			notifyOpening: (id, parentId = null) => coordinator.notifyOpening(id, parentId)
		};
		setContext(POPOVER_HOST_KEY, hostCtx);
	}

	const effectiveResizable = $derived.by(() => {
		if (resizable !== undefined) return resizable;
		const aStr = Array.isArray(anchor) ? anchor.join(' ') : String(anchor ?? '');
		const tokens = new Set(aStr.toLowerCase().split(/[\s,|]+/).filter(Boolean));
		return (tokens.has('left') && tokens.has('right')) || (tokens.has('top') && tokens.has('bottom'));
	});

	function syncInputRegion(targetWin: any): void {
		if (!targetWin) return;
		if (passthrough) {
			applyEmptyInputRegion(targetWin);
			return;
		}
		if (scrimHoles && scrimHoles.length > 0) {
			const vp = scrimViewport ?? getMonitorWorkarea(targetWin).workarea;
			applyScrimWithHoles(targetWin, vp, scrimHoles);
			return;
		}
		clearInputRegion(targetWin);
	}

	function attachWindowLifecycle(): UiAttachment {
		return setup((win: any) => {
			winRef = win;
			onWindowRef?.(win);
			const scope = new SignalScope();
			let surfaceScope: SignalScope | null = null;

			const syncSurfaceLayout = () => {
				surfaceScope?.dispose();
				surfaceScope = null;
				const surface = win?.get_surface?.();
				if (!surface) return;
				surfaceScope = new SignalScope();
				surfaceScope.connect(surface, 'layout', () => {
					syncInputRegion(win);
				});
				syncInputRegion(win);
			};

			scope.connect(win, 'map', () => {
				syncInputRegion(win);
				queueMicrotask(() => syncInputRegion(win));
			});
			scope.connect(win, 'realize', syncSurfaceLayout);
			if (win?.get_realized?.()) {
				syncSurfaceLayout();
			}
			scope.add(() => {
				surfaceScope?.dispose();
				surfaceScope = null;
				winRef = null;
				onWindowRef?.(null);
			});

			return () => scope.dispose();
		});
	}

	function attachEscape(): UiAttachment {
		return shortcut('Escape', () => {
			if (!onEscape) return false;
			onEscape();
			return true;
		});
	}

	$effect(() => {
		const aSig = Array.isArray(anchor) ? anchor.join(' ') : String(anchor ?? '');
		const win = winRef;
		if (!win) return;
		if (lastAnchorSig !== null && aSig !== lastAnchorSig) {
			queueMicrotask(() => {
				try {
					if (!win.in_destruction?.()) {
						win.set_default_size?.(1, 1);
						win.queue_resize?.();
					}
				} catch {
					// ignore
				}
			});
		}
		lastAnchorSig = aSig;
	});

	$effect(() => {
		const isOpen = open;
		const win = winRef;
		void passthrough;
		void scrimHoles;
		void scrimViewport;
		if (!win) return;
		if (isOpen) {
			win.set_visible?.(true);
			win.present?.();
			syncInputRegion(win);
			queueMicrotask(() => syncInputRegion(win));
		} else {
			win.set_visible?.(false);
			if (hostPopovers) {
				coordinator.closeAll();
			}
		}
	});
</script>

<window
	class="kit-layer-window {className}"
	class:no-blur={!blur}
	class:reduce-motion={reduceMotion}
	{namespace}
	{layer}
	{anchor}
	{exclusivity}
	exclusive-edge={exclusiveEdge ?? undefined}
	respect-close={respectClose}
	{keymode}
	{monitor}
	layer-margin-top={marginTop}
	layer-margin-bottom={marginBottom}
	layer-margin-left={marginLeft}
	layer-margin-right={marginRight}
	default-width={defaultWidth}
	default-height={defaultHeight}
	resizable={effectiveResizable}
	decorated={false}
	visible={open}
	{@attach attachWindowLifecycle()}
	{@attach attachEscape()}
>
	{@render children?.()}
</window>
