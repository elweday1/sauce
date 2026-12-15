import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';
import type { StorageContract } from './types.ts';
import { createUdisksStorage } from './udisks.svelte.ts';

export type {
	DriveHealthInfo,
	StorageContract,
	StorageDrive,
	StorageMount,
	StorageService
} from './types.ts';
export {
	createUdisksStorage,
	formatBytes,
	hasUdisksService,
	openMountPath
} from './udisks.svelte.ts';

/** The disk applet has no owned config knobs; mounts and drives are owned live by UDisks2. */
export type DiskModuleConfig = Record<string, unknown>;

let activeCtx: ModuleContext<DiskModuleConfig> | null = null;
let activeStorage: StorageContract | null = null;

/** Returns the active module context while the disk module is started. */
export function getDiskContext(): ModuleContext<DiskModuleConfig> | null {
	return activeCtx;
}

/** Returns the active storage backend while the disk module is started. */
export function getDiskStorage(): StorageContract | null {
	return activeStorage;
}

export const diskModule: ModuleBehavior<DiskModuleConfig> = {
	async start(ctx) {
		activeCtx = ctx;
		const override = ctx.useOptional<StorageContract>('storage');
		const owned = override ? null : createUdisksStorage(ctx);
		const resolved = override ?? owned;
		activeStorage = resolved;

		if (owned) {
			try {
				await owned.start();
				if (ctx.scope.disposed) {
					owned.stop();
					if (activeStorage === resolved) activeStorage = null;
					if (activeCtx === ctx) activeCtx = null;
					return;
				}
			} catch (err) {
				owned.stop();
				if (activeStorage === resolved) activeStorage = null;
				if (activeCtx === ctx) activeCtx = null;
				throw err;
			}
		}

		return () => {
			if (owned) {
				owned.stop();
			}
			if (activeStorage === resolved) activeStorage = null;
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		tile: () => import('./DiskTile.svelte').then((m) => m.default),
		panel: () => import('./DiskPanel.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	settings: defineSettings({
		moduleId: 'disk',
		page: 'hardware/storage',
		pageSummary: () => {
			const storage = getDiskStorage();
			if (!storage) return null;
			const drives = storage.drives.length;
			const mounted = storage.mounts.length;
			if (drives === 0 && mounted === 0) return null;
			return `${drives} ${drives === 1 ? 'drive' : 'drives'} · ${mounted} mounted`;
		},
		pages: [
			{
				id: 'hardware/storage',
				category: 'hardware',
				label: 'Storage & Drives',
				description:
					'Mount, unlock, and safely eject removable drives; LUKS volumes, SMART health, MTP phones, and network shares with live usage gauges',
				icon: 'hard_drive',
				order: 40
			}
		],
		panes: [
			{
				id: 'disk-panel',
				page: 'hardware/storage',
				title: 'Storage & Drives',
				order: 10,
				searchEntries: [
					{
						id: 'luks-unlock',
						title: 'LUKS Unlock',
						description: 'Unlock and lock encrypted LUKS storage volumes',
						keywords: ['disk', 'storage', 'luks', 'encrypt', 'unlock', 'crypt']
					},
					{
						id: 'smart-health',
						title: 'SMART Health',
						description: 'Inspect drive temperature and SMART health diagnostics',
						keywords: ['disk', 'storage', 'smart', 'health', 'temperature', 'ssd', 'nvme']
					},
					{
						id: 'eject-drive',
						title: 'Eject / Safely Remove Drive',
						description: 'Unmount and power off removable USB, SD, and external drives',
						keywords: ['disk', 'storage', 'eject', 'unmount', 'usb', 'remove', 'sd card', 'flash']
					},
					{
						id: 'disk-usage',
						title: 'Disk Usage',
						description: 'Used and free space gauges for every mounted volume',
						keywords: ['disk', 'storage', 'usage', 'space', 'free', 'capacity', 'full']
					},
					{
						id: 'mtp-phone',
						title: 'MTP Phone',
						description: 'Browse and mount connected Android and MTP mobile devices',
						keywords: ['disk', 'storage', 'mtp', 'phone', 'android', 'usb']
					},
					{
						id: 'network-mounts',
						title: 'Network Mounts',
						description: 'Manage SMB, SFTP, and GVFS remote network filesystems',
						keywords: ['disk', 'storage', 'network', 'mount', 'smb', 'sftp', 'nfs', 'gvfs']
					}
				],
				load: () => import('./DiskPanel.svelte').then((m) => m.default)
			}
		]
	}),
	ipc(ctx) {
		const resolveStorage = (): StorageContract => {
			const storage = getDiskStorage() ?? ctx.useOptional<StorageContract>('storage');
			if (!storage) throw new Error('Disk storage backend is not active');
			return storage;
		};
		const requireDriveId = (id: string): string => {
			const cleanId = String(id ?? '').trim();
			if (!cleanId) throw new Error('Drive ID is required');
			return cleanId;
		};
		return {
			status: () => {
				const storage = resolveStorage();
				return {
					drives: storage.drives,
					mounts: storage.mounts,
					driveHealth: storage.driveHealth ?? []
				};
			},
			mount: async (id: string) => {
				const driveId = requireDriveId(id);
				await resolveStorage().mount(driveId);
				return { mounted: driveId };
			},
			unmount: async (id: string) => {
				const driveId = requireDriveId(id);
				await resolveStorage().unmount(driveId);
				return { unmounted: driveId };
			},
			lock: async (id: string) => {
				const driveId = requireDriveId(id);
				const storage = resolveStorage();
				if (!storage.lockLuks) throw new Error('LUKS lock is not supported by active storage backend');
				await storage.lockLuks(driveId);
				return { locked: driveId };
			},
			eject: async (id: string) => {
				const driveId = requireDriveId(id);
				await resolveStorage().eject(driveId);
				return { ejected: driveId };
			}
		};
	}
};

export default diskModule;
