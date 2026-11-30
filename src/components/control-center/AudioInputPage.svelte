<script lang="ts">
	import { truncate } from '../../lib/format.js';
	import { audio, control } from '../../services/control.svelte.ts';
	import { ActionRow, MatIcon, MaterialSlider, PopoverHeader } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
	const c = $derived(control.current);
	const activeSource = $derived(c.sources.find((s) => s.isDefault));
	let micDragging = $state(false);
</script>

<PopoverHeader
	title="Audio Input"
	subtitle={truncate(activeSource?.name ?? 'Default Mic', 28)}
	showBack
	{onback}
>
	{#snippet actions()}
		<button class="dms-chip sm" class:on={audio.micMuted} onclick={() => audio.toggleMicMute()}>
			{audio.micMuted ? 'Muted' : 'Active'}
		</button>
	{/snippet}
</PopoverHeader>

<box class="dms-card cc-slider-card" spacing={8} valign="center">
	<button
		class="cc-icon-circle"
		class:on={!audio.micMuted}
		width-request={34}
		height-request={34}
		tooltip="Toggle Mic Mute"
		onclick={() => audio.toggleMicMute()}
	>
		<MatIcon name={audio.micMuted ? 'mic_off' : 'mic'} size={16} />
	</button>
	<MaterialSlider
		min={0}
		max={100}
		step={1}
		wheelStep={5}
		muted={audio.micMuted}
		value={audio.micVolume}
		oninput={(v: number) => audio.setMicVolume(v)}
		ondragstate={(active: boolean) => (micDragging = active)}
	/>
	<label width-request={38} xalign={1} class="dms-pop-sub dms-num" class:dms-accent-text={micDragging}>
		{audio.micVolume}%
	</label>
</box>

<label xalign={0} class="dms-section-label">INPUT DEVICES</label>
<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box class="dms-card" orientation="vertical" spacing={3} valign="start">
		{#each c.sources as src (src.id)}
			{@const pinned = c.pins.sources.includes(src.name)}
			<ActionRow
				selected={src.isDefault}
				tooltip="{src.name} · {src.categoryLabel} · Right-click for actions"
				onclick={() => audio.setDefaultNode(src.id)}
				menuItems={[
					{
						id: 'def',
						label: 'Set as Default Input',
						icon: 'check_circle',
						checked: src.isDefault,
						action: () => audio.setDefaultNode(src.id)
					},
					{
						id: 'pin',
						label: pinned ? 'Unpin Device' : 'Pin to Top',
						icon: 'push_pin',
						checked: pinned,
						action: () => control.togglePin('sources', src.name)
					},
					{ id: 'mute', label: 'Toggle Mic Mute', icon: 'mic_off', action: () => audio.toggleNodeMute(src.id) },
					{ id: 'copy', label: 'Copy Device Name', icon: 'content_copy', action: () => control.copyText(src.name) }
				]}
			>
				<centerbox>
					<box type="start" spacing={10} valign="center">
						<box
							class="cc-device-avatar"
							class:on={src.isDefault}
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							valign="center"
							halign="center"
						>
							<box hexpand vexpand halign="center" valign="center">
								<MatIcon name={src.deviceIcon} size={17} class={src.isDefault ? '' : 'dms-muted'} />
							</box>
						</box>
						<box orientation="vertical" spacing={1} valign="center">
							<box spacing={5} valign="center">
								<label xalign={0} ellipsize="end" max-width-chars={24}>{src.name}</label>
								{#if pinned}
									<MatIcon name="push_pin" size={12} class="dms-primary-icon" />
								{/if}
							</box>
							<label xalign={0} class="dms-pop-sub">
								{src.categoryLabel}{src.isBluetooth ? ' · Bluetooth' : ''}
							</label>
						</box>
					</box>
					{#if src.isDefault}
						<box type="end" valign="center">
							<MatIcon name="check_circle" size={16} class="dms-primary-icon" />
						</box>
					{/if}
				</centerbox>
			</ActionRow>
		{/each}
	</box>
</scrolledwindow>
