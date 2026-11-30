<script lang="ts">
	import { truncate } from '../../lib/format.js';
	import { control, network } from '../../services/control.svelte.ts';
	import { ActionRow, MatIcon, PopoverHeader } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
	const activeVpns = $derived(network.vpnProfiles.filter((v) => v.active));
</script>

<PopoverHeader
	title="VPN"
	subtitle={activeVpns.length > 0
		? `Connected: ${activeVpns[0].name}`
		: `${network.vpnProfiles.length} profile${network.vpnProfiles.length === 1 ? '' : 's'}`}
	showBack
	{onback}
>
	{#snippet actions()}
		<button class="dms-icon-btn sm" tooltip="Refresh VPN Profiles" onclick={() => network.refresh(true)}>
			<MatIcon name="refresh" size={16} />
		</button>
		{#if activeVpns.length > 0}
			<button class="dms-chip sm on" onclick={() => network.disconnectAllVpn()}>
				Disconnect
			</button>
		{/if}
	{/snippet}
</PopoverHeader>

<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box class="dms-card" orientation="vertical" spacing={3} valign="start">
		{#each network.vpnProfiles as prof (prof.uuid)}
			<ActionRow
				selected={prof.active}
				tooltip="{prof.name} ({prof.type}) · Right-click for actions"
				onclick={() => network.toggleVpn(prof.uuid, prof.active)}
				menuItems={[
					{
						id: 'toggle',
						label: prof.active ? 'Disconnect' : 'Connect',
						icon: prof.active ? 'link_off' : 'vpn_key',
						action: () => network.toggleVpn(prof.uuid, prof.active)
					},
					{ id: 'copy', label: 'Copy Profile UUID', icon: 'content_copy', action: () => control.copyText(prof.uuid) }
				]}
			>
				<centerbox>
					<box type="start" spacing={10} valign="center">
						<MatIcon name="vpn_key" size={16} class={prof.active ? 'dms-primary-icon' : 'dms-muted'} />
						<box orientation="vertical" spacing={1}>
							<label xalign={0}>{truncate(prof.name, 22)}</label>
							<label xalign={0} class="dms-pop-sub">{prof.type.toUpperCase()}</label>
						</box>
					</box>
					<box type="end" valign="center">
						<label class="dms-badge" class:accent={prof.active}>
							{prof.active ? 'Active' : 'Saved'}
						</label>
					</box>
				</centerbox>
			</ActionRow>
		{/each}
		{#if network.vpnProfiles.length === 0}
			<box orientation="vertical" spacing={6} halign="center" margin={24}>
				<MatIcon name="vpn_lock" size={26} class="dms-muted" />
				<label class="dms-muted">No NetworkManager VPN profiles found</label>
			</box>
		{/if}
	</box>
</scrolledwindow>
