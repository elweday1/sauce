import { compileStyleRules } from '#ui';
import { createModuleSlot, defineSettings, type ModuleBehavior } from '#host';
import type { StorageContract } from './types.ts';
import { createUdisksStorage } from './udisks.svelte.ts';

export type { DriveHealthInfo, StorageContract, StorageDrive, StorageMount, StorageService } from './types.ts';
export { createUdisksStorage, formatBytes, hasUdisksService, openMountPath } from './udisks.svelte.ts';

export type DiskModuleConfig = Record<string, unknown>;

const slot = createModuleSlot<DiskModuleConfig>();
export const getDiskContext = slot.get;

let activeStorage: StorageContract | null = null;
export function getDiskStorage(): StorageContract | null {
	return activeStorage;
}

export const diskModule: ModuleBehavior<DiskModuleConfig> = {
	async start(ctx) {
		const unbind = slot.bind(ctx);
		const override = ctx.useOptional<StorageContract>('storage');
		const owned = override ? null : createUdisksStorage(ctx);
		const resolved = override ?? owned;
		activeStorage = resolved;

		const cleanup = () => {
			owned?.stop();
			if (activeStorage === resolved) activeStorage = null;
			unbind();
		};
		if (owned) {
			try {
				await owned.start();
				if (ctx.scope.disposed) {
					cleanup();
					return;
				}
			} catch (err) {
				cleanup();
				throw err;
			}
		}
		return cleanup;
	},
	surfaces: {
		tile: () => import('./DiskTile.svelte').then((m) => m.default),
		panel: () => import('./DiskPanel.svelte').then((m) => m.default)
	},
	style: () => import('./styles.ts').then((m) => compileStyleRules(m.appletStyles)),
	settings: defineSettings({
		moduleId: 'disk',
		page: 'hardware/storage',
		pageSummary: () => {
			const s = getDiskStorage();
			if (!s || (s.drives.length === 0 && s.mounts.length === 0)) return null;
			return `${s.drives.length} ${s.drives.length === 1 ? 'drive' : 'drives'} · ${s.mounts.length} mounted`;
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
					{ id: 'luks-unlock', title: 'LUKS Unlock', description: 'Unlock and lock encrypted LUKS storage volumes', keywords: ['crypt'] },
					{ id: 'smart-health', title: 'SMART Health', description: 'Inspect drive temperature and SMART health diagnostics', keywords: ['ssd', 'nvme'] },
					{ id: 'eject-drive', title: 'Eject / Safely Remove Drive', description: 'Unmount and power off removable USB, SD, and external drives', keywords: ['sd card', 'flash'] },
					{ id: 'disk-usage', title: 'Disk Usage', description: 'Used and free space gauges for every mounted volume', keywords: ['capacity'] },
					{ id: 'mtp-phone', title: 'MTP Phone', description: 'Browse and mount connected Android and MTP mobile devices', keywords: ['usb'] },
					{ id: 'network-mounts', title: 'Network Mounts', description: 'Manage SMB, SFTP, and GVFS remote network filesystems', keywords: ['nfs'] }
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
				const s = resolveStorage();
				return { drives: s.drives, mounts: s.mounts, driveHealth: s.driveHealth ?? [] };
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
				const s = resolveStorage();
				if (!s.lockLuks) throw new Error('LUKS lock is not supported by active storage backend');
				await s.lockLuks(driveId);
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
