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
	import {
		animatePopover,
		collectFocusableChildren,
		focusTrap,
		getGI,
		isReducedMotion,
		scaleDuration,
		setup,
		SignalScope
	} from '#gtk';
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

	const MAX_KEPT_PANELS = 6;
	const PREMOUNT_PRIORITY_IDS = ['control-center', 'dash', 'notifications', 'media'];

	let isOpen = $state(false);
	let mountedPanelId = $state<string | null>(null);
	let activeSubpage = $state<string | null>(null);
	let openSeq = $state(0);
	let keptPanels = $state<KeptPanel[]>([]);
	let loadedComp = $state.raw<any>(null);
	let loadError = $state<string | null>(null);
	let lruClock = 0;

	let popoverWidget: any = null;
	let stackWidget: any = null;
	let pendingAnchorWidget: any = null;
	let loadSeq = 0;
	let idleTimerId: number | ReturnType<typeof setTimeout> | null = null;
	let idleTimerIsGlib = false;
	let programmaticClose = false;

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
				if (next[i].lastUsed < oldest) {
					oldest = next[i].lastUsed;
					evictIdx = i;
				}
			}
			if (evictIdx >= 0) next.splice(evictIdx, 1);
		}
		keptPanels = next;
	}

	function clearIdleTimer(): void {
		if (idleTimerId === null) return;
		try {
			if (idleTimerIsGlib) {
				getGI('GLib', '2.0')?.source_remove?.(idleTimerId as number);
			} else {
				clearTimeout(idleTimerId as ReturnType<typeof setTimeout>);
			}
		} catch {
			// ignore
		}
		idleTimerId = null;
		idleTimerIsGlib = false;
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
				if (curParent) popoverWidget.unparent?.();
				popoverWidget.set_parent?.(host);
			}
		} catch {
			// ignore
		}
		return host;
	}

	function applyPopoverAnchor(submoduleId: string): void {
		const host = ensureParented();
		if (!popoverWidget || !host) return;

		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');

		// 1. Set edge position + crisp 8px gap off the bar
		try {
			const posType =
				barPosition === 'bottom'
					? (Gtk?.PositionType?.TOP ?? 2)
					: barPosition === 'left'
						? (Gtk?.PositionType?.RIGHT ?? 1)
						: barPosition === 'right'
							? (Gtk?.PositionType?.LEFT ?? 0)
							: (Gtk?.PositionType?.BOTTOM ?? 3);
			popoverWidget.set_position?.(posType);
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

		if (Gdk?.Rectangle && typeof popoverWidget.set_pointing_to === 'function') {
			try {
				const rect = new Gdk.Rectangle({
					x: Math.max(0, Math.min(Math.max(0, hostW - 1), rx)),
					y: Math.max(0, Math.min(Math.max(0, hostH - 1), ry)),
					width: Math.max(1, rw),
					height: Math.max(1, rh)
				});
				popoverWidget.set_pointing_to(rect);
			} catch {
				// ignore
			}
		}
	}

	function syncStackChild(submoduleId: string, crossfade: boolean): void {
		if (!stackWidget || typeof stackWidget.set_visible_child_name !== 'function') return;
		const applyVisible = () => {
			const Gtk = getGI('Gtk', '4.0');
			const trans =
				crossfade && !isReducedMotion()
					? (Gtk?.StackTransitionType?.CROSSFADE ?? 1)
					: (Gtk?.StackTransitionType?.NONE ?? 0);
			if (typeof stackWidget.set_visible_child_full === 'function') {
				stackWidget.set_visible_child_full(submoduleId, trans);
			} else {
				stackWidget.set_visible_child_name(submoduleId);
			}
		};
		try {
			if (
				typeof stackWidget.get_child_by_name === 'function' &&
				!stackWidget.get_child_by_name(submoduleId)
			) {
				// Child was just added to `keptPanels` and Svelte hasn't flushed it into GtkStack yet;
				// wait one microtask so GTK never emits "Child name '...' not found in GtkStack".
				const targetSeq = openSeq;
				queueMicrotask(() => {
					if (openSeq !== targetSeq || !isOpen || !stackWidget) return;
					try {
						if (
							typeof stackWidget.get_child_by_name !== 'function' ||
							stackWidget.get_child_by_name(submoduleId)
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

	function presentPopover(submoduleId: string, wasAlreadyOpen: boolean): void {
		if (!popoverWidget) return;

		syncStackChild(submoduleId, wasAlreadyOpen);

		applyPopoverAnchor(submoduleId);

		try {
			if (wasAlreadyOpen && popoverWidget.get_visible?.()) {
				popoverWidget.present?.();
			} else {
				popoverWidget.popup?.();
			}
		} catch {
			// ignore
		}
	}

	function unmountPanelSubtree(): void {
		clearIdleTimer();
		if (isOpen) return;
		const nextKept = keptPanels.filter((p) => PREMOUNT_PRIORITY_IDS.includes(p.id));
		if (nextKept.length !== keptPanels.length) {
			keptPanels = nextKept;
		}
		if (mountedPanelId && !nextKept.some((p) => p.id === mountedPanelId)) {
			mountedPanelId = null;
			loadedComp = null;
		}
		activeSubpage = null;
		loadError = null;
		pendingAnchorWidget = null;
	}

	function scheduleIdleUnmount(): void {
		clearIdleTimer();
		const delay = Math.max(0, Math.round(idleUnmountMs));
		if (delay === 0) {
			unmountPanelSubtree();
			return;
		}
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			idleTimerIsGlib = true;
			idleTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, delay, () => {
				idleTimerId = null;
				idleTimerIsGlib = false;
				unmountPanelSubtree();
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			idleTimerIsGlib = false;
			idleTimerId = setTimeout(() => {
				idleTimerId = null;
				unmountPanelSubtree();
			}, delay);
		}
	}

	function focusFirstInPopover(): void {
		if (!popoverWidget) return;
		const items = collectFocusableChildren(popoverWidget);
		if (items.length > 0) {
			try {
				items[0].grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	function open(submoduleId: string, subpage?: string | null, anchorWidget?: any): boolean {
		const handle = resolveHandle(submoduleId);
		const loader = handle?.surfaces?.panel;
		if (!loader) return false;

		clearIdleTimer();
		const nextSub = subpage ?? null;
		const wasAlreadyOpen = isOpen && Boolean(popoverWidget?.get_visible?.());

		pendingAnchorWidget = anchorWidget ?? null;
		const targetSeq = ++openSeq;

		const cachedComp = popoverComponentCache.get(submoduleId);
		const alreadyLoaded =
			Boolean(cachedComp) || (mountedPanelId === submoduleId && Boolean(loadedComp));

		if (alreadyLoaded) {
			if (cachedComp) upsertKeptPanel(submoduleId, cachedComp);
			mountedPanelId = submoduleId;
			activeSubpage = nextSub;
			isOpen = true;
			onOpenChange?.(true);
			barPopouts.notifyState(monitorKey, submoduleId, nextSub);
			loadSeq += 1;
			if (cachedComp) loadedComp = cachedComp;
			loadError = null;
			presentPopover(submoduleId, wasAlreadyOpen);
			if (!wasAlreadyOpen) queueMicrotask(focusFirstInPopover);
			return true;
		}

		const seq = ++loadSeq;
		loadError = null;
		isOpen = true;
		onOpenChange?.(true);
		barPopouts.notifyState(monitorKey, submoduleId, nextSub);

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
				} else {
					popoverComponentCache.set(submoduleId, comp);
					upsertKeptPanel(submoduleId, comp);
					mountedPanelId = submoduleId;
					activeSubpage = nextSub;
					loadedComp = comp;
					loadError = null;
				}
				presentPopover(submoduleId, wasAlreadyOpen);
				if (!wasAlreadyOpen) queueMicrotask(focusFirstInPopover);
			})
			.catch((err) => {
				if (seq !== loadSeq || openSeq !== targetSeq || !isOpen) return;
				mountedPanelId = submoduleId;
				activeSubpage = nextSub;
				loadError = err instanceof Error ? err.message : String(err);
				loadedComp = null;
				presentPopover(submoduleId, wasAlreadyOpen);
			});
		return true;
	}

	function close(immediateUnmount = false): void {
		const wasOpen = isOpen;
		isOpen = false;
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
		getActiveSubpage: () => (isOpen ? activeSubpage : null)
	};

	$effect(() => {
		const key = monitorKey;
		const unregister = barPopouts.registerHost(key, hostController);
		return () => {
			clearIdleTimer();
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
				isOpen = false;
				onOpenChange?.(false);
				barPopouts.notifyState(monitorKey, null);
				scheduleIdleUnmount();
			}
		});

		if (isOpen && mountedPanelId) {
			presentPopover(mountedPanelId, false);
		}

		return () => {
			scope.dispose();
			try {
				if (pop.get_parent?.()) pop.unparent?.();
			} catch {
				// ignore
			}
			if (popoverWidget === pop) popoverWidget = null;
		};
	});

	const attachStack = setup((w: any) => {
		stackWidget = w;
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

	// Gently pre-warm top bar panel chunks on post-boot low-priority idle
	$effect(() => {
		const activeCtx = ctx;
		if (!activeCtx || prewarmScheduled) return;
		prewarmScheduled = true;
		const GLib = getGI('GLib', '2.0');
		const allPanelMods = activeCtx
			.getActiveModules()
			.filter((m) => typeof m.surfaces?.panel === 'function');
		const priorityMods = PREMOUNT_PRIORITY_IDS.map((id) =>
			allPanelMods.find((m) => m.id === id)
		).filter((m): m is ActiveModuleHandle => Boolean(m));
		const restMods = allPanelMods.filter((m) => !PREMOUNT_PRIORITY_IDS.includes(m.id));
		const candidates = [...priorityMods, ...restMods];
		if (candidates.length === 0) return;

		let idx = 0;
		let cancelled = false;
		let timerId: number | ReturnType<typeof setTimeout> | null = null;

		const scheduleNext = (delayMs: number) => {
			if (cancelled || idx >= candidates.length) return;
			if (GLib?.timeout_add) {
				timerId = GLib.timeout_add(GLib.PRIORITY_LOW ?? 300, delayMs, () => {
					timerId = null;
					step();
					return GLib.SOURCE_REMOVE ?? false;
				});
			} else {
				timerId = setTimeout(() => {
					timerId = null;
					step();
				}, delayMs);
			}
		};

		const step = () => {
			if (cancelled || idx >= candidates.length) return;
			const modHandle = candidates[idx++];
			const isPriority = PREMOUNT_PRIORITY_IDS.includes(modHandle.id);
			const cached = popoverComponentCache.get(modHandle.id);
			if (cached) {
				if (isPriority && !isOpen) upsertKeptPanel(modHandle.id, cached);
				scheduleNext(isPriority ? 300 : 120);
				return;
			}
			void Promise.resolve()
				.then(() => modHandle.surfaces?.panel?.())
				.then((mod) => {
					if (cancelled) return;
					const comp = mod?.default ?? mod;
					if (comp) {
						popoverComponentCache.set(modHandle.id, comp);
						if (isPriority && !isOpen) upsertKeptPanel(modHandle.id, comp);
					}
				})
				.catch(() => {})
				.finally(() => {
					scheduleNext(isPriority ? 350 : 120);
				});
		};

		scheduleNext(1600);

		return () => {
			cancelled = true;
			if (timerId !== null) {
				if (GLib?.source_remove && typeof timerId === 'number') {
					try {
						GLib.source_remove(timerId);
					} catch {
						// ignore
					}
				} else {
					clearTimeout(timerId as ReturnType<typeof setTimeout>);
				}
			}
		};
	});
	const attachSharedPopoverAnim = animatePopover({ openDurationMs: 185, closeDurationMs: 120 });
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
					transition-type="none"
					transition-duration={scaleDuration(120)}
					visible-child-name={mountedPanelId ?? keptPanels[0]?.id ?? ''}
				>
					{#each keptPanels as entry (entry.id)}
						{@const entryHandle = resolveHandle(entry.id)}
						<box name={entry.id} orientation="vertical" spacing={0}>
							<ShellBoundary name={entry.label} variant="card">
								{@const PanelComp = entry.comp}
								<PanelComp
									{ctx}
									config={entryHandle?.config ?? {}}
									presentation="popover"
									active={isOpen && mountedPanelId === entry.id}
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
