/**
 * Uniform Wi-Fi Applet Module (`src/modules/applets/wifi/index.ts`).
 *
 * - Requires `'network'`, enhances `'input-mode'`.
 * - Works identically in `bar` (pill + popover), `control-center` (tile + subpage),
 *   `dash` (tab), or standalone.
 * - ZERO import-time side effects.
 */

import type { WifiAccessPoint, WifiSecurityType } from '#modules/nm/types';
import { execAsync, getGI } from '#gtk';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';

export interface WifiConfig {
	showSsid?: boolean;
	portalCheckUrl?: string;
}

let activeCtx: ModuleContext<WifiConfig> | null = null;

export function getWifiContext(): ModuleContext<WifiConfig> | null {
	return activeCtx;
}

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
export async function launchCaptivePortal(url = 'http://nmcheck.gnome.org/'): Promise<void> {
	const Gio = getGI('Gio', '2.0');
	if (Gio?.AppInfo?.launch_default_for_uri) {
		try {
			Gio.AppInfo.launch_default_for_uri(url, null);
			return;
		} catch {
			// Fall back to xdg-open
		}
	}
	try {
		await execAsync(['xdg-open', url]);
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
		panes: [
			{
				id: 'wifi-panel',
				page: 'connectivity/wifi',
				title: 'Wi-Fi & Network',
				order: 10,
				searchEntries: [
					{
						id: 'hidden-network',
						title: 'Hidden Wi-Fi Network',
						description: 'Connect to a wireless network that does not broadcast its SSID',
						keywords: ['wifi', 'hidden', 'ssid', 'wireless', 'connect']
					},
					{
						id: 'enterprise-8021x',
						title: 'Enterprise 802.1X',
						description: 'Configure WPA2/WPA3 Enterprise EAP credentials and certificates',
						keywords: ['wifi', '802.1x', 'eap', 'enterprise', 'peap', 'ttls', 'eduroam']
					},
					{
						id: 'wifi-hotspot',
						title: 'Wi-Fi Hotspot',
						description: 'Share your connection as a wireless access point',
						keywords: ['hotspot', 'tethering', 'ap', 'share', 'wifi']
					},
					{
						id: 'saved-networks',
						title: 'Saved Networks',
						description: 'Manage known Wi-Fi profiles, auto-connect, and forget networks',
						keywords: ['saved', 'known', 'profiles', 'forget', 'wifi']
					},
					{
						id: 'wifi-qr',
						title: 'QR Code',
						description: 'Share the active Wi-Fi credentials via a scannable QR code',
						keywords: ['qr', 'code', 'share', 'password', 'wifi']
					}
				],
				load: () => import('./WifiPanel.svelte').then((m) => m.default)
			}
		]
	}),
	start(ctx) {
		activeCtx = ctx;
		ctx.scope.add(() => {
			if (activeCtx === ctx) activeCtx = null;
		});
	}
};

export default wifiModule;
