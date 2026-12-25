<script lang="ts">
	/**
	 * Shared Standalone LayerShell Popup Window for Dock Popups
	 * (`src/modules/dock/DockPopupWindow.svelte`).
	 *
	 * Consolidates overlay LayerShell anchoring, edge-aware default margins,
	 * map-synchronized `<revealer>` entrance/exit, dismiss-on-blur with guard,
	 * Escape dismissal, and dynamic content-fit resizing for `DockFolderStackWindow`
	 * and `DockAppFolderWindow`.
	 */
	import { untrack, type Snippet } from 'svelte';
	import {
		createDismissPolicy,
		createPresence,
		dismissTopmostSurface,
		LayerSurface,
		resolvePlacement,
		type LayerEdge,
		type LogicalSide
	} from '#ui';
	import { onFrame, scaleDuration } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import type { DockPosition } from './dock-store.svelte.ts';

	let {
		namespace,
		windowClass = '',
		revealerClass = '',
		bodyClass = '',
		bodyWidth = 320,
		position = 'bottom',
		exclusivity = 'ignore',
		iconSize = 38,
		monitor = undefined,
		anchor = undefined,
		marginLeft = undefined,
		marginRight = undefined,
		marginTop = undefined,
		marginBottom = undefined,
		defaultBottomAlign = 'left',
		sideDockOffset = false,
		closeDurationMs = 155,
		resizeKey = '',
		preventBlurDismiss,
		onkeydown,
		onReady,
		onCleanup,
		onclose,
		children
	}: {
		namespace: string;
		windowClass?: string;
		revealerClass?: string;
		bodyClass?: string;
		bodyWidth?: number;
		position?: DockPosition | 'top';
		exclusivity?: 'ignore' | 'normal';
		iconSize?: number;
		monitor?: any;
		anchor?: string;
		marginLeft?: number;
		marginRight?: number;
		marginTop?: number;
		marginBottom?: number;
		defaultBottomAlign?: 'left' | 'right';
		sideDockOffset?: boolean;
		closeDurationMs?: number;
		resizeKey?: string | number;
		preventBlurDismiss?: () => boolean;
		onkeydown?: (
			e: { key?: string; preventDefault?: () => void },
			requestClose: (afterClose?: () => void) => void
		) => boolean | void;
		onReady?: (requestClose: (afterClose?: () => void) => void) => void;
		onCleanup?: () => void;
		onclose?: () => void;
		children: Snippet<[(afterClose?: () => void) => void]>;
	} = $props();

	let revealed = $state(false);
	let winRef = $state<any>(null);
	let revealerRef: any = null;
	let closing = false;
	let stopPresenceFrame: (() => void) | null = null;
	let lastPresenceTick = 0;
	let pendingCloseCallback: (() => void) | null = null;
	let dismissPolicy: ReturnType<typeof createDismissPolicy> | null = null;

	const presence = createPresence({
		response: Math.max(0.12, untrack(() => closeDurationMs) / 1000),
		damping: 0.96,
		reducedMotion: () => scaleDuration(100) <= 0,
		onPhaseChange(phase) {
			if (phase === 'hidden' && closing) {
				closing = false;
				finishClose();
			}
		}
	});

	const dockOffset = $derived(Math.max(76, iconSize + 36));
	const logicalSide = $derived<LogicalSide>(
		position === 'left'
			? 'end'
			: position === 'right'
				? 'start'
				: position === 'top'
					? 'bottom'
					: 'top'
	);
	const placement = $derived(
		resolvePlacement({
			anchor: { x: 0, y: 0, width: bodyWidth, height: dockOffset },
			size: { width: bodyWidth, height: 120 },
			viewport: { x: 0, y: 0, width: 1920, height: 1080 },
			side: logicalSide,
			gap: 8,
			clampMargin: 0
		})
	);
	const resolvedAnchor = $derived(
		anchor ??
			(position === 'left'
				? 'left bottom'
				: position === 'right'
					? 'right bottom'
					: position === 'top'
						? 'top left'
						: `bottom ${defaultBottomAlign}`)
	);
	const resolvedMarginBottom = $derived(
		marginBottom ?? (position === 'bottom' ? dockOffset : position === 'top' ? 0 : 24)
	);
	const resolvedMarginTop = $derived(marginTop ?? (position === 'top' ? dockOffset : 0));
	const resolvedMarginRight = $derived(
		marginRight ??
			(sideDockOffset
				? position === 'right'
					? dockOffset
					: 0
				: position === 'bottom' || position === 'right'
					? 24
					: 0)
	);
	const resolvedMarginLeft = $derived(
		marginLeft ??
			(sideDockOffset
				? position === 'left'
					? dockOffset
					: 24
				: position === 'left'
					? 24
					: 0)
	);
	const revealTransitionType = $derived<'slide-up' | 'slide-down' | 'slide-right' | 'slide-left'>(
		placement.physicalSide === 'right'
			? 'slide-right'
			: placement.physicalSide === 'left'
				? 'slide-left'
				: placement.physicalSide === 'bottom'
					? 'slide-down'
					: 'slide-up'
	);

	// Dynamically fit window (grow AND shrink cleanly with zero hardcoded heights)
	$effect(() => {
		void resizeKey;
		const win = winRef;
		if (!win) return;
		try {
			win.set_default_size?.(-1, -1);
			win.queue_resize?.();
		} catch {
			// ignore mock
		}
	});

	function stopPresenceLoop(): void {
		stopPresenceFrame?.();
		stopPresenceFrame = null;
		lastPresenceTick = 0;
	}

	function pumpPresence(widget: any): void {
		if (!widget || stopPresenceFrame) return;
		stopPresenceFrame = onFrame(widget, (tickUs?: number) => {
			const nowMs = typeof tickUs === 'number' && tickUs > 0 ? tickUs / 1000 : Date.now();
			const dt = lastPresenceTick > 0 ? (nowMs - lastPresenceTick) / 1000 : 1 / 60;
			lastPresenceTick = nowMs;
			const snap = presence.step(dt);
			if (snap.settled) {
				stopPresenceFrame = null;
				lastPresenceTick = 0;
				return false;
			}
			return true;
		});
	}

	function finishClose(): void {
		stopPresenceLoop();
		dismissPolicy?.deactivate();
		const cb = pendingCloseCallback;
		pendingCloseCallback = null;
		onclose?.();
		cb?.();
	}

	function requestClose(afterClose?: () => void): void {
		if (afterClose) pendingCloseCallback = afterClose;
		if (closing) return;
		closing = true;
		const dur = scaleDuration(closeDurationMs);
		if (dur <= 0 || !revealed) {
			presence.close({ instant: true });
			finishClose();
			return;
		}
		revealed = false;
		presence.close();
		if (presence.phase === 'hidden') {
			closing = false;
			finishClose();
			return;
		}
		pumpPresence(revealerRef ?? winRef);
	}

	$effect(() => {
		onReady?.(requestClose);
	});

	function handleKeyDown(e: { key?: string; preventDefault?: () => void }): boolean {
		if (onkeydown?.(e, requestClose)) return true;
		if (e.key === 'Escape') {
			e.preventDefault?.();
			if (!dismissTopmostSurface()) requestClose();
			return true;
		}
		return false;
	}

	const attachDismissOnBlur = setup((win: any) => {
		winRef = win;
		const policy = createDismissPolicy({
			id: `dock-popup:${namespace}`,
			groupId: 'dock-popup',
			onDismiss: () => requestClose()
		});
		dismissPolicy = policy;
		policy.activate();
		const scope = new SignalScope();
		let wasActive = false;
		scope.connect(win, 'notify::is-active', () => {
			if (closing || preventBlurDismiss?.()) return;
			const active = Boolean(win.is_active ?? win.get_property?.('is-active'));
			if (active) wasActive = true;
			else if (wasActive) policy.focusLost();
		});
		return () => {
			policy.dispose();
			if (dismissPolicy === policy) dismissPolicy = null;
			if (winRef === win) winRef = null;
			scope.dispose();
		};
	});

	const attachRevealOnMap = setup((widget: any) => {
		revealerRef = widget;
		let stopFrame: (() => void) | null = null;
		let cancelled = false;
		const start = () => {
			if (cancelled || closing) return;
			stopFrame = onFrame(widget, () => {
				stopFrame = null;
				if (!cancelled && !closing) {
					revealed = true;
					presence.open();
					pumpPresence(widget);
				}
				return false;
			});
		};
		if (widget?.get_mapped?.()) start();
		else queueMicrotask(start);
		return () => {
			cancelled = true;
			stopFrame?.();
			stopFrame = null;
			stopPresenceLoop();
			if (revealerRef === widget) revealerRef = null;
			onCleanup?.();
		};
	});
	let dismissCleanup: (() => void) | null = null;
	function handlePopupWinBind(w: any | null): void {
		dismissCleanup?.();
		dismissCleanup = null;
		if (!w) return;
		const ret = attachDismissOnBlur({ widget: w } as any);
		if (typeof ret === 'function') dismissCleanup = ret;
	}
	const anchorEdges = $derived(
		resolvedAnchor
			.split(/\s+/)
			.filter((e): e is LayerEdge => e === 'top' || e === 'bottom' || e === 'left' || e === 'right')
	);
</script>

<LayerSurface
	id={`dock.popup`}
	{namespace}
	windowClass={['shell-popover', windowClass, 'blur-r-popover']}
	exclusivityOverride={exclusivity}
	defaults={{
		layer: 'overlay',
		anchor: anchorEdges,
		margin: {
			top: resolvedMarginTop,
			right: resolvedMarginRight,
			bottom: resolvedMarginBottom,
			left: resolvedMarginLeft
		},
		exclusivity,
		keymode: 'on-demand',
		inputMode: 'full',
		transition: 'slide',
		durationMs: 180
	}}
	meta={{
		label: 'Dock Popup',
		description: 'Recents stack, Trash, and App Folder popups anchored to the dock',
		icon: 'folder_open',
		group: 'Dock',
		ownerModuleId: 'dock',
		relatedPage: 'workspace/dock'
	}}
	resizable={false}
	{monitor}
	oncloserequest={() => requestClose()}
	onkeydown={handleKeyDown}
	onWindowBind={handlePopupWinBind}
>
	<revealer
		class={revealerClass}
		reveal-child={revealed}
		transition-type={revealTransitionType}
		transition-duration={scaleDuration(180)}
		{@attach attachRevealOnMap}
	>
		<box class={bodyClass} orientation="vertical" spacing={8} width-request={bodyWidth}>
			{@render children(requestClose)}
		</box>
	</revealer>
</LayerSurface>
