/**
 * Uniform Wi-Fi Applet Module (`src/modules/applets/wifi/index.ts`).
 *
 * - Requires `'network'`, enhances `'input-mode'`.
 * - Works identically in `bar` (pill + popover), `control-center` (tile + subpage),
 *   `dash` (tab), or standalone.
 * - ZERO import-time side effects.
 */

import type { WifiAccessPoint, WifiSecurityType } from './types.ts';
import { apps } from '#sys/desktop';
import { exec } from '#sys/process';
import {
	createModuleSlot,
	defineSettings,
	owned,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { nmModule } from './nm-provider.svelte.ts';
import type { NetworkContract } from './deps.types.ts';
import { registerGlance } from '#ui';

export interface WifiConfig {
	/** Show the connected network name next to the Wi-Fi icon in the bar pill. */
	showSsid?: boolean;
	/** Page opened in the default browser by the captive-portal "Sign in" action (http/https only). */
	portalCheckUrl?: string;
}

export const DEFAULT_PORTAL_CHECK_URL = 'http://nmcheck.gnome.org/';

/** Returns a safe http(s) URL for the captive-portal sign-in action, falling back to the default. */
export function resolvePortalCheckUrl(raw: unknown): string {
	const trimmed = typeof raw === 'string' ? raw.trim() : '';
	return /^https?:\/\/\S+$/i.test(trimmed) ? trimmed : DEFAULT_PORTAL_CHECK_URL;
}

const slot = createModuleSlot<WifiConfig>();
export const getWifiContext = slot.get;

export function wifiSignalIcon(signal: number, enabled = true, connected = true): string {
	if (!enabled) return 'wifi_off';
	if (!connected) return 'wifi_find';
	if (signal >= 65) return 'wifi';
	if (signal >= 35) return 'wifi_2_bar';
	return 'wifi_1_bar';
}

/** Infers normalized `WifiSecurityType` from an AP descriptor. */
export function inferSecurityType(ap: WifiAccessPoint): WifiSecurityType {
	if (ap.securityType) return ap.securityType;
	const sec = (ap.security ?? '').toLowerCase();
	if (!sec || sec === 'open' || sec === 'none') return 'open';
	if (sec.includes('eap') || sec.includes('802.1x') || sec.includes('enterprise')) return 'wpa-eap';
	if (sec.includes('sae') || sec.includes('wpa3')) return 'sae';
	if (sec.includes('wep')) return 'wep';
	return 'wpa-psk';
}

/** Launches the system default browser to complete captive-portal login. */
export async function launchCaptivePortal(rawUrl?: string): Promise<void> {
	const url = resolvePortalCheckUrl(rawUrl);
	try {
		if (await apps.openUri(url)) return;
	} catch {
		// Fall back to xdg-open
	}
	try {
		await exec(['xdg-open', url]);
	} catch {
		// ignore if no browser available
	}
}

export const wifiModule: ModuleBehavior<WifiConfig> = {
	surfaces: {
		pill: () => import('./WifiPill.svelte').then((m) => m.default),
		tile: () => import('./WifiTile.svelte').then((m) => m.default),
		panel: () => import('./WifiPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'wifi',
		page: 'connectivity/wifi',
		pages: [
			{
				id: 'connectivity/wifi',
				category: 'connectivity',
				label: 'Wi-Fi',
				description: 'Wireless networks, saved profiles, hidden SSIDs, hotspot, QR sharing, captive portal, and enterprise 802.1X',
				icon: 'wifi',
				order: 10,
				keywords: ['wlan', 'internet'],
				relatedPages: ['connectivity/network', 'connectivity/bluetooth', 'security-privacy/screen-security']
			},
			{
				id: 'connectivity/network',
				category: 'connectivity',
				label: 'Ethernet & VPN',
				description: 'Wired LAN interfaces, WireGuard & OpenVPN tunnels, and Airplane Mode',
				icon: 'lan',
				order: 15,
				keywords: ['tailscale', 'connections'],
				relatedPages: ['connectivity/wifi', 'connectivity/bluetooth']
			}
		],
		groups: [
			{
				id: 'wifi-display-options',
				page: 'connectivity/wifi',
				title: 'Bar Indicator & Captive Portal',
				description: 'How Wi-Fi appears in the bar and where the portal sign-in opens',
				order: 20,
				fields: [
					owned.toggle('showSsid', true, {
						label: 'Show Network Name in Bar',
						description: 'Display the connected network name (SSID) next to the Wi-Fi icon in the bar',
						icon: 'badge',
						keywords: ['pill', 'indicator']
					}),
					owned.text('portalCheckUrl', DEFAULT_PORTAL_CHECK_URL, {
						label: 'Captive Portal Sign-in Page',
						description: 'Page opened in your browser by "Sign in to network" on hotel, airport, and cafe Wi-Fi (http or https)',
						icon: 'login',
						placeholder: DEFAULT_PORTAL_CHECK_URL,
						advanced: true,
						keywords: ['login', 'hotspot', 'url']
					})
				]
			}
		],
		panes: [
			{
				id: 'wifi-panel',
				page: 'connectivity/wifi',
				title: 'Wi-Fi & Network',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'hidden-network',
						title: 'Hidden Wi-Fi Network',
						description: 'Connect to a wireless network that does not broadcast its SSID'
					},
					{
						id: 'enterprise-8021x',
						title: 'Enterprise 802.1X',
						description: 'Configure WPA2/WPA3 Enterprise EAP credentials and certificates',
						keywords: ['peap', 'ttls', 'eduroam']
					},
					{
						id: 'wifi-hotspot',
						title: 'Wi-Fi Hotspot',
						description: 'Share your connection as a wireless access point',
						keywords: ['tethering', 'ap']
					},
					{
						id: 'saved-networks',
						title: 'Saved Networks',
						description: 'Manage known Wi-Fi profiles, auto-connect, and forget networks'
					},
					{
						id: 'wifi-qr',
						title: 'QR Code',
						description: 'Share the active Wi-Fi credentials via a scannable QR code',
						keywords: ['password']
					}
				],
				load: () => import('./WifiPanel.svelte').then((m) => m.default)
			},
			{
				id: 'network-wired-vpn',
				page: 'connectivity/network',
				title: 'Ethernet, VPN & Radios',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'wired-ethernet',
						title: 'Wired Ethernet',
						description: 'View link speed, IP address, and connect or disconnect wired LAN',
						keywords: ['cable', 'nic']
					},
					{
						id: 'vpn-tunnels',
						title: 'VPN Connections (WireGuard, OpenVPN, Tailscale)',
						description: 'Toggle VPN profiles or import .conf / .ovpn configurations',
						keywords: ['ipsec', 'tunnel']
					},
					{
						id: 'airplane-mode',
						title: 'Airplane Mode',
						description: 'Disable all wireless radios',
						keywords: ['flight', 'offline']
					}
				],
				load: () => import('./NetworkConnectionsPane.svelte').then((m) => m.default)
			}
		]
	}),
	async start(ctx) {
		slot.bind(ctx);
		const stopNm = await nmModule.start?.(ctx as unknown as ModuleContext);
		ctx.scope.add(() => {
			if (typeof stopNm === 'function') void stopNm();
		});
		ctx.scope.add(
			registerGlance('wifi', {
				glance: () => {
					const net = ctx.useOptional<NetworkContract>('network');
					if (!net) return null;
					if (net.airplaneMode) return { icon: 'airplanemode_active', tooltip: 'Airplane mode', active: true };
					if (net.primaryKind === 'ethernet' || net.ethernet?.connected) {
						return { icon: 'lan', tooltip: 'Wired connection', active: true, tone: 'info' };
					}
					if (net.primaryKind === 'wifi' || net.wifi?.connected) {
						const signal = Number(net.wifi?.signal ?? 100);
						return {
							icon: signal >= 66 ? 'wifi' : signal >= 33 ? 'wifi_2_bar' : 'wifi_1_bar',
							progress: Math.max(0, Math.min(1, signal / 100)),
							active: true,
							tone: 'info',
							tooltip: `Wi-Fi · ${signal}%`
						};
					}
					return { icon: net.online ? 'language' : 'wifi_off', tooltip: net.online ? 'Online' : 'Offline' };
				}
			})
		);
	}
};

export default wifiModule;
