<script lang="ts">
	/**
	 * Shared Audio Endpoint & Port List (`src/modules/audio/AudioDeviceList.svelte`).
	 *
	 * Renders both Output Devices + Output Port (`AudioPanel`) and Input Devices + Input Port
	 * (`AudioInputPanel`), preserving exact CSS classes, context menus, and AT-SPI2 semantics.
	 */
	import { clipboard } from '#sys/desktop';
	import { ActionRow, EmptyState, MatIcon } from '#ui';
	import type { AudioEndpoint, AudioPortInfo } from './deps.types.ts';

	let {
		kind,
		endpoints,
		activeEndpoint = null,
		ports = [],
		nameMaxChars,
		portMaxChars,
		resolveIcon,
		resolveCategory,
		onSelectEndpoint,
		onSelectPort
	}: {
		kind: 'sink' | 'source';
		endpoints: readonly AudioEndpoint[];
		activeEndpoint?: AudioEndpoint | null;
		ports?: readonly AudioPortInfo[];
		nameMaxChars?: number;
		portMaxChars?: number;
		resolveIcon: (ep: AudioEndpoint) => string;
		resolveCategory: (ep: AudioEndpoint) => string;
		onSelectEndpoint: (ep: AudioEndpoint) => void;
		onSelectPort: (endpointId: number | string, port: AudioPortInfo, isActive: boolean) => void;
	} = $props();

	const isSink = $derived(kind === 'sink');
	const availablePorts = $derived(ports.filter((p) => p.available));
</script>

<box orientation="vertical" spacing={isSink ? 5 : 8}>
	{#if isSink}
		<centerbox>
			<label type="start" xalign={0} class="shell-section-label">OUTPUTS</label>
			{#if endpoints.length > 1}
				<label type="end" class="shell-pop-sub shell-num">{endpoints.length}</label>
			{/if}
		</centerbox>
	{:else}
		<label xalign={0} class="shell-section-label">INPUT DEVICES ({endpoints.length})</label>
	{/if}

	{#if endpoints.length === 0}
		<EmptyState
			class={isSink ? 'shell-card audio-empty-state' : 'shell-card audio-input-empty'}
			icon={isSink ? 'speaker' : 'mic_none'}
			iconSize={isSink ? 20 : 22}
			title={isSink ? 'No Output Devices' : 'No microphones detected'}
			subtitle={isSink ? 'Connect speakers, headphones, or HDMI audio to select an output.' : ''}
			maxWidthChars={30}
		/>
	{:else}
		<box
			class={isSink ? 'shell-card compact audio-list-card' : 'shell-card compact'}
			orientation="vertical"
			spacing={2}
			accessible-role={isSink ? undefined : 'listbox'}
			aria-label={isSink ? undefined : 'Input devices'}
		>
			{#each endpoints as ep (ep.id)}
				{@const icon = resolveIcon(ep)}
				{@const cat = resolveCategory(ep)}
				{@const badgeClass = isSink ? 'audio-device-badge' : 'cc-device-avatar'}
				{@const badgeSize = isSink ? 30 : 28}
				<ActionRow
					showMenuButton={!isSink}
					selected={ep.isDefault}
					label={`${ep.name}, ${cat}${ep.isDefault ? (isSink ? ', default output' : ', default input') : ''}`}
					tooltip={`${ep.name} · ${cat}`}
					onclick={() => onSelectEndpoint(ep)}
					menuItems={[
						{
							id: 'def',
							label: isSink ? 'Set as Default Output' : 'Set as Default Input',
							icon: 'check_circle',
							checked: ep.isDefault,
							action: () => onSelectEndpoint(ep)
						},
						{
							id: 'copy',
							label: 'Copy Device Name',
							icon: 'content_copy',
							action: () => clipboard.writeText(ep.name)
						}
					]}
				>
					<box spacing={8} valign="center">
						<box spacing={isSink ? 9 : 8} valign="center" hexpand={true}>
							<box
								class={badgeClass}
								class:on={ep.isDefault}
								width-request={badgeSize}
								height-request={badgeSize}
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
							>
								<MatIcon name={icon} size={15} center class={ep.isDefault ? '' : 'shell-muted'} />
							</box>
							<box orientation="vertical" spacing={0} hexpand={true} valign="center">
								<label
									xalign={0}
									hexpand={true}
									class={isSink ? 'audio-row-title' : ''}
									class:selected={isSink && ep.isDefault}
									ellipsize="end"
									width-chars={isSink ? 1 : undefined}
									max-width-chars={nameMaxChars}
								>
									{ep.name}
								</label>
								<label xalign={0} hexpand={true} class="shell-pop-sub">
									{ep.isBluetooth ? 'Bluetooth' : cat}{ep.muted
										? ' · Muted'
										: ep.volume !== undefined
											? ` · ${ep.volume}%`
											: ''}
								</label>
							</box>
						</box>
						{#if ep.isDefault}
							<box spacing={5} valign="center" hexpand={false}>
								{#if !isSink}
									<label class="shell-badge accent">Active</label>
								{/if}
								<MatIcon
									name={isSink ? 'check' : 'check_circle'}
									size={isSink ? 16 : 15}
									class="shell-primary-icon"
								/>
							</box>
						{/if}
					</box>
				</ActionRow>
			{/each}
		</box>
	{/if}
</box>

{#if activeEndpoint && availablePorts.length > 1}
	<box orientation="vertical" spacing={5}>
		<label xalign={0} class="shell-section-label">{isSink ? 'OUTPUT PORT' : 'INPUT PORT'}</label>
		<box
			class="shell-card compact"
			orientation="vertical"
			spacing={2}
			accessible-role={isSink ? undefined : 'listbox'}
			aria-label={isSink ? undefined : 'Input ports'}
		>
			{#each availablePorts as port (port.name)}
				{@const isActivePort = activeEndpoint.activePort === port.name}
				<button
					class="shell-list-btn"
					class:selected={isActivePort}
					focusable
					role="option"
					aria-selected={isActivePort}
					aria-label={isSink
						? `Switch output port to ${port.description}`
						: `Use input port ${port.description}`}
					tooltip={port.description}
					onclick={() => onSelectPort(activeEndpoint.id, port, isActivePort)}
				>
					<centerbox>
						<box type="start" spacing={6} valign="center">
							<MatIcon
								name="settings_input_component"
								size={14}
								class={isActivePort ? 'shell-primary-icon' : 'shell-muted'}
							/>
							<label
								xalign={0}
								ellipsize="end"
								width-chars={isSink ? 1 : undefined}
								max-width-chars={portMaxChars ?? nameMaxChars}
							>
								{port.description}
							</label>
						</box>
						{#if isActivePort}
							<MatIcon type="end" name="check_circle" size={14} class="shell-primary-icon" />
						{/if}
					</centerbox>
				</button>
			{/each}
		</box>
	</box>
{/if}
