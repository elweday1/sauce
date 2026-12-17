<script module lang="ts">
	/** Module-level component cache so switching between bar pills never resets to a loading spinner. */
	const popoverComponentCache = new Map<string, any>();
	let prewarmScheduled = false;
</script>

<script lang="ts">
	/**
	 * Single Shared Native `Gtk.Popover` (`xdg_popup`) Host (`src/modules/bar/SharedPopoverHost.svelte`).
	 *
	 * Uses ONE native `Gtk.Popover` parented to the monitor's bar surface (`popover.set_parent(barHost)`):
	 * - Compositor (`xdg_positioner`) owns 100% of anchoring, flip, slide, and screen-edge clamping
	 *   across all 4 bar edges (`top`, `bottom`, `left`, `right`) — impossible to escape the screen.
	 * - Exact per-pill `pointing-to` rectangle computed via `anchor.compute_bounds(barHost)`.
	 * - Native Wayland `ext-background-effect-v1` blur via `wayland_blur.c` (`GTK_IS_POPOVER` +
	 *   `GdkFrameClock::paint` pre-commit hook).
	 * - Keeps LRU panel warm cache (`MAX_KEPT_PANELS`) and idle eviction (`idleUnmountMs`).
	 */
	import { untrack } from 'svelte';
	import { scheduleIdle } from '#sys/desktop';
	import { collectFocusableChildren, focusTrap } from '#ui/a11y';
	import {
		animatePopover,
		isReducedMotion,
		onFrame,
		scaleDuration
	} from '#ui/motion';
	import {
		canUnparentPopover,
		hasLiveNativeSurface,
		setPopoverPointingTo,
		setup,
		SignalScope
	} from '#ui/surface';
	import type { ActiveModuleHandle, ModuleContext } from '#host';
	import { MatIcon, ShellBoundary } from '#ui';
	import { barPopouts, type SharedPopoverHostController } from './bar-popouts.svelte.ts';
	import type { BarPosition, BarSection } from './bar-state.svelte.ts';

	let {
		ctx,
		monitorKey,
		monitorConnector = null,
		monitorWidth = 1920,
		monitorHeight = 1080,
		barPosition = 'top',
		barModuleIds = [],
		idleUnmountMs = 30_000,
		getHostWidget,
		getAnchorWidget,
		getSectionForModule,
		onOpenChange
	}: {
		ctx: ModuleContext<Record<string, unknown>> | null;
		monitor?: any;
		monitorKey: string;
		monitorConnector?: string | null;
		monitorWidth?: number;
		monitorHeight?: number;
		barPosition?: BarPosition;
		barModuleIds?: readonly string[];
		idleUnmountMs?: number;
		getHostWidget?: () => any;
		getAnchorWidget?: (submoduleId: string) => any;
		getSectionForModule?: (submoduleId: string) => BarSection | null;
		onOpenChange?: (open: boolean) => void;
	} = $props();

	interface KeptPanel {
		id: string;
		comp: any;
		label: string;
		lastUsed: number;
	}

	const MAX_KEPT_PANELS = 5;
	const PREMOUNT_PRIORITY_IDS = ['control-center', 'notifications'];
	const LOADING_STACK_NAME = '__loading';

	function isKeptPriority(id: string): boolean {
		return PREMOUNT_PRIORITY_IDS.includes(id);
	}

	let isOpen = $state(false);
	let mountedPanelId = $state<string | null>(null);
	/** Panel ID whose `active` prop is enabled (deferred past frame 1 so `active` effects never stall `animatePopover`). */
	let activePanelId = $state<string | null>(null);
	let activeSubpage = $state<string | null>(null);
	let openSeq = $state(0);
	let keptPanels = $state<KeptPanel[]>([]);
	let loadedComp = $state.raw<any>(null);
	let loadError = $state<string | null>(null);
	let lruClock = 0;

	let popoverWidget: any = null;
	let stackWidget: any = null;
	let pendingAnchorWidget: any = null;
	let pendingStackTarget: { name: string; crossfade: boolean } | null = null;
	let loadSeq = 0;
	let idleTimerId: ReturnType<typeof setTimeout> | null = null;
	let frameDeferCancel: (() => void) | null = null;
	let programmaticClose = false;
	let lastAutohideClosedId: string | null = null;
	let lastAutohideClosedAt = 0;

	function resolveHandle(submoduleId: string): ActiveModuleHandle | undefined {
		if (!ctx) return undefined;
		return (
			ctx.getChildModule(submoduleId) ??
			ctx.getActiveModules().find((m) => m.id === submoduleId)
		);
	}

	const activeHandle = $derived(mountedPanelId ? resolveHandle(mountedPanelId) : undefined);
	const panelLabel = $derived(activeHandle?.def.meta?.label ?? mountedPanelId ?? 'Panel');
	const popoverPos = $derived(
		barPosition === 'bottom'
			? 'top'
			: barPosition === 'left'
				? 'right'
				: barPosition === 'right'
					? 'left'
					: 'bottom'
	);

	function upsertKeptPanel(id: string, comp: any): void {
		const handle = resolveHandle(id);
		const label = handle?.def.meta?.label ?? id;
		const nowTick = ++lruClock;
		const existingIdx = keptPanels.findIndex((p) => p.id === id);
		if (existingIdx >= 0) {
			const existing = keptPanels[existingIdx];
			if (existing.comp === comp && existing.label === label) {
				existing.lastUsed = nowTick;
				return;
			}
			const next = [...keptPanels];
			next[existingIdx] = { id, comp, label, lastUsed: nowTick };
			keptPanels = next;
			return;
		}
		const next = [...keptPanels, { id, comp, label, lastUsed: nowTick }];
		if (next.length > MAX_KEPT_PANELS) {
			let evictIdx = -1;
			let oldest = Infinity;
			for (let i = 0; i < next.length; i++) {
				if (next[i].id === id || next[i].id === mountedPanelId) continue;
				if (isKeptPriority(next[i].id)) continue;
				if (next[i].lastUsed < oldest) {
					oldest = next[i].lastUsed;
					evictIdx = i;
				}
			}
			if (evictIdx < 0) {
				for (let i = 0; i < next.length; i++) {
					if (next[i].id === id || next[i].id === mountedPanelId) continue;
					if (next[i].lastUsed < oldest) {
						oldest = next[i].lastUsed;
						evictIdx = i;
					}
				}
			}
			if (evictIdx >= 0) next.splice(evictIdx, 1);
		}
		keptPanels = next;
	}

	function clearIdleTimer(): void {
		if (idleTimerId === null) return;
		clearTimeout(idleTimerId);
		idleTimerId = null;
	}

	function resolveDefaultSection(submoduleId: string): BarSection {
		const metaSection = resolveHandle(submoduleId)?.def.meta?.defaultSection;
		if (metaSection === 'start' || metaSection === 'center' || metaSection === 'end') {
			return metaSection;
		}
		return 'center';
	}

	function resolveAnchorFor(submoduleId: string, explicitAnchor?: any): any {
		if (explicitAnchor) return explicitAnchor;
		const direct = getAnchorWidget?.(submoduleId);
		if (direct) return direct;
		const meta = resolveHandle(submoduleId)?.def.meta as Record<string, unknown> | undefined;
		const fallbackAnchorId =
			typeof meta?.anchorModuleId === 'string' && meta.anchorModuleId.trim()
				? meta.anchorModuleId.trim()
				: null;
		if (fallbackAnchorId) {
			const fallbackAnchor = getAnchorWidget?.(fallbackAnchorId);
			if (fallbackAnchor) return fallbackAnchor;
		}
		const targetSection = meta?.defaultSection;
		if (targetSection && ctx) {
			for (const mod of ctx.getActiveModules()) {
				if (mod.id === submoduleId) continue;
				if (mod.def.meta?.defaultSection === targetSection) {
					const siblingAnchor = getAnchorWidget?.(mod.id);
					if (siblingAnchor) return siblingAnchor;
				}
			}
		}
		return null;
	}

	function ensureParented(): any {
		const host = getHostWidget?.();
		if (!popoverWidget || !host) return null;
		try {
			const curParent = popoverWidget.get_parent?.();
			if (curParent !== host) {
				if (typeof host.get_realized === 'function' && host.get_realized() && !hasLiveNativeSurface(host)) {
					return null;
				}
				if (curParent) {
					if (!canUnparentPopover(popoverWidget)) return null;
					popoverWidget.unparent?.();
				}
				popoverWidget.set_parent?.(host);
			}
		} catch {
			// ignore
		}
		return host;
	}

	// Gtk.PositionType: LEFT=0, RIGHT=1, TOP=2, BOTTOM=3
	const POPOVER_POSITION_TYPE: Record<BarPosition, number> = {
		right: 0,
		left: 1,
		bottom: 2,
		top: 3
	};
	// Gtk.StackTransitionType: NONE=0, CROSSFADE=1
	const STACK_TRANSITION_NONE = 0;
	const STACK_TRANSITION_CROSSFADE = 1;

	function applyPopoverAnchor(submoduleId: string): void {
		const host = ensureParented();
		if (!popoverWidget || !host) return;

		// 1. Set edge position + crisp 8px gap off the bar
		try {
			popoverWidget.set_position?.(POPOVER_POSITION_TYPE[barPosition] ?? 3);
			popoverWidget.set_has_arrow?.(false);
			if (barPosition === 'top') popoverWidget.set_offset?.(0, 8);
			else if (barPosition === 'bottom') popoverWidget.set_offset?.(0, -8);
			else if (barPosition === 'left') popoverWidget.set_offset?.(8, 0);
			else popoverWidget.set_offset?.(-8, 0);
		} catch {
			// ignore
		}

		// 2. Exact pill pointing-to rectangle in barHost coordinates (xdg_positioner clamps to monitor!)
		const anchor = resolveAnchorFor(submoduleId, pendingAnchorWidget);
		const hostW = Math.max(1, Number(host.get_width?.() || 0));
		const hostH = Math.max(1, Number(host.get_height?.() || 0));
		let rx = Math.round(hostW * 0.5 - 24);
		let ry = Math.round(hostH * 0.5 - 16);
		let rw = 48;
		let rh = 32;
		let gotAnchor = false;

		if (anchor && typeof anchor.compute_bounds === 'function') {
			try {
				const res = anchor.compute_bounds(host);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const bounds = Array.isArray(res) ? res[1] : null;
				if (ok && bounds) {
					const bx = Number(bounds.origin?.x ?? bounds.get_x?.() ?? 0);
					const by = Number(bounds.origin?.y ?? bounds.get_y?.() ?? 0);
					const bw = Number(bounds.size?.width ?? bounds.get_width?.() ?? 0);
					const bh = Number(bounds.size?.height ?? bounds.get_height?.() ?? 0);
					if (bw > 0 && bh > 0) {
						rx = Math.round(bx);
						ry = Math.round(by);
						rw = Math.round(bw);
						rh = Math.round(bh);
						gotAnchor = true;
					}
				}
			} catch {
				// fallback to section
			}
		}

		if (!gotAnchor) {
			const section = getSectionForModule?.(submoduleId) ?? resolveDefaultSection(submoduleId);
			const isVert = barPosition === 'left' || barPosition === 'right';
			if (isVert) {
				rx = 0;
				rw = hostW;
				ry = section === 'start' ? 12 : section === 'end' ? Math.max(0, hostH - 44) : Math.round(hostH * 0.5 - 16);
				rh = 32;
			} else {
				ry = 0;
				rh = hostH;
				rx = section === 'start' ? 12 : section === 'end' ? Math.max(0, hostW - 60) : Math.round(hostW * 0.5 - 24);
				rw = 48;
			}
		}

		setPopoverPointingTo(popoverWidget, {
			x: Math.max(0, Math.min(Math.max(0, hostW - 1), rx)),
			y: Math.max(0, Math.min(Math.max(0, hostH - 1), ry)),
			width: Math.max(1, rw),
			height: Math.max(1, rh)
		});
	}

	function clearFrameDefer(): void {
		if (!frameDeferCancel) return;
		const cancel = frameDeferCancel;
		frameDeferCancel = null;
		try {
			cancel();
		} catch {
			// ignore
		}
	}

	/**
	 * Schedules `fn` AFTER GTK paints Frame 1 of `animatePopover`, using `onFrame`
	 * + `scheduleIdle` (or 16ms fallback) so heavy panel mount /
	 * `active` effects never starve the ~185ms entrance spring.
	 */
	function scheduleAfterFirstFrame(targetSeq: number, fn: () => void): void {
		clearFrameDefer();
		if (isReducedMotion()) {
			fn();
			return;
		}
		let cancelled = false;
		let stopFrame: (() => void) | null = null;
		let cancelIdle: (() => void) | null = null;
		let jsTimerId: ReturnType<typeof setTimeout> | null = null;

		const run = () => {
			if (cancelled || openSeq !== targetSeq || !isOpen) return;
			frameDeferCancel = null;
			fn();
		};

		const queueIdle = () => {
			if (cancelled || openSeq !== targetSeq || !isOpen) return;
			cancelIdle = scheduleIdle(() => {
				cancelIdle = null;
				run();
			});
		};

		const pop = popoverWidget;
		const popAllocated =
			pop &&
			typeof pop.add_tick_callback === 'function' &&
			pop.get_mapped?.() &&
			(typeof pop.get_width !== 'function' || pop.get_width() > 0) &&
			(typeof pop.get_height !== 'function' || pop.get_height() > 0);
		if (popAllocated) {
			stopFrame = onFrame(pop, () => {
				stopFrame = null;
				queueIdle();
				return false;
			});
		} else {
			jsTimerId = setTimeout(() => {
				jsTimerId = null;
				run();
			}, 16);
		}

		frameDeferCancel = () => {
			cancelled = true;
			if (stopFrame) {
				try {
					stopFrame();
				} catch {
					// ignore
				}
				stopFrame = null;
			}
			if (cancelIdle) {
				try {
					cancelIdle();
				} catch {
					// ignore
				}
				cancelIdle = null;
			}
			if (jsTimerId !== null) {
				clearTimeout(jsTimerId);
				jsTimerId = null;
			}
		};
	}

	function syncStackChild(childName: string, crossfade: boolean): void {
		pendingStackTarget = { name: childName, crossfade };
		if (!stackWidget || typeof stackWidget.set_visible_child_name !== 'function') return;
		const applyVisible = () => {
			const trans =
				crossfade && !isReducedMotion()
					? STACK_TRANSITION_CROSSFADE
					: STACK_TRANSITION_NONE;
			if (typeof stackWidget.set_visible_child_full === 'function') {
				stackWidget.set_visible_child_full(childName, trans);
			} else {
				stackWidget.set_visible_child_name(childName);
			}
		};
		try {
			if (
				typeof stackWidget.get_child_by_name === 'function' &&
				!stackWidget.get_child_by_name(childName)
			) {
				// Child was just added to `keptPanels` and Svelte hasn't flushed it into GtkStack yet;
				// wait one microtask so GTK never emits "Child name '...' not found in GtkStack".
				const targetSeq = openSeq;
				queueMicrotask(() => {
					if (openSeq !== targetSeq || !isOpen || !stackWidget) return;
					try {
						if (
							typeof stackWidget.get_child_by_name !== 'function' ||
							stackWidget.get_child_by_name(childName)
						) {
							applyVisible();
						}
					} catch {
						// ignore
					}
				});
				return;
			}
			applyVisible();
		} catch {
			// ignore
		}
	}

	function presentPopover(
		submoduleId: string,
		wasAlreadyOpen: boolean,
		stackChildName = submoduleId
	): void {
		pendingStackTarget = { name: stackChildName, crossfade: wasAlreadyOpen };
		if (!popoverWidget) return;

		syncStackChild(stackChildName, wasAlreadyOpen);

		applyPopoverAnchor(submoduleId);

		try {
			if (wasAlreadyOpen && popoverWidget.get_visible?.()) {
				popoverWidget.present?.();
			} else if (hasLiveNativeSurface(popoverWidget.get_parent?.())) {
				popoverWidget.popup?.();
			}
		} catch {
			// ignore
		}
	}

	function unmountPanelSubtree(): void {
		clearIdleTimer();
		clearFrameDefer();
		if (isOpen) return;
		const evictedCount = keptPanels.length;
		const nextKept = keptPanels.filter((p) => isKeptPriority(p.id));
		const evicted = nextKept.length < evictedCount;
		if (evicted) {
			keptPanels = nextKept;
		}
		if (mountedPanelId && !nextKept.some((p) => p.id === mountedPanelId)) {
			mountedPanelId = null;
			loadedComp = null;
		}
		activePanelId = null;
		activeSubpage = null;
		loadError = null;
		pendingAnchorWidget = null;
		pendingStackTarget = null;
		if (evicted) {
			try {
				ctx?.emit?.('host:memory-trim', { source: 'bar-popover-idle' });
			} catch {
				// ignore emit failure
			}
		}
	}

	function scheduleIdleUnmount(): void {
		clearIdleTimer();
		const delay = Math.max(0, Math.round(idleUnmountMs));
		if (delay === 0) {
			unmountPanelSubtree();
			return;
		}
		idleTimerId = setTimeout(() => {
			idleTimerId = null;
			unmountPanelSubtree();
		}, delay);
	}

	function focusFirstInPopover(): void {
		if (!isOpen || !popoverWidget) return;
		const items = collectFocusableChildren(popoverWidget);
		if (items.length > 0) {
			try {
				items[0].grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	/** Mounts a cold panel component after Frame 1, crossfades `<stack>` to it, then activates it. */
	function hydrateColdPanel(
		submoduleId: string,
		comp: any,
		targetSeq: number,
		focusOnReveal: boolean
	): void {
		scheduleAfterFirstFrame(targetSeq, () => {
			if (openSeq !== targetSeq || !isOpen) return;
			upsertKeptPanel(submoduleId, comp);
			loadedComp = comp;
			loadError = null;
			queueMicrotask(() => {
				if (openSeq !== targetSeq || !isOpen) return;
				syncStackChild(submoduleId, true);
				applyPopoverAnchor(submoduleId);
				try {
					if (popoverWidget?.get_visible?.()) popoverWidget.present?.();
				} catch {
					// ignore
				}
				activePanelId = submoduleId;
				if (focusOnReveal) queueMicrotask(focusFirstInPopover);
			});
		});
	}

	function open(submoduleId: string, subpage?: string | null, anchorWidget?: any): boolean {
		const handle = resolveHandle(submoduleId);
		const loader = handle?.surfaces?.detail ?? handle?.surfaces?.panel;
		if (!loader) return false;

		clearIdleTimer();
		clearFrameDefer();
		const nextSub = subpage ?? null;
		const wasAlreadyOpen = isOpen && Boolean(popoverWidget?.get_visible?.());
		const wasInKept = keptPanels.some((p) => p.id === submoduleId);

		pendingAnchorWidget = anchorWidget ?? null;
		const targetSeq = ++openSeq;

		const cachedComp = popoverComponentCache.get(submoduleId);
		const alreadyLoaded =
			Boolean(cachedComp) || (mountedPanelId === submoduleId && Boolean(loadedComp));

		if (alreadyLoaded) {
			const comp = cachedComp ?? loadedComp;
			mountedPanelId = submoduleId;
			activeSubpage = nextSub;
			isOpen = true;
			onOpenChange?.(true);
			barPopouts.notifyState(monitorKey, submoduleId, nextSub);
			loadSeq += 1;
			if (comp) loadedComp = comp;
			loadError = null;

			if (wasInKept || isReducedMotion()) {
				// Warm LRU panel: already mounted in GtkStack — present immediately with zero frame-1 resize!
				if (comp) upsertKeptPanel(submoduleId, comp);
				if (!wasAlreadyOpen) activePanelId = null;
				presentPopover(submoduleId, wasAlreadyOpen);
				if (wasAlreadyOpen || isReducedMotion()) {
					activePanelId = submoduleId;
					if (!wasAlreadyOpen) queueMicrotask(focusFirstInPopover);
				} else {
					scheduleAfterFirstFrame(targetSeq, () => {
						activePanelId = submoduleId;
						focusFirstInPopover();
					});
				}
			} else {
				// Synchronously cached component: mount directly into GtkStack without flashing LOADING_STACK_NAME!
				if (comp) upsertKeptPanel(submoduleId, comp);
				if (!wasAlreadyOpen) activePanelId = null;
				queueMicrotask(() => {
					if (openSeq !== targetSeq || !isOpen) return;
					presentPopover(submoduleId, wasAlreadyOpen);
					if (wasAlreadyOpen || isReducedMotion()) {
						activePanelId = submoduleId;
						if (!wasAlreadyOpen) queueMicrotask(focusFirstInPopover);
					} else {
						scheduleAfterFirstFrame(targetSeq, () => {
							activePanelId = submoduleId;
							focusFirstInPopover();
						});
					}
				});
			}
			return true;
		}

		const seq = ++loadSeq;
		loadError = null;
		mountedPanelId = submoduleId;
		activeSubpage = nextSub;
		activePanelId = null;
		isOpen = true;
		onOpenChange?.(true);
		barPopouts.notifyState(monitorKey, submoduleId, nextSub);

		// Kick off popover reveal immediately on cold async load so the UI responds on frame 0
		if (!wasAlreadyOpen) {
			presentPopover(submoduleId, false, LOADING_STACK_NAME);
		} else {
			syncStackChild(LOADING_STACK_NAME, true);
			applyPopoverAnchor(submoduleId);
		}

		void Promise.resolve()
			.then(() => loader())
			.then((mod) => {
				if (seq !== loadSeq || openSeq !== targetSeq || !isOpen) return;
				const comp = mod?.default ?? mod;
				if (!comp) {
					mountedPanelId = submoduleId;
					activeSubpage = nextSub;
					loadError = `Module "${submoduleId}" panel surface did not export a component.`;
					loadedComp = null;
					applyPopoverAnchor(submoduleId);
				} else {
					popoverComponentCache.set(submoduleId, comp);
					mountedPanelId = submoduleId;
					activeSubpage = nextSub;
					loadError = null;
					if (isReducedMotion()) {
						upsertKeptPanel(submoduleId, comp);
						loadedComp = comp;
						syncStackChild(submoduleId, false);
						applyPopoverAnchor(submoduleId);
						activePanelId = submoduleId;
						if (!wasAlreadyOpen) queueMicrotask(focusFirstInPopover);
					} else {
						hydrateColdPanel(submoduleId, comp, targetSeq, !wasAlreadyOpen);
					}
				}
			})
			.catch((err) => {
				if (seq !== loadSeq || openSeq !== targetSeq || !isOpen) return;
				mountedPanelId = submoduleId;
				activeSubpage = nextSub;
				loadError = err instanceof Error ? err.message : String(err);
				loadedComp = null;
				applyPopoverAnchor(submoduleId);
			});
		return true;
	}

	function close(immediateUnmount = false): void {
		const wasOpen = isOpen;
		clearFrameDefer();
		isOpen = false;
		activePanelId = null;
		onOpenChange?.(false);
		barPopouts.notifyState(monitorKey, null);

		if (popoverWidget?.get_visible?.()) {
			programmaticClose = true;
			try {
				popoverWidget.popdown?.();
			} catch {
				// ignore
			}
			programmaticClose = false;
		}

		if (immediateUnmount) unmountPanelSubtree();
		else if (wasOpen || mountedPanelId) scheduleIdleUnmount();
	}

	const hostController: SharedPopoverHostController = {
		open,
		close,
		isOpen: () => isOpen,
		getActiveId: () => (isOpen ? mountedPanelId : null),
		getActiveSubpage: () => (isOpen ? activeSubpage : null),
		wasRecentlyAutohideClosed: (id: string, windowMs = 260) => {
			const matched =
				lastAutohideClosedId === id && Date.now() - lastAutohideClosedAt <= windowMs;
			if (matched) lastAutohideClosedId = null;
			return matched;
		}
	};

	$effect(() => {
		const key = monitorKey;
		const unregister = barPopouts.registerHost(key, hostController);
		return () => {
			clearIdleTimer();
			clearFrameDefer();
			unregister();
		};
	});

	const attachPopover = setup((pop: any) => {
		popoverWidget = pop;
		const scope = new SignalScope();

		pop.set_has_arrow?.(false);
		pop.set_autohide?.(true);
		ensureParented();

		scope.connect(pop, 'closed', () => {
			if (programmaticClose) return;
			if (isOpen) {
				lastAutohideClosedId = mountedPanelId;
				lastAutohideClosedAt = Date.now();
				clearFrameDefer();
				isOpen = false;
				activePanelId = null;
				onOpenChange?.(false);
				barPopouts.notifyState(monitorKey, null);
				scheduleIdleUnmount();
			}
		});

		if (isOpen && mountedPanelId) {
			presentPopover(mountedPanelId, false, pendingStackTarget?.name ?? mountedPanelId);
		}

		return () => {
			scope.dispose();
			try {
				if (canUnparentPopover(pop)) pop.unparent?.();
			} catch {
				// ignore
			}
			if (popoverWidget === pop) popoverWidget = null;
		};
	});

	const attachStack = setup((w: any) => {
		stackWidget = w;
		if (pendingStackTarget) {
			syncStackChild(pendingStackTarget.name, pendingStackTarget.crossfade);
		}
		return () => {
			if (stackWidget === w) stackWidget = null;
		};
	});

	// Re-anchor cleanly if barPosition changes while open
	$effect(() => {
		void barPosition;
		if (isOpen && mountedPanelId && popoverWidget) {
			applyPopoverAnchor(mountedPanelId);
			try {
				if (popoverWidget.get_visible?.()) popoverWidget.present?.();
			} catch {
				// ignore
			}
		}
	});

	// Gently pre-warm JS module chunks at post-boot idle (`popoverComponentCache` hit => instant open
	// with ZERO "Loading …" spinner) while premounting only `PREMOUNT_PRIORITY_IDS` (`<= 2`) subtrees.
	$effect(() => {
		const activeCtx = ctx;
		if (!activeCtx || prewarmScheduled) return;
		prewarmScheduled = true;
		const allPanelMods = activeCtx
			.getActiveModules()
			.filter((m) => typeof (m.surfaces?.detail ?? m.surfaces?.panel) === 'function');
		const currentBarIds = untrack(() => [...barModuleIds]);
		const orderedPriority = [
			...PREMOUNT_PRIORITY_IDS,
			...currentBarIds.filter((id) => !PREMOUNT_PRIORITY_IDS.includes(id))
		];
		const priorityMods = orderedPriority
			.map((id) => allPanelMods.find((m) => m.id === id))
			.filter((m): m is ActiveModuleHandle => Boolean(m));
		const restMods = allPanelMods.filter((m) => !orderedPriority.includes(m.id));
		const candidates = [...priorityMods, ...restMods];
		if (candidates.length === 0) return;

		let idx = 0;
		let cancelled = false;
		let timerId: ReturnType<typeof setTimeout> | null = null;

		const scheduleNext = (delayMs: number) => {
			if (cancelled || idx >= candidates.length) return;
			timerId = setTimeout(() => {
				timerId = null;
				step();
			}, delayMs);
		};

		const step = () => {
			if (cancelled || idx >= candidates.length) return;
			const modHandle = candidates[idx++];
			const shouldPremount = isKeptPriority(modHandle.id) && keptPanels.length < MAX_KEPT_PANELS;
			const cached = popoverComponentCache.get(modHandle.id);
			if (cached) {
				if (shouldPremount && !isOpen) upsertKeptPanel(modHandle.id, cached);
				scheduleNext(shouldPremount ? 220 : 60);
				return;
			}
			void Promise.resolve()
				.then(() => (modHandle.surfaces?.detail ?? modHandle.surfaces?.panel)?.())
				.then((mod) => {
					if (cancelled) return;
					const comp = mod?.default ?? mod;
					if (comp) {
						popoverComponentCache.set(modHandle.id, comp);
						if (shouldPremount && !isOpen) upsertKeptPanel(modHandle.id, comp);
					}
				})
				.catch(() => {})
				.finally(() => {
					scheduleNext(shouldPremount ? 260 : 80);
				});
		};

		scheduleNext(900);

		return () => {
			cancelled = true;
			if (idx < candidates.length) {
				prewarmScheduled = false;
			}
			if (timerId !== null) {
				clearTimeout(timerId);
				timerId = null;
			}
		};
	});

	$effect(() => {
		const activeCtx = ctx;
		if (!activeCtx) return;
		return activeCtx.on('host:module-reloaded', (ev: any) => {
			const id =
				typeof ev?.id === 'string'
					? ev.id
					: typeof ev?.moduleId === 'string'
						? ev.moduleId
						: '';
			if (!id) return;
			popoverComponentCache.delete(id);
			if (keptPanels.some((p) => p.id === id)) {
				keptPanels = keptPanels.filter((p) => p.id !== id);
			}
			if (mountedPanelId === id) {
				loadedComp = null;
				if (isOpen) {
					open(id, activeSubpage ?? undefined);
				} else {
					mountedPanelId = null;
					activePanelId = null;
				}
			}
		});
	});
	const attachSharedPopoverAnim = animatePopover({ openDurationMs: 180, closeDurationMs: 115 });
	const attachPopoverFocusTrap = focusTrap({
		autoFocus: true,
		restoreFocus: true,
		active: () => isOpen,
		onEscape: () => close()
	});
</script>

{#if mountedPanelId || keptPanels.length > 0}
	<popover
		{@attach attachSharedPopoverAnim}
		{@attach attachPopover}
		{@attach attachPopoverFocusTrap}
		class={[
			'shell-popover',
			'bar-shared-popover',
			'blur-r-popover',
			mountedPanelId ? `${mountedPanelId}-popover` : ''
		]}
		position={popoverPos}
		has-arrow={false}
		autohide={true}
		aria-label={panelLabel}
	>
		<box class="bar-shared-popover-body" orientation="vertical" spacing={0}>
			{#if loadError}
				<box class="shell-card compact" orientation="vertical" spacing={8}>
					<box spacing={8} valign="center">
						<MatIcon name="error" size={18} class="shell-danger-icon" />
						<label xalign={0} class="shell-pop-title">{panelLabel} failed to load</label>
					</box>
					<label xalign={0} class="shell-pop-sub" wrap max-width-chars={38}>{loadError}</label>
					<button
						class="shell-btn ghost"
						halign="end"
						focusable
						aria-label="Close panel"
						onclick={() => close(true)}
					>
						Close
					</button>
				</box>
			{:else}
				<stack
					{@attach attachStack}
					hhomogeneous={false}
					vhomogeneous={false}
					interpolate-size={!isReducedMotion()}
					transition-type="none"
					transition-duration={scaleDuration(180)}
				>
					<box
						stack-name={LOADING_STACK_NAME}
						class="bar-popover-loading"
						orientation="horizontal"
						spacing={10}
						halign="center"
						valign="center"
					>
						<spinner spinning={isOpen && activePanelId === null} />
						<label class="shell-pop-sub">Loading {panelLabel}…</label>
					</box>
					{#each keptPanels as entry (entry.id)}
						{@const entryHandle = resolveHandle(entry.id)}
						<box stack-name={entry.id} orientation="vertical" spacing={0}>
							<ShellBoundary
								name={entry.label}
								variant="card"
								onerror={(err) => entryHandle?.ctx?.reportFault?.(err, 'render')}
							>
								{@const PanelComp = entry.comp}
								<PanelComp
									{ctx}
									config={entryHandle?.config ?? {}}
									presentation="popover"
									active={isOpen && activePanelId === entry.id}
									subpage={mountedPanelId === entry.id ? activeSubpage : null}
									{monitorConnector}
									{monitorKey}
									{monitorWidth}
									{monitorHeight}
									onClose={() => close()}
									onclose={() => close()}
								/>
							</ShellBoundary>
						</box>
					{/each}
				</stack>
			{/if}
		</box>
	</popover>
{/if}
