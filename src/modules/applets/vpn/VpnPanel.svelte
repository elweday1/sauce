<script lang="ts">
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import type { NetworkContract, VpnEntry } from '#modules/nm/types';
	import { announce, copyToClipboard, focusOnMount, setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import { ActionRow, MatIcon, PopoverHeader, truncate } from '#ui';
	import { formatVpnKind, getVpnContext, type VpnModuleConfig } from './index.ts';

	let {
		presentation = 'subpage',
		onBack,
		onback,
		ctx,
		network: networkProp
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<VpnModuleConfig>;
		network?: NetworkContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getVpnContext());
	const network = $derived(networkProp ?? resolvedCtx?.useOptional<NetworkContract>('network') ?? null);
	const inputMode = $derived(resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const vpns = $derived<VpnEntry[]>(network?.vpns ?? []);
	const activeVpns = $derived(vpns.filter((v) => v.active));

	const pendingVpnSecret = $derived(
		network?.pendingSecret?.isVpn ? network.pendingSecret : null
	);
	let vpnSecretInput = $state('');
	let showVpnSecret = $state(false);
	let lastVpnSecretId = '';

	$effect(() => {
		const id = pendingVpnSecret?.id ?? '';
		if (id !== lastVpnSecretId) {
			lastVpnSecretId = id;
			vpnSecretInput = '';
			showVpnSecret = false;
		}
	});

	$effect(() => {
		if (pendingVpnSecret && inputMode?.tabletMode && inputMode.showOsk) {
			void inputMode.showOsk();
		}
	});

	let busyIds = $state<Record<string, boolean>>({});
	let disconnectingAll = $state(false);
	let panelWidget: any = null;

	function iconForKind(kind: VpnEntry['kind']): string {
		if (kind === 'tailscale') return 'hub';
		if (kind === 'wireguard') return 'shield';
		return 'vpn_key';
	}

	async function toggleProfile(prof: VpnEntry) {
		if (!network || busyIds[prof.id]) return;
		busyIds = { ...busyIds, [prof.id]: true };
		const willConnect = !prof.active;
		try {
			await network.toggleVpn(prof.id);
			announce(
				panelWidget,
				`${prof.name} ${willConnect ? 'connected' : 'disconnected'}`,
				'medium'
			);
		} catch {
			announce(panelWidget, `Failed to toggle ${prof.name}`, 'high');
		} finally {
			busyIds = { ...busyIds, [prof.id]: false };
		}
	}

	async function disconnectAll() {
		if (!network || disconnectingAll || activeVpns.length === 0) return;
		disconnectingAll = true;
		try {
			await network.disconnectAllVpns?.();
			announce(panelWidget, 'Disconnected all VPN tunnels', 'medium');
		} finally {
			disconnectingAll = false;
		}
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="vpn-panel"
	orientation="vertical"
	spacing={10}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	width-request={presentation === 'popover' ? 320 : undefined}
	accessible-role="region"
	aria-label="VPN, WireGuard, and Tailscale profiles"
>
	<PopoverHeader
		title="VPN Tunnels"
		subtitle={activeVpns.length > 0
			? `Connected: ${activeVpns.map((v) => v.name).join(', ')}`
			: `${vpns.length} profile${vpns.length === 1 ? '' : 's'}`}
		icon="vpn_key"
		{showBack}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if activeVpns.length > 0}
				<button
					class="shell-btn danger vpn-disconnect-all"
					disabled={disconnectingAll}
					focusable
					aria-label="Disconnect all active VPN tunnels"
					onclick={() => void disconnectAll()}
				>
					{disconnectingAll ? 'Disconnecting…' : 'Disconnect All'}
				</button>
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if pendingVpnSecret && network?.respondToSecret}
		<box class="shell-card accent compact" orientation="vertical" spacing={8} accessible-role="alert">
			<box spacing={8} valign="center">
				<MatIcon name="vpn_key" size={16} class="shell-primary-icon" />
				<box orientation="vertical" spacing={1} hexpand>
					<label xalign={0} class="shell-pop-title">VPN Secret Required: {pendingVpnSecret.connectionId}</label>
					<label xalign={0} class="shell-pop-sub">
						Enter {pendingVpnSecret.secretKey} to connect
					</label>
				</box>
			</box>
			<box spacing={6} valign="center">
				<entry
					{@attach focusOnMount(60)}
					class="shell-entry"
					hexpand
					visibility={showVpnSecret}
					aria-label={`VPN secret for ${pendingVpnSecret.connectionId}`}
					placeholder-text="Enter VPN password or token…"
					value={vpnSecretInput}
					oninput={(v: string) => (vpnSecretInput = v)}
					onactivate={() => {
						if (vpnSecretInput.length > 0) network.respondToSecret?.(true, vpnSecretInput);
					}}
				/>
				<button
					class="shell-icon-btn sm"
					focusable
					aria-label={showVpnSecret ? 'Hide password' : 'Show password'}
					aria-pressed={showVpnSecret}
					onclick={() => (showVpnSecret = !showVpnSecret)}
				>
					<MatIcon name={showVpnSecret ? 'visibility_off' : 'visibility'} size={15} />
				</button>
			</box>
			<box spacing={6} halign="end">
				<button class="shell-chip sm" focusable onclick={() => network.respondToSecret?.(false)}>
					Cancel
				</button>
				<button
					class="shell-btn primary"
					focusable
					disabled={vpnSecretInput.length === 0}
					onclick={() => network.respondToSecret?.(true, vpnSecretInput)}
				>
					Submit
				</button>
			</box>
		</box>
	{/if}

	<scrolledwindow
		vexpand={presentation === 'tab'}
		max-content-height={presentation === 'popover' || presentation === 'subpage' ? 240 : undefined}
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box class="shell-card compact" orientation="vertical" spacing={4} valign="start">
			{#if vpns.length === 0}
				<box orientation="vertical" spacing={6} halign="center" margin={22}>
					<MatIcon name="vpn_lock" size={26} class="shell-muted" />
					<label class="shell-muted">No VPN, WireGuard, or Tailscale profiles found</label>
				</box>
			{:else}
				{#each vpns as prof (prof.id)}
					{@const isBusy = Boolean(busyIds[prof.id] || prof.connecting)}
					<ActionRow
						selected={prof.active}
						disabled={isBusy}
						label={`${prof.name} (${formatVpnKind(prof.kind)}, ${prof.active ? 'connected' : 'disconnected'})`}
						tooltip={`${prof.name} · ${formatVpnKind(prof.kind)}${prof.ipAddress ? ` · ${prof.ipAddress}` : ''}`}
						onclick={() => void toggleProfile(prof)}
						menuItems={[
							{
								id: 'toggle',
								label: prof.active ? 'Disconnect' : 'Connect',
								icon: prof.active ? 'link_off' : 'vpn_key',
								danger: prof.active,
								action: () => void toggleProfile(prof)
							},
							...(prof.ipAddress
								? [
										{
											id: 'copy-ip',
											label: 'Copy Tunnel IP',
											icon: 'content_copy',
											subtitle: prof.ipAddress,
											action: () => {
												copyToClipboard(prof.ipAddress!);
												announce(panelWidget, `Copied ${prof.ipAddress}`, 'medium');
											}
										}
									]
								: []),
							{
								id: 'copy-id',
								label: 'Copy Profile ID',
								icon: 'tag',
								action: () => {
									copyToClipboard(prof.id);
									announce(panelWidget, 'Copied VPN profile ID', 'medium');
								}
							}
						]}
					>
						<centerbox>
							<box type="start" spacing={10} valign="center">
								<MatIcon
									name={iconForKind(prof.kind)}
									size={16}
									filled={prof.active}
									class={prof.active ? 'shell-primary-icon' : 'shell-muted'}
								/>
								<box orientation="vertical" spacing={1}>
									<label xalign={0} class="vpn-name">{truncate(prof.name, 22)}</label>
									<label xalign={0} class="shell-pop-sub shell-num">
										{formatVpnKind(prof.kind)}{prof.ipAddress ? ` · ${prof.ipAddress}` : ''}
									</label>
								</box>
							</box>
							<box type="end" valign="center">
								<label
									class="shell-badge"
									class:accent={prof.active}
									class:warn={isBusy}
								>
									{isBusy ? 'Busy' : prof.active ? 'Active' : 'Saved'}
								</label>
							</box>
						</centerbox>
					</ActionRow>
				{/each}
			{/if}
		</box>
	</scrolledwindow>
</box>
