<script lang="ts">
	import {
		ContainerChrome,
		MatIcon,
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
	let popoverWidget: any = null;
	let menuOpen = $state(false);
	let dragging = $state(false);

	function bindChrome(h: ContainerChromeHandle): string {
		chromeHandle = h;
		return '';
	}

	const attachPopover = setup((w: any) => {
		popoverWidget = w;
		return () => {
			if (popoverWidget === w) popoverWidget = null;
		};
	});

	const winLabel = $derived((win.title || win.appId || 'Window').trim());
	const prevWsId = $derived(findAdjacentWorkspaceId(workspaces, win, -1));
	const nextWsId = $derived(findAdjacentWorkspaceId(workspaces, win, 1));

	function closeMenu(): void {
		menuOpen = false;
		try {
			popoverWidget?.popdown?.();
		} catch {
			// ignore headless
		}
	}

	function toggleMenu(): void {
		menuOpen = !menuOpen;
		try {
			if (menuOpen) popoverWidget?.popup?.();
			else popoverWidget?.popdown?.();
		} catch {
			// ignore headless
		}
	}

	function runAction(fn: () => Promise<void> | void): void {
		closeMenu();
		void fn();
	}

	const handleGesture = dragGesture({
		button: 1,
		onStart: () => {
			dragging = false;
		},
		onMove: (dx, dy) => {
			if (!dragging && Math.hypot(dx, dy) >= 8) {
				dragging = true;
				closeMenu();
				chromeHandle?.startMove(win.id);
			}
		},
		onEnd: (dx, dy) => {
			const wasDrag = dragging || Math.hypot(dx, dy) >= 8;
			dragging = false;
			if (!wasDrag) {
				toggleMenu();
			}
		}
	});
</script>

<ContainerChrome
	target={{ windowId: win.id }}
	anchor={[cfg.position]}
	margin={6}
	exclusive={0}
	zOrder={30}
	class="tablet-handle-window blur-r-pill"
>
	{#snippet children(chrome)}
		{bindChrome(chrome)}
		<box
			class={[
				'tablet-handle-pill',
				{
					focused: Boolean(win.focused),
					open: menuOpen,
					dragging
				}
			]}
			width-request={54}
			height-request={18}
			halign="center"
			valign="center"
			cursor="grab"
			tooltip="Drag to move window · Tap for quick actions"
			{@attach handleGesture}
		>
			<box
				class="tablet-handle-bar"
				width-request={32}
				height-request={4}
				halign="center"
				valign="center"
				can-target={false}
			/>

			<popover
				type="context"
				class="shell-popover tablet-handle-popover blur-r-pill"
				autohide={true}
				has-arrow={false}
				position={cfg.position === 'bottom' ? 'top' : 'bottom'}
				onclosed={() => {
					menuOpen = false;
				}}
				{@attach attachPopover}
			>
				<box class="tablet-handle-actions" orientation="horizontal" spacing={4}>
					<button
						class={['tablet-action-btn', { active: Boolean(win.floating) }]}
						width-request={38}
						height-request={38}
						focusable={false}
						tooltip={win.floating ? 'Snap to Tiled Layout' : 'Float Window'}
						aria-label={win.floating ? `Tile ${winLabel}` : `Float ${winLabel}`}
						onclick={() => runAction(() => wm.toggleWindowFloating(win.id))}
					>
						<MatIcon name={win.floating ? 'view_column' : 'picture_in_picture_alt'} size={18} />
					</button>

					{#if win.floating}
						<button
							class={['tablet-action-btn', { active: Boolean(win.sticky) }]}
							width-request={38}
							height-request={38}
							focusable={false}
							tooltip={win.sticky ? 'Unpin from All Workspaces' : 'Pin Across All Workspaces'}
							aria-label={win.sticky ? `Unpin ${winLabel}` : `Pin ${winLabel}`}
							onclick={() => runAction(() => wm.setWindowSticky(!win.sticky, win.id))}
						>
							<MatIcon name="keep" size={18} />
						</button>
					{:else}
						<button
							class="tablet-action-btn"
							width-request={38}
							height-request={38}
							focusable={false}
							tooltip="Cycle Column Width"
							aria-label={`Cycle width for ${winLabel}`}
							onclick={() => runAction(() => wm.switchPresetColumnWidth(win.id))}
						>
							<MatIcon name="width" size={18} />
						</button>

						<button
							class="tablet-action-btn"
							width-request={38}
							height-request={38}
							focusable={false}
							tooltip="Toggle Tabbed Column"
							aria-label={`Toggle tabbed display for ${winLabel}`}
							onclick={() => runAction(() => wm.toggleColumnTabbedDisplay(win.id))}
						>
							<MatIcon name="tab" size={18} />
						</button>
					{/if}

					<button
						class="tablet-action-btn"
						width-request={38}
						height-request={38}
						focusable={false}
						tooltip="Fullscreen"
						aria-label={`Toggle fullscreen for ${winLabel}`}
						onclick={() => runAction(() => wm.toggleWindowFullscreen(win.id))}
					>
						<MatIcon name="fullscreen" size={18} />
					</button>

					{#if prevWsId !== null}
						<button
							class="tablet-action-btn"
							width-request={38}
							height-request={38}
							focusable={false}
							tooltip="Send to Previous Workspace"
							aria-label={`Move ${winLabel} to previous workspace`}
							onclick={() => runAction(() => wm.moveWindowToWorkspace(win.id, prevWsId))}
						>
							<MatIcon name="keyboard_arrow_up" size={19} />
						</button>
					{/if}

					{#if nextWsId !== null}
						<button
							class="tablet-action-btn"
							width-request={38}
							height-request={38}
							focusable={false}
							tooltip="Send to Next Workspace"
							aria-label={`Move ${winLabel} to next workspace`}
							onclick={() => runAction(() => wm.moveWindowToWorkspace(win.id, nextWsId))}
						>
							<MatIcon name="keyboard_arrow_down" size={19} />
						</button>
					{/if}

					<button
						class="tablet-action-btn close"
						width-request={38}
						height-request={38}
						focusable={false}
						tooltip={`Close ${winLabel}`}
						aria-label={`Close ${winLabel}`}
						onclick={() => runAction(() => wm.closeWindow(win.id))}
					>
						<MatIcon name="close" size={18} />
					</button>
				</box>
			</popover>
		</box>
	{/snippet}
</ContainerChrome>
