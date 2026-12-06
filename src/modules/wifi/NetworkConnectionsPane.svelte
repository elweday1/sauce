<script lang="ts">
	import { openFile } from '#sys/dialog';
	import { exec } from '#sys/process';
	import type { ModuleContext } from '#host';
	import { MatIcon } from '#ui';
	import type { NetworkContract, VpnKind } from './deps.types.ts';
	import { getWifiContext } from './index.ts';

	let { ctx }: { ctx?: ModuleContext<any> | null } = $props();

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const network = $derived(resolvedCtx?.useOptional<NetworkContract>('network') ?? null);

	let busyId = $state<string | null>(null);
	let statusMsg = $state('');

	function vpnKindLabel(kind: VpnKind): string {
		switch (kind) {
			case 'wireguard':
				return 'WireGuard';
			case 'openvpn':
				return 'OpenVPN';
			case 'ipsec':
				return 'IPsec';
			case 'tailscale':
				return 'Tailscale';
			default:
				return 'VPN';
		}
	}

	function formatError(err: unknown): string {
		return err instanceof Error ? err.message : String(err);
	}

	async function runCommand(argv: readonly string[]): Promise<void> {
		const res = await exec(argv);
		if (!res.ok) {
			throw new Error((res.stderr || res.stdout || `Command failed: ${argv.join(' ')}`).trim());
		}
	}

	async function toggleEthernet(): Promise<void> {
		const eth = network?.ethernet;
		if (!eth?.interfaceName || busyId) return;
		busyId = 'ethernet';
		statusMsg = '';
		try {
			await runCommand([
				'nmcli',
				'device',
				eth.connected ? 'disconnect' : 'connect',
				eth.interfaceName
			]);
		} catch (e: unknown) {
			statusMsg = `Ethernet action failed: ${formatError(e)}`;
		} finally {
			busyId = null;
		}
	}

	async function handleToggleVpn(id: string): Promise<void> {
		if (!network || busyId) return;
		busyId = `vpn:${id}`;
		statusMsg = '';
		try {
			await network.toggleVpn(id);
		} catch (e: unknown) {
			statusMsg = `VPN toggle failed: ${formatError(e)}`;
		} finally {
			busyId = null;
		}
	}

	async function handleSetAirplaneMode(next: boolean): Promise<void> {
		if (!network) return;
		statusMsg = '';
		try {
			await network.setAirplaneMode(next);
		} catch (e: unknown) {
			statusMsg = `Airplane mode failed: ${formatError(e)}`;
		}
	}

	async function handleSetWwanEnabled(next: boolean): Promise<void> {
		if (!network?.wwan) return;
		statusMsg = '';
		try {
			await network.wwan.setEnabled(next);
		} catch (e: unknown) {
			statusMsg = `Mobile broadband failed: ${formatError(e)}`;
		}
	}

	async function importVpnProfile(): Promise<void> {
		if (busyId) return;
		busyId = 'import-vpn';
		try {
			const files = await openFile({
				title: 'Import VPN Profile (.conf or .ovpn)',
				filters: [{ name: 'VPN Profiles (*.conf, *.ovpn)', patterns: ['*.conf', '*.ovpn'] }]
			});
			const path = files?.[0];
			if (!path) return;
			const kind = path.toLowerCase().endsWith('.ovpn') ? 'openvpn' : 'wireguard';
			statusMsg = '';
			await runCommand(['nmcli', 'connection', 'import', 'type', kind, 'file', path]);
			statusMsg = `Imported ${kind === 'openvpn' ? 'OpenVPN' : 'WireGuard'} profile`;
		} catch (e: unknown) {
			statusMsg = `Import failed: ${formatError(e)}`;
		} finally {
			busyId = null;
		}
	}
</script>

<box orientation="vertical" spacing={18} hexpand={true}>
	{#if !network}
		<adw-statuspage
			class="compact"
			icon-name="network-offline-symbolic"
			title="NetworkManager Unavailable"
			description="Enable the network provider to manage Ethernet, VPN, and radio settings."
		/>
	{:else}
		<!-- Wired Ethernet -->
		<adw-preferencesgroup
			title="Wired Ethernet"
			description="Physical LAN interfaces managed by NetworkManager"
		>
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
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon name={network.ethernet.connected ? 'lan' : 'settings_ethernet'} size={17} center />
					</box>
					<box type="suffix" spacing={8} valign="center">
						<label
							label={network.ethernet.connected ? 'Active' : 'Idle'}
							class={network.ethernet.connected ? 'm3-prot-pill' : 'm3-source-pill'}
						/>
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
									? network.ethernet.connected
										? 'Disconnecting…'
										: 'Connecting…'
									: network.ethernet.connected
										? 'Disconnect'
										: 'Connect'}
							/>
						</button>
					</box>
				</adw-actionrow>
			{:else}
				<adw-actionrow
					title="No Wired Interface Detected"
					subtitle="Plug in an Ethernet cable or USB-C dock adapter to configure wired networking"
				>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon name="settings_ethernet" size={17} center />
					</box>
				</adw-actionrow>
			{/if}
		</adw-preferencesgroup>

		<!-- VPN Connections -->
		<adw-preferencesgroup
			title="VPN & Tunnels"
			description="WireGuard, OpenVPN, IPsec, and Tailscale profiles"
		>
			{#if network.vpns.length === 0}
				<adw-actionrow
					title="No VPN Profiles Configured"
					subtitle="Import a WireGuard (.conf) or OpenVPN (.ovpn) file to get started"
				>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon name="vpn_lock" size={17} center />
					</box>
					<button
						type="suffix"
						class="shell-btn-primary"
						valign="center"
						focusable
						sensitive={busyId === null}
						aria-label="Import VPN profile"
						tooltip="Import a WireGuard (.conf) or OpenVPN (.ovpn) profile"
						onclick={() => void importVpnProfile()}
					>
						<label label={busyId === 'import-vpn' ? 'Importing…' : 'Import Profile…'} />
					</button>
				</adw-actionrow>
			{:else}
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
						<box
							type="prefix"
							class="m3-pref-icon-well"
							hexpand={false}
							vexpand={false}
							width-request={34}
							height-request={34}
							valign="center"
							halign="center"
						>
							<MatIcon name={vpn.active ? 'vpn_lock' : 'vpn_key'} size={17} center />
						</box>
					</adw-switchrow>
				{/each}
				<adw-actionrow
					title="Import VPN Configuration"
					subtitle="Add a WireGuard (.conf) or OpenVPN (.ovpn) profile via NetworkManager"
					activatable
					sensitive={busyId === null}
					onactivated={() => void importVpnProfile()}
				>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon name="add_circle" size={17} center />
					</box>
					<button
						type="suffix"
						class="m3-seg-btn"
						valign="center"
						focusable
						sensitive={busyId === null}
						aria-label="Import VPN configuration"
						tooltip="Import a WireGuard (.conf) or OpenVPN (.ovpn) profile"
						onclick={() => void importVpnProfile()}
					>
						<label label={busyId === 'import-vpn' ? 'Importing…' : 'Import…'} />
					</button>
				</adw-actionrow>
			{/if}
		</adw-preferencesgroup>

		<!-- Radios & Airplane Mode -->
		<adw-preferencesgroup
			title="Radios & Mobile"
			description="Global wireless radio controls"
		>
			<adw-switchrow
				title="Airplane Mode"
				subtitle="Disable Wi-Fi, Bluetooth, and mobile broadband radios"
				active={network.airplaneMode}
				onchange={(next: boolean) => {
					if (next !== network.airplaneMode) void handleSetAirplaneMode(next);
				}}
			>
				<box
					type="prefix"
					class="m3-pref-icon-well"
					hexpand={false}
					vexpand={false}
					width-request={34}
					height-request={34}
					valign="center"
					halign="center"
				>
					<MatIcon name="airplanemode_active" size={17} center />
				</box>
			</adw-switchrow>

			{#if network.wwan?.available}
				<adw-switchrow
					title="Mobile Broadband"
					subtitle={[network.wwan.carrier || 'Cellular', network.wwan.tech || '']
						.filter(Boolean)
						.join(' · ')}
					active={network.wwan.enabled}
					onchange={(next: boolean) => {
						if (network.wwan && next !== network.wwan.enabled) {
							void handleSetWwanEnabled(next);
						}
					}}
				>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon name="signal_cellular_alt" size={17} center />
					</box>
				</adw-switchrow>
			{/if}
		</adw-preferencesgroup>

		{#if statusMsg}
			<label label={statusMsg} xalign={0} class="m3-pref-desc" wrap />
		{/if}
	{/if}
</box>
