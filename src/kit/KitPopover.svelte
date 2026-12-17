<script module lang="ts">
	let nextPopoverSeq = 1;
</script>

<script lang="ts">
	/**
	 * Unified Popover Primitive (`src/kit/KitPopover.svelte`).
	 *
	 * - In `LayerSurface` (`mode: 'layer'` or default): uses native GTK4 `<popover>` (`xdg_popup`
	 *   via `zwlr_layer_surface_v1::get_popup`) with locked outer width, shadow-compensated
	 *   offsets, zero `.compositor-alpha` opacity issues, native `autohide` click-outside
	 *   dismissal, and `cascade-popdown` for nested `KitSelect`s.
	 * - In `PopoverHost` (`mode: 'window'`): renders inside `<overlay>` + `<fixed>` positioned
	 *   by `@floating-ui/core` with VSync fade animations.
	 */
	import { getContext, setContext, onDestroy, untrack, type Snippet } from 'svelte';
	import { listenCapturePress } from '#ui/gestures';
	import { isReducedMotion, onFrame } from '#ui/motion';
	import {
		anchorXdgPopover,
		canUnparentPopover,
		hasLiveNativeSurface,
		measureWidgetHeight,
		resolveXdgPopoverParent,
		setup,
		SignalScope,
		type UiAttachment
	} from '#ui/surface';
	import {
		computeAnchoredPosition,
		getMonitorWorkarea,
		measureNaturalSize,
		resolveTriggerRect,
		type AnchorPlacement,
		type Rect
	} from './anchoring.ts';
	import {
		PARENT_POPOVER_KEY,
		POPOVER_HOST_KEY,
		type ParentPopoverContext,
		type PopoverHostContext
	} from './popover-context.ts';

	let {
		open = $bindable(false),
		anchorWidget,
		placement = 'bottom',
		offsetPx = 12,
		crossOffsetPx = 0,
		padding = 14,
		namespace: _namespace = 'sauce-kit-popover',
		blur = true,
		blurRadius = 'popover',
		reduceMotion = false,
		scrollable = true,
		width,
		minWidth,
		maxWidth = 520,
		maxHeight = 580,
		highContrast = false,
		class: className = '',
		onOpenChange,
		children
	}: {
		open?: boolean;
		anchorWidget?: any;
		placement?: AnchorPlacement;
		offsetPx?: number;
		crossOffsetPx?: number;
		padding?: number;
		namespace?: string;
		blur?: boolean;
		blurRadius?: 0 | 8 | 10 | 12 | 13 | 14 | 16 | 18 | 20 | 22 | 24 | 28 | 'popover' | 'card' | 'modal';
		reduceMotion?: boolean;
		scrollable?: boolean;
		width?: number;
		minWidth?: number;
		maxWidth?: number;
		maxHeight?: number;
		destroyOnClose?: boolean;
		highContrast?: boolean;
		class?: string;
		onOpenChange?: (next: boolean) => void;
		children?: Snippet;
	} = $props();

	nextPopoverSeq += 1;
	const popoverId = `kit-pop-${nextPopoverSeq}`;
	const host = getContext<PopoverHostContext | undefined>(POPOVER_HOST_KEY);
	const parentPopover = getContext<ParentPopoverContext | undefined>(PARENT_POPOVER_KEY);

	const isWindowMode = $derived(host?.mode === 'window');
	const instantClass = $derived(reduceMotion || isReducedMotion());
	const xdgPosition = $derived<'top' | 'bottom' | 'left' | 'right'>(
		placement.startsWith('top')
			? 'top'
			: placement.startsWith('left')
				? 'left'
				: placement.startsWith('right')
					? 'right'
					: 'bottom'
	);
	const lockedInnerWidth = $derived(
		width !== undefined
			? Math.max(120, width - 30)
			: minWidth !== undefined
				? Math.max(120, minWidth - 30)
				: undefined
	);
	const blurRadiusClass = $derived(
		blurRadius === 0 ? 'no-blur' : `blur-r-${blurRadius}`
	);

	let xdgPopoverRef: any = null;
	let cardRef: any = null;
	let innerBoxRef: any = null;
	let currentRect: Rect | null = null;
	let isPortalMounted = false;
	let isPortalReady = false;
	let lastPortalPos: { x: number; y: number; width: number; height: number } = {
		x: 0,
		y: 0,
		width: untrack(() => width ?? minWidth ?? 300),
		height: 200
	};

	let presentationToken = 0;
	let openDelayTimer: ReturnType<typeof setTimeout> | null = null;
	let reposTimer: ReturnType<typeof setTimeout> | null = null;
	let closeFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	let stopFadeFrame: (() => void) | null = null;
	let isClosingAnim = false;
	let closedAtMs = 0;
	let lastPropMaxHeight = untrack(() => maxHeight);
	let clampedMaxHeight = $state<number>(lastPropMaxHeight);
	let scrolledMinHeight = $state<number>(-1);

	let unregisterHost: (() => void) | null = null;
	let unregisterParent: (() => void) | null = null;
	let winSurfaceScope: SignalScope | null = null;
	const childClosers = new Map<string, () => void>();

	setContext<ParentPopoverContext>(PARENT_POPOVER_KEY, {
		id: popoverId,
		getWindow: () =>
			isWindowMode
				? (cardRef?.get_root?.() ?? parentPopover?.getWindow() ?? host?.getRootWindow() ?? null)
				: (xdgPopoverRef ?? parentPopover?.getWindow() ?? host?.getRootWindow() ?? null),
		getRect: () => currentRect,
		registerChild(childId: string, close: () => void) {
			childClosers.set(childId, close);
			return () => {
				if (childClosers.get(childId) === close) {
					childClosers.delete(childId);
				}
			};
		}
	});

	export function wasRecentlyDismissed(windowMs = 180): boolean {
		return Date.now() - closedAtMs < windowMs;
	}

	function cancelTimers(): void {
		if (openDelayTimer !== null) {
			clearTimeout(openDelayTimer);
			openDelayTimer = null;
		}
		if (reposTimer !== null) {
			clearTimeout(reposTimer);
			reposTimer = null;
		}
		if (closeFallbackTimer !== null) {
			clearTimeout(closeFallbackTimer);
			closeFallbackTimer = null;
		}
	}

	function stopFade(): void {
		if (stopFadeFrame) {
			stopFadeFrame();
			stopFadeFrame = null;
		}
	}

	function disposeWinSurfaceScope(): void {
		if (winSurfaceScope) {
			winSurfaceScope.dispose();
			winSurfaceScope = null;
		}
	}

	function unregisterCoordinators(): void {
		if (unregisterHost) {
			unregisterHost();
			unregisterHost = null;
		}
		if (unregisterParent) {
			unregisterParent();
			unregisterParent = null;
		}
	}

	function registerCoordinators(): void {
		const parentId = parentPopover?.id ?? null;
		host?.notifyOpening(popoverId, parentId);
		if (host && !unregisterHost) {
			unregisterHost = host.registerPopover(
				popoverId,
				(immediate = false) => closeSelf(immediate),
				parentId
			);
		}
		if (parentPopover && !unregisterParent) {
			unregisterParent = parentPopover.registerChild(popoverId, () => closeSelf(true));
		}
	}

	function removePortalImmediate(): void {
		cancelTimers();
		stopFade();
		disposeWinSurfaceScope();
		isClosingAnim = false;
		isPortalReady = false;
		isPortalMounted = false;
		scrolledMinHeight = -1;
		currentRect = null;
		unregisterCoordinators();
		if (isWindowMode && host) {
			untrack(() => {
				host.removeWindowPortal?.(popoverId);
			});
		}
	}

	function cascadeCloseChildren(): void {
		for (const closeChild of Array.from(childClosers.values()).reverse()) {
			try {
				closeChild();
			} catch {
				// ignore
			}
		}
	}

	/**
	 * Parents native `Gtk.Popover` to the root window (or parent `Gtk.Popover` for nested menus)
	 * so sibling containers like `Gtk.Box` never allocate space for the popup or shift the trigger,
	 * while computing exact `pointing-to` bounds against that ancestor.
	 */
	function resolveXdgTargetParent(pop: any): any | null {
		const nestedHost = parentPopover?.getWindow?.();
		if (nestedHost && nestedHost !== pop) return nestedHost;
		const anchorRoot = resolveXdgPopoverParent(anchorWidget, pop);
		if (anchorRoot) return anchorRoot;
		const hostWin = host?.getRootWindow?.();
		if (hostWin && hostWin !== pop) return hostWin;
		return pop.get_parent?.() ?? null;
	}

	function syncXdgParentAndAnchoring(pop: any): void {
		const xOff = placement.startsWith('left')
			? Math.round(14 - offsetPx)
			: placement.startsWith('right')
				? Math.round(offsetPx - 14)
				: crossOffsetPx;
		const yOff = placement.startsWith('top')
			? Math.round(13 - offsetPx)
			: placement.startsWith('bottom')
				? Math.round(offsetPx - 13)
				: crossOffsetPx;
		anchorXdgPopover(pop, anchorWidget, {
			preferredParent: resolveXdgTargetParent(pop),
			offsetX: xOff,
			offsetY: yOff
		});
	}

	function attachXdgPopover(): UiAttachment {
		return setup((pop: any) => {
			xdgPopoverRef = pop;
			if (open) {
				queueMicrotask(() => {
					if (open && xdgPopoverRef === pop && !pop.in_destruction?.()) {
						registerCoordinators();
						syncXdgParentAndAnchoring(pop);
						const popParent = pop.get_parent?.();
						if (popParent && hasLiveNativeSurface(popParent)) pop.popup?.();
					}
				});
			}
			return () => {
				if (xdgPopoverRef === pop) xdgPopoverRef = null;
				unregisterCoordinators();
				try {
					if (!pop.in_destruction?.()) {
						if (pop.get_visible?.() && pop.get_parent?.()) {
							pop.popdown?.();
						}
						if (canUnparentPopover(pop)) pop.unparent?.();
					}
				} catch {
					// ignore
				}
			};
		});
	}

	function handleXdgClosed(): void {
		closedAtMs = Date.now();
		cascadeCloseChildren();
		unregisterCoordinators();
		if (open) {
			open = false;
			onOpenChange?.(false);
		}
	}

	function fadeInCard(): void {
		const card = cardRef;
		if (!card || card.in_destruction?.()) return;
		stopFade();
		isClosingAnim = false;
		if (instantClass || typeof card.add_tick_callback !== 'function') {
			card.set_opacity?.(1);
			return;
		}
		card.set_opacity?.(0.01);
		stopFadeFrame = onFrame(card, (_dt, elapsedSec) => {
			if (!open || isClosingAnim || card.in_destruction?.()) {
				stopFadeFrame = null;
				return false;
			}
			const t = Math.min(1, elapsedSec / 0.14);
			const easeOutCubic = 1 - Math.pow(1 - t, 3);
			card.set_opacity?.(0.01 + 0.99 * easeOutCubic);
			if (t >= 1) {
				stopFadeFrame = null;
				return false;
			}
			return true;
		});
	}

	function closeSelf(immediate = false): void {
		presentationToken++;
		cancelTimers();
		cascadeCloseChildren();
		closedAtMs = Date.now();
		if (open) {
			open = false;
			onOpenChange?.(false);
		}

		if (!isWindowMode) {
			unregisterCoordinators();
			const pop = xdgPopoverRef;
			if (pop && !pop.in_destruction?.() && pop.get_visible?.()) {
				try {
					pop.popdown?.();
				} catch {
					// ignore
				}
			}
			return;
		}

		const card = cardRef;
		if (
			immediate ||
			instantClass ||
			!isPortalMounted ||
			!card ||
			card.in_destruction?.() ||
			!card.get_mapped?.() ||
			typeof card.add_tick_callback !== 'function'
		) {
			removePortalImmediate();
			return;
		}

		if (isClosingAnim) return;
		isClosingAnim = true;
		stopFade();

		closeFallbackTimer = setTimeout(() => {
			closeFallbackTimer = null;
			if (!open) removePortalImmediate();
		}, 160);

		const startOp = Math.max(0.05, Math.min(1, Number(card.get_opacity?.() ?? 1) || 1));
		stopFadeFrame = onFrame(card, (_dt, elapsedSec) => {
			if (!isClosingAnim || open || card.in_destruction?.()) {
				stopFadeFrame = null;
				if (!open) removePortalImmediate();
				return false;
			}
			const t = Math.min(1, elapsedSec / 0.085);
			const easeInQuad = t * t;
			card.set_opacity?.(Math.max(0.01, startOp * (1 - easeInQuad)));
			if (t >= 1) {
				stopFadeFrame = null;
				isClosingAnim = false;
				if (!open) removePortalImmediate();
				return false;
			}
			return true;
		});
	}

	function measureInnerHeight(innerWidth: number): number | null {
		return measureWidgetHeight(innerBoxRef, innerWidth);
	}

	function bindCardLayoutObserver(card: any | null): void {
		disposeWinSurfaceScope();
		if (!card || !host || !isWindowMode) return;
		const scope = new SignalScope();
		winSurfaceScope = scope;

		const checkCardSize = () => {
			if (!open || !isPortalReady || !cardRef || cardRef.in_destruction?.()) return;
			if (scrollable && innerBoxRef) {
				const innerH = measureInnerHeight(Math.max(80, (currentRect?.width ?? width ?? 300) - 30));
				if (innerH !== null) {
					const targetInner = Math.max(40, Math.min(clampedMaxHeight, innerH));
					if (scrolledMinHeight > 0 && Math.abs(targetInner - scrolledMinHeight) > 2) {
						scheduleReposition();
						return;
					}
				}
			}
			const w = Math.round(Math.max(0, Number(cardRef.get_width?.() ?? 0)));
			const h = Math.round(Math.max(0, Number(cardRef.get_height?.() ?? 0)));
			if (
				w > 1 &&
				h > 1 &&
				(!currentRect || Math.abs(w - currentRect.width) > 1 || Math.abs(h - currentRect.height) > 1)
			) {
				scheduleReposition({ width: w, height: h });
			}
		};

		const attachSurface = () => {
			const rootWin = card.get_root?.();
			const surf = rootWin?.get_surface?.();
			if (!surf) return;
			scope.connect(surf, 'layout', checkCardSize);
		};

		if (card.get_realized?.()) {
			attachSurface();
		} else {
			scope.connect(card, 'realize', attachSurface);
		}
	}

	function syncPortalState(ready: boolean): void {
		if (!host || !isWindowMode || !open) return;
		isPortalMounted = true;
		isPortalReady = ready;

		const dismiss = () => closeSelf(false);
		untrack(() => {
			host.upsertWindowPortal?.({
				id: popoverId,
				parentId: parentPopover?.id ?? null,
				nested: Boolean(parentPopover),
				ready,
				x: lastPortalPos.x,
				y: lastPortalPos.y,
				width: width ?? minWidth,
				maxWidth,
				maxHeight: clampedMaxHeight,
				instant: instantClass,
				highContrast,
				content: portalContent,
				onDismiss: dismiss,
				onCardRef: (card) => {
					cardRef = card;
					bindCardLayoutObserver(card);
				}
			});
		});
	}

	function scheduleReposition(allocatedOverride?: { width: number; height: number }): void {
		if (!open || !host || !isWindowMode) return;
		if (reposTimer !== null) clearTimeout(reposTimer);
		reposTimer = setTimeout(() => {
			reposTimer = null;
			void computeAndCommitPosition(presentationToken, false, allocatedOverride);
		}, 16);
	}

	async function computeAndCommitPosition(
		token: number,
		playEntrance: boolean,
		allocatedOverride?: { width: number; height: number }
	): Promise<void> {
		if (!host || !isWindowMode || !open || token !== presentationToken) return;

		const rootWin = parentPopover?.getWindow() ?? host.getRootWindow();
		const workarea: Rect = rootWin
			? {
					x: 0,
					y: 0,
					width: Math.max(320, Number(rootWin.get_width?.() ?? 1080)),
					height: Math.max(240, Number(rootWin.get_height?.() ?? 760))
				}
			: getMonitorWorkarea().workarea;

		const refRect =
			(anchorWidget && rootWin
				? resolveTriggerRect(anchorWidget, rootWin, {
						layerMode: false,
						workarea
					})
				: null) ?? { x: Math.round(workarea.width / 2 - 40), y: 24, width: 80, height: 32 };

		let measuredW: number;
		let measuredH: number;
		if (allocatedOverride && allocatedOverride.width > 1 && allocatedOverride.height > 1) {
			measuredW = Math.round(allocatedOverride.width);
			measuredH = Math.round(allocatedOverride.height);
		} else {
			const natSize = measureNaturalSize(cardRef, {
				width: width ?? minWidth ?? 300,
				height: 220
			});
			measuredW = Math.max(width ?? 0, natSize.width);
			if (scrollable && innerBoxRef) {
				const innerH = measureInnerHeight(measuredW - 30);
				const desiredInnerH = innerH
					? Math.max(40, Math.min(clampedMaxHeight, innerH))
					: Math.max(40, natSize.height - 30);
				measuredH = desiredInnerH + 30;
			} else {
				measuredH = Math.max(40, natSize.height);
			}
		}

		const t0 = Date.now();
		const res = await computeAnchoredPosition({
			reference: refRect,
			floatingSize: { width: measuredW, height: measuredH },
			workarea,
			placement,
			offsetPx,
			crossOffsetPx,
			padding
		});

		if (!open || token !== presentationToken) return;

		if (res.maxHeight < measuredH) {
			clampedMaxHeight = Math.max(80, Math.min(maxHeight, res.maxHeight - 32));
		}
		if (scrollable) {
			scrolledMinHeight = Math.max(40, Math.min(clampedMaxHeight, res.height - 30));
		}

		lastPortalPos = {
			x: res.x,
			y: res.y,
			width: res.width,
			height: res.height
		};
		currentRect = { ...lastPortalPos };

		syncPortalState(true);

		host.reportTelemetry?.({
			id: popoverId,
			mode: host.mode,
			requestedPlacement: placement,
			result: res,
			durationMs: Math.max(0, Date.now() - t0),
			timestamp: Date.now()
		});

		if (playEntrance) {
			if (instantClass) {
				cardRef?.set_opacity?.(1);
			} else {
				fadeInCard();
			}
		}
	}

	function beginWindowOpen(): void {
		if (!host || !isWindowMode) return;
		const token = ++presentationToken;
		cancelTimers();
		stopFade();
		isClosingAnim = false;
		clampedMaxHeight = maxHeight;
		scrolledMinHeight = -1;

		registerCoordinators();

		isPortalReady = false;
		syncPortalState(false);

		openDelayTimer = setTimeout(() => {
			openDelayTimer = null;
			void computeAndCommitPosition(token, true);
		}, 0);
	}

	// Capture clicks on anchorWidget while open so clicking the trigger closes cleanly without reopening
	$effect(() => {
		const trigger = anchorWidget;
		const isOpen = open;
		if (!trigger || !isOpen) return;
		return listenCapturePress(
			trigger,
			() => {
				if (!open) return;
				closeSelf(true);
			},
			{ button: 1 }
		);
	});

	// React to external `open` changes and live theme/prop updates
	$effect(() => {
		const isOpen = open;
		void anchorWidget;
		void placement;
		void offsetPx;
		void crossOffsetPx;
		void blur;
		void blurRadius;
		void instantClass;
		void highContrast;
		void width;
		void minWidth;
		void isWindowMode;

		if (maxHeight !== lastPropMaxHeight) {
			lastPropMaxHeight = maxHeight;
			clampedMaxHeight = maxHeight;
		}

		if (!isWindowMode) {
			const pop = xdgPopoverRef;
			if (isOpen) {
				registerCoordinators();
				if (pop && !pop.in_destruction?.()) {
					syncXdgParentAndAnchoring(pop);
					const popParent = pop.get_parent?.();
					if (!pop.get_visible?.() && popParent && hasLiveNativeSurface(popParent)) {
						pop.popup?.();
					}
				}
			} else {
				if (pop && !pop.in_destruction?.() && pop.get_visible?.()) {
					pop.popdown?.();
				}
			}
			return;
		}

		if (isOpen) {
			if (!isPortalMounted || isClosingAnim) {
				beginWindowOpen();
			} else if (isPortalReady) {
				syncPortalState(true);
				if (instantClass) {
					stopFade();
					cardRef?.set_opacity?.(1);
				}
			}
		} else if (isPortalMounted && !isClosingAnim) {
			closeSelf(false);
		}
	});

	onDestroy(() => {
		presentationToken++;
		cascadeCloseChildren();
		removePortalImmediate();
	});
</script>

{#snippet portalContent()}
	<box
		orientation="vertical"
		spacing={0}
		class={className}
		hexpand={true}
		{@attach setup(() => {
			if (open && isWindowMode && isPortalReady) {
				scheduleReposition();
			}
		})}
	>
		{#if scrollable}
			<scrolledwindow
				hexpand={true}
				propagate-natural-width={width === undefined}
				propagate-natural-height={true}
				min-content-width={isWindowMode && width === undefined && minWidth !== undefined ? Math.max(1, minWidth - 32) : -1}
				max-content-width={width !== undefined ? -1 : Math.max(120, maxWidth - 32)}
				min-content-height={isWindowMode ? scrolledMinHeight : -1}
				max-content-height={isWindowMode ? clampedMaxHeight : maxHeight}
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
			>
				<box
					orientation="vertical"
					spacing={8}
					hexpand={true}
					class="kit-popover-inner"
					{@attach setup((w: any) => {
						innerBoxRef = w;
						return () => {
							if (innerBoxRef === w) innerBoxRef = null;
						};
					})}
				>
					{@render children?.()}
				</box>
			</scrolledwindow>
		{:else}
			<box
				orientation="vertical"
				spacing={8}
				hexpand={true}
				class="kit-popover-inner"
			>
				{@render children?.()}
			</box>
		{/if}
	</box>
{/snippet}

{#if !isWindowMode}
	<popover
		{@attach attachXdgPopover()}
		class="kit-popover {blurRadiusClass} {highContrast ? 'high-contrast' : ''} {className}"
		class:no-blur={!blur || blurRadius === 0}
		class:reduce-motion={instantClass}
		position={xdgPosition}
		has-arrow={false}
		autohide={true}
		cascade-popdown={true}
		onclosed={handleXdgClosed}
	>
		<box
			orientation="vertical"
			spacing={0}
			width-request={lockedInnerWidth}
			class="kit-xdg-popover-body"
		>
			{@render portalContent()}
		</box>
	</popover>
{/if}
