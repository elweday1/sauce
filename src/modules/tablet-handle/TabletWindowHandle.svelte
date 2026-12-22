<script lang="ts">
	import {
		ContainerChrome,
		MatIcon,
		type ContainerChromeHandle,
		type WmBusClient
	} from '#ui';
	import { dragGesture } from '#ui/gestures';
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
	let expanded = $state(false);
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

	// Automatically collapse when the window loses focus.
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
	class="tablet-handle-window"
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
					width-request={40}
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
				height-request={24}
				halign="center"
				valign="center"
				focusable={false}
				cursor="grab"
				tooltip="Drag to move window · Tap for quick actions"
				aria-label={`Window controls for ${winLabel}`}
				onclick={handlePillClick}
				{@attach handleDragAttach}
			>
				<box
					class={[
						'tablet-handle-surface',
						'blur-target',
						'blur-r-pill',
						{
							focused: Boolean(win.focused),
							dragging
						}
					]}
					orientation="horizontal"
					spacing={4}
					halign="center"
					valign="center"
					can-target={false}
				>
					<box class="tablet-handle-dot" width-request={4} height-request={4} valign="center" />
					<box class="tablet-handle-dot" width-request={4} height-request={4} valign="center" />
					<box class="tablet-handle-dot" width-request={4} height-request={4} valign="center" />
				</box>
			</button>
		{/if}
	{/snippet}
</ContainerChrome>
