<script lang="ts">
	/**
	 * Standalone Floating Wallpapers Picker Overlay (`WallpaperOverlay.svelte`).
	 * Modal-only frosted Wayland blur over an unblurred desktop; dismissible via Esc or click-outside.
	 */
	import { blurTarget, shortcut } from 'svelte-gjs';
	import { focusTrap } from 'svelte-gjs/gestures';
	import { MatIcon, WallpaperPicker } from '../shell/index.js';
	import { wallpaper } from '../services/wallpaper.svelte.ts';

	let { monitor }: { monitor: unknown } = $props();
</script>

{#if wallpaper.pickerOpen}
	<window
		class="shell-wallpapers-window"
		namespace="shell-wallpapers"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="exclusive"
		{monitor}
		decorated={false}
		{@attach shortcut('Escape', () => wallpaper.closePicker())}
	>
		<overlay hexpand vexpand>
			<button
				class="pm-backdrop"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				onclick={() => wallpaper.closePicker()}
			/>
			<box type="overlay" halign="center" valign="center">
				<box
					class="wp-modal-dialog"
					{@attach blurTarget(20)}
					{@attach focusTrap({ autoFocus: false, onEscape: () => wallpaper.closePicker() })}
					orientation="vertical"
					spacing={10}
					width-request={548}
				>
					<centerbox>
						<box type="start" spacing={9} valign="center">
							<MatIcon name="wallpaper" size={24} class="dms-primary-icon" />
							<box orientation="vertical" spacing={0} valign="center">
								<label xalign={0} class="wp-modal-title">Wallpapers</label>
								<label xalign={0} class="wp-modal-sub">Select wallpaper · Dynamic theme extraction</label>
							</box>
						</box>
						<button
							type="end"
							class="wp-modal-close"
							width-request={28}
							height-request={28}
							hexpand={false}
							vexpand={false}
							halign="end"
							valign="center"
							tooltip="Close (Esc)"
							onclick={() => wallpaper.closePicker()}
						>
							<MatIcon name="close" size={15} />
						</button>
					</centerbox>

					<WallpaperPicker columns={3} gridHeight={300} />
				</box>
			</box>
		</overlay>
	</window>
{/if}