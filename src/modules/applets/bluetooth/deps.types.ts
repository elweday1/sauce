/** Local self-contained capability interfaces consumed by `applets/bluetooth` (zero cross-module or host domain coupling). */



// Capability: bluetooth

export type BluetoothPairingKind =
	| 'pin'
	| 'display-passkey'
	| 'request-passkey'
	| 'confirm'
	| 'authorize';

export interface BluetoothPairingRequest {
	readonly id: string;
	readonly deviceAddress: string;
	readonly deviceName: string;
	readonly kind: BluetoothPairingKind;
	readonly passkey?: string;
	readonly enteredDigits?: number;
	readonly message?: string;
}

export interface BluetoothAdapterInfo {
	readonly path: string;
	readonly id: string;
	readonly name: string;
	readonly address: string;
	readonly powered: boolean;
	readonly discoverable: boolean;
	readonly discovering: boolean;
}

export interface BluetoothDeviceInfo {
	readonly address: string;
	readonly name: string;
	readonly icon?: string;
	readonly paired: boolean;
	readonly trusted: boolean;
	readonly blocked?: boolean;
	readonly connected: boolean;
	readonly batteryPercent: number | null;
	readonly rssi: number | null;
	readonly profiles?: string[];
	readonly adapterPath?: string;
}

export interface BluetoothContract {
	readonly id: string;
	start?(): Promise<void> | void;
	stop?(): Promise<void> | void;
	readonly available: boolean;
	readonly powered: boolean;
	readonly discoverable?: boolean;
	readonly discovering: boolean;
	readonly adapters?: BluetoothAdapterInfo[];
	readonly selectedAdapter?: BluetoothAdapterInfo | null;
	readonly selectedAdapterPath?: string | null;
	readonly devices: BluetoothDeviceInfo[];
	readonly pendingPairing: BluetoothPairingRequest | null;
	selectAdapter?(pathOrId: string): void | Promise<void>;
	setPowered(powered: boolean): Promise<void>;
	setDiscoverable?(discoverable: boolean): Promise<void>;
	startDiscovery(): Promise<void>;
	stopDiscovery(): Promise<void>;
	connect(address: string): Promise<void>;
	disconnect(address: string): Promise<void>;
	pair(address: string): Promise<void>;
	remove(address: string): Promise<void>;
	setTrusted?(address: string, trusted: boolean): Promise<void>;
	setBlocked?(address: string, blocked: boolean): Promise<void>;
	respondToPairing?(accept: boolean, pin?: string): Promise<void>;
}
