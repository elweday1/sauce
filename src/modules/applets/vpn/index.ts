import type { NetworkContract, VpnKind } from './deps.types.ts';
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
		const getNetwork = () =>
			ctx.useOptional<NetworkContract>('network') ?? ctx.use<NetworkContract>('network');

		return {
			list: () => getNetwork().vpns,
			toggle: async (id?: string) => {
				const network = getNetwork();
				const cleanId = typeof id === 'string' ? id.trim() : '';

				if (cleanId) {
					const match = network.vpns.find((v) => v.id === cleanId || v.name === cleanId);
					if (!match) {
						throw new Error(`VPN profile "${cleanId}" not found`);
					}
					await network.toggleVpn(match.id);
					return { toggled: match.id, active: !match.active };
				}

				const active = network.vpns.filter((v) => v.active);
				const preferredId =
					typeof ctx.config?.preferredId === 'string' ? ctx.config.preferredId.trim() : '';
				const preferred = preferredId
					? network.vpns.find((v) => v.id === preferredId || v.name === preferredId)
					: undefined;

				if (active.length > 0) {
					if (preferred?.active) {
						await network.toggleVpn(preferred.id);
						return { toggled: preferred.id, active: false };
					}
					if (active.length === 1) {
						await network.toggleVpn(active[0].id);
						return { toggled: active[0].id, active: false };
					}
					if (network.disconnectAllVpns) {
						await network.disconnectAllVpns();
					} else {
						await Promise.all(active.map((v) => network.toggleVpn(v.id)));
					}
					return { toggled: active.map((v) => v.id), active: false };
				}

				const target = preferred ?? network.vpns[0];
				if (!target) {
					throw new Error('No VPN profiles available');
				}
				await network.toggleVpn(target.id);
				return { toggled: target.id, active: !target.active };
			},
			disconnectAll: async () => {
				const network = getNetwork();
				const active = network.vpns.filter((v) => v.active);
				if (network.disconnectAllVpns) {
					await network.disconnectAllVpns();
				} else if (active.length > 0) {
					await Promise.all(active.map((v) => network.toggleVpn(v.id)));
				}
				return { disconnectedAll: true, count: active.length };
			}
		};
	}
};

export default vpnModule;
