<script lang="ts">
	import type { InputModeContract, NetworkContract, VpnEntry } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, focusOnMount, shortcut } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import { ActionRow, MatIcon, PopoverHeader, truncate } from '#ui';
	import { formatVpnKind, getVpnContext, type VpnModuleConfig } from './index.ts';

	interface HostLike {
		readonly registry?: { useOptional<T>(token: string): T | undefined };
	}

	let {
		presentation = 'subpage',
		active = true,
		onBack,
		onback,
		onClose,
		onclose,
		ctx,
		host,
		network: networkProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		ctx?: ModuleContext<VpnModuleConfig> | null;
		host?: HostLike | null;
		network?: NetworkContract | null;
	} = $props();

	let listReady = $state(false);
	$effect(() => {
		if (!active) {
			listReady = false;
			return;
		}
		const tid = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(tid);
	});

	const resolvedCtx = $derived(ctx ?? getVpnContext());
	const network = $derived(
		networkProp ??
			resolvedCtx?.useOptional<NetworkContract>('network') ??
			host?.registry?.useOptional<NetworkContract>('network') ??
			null
	);
	const inputMode = $derived(
		resolvedCtx?.useOptional<InputModeContract>('input-mode') ??
			host?.registry?.useOptional<InputModeContract>('input-mode') ??
			null
	);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const nameMaxChars = $derived(presentation === 'popover' ? 21 : 30);
	const subMaxChars = $derived(presentation === 'popover' ? 25 : 36);

	const vpns = $derived<VpnEntry[]>(network?.vpns ?? []);
	const activeVpns = $derived(vpns.filter((v) => v.active));
	const connectingVpns = $derived(vpns.filter((v) => v.connecting));

	const headerSubtitle = $derived.by(() => {
		if (!network) return 'Network service unavailable';
		if (activeVpns.length === 1) return `Connected: ${truncate(activeVpns[0].name, 22)}`;
		if (activeVpns.length > 1) return `${activeVpns.length} tunnels connected`;
		if (connectingVpns.length > 0) return `Connecting: ${truncate(connectingVpns[0].name, 20)}…`;
		return `${vpns.length} profile${vpns.length === 1 ? '' : 's'}`;
	});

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
			void inputMode.showOsk().catch(() => {});
		}
	});

	let busyIds = $state<Record<string, boolean>>({});
	let disconnectingAll = $state(false);
	let errorMessage = $state<string | null>(null);
	let panelWidget: unknown = null;
	let destroyed = false;

	function iconForKind(kind: VpnEntry['kind'], active: boolean): string {
		if (kind === 'tailscale') return 'hub';
		if (kind === 'wireguard') return 'shield';
		if (kind === 'ipsec') return 'lock';
		return active ? 'vpn_lock' : 'vpn_key';
	}

	function formatErrorDetail(err: unknown): string {
		const raw = err instanceof Error ? err.message : String(err ?? '');
		const trimmed = raw.trim();
		return trimmed.length > 0 ? truncate(trimmed, 96) : 'Unexpected error';
	}

	function submitSecret() {
		if (!network?.respondToSecret || vpnSecretInput.length === 0) return;
		const secret = vpnSecretInput;
		vpnSecretInput = '';
		showVpnSecret = false;
		network.respondToSecret(true, secret);
	}

	function cancelSecret() {
		vpnSecretInput = '';
		showVpnSecret = false;
		network?.respondToSecret?.(false);
	}

	async function toggleProfile(prof: VpnEntry) {
		if (!network || busyIds[prof.id] || prof.connecting) return;
		errorMessage = null;
		busyIds = { ...busyIds, [prof.id]: true };
		const willConnect = !prof.active;
		try {
			await network.toggleVpn(prof.id);
			if (!destroyed && panelWidget) {
				announce(
					panelWidget,
					`${prof.name} ${willConnect ? 'connected' : 'disconnected'}`,
					'medium'
				);
			}
		} catch (err) {
			if (!destroyed) {
				errorMessage = `Failed to ${willConnect ? 'connect' : 'disconnect'} ${prof.name}: ${formatErrorDetail(err)}`;
				if (panelWidget) {
					announce(panelWidget, `Failed to toggle ${prof.name}`, 'high');
				}
			}
		} finally {
			if (!destroyed) {
				const next = { ...busyIds };
				delete next[prof.id];
				busyIds = next;
			}
		}
	}

	async function disconnectAll() {
		if (!network || disconnectingAll || activeVpns.length === 0) return;
		errorMessage = null;
		disconnectingAll = true;
		try {
			if (network.disconnectAllVpns) {
				await network.disconnectAllVpns();
			} else {
				await Promise.all(activeVpns.map((v) => network.toggleVpn(v.id)));
			}
			if (!destroyed && panelWidget) {
				announce(panelWidget, 'Disconnected all VPN tunnels', 'medium');
			}
		} catch (err) {
			if (!destroyed) {
				errorMessage = `Failed to disconnect all tunnels: ${formatErrorDetail(err)}`;
				if (panelWidget) {
					announce(panelWidget, 'Failed to disconnect all VPN tunnels', 'high');
				}
			}
		} finally {
			if (!destroyed) {
				disconnectingAll = false;
			}
		}
	}

	const attachPanel = setup((w: unknown) => {
		destroyed = false;
		panelWidget = w;
		return () => {
			destroyed = true;
			if (panelWidget === w) panelWidget = null;
		};
	});

	const attachPanelEscape = shortcut('Escape', () => {
		if (presentation !== 'subpage' && handleClose) {
			handleClose();
			return true;
		}
		return false;
	});

	const attachSecretEscape = shortcut(
		'Escape',
		() => {
			cancelSecret();
			return true;
		},
		{ scope: 'local', phase: 'capture' }
	);
</script>

<box
	{@attach attachPanel}
	{@attach attachPanelEscape}
	class="vpn-panel"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={10}
	vexpand={presentation === 'tab' || presentation === 'subpage' || presentation === 'standalone'}
	width-request={presentation === 'popover' ? 320 : undefined}
	accessible-role="region"
	aria-label="VPN, WireGuard, and Tailscale profiles"
>
	<PopoverHeader
		title="VPN Tunnels"
		subtitle={headerSubtitle}
		icon={!network ? 'vpn_key_off' : activeVpns.length > 0 ? 'vpn_lock' : 'vpn_key'}
		{showBack}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if network && activeVpns.length > 0}
				<button
					class="shell-btn danger vpn-disconnect-all"
					disabled={disconnectingAll}
					focusable
					aria-busy={disconnectingAll || undefined}
					aria-label="Disconnect all active VPN tunnels"
					tooltip={activeVpns.length === 1
						? `Disconnect ${activeVpns[0].name}`
						: `Disconnect all ${activeVpns.length} active tunnels`}
					onclick={() => void disconnectAll()}
				>
					{disconnectingAll ? 'Disconnecting…' : 'Disconnect All'}
				</button>
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if errorMessage}
		<box class="shell-card compact vpn-error-banner" spacing={8} valign="center" accessible-role="alert">
			<MatIcon name="error_outline" size={16} class="shell-danger-icon" />
			<label xalign={0} hexpand class="shell-pop-sub" wrap max-width-chars={32}>
				{errorMessage}
			</label>
			<button
				class="shell-icon-btn sm"
				focusable
				aria-label="Dismiss error"
				tooltip="Dismiss"
				onclick={() => (errorMessage = null)}
			>
				<MatIcon name="close" size={14} />
			</button>
		</box>
	{/if}

	{#if pendingVpnSecret && network?.respondToSecret}
		<box
			{@attach attachSecretEscape}
			class="shell-card accent compact"
			orientation="vertical"
			spacing={8}
			accessible-role="alert"
		>
			<box spacing={8} valign="center">
				<MatIcon name="vpn_key" size={16} class="shell-primary-icon" />
				<box orientation="vertical" spacing={1} hexpand>
					<label
						xalign={0}
						class="shell-pop-title"
						ellipsize="end"
						width-chars={1}
						max-width-chars={nameMaxChars}
					>
						VPN Secret: {pendingVpnSecret.connectionId}
					</label>
					<label xalign={0} class="shell-pop-sub" wrap max-width-chars={34}>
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
					onactivate={submitSecret}
				/>
				<button
					class="shell-icon-btn sm"
					focusable
					aria-label={showVpnSecret ? 'Hide password' : 'Show password'}
					aria-pressed={showVpnSecret}
					tooltip={showVpnSecret ? 'Hide password' : 'Show password'}
					onclick={() => (showVpnSecret = !showVpnSecret)}
				>
					<MatIcon name={showVpnSecret ? 'visibility_off' : 'visibility'} size={15} />
				</button>
			</box>
			<box spacing={6} halign="end">
				<button
					class="shell-chip sm"
					focusable
					aria-label="Cancel VPN authentication"
					tooltip="Cancel (Esc)"
					onclick={cancelSecret}
				>
					Cancel
				</button>
				<button
					class="shell-btn primary"
					focusable
					disabled={vpnSecretInput.length === 0}
					aria-label="Submit VPN secret"
					tooltip="Submit"
					onclick={submitSecret}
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
			{#if !network}
				<box class="vpn-empty-state" orientation="vertical" spacing={6} halign="center">
					<MatIcon name="cloud_off" size={24} class="shell-muted" />
					<label class="vpn-empty-title">Network service unavailable</label>
					<label class="shell-pop-sub" wrap max-width-chars={32}>
						Requires an active NetworkManager service
					</label>
				</box>
			{:else if !listReady}
				<box class="vpn-empty-state" orientation="vertical" spacing={6} halign="center">
					<MatIcon name="vpn_lock" size={24} class="shell-muted" />
					<label class="shell-muted">Loading VPN profiles…</label>
				</box>
			{:else if vpns.length === 0}
				<box class="vpn-empty-state" orientation="vertical" spacing={6} halign="center">
					<MatIcon name="vpn_lock" size={26} class="shell-muted" />
					<label class="vpn-empty-title">No VPN profiles found</label>
					<label class="shell-pop-sub" wrap max-width-chars={34}>
						Add WireGuard, OpenVPN, IPsec, or Tailscale profiles in Network settings
					</label>
				</box>
			{:else}
				{#each vpns as prof (prof.id)}
					{@const isBusy = Boolean(busyIds[prof.id] || prof.connecting)}
					{@const stateText = prof.connecting
						? 'connecting'
						: prof.active
							? 'connected'
							: 'disconnected'}
					{@const ip = prof.ipAddress}
					<ActionRow
						selected={prof.active}
						disabled={isBusy}
						label={`${prof.name} (${formatVpnKind(prof.kind)}, ${stateText})`}
						tooltip={`${prof.name} · ${formatVpnKind(prof.kind)} · ${prof.connecting ? 'Connecting' : prof.active ? 'Connected' : 'Saved'}${ip ? ` · ${ip}` : ''}`}
						onclick={() => void toggleProfile(prof)}
						menuItems={[
							{ id: 'hdr', label: truncate(prof.name, 22), section: true },
							{
								id: 'toggle',
								label: prof.active ? 'Disconnect' : 'Connect',
								icon: prof.active ? 'link_off' : 'vpn_key',
								danger: prof.active,
								disabled: isBusy,
								action: () => void toggleProfile(prof)
							},
							{ id: 'sep', label: '', separator: true },
							...(ip
								? [
										{
											id: 'copy-ip',
											label: 'Copy Tunnel IP',
											icon: 'content_copy',
											subtitle: ip,
											action: () => {
												clipboard.writeText(ip);
												if (panelWidget) {
													announce(panelWidget, `Copied ${ip}`, 'medium');
												}
											}
										}
									]
								: []),
							{
								id: 'copy-id',
								label: 'Copy Profile ID',
								icon: 'tag',
								action: () => {
									clipboard.writeText(prof.id);
									if (panelWidget) {
										announce(panelWidget, 'Copied VPN profile ID', 'medium');
									}
								}
							}
						]}
					>
						<box spacing={10} hexpand valign="center">
							{#if isBusy}
								<spinner spinning={true} width-request={16} height-request={16} />
							{:else}
								<MatIcon
									name={iconForKind(prof.kind, prof.active)}
									size={16}
									filled={prof.active}
									class={prof.active ? 'shell-primary-icon' : 'shell-muted'}
								/>
							{/if}
							<box orientation="vertical" spacing={1} hexpand valign="center">
								<label
									xalign={0}
									class="vpn-name"
									ellipsize="end"
									width-chars={1}
									max-width-chars={nameMaxChars}
								>
									{prof.name}
								</label>
								<label
									xalign={0}
									class="shell-pop-sub shell-num"
									ellipsize="end"
									width-chars={1}
									max-width-chars={subMaxChars}
								>
									{formatVpnKind(prof.kind)}{ip ? ` · ${ip}` : ''}
								</label>
							</box>
							<box hexpand={false} valign="center">
								<label
									class="shell-badge"
									class:accent={prof.active && !isBusy}
									class:warn={isBusy}
								>
									{prof.connecting
										? 'Connecting…'
										: busyIds[prof.id]
											? 'Working…'
											: prof.active
												? 'Active'
												: 'Saved'}
								</label>
							</box>
						</box>
					</ActionRow>
				{/each}
			{/if}
		</box>
	</scrolledwindow>
</box>
