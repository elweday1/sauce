/**
 * Native UDisks2 Storage, Removable Media & LUKS Backend (`src/modules/applets/disk/udisks.svelte.ts`).
 *
 * - Zero import-time side effects: subscribes to `org.freedesktop.UDisks2` ObjectManager
 *   and PropertiesChanged signals ONLY inside `start()`, cleanly unsubscribing in `stop()`.
 * - Zero `df` subprocess forks: queries filesystem usage asynchronously via
 *   `Gio.File.query_filesystem_info_async('filesystem::*')`.
 * - Full LUKS / dm-crypt support: detects locked & unlocked encrypted volumes and provides
 *   `unlockLuks(id, passphrase)` calling `org.freedesktop.UDisks2.Encrypted.Unlock` + auto-mount.
 */

import { callDbusMethod, hasDbusBus, subscribeDbusSignal } from '#sys/dbus';
import { apps, volumes } from '#sys/desktop';
import { readText, statFs } from '#sys/fs';
import type { EventEmitter, EventHandle, ModuleContext } from '#host';
import { openUriInAppScope } from '#ui';
import type { DriveHealthInfo, StorageDrive, StorageMount, StorageService } from './types.ts';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';
const OBJECT_MANAGER_IFACE = 'org.freedesktop.DBus.ObjectManager';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

const UDISKS_BUS = 'org.freedesktop.UDisks2';
const UDISKS_PATH = '/org/freedesktop/UDisks2';
const UDISKS_BLOCK_IFACE = 'org.freedesktop.UDisks2.Block';
const UDISKS_DRIVE_IFACE = 'org.freedesktop.UDisks2.Drive';
const UDISKS_DRIVE_ATA_IFACE = 'org.freedesktop.UDisks2.Drive.Ata';
const UDISKS_NVME_CTRL_IFACE = 'org.freedesktop.UDisks2.NVMe.Controller';
const UDISKS_FS_IFACE = 'org.freedesktop.UDisks2.Filesystem';
const UDISKS_ENCRYPTED_IFACE = 'org.freedesktop.UDisks2.Encrypted';

interface InternalDriveRecord {
	drive: StorageDrive;
	blockPath: string;
	fsPath: string | null;
	encryptedPath: string | null;
	drivePath: string;
	canPowerOff: boolean;
	uuid: string;
	isVolumeEntry?: boolean;
	canEjectVolume?: boolean;
	canUnmountVolume?: boolean;
}

interface FsUsageStats {
	sizeBytes: number;
	usedBytes: number;
	availableBytes: number;
	percentUsed: number;
	readOnly: boolean;
	fsType: string;
}

/** Formats raw byte counts cleanly into human-readable KB / MB / GB / TB strings. */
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

/** Opens a local filesystem mount path or GVFS URI in the user's default file manager without blocking GTK. */
export async function openMountPath(mountPoint: string): Promise<void> {
	const target = String(mountPoint ?? '').trim();
	if (!target) return;
	const isUri = /^[a-z][a-z0-9+.-]*:\/\//i.test(target);
	const uri = isUri
		? target
		: `file://${target.split('/').map((seg) => encodeURIComponent(seg)).join('/')}`;
	try {
		if (await apps.openUri(uri)) return;
	} catch {
		// Fall back to app-scoped xdg-open
	}
	openUriInAppScope(target);
}

function decodeByteArray(raw: unknown): string {
	if (typeof raw === 'string') return raw.replace(/\0+$/, '');
	if (raw instanceof Uint8Array || Array.isArray(raw)) {
		const bytes = raw instanceof Uint8Array ? raw : Uint8Array.from(raw as number[]);
		const end = bytes.indexOf(0);
		const slice = end >= 0 ? bytes.subarray(0, end) : bytes;
		return new TextDecoder('utf-8').decode(slice);
	}
	return '';
}

async function queryFilesystemInfoAsync(
	mountPoint: string,
	signal?: AbortSignal
): Promise<FsUsageStats | null> {
	if (!mountPoint || signal?.aborted) return null;
	const st = await statFs(mountPoint, signal ? { signal } : undefined);
	if (!st) return null;
	const sizeBytes = Math.max(0, st.totalBytes);
	const freeBytes = Math.max(0, st.freeBytes);
	const availableBytes = Math.max(0, st.availableBytes);
	const usedBytes = Math.max(0, sizeBytes - freeBytes);
	const percentUsed =
		sizeBytes > 0 ? Math.max(0, Math.min(100, Math.round((usedBytes / sizeBytes) * 100))) : 0;
	return {
		sizeBytes,
		usedBytes,
		availableBytes,
		percentUsed,
		readOnly: st.readonly,
		fsType: ''
	};
}

async function readProcMountsAsync(
	signal?: AbortSignal
): Promise<Array<{ device: string; mountPoint: string; fsType: string }>> {
	const IGNORED_FS = new Set([
		'proc',
		'sysfs',
		'devtmpfs',
		'devpts',
		'tmpfs',
		'cgroup',
		'cgroup2',
		'pstore',
		'securityfs',
		'debugfs',
		'tracefs',
		'configfs',
		'fusectl',
		'mqueue',
		'hugetlbfs',
		'autofs',
		'efivarfs',
		'ramfs',
		'bpf',
		'nsfs',
		'rpc_pipefs',
		'binfmt_misc',
		'fuse.portal',
		'fuse.gvfsd-fuse',
		'fuse.revokefs-fuse',
		'fuse.lxcfs',
		'fuse.doc',
		'overlay',
		'squashfs'
	]);
	const ALLOWED_NON_DEV_FS = new Set(['nfs', 'nfs4', 'cifs', 'smb3', 'davfs', '9p', 'virtiofs']);

	try {
		const text = await readText('/proc/self/mounts', { signal });
		const out: Array<{ device: string; mountPoint: string; fsType: string }> = [];
		const seenPoints = new Set<string>();

		for (const line of text.split('\n')) {
			if (!line.trim()) continue;
			const parts = line.split(' ');
			if (parts.length < 3) continue;
			const device = parts[0];
			const mountPoint = parts[1]
				.replace(/\\040/g, ' ')
				.replace(/\\011/g, '\t')
				.replace(/\\012/g, '\n')
				.replace(/\\134/g, '\\');
			const fsType = parts[2];
			if (IGNORED_FS.has(fsType)) continue;
			const isUserFuse = fsType.startsWith('fuse.') && !mountPoint.startsWith('/run/user/');
			if (!device.startsWith('/dev/') && !isUserFuse && !ALLOWED_NON_DEV_FS.has(fsType)) {
				continue;
			}
			if (seenPoints.has(mountPoint)) continue;
			seenPoints.add(mountPoint);
			out.push({ device, mountPoint, fsType });
		}
		return out;
	} catch {
		return [];
	}
}

export async function hasUdisksService(): Promise<boolean> {
	if (!hasDbusBus('system')) return false;
	try {
		const owned = await callDbusMethod<boolean>({
			bus: 'system',
			name: DBUS_NAME,
			path: DBUS_PATH,
			iface: DBUS_NAME,
			method: 'NameHasOwner',
			signature: '(s)',
			args: [UDISKS_BUS],
			timeoutMs: 1200
		});
		if (owned) return true;
	} catch {
		// fall through
	}
	try {
		const activatable = await callDbusMethod<string[]>({
			bus: 'system',
			name: DBUS_NAME,
			path: DBUS_PATH,
			iface: DBUS_NAME,
			method: 'ListActivatableNames',
			timeoutMs: 1200
		});
		return Array.isArray(activatable) && activatable.includes(UDISKS_BUS);
	} catch {
		return false;
	}
}

class UdisksStorage implements StorageService {
	readonly id = 'udisks';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext<any>;
	#started = false;
	#signalUnsubs: Array<() => void> = [];
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#refreshInFlight: Promise<void> | null = null;
	#refreshQueued = false;
	#refreshAbort: AbortController | null = null;
	#records: InternalDriveRecord[] = [];
	#knownDriveIds = new Set<string>();
	#hydrated = false;

	#drives = $state.raw<StorageDrive[]>([]);
	#mounts = $state.raw<StorageMount[]>([]);
	#driveHealth = $state.raw<DriveHealthInfo[]>([]);

	constructor(ctx: ModuleContext<any>) {
		this.#ctx = ctx;
	}

	get drives(): StorageDrive[] {
		return this.#drives;
	}

	get mounts(): StorageMount[] {
		return this.#mounts;
	}

	get driveHealth(): DriveHealthInfo[] {
		return this.#driveHealth;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		if (hasDbusBus('system')) {
			const subscribe = (
				interfaceName: string,
				member: string,
				objectPath: string | null,
				arg0: string | null
			) => {
				try {
					const unsub = subscribeDbusSignal(
						'system',
						{
							sender: UDISKS_BUS,
							interfaceName,
							member,
							objectPath,
							arg0
						},
						() => this.#scheduleRefresh(160)
					);
					this.#signalUnsubs.push(unsub);
				} catch {
					// ignore signal subscription failure
				}
			};

			subscribe(OBJECT_MANAGER_IFACE, 'InterfacesAdded', UDISKS_PATH, null);
			subscribe(OBJECT_MANAGER_IFACE, 'InterfacesRemoved', UDISKS_PATH, null);
			for (const watchedIface of [
				UDISKS_FS_IFACE,
				UDISKS_ENCRYPTED_IFACE,
				UDISKS_BLOCK_IFACE,
				UDISKS_DRIVE_ATA_IFACE,
				UDISKS_NVME_CTRL_IFACE
			]) {
				subscribe(PROPS_IFACE, 'PropertiesChanged', null, watchedIface);
			}
		}

		// Watch volume monitor for MTP/PTP phones & GVfs network mounts (SMB/SFTP/WebDAV/NFS)
		this.#signalUnsubs.push(volumes.subscribe(() => this.#scheduleRefresh(160)));

		await this.#refresh();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#refreshQueued = false;

		if (this.#refreshTimer !== null) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}

		if (this.#refreshAbort) {
			try {
				this.#refreshAbort.abort();
			} catch {
				// ignore
			}
			this.#refreshAbort = null;
		}

		for (const handle of this.#drivePreviews.values()) {
			try {
				handle.dispose('stopped');
			} catch {
				// ignore
			}
		}
		this.#drivePreviews.clear();
		this.#emitDrivePreview?.dispose?.();
		this.#emitDrivePreview = null;
		this.#emitDriveToast?.dispose?.();
		this.#emitDriveToast = null;

		for (const unsub of this.#signalUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#signalUnsubs = [];
		this.#records = [];
		this.#knownDriveIds.clear();
		this.#hydrated = false;
	}

	#scheduleRefresh(delayMs: number): void {
		if (!this.#started) return;
		if (this.#refreshTimer !== null) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			if (this.#started) void this.#refresh();
		}, delayMs);
	}

	#refresh(): Promise<void> {
		if (!this.#started) return Promise.resolve();
		if (this.#refreshInFlight) {
			this.#refreshQueued = true;
			return this.#refreshInFlight;
		}
		this.#refreshInFlight = this.#doRefresh().finally(() => {
			this.#refreshInFlight = null;
			const shouldReplay = this.#refreshQueued && this.#started;
			this.#refreshQueued = false;
			if (shouldReplay) {
				void this.#refresh();
			}
		});
		return this.#refreshInFlight;
	}

	async #doRefresh(): Promise<void> {
		const abortCtrl = new AbortController();
		this.#refreshAbort = abortCtrl;

		try {
			let managed: Record<string, Record<string, Record<string, any>>> = {};
			try {
				const raw = await callDbusMethod<Record<string, Record<string, Record<string, any>>>>({
					bus: 'system',
					name: UDISKS_BUS,
					path: UDISKS_PATH,
					iface: OBJECT_MANAGER_IFACE,
					method: 'GetManagedObjects',
					timeoutMs: 3000
				});
				if (raw && typeof raw === 'object') {
					managed = raw;
				}
			} catch {
				// UDisks2 unavailable — still collect VolumeMonitor & /proc/self/mounts
			}
			if (!this.#started) return;

			const drivePropsMap = new Map<string, Record<string, any>>();
			const driveHealthMap = new Map<string, DriveHealthInfo>();
			const cleartextOwnerMap = new Map<string, string>(); // cleartextPath -> encryptedPath

			for (const [objPath, ifaces] of Object.entries(managed)) {
				const drv = ifaces?.[UDISKS_DRIVE_IFACE];
				if (drv) {
					drivePropsMap.set(objPath, drv);
					const model = String(drv.Model ?? drv.Id ?? objPath.split('/').pop() ?? 'Drive').trim();
					const nvme = ifaces?.[UDISKS_NVME_CTRL_IFACE];
					const ata = ifaces?.[UDISKS_DRIVE_ATA_IFACE];
					const nvmeUpdated = nvme?.SmartUpdated !== undefined ? Number(nvme.SmartUpdated) : 1;
					if (nvme && nvmeUpdated > 0) {
						const tempK = Number(nvme.SmartTemperature ?? 0);
						const tempC = tempK > 200 && tempK < 500 ? Math.round(tempK - 273.15) : null;
						const warnings = Array.isArray(nvme.SmartCriticalWarning)
							? nvme.SmartCriticalWarning.map(String).filter(Boolean)
							: [];
						const spare =
							nvme.SmartSpareSpace !== undefined && Number.isFinite(Number(nvme.SmartSpareSpace))
								? Number(nvme.SmartSpareSpace)
								: null;
						driveHealthMap.set(objPath, {
							drivePath: objPath,
							model,
							kind: 'nvme',
							healthy: warnings.length === 0,
							...(warnings.length > 0 ? { warning: warnings.join(', ') } : {}),
							tempC,
							sparePercent: spare
						});
					} else if (ata && Boolean(ata.SmartSupported) && Boolean(ata.SmartEnabled)) {
						const tempK = Number(ata.SmartTemperature ?? 0);
						const tempC = tempK > 200 && tempK < 500 ? Math.round(tempK - 273.15) : null;
						const failing = Boolean(ata.SmartFailing);
						const badRaw = Number(ata.SmartNumBadSectors ?? -1);
						const badSectors = Number.isFinite(badRaw) && badRaw >= 0 ? badRaw : null;
						driveHealthMap.set(objPath, {
							drivePath: objPath,
							model,
							kind: 'ata',
							healthy: !failing && (badSectors === null || badSectors === 0),
							...(failing
								? { warning: 'SMART failing' }
								: badSectors && badSectors > 0
									? { warning: `${badSectors} bad sectors` }
									: {}),
							tempC,
							badSectors
						});
					}
				}
				const enc = ifaces?.[UDISKS_ENCRYPTED_IFACE];
				if (enc) {
					const ct = String(enc.CleartextDevice ?? '/');
					if (ct && ct !== '/') {
						cleartextOwnerMap.set(ct, objPath);
					}
				}
			}

			const records: InternalDriveRecord[] = [];
			const rawMounts = new Map<string, { device: string; mountPoint: string; fsType: string }>();

			for (const [objPath, ifaces] of Object.entries(managed)) {
				const blk = ifaces?.[UDISKS_BLOCK_IFACE];
				if (!blk) continue;

				const fs = ifaces?.[UDISKS_FS_IFACE];
				const enc = ifaces?.[UDISKS_ENCRYPTED_IFACE];

				const devNode = decodeByteArray(blk.Device) || objPath.split('/').pop() || objPath;
				const fsType = String(blk.IdType ?? '');
				const hintIgnore = Boolean(blk.HintIgnore);
				const hintSystem = Boolean(blk.HintSystem);

				// Collect ALL mounted filesystems from UDisks2 for `mounts`
				if (fs && Array.isArray(fs.MountPoints)) {
					for (const mpRaw of fs.MountPoints) {
						const mp = decodeByteArray(mpRaw);
						if (mp && !rawMounts.has(mp)) {
							rawMounts.set(mp, { device: devNode, mountPoint: mp, fsType });
						}
					}
				}

				// Skip cleartext children in `drives` since their parent Encrypted block represents them
				if (cleartextOwnerMap.has(objPath)) continue;
				if (!fs && !enc) continue;
				if (hintIgnore) continue;

				const drivePath = String(blk.Drive ?? '/');
				const driveObj = drivePropsMap.get(drivePath);
				const busName = String(driveObj?.ConnectionBus ?? '').toLowerCase();
				const removable = Boolean(
					driveObj?.Removable ||
						driveObj?.MediaRemovable ||
						busName === 'usb' ||
						busName === 'sdio' ||
						busName === 'ieee1394'
				);

				// Include removable drives AND any non-ignored encrypted LUKS volumes
				if (!removable && !enc && hintSystem) continue;
				if (!removable && !enc) continue;

				const label = String(blk.IdLabel ?? '').trim();
				const model = String(driveObj?.Model ?? '').trim();
				const uuid = String(blk.IdUUID ?? '').trim();
				const sizeBytes = Number(blk.Size ?? 0);
				const canPowerOff = Boolean(driveObj?.CanPowerOff);

				let encrypted = Boolean(enc);
				let unlocked = !encrypted;
				let fsPath: string | null = fs ? objPath : null;
				let mountPoint: string | null = null;

				if (enc) {
					const ctPath = String(enc.CleartextDevice ?? '/');
					if (ctPath && ctPath !== '/') {
						unlocked = true;
						const ctIfaces = managed[ctPath];
						const ctFs = ctIfaces?.[UDISKS_FS_IFACE];
						if (ctFs) {
							fsPath = ctPath;
							const ctMounts = Array.isArray(ctFs.MountPoints)
								? ctFs.MountPoints.map((m: unknown) => decodeByteArray(m)).filter(Boolean)
								: [];
							mountPoint = ctMounts[0] ?? null;
						}
					}
				} else if (fs && Array.isArray(fs.MountPoints)) {
					const mps = fs.MountPoints.map((m: unknown) => decodeByteArray(m)).filter(Boolean);
					mountPoint = mps[0] ?? null;
				}

				const ctBlk = enc && fsPath ? managed[fsPath]?.[UDISKS_BLOCK_IFACE] : null;
				const ctLabel = String(ctBlk?.IdLabel ?? '').trim();
				const displayName =
					ctLabel || label || model || devNode.replace(/^\/dev\//, '') || 'Volume';

				records.push({
					drive: {
						id: objPath,
						name: displayName,
						device: devNode,
						mountPoint,
						sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : 0,
						usedBytes: null,
						removable,
						encrypted,
						unlocked,
						mounted: Boolean(mountPoint),
						kind: 'block',
						health: driveHealthMap.get(drivePath) ?? null
					},
					blockPath: objPath,
					fsPath,
					encryptedPath: enc ? objPath : null,
					drivePath,
					canPowerOff,
					uuid
				});
			}

			// Collect MTP/PTP phones & GVfs network mounts (SMB/SFTP/WebDAV/NFS) via Gio.VolumeMonitor
			this.#collectVolumeMonitorEntries(records);

			// Supplement mounts from /proc/self/mounts (zero df forks) so btrfs/root subvolumes are included
			const procMounts = await readProcMountsAsync(abortCtrl.signal);
			if (!this.#started) return;
			for (const pm of procMounts) {
				if (!rawMounts.has(pm.mountPoint)) {
					rawMounts.set(pm.mountPoint, pm);
				}
			}

			// Query live filesystem usage for every mount point asynchronously via `#sys/fs`
			const mountEntries = [...rawMounts.values()];
			const mountStatsList = await Promise.all(
				mountEntries.map(async (m) => {
					const stats = await queryFilesystemInfoAsync(m.mountPoint, abortCtrl.signal);
					return { meta: m, stats };
				})
			);
			if (!this.#started) return;

			const usageByMount = new Map<string, FsUsageStats>();
			const mounts: StorageMount[] = [];
			for (const { meta, stats } of mountStatsList) {
				const isVirtualUserMount =
					meta.fsType.startsWith('fuse.') || !meta.device.startsWith('/dev/');
				if ((!stats || stats.sizeBytes <= 0) && !isVirtualUserMount) continue;
				if (stats && stats.sizeBytes > 0) {
					usageByMount.set(meta.mountPoint, stats);
				}
				mounts.push({
					device: meta.device,
					mountPoint: meta.mountPoint,
					fsType: meta.fsType || stats?.fsType || 'unknown',
					sizeBytes: stats?.sizeBytes ?? 0,
					usedBytes: stats?.usedBytes ?? 0,
					availableBytes: stats?.availableBytes ?? 0,
					percentUsed: stats?.percentUsed ?? 0,
					readOnly: stats?.readOnly ?? false
				});
			}
			mounts.sort((a, b) => {
				if (a.mountPoint === '/') return -1;
				if (b.mountPoint === '/') return 1;
				return a.mountPoint.localeCompare(b.mountPoint);
			});

			// Enrich drives with live usedBytes from Gio filesystem stats
			for (const rec of records) {
				if (rec.drive.mountPoint) {
					const st = usageByMount.get(rec.drive.mountPoint);
					if (st) {
						rec.drive.usedBytes = st.usedBytes;
						if (rec.drive.sizeBytes <= 0) rec.drive.sizeBytes = st.sizeBytes;
					}
				}
			}
			records.sort((a, b) => a.drive.name.localeCompare(b.drive.name));

			const nextIds = new Set(records.map((r) => r.drive.id));
			if (this.#hydrated) {
				for (const r of records) {
					if (!this.#knownDriveIds.has(r.drive.id)) {
						this.#ctx.emit('storage:drive-added', r.drive);
						this.#notifyDriveAdded(r.drive);
					}
				}
				for (const old of this.#records) {
					if (!nextIds.has(old.drive.id)) {
						this.#ctx.emit('storage:drive-removed', old.drive);
						this.#notifyDriveRemoved(old.drive);
					}
				}
			}
			this.#knownDriveIds = nextIds;
			this.#hydrated = true;
			this.#records = records;
			this.#drives = records.map((r) => ({ ...r.drive }));
			this.#mounts = mounts;
			this.#driveHealth = [...driveHealthMap.values()].sort((a, b) =>
				a.model.localeCompare(b.model)
			);
		} catch {
			// Refresh failed
		} finally {
			if (this.#refreshAbort === abortCtrl) {
				this.#refreshAbort = null;
			}
		}
	}

	#drivePreviews = new Map<string, EventHandle>();
	#emitDrivePreview: EventEmitter | null = null;
	#emitDriveToast: EventEmitter | null = null;

	#ensureDriveEmitters(): void {
		if (!this.#emitDrivePreview) {
			this.#emitDrivePreview =
				this.#ctx.register?.('preview', {
					id: 'disk-drive',
					label: 'Removable Drive',
					icon: 'usb',
					retain: true
				}) ?? null;
		}
		if (!this.#emitDriveToast) {
			this.#emitDriveToast =
				this.#ctx.register?.('toast', {
					id: 'disk-eject',
					label: 'Drive Ejected',
					icon: 'eject',
					singleton: true
				}) ?? null;
		}
	}

	#notifyDriveAdded(drive: StorageDrive): void {
		if (!this.#started) return;
		this.#ensureDriveEmitters();
		if (!this.#emitDrivePreview) return;
		const sizeText = drive.sizeBytes > 0 ? formatBytes(drive.sizeBytes) : '';
		const isLocked = drive.encrypted && !drive.unlocked;
		const detail = [sizeText, isLocked ? 'Encrypted (Locked)' : drive.mountPoint || 'Unmounted']
			.filter(Boolean)
			.join(' · ');
		const actions = [
			...(!isLocked
				? [
						{
							id: 'open',
							label: drive.mounted ? 'Open' : 'Mount',
							icon: drive.mounted ? 'folder_open' : 'usb',
							primary: true,
							onActivate: async () => {
								try {
									if (!drive.mounted) {
										if (!handle.disposed) handle.emit({ statusNote: 'Mounting…' });
										await this.mount(drive.id);
									}
									const updated = this.#drives.find((d) => d.id === drive.id);
									const mp = updated?.mountPoint || drive.mountPoint || updated?.device;
									if (mp) {
										if (!handle.disposed) handle.emit({ statusNote: `Mounted at ${mp}` });
										await openMountPath(mp);
									}
								} catch {
									if (!handle.disposed) handle.emit({ statusNote: 'Mount failed' });
								}
							}
						}
					]
				: []),
			{
				id: 'eject',
				label: drive.kind === 'network' ? 'Disconnect' : 'Eject',
				icon: drive.kind === 'network' ? 'link_off' : 'eject',
				onActivate: async () => {
					try {
						if (!handle.disposed) handle.emit({ statusNote: 'Ejecting…' });
						await this.eject(drive.id);
						this.#drivePreviews.delete(drive.id);
						if (this.#emitDriveToast && !handle.disposed) {
							handle.next(this.#emitDriveToast, {
								kind: 'feedback',
								level: 'success',
								icon: 'eject',
								title: 'Safe to Remove',
								body: drive.name || 'Drive ejected cleanly',
								durationMs: 3200
							});
						} else if (!handle.disposed) {
							handle.dispose('ejected');
						}
					} catch {
						if (!handle.disposed) {
							handle.emit({ statusNote: 'Device busy — close open files' });
						}
					}
				}
			}
		];
		const handle = this.#emitDrivePreview({
			id: `drive-${drive.id}`,
			icon: drive.kind === 'mtp' ? 'smartphone' : drive.kind === 'network' ? 'cloud' : 'usb',
			title: drive.name || 'Removable Drive',
			detail,
			durationMs: 7500,
			actions
		});
		this.#drivePreviews.set(drive.id, handle);
		handle.onDispose(() => {
			if (this.#drivePreviews.get(drive.id) === handle) {
				this.#drivePreviews.delete(drive.id);
			}
		});
	}

	#notifyDriveRemoved(drive: StorageDrive): void {
		const prev = this.#drivePreviews.get(drive.id);
		if (prev) {
			this.#drivePreviews.delete(drive.id);
			prev.dispose('unplugged');
		}
	}

	#collectVolumeMonitorEntries(records: InternalDriveRecord[]): void {
		const existingMountPoints = new Set(
			records.map((r) => r.drive.mountPoint).filter((mp): mp is string => Boolean(mp))
		);
		for (const v of volumes.list()) {
			if (
				v.uri.startsWith('file://') &&
				v.mountPoint &&
				existingMountPoints.has(v.mountPoint)
			) {
				continue;
			}
			records.push({
				drive: {
					id: v.id,
					name: v.name,
					device: v.uri,
					mountPoint: v.mountPoint,
					sizeBytes: 0,
					usedBytes: null,
					removable: true,
					encrypted: false,
					unlocked: true,
					mounted: v.mounted,
					kind: v.kind
				},
				blockPath: '',
				fsPath: null,
				encryptedPath: null,
				drivePath: '',
				canPowerOff: false,
				uuid: v.uuid,
				isVolumeEntry: true,
				canEjectVolume: v.canEject,
				canUnmountVolume: v.canUnmount
			});
		}
	}

	#findRecord(id: string): InternalDriveRecord | null {
		return (
			this.#records.find(
				(r) =>
					r.drive.id === id ||
					r.blockPath === id ||
					r.fsPath === id ||
					r.drive.device === id ||
					(r.uuid && r.uuid === id)
			) ?? null
		);
	}

	#callUdisks<T = unknown>(
		path: string,
		iface: string,
		method: string,
		signature = '(a{sv})',
		args: readonly unknown[] = [{}],
		timeoutMs = 10_000
	): Promise<T> {
		return callDbusMethod<T>({
			bus: 'system',
			name: UDISKS_BUS,
			path,
			iface,
			method,
			signature,
			args,
			timeoutMs
		});
	}

	async mount(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec) throw new Error(`Storage volume not found: ${id}`);
		if (rec.isVolumeEntry) {
			await volumes.mount(rec.drive.id);
			await this.#refresh();
			return;
		}
		if (rec.drive.encrypted && !rec.drive.unlocked) {
			throw new Error(`Volume "${rec.drive.name}" is encrypted and locked; unlock it first`);
		}
		const targetPath = rec.fsPath;
		if (!targetPath) {
			throw new Error(`Volume "${rec.drive.name}" has no mountable filesystem`);
		}

		await this.#callUdisks<string>(targetPath, UDISKS_FS_IFACE, 'Mount');
		await this.#refresh();
	}

	async unmount(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec) return;
		if (rec.isVolumeEntry) {
			await volumes.unmount(rec.drive.id);
			await this.#refresh();
			return;
		}
		if (!rec.fsPath) return;

		await this.#callUdisks(rec.fsPath, UDISKS_FS_IFACE, 'Unmount');
		await this.#refresh();
	}

	async unlockLuks(id: string, passphrase: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec || !rec.encryptedPath) {
			throw new Error(`Encrypted LUKS volume not found: ${id}`);
		}

		const cleartextPath = await this.#callUdisks<string>(
			rec.encryptedPath,
			UDISKS_ENCRYPTED_IFACE,
			'Unlock',
			'(sa{sv})',
			[passphrase, {}],
			15_000
		);

		// Auto-mount the unlocked cleartext filesystem cleanly
		if (typeof cleartextPath === 'string' && cleartextPath.startsWith('/')) {
			try {
				await this.#callUdisks<string>(cleartextPath, UDISKS_FS_IFACE, 'Mount');
			} catch {
				// Unlocked cleanly even if auto-mount is unsupported or already mounted
			}
		}

		await this.#refresh();
	}

	async lockLuks(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec || !rec.encryptedPath) {
			throw new Error(`Encrypted LUKS volume not found: ${id}`);
		}
		if (rec.drive.mounted && rec.fsPath) {
			await this.#callUdisks(rec.fsPath, UDISKS_FS_IFACE, 'Unmount');
		}
		if (rec.drive.unlocked) {
			await this.#callUdisks(
				rec.encryptedPath,
				UDISKS_ENCRYPTED_IFACE,
				'Lock',
				'(a{sv})',
				[{}],
				8000
			);
		}
		await this.#refresh();
	}

	async eject(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec) return;
		if (rec.isVolumeEntry) {
			if (rec.canEjectVolume) {
				await volumes.eject(rec.drive.id);
				await this.#refresh();
				return;
			}
			if (rec.drive.mounted && rec.canUnmountVolume) {
				await this.unmount(id);
				return;
			}
			return;
		}

		const siblings =
			rec.drivePath && rec.drivePath !== '/'
				? this.#records.filter((r) => r.drivePath === rec.drivePath)
				: [rec];

		// 1. Unmount all mounted filesystems on this drive
		for (const sibling of siblings) {
			if (sibling.drive.mounted && sibling.fsPath) {
				await this.#callUdisks(sibling.fsPath, UDISKS_FS_IFACE, 'Unmount');
			}
		}

		// 2. Lock any unlocked LUKS containers on this drive
		for (const sibling of siblings) {
			if (sibling.encryptedPath && sibling.drive.unlocked) {
				await this.#callUdisks(
					sibling.encryptedPath,
					UDISKS_ENCRYPTED_IFACE,
					'Lock',
					'(a{sv})',
					[{}],
					8000
				).catch(() => {});
			}
		}

		// 3. Power off the underlying drive if supported
		if (rec.canPowerOff && rec.drivePath && rec.drivePath !== '/') {
			await this.#callUdisks(
				rec.drivePath,
				UDISKS_DRIVE_IFACE,
				'PowerOff',
				'(a{sv})',
				[{}],
				8000
			).catch(() => {});
		}

		await this.#refresh();
	}
}

/** Creates a native UDisks2 storage & LUKS backend bound to `ctx`. */
export function createUdisksStorage(ctx: ModuleContext<any>): StorageService {
	return new UdisksStorage(ctx);
}
