<script lang="ts">
	import { POPOVER_WIDTH_COMPACT, popoverMaxBodyHeight } from '#ui/lib/popover-metrics.ts';
	/**
	 * Flagship Wi-Fi Panel (`src/modules/wifi/WifiPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone' | 'settings'` + `onBack?`.
	 * - Elevated Active Connection Hero Card: signal readout pill, band/frequency, security, link speed,
	 *   interactive Copy IP chip, metered indicator, and quick actions (Share QR, Copy IP, Disconnect).
	 * - Anti-jump list stabilization during scans and credential entry, plus calm non-jumpy scan status.
	 * - Inline per-AP password/auth `<revealer>` (`scaleDuration(180)`) for Open, WPA2-PSK, WPA3-SAE,
	 *   WEP, and 802.1X Enterprise, plus top `<revealer>` for Hidden Networks & Wi-Fi QR Code Share.
	 * - Clear Saved vs Available network grouping (with collapsible out-of-range saved profiles).
	 */
	import { untrack } from 'svelte';
	import { useConfigRev } from './config-rev.svelte.ts';
	import type { InputModeContract } from './deps.types.ts';
	import type {
		NetworkContract,
		SavedWifiConnection,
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
		ContextMenu,
		contextMenuTrigger,
		generateQrMatrix,
		MatIcon,
		PopoverHeader,
		SegmentedControl,
		type ContextMenuApi,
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
		monitorHeight = 1080,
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
		monitorHeight?: number;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getWifiContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const mergedConfig = $derived.by<WifiConfig>(() => {
		void cfgRev.value;
		return {
			...(resolvedCtx?.config ?? {}),
			...(config ?? {})
		};
	});
	const network = $derived<NetworkContract | undefined>(
		resolvedCtx?.useOptional<NetworkContract>('network') ??
			host?.registry?.useOptional<NetworkContract>('network')
	);
	const inputMode = $derived<InputModeContract | undefined>(
		resolvedCtx?.useOptional<InputModeContract>('input-mode') ??
			host?.registry?.useOptional<InputModeContract>('input-mode')
	);
	const wifi = $derived(network?.wifi);
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);

	// Inline auth & hidden network drawer state
	let drawerOpen = $state(false);
	let drawerHidden = $state(false);
	let mountedAuthSsid = $state('');
	let authRevealed = $state(false);
	let hiddenRevealed = $state(false);
	let authOpenTimer: ReturnType<typeof setTimeout> | null = null;
	let authUnmountTimer: ReturnType<typeof setTimeout> | null = null;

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
	let lastErrorText = $state('');

	// Out-of-range saved connections toggle
	let showOutOfRange = $state(false);

	// Hero copy IP feedback & context menu
	let copiedIp = $state(false);
	let copyIpTimer: ReturnType<typeof setTimeout> | null = null;
	let heroMenu: ContextMenuApi | null = null;

	// Scan completion feedback without layout shift
	let scanJustFinished = $state(false);
	let prevScanning = false;
	let scanDoneTimer: ReturnType<typeof setTimeout> | null = null;

	// SecretAgent inline prompt state (non-VPN Wi-Fi secrets)
	const pendingWifiSecret = $derived(
		network?.pendingSecret && !network.pendingSecret.isVpn ? network.pendingSecret : null
	);
	let secretInput = $state('');
	let showSecretInput = $state(false);

	// Forget & Hotspot confirmations (with retained label for smooth slide-up)
	let confirmForgetSsid = $state<string | null>(null);
	let lastForgetSsid = $state('');
	let confirmHotspot = $state(false);

	// QR share state
	let qrOpen = $state(false);
	let qrSsid = $state('');
	let qrPassword = $state('');
	let qrMatrix = $state<QrMatrix | null>(null);
	let qrError = $state<string | null>(null);
	let qrReqSeq = 0;

	// Persisted pinned SSIDs
	const pinStore = createShellStore<string[]>('wifi_pinned_ssids.json', [], { debounceMs: 120 });
	let pinnedSsids = $state<string[]>(
		Array.isArray(pinStore.current)
			? pinStore.current.filter((s): s is string => typeof s === 'string' && s.length > 0)
			: []
	);

	// Clear transient disclosures when popover closes
	$effect(() => {
		if (!active) {
			confirmForgetSsid = null;
			confirmHotspot = false;
			closeDrawer(true);
		}
	});

	// Auto-summon OSK in tablet mode when password drawer or secret prompt opens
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

	// Track scan completion badge cleanly
	$effect(() => {
		const scanning = Boolean(wifi?.scanning);
		if (prevScanning && !scanning) {
			scanJustFinished = true;
			if (scanDoneTimer !== null) clearTimeout(scanDoneTimer);
			scanDoneTimer = setTimeout(() => {
				scanDoneTimer = null;
				scanJustFinished = false;
			}, 2400);
		} else if (scanning) {
			scanJustFinished = false;
			if (scanDoneTimer !== null) {
				clearTimeout(scanDoneTimer);
				scanDoneTimer = null;
			}
		}
		prevScanning = scanning;
	});

	$effect(() => {
		if (errorMessage) lastErrorText = errorMessage;
	});
	$effect(() => {
		if (confirmForgetSsid) lastForgetSsid = confirmForgetSsid;
	});

	$effect(() => {
		return () => {
			qrReqSeq++;
			pinStore.destroy();
			if (authOpenTimer !== null) clearTimeout(authOpenTimer);
			if (authUnmountTimer !== null) clearTimeout(authUnmountTimer);
			if (copyIpTimer !== null) clearTimeout(copyIpTimer);
			if (scanDoneTimer !== null) clearTimeout(scanDoneTimer);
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

	function triggerCopyIp(ip: string) {
		if (!ip) return;
		clipboard.writeText(ip);
		copiedIp = true;
		if (copyIpTimer !== null) clearTimeout(copyIpTimer);
		copyIpTimer = setTimeout(() => {
			copyIpTimer = null;
			copiedIp = false;
		}, 1600);
	}

	const SECURITY_OPTIONS: Array<SegmentOption<WifiSecurityType>> = [
		{ id: 'open', label: 'Open' },
		{ id: 'wpa-psk', label: 'WPA2' },
		{ id: 'sae', label: 'WPA3' },
		{ id: 'wpa-eap', label: '802.1X' }
	];

	const aps = $derived(wifi?.accessPoints ?? []);
	const activeAp = $derived(aps.find((a) => a.inUse) ?? null);

	// List order stabilization: freeze current SSID rank while scanning or interacting so rows never jump
	let lockedSsidOrder = $state<string[]>([]);
	const isOrderStabilized = $derived(
		Boolean(wifi?.scanning || drawerOpen || connectingSsid !== null || confirmForgetSsid !== null)
	);
	$effect(() => {
		if (isOrderStabilized) {
			untrack(() => {
				if (lockedSsidOrder.length === 0) {
					const sorted = sortPinnedFirst(
						aps.filter((a) => !a.inUse),
						pinnedSsids,
						(a) => a.ssid,
						(a, b) => b.signal - a.signal
					);
					lockedSsidOrder = sorted.map((a) => a.ssid);
				}
			});
		} else {
			untrack(() => {
				if (lockedSsidOrder.length > 0) lockedSsidOrder = [];
			});
		}
	});

	function sortStabilizedAps(list: WifiAccessPoint[]): WifiAccessPoint[] {
		if (lockedSsidOrder.length === 0) {
			return sortPinnedFirst(
				list,
				pinnedSsids,
				(a) => a.ssid,
				(a, b) => b.signal - a.signal
			);
		}
		const rank = new Map<string, number>();
		lockedSsidOrder.forEach((ssid, i) => rank.set(ssid, i));
		return [...list].sort((a, b) => {
			const ra = rank.get(a.ssid);
			const rb = rank.get(b.ssid);
			if (ra !== undefined && rb !== undefined) return ra - rb;
			if (ra !== undefined) return -1;
			if (rb !== undefined) return 1;
			return b.signal - a.signal || a.ssid.localeCompare(b.ssid);
		});
	}

	const savedAps = $derived(sortStabilizedAps(aps.filter((a) => !a.inUse && a.saved)));
	const availableAps = $derived(sortStabilizedAps(aps.filter((a) => !a.inUse && !a.saved)));
	const outOfRangeSaved = $derived.by((): SavedWifiConnection[] => {
		const inRangeSsids = new Set(aps.map((a) => a.ssid));
		return (wifi?.savedConnections ?? []).filter(
			(s) => s.ssid && !inRangeSsids.has(s.ssid) && s.ssid !== wifi?.ssid
		);
	});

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

	const passwordValidationHint = $derived.by(() => {
		if (!drawerOpen || drawerSecurity === 'open') return '';
		if (drawerSecurity === 'wep') {
			if (drawerPassword.length > 0 && !canSubmitDrawer) {
				return 'WEP key must be 5/13 characters or 10/26 hex digits';
			}
			return '';
		}
		if (drawerSecurity === 'wpa-eap') {
			if (!drawerIdentity.trim() && drawerPassword.length > 0) {
				return 'Enter an enterprise username / identity';
			}
			return '';
		}
		if (drawerPassword.length > 0 && !canSubmitDrawer) {
			return 'Passphrase must be 8–63 characters (or 64 hex)';
		}
		return '';
	});

	function signalQualityLabel(signal: number): string {
		if (signal >= 75) return 'Excellent signal';
		if (signal >= 50) return 'Good signal';
		if (signal >= 25) return 'Fair signal';
		return 'Weak signal';
	}

	const headerSubtitle = $derived.by(() => {
		if (!network || !wifi) return 'Unavailable';
		if (network.airplaneMode) return 'Airplane mode active';
		if (!wifi.enabled) return 'Wi-Fi is off';
		if (wifi.hotspot.active) return `Hotspot · ${wifi.hotspot.ssid || 'Active'}`;
		if (wifi.connected) return `${wifi.ssid} · ${wifi.signal}%`;
		if (wifi.scanning) return 'Scanning for networks…';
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

	function clearDrawerTimers() {
		if (authOpenTimer !== null) {
			clearTimeout(authOpenTimer);
			authOpenTimer = null;
		}
		if (authUnmountTimer !== null) {
			clearTimeout(authUnmountTimer);
			authUnmountTimer = null;
		}
	}

	function openHiddenJoinDrawer() {
		errorMessage = null;
		confirmForgetSsid = null;
		confirmHotspot = false;
		clearDrawerTimers();
		authRevealed = false;
		mountedAuthSsid = '';
		resetDrawerFields();
		drawerOpen = true;
		drawerHidden = true;
		drawerSecurity = 'wpa-psk';
		hiddenRevealed = true;
	}

	function openApJoinDrawer(ap: WifiAccessPoint) {
		errorMessage = null;
		confirmForgetSsid = null;
		confirmHotspot = false;
		clearDrawerTimers();
		hiddenRevealed = false;
		resetDrawerFields();
		drawerOpen = true;
		drawerHidden = false;
		drawerSsid = ap.ssid;
		drawerSecurity = inferSecurityType(ap);
		mountedAuthSsid = ap.ssid;
		const dur = scaleDuration(180);
		if (dur <= 0) {
			authRevealed = true;
		} else {
			authRevealed = false;
			authOpenTimer = setTimeout(() => {
				authOpenTimer = null;
				if (drawerOpen && !drawerHidden && mountedAuthSsid === ap.ssid) {
					authRevealed = true;
				}
			}, 16);
		}
	}

	function closeDrawer(immediate = false) {
		clearDrawerTimers();
		drawerOpen = false;
		hiddenRevealed = false;
		authRevealed = false;
		const dur = immediate ? 0 : scaleDuration(180);
		if (dur <= 0) {
			drawerHidden = false;
			mountedAuthSsid = '';
			resetDrawerFields();
			return;
		}
		authUnmountTimer = setTimeout(() => {
			authUnmountTimer = null;
			if (!drawerOpen) {
				drawerHidden = false;
				mountedAuthSsid = '';
				resetDrawerFields();
			}
		}, dur + 24);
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

	async function disableAirplaneMode() {
		if (!network) return;
		errorMessage = null;
		try {
			await network.setAirplaneMode(false);
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Failed to turn off Airplane Mode';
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
		if (drawerOpen && !drawerHidden && drawerSsid === ap.ssid) {
			closeDrawer();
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

			const r = 8;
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

	const heroMenuItems = $derived.by((): ContextMenuItem[] => {
		if (!wifi) return [];
		if (activeAp) return apMenuItems(activeAp);
		if (!wifi.connected) return [];
		return [
			{
				id: 'qr',
				label: 'Share Wi-Fi QR Code',
				icon: 'qr_code_2',
				action: () => void toggleQrShare(wifi.ssid, wifi.security)
			},
			...(wifi.ipAddress
				? [
						{
							id: 'copy-ip',
							label: `Copy IP (${wifi.ipAddress})`,
							icon: 'content_copy',
							action: () => triggerCopyIp(wifi.ipAddress)
						} satisfies ContextMenuItem
					]
				: []),
			{ id: 'sep', label: '', separator: true },
			{
				id: 'disc',
				label: 'Disconnect',
				icon: 'wifi_off',
				action: () => void disconnectNow()
			}
		];
	});
</script>

{#snippet authFormBody(isHidden: boolean)}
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
			transition-duration={scaleDuration(180)}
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
				{@attach focusOnMount(isHidden ? 60 : scaleDuration(180) > 0 ? 120 : 20)}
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
				tooltip={showPassword ? 'Hide password' : 'Show password'}
				onclick={() => (showPassword = !showPassword)}
			>
				<MatIcon name={showPassword ? 'visibility_off' : 'visibility'} size={15} />
			</button>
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
		</box>
	{/if}

	{#if passwordValidationHint}
		<label xalign={0} class="wifi-auth-hint" wrap>{passwordValidationHint}</label>
	{/if}

	<box spacing={6} halign="end">
		<button class="shell-chip sm" focusable onclick={() => closeDrawer()}>Cancel</button>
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
{/snippet}

{#snippet apRowItem(ap: WifiAccessPoint, isSaved: boolean)}
	{@const isConnecting = connectingSsid === ap.ssid}
	{@const isAuthTarget = !drawerHidden && mountedAuthSsid === ap.ssid}
	{@const isPinned = pinnedSsids.includes(ap.ssid)}
	{@const metaLine = [ap.security || 'Open', ap.band, isSaved ? 'Saved' : ''].filter(Boolean).join(' · ')}
	<box class="wifi-ap-item" class:expanded={isAuthTarget && authRevealed} orientation="vertical" spacing={0}>
		<ActionRow
			selected={isAuthTarget && authRevealed}
			label={`${ap.ssid}, ${isSaved ? 'saved, ' : ''}${ap.security || 'Open'}, signal ${ap.signal}%`}
			tooltip={`${ap.ssid} · ${metaLine} · Click to ${isSaved || inferSecurityType(ap) === 'open' ? 'connect' : 'enter password'}`}
			onclick={() => handleApClick(ap)}
			menuItems={apMenuItems(ap)}
		>
			<centerbox>
				<box type="start" spacing={8} valign="center">
					<box
						class="cc-device-avatar"
						class:wifi-avatar-saved={isSaved && !isConnecting}
						class:on={isConnecting || (isAuthTarget && authRevealed)}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon
							name={isConnecting ? 'sync' : wifiSignalIcon(ap.signal, true, true)}
							size={15}
							center
							class={isConnecting ? 'shell-spin' : isAuthTarget && authRevealed ? '' : isSaved ? 'shell-primary-icon' : 'shell-muted'}
						/>
					</box>
					<box orientation="vertical" spacing={1} valign="center">
						<box spacing={5} valign="center">
							<label xalign={0} class="wifi-row-title" ellipsize="end" max-width-chars={presentation === 'settings' ? 34 : 17}>{ap.ssid}</label>
							{#if isPinned}
								<MatIcon name="push_pin" size={12} class="shell-primary-icon" />
							{/if}
							{#if isSaved}
								<label class="wifi-row-badge saved-tag">Saved</label>
							{/if}
						</box>
						<box spacing={4} valign="center">
							<MatIcon name={ap.security ? 'lock' : 'lock_open'} size={12} class="shell-muted" />
							<label xalign={0} class="wifi-row-sub">
								{isConnecting ? 'Connecting…' : metaLine}
							</label>
						</box>
					</box>
				</box>
				<box type="end" spacing={4} valign="center">
					{#if isConnecting}
						<box class="wifi-row-badge joining" spacing={4} valign="center">
							<MatIcon name="sync" size={12} class="shell-spin" />
							<label>Joining…</label>
						</box>
					{:else}
						<label class="wifi-row-badge shell-num">{ap.signal}%</label>
					{/if}
				</box>
			</centerbox>
		</ActionRow>

		{#if isAuthTarget}
			<revealer
				reveal-child={authRevealed}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="wifi-inline-auth" orientation="vertical" spacing={8}>
					{@render authFormBody(false)}
				</box>
			</revealer>
		{/if}
	</box>
{/snippet}

<box
	{@attach shortcut('Escape', handlePanelEscape)}
	class="wifi-panel wifi-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? POPOVER_WIDTH_COMPACT : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover' && presentation !== 'settings'}
	accessible-role="region"
	aria-label="Wi-Fi Settings"
>
	{#snippet toolbarActions()}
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
				aria-label={wifi.scanning ? 'Scanning for Wi-Fi networks' : 'Scan for Wi-Fi networks'}
				aria-busy={wifi.scanning}
				tooltip={wifi.scanning ? 'Scanning nearby networks…' : 'Refresh Networks'}
				onclick={() => {
					if (!wifi.scanning) void wifi.scan();
				}}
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

	{#if presentation === 'settings'}
		<box class="shell-card compact" hexpand valign="center">
			<centerbox hexpand>
				<box type="start" spacing={9} valign="center">
					<box
						class="cc-device-avatar"
						class:on={Boolean(wifi?.enabled)}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon
							name={network?.airplaneMode && !wifi?.enabled
								? 'airplanemode_active'
								: wifi?.hotspot.active
									? 'wifi_tethering'
									: wifiSignalIcon(wifi?.signal ?? 0, Boolean(wifi?.enabled), Boolean(wifi?.connected))}
							size={15}
							center
							class={wifi?.enabled ? '' : 'shell-muted'}
						/>
					</box>
					<box orientation="vertical" spacing={1} valign="center">
						<label xalign={0} class="shell-pop-title">Wi-Fi Radio</label>
						<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" max-width-chars={44}>
							{headerSubtitle}
						</label>
					</box>
				</box>
				<box type="end" spacing={6} valign="center">
					{@render toolbarActions()}
				</box>
			</centerbox>
		</box>
	{:else}
		<PopoverHeader
			title="Wi-Fi"
			subtitle={headerSubtitle}
			icon="wifi"
			showBack={Boolean(handleBack)}
			onback={handleBack}
		>
			{#snippet actions()}
				{@render toolbarActions()}
			{/snippet}
		</PopoverHeader>
	{/if}

	{#if !network || !wifi}
		<box class="shell-card wifi-empty-state" orientation="vertical" spacing={10} halign="fill">
			<box class="wifi-state-emblem" width-request={44} height-request={44} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name="wifi_off" size={22} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title" halign="center">NetworkManager Unavailable</label>
				<label class="shell-pop-sub" halign="center" wrap max-width-chars={34} justify="center">
					No network provider is active on this session.
				</label>
			</box>
		</box>
	{:else if !wifi.enabled}
		<box
			class="shell-card wifi-empty-state"
			orientation="vertical"
			spacing={10}
			halign="fill"
			valign={presentation === 'settings' ? 'start' : 'center'}
			vexpand={presentation !== 'popover' && presentation !== 'settings'}
		>
			<box class="wifi-state-emblem" width-request={44} height-request={44} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name={network.airplaneMode ? 'airplanemode_active' : 'wifi_off'} size={22} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title" halign="center">
					{network.airplaneMode ? 'Airplane mode is enabled' : 'Wi-Fi is turned off'}
				</label>
				<label class="shell-pop-sub" halign="center" wrap max-width-chars={34} justify="center">
					{network.airplaneMode
						? 'Wireless radios are paused. Turn off Airplane Mode or re-enable Wi-Fi to browse networks.'
						: 'Turn on Wi-Fi to view saved profiles and join nearby wireless networks.'}
				</label>
			</box>
			<box spacing={6} halign="center">
				{#if network.airplaneMode}
					<button
						class="shell-chip sm"
						focusable
						aria-label="Turn off Airplane Mode"
						onclick={() => void disableAirplaneMode()}
					>
						<box spacing={5} valign="center">
							<MatIcon name="airplanemode_inactive" size={14} />
							<label>Airplane Off</label>
						</box>
					</button>
				{/if}
				<button
					class="shell-btn primary"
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
		</box>
	{:else}
		<!-- SMOOTH ZERO-GAP DISCLOSURE STACK (Errors, Portal, Hotspot, Confirm, QR, Secret, Hidden Join) -->
		<box orientation="vertical" spacing={0}>
			<revealer
				reveal-child={Boolean(errorMessage)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact wifi-error-banner" spacing={8} margin-bottom={8} valign="center" accessible-role="alert">
					<MatIcon name="error" size={16} class="shell-danger-icon" />
					<label xalign={0} hexpand wrap class="wifi-banner-msg">{lastErrorText}</label>
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Dismiss error"
						onclick={() => (errorMessage = null)}
					>
						<MatIcon name="close" size={14} />
					</button>
				</box>
			</revealer>

			<revealer
				reveal-child={wifi.captivePortal}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact wifi-portal-banner" spacing={8} margin-bottom={8} valign="center" accessible-role="alert">
					<MatIcon name="captive_portal" size={18} class="shell-warn-icon" />
					<box orientation="vertical" spacing={1} hexpand valign="center">
						<label xalign={0} class="shell-pop-title">Captive Portal Sign-In Required</label>
						<label xalign={0} class="wifi-banner-msg" wrap>This network requires browser login for full access.</label>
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
			</revealer>

			<revealer
				reveal-child={confirmHotspot && !wifi.hotspot.active}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact wifi-hotspot-confirm" orientation="vertical" spacing={8} margin-bottom={8}>
					<box spacing={8} valign="center">
						<MatIcon name="wifi_tethering" size={18} class="shell-warn-icon" />
						<box orientation="vertical" spacing={2} hexpand>
							<label xalign={0} class="shell-pop-title">Start Wi-Fi Hotspot?</label>
							<label xalign={0} class="wifi-banner-msg" wrap>
								Starting a hotspot on a single-radio Wi-Fi adapter will disconnect “{wifi.ssid}”.
							</label>
						</box>
					</box>
					<box spacing={6} halign="end">
						<button class="shell-chip sm" focusable onclick={() => (confirmHotspot = false)}>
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
			</revealer>

			<revealer
				reveal-child={wifi.hotspot.active}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact wifi-hotspot-active" spacing={8} margin-bottom={8} valign="center">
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
							class:on={qrOpen && qrSsid === wifi.hotspot.ssid}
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
			</revealer>

			<revealer
				reveal-child={Boolean(confirmForgetSsid)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact wifi-confirm-card" orientation="vertical" spacing={8} margin-bottom={8} accessible-role="alert">
					<box spacing={8} valign="center">
						<MatIcon name="delete_forever" size={17} class="shell-danger-icon" />
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="shell-pop-title">Forget “{lastForgetSsid}”?</label>
							<label xalign={0} class="wifi-banner-msg" wrap>Saved password and auto-connect settings will be removed.</label>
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
							aria-label={`Confirm forget ${lastForgetSsid}`}
							onclick={() => confirmForgetSsid && void performForget(confirmForgetSsid)}
						>
							Forget
						</button>
					</box>
				</box>
			</revealer>

			<revealer
				reveal-child={qrOpen}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact wifi-qr-card" orientation="vertical" spacing={8} margin-bottom={8}>
					<centerbox>
						<box type="start" spacing={6} valign="center">
							<MatIcon name="qr_code_2" size={16} class="shell-primary-icon" />
							<label class="shell-pop-title" ellipsize="end" max-width-chars={19}>Share {qrSsid}</label>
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
						<box class="wifi-qr-frame" halign="center">
							<drawingarea
								{@attach attachQrCanvas}
								accessible-role="img"
								aria-label={`Wi-Fi QR code for ${qrSsid}`}
								width-request={152}
								height-request={152}
								halign="center"
							/>
						</box>
					{:else if qrError}
						<label class="wifi-banner-msg" halign="center" wrap>{qrError}</label>
					{/if}
				</box>
			</revealer>

			<revealer
				reveal-child={Boolean(pendingWifiSecret && network?.respondToSecret)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				{#if pendingWifiSecret && network?.respondToSecret}
					<box class="shell-card compact wifi-secret-card" orientation="vertical" spacing={8} margin-bottom={8} accessible-role="alert">
						<box spacing={8} valign="center">
							<MatIcon name="vpn_key" size={16} class="shell-primary-icon" />
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="shell-pop-title">Password Required: {pendingWifiSecret.connectionId}</label>
								<label xalign={0} class="wifi-banner-msg">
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
			</revealer>

			<!-- TOP REVEALER FOR HIDDEN NETWORK JOIN -->
			<revealer
				reveal-child={hiddenRevealed}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				{#if drawerHidden}
					<box class="shell-card compact wifi-hidden-drawer" orientation="vertical" spacing={8} margin-bottom={8}>
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="wifi_find" size={16} class="shell-primary-icon" />
								<label xalign={0} class="shell-pop-title">Join Hidden Network</label>
							</box>
							<button
								type="end"
								class="shell-icon-btn sm"
								focusable
								aria-label="Close join hidden network"
								onclick={() => closeDrawer()}
							>
								<MatIcon name="close" size={15} />
							</button>
						</centerbox>

						<entry
							{@attach focusOnMount(60)}
							class="shell-entry"
							hexpand
							aria-label="Hidden network SSID"
							placeholder-text="Network Name (SSID)…"
							value={drawerSsid}
							oninput={(v: string) => (drawerSsid = v)}
						/>

						{@render authFormBody(true)}
					</box>
				{/if}
			</revealer>
		</box>

		<!-- NETWORK LISTS -->
		{#snippet panelBody()}
			{#if network && wifi}
				<box orientation="vertical" spacing={10} valign="start">
					{#if wifi.connected || (network.primaryKind === 'ethernet' && network.ethernet.connected)}
						{@const heroIp = wifi.connected ? wifi.ipAddress : network.ethernet.ipAddress}
						{@const isWiredFallback = !wifi.connected && network.ethernet.connected}
						<box orientation="vertical" spacing={5}>
							<centerbox class="wifi-sec-hdr">
								<label type="start" xalign={0} class="shell-section-label">ACTIVE CONNECTION</label>
								<label type="end" class="wifi-sec-pill">
									{wifi.connected ? (wifi.captivePortal ? 'Sign-in Required' : 'Connected') : 'Wired'}
								</label>
							</centerbox>

							<box
								class="shell-card wifi-hero-card"
								orientation="vertical"
								spacing={8}
								{@attach contextMenuTrigger(() => (heroMenuItems.length > 0 ? heroMenu : null))}
							>
								{#if heroMenuItems.length > 0}
									<ContextMenu label="Active connection actions" items={heroMenuItems} onbind={(api) => (heroMenu = api)} />
								{/if}

								<centerbox>
									<box type="start" spacing={9} valign="center">
										<box class="cc-device-avatar lg on" width-request={38} height-request={38} hexpand={false} vexpand={false} halign="center" valign="center">
											<MatIcon
												name={wifi.connected ? wifiSignalIcon(wifi.signal, true, true) : 'lan'}
												size={19}
												center
											/>
										</box>
										<box orientation="vertical" spacing={1} valign="center">
											<box spacing={5} valign="center">
												<label xalign={0} class="wifi-hero-title" ellipsize="end" max-width-chars={presentation === 'settings' ? 34 : 17}>
													{wifi.connected ? wifi.ssid : network.ethernet.interfaceName || 'Ethernet'}
												</label>
												<MatIcon
													name={wifi.captivePortal ? 'warning' : 'check_circle'}
													size={14}
													class={wifi.captivePortal ? 'shell-warn-icon' : 'shell-good-icon'}
												/>
											</box>
											<label xalign={0} class="wifi-hero-sub shell-num" ellipsize="end" max-width-chars={presentation === 'settings' ? 42 : 26}>
												{wifi.connected
													? `${signalQualityLabel(wifi.signal)}${network.ethernet.connected ? ' · Wired active' : ''}`
													: `Wired Ethernet${network.ethernet.interfaceName ? ` · ${network.ethernet.interfaceName}` : ''}`}
											</label>
										</box>
									</box>

									<box type="end" spacing={4} valign="center">
										{#if wifi.connected}
											<box class="wifi-signal-pill" class:warn={wifi.captivePortal} spacing={4} valign="center">
												<MatIcon name={wifiSignalIcon(wifi.signal, true, true)} size={13} />
												<label class="shell-num">{wifi.signal}%</label>
											</box>
										{:else if network.ethernet.speedMbps > 0}
											<label class="wifi-signal-pill shell-num">{network.ethernet.speedMbps} Mbps</label>
										{/if}
										{#if heroMenuItems.length > 0}
											<button
												class="shell-micro-btn"
												valign="center"
												focusable
												aria-label="Connection actions"
												aria-haspopup={true}
												tooltip="Connection actions"
												onclick={() => heroMenu?.open()}
											>
												<MatIcon name="more_vert" size={15} class="shell-muted" />
											</button>
										{/if}
									</box>
								</centerbox>

								<!-- Metadata Spec Pills -->
								<flowbox
									class="wifi-meta-flow"
									selection-mode="none"
									homogeneous={false}
									column-spacing={5}
									row-spacing={5}
									max-children-per-line={4}
									hexpand={true}
								>
									{#if wifi.connected && (wifi.band || activeAp?.frequency)}
										<box class="wifi-spec-pill" spacing={4} valign="center">
											<MatIcon name="cell_tower" size={12} class="shell-primary-icon" />
											<label class="shell-num">
												{[wifi.band, activeAp?.frequency ? `${activeAp.frequency} MHz` : ''].filter(Boolean).join(' · ')}
											</label>
										</box>
									{/if}

									{#if wifi.connected}
										<box class="wifi-spec-pill" spacing={4} valign="center">
											<MatIcon name={wifi.security ? 'lock' : 'lock_open'} size={12} class="shell-muted" />
											<label>{wifi.security || 'Open'}</label>
										</box>
									{/if}

									{#if wifi.connected && wifi.bitrateMbps > 0}
										<box class="wifi-spec-pill" spacing={4} valign="center">
											<MatIcon name="speed" size={12} class="shell-muted" />
											<label class="shell-num">{wifi.bitrateMbps} Mbps</label>
										</box>
									{/if}

									{#if heroIp}
										<button
											class="wifi-spec-pill interactive"
											class:copied={copiedIp}
											focusable
											aria-label={`Copy IP address ${heroIp}`}
											tooltip={copiedIp ? 'Copied IP address' : `Click to copy ${heroIp}`}
											onclick={() => triggerCopyIp(heroIp)}
										>
											<box spacing={4} valign="center">
												<MatIcon name={copiedIp ? 'check' : 'dns'} size={12} class={copiedIp ? 'shell-good-icon' : 'shell-muted'} />
												<label class="shell-num">{copiedIp ? 'Copied!' : heroIp}</label>
											</box>
										</button>
									{/if}

									{#if (wifi.connected && wifi.metered) || (isWiredFallback && network.ethernet.metered)}
										<box class="wifi-spec-pill warn" spacing={4} valign="center">
											<MatIcon name="data_saver_on" size={12} class="shell-warn-icon" />
											<label>Metered</label>
										</box>
									{/if}
								</flowbox>

								<!-- Hero Quick Actions Footer -->
								{#if wifi.connected || heroIp}
									<box class="wifi-hero-footer" spacing={6} valign="center">
										{#if wifi.connected}
											<button
												class="shell-chip sm"
												class:on={qrOpen && qrSsid === wifi.ssid}
												focusable
												aria-label={`Share QR code for ${wifi.ssid}`}
												aria-pressed={qrOpen && qrSsid === wifi.ssid}
												onclick={() => void toggleQrShare(wifi.ssid, wifi.security)}
											>
												<box spacing={5} valign="center">
													<MatIcon name="qr_code_2" size={14} />
													<label>Share QR</label>
												</box>
											</button>
											{#if heroIp}
												<button
													class="shell-chip sm"
													class:on={copiedIp}
													focusable
													aria-label={`Copy IP ${heroIp}`}
													onclick={() => triggerCopyIp(heroIp)}
												>
													<box spacing={5} valign="center">
														<MatIcon name={copiedIp ? 'check' : 'content_copy'} size={13} />
														<label>{copiedIp ? 'Copied' : 'Copy IP'}</label>
													</box>
												</button>
											{/if}
											<box hexpand />
											<button
												class="shell-chip sm"
												focusable
												aria-label={`Disconnect from ${wifi.ssid}`}
												onclick={() => void disconnectNow()}
											>
												<box spacing={5} valign="center">
													<MatIcon name="link_off" size={14} />
													<label>Disconnect</label>
												</box>
											</button>
										{:else if heroIp}
											<button
												class="shell-chip sm"
												class:on={copiedIp}
												focusable
												aria-label={`Copy Ethernet IP ${heroIp}`}
												onclick={() => triggerCopyIp(heroIp)}
											>
												<box spacing={5} valign="center">
													<MatIcon name={copiedIp ? 'check' : 'content_copy'} size={13} />
													<label>{copiedIp ? 'Copied IP' : 'Copy IP'}</label>
												</box>
											</button>
										{/if}
									</box>
								{/if}
							</box>
						</box>
					{/if}

					{#if active && (savedAps.length > 0 || outOfRangeSaved.length > 0)}
						<box orientation="vertical" spacing={5}>
							<centerbox class="wifi-sec-hdr">
								<label type="start" xalign={0} class="shell-section-label">SAVED NETWORKS</label>
								<label type="end" class="wifi-sec-pill shell-num">{savedAps.length}</label>
							</centerbox>
							<box class="shell-card compact" orientation="vertical" spacing={2}>
								{#each savedAps as ap (ap.ssid)}
									{@render apRowItem(ap, true)}
								{/each}

								{#if outOfRangeSaved.length > 0}
									<box class="wifi-out-of-range-toggle" orientation="vertical" spacing={0}>
										<button
											class="shell-btn ghost"
											focusable
											aria-expanded={showOutOfRange}
											onclick={() => (showOutOfRange = !showOutOfRange)}
										>
											<centerbox hexpand>
												<label type="start" xalign={0} class="wifi-row-sub">
													Out of range ({outOfRangeSaved.length})
												</label>
												<MatIcon
													type="end"
													name={showOutOfRange ? 'expand_less' : 'expand_more'}
													size={15}
													class="shell-muted"
												/>
											</centerbox>
										</button>
										<revealer
											reveal-child={showOutOfRange}
											transition-type="slide-down"
											transition-duration={scaleDuration(180)}
										>
											<box class="wifi-out-of-range-list" orientation="vertical" spacing={4}>
												{#each outOfRangeSaved as saved (saved.id)}
													<box class="wifi-out-of-range-row" spacing={6} valign="center">
														<MatIcon name="bookmark" size={14} class="shell-muted" />
														<label xalign={0} hexpand class="wifi-row-sub" ellipsize="end" max-width-chars={presentation === 'settings' ? 36 : 20}>
															{saved.ssid}
														</label>
														<button
															class="shell-micro-btn danger"
															focusable
															aria-label={`Forget saved network ${saved.ssid}`}
															tooltip={`Forget ${saved.ssid}`}
															onclick={() => (confirmForgetSsid = saved.ssid)}
														>
															<MatIcon name="delete" size={14} class="shell-muted" />
														</button>
													</box>
												{/each}
											</box>
										</revealer>
									</box>
								{/if}
							</box>
						</box>
					{/if}

					{#if active && (availableAps.length > 0 || wifi.scanning)}
						<box orientation="vertical" spacing={5}>
							<centerbox class="wifi-sec-hdr">
								<label type="start" xalign={0} class="shell-section-label">AVAILABLE NETWORKS</label>
								{#if wifi.scanning}
									<box type="end" class="wifi-sec-pill scanning" spacing={4} valign="center">
										<MatIcon name="sync" size={12} class="shell-spin" />
										<label>Scanning…</label>
									</box>
								{:else if scanJustFinished}
									<box type="end" class="wifi-sec-pill updated" spacing={4} valign="center">
										<MatIcon name="check" size={12} class="shell-good-icon" />
										<label class="shell-num">Updated · {availableAps.length}</label>
									</box>
								{:else}
									<label type="end" class="wifi-sec-pill shell-num">{availableAps.length}</label>
								{/if}
							</centerbox>
							<box class="shell-card compact" orientation="vertical" spacing={2}>
								{#each visibleAvailableAps as ap (ap.ssid)}
									{@render apRowItem(ap, false)}
								{/each}

								{#if availableAps.length === 0 && wifi.scanning}
									<box spacing={8} halign="center" margin-top={12} margin-bottom={12} margin-start={10} margin-end={10}>
										<MatIcon name="wifi_find" size={18} class="shell-primary-icon" />
										<label class="shell-pop-sub">Searching for nearby wireless networks…</label>
									</box>
								{/if}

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

					{#if active && aps.length === 0 && !wifi.connected && !wifi.scanning}
						<box class="shell-card wifi-empty-state" orientation="vertical" spacing={10} halign="fill">
							<box class="wifi-state-emblem" width-request={44} height-request={44} hexpand={false} vexpand={false} halign="center" valign="center">
								<MatIcon name="wifi_find" size={22} center class="shell-muted" />
							</box>
							<box orientation="vertical" spacing={3} halign="center">
								<label class="shell-pop-title" halign="center">No networks found nearby</label>
								<label class="shell-pop-sub" halign="center" wrap max-width-chars={32} justify="center">
									Scan again or join a hidden wireless network manually.
								</label>
							</box>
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
			{/if}
		{/snippet}

		{#if presentation === 'settings'}
			{@render panelBody()}
		{:else}
			<scrolledwindow
				vexpand={presentation !== 'popover'}
				min-content-height={presentation === 'subpage' ? 260 : undefined}
				max-content-height={presentation === 'subpage' ? popoverMaxBodyHeight(monitorHeight, 410) : presentation === 'popover' ? popoverMaxBodyHeight(monitorHeight, 350) : undefined}
				propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
				vscrollbar-policy="automatic"
				hscrollbar-policy="never"
			>
				<box orientation="vertical" margin-end={8} margin-bottom={4}>
					{@render panelBody()}
				</box>
			</scrolledwindow>
		{/if}
	{/if}
</box>
