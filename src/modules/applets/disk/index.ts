import { execAsync, getGI } from '#gtk';
import { defineSettings, type ModuleBehavior, type ModuleContext } from '#host';
import type { StorageContract } from './types.ts';
import { createUdisksStorage } from './udisks.svelte.ts';

export type { StorageContract, StorageDrive, StorageMount, StorageService } from './types.ts';
export { createUdisksStorage, hasUdisksService } from './udisks.svelte.ts';

export interface DiskModuleConfig {
	showSystemMounts?: boolean;
}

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

/** Formats raw byte counts cleanly into human-readable GiB / MiB / TiB strings. */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
	let v = bytes;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return i >= 3 ? `${v.toFixed(1)} ${units[i]}` : `${Math.round(v)} ${units[i]}`;
}

/** Opens a local filesystem mount path in the user's default file manager without blocking GTK. */
export async function openMountPath(mountPoint: string): Promise<void> {
	if (!mountPoint) return;
	const Gio = getGI('Gio', '2.0');
	const uri = mountPoint.startsWith('file://') ? mountPoint : `file://${encodeURI(mountPoint)}`;
	if (Gio?.AppInfo?.launch_default_for_uri_async) {
		try {
			await new Promise<void>((resolve, reject) => {
				Gio.AppInfo.launch_default_for_uri_async(uri, null, null, (_src: any, res: any) => {
					try {
						Gio.AppInfo.launch_default_for_uri_finish(res);
						resolve();
					} catch (err) {
						reject(err);
					}
				});
			});
			return;
		} catch {
			// Fall back to xdg-open
		}
	}
	await execAsync(['xdg-open', mountPoint]).catch(() => {});
}

export const diskModule: ModuleBehavior<DiskModuleConfig> = {
	async start(ctx) {
		activeCtx = ctx;
		const override = ctx.useOptional<StorageContract>('storage');
		const owned = override ? null : createUdisksStorage(ctx);
		if (owned) {
			try {
				await owned.start();
			} catch (err) {
				owned.stop();
				activeCtx = null;
				throw err;
			}
		}
		const resolved = override ?? owned;
		activeStorage = resolved;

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
		return {
			status: () => {
				const storage = resolveStorage();
				return {
					drives: storage.drives,
					mounts: storage.mounts
				};
			},
			mount: async (id: string) => {
				await resolveStorage().mount(id);
				return { mounted: id };
			},
			unmount: async (id: string) => {
				await resolveStorage().unmount(id);
				return { unmounted: id };
			},
			eject: async (id: string) => {
				await resolveStorage().eject(id);
				return { ejected: id };
			}
		};
	}
};

export default diskModule;
