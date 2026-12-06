export interface DriveHealthInfo {
	readonly drivePath: string;
	readonly model: string;
	readonly kind: 'nvme' | 'ata';
	readonly healthy: boolean;
	readonly warning?: string;
	readonly tempC: number | null;
	readonly badSectors?: number | null;
	readonly sparePercent?: number | null;
}

export interface StorageDrive {
	readonly id: string;
	readonly name: string;
	readonly device: string;
	readonly mountPoint: string | null;
	sizeBytes: number;
	usedBytes: number | null;
	readonly removable: boolean;
	readonly encrypted: boolean;
	readonly unlocked: boolean;
	readonly mounted: boolean;
	readonly kind?: 'block' | 'mtp' | 'network';
	readonly health?: DriveHealthInfo | null;
}

export interface StorageMount {
	readonly device: string;
	readonly mountPoint: string;
	readonly fsType: string;
	readonly sizeBytes: number;
	readonly usedBytes: number;
	readonly availableBytes: number;
	readonly percentUsed: number;
	readonly readOnly?: boolean;
}

export interface StorageContract {
	readonly id?: string;
	readonly drives: StorageDrive[];
	readonly mounts: StorageMount[];
	readonly driveHealth?: DriveHealthInfo[];
	start?(): void | Promise<void>;
	stop?(): void | Promise<void>;
	mount(id: string): Promise<void>;
	unmount(id: string): Promise<void>;
	unlockLuks?(id: string, passphrase: string): Promise<void>;
	lockLuks?(id: string): Promise<void>;
	eject(id: string): Promise<void>;
}

export interface StorageService extends StorageContract {
	readonly id: string;
	start(): Promise<void>;
	stop(): void;
}
