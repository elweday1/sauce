/**
 * Uniform Bluetooth Applet Module (`src/modules/applets/bluetooth/index.ts`).
 *
 * - Requires `'bluetooth'`.
 * - Supports live `org.bluez.Agent1` PIN / passkey confirmation requests (`pendingPairing`),
 *   smart device classification, peripheral battery %, and Remove confirmation.
 * - ZERO import-time side effects.
 */

import type { BluetoothContract, BluetoothDeviceInfo } from './types.ts';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';
import { classifyDevice, type DeviceClassification } from '#ui';
import { BluezBluetoothProvider } from './bluez-provider.svelte.ts';

export interface BluetoothConfig {
	showLabel?: boolean;
}

let activeCtx: ModuleContext<BluetoothConfig> | null = null;

export function getBluetoothContext(): ModuleContext<BluetoothConfig> | null {
	return activeCtx;
}

export function classifyBluetoothDevice(dev: BluetoothDeviceInfo): DeviceClassification {
	return classifyDevice({
		name: dev.name,
		iconHint: dev.icon,
		uuids: dev.profiles,
		mediaRole: 'bluetooth',
		isBluetooth: true
	});
}

export const bluetoothModule: ModuleBehavior<BluetoothConfig> = {
	surfaces: {
		pill: () => import('./BluetoothPill.svelte').then((m) => m.default),
		tile: () => import('./BluetoothTile.svelte').then((m) => m.default),
		panel: () => import('./BluetoothPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'bluetooth',
		page: 'connectivity/bluetooth',
		pages: [
			{
				id: 'connectivity/bluetooth',
				category: 'connectivity',
				label: 'Bluetooth',
				description: 'Paired devices, adapters, discoverability, and trust controls',
				icon: 'bluetooth',
				order: 20
			}
		],
		panes: [
			{
				id: 'bluetooth-panel',
				page: 'connectivity/bluetooth',
				title: 'Bluetooth',
				order: 10,
				searchEntries: [
					{
						id: 'pair-device',
						title: 'Pair Device',
						description: 'Scan for nearby Bluetooth devices and complete PIN or passkey pairing',
						keywords: ['bluetooth', 'pair', 'scan', 'discover', 'connect', 'headphones']
					},
					{
						id: 'adapter-discoverable',
						title: 'Adapter Discoverable',
						description: 'Make this device visible to nearby Bluetooth devices',
						keywords: ['bluetooth', 'discoverable', 'visible', 'adapter', 'broadcast']
					},
					{
						id: 'trusted-blocked-devices',
						title: 'Trusted & Blocked Devices',
						description: 'Manage auto-reconnect trust status and blocked Bluetooth devices',
						keywords: ['bluetooth', 'trust', 'block', 'unpair', 'remove']
					},
					{
						id: 'multi-adapter',
						title: 'Multi-Adapter',
						description: 'Switch between multiple Bluetooth controllers and radio adapters',
						keywords: ['bluetooth', 'adapter', 'controller', 'hci', 'multi']
					}
				],
				load: () => import('./BluetoothPanel.svelte').then((m) => m.default)
			}
		]
	}),
	async start(ctx) {
		activeCtx = ctx;
		const provider = new BluezBluetoothProvider(ctx as unknown as ModuleContext);
		ctx.provide<BluetoothContract>('bluetooth', provider);
		ctx.scope.add(() => {
			provider.stop();
			if (activeCtx === ctx) activeCtx = null;
		});
		await provider.start();
	}
};

export default bluetoothModule;
