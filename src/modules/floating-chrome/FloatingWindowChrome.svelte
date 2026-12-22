<script lang="ts">
	import {
		ContainerChrome,
		ContainerChromeResizeEdge,
		MatIcon,
		type ContainerChromeHandle,
		type WmBusClient
	} from '#ui';
	import { dragGesture } from '#ui/gestures';
	import type { FloatingChromeConfig, FloatingWindowLike } from './helpers.ts';

	let {
		win,
		wm,
		cfg
	}: {
		win: FloatingWindowLike;
		wm: WmBusClient;
		cfg: FloatingChromeConfig;
	} = $props();

	let pillChrome: ContainerChromeHandle | null = null;
	let resizeChrome: ContainerChromeHandle | null = null;

	function bindPillChrome(h: ContainerChromeHandle): string {
		pillChrome = h;
		return '';
	}

	function bindResizeChrome(h: ContainerChromeHandle): string {
		resizeChrome = h;
		return '';
	}

	const winLabel = $derived((win.title || win.appId || 'Floating window').trim());
	const isPinned = $derived(Boolean(win.sticky || win.aboveFullscreen));

	const moveDragAttach = dragGesture({
		button: 1,
		onMove: (dx, dy) => {
			if (Math.hypot(dx, dy) >= 4) {
				pillChrome?.startMove(win.id);
			}
		}
	});

	const resizeDragAttach = dragGesture({
		button: 1,
		onMove: (dx, dy) => {
			if (Math.hypot(dx, dy) >= 3) {
				resizeChrome?.startResize(ContainerChromeResizeEdge.BOTTOM_RIGHT);
			}
		}
	});
</script>

{#if cfg.showControls}
	<ContainerChrome
		target={{ windowId: win.id }}
		anchor={['top', 'right']}
		margin={8}
		exclusive={0}
		zOrder={20}
		class="floating-chrome-window blur-r-pill"
	>
		{#snippet children(chrome)}
			{bindPillChrome(chrome)}
			<box
				class={[
					'floating-chrome-pill',
					{
						'auto-hide': cfg.autoHide,
						focused: Boolean(win.focused),
						pinned: isPinned
					}
				]}
				orientation="horizontal"
				spacing={2}
				valign="center"
			>
				<box
					class="floating-chrome-grip"
					width-request={22}
					height-request={24}
					halign="center"
					valign="center"
					cursor="grab"
					tooltip={`Drag to move ${winLabel}`}
					{@attach moveDragAttach}
				>
					<MatIcon name="drag_indicator" size={13} />
				</box>

				<button
					class={['floating-chrome-btn', { active: Boolean(win.sticky) }]}
					width-request={24}
					height-request={24}
					valign="center"
					focusable={false}
					tooltip={win.sticky ? 'Unpin from all workspaces' : 'Pin across all workspaces (Sticky)'}
					aria-label={win.sticky ? `Unpin ${winLabel}` : `Pin ${winLabel} across workspaces`}
					aria-pressed={Boolean(win.sticky)}
					onclick={() => void wm.setWindowSticky(!win.sticky, win.id)}
				>
					<MatIcon name="keep" size={13} />
				</button>

				<button
					class={['floating-chrome-btn', { active: Boolean(win.aboveFullscreen) }]}
					width-request={24}
					height-request={24}
					valign="center"
					focusable={false}
					tooltip={win.aboveFullscreen ? 'Disable keep above fullscreen' : 'Keep above fullscreen (PiP)'}
					aria-label={win.aboveFullscreen ? `Disable above fullscreen for ${winLabel}` : `Keep ${winLabel} above fullscreen`}
					aria-pressed={Boolean(win.aboveFullscreen)}
					onclick={() => void wm.toggleWindowAboveFullscreen(win.id)}
				>
					<MatIcon name="picture_in_picture_alt" size={13} />
				</button>

				<button
					class="floating-chrome-btn"
					width-request={24}
					height-request={24}
					valign="center"
					focusable={false}
					tooltip="Snap back to tiled layout"
					aria-label={`Tile ${winLabel}`}
					onclick={() => void wm.toggleWindowFloating(win.id)}
				>
					<MatIcon name="view_column" size={13} />
				</button>

				<button
					class="floating-chrome-btn close"
					width-request={24}
					height-request={24}
					valign="center"
					focusable={false}
					tooltip={`Close ${winLabel}`}
					aria-label={`Close ${winLabel}`}
					onclick={() => void wm.closeWindow(win.id)}
				>
					<MatIcon name="close" size={13} />
				</button>
			</box>
		{/snippet}
	</ContainerChrome>
{/if}

{#if cfg.showResizeGrip}
	<ContainerChrome
		target={{ windowId: win.id }}
		anchor={['bottom', 'right']}
		margin={4}
		exclusive={0}
		zOrder={25}
		class="floating-resize-window no-blur"
	>
		{#snippet children(chrome)}
			{bindResizeChrome(chrome)}
			<box
				class={['floating-resize-grip', { 'auto-hide': cfg.autoHide, focused: Boolean(win.focused) }]}
				width-request={20}
				height-request={20}
				halign="center"
				valign="center"
				cursor="se-resize"
				tooltip={`Drag corner to resize ${winLabel}`}
				{@attach resizeDragAttach}
			>
				<box class="floating-resize-arc" width-request={12} height-request={12} halign="end" valign="end" />
			</box>
		{/snippet}
	</ContainerChrome>
{/if}
