import type { NetworkContract, VpnKind } from '#modules/nm/types';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface VpnModuleConfig {
	preferredId?: string;
}

let activeCtx: ModuleContext<VpnModuleConfig> | null = null;

/** Returns the active module context while the VPN module is started. */
export function getVpnContext(): ModuleContext<VpnModuleConfig> | null {
	return activeCtx;
}

/** Formats a VPN protocol kind into a crisp human-readable label. */
export function formatVpnKind(kind: VpnKind): string {
	switch (kind) {
		case 'wireguard':
			return 'WireGuard';
		case 'tailscale':
			return 'Tailscale';
		case 'openvpn':
			return 'OpenVPN';
		case 'ipsec':
			return 'IPsec';
		default:
			return 'VPN';
	}
}

export const vpnModule: ModuleBehavior<VpnModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		return () => {
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		tile: () => import('./VpnTile.svelte').then((m) => m.default),
		panel: () => import('./VpnPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc(ctx) {
		const network = ctx.use<NetworkContract>('network');
		return {
			list: () => network.vpns,
			toggle: async (id: string) => {
				await network.toggleVpn(id);
				return { toggled: id };
			},
			disconnectAll: async () => {
				await network.disconnectAllVpns?.();
				return { disconnectedAll: true };
			}
		};
	}
};

export default vpnModule;
