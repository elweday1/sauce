<script lang="ts">
	/**
	 * Unified Wayland Layer-Shell Surface (`src/ui/components/LayerSurface.svelte`).
	 *
	 * The single generic wrapper over `<window layer=...>` for bars, panels, docks,
	 * notification banners, OSDs, popups, HUDs, and modal overlays.
	 *
	 * - Zero knowledge of modules or themes.
	 * - Reactively resolves `defaults + user override` from `layers.svelte.ts` (`layers.json`).
	 * - Manages Wayland input regions (`full` / `children` / `passthrough`).
	 * - Publishes resolved geometry via `setEdgeStripGeometry(geometryScope, ...)` so popups
	 *   and anchored children stay synced live when the user moves/resizes the layer in Settings.
	 */
	import { untrack, type Snippet } from 'svelte';
	import { setup } from '../lib/surface.ts';
	import {
		applyEmptyInputRegion,
		applyRectsInputRegion,
		clearInputRegion,
		inputRegionWidgets,
		type Rect
	} from '../lib/input-region.ts';
	import { measureBounds } from '../lib/platform-ui.ts';
	import { setEdgeStripGeometry } from '../lib/edge-strip.ts';
	import {
		getLayerMeta,
		registerLayer,
		resolveLayer,
		type LayerEdge,
		type LayerExclusivity,
		type LayerInputMode,
		type LayerKeymode,
		type LayerPlane,
		type LayerRegistrationMeta,
		type LayerSpec
	} from '../lib/layers.svelte.ts';

	const INPUT_SYNC_INTERVAL_MS = 160;

	let {
		id,
		namespace,
		title,
		windowClass = '',
		monitor = undefined,
		visible = true,
		decorated = false,
		resizable = undefined,
		canTarget = undefined,
		defaults = undefined,
		meta = undefined,
		inputScope = id,
		geometryScope = id,
		publishGeometry = false,
		extraInputWidgets = [],
		layerOverride = undefined,
		anchorOverride = undefined,
		keymodeOverride = undefined,
		inputModeOverride = undefined,
		exclusivityOverride = undefined,
		onWindowBind,
		onkeydown,
		onkeydowncapture,
		onkeyupcapture,
		onpointermove,
		onpointerleave,
		oncloserequest,
		children
	}: {
		id: string;
		namespace: string;
		title?: string;
		windowClass?: string | string[] | Record<string, boolean>;
		monitor?: any;
		visible?: boolean;
		decorated?: boolean;
		resizable?: boolean;
		canTarget?: boolean;
		defaults?: Partial<LayerSpec>;
		meta?: Omit<LayerRegistrationMeta, 'defaults'> & { defaults?: Partial<LayerSpec> };
		inputScope?: string;
		geometryScope?: string;
		publishGeometry?: boolean;
		extraInputWidgets?: readonly any[];
		layerOverride?: LayerPlane;
		anchorOverride?: readonly LayerEdge[];
		keymodeOverride?: LayerKeymode;
		inputModeOverride?: LayerInputMode;
		exclusivityOverride?: LayerExclusivity;
		onWindowBind?: (win: any | null) => void;
		onkeydown?: (e: any) => boolean | void;
		onkeydowncapture?: (e: any) => boolean | void;
		onkeyupcapture?: (e: any) => void;
		onpointermove?: (e: any) => void;
		onpointerleave?: (e: any) => void;
		oncloserequest?: () => boolean | void;
		children?: Snippet<[LayerSpec]>;
	} = $props();

	// Auto-register when caller supplies `meta` and nothing registered this id yet.
	$effect(() => {
		const curId = id;
		const m = meta;
		if (!m) return;
		if (untrack(() => getLayerMeta(curId))) return;
		return registerLayer(curId, { ...m, defaults: m.defaults ?? defaults ?? {} });
	});

	const resolved = $derived.by<LayerSpec>(() => {
		const base = resolveLayer(id, defaults);
		return {
			...base,
			layer: layerOverride ?? base.layer,
			anchor: anchorOverride ?? base.anchor,
			keymode: keymodeOverride ?? base.keymode,
			inputMode: inputModeOverride ?? base.inputMode,
			exclusivity: exclusivityOverride ?? base.exclusivity
		};
	});

	const hostEdge = $derived<LayerEdge | undefined>(
		resolved.anchor.length === 1
			? resolved.anchor[0]
			: resolved.anchor.includes('top') && !resolved.anchor.includes('bottom')
				? 'top'
				: resolved.anchor.includes('bottom') && !resolved.anchor.includes('top')
					? 'bottom'
					: resolved.anchor.includes('left') && !resolved.anchor.includes('right')
						? 'left'
						: resolved.anchor.includes('right') && !resolved.anchor.includes('left')
							? 'right'
							: undefined
	);

	// Clear published geometry only when scope changes, publishing stops, or surface unmounts
	// (never pulse `null` during routine `resolved` updates, which would bounce hosted widgets).
	$effect(() => {
		if (!publishGeometry) return;
		const scope = geometryScope;
		return () => setEdgeStripGeometry(scope, null);
	});

	// Publish live geometry for any anchored popup or hosted widget.
	$effect(() => {
		if (!publishGeometry) return;
		setEdgeStripGeometry(geometryScope, {
			edge: hostEdge,
			height: resolved.outerSize,
			reserveSpace: resolved.exclusivity !== 'ignore',
			marginTop: resolved.margin.top,
			marginBottom: resolved.margin.bottom,
			marginLeft: resolved.margin.left,
			marginRight: resolved.margin.right
		});
	});

	let winRef: any = null;
	let syncTimer: ReturnType<typeof setInterval> | null = null;
	let lastInputSig = '';

	function syncInputRegion(): void {
		const win = winRef;
		if (!win) return;
		const mode = resolved.inputMode;
		if (mode === 'full') {
			if (lastInputSig !== 'full') {
				lastInputSig = 'full';
				clearInputRegion(win);
			}
			return;
		}
		if (mode === 'passthrough') {
			if (lastInputSig !== 'passthrough') {
				lastInputSig = 'passthrough';
				applyEmptyInputRegion(win);
			}
			return;
		}
		// mode === 'children': union bounds of all registered child widgets + extraInputWidgets
		const rects: Rect[] = [];
		const seen = new Set<any>();
		const collect = (w: any) => {
			if (!w || seen.has(w)) return;
			seen.add(w);
			try {
				if (w.in_destruction?.() || !w.get_mapped?.() || !w.get_visible?.()) return;
				const b = measureBounds(w, win);
				if (b && b.width > 1 && b.height > 1) {
					rects.push({ x: b.x, y: b.y, width: b.width, height: b.height });
				}
			} catch {
				// Ignore disposed widgets during teardown
			}
		};
		for (const w of extraInputWidgets) collect(w);
		for (const w of inputRegionWidgets(inputScope)) collect(w);
		const sig = rects.map((r) => `${Math.round(r.x)},${Math.round(r.y)},${Math.round(r.width)},${Math.round(r.height)}`).join('|');
		if (sig === lastInputSig) return;
		lastInputSig = sig;
		applyRectsInputRegion(win, rects);
	}

	function stopInputSyncTimer(): void {
		if (syncTimer !== null) {
			clearInterval(syncTimer);
			syncTimer = null;
		}
	}

	function updateInputSyncTimer(shouldPoll: boolean): void {
		if (shouldPoll && winRef) {
			if (syncTimer === null) {
				syncTimer = setInterval(syncInputRegion, INPUT_SYNC_INTERVAL_MS);
			}
		} else {
			stopInputSyncTimer();
		}
	}

	const attachWindow = setup((win: any) => {
		winRef = win;
		lastInputSig = '';
		onWindowBind?.(win);
		queueMicrotask(syncInputRegion);
		updateInputSyncTimer(untrack(() => visible && resolved.inputMode === 'children'));
		return () => {
			stopInputSyncTimer();
			if (winRef === win) winRef = null;
			onWindowBind?.(null);
		};
	});

	$effect(() => {
		updateInputSyncTimer(visible && resolved.inputMode === 'children');
		return () => stopInputSyncTimer();
	});

	$effect(() => {
		void resolved.inputMode;
		void resolved.anchor;
		void resolved.margin.top;
		void resolved.margin.right;
		void resolved.margin.bottom;
		void resolved.margin.left;
		void resolved.outerSize;
		void extraInputWidgets.length;
		lastInputSig = '';
		queueMicrotask(syncInputRegion);
	});
</script>

<window
	{@attach attachWindow}
	class={windowClass}
	{namespace}
	{title}
	layer={resolved.layer}
	anchor={[...resolved.anchor]}
	exclusivity={resolved.exclusivity === 'auto' ? 'normal' : resolved.exclusivity}
	keymode={resolved.keymode}
	{monitor}
	{decorated}
	{resizable}
	can-target={canTarget}
	layer-margin-top={resolved.margin.top}
	layer-margin-right={resolved.margin.right}
	layer-margin-bottom={resolved.margin.bottom}
	layer-margin-left={resolved.margin.left}
	{visible}
	{onkeydown}
	{onkeydowncapture}
	{onkeyupcapture}
	{onpointermove}
	{onpointerleave}
	{oncloserequest}
>
	{@render children?.(resolved)}
</window>
