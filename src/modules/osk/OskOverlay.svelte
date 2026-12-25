<script lang="ts">
	import { onDestroy, untrack } from 'svelte';
	import {
		applyEmptyInputRegion,
		applyRectsInputRegion,
		getA11yStore,
		LayerSurface,
		MatIcon,
		registerLayer,
		type Rect
	} from '#ui';
	import { blurTarget } from '#ui/theme';
	import { dragGesture } from '#ui/gestures';
	import {
		isReducedMotion,
		onFrame,
		rubberBand,
		scaleSpringDt,
		springFromDurationBounce,
		stepSpring,
		type SpringState
	} from '#ui/motion';
	import { getSurfaceMonitorWorkarea, setFixedChildTransform, setup, SignalScope } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		getOskState,
		hideOsk,
		pressOskKey,
		subscribeOskState,
		syncAutoOskMode,
		type OskModuleConfig,
		type OskStateSnapshot
	} from './index.ts';
	import {
		computeOskMetrics,
		computeRowKeyWidths,
		getKeyDisplayLabel,
		OSK_LAYOUTS,
		OSK_SPLIT_LAYOUTS,
		type OskKeyDef,
		type OskMetrics
	} from './layouts.ts';

	let {
		monitor = null,
		ctx
	}: {
		monitor?: any;
		ctx?: ModuleContext<OskModuleConfig>;
	} = $props();

	function resolveMonitorDimensions(win?: any): { width: number; height: number } {
		try {
			const mGeo = monitor?.get_geometry?.();
			if (mGeo && Number(mGeo.width) > 0 && Number(mGeo.height) > 0) {
				return { width: Number(mGeo.width), height: Number(mGeo.height) };
			}
		} catch {
			// fall back to surface/default monitor
		}
		const wa = getSurfaceMonitorWorkarea(win);
		return {
			width: Math.max(480, Math.round(wa.workarea.width || 1280)),
			height: Math.max(360, Math.round(wa.workarea.height || 800))
		};
	}

	const initialDims = resolveMonitorDimensions(null);
	let osk = $state<OskStateSnapshot>(getOskState());
	let monitorWidth = $state<number>(initialDims.width);
	let monitorHeight = $state<number>(initialDims.height);
	let windowVisible = $state<boolean>(false);
	let settledExclusive = $state<boolean>(false);
	let pressedKeys = $state<Record<string, boolean>>({});

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const isSplit = $derived(osk.mode === 'split');
	const configScale = $derived(Number(ctx?.config?.scale ?? 1) || 1);
	const metrics = $derived<OskMetrics>(computeOskMetrics(monitorWidth, configScale, osk.mode));

	const fullRows = $derived(OSK_LAYOUTS[osk.layout] ?? OSK_LAYOUTS.alpha);
	const splitPair = $derived(OSK_SPLIT_LAYOUTS[osk.layout] ?? OSK_SPLIT_LAYOUTS.alpha);

	// Non-reactive compositor animation & gesture runtime handles
	let winWidget: any = null;
	let stageWidget: any = null;
	let stageChildWidget: any = null;
	let stopSlideTick: (() => void) | null = null;
	let stopMapTick: (() => void) | null = null;
	let currentY = 0;
	const ySpring: SpringState = { value: 0, velocity: 0 };
	let closing = false;
	let entered = false;
	let isDraggingHandle = false;
	let dragStartY = 0;

	// Repeat & pointer tracking isolated per held key ID
	let activeRepeatKeyId: string | null = null;
	let repeatDelayTimer: ReturnType<typeof setTimeout> | null = null;
	let repeatIntervalTimer: ReturnType<typeof setInterval> | null = null;

	function stopRepeat(onlyKeyId?: string): void {
		if (onlyKeyId && activeRepeatKeyId !== onlyKeyId) return;
		activeRepeatKeyId = null;
		if (repeatDelayTimer !== null) {
			clearTimeout(repeatDelayTimer);
			repeatDelayTimer = null;
		}
		if (repeatIntervalTimer !== null) {
			clearInterval(repeatIntervalTimer);
			repeatIntervalTimer = null;
		}
	}

	function setKeyPressed(keyId: string, isDown: boolean): void {
		if (isDown) {
			if (!pressedKeys[keyId]) {
				pressedKeys = { ...pressedKeys, [keyId]: true };
			}
			return;
		}
		if (pressedKeys[keyId]) {
			const next = { ...pressedKeys };
			delete next[keyId];
			pressedKeys = next;
		}
	}

	function clearAllInputState(): void {
		stopRepeat();
		if (Object.keys(pressedKeys).length > 0) {
			pressedKeys = {};
		}
	}

	function handleKeyPointerDown(key: OskKeyDef, ev?: { button?: number }): void {
		if (closing || !windowVisible || !osk.visible) return;
		if (ev?.button !== undefined && ev.button !== 0) return;
		stopRepeat();
		setKeyPressed(key.id, true);
		pressOskKey(key);
		if (key.repeatable) {
			activeRepeatKeyId = key.id;
			repeatDelayTimer = setTimeout(() => {
				repeatDelayTimer = null;
				if (activeRepeatKeyId !== key.id || closing || !windowVisible || !osk.visible) {
					stopRepeat(key.id);
					return;
				}
				repeatIntervalTimer = setInterval(() => {
					if (activeRepeatKeyId !== key.id || closing || !windowVisible || !osk.visible) {
						stopRepeat(key.id);
						return;
					}
					pressOskKey(key);
				}, 52);
			}, 340);
		}
	}

	function handleKeyPointerUp(keyId: string): void {
		setKeyPressed(keyId, false);
		stopRepeat(keyId);
	}

	function cancelSlideTick(): void {
		if (stopSlideTick) {
			const fn = stopSlideTick;
			stopSlideTick = null;
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	function cancelMapTick(): void {
		if (stopMapTick) {
			const fn = stopMapTick;
			stopMapTick = null;
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}

	function computeDeckInputRects(yOffset: number): Rect[] {
		const m = metrics;
		const winW = Math.max(m.monitorWidth, Number(winWidget?.get_width?.() ?? 0) || m.monitorWidth);
		const y = Math.round(m.bounceHeadroom + Math.max(-m.bounceHeadroom, yOffset));
		if (osk.mode === 'split') {
			return [
				{
					x: m.edgeMargin,
					y,
					width: m.islandWidth,
					height: m.deckHeight
				},
				{
					x: Math.max(m.edgeMargin + m.islandWidth + 16, winW - m.edgeMargin - m.islandWidth),
					y,
					width: m.islandWidth,
					height: m.deckHeight
				}
			];
		}
		return [
			{
				x: Math.max(0, Math.round((winW - m.fullWidth) / 2)),
				y,
				width: m.fullWidth,
				height: m.deckHeight
			}
		];
	}

	function syncInputRegion(yOffset = currentY): void {
		if (!winWidget || closing || isDraggingHandle) return;
		if (typeof winWidget.get_mapped === 'function' && !winWidget.get_mapped()) return;
		applyRectsInputRegion(winWidget, computeDeckInputRects(yOffset));
	}

	function applyStageOffset(y: number): void {
		currentY = y;
		ySpring.value = y;
		if (!stageWidget || !stageChildWidget) return;
		if (Math.abs(y) < 0.05) {
			setFixedChildTransform(stageWidget, stageChildWidget, null);
		} else {
			setFixedChildTransform(stageWidget, stageChildWidget, { x: 0, y });
		}
	}

	function finishClose(): void {
		cancelSlideTick();
		cancelMapTick();
		clearAllInputState();
		isDraggingHandle = false;
		settledExclusive = false;
		closing = false;
		entered = false;
		windowVisible = false;
	}

	function driveSlideTo(targetY: number, isExiting: boolean): void {
		cancelSlideTick();
		if (!stageWidget || !stageChildWidget || isReducedMotion()) {
			applyStageOffset(targetY);
			ySpring.velocity = 0;
			if (isExiting) {
				finishClose();
			} else {
				entered = true;
				settledExclusive = Boolean(ctx?.config?.reserveSpaceWhenSettled);
				syncInputRegion(0);
			}
			return;
		}

		const physics = isExiting
			? springFromDurationBounce(0.2, 0)
			: springFromDurationBounce(0.28, 0.05);

		stopSlideTick = onFrame(stageWidget, (rawDt) => {
			if (!stageWidget || !stageChildWidget) {
				stopSlideTick = null;
				if (isExiting) finishClose();
				return false;
			}
			const dt = scaleSpringDt(rawDt);
			const moving = stepSpring(ySpring, targetY, dt, physics);
			currentY = ySpring.value;
			if (Math.abs(currentY) < 0.05) {
				setFixedChildTransform(stageWidget, stageChildWidget, null);
			} else {
				setFixedChildTransform(stageWidget, stageChildWidget, { x: 0, y: currentY });
			}

			if (!moving || (isExiting && ySpring.value >= targetY - 1)) {
				stopSlideTick = null;
				applyStageOffset(targetY);
				ySpring.velocity = 0;
				if (isExiting) {
					finishClose();
				} else {
					entered = true;
					settledExclusive = Boolean(ctx?.config?.reserveSpaceWhenSettled);
					syncInputRegion(0);
				}
				return false;
			}
			return true;
		});
	}

	function handleMapped(): void {
		if (!winWidget) return;
		const dims = resolveMonitorDimensions(winWidget);
		const allocW = Number(winWidget.get_width?.() ?? 0);
		const effectiveW = allocW > 0 ? allocW : dims.width;
		if (effectiveW !== monitorWidth) monitorWidth = effectiveW;
		if (dims.height !== monitorHeight) monitorHeight = dims.height;
		syncAutoOskMode(effectiveW, dims.height);

		if (closing) return;

		applyStageOffset(ySpring.value);
		cancelMapTick();
		let waitedFrames = 0;
		stopMapTick = onFrame(winWidget, () => {
			waitedFrames += 1;
			if (waitedFrames < 1) return true;
			stopMapTick = null;
			if (!winWidget || closing) return false;
			const finalW = Number(winWidget.get_width?.() ?? 0);
			if (finalW > 0 && finalW !== monitorWidth) {
				monitorWidth = finalW;
			}
			syncInputRegion(0);
			driveSlideTo(0, false);
			return false;
		});
	}

	const attachWindow = setup((w: any) => {
		winWidget = w;
		const dims = resolveMonitorDimensions(w);
		if (dims.width !== monitorWidth) monitorWidth = dims.width;
		if (dims.height !== monitorHeight) monitorHeight = dims.height;
		syncAutoOskMode(dims.width, dims.height);

		const scope = new SignalScope();
		scope.connect(w, 'map', () => handleMapped());
		scope.connect(w, 'notify::default-width', () => {
			const nw = Number(w.get_width?.() ?? 0);
			if (nw > 0 && nw !== monitorWidth) {
				monitorWidth = nw;
				syncAutoOskMode(nw, monitorHeight);
				syncInputRegion(currentY);
			}
		});

		return () => {
			stopRepeat();
			cancelMapTick();
			cancelSlideTick();
			scope.dispose();
			if (winWidget === w) winWidget = null;
		};
	});

	const attachStage = setup((w: any) => {
		stageWidget = w;
		if (stageChildWidget) {
			applyStageOffset(ySpring.value);
		}
		return () => {
			cancelSlideTick();
			if (stageWidget === w) stageWidget = null;
		};
	});

	const attachStageChild = setup((w: any) => {
		stageChildWidget = w;
		if (stageWidget) {
			applyStageOffset(ySpring.value);
		}
		return () => {
			if (stageChildWidget === w) stageChildWidget = null;
		};
	});

	const attachHandleDrag = dragGesture({
		onStart: () => {
			if (closing) return;
			cancelSlideTick();
			clearAllInputState();
			isDraggingHandle = true;
			settledExclusive = false;
			dragStartY = currentY;
		},
		onMove: (_dx, dy) => {
			if (!isDraggingHandle || closing) return;
			const raw = dragStartY + dy;
			const nextY =
				raw < 0
					? rubberBand(raw, Math.max(12, metrics.bounceHeadroom - 2))
					: Math.min(metrics.travelDistance, raw);
			applyStageOffset(nextY);
		},
		onEnd: (_dx, dy) => {
			if (!isDraggingHandle) return;
			isDraggingHandle = false;
			if (closing) return;
			const draggedDown = Math.max(currentY, dy);
			if (draggedDown > metrics.deckHeight * 0.28) {
				hideOsk();
			} else {
				syncInputRegion(0);
				driveSlideTo(0, false);
			}
		}
	});

	function syncOpen(open: boolean): void {
		if (open) {
			if (!windowVisible) {
				const dims = resolveMonitorDimensions(winWidget);
				monitorWidth = dims.width;
				monitorHeight = dims.height;
				const nextMode = syncAutoOskMode(dims.width, dims.height);
				const openMetrics = computeOskMetrics(dims.width, configScale, nextMode);
				closing = false;
				entered = false;
				settledExclusive = false;
				isDraggingHandle = false;
				clearAllInputState();
				ySpring.value = isReducedMotion() ? 0 : openMetrics.travelDistance;
				ySpring.velocity = 0;
				currentY = ySpring.value;
				windowVisible = true;
				return;
			}
			if (closing) {
				closing = false;
				settledExclusive = false;
				isDraggingHandle = false;
				syncInputRegion(currentY);
				driveSlideTo(0, false);
			}
			return;
		}

		// Close transition
		clearAllInputState();
		isDraggingHandle = false;
		if (!windowVisible) return;
		if (closing) return;

		closing = true;
		entered = false;
		settledExclusive = false;
		cancelMapTick();
		applyEmptyInputRegion(winWidget);

		if (isReducedMotion() || !stageWidget || !stageChildWidget) {
			finishClose();
			return;
		}
		driveSlideTo(metrics.travelDistance, true);
	}

	function rowInsetFor(rowIdx: number, rowLen: number, totalInnerWidth: number): number {
		if (osk.mode === 'full' && osk.layout === 'alpha' && rowIdx === 2 && rowLen === 9) {
			return Math.round((totalInnerWidth * 0.48) / 10);
		}
		return 0;
	}

	function isKeyActive(key: OskKeyDef): boolean {
		if (key.kind === 'shift') return osk.shift !== 'off';
		if (key.kind === 'mod-ctrl') return osk.ctrl;
		if (key.kind === 'mod-alt') return osk.alt;
		if (key.kind === 'mode') return osk.mode === 'split';
		return false;
	}

	$effect(() => subscribeOskState((next) => (osk = next)));

	$effect(() => {
		const open = osk.visible;
		untrack(() => syncOpen(open));
	});

	// Keep Wayland click-through input region synchronized when switching full <-> split
	$effect(() => {
		const _mode = osk.mode;
		const _mw = monitorWidth;
		const _vis = windowVisible;
		void _mode;
		void _mw;
		if (_vis && !closing && (entered || !stopSlideTick)) {
			untrack(() => syncInputRegion(currentY));
		}
	});

	onDestroy(() => {
		cancelMapTick();
		cancelSlideTick();
		clearAllInputState();
	});
	let oskWinCleanup: (() => void) | null = null;
	function handleOskWinBind(w: any | null): void {
		oskWinCleanup?.();
		oskWinCleanup = null;
		if (!w) return;
		const ret = attachWindow({ widget: w } as any);
		if (typeof ret === 'function') oskWinCleanup = ret;
	}

	$effect(() =>
		registerLayer('osk.keyboard', {
			label: 'On-Screen Keyboard',
			description: 'Touch-friendly virtual keyboard overlay',
			icon: 'keyboard',
			group: 'Overlays',
			ownerModuleId: 'osk',
			relatedPage: 'accessibility/input',
			defaults: {
				layer: 'overlay',
				anchor: ['bottom', 'left', 'right'],
				margin: { top: 0, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'full',
				transition: 'slide',
				durationMs: 200
			}
		})
	);
</script>

{#snippet keyRow(row: readonly OskKeyDef[], rowIdx: number, rowInnerWidth: number, insetPx: number)}
	{@const widths = computeRowKeyWidths(row, rowInnerWidth, metrics.keyGap, insetPx)}
	{@const rowH = rowIdx === 0 ? metrics.utilityRowHeight : metrics.rowHeight}
	<box
		class={['osk-row', { 'osk-row-utility': rowIdx === 0 }]}
		orientation="horizontal"
		spacing={metrics.keyGap}
		halign="center"
		valign="center"
		height-request={rowH}
		width-request={rowInnerWidth}
	>
		{#each row as key, idx (key.id)}
			{@const active = isKeyActive(key)}
			{@const pressed = Boolean(pressedKeys[key.id])}
			{@const displayLabel = getKeyDisplayLabel(key, osk.shift)}
			{@const iconName =
				key.kind === 'shift' && osk.shift === 'caps' ? 'keyboard_capslock' : key.icon}
			<button
				class={[
					'osk-key',
					key.tone === 'fn' ? 'fn' : key.tone === 'primary' ? 'primary' : 'char',
					{
						active,
						pressed,
						caps: key.kind === 'shift' && osk.shift === 'caps',
						utility: rowIdx === 0
					}
				]}
				width-request={widths[idx]}
				height-request={rowH}
				hexpand={false}
				vexpand={false}
				focusable={false}
				aria-label={displayLabel}
				aria-pressed={active ? true : undefined}
				onpointerdowncapture={(ev: { button?: number }) => handleKeyPointerDown(key, ev)}
				onpointerupcapture={() => handleKeyPointerUp(key.id)}
				onpointerup={() => handleKeyPointerUp(key.id)}
				onpointerleave={() => handleKeyPointerUp(key.id)}
				onpointercancel={() => handleKeyPointerUp(key.id)}
			>
				{#if iconName}
					<box halign="center" valign="center" can-target={false}>
						<MatIcon name={iconName} size={rowIdx === 0 ? 17 : 19} />
					</box>
				{:else}
					<label
						class={['osk-key-label', { utility: rowIdx === 0 }]}
						halign="center"
						valign="center"
						can-target={false}
					>{displayLabel}</label>
				{/if}
			</button>
		{/each}
	</box>
{/snippet}

{#if windowVisible}
	<LayerSurface
		id="osk.keyboard"
		namespace="shell-osk"
		windowClass={['shell-osk-window', { 'tablet-mode': isTablet, 'split-mode': isSplit }]}
		exclusivityOverride={settledExclusive ? metrics.deckHeight + metrics.bottomMargin : 'ignore'}
		defaults={{
			layer: 'overlay',
			anchor: ['bottom', 'left', 'right'],
			margin: { top: 0, right: 0, bottom: 0, left: 0 },
			exclusivity: 'ignore',
			keymode: 'none',
			inputMode: 'full'
		}}
		{monitor}
		onWindowBind={handleOskWinBind}
	>
		<box
			class="osk-viewport"
			height-request={metrics.stageHeight}
			hexpand
			valign="end"
		>
			<fixed
				class="osk-fixed-stage"
				overflow="visible"
				halign="center"
				valign="end"
				{@attach attachStage}
			>
				<box
					class="osk-stage-child"
					width-request={metrics.stageSpanWidth}
					height-request={metrics.stageChildHeight}
					orientation="vertical"
					valign="end"
					{@attach attachStageChild}
				>
					{#if isSplit}
						<box
							class="osk-split-container"
							orientation="horizontal"
							width-request={metrics.stageSpanWidth}
							height-request={metrics.deckHeight}
							valign="start"
						>
							<box
								class="shell-surface-chrome blur-target blur-r-card osk-deck osk-island"
								width-request={metrics.islandWidth}
								height-request={metrics.deckHeight}
								orientation="vertical"
								valign="start"
								{@attach blurTarget('popover')}
							>
								<box
									class="osk-deck-inner"
									orientation="vertical"
									spacing={metrics.rowGap}
									margin-top={metrics.deckPadTop}
									margin-bottom={metrics.deckPadBottom}
									margin-left={metrics.deckPadX}
									margin-right={metrics.deckPadX}
								>
									<box
										class="osk-handle-zone"
										orientation="vertical"
										height-request={metrics.handleHeight}
										hexpand
										{@attach attachHandleDrag}
									>
										<box class="osk-handle-bar" halign="center" valign="center" vexpand can-target={false} />
									</box>
									{#each splitPair.left as row, rowIdx (rowIdx)}
										{@render keyRow(row, rowIdx, metrics.islandRowInnerWidth, 0)}
									{/each}
								</box>
							</box>

							<box class="osk-split-gap" hexpand can-target={false} />

							<box
								class="shell-surface-chrome blur-target blur-r-card osk-deck osk-island"
								width-request={metrics.islandWidth}
								height-request={metrics.deckHeight}
								orientation="vertical"
								valign="start"
								{@attach blurTarget('popover')}
							>
								<box
									class="osk-deck-inner"
									orientation="vertical"
									spacing={metrics.rowGap}
									margin-top={metrics.deckPadTop}
									margin-bottom={metrics.deckPadBottom}
									margin-left={metrics.deckPadX}
									margin-right={metrics.deckPadX}
								>
									<box
										class="osk-handle-zone"
										orientation="vertical"
										height-request={metrics.handleHeight}
										hexpand
										{@attach attachHandleDrag}
									>
										<box class="osk-handle-bar" halign="center" valign="center" vexpand can-target={false} />
									</box>
									{#each splitPair.right as row, rowIdx (rowIdx)}
										{@render keyRow(row, rowIdx, metrics.islandRowInnerWidth, 0)}
									{/each}
								</box>
							</box>
						</box>
					{:else}
						<box
							class="shell-surface-chrome blur-target blur-r-card osk-deck osk-deck-full"
							width-request={metrics.fullWidth}
							height-request={metrics.deckHeight}
							halign="center"
							valign="start"
							orientation="vertical"
							{@attach blurTarget('popover')}
						>
							<box
								class="osk-deck-inner"
								orientation="vertical"
								spacing={metrics.rowGap}
								margin-top={metrics.deckPadTop}
								margin-bottom={metrics.deckPadBottom}
								margin-left={metrics.deckPadX}
								margin-right={metrics.deckPadX}
							>
								<box
									class="osk-handle-zone"
									orientation="vertical"
									height-request={metrics.handleHeight}
									hexpand
									{@attach attachHandleDrag}
								>
									<box class="osk-handle-bar" halign="center" valign="center" vexpand can-target={false} />
								</box>
								{#each fullRows as row, rowIdx (rowIdx)}
									{@render keyRow(
										row,
										rowIdx,
										metrics.fullRowInnerWidth,
										rowInsetFor(rowIdx, row.length, metrics.fullRowInnerWidth)
									)}
								{/each}
							</box>
						</box>
					{/if}
				</box>
			</fixed>
		</box>
	</LayerSurface>
{/if}
