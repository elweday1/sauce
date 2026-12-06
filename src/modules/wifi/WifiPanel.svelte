<script lang="ts">
	/**
	 * Uniform Wi-Fi Panel (`src/modules/applets/wifi/WifiPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Scan & AP list (Connected, Saved, Available) with lazy `ContextMenu` + touch `longPress`.
	 * - Full connection drawer: Open, WPA-PSK, WPA3-SAE, 802.1X Enterprise (identity + password),
	 *   AND Hidden SSID entry.
	 * - Wi-Fi QR Code Share (using `#ui` `buildWifiQrString` + `generateQrMatrix`).
	 * - Hotspot toggle + active hotspot credentials & QR share.
	 * - Captive Portal Sign-In banner.
	 * - Forget network with explicit inline confirmation.
	 */
	import type { InputModeContract } from './deps.types.ts';
	import type {
		NetworkContract,
		WifiAccessPoint,
		WifiEapMethod,
		WifiPhase2Auth,
		WifiSecurityType
	} from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { focusOnMount, shortcut } from '#ui/a11y';
	import { scaleDuration } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { createShellStore, sortPinnedFirst, togglePinEntry } from '#host/state-store';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		buildWifiQrString,
		generateQrMatrix,
		MatIcon,
		PopoverHeader,
		SegmentedControl,
		type ContextMenuItem,
		type QrMatrix,
		type SegmentOption
	} from '#ui';
	import {
		getWifiContext,
		inferSecurityType,
		launchCaptivePortal,
		wifiSignalIcon,
		type WifiConfig
	} from './index.ts';

	let {
		ctx,
		host,
		config,
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<WifiConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<WifiConfig>;
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	let listsReady = $state(false);
	$effect(() => {
		if (!active) {
			listsReady = false;
			confirmForgetSsid = null;
			confirmHotspot = false;
			return;
		}
		if (presentation !== 'popover') {
			listsReady = true;
			return;
		}
		const id = setTimeout(() => {
			listsReady = true;
		}, 16);
		return () => clearTimeout(id);
	});

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const mergedConfig = $derived<WifiConfig>({
		...(resolvedCtx?.config ?? {}),
		...(config ?? {})
	});
	const network = $derived<NetworkContract | undefined>(
		resolvedCtx?.useOptional<NetworkContract>('network') ?? host?.registry?.useOptional<NetworkContract>('network')
	);
	const inputMode = $derived<InputModeContract | undefined>(
		resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? host?.registry?.useOptional<InputModeContract>('input-mode')
	);
	const wifi = $derived(network?.wifi);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);

	// Connection drawer state (handles visible AP join + Hidden SSID + Enterprise 802.1X)
	let drawerOpen = $state(false);
	let drawerHidden = $state(false);
	let drawerSsid = $state('');
	let drawerSecurity = $state<WifiSecurityType>('wpa-psk');
	let drawerIdentity = $state('');
	let drawerPassword = $state('');
	let drawerEapMethod = $state<WifiEapMethod>('peap');
	let drawerPhase2 = $state<WifiPhase2Auth>('mschapv2');
	let drawerAnonIdentity = $state('');
	let drawerCaCert = $state('');
	let drawerDomainSuffix = $state('');
	let drawerClientCert = $state('');
	let drawerPrivateKey = $state('');
	let drawerPrivateKeyPass = $state('');
	let showEapAdvanced = $state(false);
	let showPassword = $state(false);
	let connectingSsid = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);

	// SecretAgent inline prompt state (non-VPN Wi-Fi secrets)
	const pendingWifiSecret = $derived(
		network?.pendingSecret && !network.pendingSecret.isVpn ? network.pendingSecret : null
	);
	let secretInput = $state('');
	let showSecretInput = $state(false);

	// Auto-summon OSK in tablet mode when Wi-Fi password drawer or secret prompt opens
	$effect(() => {
		if (!inputMode?.tabletMode || !inputMode.showOsk) return;
		if ((drawerOpen && drawerSecurity !== 'open') || Boolean(pendingWifiSecret)) {
			void inputMode.showOsk();
		}
	});

	let lastSecretReqId = '';
	$effect(() => {
		const id = pendingWifiSecret?.id ?? '';
		if (id !== lastSecretReqId) {
			lastSecretReqId = id;
			secretInput = '';
			showSecretInput = false;
		}
	});

	// Forget confirmation state
	let confirmForgetSsid = $state<string | null>(null);

	// QR share state
	let confirmHotspot = $state(false);
	let qrOpen = $state(false);
	let qrSsid = $state('');
	let qrPassword = $state('');
	let qrMatrix = $state<QrMatrix | null>(null);
	let qrError = $state<string | null>(null);
	let qrReqSeq = 0;

	// Persisted pinned SSIDs (backed by JsonStore in $XDG_STATE_HOME/shell/wifi_pinned_ssids.json)
	const pinStore = createShellStore<string[]>('wifi_pinned_ssids.json', [], { debounceMs: 120 });
	let pinnedSsids = $state<string[]>(
		Array.isArray(pinStore.current)
			? pinStore.current.filter((s): s is string => typeof s === 'string' && s.length > 0)
			: []
	);

	$effect(() => {
		return () => {
			qrReqSeq++;
			pinStore.destroy();
			qrPassword = '';
			drawerPassword = '';
			drawerPrivateKeyPass = '';
			secretInput = '';
		};
	});

	function togglePinnedSsid(ssid: string) {
		const next = togglePinEntry(pinnedSsids, ssid);
		pinnedSsids = next;
		pinStore.set(next);
	}

	const SECURITY_OPTIONS: Array<SegmentOption<WifiSecurityType>> = [
		{ id: 'open', label: 'Open' },
		{ id: 'wpa-psk', label: 'WPA2' },
		{ id: 'sae', label: 'WPA3' },
		{ id: 'wpa-eap', label: '802.1X' }
	];

	const aps = $derived(wifi?.accessPoints ?? []);
	const activeAp = $derived(aps.find((a) => a.inUse) ?? null);
	const savedAps = $derived(
		sortPinnedFirst(
			aps.filter((a) => !a.inUse && a.saved),
			pinnedSsids,
			(a) => a.ssid,
			(a, b) => b.signal - a.signal
		)
	);
	const availableAps = $derived(
		sortPinnedFirst(
			aps.filter((a) => !a.inUse && !a.saved),
			pinnedSsids,
			(a) => a.ssid,
			(a, b) => b.signal - a.signal
		)
	);
	let apLimit = $state(24);
	const visibleAvailableAps = $derived(availableAps.slice(0, apLimit));
	const remainingAps = $derived(Math.max(0, availableAps.length - visibleAvailableAps.length));

	const EAP_METHOD_OPTIONS: Array<SegmentOption<WifiEapMethod>> = [
		{ id: 'peap', label: 'PEAP' },
		{ id: 'ttls', label: 'TTLS' },
		{ id: 'tls', label: 'TLS' },
		{ id: 'pwd', label: 'PWD' }
	];
	const PHASE2_OPTIONS: Array<SegmentOption<WifiPhase2Auth>> = [
		{ id: 'mschapv2', label: 'MSCHAPv2' },
		{ id: 'pap', label: 'PAP' }
	];

	const canSubmitDrawer = $derived.by(() => {
		if (!drawerSsid.trim()) return false;
		if (drawerSecurity === 'open') return true;
		if (drawerSecurity === 'wep') {
			const k = drawerPassword;
			return (
				k.length === 5 ||
				k.length === 13 ||
				((k.length === 10 || k.length === 26) && /^[0-9a-fA-F]+$/.test(k))
			);
		}
		if (drawerSecurity === 'wpa-eap') {
			if (!drawerIdentity.trim()) return false;
			if (drawerEapMethod === 'tls') {
				return drawerClientCert.trim().length > 0 && drawerPrivateKey.trim().length > 0;
			}
			return drawerPassword.length > 0;
		}
		const isRawHex = drawerPassword.length === 64 && /^[0-9a-fA-F]+$/.test(drawerPassword);
		return isRawHex || (drawerPassword.length >= 8 && drawerPassword.length <= 63);
	});

	const headerSubtitle = $derived.by(() => {
		if (!network || !wifi) return 'Unavailable';
		if (network.airplaneMode) return 'Airplane mode active';
		if (!wifi.enabled) return 'Wi-Fi is off';
		if (wifi.scanning) return 'Scanning for networks…';
		if (wifi.hotspot.active) return `Hotspot · ${wifi.hotspot.ssid || 'Active'}`;
		if (wifi.connected) return `${wifi.ssid} · ${wifi.signal}%`;
		if (network.primaryKind === 'ethernet' && network.ethernet.connected) {
			return `Ethernet · ${network.ethernet.interfaceName || 'Wired'}`;
		}
		return 'Not connected';
	});

	function resetDrawerFields() {
		drawerSsid = '';
		drawerIdentity = '';
		drawerPassword = '';
		drawerEapMethod = 'peap';
		drawerPhase2 = 'mschapv2';
		drawerAnonIdentity = '';
		drawerCaCert = '';
		drawerDomainSuffix = '';
		drawerClientCert = '';
		drawerPrivateKey = '';
		drawerPrivateKeyPass = '';
		showEapAdvanced = false;
		showPassword = false;
	}

	function openHiddenJoinDrawer() {
		errorMessage = null;
		confirmForgetSsid = null;
		confirmHotspot = false;
		resetDrawerFields();
		drawerOpen = true;
		drawerHidden = true;
		drawerSecurity = 'wpa-psk';
	}

	function openApJoinDrawer(ap: WifiAccessPoint) {
		errorMessage = null;
		confirmForgetSsid = null;
		confirmHotspot = false;
		resetDrawerFields();
		drawerOpen = true;
		drawerHidden = false;
		drawerSsid = ap.ssid;
		drawerSecurity = inferSecurityType(ap);
	}

	function closeDrawer() {
		drawerOpen = false;
		drawerHidden = false;
		resetDrawerFields();
	}

	function closeQrShare() {
		qrReqSeq++;
		qrOpen = false;
		qrPassword = '';
		qrMatrix = null;
		qrError = null;
	}

	async function setWifiEnabled(enabled: boolean) {
		if (!wifi) return;
		errorMessage = null;
		if (!enabled) confirmHotspot = false;
		try {
			await wifi.setEnabled(enabled);
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : `Failed to turn Wi-Fi ${enabled ? 'on' : 'off'}`;
		}
	}

	async function disconnectNow() {
		if (!wifi) return;
		errorMessage = null;
		try {
			await wifi.disconnect();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Failed to disconnect from Wi-Fi';
		}
	}

	async function toggleHotspot() {
		if (!wifi) return;
		errorMessage = null;
		try {
			await wifi.hotspot.toggle();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Failed to toggle Wi-Fi hotspot';
		}
	}

	function handlePanelEscape(): boolean {
		if (drawerOpen) {
			closeDrawer();
			return true;
		}
		if (qrOpen) {
			closeQrShare();
			return true;
		}
		if (confirmForgetSsid) {
			confirmForgetSsid = null;
			return true;
		}
		if (confirmHotspot) {
			confirmHotspot = false;
			return true;
		}
		if (pendingWifiSecret && network?.respondToSecret) {
			network.respondToSecret(false);
			return true;
		}
		return false;
	}

	async function connectNow(ssid: string, opts?: Parameters<NonNullable<typeof wifi>['connect']>[1]) {
		if (!wifi) return;
		errorMessage = null;
		connectingSsid = ssid;
		try {
			await wifi.connect(ssid, opts);
			closeDrawer();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : `Failed to connect to ${ssid}`;
		} finally {
			if (connectingSsid === ssid) connectingSsid = null;
		}
	}

	function submitDrawer() {
		if (!canSubmitDrawer) return;
		const ssid = drawerSsid.trim();
		const opts = {
			security: drawerSecurity,
			hidden: drawerHidden || undefined,
			...(drawerSecurity !== 'open' && !(drawerSecurity === 'wpa-eap' && drawerEapMethod === 'tls')
				? { password: drawerPassword }
				: {}),
			...(drawerSecurity === 'wpa-eap'
				? {
						identity: drawerIdentity.trim(),
						eapMethod: drawerEapMethod,
						...(drawerEapMethod === 'peap' || drawerEapMethod === 'ttls'
							? {
									phase2Auth: drawerPhase2,
									...(drawerAnonIdentity.trim() ? { anonymousIdentity: drawerAnonIdentity.trim() } : {})
								}
							: {}),
						...(drawerEapMethod === 'tls'
							? {
									clientCertPath: drawerClientCert.trim(),
									privateKeyPath: drawerPrivateKey.trim(),
									...(drawerPrivateKeyPass ? { privateKeyPassword: drawerPrivateKeyPass } : {})
								}
							: {}),
						...(drawerCaCert.trim() ? { caCertPath: drawerCaCert.trim() } : {}),
						...(drawerDomainSuffix.trim() ? { domainSuffixMatch: drawerDomainSuffix.trim() } : {})
					}
				: {})
		};
		void connectNow(ssid, opts);
	}

	function handleApClick(ap: WifiAccessPoint) {
		if (!wifi) return;
		if (ap.inUse) {
			void disconnectNow();
			return;
		}
		const secType = inferSecurityType(ap);
		if (ap.saved || secType === 'open') {
			closeDrawer();
			void connectNow(ap.ssid, ap.saved ? undefined : { security: 'open' });
		} else {
			openApJoinDrawer(ap);
		}
	}

	async function toggleQrShare(ssid: string, security: string, explicitPassword?: string) {
		if (!wifi) return;
		if (qrOpen && qrSsid === ssid) {
			closeQrShare();
			return;
		}
		const seq = ++qrReqSeq;
		qrError = null;
		qrSsid = ssid;
		try {
			const pwd = explicitPassword !== undefined ? explicitPassword : ((await wifi.getPassword?.(ssid)) ?? '');
			if (seq !== qrReqSeq) return;
			qrPassword = pwd;
			const payload = buildWifiQrString(ssid, pwd, security);
			const matrix = generateQrMatrix(payload);
			if (!matrix) {
				qrMatrix = null;
				qrError = 'Network credentials exceed QR code size limit.';
			} else {
				qrMatrix = matrix;
			}
			qrOpen = true;
		} catch (err) {
			if (seq !== qrReqSeq) return;
			qrMatrix = null;
			qrError = err instanceof Error ? err.message : 'Unable to retrieve Wi-Fi credentials.';
			qrOpen = true;
		}
	}

	const attachQrCanvas = setup((area: any) => {
		area.set_draw_func?.((_a: any, cr: any, w: number, h: number) => {
			const mat = qrMatrix;
			if (!mat || w <= 0 || h <= 0) return;
			const quiet = 3;
			const totalMods = mat.size + quiet * 2;
			const cell = Math.max(1, Math.floor(Math.min(w, h) / totalMods));
			const drawSize = cell * totalMods;
			const ox = Math.floor((w - drawSize) / 2);
			const oy = Math.floor((h - drawSize) / 2);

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
		return () => {
			area.set_draw_func?.(null);
		};
	});

	async function performForget(ssid: string) {
		if (!wifi) return;
		confirmForgetSsid = null;
		errorMessage = null;
		try {
			await wifi.forget(ssid);
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : `Could not forget ${ssid}`;
		}
	}

	function apMenuItems(ap: WifiAccessPoint): ContextMenuItem[] {
		const pinned = pinnedSsids.includes(ap.ssid);
		return [
			ap.inUse
				? { id: 'disc', label: 'Disconnect', icon: 'wifi_off', action: () => void disconnectNow() }
				: { id: 'conn', label: 'Connect', icon: 'wifi', action: () => handleApClick(ap) },
			...(!ap.inUse && ap.security
				? [
						{
							id: 'creds',
							label: 'Connect with New Credentials…',
							icon: 'password',
							action: () => openApJoinDrawer(ap)
						} satisfies ContextMenuItem
					]
				: []),
			...(ap.inUse || ap.saved
				? [
						{
							id: 'qr',
							label: 'Share Wi-Fi QR Code',
							icon: 'qr_code_2',
							action: () => void toggleQrShare(ap.ssid, ap.security)
						} satisfies ContextMenuItem
					]
				: []),
			{
				id: 'pin',
				label: pinned ? 'Unpin Network' : 'Pin to Top',
				icon: 'push_pin',
				checked: pinned,
				action: () => togglePinnedSsid(ap.ssid)
			},
			{
				id: 'copy',
				label: 'Copy SSID',
				icon: 'content_copy',
				action: () => clipboard.writeText(ap.ssid)
			},
			...(ap.saved
				? [
						{ id: 'sep', label: '', separator: true } satisfies ContextMenuItem,
						{
							id: 'forget',
							label: 'Forget Network…',
							icon: 'delete',
							danger: true,
							action: () => (confirmForgetSsid = ap.ssid)
						} satisfies ContextMenuItem
					]
				: [])
		];
	}
</script>

<box
	{@attach shortcut('Escape', handlePanelEscape)}
	class="wifi-panel wifi-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 344 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Wi-Fi Settings"
>
	<PopoverHeader
		title="Wi-Fi"
		subtitle={headerSubtitle}
		icon="wifi"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if wifi?.enabled}
				<button
					class="shell-icon-btn sm"
					class:on={drawerOpen && drawerHidden}
					focusable
					aria-label="Join hidden Wi-Fi network"
					aria-expanded={drawerOpen && drawerHidden}
					tooltip="Join Hidden Network"
					onclick={() => (drawerOpen && drawerHidden ? closeDrawer() : openHiddenJoinDrawer())}
				>
					<MatIcon name="add" size={15} />
				</button>
				{#if wifi.hotspot.supported}
					<button
						class="shell-icon-btn sm"
						class:on={wifi.hotspot.active}
						disabled={Boolean(wifi.hotspot.busy)}
						focusable
						aria-label={wifi.hotspot.active ? 'Stop Wi-Fi Hotspot' : 'Start Wi-Fi Hotspot'}
						aria-pressed={wifi.hotspot.active}
						tooltip={wifi.hotspot.active ? 'Stop Wi-Fi Hotspot' : 'Start Wi-Fi Hotspot'}
						onclick={() => {
							if (!wifi.hotspot.active && wifi.connected) {
								confirmHotspot = !confirmHotspot;
							} else {
								confirmHotspot = false;
								void toggleHotspot();
							}
						}}
					>
						<MatIcon name="wifi_tethering" size={15} />
					</button>
				{/if}
				<button
					class="shell-icon-btn sm"
					class:on={wifi.scanning}
					focusable
					aria-label="Scan for Wi-Fi networks"
					tooltip="Scan Networks"
					onclick={() => void wifi.scan()}
				>
					<MatIcon name="refresh" size={15} class={wifi.scanning ? 'shell-spin' : ''} />
				</button>
			{/if}
			{#if wifi}
				<switch
					active={wifi.enabled}
					valign="center"
					aria-label={wifi.enabled ? 'Turn Wi-Fi off' : 'Turn Wi-Fi on'}
					onstate-set={(_w: any, next: boolean) => {
						if (next !== wifi.enabled) void setWifiEnabled(next);
						return false;
					}}
				/>
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if !network || !wifi}
		<box class="shell-card wifi-empty-state" orientation="vertical" spacing={6} halign="fill">
			<MatIcon name="wifi_off" size={24} center class="shell-muted" />
			<label class="shell-pop-sub" halign="center">No network provider connected</label>
		</box>
	{:else if !wifi.enabled}
		<box class="shell-card wifi-empty-state" orientation="vertical" spacing={10} halign="fill" valign="center" vexpand={presentation !== 'popover'}>
			<box class="cc-device-avatar lg" width-request={38} height-request={38} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name={network.airplaneMode ? 'airplanemode_active' : 'wifi_off'} size={20} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title">
					{network.airplaneMode ? 'Airplane mode is enabled' : 'Wi-Fi is turned off'}
				</label>
				<label class="shell-pop-sub">
					{network.airplaneMode
						? 'Disable Airplane Mode or turn on Wi-Fi to browse nearby networks.'
						: 'Turn on Wi-Fi to view and join nearby wireless networks.'}
				</label>
			</box>
			<button
				class="shell-btn primary"
				halign="center"
				focusable
				aria-label="Turn on Wi-Fi"
				onclick={() => void setWifiEnabled(true)}
			>
				<box spacing={6} valign="center">
					<MatIcon name="wifi" size={16} />
					<label>Turn On Wi-Fi</label>
				</box>
			</button>
		</box>
	{:else}
		<!-- ERROR FEEDBACK BANNER -->
		{#if errorMessage}
			<box class="shell-card compact wifi-error-banner" spacing={8} valign="center" accessible-role="alert">
				<MatIcon name="error" size={16} class="shell-danger-icon" />
				<label xalign={0} hexpand wrap class="shell-pop-sub">{errorMessage}</label>
				<button
					class="shell-icon-btn sm"
					focusable
					aria-label="Dismiss error"
					onclick={() => (errorMessage = null)}
				>
					<MatIcon name="close" size={14} />
				</button>
			</box>
		{/if}

		<!-- CAPTIVE PORTAL SIGN-IN BANNER -->
		{#if wifi.captivePortal}
			<box class="shell-card accent compact wifi-portal-banner" spacing={8} valign="center" accessible-role="alert">
				<MatIcon name="captive_portal" size={18} class="shell-warn-icon" />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title">Captive Portal Sign-In Required</label>
					<label xalign={0} class="shell-pop-sub">This network requires browser login for full access.</label>
				</box>
				<button
					class="shell-btn primary"
					focusable
					aria-label="Open captive portal sign-in page"
					onclick={() => {
						void launchCaptivePortal(mergedConfig.portalCheckUrl);
						if (presentation === 'popover') handleClose?.();
					}}
				>
					Sign in
				</button>
			</box>
		{/if}

		<!-- HOTSPOT SINGLE-RADIO CONFIRMATION -->
		{#if confirmHotspot && !wifi.hotspot.active}
			<box class="shell-card accent compact" orientation="vertical" spacing={8}>
				<box spacing={8} valign="center">
					<MatIcon name="wifi_tethering" size={18} class="shell-warn-icon" />
					<box orientation="vertical" spacing={2} hexpand>
						<label xalign={0} class="shell-pop-title">Start Wi-Fi Hotspot?</label>
						<label xalign={0} class="shell-pop-sub" wrap>
							Starting a hotspot on a single-radio Wi-Fi adapter will disconnect "{wifi.ssid}".
						</label>
					</box>
				</box>
				<box spacing={6} halign="end">
					<button
						class="shell-chip sm"
						focusable
						onclick={() => {
							confirmHotspot = false;
						}}
					>
						Cancel
					</button>
					<button
						class="shell-btn primary"
						focusable
						onclick={() => {
							confirmHotspot = false;
							void toggleHotspot();
						}}
					>
						Start Hotspot
					</button>
				</box>
			</box>
		{/if}

		<!-- ACTIVE HOTSPOT BANNER -->
		{#if wifi.hotspot.active}
			<box class="shell-card accent compact" spacing={8} valign="center">
				<MatIcon name="wifi_tethering" size={18} class="shell-primary-icon" />
				<box orientation="vertical" spacing={1} hexpand valign="center">
					<label xalign={0} class="shell-pop-title">
						Hotspot Active{wifi.hotspot.ssid ? ` · ${wifi.hotspot.ssid}` : ''}
					</label>
					{#if wifi.hotspot.password}
						<label xalign={0} class="shell-pop-sub shell-num">Key: {wifi.hotspot.password}</label>
					{/if}
				</box>
				{#if wifi.hotspot.password}
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Copy hotspot password"
						tooltip="Copy Hotspot Key"
						onclick={() => clipboard.writeSecret(wifi.hotspot.password!)}
					>
						<MatIcon name="content_copy" size={15} />
					</button>
				{/if}
				{#if wifi.hotspot.ssid}
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Share hotspot QR code"
						tooltip="Share Hotspot QR"
						onclick={() =>
							void toggleQrShare(wifi.hotspot.ssid!, 'WPA2', wifi.hotspot.password ?? '')}
					>
						<MatIcon name="qr_code_2" size={15} />
					</button>
				{/if}
				<button
					class="shell-chip sm"
					focusable
					aria-label="Stop Wi-Fi hotspot"
					onclick={() => void toggleHotspot()}
				>
					Stop
				</button>
			</box>
		{/if}

		<!-- FORGET NETWORK CONFIRMATION CARD -->
		{#if confirmForgetSsid}
			<box class="shell-card compact wifi-confirm-card" orientation="vertical" spacing={8} accessible-role="alert">
				<box spacing={8} valign="center">
					<MatIcon name="delete_forever" size={17} class="shell-danger-icon" />
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title">Forget “{confirmForgetSsid}”?</label>
						<label xalign={0} class="shell-pop-sub">Saved password and auto-connect settings will be removed.</label>
					</box>
				</box>
				<box spacing={6} halign="end">
					<button
						class="shell-chip sm"
						focusable
						aria-label="Cancel forgetting network"
						onclick={() => (confirmForgetSsid = null)}
					>
						Cancel
					</button>
					<button
						class="shell-btn danger"
						focusable
						aria-label={`Confirm forget ${confirmForgetSsid}`}
						onclick={() => confirmForgetSsid && void performForget(confirmForgetSsid)}
					>
						Forget
					</button>
				</box>
			</box>
		{/if}

		<!-- WI-FI QR CODE SHARE CARD -->
		{#if qrOpen}
			<box class="shell-card compact" orientation="vertical" spacing={8}>
				<centerbox>
					<box type="start" spacing={6} valign="center">
						<MatIcon name="qr_code_2" size={16} class="shell-primary-icon" />
						<label class="shell-pop-title" ellipsize="end" max-width-chars={20}>Share {qrSsid}</label>
					</box>
					<box type="end" spacing={4} valign="center">
						{#if qrPassword}
							<button
								class="shell-chip sm"
								focusable
								aria-label={`Copy Wi-Fi password for ${qrSsid}`}
								onclick={() => clipboard.writeSecret(qrPassword)}
							>
								Copy Key
							</button>
						{/if}
						<button
							class="shell-icon-btn sm"
							focusable
							aria-label="Close QR code"
							onclick={closeQrShare}
						>
							<MatIcon name="close" size={15} />
						</button>
					</box>
				</centerbox>
				{#if qrMatrix}
					<drawingarea
						{@attach attachQrCanvas}
						accessible-role="img"
						aria-label={`Wi-Fi QR code for ${qrSsid}`}
						width-request={156}
						height-request={156}
						halign="center"
					/>
				{:else if qrError}
					<label class="shell-pop-sub shell-danger-icon" halign="center">{qrError}</label>
				{/if}
			</box>
		{/if}

		<!-- NETWORKMANAGER SECRET AGENT INLINE PROMPT -->
		{#if pendingWifiSecret && network?.respondToSecret}
			<box class="shell-card accent compact" orientation="vertical" spacing={8} accessible-role="alert">
				<box spacing={8} valign="center">
					<MatIcon name="vpn_key" size={16} class="shell-primary-icon" />
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title">Password Required: {pendingWifiSecret.connectionId}</label>
						<label xalign={0} class="shell-pop-sub">
							Enter {pendingWifiSecret.secretKey} to continue connecting
						</label>
					</box>
				</box>
				<box spacing={6} valign="center">
					<entry
						{@attach focusOnMount(60)}
						class="shell-entry"
						hexpand
						visibility={showSecretInput}
						aria-label={`Secret for ${pendingWifiSecret.connectionId}`}
						placeholder-text="Enter password…"
						value={secretInput}
						oninput={(v: string) => (secretInput = v)}
						onactivate={() => {
							if (secretInput.length > 0) network.respondToSecret?.(true, secretInput);
						}}
					/>
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label={showSecretInput ? 'Hide password' : 'Show password'}
						aria-pressed={showSecretInput}
						onclick={() => (showSecretInput = !showSecretInput)}
					>
						<MatIcon name={showSecretInput ? 'visibility_off' : 'visibility'} size={15} />
					</button>
				</box>
				<box spacing={6} halign="end">
					<button
						class="shell-chip sm"
						focusable
						onclick={() => network.respondToSecret?.(false)}
					>
						Cancel
					</button>
					<button
						class="shell-btn primary"
						focusable
						disabled={secretInput.length === 0}
						onclick={() => network.respondToSecret?.(true, secretInput)}
					>
						Submit
					</button>
				</box>
			</box>
		{/if}

		<!-- CONNECTION DRAWER (WPA-PSK / WPA3-SAE / WEP / 802.1X Enterprise / Hidden SSID) -->
		{#if drawerOpen}
			<box class="shell-card wifi-join-drawer" orientation="vertical" spacing={8}>
				<centerbox>
					<box type="start" spacing={7} valign="center">
						<MatIcon name={drawerHidden ? 'wifi_find' : 'lock'} size={16} class="shell-primary-icon" />
						<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={22}>
							{drawerHidden ? 'Join Hidden Network' : `Join ${drawerSsid}`}
						</label>
					</box>
					<box type="end" spacing={4} valign="center">
						{#if inputMode?.oskAvailable}
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Toggle on-screen keyboard"
								tooltip="On-Screen Keyboard"
								onclick={() => void inputMode.toggleOsk?.()}
							>
								<MatIcon name="keyboard" size={15} />
							</button>
						{/if}
						<button
							class="shell-icon-btn sm"
							focusable
							aria-label="Close join dialog"
							onclick={closeDrawer}
						>
							<MatIcon name="close" size={15} />
						</button>
					</box>
				</centerbox>

				{#if drawerHidden}
					<entry
						{@attach focusOnMount(60)}
						class="shell-entry"
						hexpand
						aria-label="Hidden network SSID"
						placeholder-text="Network Name (SSID)…"
						value={drawerSsid}
						oninput={(v: string) => (drawerSsid = v)}
					/>
				{/if}

				<SegmentedControl
					label="Wi-Fi security mode"
					options={SECURITY_OPTIONS}
					value={drawerSecurity}
					onchange={(mode: WifiSecurityType) => (drawerSecurity = mode)}
				/>

				{#if drawerSecurity === 'wpa-eap'}
					<SegmentedControl
						label="802.1X EAP method"
						options={EAP_METHOD_OPTIONS}
						value={drawerEapMethod}
						onchange={(m: WifiEapMethod) => {
							drawerEapMethod = m;
							if (m === 'ttls') drawerPhase2 = 'pap';
							if (m === 'peap') drawerPhase2 = 'mschapv2';
						}}
					/>
					{#if drawerEapMethod === 'peap' || drawerEapMethod === 'ttls'}
						<SegmentedControl
							label="Phase 2 authentication"
							options={PHASE2_OPTIONS}
							value={drawerPhase2}
							onchange={(p: WifiPhase2Auth) => (drawerPhase2 = p)}
						/>
					{/if}
					<entry
						class="shell-entry"
						hexpand
						aria-label="802.1X enterprise identity or username"
						placeholder-text="Identity / Username (e.g. user@corp.org)…"
						value={drawerIdentity}
						oninput={(v: string) => (drawerIdentity = v)}
					/>
					{#if drawerEapMethod === 'tls'}
						<entry
							class="shell-entry"
							hexpand
							aria-label="Client certificate file path"
							placeholder-text="Client cert path (/path/to/client.pem)…"
							value={drawerClientCert}
							oninput={(v: string) => (drawerClientCert = v)}
						/>
						<entry
							class="shell-entry"
							hexpand
							aria-label="Private key file path"
							placeholder-text="Private key path (/path/to/key.pem)…"
							value={drawerPrivateKey}
							oninput={(v: string) => (drawerPrivateKey = v)}
						/>
						<entry
							class="shell-entry"
							hexpand
							visibility={showPassword}
							aria-label="Private key password (optional)"
							placeholder-text="Private key password (optional)…"
							value={drawerPrivateKeyPass}
							oninput={(v: string) => (drawerPrivateKeyPass = v)}
						/>
					{/if}
					<button
						class="shell-chip sm"
						halign="start"
						focusable
						aria-expanded={showEapAdvanced}
						onclick={() => (showEapAdvanced = !showEapAdvanced)}
					>
						{showEapAdvanced ? 'Hide CA & Advanced' : 'CA Cert & Advanced…'}
					</button>
					<revealer
						reveal-child={showEapAdvanced}
						transition-type="slide-down"
						transition-duration={scaleDuration(160)}
					>
						<box orientation="vertical" spacing={6}>
							<entry
								class="shell-entry"
								hexpand
								aria-label="CA certificate file path (optional)"
								placeholder-text="CA cert path (optional)…"
								value={drawerCaCert}
								oninput={(v: string) => (drawerCaCert = v)}
							/>
							<entry
								class="shell-entry"
								hexpand
								aria-label="Domain suffix match (optional)"
								placeholder-text="Domain suffix match (e.g. corp.org)…"
								value={drawerDomainSuffix}
								oninput={(v: string) => (drawerDomainSuffix = v)}
							/>
							{#if drawerEapMethod === 'peap' || drawerEapMethod === 'ttls'}
								<entry
									class="shell-entry"
									hexpand
									aria-label="Anonymous identity (optional)"
									placeholder-text="Anonymous identity (optional)…"
									value={drawerAnonIdentity}
									oninput={(v: string) => (drawerAnonIdentity = v)}
								/>
							{/if}
						</box>
					</revealer>
				{/if}

				{#if drawerSecurity !== 'open' && !(drawerSecurity === 'wpa-eap' && drawerEapMethod === 'tls')}
					<box spacing={6} valign="center">
						<entry
							{@attach drawerHidden ? undefined : focusOnMount(60)}
							class="shell-entry"
							hexpand
							visibility={showPassword}
							aria-label={drawerSecurity === 'wpa-eap' ? '802.1X password' : drawerSecurity === 'wep' ? 'WEP key' : 'Wi-Fi passphrase'}
							placeholder-text={drawerSecurity === 'wpa-eap' ? 'Enterprise password…' : drawerSecurity === 'wep' ? 'WEP key (5/13 chars or 10/26 hex)…' : 'Passphrase (8–63 chars)…'}
							value={drawerPassword}
							oninput={(v: string) => (drawerPassword = v)}
							onactivate={submitDrawer}
						/>
						<button
							class="shell-icon-btn sm"
							focusable
							aria-label={showPassword ? 'Hide password' : 'Show password'}
							aria-pressed={showPassword}
							onclick={() => (showPassword = !showPassword)}
						>
							<MatIcon name={showPassword ? 'visibility_off' : 'visibility'} size={15} />
						</button>
					</box>
				{/if}

				<box spacing={6} halign="end">
					<button class="shell-chip sm" focusable onclick={closeDrawer}>Cancel</button>
					<button
						class="shell-btn primary"
						focusable
						disabled={!canSubmitDrawer || connectingSsid !== null}
						aria-label={`Connect to ${drawerSsid || 'network'}`}
						onclick={submitDrawer}
					>
						{connectingSsid ? 'Connecting…' : 'Connect'}
					</button>
				</box>
			</box>
		{:else}
		<!-- NETWORK LISTS -->
		<scrolledwindow
			vexpand={presentation !== 'popover'}
			min-content-height={presentation === 'subpage' || presentation === 'settings' ? 260 : undefined}
			max-content-height={presentation === 'subpage' ? 400 : presentation === 'popover' ? 320 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage' || presentation === 'settings'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={8} valign="start">
				{#if wifi.connected || (network.primaryKind === 'ethernet' && network.ethernet.connected)}
					{@const heroIp = wifi.connected ? wifi.ipAddress : network.ethernet.ipAddress}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">CONNECTED</label>
						<box class="shell-card compact wifi-hero-card" orientation="vertical" spacing={2}>
							<ActionRow
								selected={false}
								label={wifi.connected ? wifi.ssid : network.ethernet.interfaceName || 'Ethernet'}
								tooltip={heroIp ? `IP: ${heroIp} · Click to copy` : 'Connected'}
								onclick={() => {
									if (heroIp) clipboard.writeText(heroIp);
								}}
								menuItems={activeAp
									? apMenuItems(activeAp)
									: [
											...(wifi.connected
												? [
														{
															id: 'qr',
															label: 'Share Wi-Fi QR Code',
															icon: 'qr_code_2',
															action: () => void toggleQrShare(wifi.ssid, wifi.security)
														} satisfies ContextMenuItem,
														{
															id: 'disc',
															label: 'Disconnect',
															icon: 'wifi_off',
															action: () => void disconnectNow()
														} satisfies ContextMenuItem
													]
												: [])
										]}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box class="cc-device-avatar on" width-request={30} height-request={30} hexpand={false} vexpand={false} halign="center" valign="center">
											<MatIcon
												name={wifi.connected ? wifiSignalIcon(wifi.signal, true, true) : 'lan'}
												size={16}
												center
											/>
										</box>
										<box orientation="vertical" spacing={1} valign="center">
											<box spacing={5} valign="center">
												<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={16}>
													{wifi.connected ? wifi.ssid : network.ethernet.interfaceName || 'Ethernet'}
												</label>
												<MatIcon name="check_circle" size={13} class="shell-primary-icon" />
											</box>
											<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" max-width-chars={26}>
												{wifi.connected
													? [
															wifi.band,
															wifi.ipAddress || wifi.security || 'Open',
															`${wifi.signal}%`,
															wifi.metered ? 'Metered' : ''
														]
															.filter(Boolean)
															.join(' · ')
													: [
															'Wired',
															network.ethernet.speedMbps > 0 ? `${network.ethernet.speedMbps} Mbps` : '',
															network.ethernet.ipAddress
														]
															.filter(Boolean)
															.join(' · ')}
											</label>
										</box>
									</box>
									{#if wifi.connected}
										<box type="end" spacing={4} valign="center">
											<button
												class="shell-icon-btn sm"
												class:on={qrOpen && qrSsid === wifi.ssid}
												focusable
												aria-label={`Share QR code for ${wifi.ssid}`}
												tooltip="Share Wi-Fi QR"
												onclick={() => void toggleQrShare(wifi.ssid, wifi.security)}
											>
												<MatIcon name="qr_code_2" size={15} />
											</button>
											<button
												class="shell-icon-btn sm"
												focusable
												aria-label={`Disconnect from ${wifi.ssid}`}
												tooltip="Disconnect"
												onclick={() => void disconnectNow()}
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

				{#if listsReady && savedAps.length > 0}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">SAVED NETWORKS</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each savedAps as ap (ap.ssid)}
								{@const isConnecting = connectingSsid === ap.ssid}
								<ActionRow
									label={`${ap.ssid}, saved, signal ${ap.signal}%`}
									tooltip={`${ap.ssid} · Saved · Click to connect`}
									onclick={() => handleApClick(ap)}
									menuItems={apMenuItems(ap)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											<box class="cc-device-avatar" width-request={28} height-request={28} hexpand={false} vexpand={false} halign="center" valign="center">
												<MatIcon name={wifiSignalIcon(ap.signal, true, true)} size={15} center class="shell-primary-icon" />
											</box>
											<box orientation="vertical" spacing={0} valign="center">
												<box spacing={4} valign="center">
													<label xalign={0} ellipsize="end" max-width-chars={18}>{ap.ssid}</label>
													{#if pinnedSsids.includes(ap.ssid)}
														<MatIcon name="push_pin" size={12} class="shell-primary-icon" />
													{/if}
												</box>
												<box spacing={4} valign="center">
													{#if ap.security}
														<MatIcon name="lock" size={12} class="shell-muted" />
													{/if}
													<label xalign={0} class="shell-pop-sub">
														{[ap.security || 'Open', ap.band, 'Saved'].filter(Boolean).join(' · ')}
													</label>
												</box>
											</box>
										</box>
										<label type="end" class="shell-badge shell-num" class:accent={isConnecting}>
											{isConnecting ? 'Joining…' : `${ap.signal}%`}
										</label>
									</centerbox>
								</ActionRow>
							{/each}
						</box>
					</box>
				{/if}

				{#if listsReady && availableAps.length > 0}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">AVAILABLE NETWORKS</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each visibleAvailableAps as ap (ap.ssid)}
								{@const isConnecting = connectingSsid === ap.ssid}
								<ActionRow
									selected={drawerOpen && !drawerHidden && drawerSsid === ap.ssid}
									label={`${ap.ssid}, ${ap.security || 'Open'}, signal ${ap.signal}%`}
									tooltip={`${ap.ssid} · ${ap.security || 'Open'} · Click to connect`}
									onclick={() => handleApClick(ap)}
									menuItems={apMenuItems(ap)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											<box class="cc-device-avatar" width-request={28} height-request={28} hexpand={false} vexpand={false} halign="center" valign="center">
												<MatIcon name={wifiSignalIcon(ap.signal, true, true)} size={15} center class="shell-muted" />
											</box>
											<box orientation="vertical" spacing={0} valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={18}>{ap.ssid}</label>
												<box spacing={4} valign="center">
													<MatIcon name={ap.security ? 'lock' : 'lock_open'} size={12} class="shell-muted" />
													<label xalign={0} class="shell-pop-sub">
														{[ap.security || 'Open', ap.band].filter(Boolean).join(' · ')}
													</label>
												</box>
											</box>
										</box>
										<label type="end" class="shell-badge shell-num" class:accent={isConnecting}>
											{isConnecting ? 'Joining…' : `${ap.signal}%`}
										</label>
									</centerbox>
								</ActionRow>
							{/each}
							{#if remainingAps > 0}
								<button
									class="shell-btn ghost"
									halign="center"
									margin-top={4}
									focusable
									aria-label={`Show more Wi-Fi networks (${remainingAps} remaining)`}
									onclick={() => (apLimit += 24)}
								>
									Show more ({remainingAps} remaining)
								</button>
							{/if}
						</box>
					</box>
				{/if}

				{#if listsReady && aps.length === 0 && !wifi.connected}
					<box class="shell-card wifi-empty-state" orientation="vertical" spacing={8} halign="fill">
						<MatIcon name="wifi_find" size={24} center class="shell-muted" />
						<label class="shell-pop-sub" halign="center">No wireless networks found nearby</label>
						<box spacing={6} halign="center">
							<button class="shell-chip sm on" focusable onclick={() => void wifi.scan()}>
								Scan Networks
							</button>
							<button class="shell-chip sm" focusable onclick={openHiddenJoinDrawer}>
								Join Hidden…
							</button>
						</box>
					</box>
				{/if}
			</box>
		</scrolledwindow>
		{/if}
	{/if}
</box>
