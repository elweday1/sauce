<script lang="ts">
	import { animatePopover } from 'svelte-gjs';
	import {
		ContextMenu,
		MatIcon,
		PopoverHeader,
		type ContextMenuApi,
		type ContextMenuItem
	} from '../shell/index.js';
	import { control } from '../services/control.svelte.ts';

	let ctxMenu: ContextMenuApi | null = null;
	const c = $derived(control.current);
	const anyActive = $derived(c.micActive || c.cameraActive || c.screenShareActive);

	const ctxItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Privacy Sensors', section: true },
		{
			id: 'mic',
			label: c.micMuted ? 'Unmute Microphone' : 'Mute Microphone',
			icon: c.micMuted ? 'mic' : 'mic_off',
			checked: c.micMuted,
			action: () => control.toggleMicMute()
		},
		{ id: 'sep1', label: '', separator: true },
		{ id: 'settings', label: 'Open Audio Settings', icon: 'settings', action: () => control.openSettings() }
	]);
</script>

{#if anyActive}
	{@const activeCount = (c.micActive ? 1 : 0) + (c.cameraActive ? 1 : 0) + (c.screenShareActive ? 1 : 0)}
	<menubutton
		class="dms-pill warn"
		class:icon-only={activeCount === 1}
		tooltip="Active Privacy Sensors (Right-click: Quick Actions)"
		onrightclick={() => ctxMenu?.open()}
	>
		<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />
		<box spacing={5} valign="center" halign="center">
			{#if c.micActive}
				<MatIcon name="mic" size={15} filled class="dms-warn-icon" />
			{/if}
			{#if c.cameraActive}
				<MatIcon name="videocam" size={15} filled class="dms-warn-icon" />
			{/if}
			{#if c.screenShareActive}
				<MatIcon name="screen_share" size={15} filled class="dms-warn-icon" />
			{/if}
		</box>

		<popover {@attach animatePopover()} class="dms-popover" position="bottom" has-arrow={false}>
			<box orientation="vertical" spacing={10} width-request={268}>
				<PopoverHeader icon="shield" title="Privacy" subtitle="In use right now" />
				<box class="dms-card" orientation="vertical" spacing={8}>
					{#if c.micActive}
						<centerbox>
							<box type="start" spacing={8} valign="center">
								<MatIcon name={c.micMuted ? 'mic_off' : 'mic'} size={16} filled class="dms-warn-icon" />
								<box orientation="vertical" spacing={1}>
									<label xalign={0}>Microphone</label>
									{#if c.micApps.length > 0}
										<label xalign={0} class="dms-pop-sub" ellipsize="end">{c.micApps.join(', ')}</label>
									{/if}
								</box>
							</box>
							<button type="end" class="dms-chip" class:on={c.micMuted} onclick={() => control.toggleMicMute()}>
								{c.micMuted ? 'Unmute' : 'Mute'}
							</button>
						</centerbox>
					{/if}
					{#if c.cameraActive}
						<box spacing={8} valign="center">
							<MatIcon name="videocam" size={16} filled class="dms-warn-icon" />
							<box orientation="vertical" spacing={1}>
								<label xalign={0}>Camera</label>
								{#if c.cameraApps.length > 0}
									<label xalign={0} class="dms-pop-sub" ellipsize="end">{c.cameraApps.join(', ')}</label>
								{/if}
							</box>
						</box>
					{/if}
					{#if c.screenShareActive}
						<box spacing={8} valign="center">
							<MatIcon name="screen_share" size={16} filled class="dms-warn-icon" />
							<box orientation="vertical" spacing={1}>
								<label xalign={0}>Screen Sharing</label>
								{#if c.screenShareApps.length > 0}
									<label xalign={0} class="dms-pop-sub" ellipsize="end">{c.screenShareApps.join(', ')}</label>
								{/if}
							</box>
						</box>
					{/if}
				</box>
			</box>
		</popover>
	</menubutton>
{/if}
