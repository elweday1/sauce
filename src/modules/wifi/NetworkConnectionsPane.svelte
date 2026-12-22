<script lang="ts">
	import { onDestroy } from 'svelte';
	import { clipboard } from '#sys/desktop';
	import { openFile } from '#sys/dialog';
	import { exec } from '#sys/process';
	import { scaleDuration } from '#ui/motion';
	import type { ModuleContext } from '#host';
	import { MatIcon } from '#ui';
	import type { NetworkContract, VpnKind } from './deps.types.ts';
	import { getWifiContext } from './index.ts';

	const VPN_KIND_LABELS: Partial<Record<VpnKind, string>> = {
		wireguard: 'WireGuard',
		openvpn: 'OpenVPN',
		ipsec: 'IPsec',
		tailscale: 'Tailscale'
	};

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const network = $derived(resolvedCtx?.useOptional<NetworkContract>('network') ?? null);

	let busyId = $state<string | null>(null);
	let statusBanner = $state<{ kind: 'error' | 'success'; text: string } | null>(null);
	let copiedIpKey = $state<string | null>(null);
	let copyTimer: ReturnType<typeof setTimeout> | null = null;

	onDestroy(() => {
		if (copyTimer !== null) {
			clearTimeout(copyTimer);
			copyTimer = null;
		}
	});

	function copyIpFeedback(key: string, ip: string) {
		clipboard.writeText(ip);
		copiedIpKey = key;
		if (copyTimer !== null) clearTimeout(copyTimer);
		copyTimer = setTimeout(() => {
			copyTimer = null;
			if (copiedIpKey === key) copiedIpKey = null;
		}, 1600);
	}

	const vpnKindLabel = (kind: VpnKind): string => VPN_KIND_LABELS[kind] ?? 'VPN';
	const formatError = (err: unknown): string => (err instanceof Error ? err.message : String(err));

	async function runCommand(argv: readonly string[]): Promise<void> {
		const res = await exec(argv);
		if (!res.ok) {
			throw new Error((res.stderr || res.stdout || `Command failed: ${argv.join(' ')}`).trim());
		}
	}

	async function runNetAction(busyKey: string | null, errPrefix: string, fn: () => Promise<void>): Promise<void> {
		if (busyKey && busyId) return;
		if (busyKey) busyId = busyKey;
		statusBanner = null;
		try {
			await fn();
		} catch (e: unknown) {
			statusBanner = { kind: 'error', text: `${errPrefix}: ${formatError(e)}` };
		} finally {
			if (busyKey) busyId = null;
		}
	}

	const toggleEthernet = () => {
		const eth = network?.ethernet;
		if (!eth?.interfaceName) return;
		return runNetAction('ethernet', 'Ethernet action failed', () =>
			runCommand(['nmcli', 'device', eth.connected ? 'disconnect' : 'connect', eth.interfaceName])
		);
	};

	const handleToggleVpn = (id: string) =>
		network ? runNetAction(`vpn:${id}`, 'VPN toggle failed', () => network.toggleVpn(id)) : undefined;

	const handleSetAirplaneMode = (next: boolean) =>
		network ? runNetAction(null, 'Airplane mode failed', () => network.setAirplaneMode(next)) : undefined;

	const handleSetWwanEnabled = (next: boolean) =>
		network?.wwan ? runNetAction(null, 'Mobile broadband failed', () => network.wwan!.setEnabled(next)) : undefined;

	const importVpnProfile = () =>
		runNetAction('import-vpn', 'Import failed', async () => {
			const files = await openFile({
				title: 'Import VPN Profile (.conf or .ovpn)',
				filters: [{ name: 'VPN Profiles (*.conf, *.ovpn)', patterns: ['*.conf', '*.ovpn'] }]
			});
			const path = files?.[0];
			if (!path) return;
			const kind = path.toLowerCase().endsWith('.ovpn') ? 'openvpn' : 'wireguard';
			await runCommand(['nmcli', 'connection', 'import', 'type', kind, 'file', path]);
			statusBanner = { kind: 'success', text: `Imported ${kind === 'openvpn' ? 'OpenVPN' : 'WireGuard'} profile` };
		});
</script>

{#snippet iconWell(name: string, extraClass = '')}
	<box
		type="prefix"
		class={`m3-pref-icon-well${extraClass ? ` ${extraClass}` : ''}`}
		hexpand={false}
		vexpand={false}
		width-request={34}
		height-request={34}
		valign="center"
		halign="center"
	>
		<MatIcon {name} size={17} center />
	</box>
{/snippet}

{#snippet copyIpBtn(key: string, ip: string, label: string, ariaLabel: string, iconSize: number)}
	<button
		class="shell-chip sm"
		class:on={copiedIpKey === key}
		valign="center"
		focusable
		aria-label={ariaLabel}
		tooltip={`Copy ${ip}`}
		onclick={() => copyIpFeedback(key, ip)}
	>
		<box spacing={4} valign="center">
			<MatIcon name={copiedIpKey === key ? 'check' : 'content_copy'} size={iconSize} />
			<label>{copiedIpKey === key ? 'Copied' : label}</label>
		</box>
	</button>
{/snippet}

<box orientation="vertical" spacing={0} hexpand={true}>
	{#if !network}
		<adw-statuspage
			class="compact"
			icon-name="network-offline-symbolic"
			title="NetworkManager Unavailable"
			description="Enable the network provider to manage Ethernet, VPN, and radio settings."
		/>
	{:else}
		<revealer
			reveal-child={Boolean(statusBanner)}
			transition-type="slide-down"
			transition-duration={scaleDuration(180)}
		>
			<box
				class="shell-card compact wifi-pane-banner {statusBanner?.kind === 'success' ? 'wifi-success-banner' : 'wifi-error-banner'}"
				spacing={8}
				margin-bottom={14}
				valign="center"
				accessible-role="alert"
			>
				<MatIcon
					name={statusBanner?.kind === 'success' ? 'check_circle' : 'error'}
					size={16}
					class={statusBanner?.kind === 'success' ? 'shell-good-icon' : 'shell-danger-icon'}
				/>
				<label xalign={0} hexpand wrap class="wifi-banner-msg">{statusBanner?.text ?? ''}</label>
				<button class="shell-icon-btn sm" focusable aria-label="Dismiss status message" onclick={() => (statusBanner = null)}>
					<MatIcon name="close" size={14} />
				</button>
			</box>
		</revealer>

		<box orientation="vertical" spacing={16} hexpand={true}>
			<!-- Wired Ethernet -->
			<adw-preferencesgroup title="Wired Ethernet" description="Physical LAN interfaces managed by NetworkManager">
				{#if network.ethernet.available}
					<adw-actionrow
						title={network.ethernet.interfaceName || 'Ethernet'}
						subtitle={network.ethernet.connected
							? [
									'Connected',
									network.ethernet.speedMbps > 0 ? `${network.ethernet.speedMbps} Mbps` : '',
									network.ethernet.ipAddress || '',
									network.ethernet.metered ? 'Metered' : ''
								]
									.filter(Boolean)
									.join(' · ')
							: 'Cable unplugged or disconnected'}
					>
						{@render iconWell(
							network.ethernet.connected ? 'lan' : 'settings_ethernet',
							network.ethernet.connected ? 'wifi-conn-well active' : 'wifi-conn-well'
						)}
						<box type="suffix" spacing={6} valign="center">
							<label
								label={network.ethernet.connected ? 'Active' : 'Idle'}
								class={network.ethernet.connected ? 'm3-prot-pill' : 'm3-source-pill'}
							/>
							{#if network.ethernet.connected && network.ethernet.ipAddress}
								{@render copyIpBtn('eth', network.ethernet.ipAddress, 'Copy IP', `Copy Ethernet IP ${network.ethernet.ipAddress}`, 13)}
							{/if}
							<button
								class="m3-seg-btn"
								focusable
								sensitive={busyId === null}
								aria-label={network.ethernet.connected ? 'Disconnect Ethernet' : 'Connect Ethernet'}
								tooltip={network.ethernet.connected ? 'Disconnect wired interface' : 'Connect wired interface'}
								onclick={() => void toggleEthernet()}
							>
								<label
									label={busyId === 'ethernet'
										? network.ethernet.connected ? 'Disconnecting…' : 'Connecting…'
										: network.ethernet.connected ? 'Disconnect' : 'Connect'}
								/>
							</button>
						</box>
					</adw-actionrow>
				{:else}
					<adw-actionrow
						title="No Wired Interface Detected"
						subtitle="Plug in an Ethernet cable or USB-C dock adapter to configure wired networking"
					>
						{@render iconWell('settings_ethernet')}
					</adw-actionrow>
				{/if}
			</adw-preferencesgroup>

			<!-- VPN Connections -->
			<adw-preferencesgroup title="VPN & Tunnels" description="WireGuard, OpenVPN, IPsec, and Tailscale profiles">
				{#each network.vpns as vpn (vpn.id)}
					<adw-switchrow
						title={vpn.name}
						subtitle={[
							vpnKindLabel(vpn.kind),
							vpn.connecting ? 'Connecting…' : vpn.active ? 'Connected' : 'Disconnected',
							vpn.ipAddress || ''
						]
							.filter(Boolean)
							.join(' · ')}
						active={vpn.active}
						sensitive={busyId === null}
						onchange={(next: boolean) => {
							if (next !== vpn.active) void handleToggleVpn(vpn.id);
						}}
					>
						{@render iconWell(vpn.active ? 'vpn_lock' : 'vpn_key', vpn.active ? 'wifi-conn-well active' : 'wifi-conn-well')}
						{#if vpn.connecting || (vpn.active && vpn.ipAddress)}
							<box type="suffix" spacing={6} valign="center">
								{#if vpn.connecting}
									<label label="Connecting…" class="m3-iso-pill" />
								{:else if vpn.ipAddress}
									{@render copyIpBtn(vpn.id, vpn.ipAddress, vpn.ipAddress, `Copy ${vpn.name} IP ${vpn.ipAddress}`, 12)}
								{/if}
							</box>
						{/if}
					</adw-switchrow>
				{/each}

				<adw-actionrow
					title={network.vpns.length === 0 ? 'No VPN Profiles Configured' : 'Import VPN Configuration'}
					subtitle={network.vpns.length === 0
						? 'Import a WireGuard (.conf) or OpenVPN (.ovpn) file to get started'
						: 'Add a WireGuard (.conf) or OpenVPN (.ovpn) profile via NetworkManager'}
					activatable={network.vpns.length > 0}
					sensitive={network.vpns.length === 0 || busyId === null}
					onactivated={() => {
						if (network.vpns.length > 0) void importVpnProfile();
					}}
				>
					{@render iconWell(network.vpns.length === 0 ? 'vpn_lock' : 'add_circle')}
					<button
						type="suffix"
						class={network.vpns.length === 0 ? 'shell-btn primary' : 'm3-seg-btn'}
						valign="center"
						focusable
						sensitive={busyId === null}
						aria-label={network.vpns.length === 0 ? 'Import VPN profile' : 'Import VPN configuration'}
						tooltip="Import a WireGuard (.conf) or OpenVPN (.ovpn) profile"
						onclick={() => void importVpnProfile()}
					>
						<label label={busyId === 'import-vpn' ? 'Importing…' : network.vpns.length === 0 ? 'Import Profile…' : 'Import…'} />
					</button>
				</adw-actionrow>
			</adw-preferencesgroup>

			<!-- Radios & Airplane Mode -->
			<adw-preferencesgroup title="Radios & Mobile" description="Global wireless radio controls">
				<adw-switchrow
					title="Airplane Mode"
					subtitle="Disable Wi-Fi, Bluetooth, and mobile broadband radios"
					active={network.airplaneMode}
					onchange={(next: boolean) => {
						if (next !== network.airplaneMode) void handleSetAirplaneMode(next);
					}}
				>
					{@render iconWell('airplanemode_active', network.airplaneMode ? 'wifi-conn-well warn' : 'wifi-conn-well')}
				</adw-switchrow>

				{#if network.wwan?.available}
					<adw-switchrow
						title="Mobile Broadband"
						subtitle={[network.wwan.carrier || 'Cellular', network.wwan.tech || ''].filter(Boolean).join(' · ')}
						active={network.wwan.enabled}
						onchange={(next: boolean) => {
							if (network.wwan && next !== network.wwan.enabled) void handleSetWwanEnabled(next);
						}}
					>
						{@render iconWell('signal_cellular_alt', network.wwan.enabled ? 'wifi-conn-well active' : 'wifi-conn-well')}
					</adw-switchrow>
				{/if}
			</adw-preferencesgroup>
		</box>
	{/if}
</box>
