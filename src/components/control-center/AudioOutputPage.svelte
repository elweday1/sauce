<script lang="ts">
	import { truncate } from '../../lib/format.js';
	import { audio, control } from '../../services/control.svelte.ts';
	import { ActionRow, MatIcon, MaterialSlider, PopoverHeader } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
	const c = $derived(control.current);
	const activeSink = $derived(c.sinks.find((s) => s.isDefault));
	const volIcon = $derived(
		audio.muted || audio.volume === 0
			? 'volume_off'
			: audio.volume < 35
				? 'volume_mute'
				: audio.volume < 70
					? 'volume_down'
					: 'volume_up'
	);
	let volDragging = $state(false);
</script>

<PopoverHeader
	title="Audio Output"
	subtitle={truncate(activeSink?.name ?? 'Default Sink', 28)}
	showBack
	{onback}
>
	{#snippet actions()}
		<button class="dms-chip sm" class:on={audio.monoAudio} onclick={() => audio.toggleMonoAudio()}>
			Mono
		</button>
	{/snippet}
</PopoverHeader>

<box class="dms-card cc-slider-card" spacing={8} valign="center">
	<button
		class="cc-icon-circle"
		class:on={!audio.muted}
		width-request={34}
		height-request={34}
		tooltip="Toggle Mute"
		onclick={() => audio.toggleMute()}
	>
		<MatIcon name={volIcon} size={16} />
	</button>
	<MaterialSlider
		min={0}
		max={100}
		step={1}
		wheelStep={5}
		muted={audio.muted}
		value={audio.volume}
		oninput={(v: number) => audio.setVolume(v)}
		ondragstate={(active: boolean) => (volDragging = active)}
	/>
	<label width-request={38} xalign={1} class="dms-pop-sub dms-num" class:dms-accent-text={volDragging}>
		{audio.volume}%
	</label>
</box>

<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box orientation="vertical" spacing={6} valign="start">
		<label xalign={0} class="dms-section-label">OUTPUT DEVICES</label>
		<box class="dms-card compact" orientation="vertical" spacing={2}>
			{#each c.sinks as sink (sink.id)}
				{@const pinned = c.pins.sinks.includes(sink.name)}
				<ActionRow
					selected={sink.isDefault}
					tooltip="{sink.name} · {sink.categoryLabel} · Right-click for actions"
					onclick={() => audio.setDefaultNode(sink.id)}
					menuItems={[
						{
							id: 'def',
							label: 'Set as Default Output',
							icon: 'check_circle',
							checked: sink.isDefault,
							action: () => audio.setDefaultNode(sink.id)
						},
						{
							id: 'pin',
							label: pinned ? 'Unpin Device' : 'Pin to Top',
							icon: 'push_pin',
							checked: pinned,
							action: () => control.togglePin('sinks', sink.name)
						},
						{ id: 'mute', label: 'Toggle Device Mute', icon: 'volume_off', action: () => audio.toggleNodeMute(sink.id) },
						{ id: 'copy', label: 'Copy Device Name', icon: 'content_copy', action: () => control.copyText(sink.name) }
					]}
				>
					<centerbox>
						<box type="start" spacing={8} valign="center">
							<box
								class="cc-device-avatar"
								class:on={sink.isDefault}
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								valign="center"
								halign="center"
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name={sink.deviceIcon} size={15} class={sink.isDefault ? '' : 'dms-muted'} />
								</box>
							</box>
							<box spacing={6} valign="center">
								<label xalign={0} ellipsize="end" max-width-chars={21}>{sink.name}</label>
								{#if pinned}
									<MatIcon name="push_pin" size={12} class="dms-primary-icon" />
								{/if}
								<label xalign={0} class="dms-pop-sub">
									· {sink.isBluetooth ? 'BT' : sink.categoryLabel}
								</label>
							</box>
						</box>
						{#if sink.isDefault}
							<box type="end" valign="center">
								<MatIcon name="check_circle" size={15} class="dms-primary-icon" />
							</box>
						{/if}
					</centerbox>
				</ActionRow>
			{/each}
		</box>

		{#if audio.streams.length > 0}
			<label xalign={0} class="dms-section-label">APP MIXER ({audio.streams.length})</label>
			<box class="dms-card compact" orientation="vertical" spacing={6}>
				{#each audio.streams as st (st.id)}
					<ActionRow
						showMenuButton={true}
						tooltip="{st.name}{st.mediaName ? ` · ${st.mediaName}` : ''} ({st.volume}%) · Right-click to route or mute"
						menuItems={[
							{
								id: 'mute',
								label: st.muted ? 'Unmute App' : 'Mute App',
								icon: st.muted ? 'volume_up' : 'volume_off',
								checked: st.muted,
								action: () => audio.toggleStreamMute(st.id)
							},
							{
								id: 'reset',
								label: 'Reset Volume (100%)',
								icon: 'restart_alt',
								action: () => audio.setStreamVolume(st.id, 100)
							},
							...(c.sinks.length > 1 && st.pactlIndex !== undefined
								? [
										{ id: 'sep-route', label: '', separator: true },
										{ id: 'hdr-route', label: 'Route Output To', section: true },
										...c.sinks
											.filter((s) => Boolean(s.nodeName))
											.map((sink) => ({
												id: `route-${sink.id}`,
												label: truncate(sink.name, 26),
												icon: sink.deviceIcon,
												action: () => audio.moveStreamToSink(st.id, sink.nodeName!)
											}))
									]
								: []),
							{ id: 'sep-copy', label: '', separator: true },
							{ id: 'copy', label: 'Copy App Name', icon: 'content_copy', action: () => control.copyText(st.name) }
						]}
					>
						<box spacing={8} valign="center" hexpand>
							<button
								class="cc-icon-circle"
								class:on={!st.muted && st.active}
								width-request={30}
								height-request={30}
								tooltip={st.muted ? `Unmute ${st.name}` : `Mute ${st.name}`}
								onclick={() => audio.toggleStreamMute(st.id)}
							>
								<MatIcon name={st.muted ? 'volume_off' : 'graphic_eq'} size={15} />
							</button>
							<box orientation="vertical" spacing={2} hexpand>
								<centerbox>
									<box type="start" spacing={5} valign="center">
										<label xalign={0} ellipsize="end" max-width-chars={18}>{st.name}</label>
										{#if st.mediaName}
											<label xalign={0} class="dms-pop-sub" ellipsize="end" max-width-chars={14}>
												· {st.mediaName}
											</label>
										{/if}
									</box>
									<label type="end" width-request={36} xalign={1} class="dms-pop-sub dms-num">
										{st.muted ? 'Muted' : `${st.volume}%`}
									</label>
								</centerbox>
								<MaterialSlider
									size="xs"
									min={0}
									max={100}
									step={1}
									wheelStep={5}
									muted={st.muted}
									value={st.volume}
									oninput={(v: number) => audio.setStreamVolume(st.id, v)}
								/>
							</box>
						</box>
					</ActionRow>
				{/each}
			</box>
		{/if}
	</box>
</scrolledwindow>
