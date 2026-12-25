/**
 * Uniform Bluetooth Applet Module (`src/modules/applets/bluetooth/index.ts`).
 *
 * - Requires `'bluetooth'`.
 * - Supports live `org.bluez.Agent1` PIN / passkey confirmation requests (`pendingPairing`),
 *   smart device classification, peripheral battery %, and Remove confirmation.
 * - ZERO import-time side effects.
 */

import type { BluetoothContract, BluetoothDeviceInfo } from './types.ts';
import {
	createModuleSlot,
	defineSettings,
	owned,
	type ModuleBehavior,
	type ModuleContext
} from '#host';
import { classifyDevice, registerGlance, type DeviceClassification } from '#ui';
import { BluezBluetoothProvider } from './bluez-provider.svelte.ts';

export interface BluetoothConfig {
	/** Show the connected device name / status text next to the Bluetooth icon in the bar pill. */
	showLabel?: boolean;
}

const slot = createModuleSlot<BluetoothConfig>();
export const getBluetoothContext = slot.get;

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
				description: 'Pair and connect devices, manage adapters, discoverability, trusted and blocked devices, and the bar indicator',
				icon: 'bluetooth',
				order: 20,
				keywords: ['bt', 'headphones', 'audio', 'bluez', 'wireless'],
				relatedPages: ['hardware/sound', 'connectivity/wifi', 'connectivity/network']
			}
		],
		groups: [
			{
				id: 'bluetooth-bar-indicator',
				page: 'connectivity/bluetooth',
				title: 'Bar Indicator',
				description: 'How Bluetooth appears in the bar',
				order: 20,
				fields: [
					owned.toggle('showLabel', true, {
						label: 'Show Device Name in Bar',
						description: 'Display the connected device name or status next to the Bluetooth icon in the bar',
						icon: 'badge',
						keywords: ['pill', 'headphones']
					})
				]
			}
		],
		panes: [
			{
				id: 'bluetooth-panel',
				page: 'connectivity/bluetooth',
				title: 'Bluetooth',
				order: 10,
				seamless: true,
				searchEntries: [
					{
						id: 'pair-device',
						title: 'Pair Device',
						description: 'Scan for nearby Bluetooth devices and complete PIN or passkey pairing',
						keywords: ['discover', 'connect', 'headphones']
					},
					{
						id: 'adapter-discoverable',
						title: 'Adapter Discoverable',
						description: 'Make this device visible to nearby Bluetooth devices',
						keywords: ['broadcast']
					},
					{
						id: 'trusted-blocked-devices',
						title: 'Trusted & Blocked Devices',
						description: 'Manage auto-reconnect trust status and blocked Bluetooth devices',
						keywords: ['unpair', 'remove']
					},
					{
						id: 'multi-adapter',
						title: 'Multi-Adapter',
						description: 'Switch between multiple Bluetooth controllers and radio adapters',
						keywords: ['hci']
					}
				],
				load: () => import('./BluetoothPanel.svelte').then((m) => m.default)
			}
		]
	}),
	async start(ctx) {
		slot.bind(ctx);
		const provider = new BluezBluetoothProvider(ctx as unknown as ModuleContext);
		ctx.provide<BluetoothContract>('bluetooth', provider);
		const stopGlance = registerGlance('bluetooth', {
			glance: () => {
				const bt = ctx.useOptional<BluetoothContract>('bluetooth');
				if (!bt?.available || !bt.powered) return null;
				const connected = (bt.devices ?? []).filter((d) => d.connected).length;
				return {
					icon: connected > 0 ? 'bluetooth_connected' : 'bluetooth',
					active: connected > 0,
					tone: connected > 0 ? 'info' : undefined,
					tooltip: connected > 0 ? `Bluetooth · ${connected} connected` : 'Bluetooth on'
				};
			}
		});
		ctx.scope.add(() => {
			stopGlance();
			provider.stop();
		});
		await provider.start();
	}
};

export default bluetoothModule;
