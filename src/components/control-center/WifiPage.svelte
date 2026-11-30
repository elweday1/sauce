<script lang="ts">
	import { focusOnMount, setup } from 'svelte-gjs';
	import { buildWifiQrString, generateQrMatrix, type QrMatrix } from '../../lib/qr.js';
	import { control, network, type WifiNetwork } from '../../services/control.svelte.ts';
	import { toast } from '../../services/toast.svelte.ts';
	import { ActionRow, MatIcon, PopoverHeader, type ContextMenuItem } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
	const c = $derived(control.current);

	let passwordTarget = $state<WifiNetwork | null>(null);
	let passwordInput = $state('');
	let showPassword = $state(false);

	let qrOpen = $state(false);
	let qrSsid = $state('');
	let qrPassword = $state('');
	let qrMatrix = $state<QrMatrix | null>(null);

	const activeNet = $derived(c.wifiNetworks.find((n) => n.inUse) ?? null);
	const savedNetworks = $derived(c.wifiNetworks.filter((n) => !n.inUse && n.saved));
	const availableNetworks = $derived(c.wifiNetworks.filter((n) => !n.inUse && !n.saved));

	function signalIcon(signal: number): string {
		return signal >= 60 ? 'wifi' : signal >= 30 ? 'wifi_2_bar' : 'wifi_1_bar';
	}

	async function toggleQrShare(ssid: string, security: string) {
		if (qrOpen && qrSsid === ssid) {
			qrOpen = false;
			return;
		}
		qrSsid = ssid;
		const pwd = await network.getWifiPassword(ssid);
		qrPassword = pwd;
		const payload = buildWifiQrString(ssid, pwd, security);
		qrMatrix = generateQrMatrix(payload);
		qrOpen = true;
	}

	const drawQr = setup((area: any) => {
		area.set_draw_func((_a: any, cr: any, w: number, h: number) => {
			const mat = qrMatrix;
			if (!mat || w <= 0 || h <= 0) return;
			const quiet = 3;
			const totalMods = mat.size + quiet * 2;
			const cell = Math.floor(Math.min(w, h) / totalMods);
			const drawSize = cell * totalMods;
			const ox = Math.floor((w - drawSize) / 2);
			const oy = Math.floor((h - drawSize) / 2);

			// Crisp white rounded card backdrop for reliable phone camera scanning
			const r = 10;
			cr.newSubPath();
			cr.arc(ox + drawSize - r, oy + r, r, -Math.PI / 2, 0);
			cr.arc(ox + drawSize - r, oy + drawSize - r, r, 0, Math.PI / 2);
			cr.arc(ox + r, oy + drawSize - r, r, Math.PI / 2, Math.PI);
			cr.arc(ox + r, oy + r, r, Math.PI, (3 * Math.PI) / 2);
			cr.closePath();
			cr.setSourceRGB(0.98, 0.98, 0.98);
			cr.fill();

			cr.setSourceRGB(0.08, 0.09, 0.11);
			for (let row = 0; row < mat.size; row++) {
				for (let col = 0; col < mat.size; col++) {
					if (mat.modules[row][col]) {
						cr.rectangle(ox + (col + quiet) * cell, oy + (row + quiet) * cell, cell, cell);
					}
				}
			}
			cr.fill();
		});
		$effect(() => {
			void qrMatrix;
			area.queue_draw?.();
		});
	});

	function handleNetworkClick(net: WifiNetwork) {
		if (net.inUse) {
			network.disconnectWifi(net.ssid);
			return;
		}
		if (net.saved || !net.security) {
			passwordTarget = null;
			passwordInput = '';
			void network.connectWifi(net.ssid);
		} else {
			passwordTarget = net;
			passwordInput = '';
			showPassword = false;
		}
	}

	function submitPassword() {
		if (!passwordTarget) return;
		const ssid = passwordTarget.ssid;
		const pwd = passwordInput;
		passwordTarget = null;
		passwordInput = '';
		showPassword = false;
		void network.connectWifi(ssid, pwd);
	}

	function networkMenu(net: WifiNetwork, pinned: boolean): ContextMenuItem[] {
		return [
			net.inUse
				? { id: 'disc', label: 'Disconnect', icon: 'wifi_off', action: () => network.disconnectWifi(net.ssid) }
				: { id: 'conn', label: 'Connect', icon: 'wifi', action: () => handleNetworkClick(net) },
			...(net.inUse || net.saved
				? [
						{
							id: 'qr',
							label: 'Share Wi-Fi QR Code',
							icon: 'qr_code_2',
							action: () => void toggleQrShare(net.ssid, net.security)
						} satisfies ContextMenuItem
					]
				: []),
			{
				id: 'pin',
				label: pinned ? 'Unpin Network' : 'Pin to Top',
				icon: 'push_pin',
				checked: pinned,
				action: () => control.togglePin('wifi', net.ssid)
			},
			{
				id: 'copy',
				label: 'Copy SSID',
				icon: 'content_copy',
				action: () => {
					control.copyText(net.ssid);
					toast.info('Copied SSID', net.ssid, 1800);
				}
			},
			...(net.saved
				? [
						{ id: 'sep', label: '', separator: true } satisfies ContextMenuItem,
						{
							id: 'forget',
							label: 'Forget Network',
							icon: 'delete',
							danger: true,
							action: () => network.forgetWifi(net.ssid)
						} satisfies ContextMenuItem
					]
				: [])
		];
	}
</script>

<PopoverHeader
	title="Wi-Fi"
	subtitle={!network.wifiEnabled
		? 'Wi-Fi is off'
		: network.wifiScanning
			? 'Scanning for networks…'
			: network.netType === 'wifi'
				? `${network.netName} · ${network.wifiSignal}%`
				: network.netType === 'ethernet'
					? `Ethernet · ${network.netName}`
					: 'Not connected'}
	showBack
	{onback}
>
	{#snippet actions()}
		{#if network.wifiEnabled}
			<button
				class="dms-icon-btn sm"
				class:on={network.hotspotActive}
				disabled={network.hotspotBusy}
				tooltip={network.hotspotActive ? 'Stop Wi-Fi Hotspot' : 'Start Wi-Fi Hotspot'}
				onclick={() => void network.toggleHotspot()}
			>
				<MatIcon name="wifi_tethering" size={15} />
			</button>
			<button
				class="dms-icon-btn sm"
				class:on={network.wifiScanning}
				tooltip="Rescan Wi-Fi Networks"
				onclick={() => network.rescanWifi()}
			>
				<MatIcon name="refresh" size={15} class={network.wifiScanning ? 'dms-spin' : ''} />
			</button>
		{/if}
		<button class="dms-chip sm" class:on={network.wifiEnabled} onclick={() => network.toggleWifi()}>
			{network.wifiEnabled ? 'On' : 'Off'}
		</button>
	{/snippet}
</PopoverHeader>

{#if !network.wifiEnabled}
	<box class="dms-card cc-empty-state" orientation="vertical" spacing={10} halign="fill" valign="center" vexpand>
		<box
			class="cc-device-avatar lg"
			width-request={38}
			height-request={38}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
		>
			<box hexpand vexpand halign="center" valign="center">
				<MatIcon name="wifi_off" size={20} class="dms-muted" />
			</box>
		</box>
		<box orientation="vertical" spacing={3} halign="center">
			<label class="dms-pop-title">Wi-Fi is turned off</label>
			<label class="dms-pop-sub">Turn on Wi-Fi to view and join nearby wireless networks.</label>
		</box>
		<button class="dms-chip on cc-primary-cta" halign="center" onclick={() => network.setWifiEnabled(true)}>
			<box spacing={6} valign="center">
				<MatIcon name="wifi" size={16} />
				<label>Turn On Wi-Fi</label>
			</box>
		</button>
	</box>
{:else}
	<!-- CAPTIVE PORTAL BANNER -->
	{#if network.captivePortal}
		<box class="dms-card accent compact" spacing={8} valign="center">
			<MatIcon name="captive_portal" size={17} class="dms-primary-icon" />
			<box orientation="vertical" spacing={0} hexpand valign="center">
				<label xalign={0} class="dms-pop-title">Sign-in required</label>
				<label xalign={0} class="dms-pop-sub">This network uses a captive login portal</label>
			</box>
			<button class="dms-chip sm on" onclick={() => network.openCaptivePortal()}>
				Sign in
			</button>
		</box>
	{/if}

	<!-- INLINE WI-FI QR SHARE CARD -->
	{#if qrOpen && qrMatrix}
		<box class="dms-card compact" orientation="vertical" spacing={8}>
			<centerbox>
				<box type="start" spacing={6} valign="center">
					<MatIcon name="qr_code_2" size={16} class="dms-primary-icon" />
					<label class="dms-pop-title" ellipsize="end" max-width-chars={22}>Share {qrSsid}</label>
				</box>
				<box type="end" spacing={4} valign="center">
					{#if qrPassword}
						<button
							class="dms-chip sm"
							tooltip="Copy Wi-Fi password"
							onclick={() => {
								control.copyText(qrPassword);
								toast.info('Copied Password', qrSsid, 1800);
							}}
						>
							Copy Key
						</button>
					{/if}
					<button class="dms-icon-btn sm" tooltip="Close QR" onclick={() => (qrOpen = false)}>
						<MatIcon name="close" size={15} />
					</button>
				</box>
			</centerbox>
			<drawingarea {@attach drawQr} width-request={148} height-request={148} halign="center" />
		</box>
	{/if}

	<!-- INLINE PASSWORD DRAWER FOR UNSAVED SECURED NETWORKS -->
	{#if passwordTarget}
		<box class="dms-card cc-wifi-pass-card" orientation="vertical" spacing={8}>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<MatIcon name="lock" size={16} class="dms-primary-icon" />
					<box orientation="vertical" spacing={0}>
						<label xalign={0} class="dms-pop-title" ellipsize="end" max-width-chars={24}>
							Join {passwordTarget.ssid}
						</label>
						<label xalign={0} class="dms-pop-sub">
							{passwordTarget.security}{passwordTarget.band ? ` · ${passwordTarget.band}` : ''}
						</label>
					</box>
				</box>
				<button
					type="end"
					class="dms-icon-btn sm"
					tooltip="Cancel"
					onclick={() => {
						passwordTarget = null;
						passwordInput = '';
					}}
				>
					<MatIcon name="close" size={15} />
				</button>
			</centerbox>

			<box spacing={6} valign="center">
				<entry
					{@attach focusOnMount(60)}
					hexpand
					visibility={showPassword}
					placeholder-text="Enter Wi-Fi password…"
					value={passwordInput}
					oninput={(v: string) => (passwordInput = v)}
					onactivate={submitPassword}
				/>
				<button
					class="dms-icon-btn sm"
					tooltip={showPassword ? 'Hide Password' : 'Show Password'}
					onclick={() => (showPassword = !showPassword)}
				>
					<MatIcon name={showPassword ? 'visibility_off' : 'visibility'} size={15} />
				</button>
				<button
					class="dms-chip sm on"
					disabled={passwordInput.length < 8}
					onclick={submitPassword}
				>
					Connect
				</button>
			</box>
		</box>
	{/if}

	<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
		<box orientation="vertical" spacing={8} valign="start">
			<!-- COMPACT CONNECTED NETWORK CARD -->
			{#if network.netType === 'wifi' || network.netType === 'ethernet'}
				<box orientation="vertical" spacing={4}>
					<label xalign={0} class="dms-section-label">CONNECTED</label>
					<box class="dms-card compact cc-hero-card" orientation="vertical" spacing={0}>
						<ActionRow
							selected={false}
							showMenuButton={Boolean(activeNet)}
							tooltip="{network.netName}{network.wifiIp ? ` · ${network.wifiIp} (Click to copy IP)` : ''}"
							onclick={() => {
								if (network.wifiIp) {
									control.copyText(network.wifiIp);
									toast.info('Copied IP Address', network.wifiIp, 1800);
								}
							}}
							menuItems={activeNet
								? networkMenu(activeNet, c.pins.wifi.includes(activeNet.ssid))
								: [
										{
											id: 'copy-ip',
											label: 'Copy IP Address',
											icon: 'content_copy',
											action: () => {
												if (network.wifiIp) {
													control.copyText(network.wifiIp);
													toast.info('Copied IP Address', network.wifiIp, 1800);
												}
											}
										}
									]}
						>
							<centerbox>
								<box type="start" spacing={8} valign="center">
									<box
										class="cc-device-avatar on"
										width-request={30}
										height-request={30}
										hexpand={false}
										vexpand={false}
										valign="center"
										halign="center"
									>
										<box hexpand vexpand halign="center" valign="center">
											<MatIcon
												name={network.netType === 'ethernet' ? 'lan' : signalIcon(network.wifiSignal)}
												size={16}
											/>
										</box>
									</box>
									<box orientation="vertical" spacing={1} valign="center">
										<box spacing={5} valign="center">
											<label xalign={0} class="dms-pop-title" ellipsize="end" max-width-chars={17}>
												{network.netName}
											</label>
											<MatIcon name="check_circle" size={13} class="dms-primary-icon" />
										</box>
										<label xalign={0} class="dms-pop-sub dms-num" ellipsize="end" max-width-chars={28}>
											{network.netType === 'ethernet'
												? ['Wired', network.wifiIp].filter(Boolean).join(' · ')
												: [network.wifiBand, network.wifiIp || network.wifiSecurity || 'Open', `${network.wifiSignal}%`]
														.filter(Boolean)
														.join(' · ')}
										</label>
									</box>
								</box>
								{#if network.netType === 'wifi'}
									<box type="end" spacing={4} valign="center">
										<button
											class="dms-icon-btn sm"
											class:on={qrOpen}
											tooltip="Share Wi-Fi QR Code"
											onclick={() => void toggleQrShare(network.netName, network.wifiSecurity)}
										>
											<MatIcon name="qr_code_2" size={15} />
										</button>
										<button
											class="dms-icon-btn sm"
											tooltip="Disconnect from {network.netName}"
											onclick={() => network.disconnectWifi(network.netName)}
										>
											<MatIcon name="link_off" size={15} />
										</button>
									</box>
								{/if}
							</centerbox>
						</ActionRow>
					</box>
				</box>
			{/if}

			<!-- SAVED NETWORKS -->
			{#if savedNetworks.length > 0}
				<box orientation="vertical" spacing={4}>
					<label xalign={0} class="dms-section-label">SAVED NETWORKS</label>
					<box class="dms-card compact" orientation="vertical" spacing={2}>
						{#each savedNetworks as net (net.ssid)}
							{@const pinned = c.pins.wifi.includes(net.ssid)}
							{@const isConnecting = network.connectingSsid === net.ssid}
							<ActionRow
								selected={false}
								showMenuButton={true}
								tooltip="{net.ssid} · Saved · Click to connect"
								onclick={() => handleNetworkClick(net)}
								menuItems={networkMenu(net, pinned)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box
											class="cc-device-avatar"
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<box hexpand vexpand halign="center" valign="center">
												<MatIcon name={signalIcon(net.signal)} size={15} class="dms-primary-icon" />
											</box>
										</box>
										<box orientation="vertical" spacing={0} valign="center">
											<box spacing={5} valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={19}>{net.ssid}</label>
												{#if pinned}
													<MatIcon name="push_pin" size={12} class="dms-primary-icon" />
												{/if}
											</box>
											<box spacing={4} valign="center">
												{#if net.security}
													<MatIcon name="lock" size={11} class="dms-muted" />
												{/if}
												<label xalign={0} class="dms-pop-sub">
													{[net.security || 'Open', net.band, 'Saved'].filter(Boolean).join(' · ')}
												</label>
											</box>
										</box>
									</box>
									<box type="end" spacing={6} valign="center">
										<label class="dms-badge dms-num" class:accent={isConnecting}>
											{isConnecting ? 'Joining…' : `${net.signal}%`}
										</label>
									</box>
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				</box>
			{/if}

			<!-- AVAILABLE NETWORKS -->
			{#if availableNetworks.length > 0}
				<box orientation="vertical" spacing={4}>
					<label xalign={0} class="dms-section-label">AVAILABLE NETWORKS</label>
					<box class="dms-card compact" orientation="vertical" spacing={2}>
						{#each availableNetworks as net (net.ssid)}
							{@const pinned = c.pins.wifi.includes(net.ssid)}
							{@const isConnecting = network.connectingSsid === net.ssid}
							<ActionRow
								selected={passwordTarget?.ssid === net.ssid}
								showMenuButton={true}
								tooltip="{net.ssid} · {net.security || 'Open'} · Click to connect"
								onclick={() => handleNetworkClick(net)}
								menuItems={networkMenu(net, pinned)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box
											class="cc-device-avatar"
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<box hexpand vexpand halign="center" valign="center">
												<MatIcon name={signalIcon(net.signal)} size={15} class="dms-muted" />
											</box>
										</box>
										<box orientation="vertical" spacing={0} valign="center">
											<box spacing={5} valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={19}>{net.ssid}</label>
												{#if pinned}
													<MatIcon name="push_pin" size={12} class="dms-primary-icon" />
												{/if}
											</box>
											<box spacing={4} valign="center">
												<MatIcon name={net.security ? 'lock' : 'lock_open'} size={11} class="dms-muted" />
												<label xalign={0} class="dms-pop-sub">
													{[net.security || 'Open', net.band].filter(Boolean).join(' · ')}
												</label>
											</box>
										</box>
									</box>
									<box type="end" spacing={6} valign="center">
										<label class="dms-badge dms-num" class:accent={isConnecting}>
											{isConnecting ? 'Joining…' : `${net.signal}%`}
										</label>
									</box>
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				</box>
			{/if}

			{#if c.wifiNetworks.length === 0 && network.netType !== 'wifi'}
				<box class="dms-card cc-empty-state" orientation="vertical" spacing={8} halign="fill">
					<MatIcon name="wifi_find" size={26} class="dms-muted" />
					<label class="dms-pop-sub">No wireless networks found nearby</label>
					<button class="dms-chip sm on" halign="center" onclick={() => network.rescanWifi()}>
						Scan Networks
					</button>
				</box>
			{/if}
		</box>
	</scrolledwindow>
{/if}
