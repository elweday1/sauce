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
	import type { Snippet } from 'svelte';
	import { createDismissPolicy, dismissTopmostSurface } from '#ui';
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
		position?: DockPosition;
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
	let closing = false;
	let closeTimer: ReturnType<typeof setTimeout> | null = null;
	let pendingCloseCallback: (() => void) | null = null;
	let dismissPolicy: ReturnType<typeof createDismissPolicy> | null = null;

	const dockOffset = $derived(Math.max(76, iconSize + 36));
	const resolvedAnchor = $derived(
		anchor ??
			(position === 'left'
				? 'left bottom'
				: position === 'right'
					? 'right bottom'
					: `bottom ${defaultBottomAlign}`)
	);
	const resolvedMarginBottom = $derived(marginBottom ?? (position === 'bottom' ? dockOffset : 24));
	const resolvedMarginTop = $derived(marginTop ?? 0);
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
	const revealTransitionType = $derived<'slide-up' | 'slide-right' | 'slide-left'>(
		position === 'left' ? 'slide-right' : position === 'right' ? 'slide-left' : 'slide-up'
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

	function finishClose(): void {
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
			finishClose();
			return;
		}
		revealed = false;
		if (closeTimer !== null) clearTimeout(closeTimer);
		closeTimer = setTimeout(() => {
			closeTimer = null;
			finishClose();
		}, dur);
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
		let stopFrame: (() => void) | null = null;
		let cancelled = false;
		const start = () => {
			if (cancelled || closing) return;
			stopFrame = onFrame(widget, () => {
				stopFrame = null;
				if (!cancelled && !closing) revealed = true;
				return false;
			});
		};
		if (widget?.get_mapped?.()) start();
		else queueMicrotask(start);
		return () => {
			cancelled = true;
			stopFrame?.();
			stopFrame = null;
			if (closeTimer !== null) {
				clearTimeout(closeTimer);
				closeTimer = null;
			}
			onCleanup?.();
		};
	});
</script>

<window
	class={['shell-popover', windowClass, 'blur-r-card']}
	{namespace}
	layer="overlay"
	anchor={resolvedAnchor}
	layer-margin-bottom={resolvedMarginBottom}
	layer-margin-top={resolvedMarginTop}
	layer-margin-right={resolvedMarginRight}
	layer-margin-left={resolvedMarginLeft}
	exclusivity="ignore"
	keymode="on-demand"
	resizable={false}
	{monitor}
	decorated={false}
	oncloserequest={() => requestClose()}
	onkeydown={handleKeyDown}
	{@attach attachDismissOnBlur}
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
</window>
