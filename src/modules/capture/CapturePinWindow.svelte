<script lang="ts">
	import { dragGesture } from '#ui/gestures';
	import { setWidgetCursor, setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import { applyA11yToWindow, CoverImage, MatIcon } from '#ui';
	import { captureEngine } from './capture-engine.svelte.ts';

	let {
		pin,
		pinMon = null,
		isTablet = false
	}: {
		pin: (typeof captureEngine.pinnedSnips)[number];
		pinMon?: any;
		isTablet?: boolean;
	} = $props();

function attachPinDrag(pinId: number) {
	let dragActive = false;
	let lastApplyAt = 0;
	let prevDx = 0;
	let prevDy = 0;
	let movedOnLatest = false;
	return dragGesture({
		button: 1,
		onStart: () => {
			dragActive = true;
			lastApplyAt = 0;
			prevDx = 0;
			prevDy = 0;
			movedOnLatest = false;
		},
		onMove: (dx, dy) => {
			if (!dragActive) return;
			if (dx !== prevDx || dy !== prevDy) {
				prevDx = dx;
				prevDy = dy;
				movedOnLatest = false;
			}
			const now = Date.now();
			if (now - lastApplyAt < 18) return;
			const pin = captureEngine.pinnedSnips.find((p) => p.id === pinId);
			if (!pin) return;
			lastApplyAt = now;
			movedOnLatest = true;
			captureEngine.movePinnedSnip(pinId, pin.x + dx, pin.y + dy);
		},
		onEnd: (dx, dy) => {
			if (!dragActive) return;
			dragActive = false;
			const tailChanged = dx !== prevDx || dy !== prevDy || !movedOnLatest;
			if (tailChanged && (Math.abs(dx) >= 1 || Math.abs(dy) >= 1)) {
				const pin = captureEngine.pinnedSnips.find((p) => p.id === pinId);
				if (pin) captureEngine.movePinnedSnip(pinId, pin.x + dx, pin.y + dy);
			}
		}
	});
}
</script>

<window
	class={['shell-capture-window', { 'tablet-mode': isTablet }]}
	namespace="shell-capture-pin"
	layer="top"
	anchor="top left"
	layer-margin-left={pin.x}
	layer-margin-top={pin.y}
	exclusivity="ignore"
	keymode="none"
	monitor={pinMon}
	decorated={false}
	{@attach setup((w: any) => applyA11yToWindow(w))}
>
	<box
		class={['shell-surface-popover', 'cap-pin-card', { dimmed: pin.dimmed }]}
		{@attach blurTarget('popover')}
		onscroll={({ dy }: { dy: number }) => {
			if (dy !== 0) captureEngine.scalePinnedSnip(pin.id, dy < 0 ? 0.1 : -0.1);
			return true;
		}}
	>
		<overlay>
			<box
				type="child"
				class="cap-pin-drag-surface"
				{@attach attachPinDrag(pin.id)}
				{@attach setup((w: any) => setWidgetCursor(w, 'grab'))}
			>
				<CoverImage
					file={pin.path}
					width={pin.width}
					height={pin.height}
					radius={8}
					label="Pinned screen snippet"
				/>
			</box>

			<box
				type="overlay"
				class="cap-pin-controls"
				halign="end"
				valign="start"
				margin-top={6}
				margin-end={6}
				spacing={3}
			>
				{#if Math.round(pin.scale * 100) !== 100}
					<label class="cap-pin-scale-badge shell-num">{Math.round(pin.scale * 100)}%</label>
				{/if}
				<button
					class="cap-pin-btn"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					focusable
					aria-label="Snap pinned snippet to corner"
					tooltip="Snap to screen corner"
					onclick={() => captureEngine.snapPinCorner(pin.id)}
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name="picture_in_picture_alt" size={13} />
					</box>
				</button>
				<button
					class="cap-pin-btn"
					class:on={pin.dimmed}
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					focusable
					aria-pressed={pin.dimmed}
					aria-label="Toggle translucent ghost mode"
					tooltip="Toggle ghost opacity"
					onclick={() => captureEngine.togglePinOpacity(pin.id)}
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name="opacity" size={13} />
					</box>
				</button>
				<button
					class="cap-pin-btn"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					focusable
					aria-label="Copy pinned image"
					tooltip="Copy image"
					onclick={() => void captureEngine.copyPinnedSnip(pin.id)}
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name="content_copy" size={13} />
					</box>
				</button>
				<button
					class="cap-pin-btn"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					focusable
					aria-label="Extract text with OCR"
					tooltip="OCR text to clipboard"
					onclick={() => void captureEngine.ocrPinnedSnip(pin.id)}
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name="document_scanner" size={13} />
					</box>
				</button>
				<button
					class="cap-pin-btn"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					focusable
					aria-label="Save pinned image"
					tooltip="Save to Screenshots"
					onclick={() => void captureEngine.savePinnedSnip(pin.id)}
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name="save" size={13} />
					</box>
				</button>
				<button
					class="cap-pin-btn close"
					width-request={26}
					height-request={26}
					hexpand={false}
					vexpand={false}
					focusable
					aria-label="Close pinned snippet"
					tooltip="Unpin"
					onclick={() => captureEngine.closePinnedSnip(pin.id)}
				>
					<box hexpand vexpand halign="center" valign="center">
						<MatIcon name="close" size={13} />
					</box>
				</button>
			</box>
		</overlay>
	</box>
</window>
