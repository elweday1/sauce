<script lang="ts">
	import {
		clearGskSnapshotFunc,
		ContainerChrome,
		gskFillRoundedRect,
		MatIcon,
		setGskSnapshotFunc,
		type ContainerChromeHandle,
		type WmBusClient
	} from '#ui';
	import { dragGesture } from '#ui/gestures';
	import { setup } from '#ui/surface';
	import {
		findAdjacentWorkspaceId,
		type TabletHandleConfig,
		type TabletWindowLike,
		type TabletWorkspaceLike
	} from './helpers.ts';

	let {
		win,
		wm,
		cfg,
		workspaces = []
	}: {
		win: TabletWindowLike;
		wm: WmBusClient;
		cfg: TabletHandleConfig;
		workspaces?: readonly TabletWorkspaceLike[];
	} = $props();

	let chromeHandle: ContainerChromeHandle | null = null;
	let pillCanvas: any = null;
	let expanded = $state(false);
	let hovered = $state(false);
	let dragging = $state(false);
	let suppressNextClick = false;
	let collapseTimer: ReturnType<typeof setTimeout> | null = null;

	function bindChrome(h: ContainerChromeHandle): string {
		chromeHandle = h;
		return '';
	}

	const winLabel = $derived((win.title || win.appId || 'Window').trim());
	const prevWsId = $derived(findAdjacentWorkspaceId(workspaces, win, -1));
	const nextWsId = $derived(findAdjacentWorkspaceId(workspaces, win, 1));
	const hasWorkspaceActions = $derived(prevWsId !== null || nextWsId !== null);

	// Subpixel-exact GPU vector iPadOS-style grab pill (zero CSS rounding or wl_region staircase).
	const attachPillCanvas = setup((widget: any) => {
		pillCanvas = widget;
		setGskSnapshotFunc(widget, (_w: any, snapshot: any, w: number, h: number) => {
			if (!snapshot || w <= 0 || h <= 0) return;
			const isFoc = Boolean(win.focused);
			const isHov = hovered;
			const isDrag = dragging;

			const barW = isHov || isDrag ? 40 : 34;
			const barH = isHov || isDrag ? 4.5 : 4;
			const haloPadX = 2;
			const haloPadY = 1.5;

			const haloW = barW + haloPadX * 2;
			const haloH = barH + haloPadY * 2;
			const haloX = (w - haloW) * 0.5;
			const haloY = (h - haloH) * 0.5;
			const haloAlpha = isDrag ? 0.48 : isHov ? 0.42 : isFoc ? 0.34 : 0.22;
			gskFillRoundedRect(snapshot, haloX, haloY, haloW, haloH, haloH * 0.5, [0.04, 0.05, 0.08], haloAlpha);

			const barX = (w - barW) * 0.5;
			const barY = (h - barH) * 0.5;
			const barRgb: [number, number, number] = isDrag ? [0.73, 0.82, 0.90] : [1, 1, 1];
			const barAlpha = isDrag ? 1.0 : isHov ? 0.96 : isFoc ? 0.84 : 0.52;
			gskFillRoundedRect(snapshot, barX, barY, barW, barH, barH * 0.5, barRgb, barAlpha);
		});
		return () => {
			clearGskSnapshotFunc(widget);
			if (pillCanvas === widget) pillCanvas = null;
		};
	});

	$effect(() => {
		void win.focused;
		void hovered;
		void dragging;
		try {
			pillCanvas?.queue_draw?.();
		} catch {
			// ignore headless
		}
	});

	function cancelCollapseTimer(): void {
		if (collapseTimer !== null) {
			clearTimeout(collapseTimer);
			collapseTimer = null;
		}
	}

	function scheduleAutoCollapse(): void {
		cancelCollapseTimer();
		collapseTimer = setTimeout(() => {
			collapseTimer = null;
			expanded = false;
		}, 4500);
	}

	function collapse(): void {
		cancelCollapseTimer();
		expanded = false;
	}

	function runAction(fn: () => Promise<void> | void): void {
		collapse();
		void fn();
	}

	$effect(() => {
		if (!win.focused && expanded) {
			collapse();
		}
	});

	$effect(() => {
		return () => cancelCollapseTimer();
	});

	const handleDragAttach = dragGesture({
		button: 1,
		onStart: () => {
			dragging = false;
			suppressNextClick = false;
		},
		onMove: (dx, dy) => {
			if (!dragging && Math.hypot(dx, dy) >= 8) {
				dragging = true;
				suppressNextClick = true;
				collapse();
				chromeHandle?.startMove(win.id);
			}
		},
		onEnd: () => {
			dragging = false;
		}
	});

	function handlePillClick(): void {
		if (suppressNextClick) {
			suppressNextClick = false;
			return;
		}
		expanded = !expanded;
		if (expanded) {
			scheduleAutoCollapse();
		} else {
			cancelCollapseTimer();
		}
	}
</script>

<ContainerChrome
	target={{ windowId: win.id }}
	anchor={[cfg.position]}
	margin={4}
	exclusive={0}
	zOrder={30}
	class={expanded ? 'tablet-handle-window' : 'tablet-handle-window no-blur'}
>
	{#snippet children(chrome)}
		{bindChrome(chrome)}

		{#if expanded}
			<box
				class="tablet-action-sheet blur-target blur-r-card"
				orientation="horizontal"
				spacing={4}
				halign="center"
				valign="center"
				onpointerenter={cancelCollapseTimer}
				onpointerleave={scheduleAutoCollapse}
			>
				<button
					class="tablet-sheet-btn grip"
					width-request={44}
					height-request={46}
					focusable={false}
					cursor="grab"
					tooltip="Drag to move window · Tap to collapse"
					aria-label={`Collapse controls for ${winLabel}`}
					onclick={collapse}
					{@attach handleDragAttach}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="drag_indicator" size={17} />
						<label class="tablet-sheet-label">Move</label>
					</box>
				</button>

				<box class="tablet-sheet-sep" valign="center" can-target={false} />

				<button
					class={['tablet-sheet-btn', { active: Boolean(win.floating) }]}
					width-request={50}
					height-request={46}
					focusable={false}
					tooltip={win.floating ? 'Snap to Tiled Layout' : 'Float Window'}
					aria-label={win.floating ? `Tile ${winLabel}` : `Float ${winLabel}`}
					onclick={() => runAction(() => wm.toggleWindowFloating(win.id))}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name={win.floating ? 'view_column' : 'picture_in_picture_alt'} size={17} />
						<label class="tablet-sheet-label">{win.floating ? 'Tile' : 'Float'}</label>
					</box>
				</button>

				{#if win.floating}
					<button
						class={['tablet-sheet-btn', { active: Boolean(win.sticky) }]}
						width-request={50}
						height-request={46}
						focusable={false}
						tooltip={win.sticky ? 'Unpin from All Workspaces' : 'Pin Across All Workspaces'}
						aria-label={win.sticky ? `Unpin ${winLabel}` : `Pin ${winLabel}`}
						onclick={() => runAction(() => wm.setWindowSticky(!win.sticky, win.id))}
					>
						<box orientation="vertical" spacing={3} halign="center" valign="center">
							<MatIcon name="keep" size={17} />
							<label class="tablet-sheet-label">{win.sticky ? 'Pinned' : 'Pin'}</label>
						</box>
					</button>
				{:else}
					<button
						class="tablet-sheet-btn"
						width-request={50}
						height-request={46}
						focusable={false}
						tooltip="Cycle Column Width"
						aria-label={`Cycle width for ${winLabel}`}
						onclick={() => runAction(() => wm.switchPresetColumnWidth(win.id))}
					>
						<box orientation="vertical" spacing={3} halign="center" valign="center">
							<MatIcon name="width" size={17} />
							<label class="tablet-sheet-label">Width</label>
						</box>
					</button>

					<button
						class="tablet-sheet-btn"
						width-request={50}
						height-request={46}
						focusable={false}
						tooltip="Toggle Tabbed Column"
						aria-label={`Toggle tabbed display for ${winLabel}`}
						onclick={() => runAction(() => wm.toggleColumnTabbedDisplay(win.id))}
					>
						<box orientation="vertical" spacing={3} halign="center" valign="center">
							<MatIcon name="tab" size={17} />
							<label class="tablet-sheet-label">Tabs</label>
						</box>
					</button>
				{/if}

				<button
					class="tablet-sheet-btn"
					width-request={50}
					height-request={46}
					focusable={false}
					tooltip="Fullscreen"
					aria-label={`Toggle fullscreen for ${winLabel}`}
					onclick={() => runAction(() => wm.toggleWindowFullscreen(win.id))}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="fullscreen" size={17} />
						<label class="tablet-sheet-label">Full</label>
					</box>
				</button>

				{#if hasWorkspaceActions}
					<box class="tablet-sheet-sep" valign="center" can-target={false} />

					{#if prevWsId !== null}
						<button
							class="tablet-sheet-btn"
							width-request={46}
							height-request={46}
							focusable={false}
							tooltip="Send to Previous Workspace"
							aria-label={`Move ${winLabel} to previous workspace`}
							onclick={() => runAction(() => wm.moveWindowToWorkspace(win.id, prevWsId))}
						>
							<box orientation="vertical" spacing={3} halign="center" valign="center">
								<MatIcon name="keyboard_arrow_up" size={18} />
								<label class="tablet-sheet-label">Up</label>
							</box>
						</button>
					{/if}

					{#if nextWsId !== null}
						<button
							class="tablet-sheet-btn"
							width-request={46}
							height-request={46}
							focusable={false}
							tooltip="Send to Next Workspace"
							aria-label={`Move ${winLabel} to next workspace`}
							onclick={() => runAction(() => wm.moveWindowToWorkspace(win.id, nextWsId))}
						>
							<box orientation="vertical" spacing={3} halign="center" valign="center">
								<MatIcon name="keyboard_arrow_down" size={18} />
								<label class="tablet-sheet-label">Down</label>
							</box>
						</button>
					{/if}
				{/if}

				<box class="tablet-sheet-sep" valign="center" can-target={false} />

				<button
					class="tablet-sheet-btn close"
					width-request={50}
					height-request={46}
					focusable={false}
					tooltip={`Close ${winLabel}`}
					aria-label={`Close ${winLabel}`}
					onclick={() => runAction(() => wm.closeWindow(win.id))}
				>
					<box orientation="vertical" spacing={3} halign="center" valign="center">
						<MatIcon name="close" size={17} />
						<label class="tablet-sheet-label">Close</label>
					</box>
				</button>
			</box>
		{:else}
			<button
				class="tablet-handle-hitbox"
				width-request={64}
				height-request={22}
				halign="center"
				valign="center"
				focusable={false}
				cursor="grab"
				tooltip="Drag to move window · Tap for quick actions"
				aria-label={`Window controls for ${winLabel}`}
				onpointerenter={() => {
					hovered = true;
				}}
				onpointerleave={() => {
					hovered = false;
				}}
				onclick={handlePillClick}
				{@attach handleDragAttach}
			>
				<gsk-canvas
					class="tablet-handle-canvas"
					width-request={56}
					height-request={18}
					halign="center"
					valign="center"
					can-target={false}
					{@attach attachPillCanvas}
				/>
			</button>
		{/if}
	{/snippet}
</ContainerChrome>
