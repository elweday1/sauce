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

import { getGI } from '#gtk';
import {
	callDbusMethod,
	getDbusConnection
} from '#gtk/dbus';
import type { ModuleContext } from '#host';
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

const GVFS_MTP_SCHEMES = new Set(['mtp', 'gphoto2', 'afc']);
const GVFS_NET_SCHEMES = new Set(['smb', 'sftp', 'ssh', 'dav', 'davs', 'ftp', 'ftps', 'nfs']);

const FS_QUERY_ATTRS =
	'filesystem::size,filesystem::free,filesystem::used,filesystem::readonly,filesystem::type';

interface InternalDriveRecord {
	drive: StorageDrive;
	blockPath: string;
	fsPath: string | null;
	encryptedPath: string | null;
	drivePath: string;
	canPowerOff: boolean;
	uuid: string;
	gioVolume?: any;
	gioMount?: any;
}

interface FsUsageStats {
	sizeBytes: number;
	usedBytes: number;
	availableBytes: number;
	percentUsed: number;
	readOnly: boolean;
	fsType: string;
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

function queryFilesystemInfoAsync(mountPoint: string): Promise<FsUsageStats | null> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File || !mountPoint) return Promise.resolve(null);

	return new Promise((resolve) => {
		try {
			const file = Gio.File.new_for_path(mountPoint);
			file.query_filesystem_info_async(
				FS_QUERY_ATTRS,
				GLib?.PRIORITY_DEFAULT ?? 0,
				null,
				(_f: any, res: any) => {
					try {
						const info = file.query_filesystem_info_finish(res);
						if (!info) {
							resolve(null);
							return;
						}
						const sizeBytes = info.has_attribute('filesystem::size')
							? Number(info.get_attribute_uint64('filesystem::size'))
							: 0;
						const freeBytes = info.has_attribute('filesystem::free')
							? Number(info.get_attribute_uint64('filesystem::free'))
							: 0;
						const usedBytes = info.has_attribute('filesystem::used')
							? Number(info.get_attribute_uint64('filesystem::used'))
							: Math.max(0, sizeBytes - freeBytes);
						const readOnly = info.has_attribute('filesystem::readonly')
							? Boolean(info.get_attribute_boolean('filesystem::readonly'))
							: false;
						const fsType = info.has_attribute('filesystem::type')
							? String(info.get_attribute_string('filesystem::type') ?? '')
							: '';
						const percentUsed =
							sizeBytes > 0
								? Math.max(0, Math.min(100, Math.round((usedBytes / sizeBytes) * 100)))
								: 0;

						resolve({
							sizeBytes,
							usedBytes,
							availableBytes: freeBytes,
							percentUsed,
							readOnly,
							fsType
						});
					} catch {
						resolve(null);
					}
				}
			);
		} catch {
			resolve(null);
		}
	});
}

function readProcMountsAsync(): Promise<Array<{ device: string; mountPoint: string; fsType: string }>> {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return Promise.resolve([]);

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
		'fuse.gvfsd-fuse'
	]);

	return new Promise((resolve) => {
		try {
			const file = Gio.File.new_for_path('/proc/self/mounts');
			file.load_contents_async(null, (_f: any, res: any) => {
				try {
					const [ok, bytes] = file.load_contents_finish(res);
					if (!ok || !bytes) {
						resolve([]);
						return;
					}
					const text = new TextDecoder('utf-8').decode(bytes);
					const out: Array<{ device: string; mountPoint: string; fsType: string }> = [];
					const seenPoints = new Set<string>();

					for (const line of text.split('\n')) {
						if (!line.trim()) continue;
						const parts = line.split(' ');
						if (parts.length < 3) continue;
						const device = parts[0];
						const mountPoint = parts[1].replace(/\\040/g, ' ').replace(/\\011/g, '\t');
						const fsType = parts[2];
						if (!device.startsWith('/dev/')) continue;
						if (IGNORED_FS.has(fsType)) continue;
						if (seenPoints.has(mountPoint)) continue;
						seenPoints.add(mountPoint);
						out.push({ device, mountPoint, fsType });
					}
					resolve(out);
				} catch {
					resolve([]);
				}
			});
		} catch {
			resolve([]);
		}
	});
}

export async function hasUdisksService(): Promise<boolean> {
	const conn = getDbusConnection('system');
	if (!conn) return false;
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
	#signalIds: number[] = [];
	#volumeMonitor: any = null;
	#vmSignalIds: number[] = [];
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;
	#refreshInFlight: Promise<void> | null = null;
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

		const conn = getDbusConnection('system');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return;

		const flags = Gio.DBusSignalFlags?.NONE ?? 0;

		this.#signalIds.push(
			conn.signal_subscribe(
				UDISKS_BUS,
				OBJECT_MANAGER_IFACE,
				'InterfacesAdded',
				UDISKS_PATH,
				null,
				flags,
				() => this.#scheduleRefresh(160)
			)
		);
		this.#signalIds.push(
			conn.signal_subscribe(
				UDISKS_BUS,
				OBJECT_MANAGER_IFACE,
				'InterfacesRemoved',
				UDISKS_PATH,
				null,
				flags,
				() => this.#scheduleRefresh(160)
			)
		);
		for (const watchedIface of [
			UDISKS_FS_IFACE,
			UDISKS_ENCRYPTED_IFACE,
			UDISKS_BLOCK_IFACE,
			UDISKS_DRIVE_ATA_IFACE,
			UDISKS_NVME_CTRL_IFACE
		]) {
			this.#signalIds.push(
				conn.signal_subscribe(
					UDISKS_BUS,
					PROPS_IFACE,
					'PropertiesChanged',
					null,
					watchedIface,
					flags,
					() => this.#scheduleRefresh(160)
				)
			);
		}

		// Watch Gio.VolumeMonitor for MTP/PTP phones & GVfs network mounts (SMB/SFTP/WebDAV/NFS)
		try {
			if (Gio.VolumeMonitor?.get) {
				const vm = Gio.VolumeMonitor.get();
				this.#volumeMonitor = vm;
				for (const sig of [
					'volume-added',
					'volume-removed',
					'volume-changed',
					'mount-added',
					'mount-removed',
					'mount-changed'
				]) {
					const sid = vm.connect(sig, () => this.#scheduleRefresh(160));
					if (typeof sid === 'number' && sid > 0) this.#vmSignalIds.push(sid);
				}
			}
		} catch {
			// VolumeMonitor unavailable
		}

		await this.#refresh();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		if (this.#refreshTimer !== null) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}

		if (this.#volumeMonitor) {
			for (const sid of this.#vmSignalIds) {
				try {
					this.#volumeMonitor.disconnect(sid);
				} catch {
					// ignore
				}
			}
			this.#vmSignalIds = [];
			this.#volumeMonitor = null;
		}

		const conn = getDbusConnection('system');
		if (conn) {
			for (const id of this.#signalIds) {
				try {
					conn.signal_unsubscribe(id);
				} catch {
					// ignore
				}
			}
		}
		this.#signalIds = [];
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
		if (this.#refreshInFlight) return this.#refreshInFlight;
		this.#refreshInFlight = this.#doRefresh().finally(() => {
			this.#refreshInFlight = null;
		});
		return this.#refreshInFlight;
	}

	async #doRefresh(): Promise<void> {
		try {
			const managed = await callDbusMethod<Record<string, Record<string, Record<string, any>>>>({
				bus: 'system',
				name: UDISKS_BUS,
				path: UDISKS_PATH,
				iface: OBJECT_MANAGER_IFACE,
				method: 'GetManagedObjects',
				timeoutMs: 3000
			});
			if (!this.#started || !managed || typeof managed !== 'object') return;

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
					if (nvme) {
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
			const procMounts = await readProcMountsAsync();
			for (const pm of procMounts) {
				if (!rawMounts.has(pm.mountPoint)) {
					rawMounts.set(pm.mountPoint, pm);
				}
			}

			// Query live filesystem usage for every mount point asynchronously via Gio.File
			const mountEntries = [...rawMounts.values()];
			const mountStatsList = await Promise.all(
				mountEntries.map(async (m) => {
					const stats = await queryFilesystemInfoAsync(m.mountPoint);
					return { meta: m, stats };
				})
			);
			if (!this.#started) return;

			const usageByMount = new Map<string, FsUsageStats>();
			const mounts: StorageMount[] = [];
			for (const { meta, stats } of mountStatsList) {
				if (!stats || stats.sizeBytes <= 0) continue;
				usageByMount.set(meta.mountPoint, stats);
				mounts.push({
					device: meta.device,
					mountPoint: meta.mountPoint,
					fsType: meta.fsType || stats.fsType || 'unknown',
					sizeBytes: stats.sizeBytes,
					usedBytes: stats.usedBytes,
					availableBytes: stats.availableBytes,
					percentUsed: stats.percentUsed,
					readOnly: stats.readOnly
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
					}
				}
				for (const old of this.#records) {
					if (!nextIds.has(old.drive.id)) {
						this.#ctx.emit('storage:drive-removed', old.drive);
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
			// UDisks2 unavailable
		}
	}

	#collectVolumeMonitorEntries(records: InternalDriveRecord[]): void {
		const vm = this.#volumeMonitor;
		if (!vm) return;

		const seenUris = new Set<string>();
		const classifyUri = (uri: string): 'mtp' | 'network' | null => {
			const colon = uri.indexOf(':');
			if (colon <= 0) return null;
			const scheme = uri.slice(0, colon).toLowerCase();
			if (GVFS_MTP_SCHEMES.has(scheme)) return 'mtp';
			if (GVFS_NET_SCHEMES.has(scheme)) return 'network';
			return null;
		};

		try {
			const volumes: any[] = vm.get_volumes?.() ?? [];
			for (const vol of volumes) {
				try {
					// Skip local block devices already handled by UDisks2
					const unixDev = vol.get_identifier?.('unix-device');
					if (unixDev) continue;

					const actRoot = vol.get_activation_root?.();
					const mount = vol.get_mount?.() ?? null;
					const rootFile = mount?.get_root?.() ?? actRoot ?? null;
					const uri = String(rootFile?.get_uri?.() ?? '');
					const kind = classifyUri(uri);
					if (!kind) continue;

					const key = uri || String(vol.get_uuid?.() ?? vol.get_name?.() ?? '');
					if (!key || seenUris.has(key)) continue;
					seenUris.add(key);

					const mountPath = mount?.get_root?.()?.get_path?.() ?? null;
					const name = String(vol.get_name?.() ?? mount?.get_name?.() ?? uri);
					records.push({
						drive: {
							id: `gvfs:${key}`,
							name,
							device: uri,
							mountPoint: mountPath,
							sizeBytes: 0,
							usedBytes: null,
							removable: true,
							encrypted: false,
							unlocked: true,
							mounted: Boolean(mount),
							kind
						},
						blockPath: '',
						fsPath: null,
						encryptedPath: null,
						drivePath: '',
						canPowerOff: false,
						uuid: String(vol.get_uuid?.() ?? ''),
						gioVolume: vol,
						gioMount: mount
					});
				} catch {
					// ignore individual volume error
				}
			}

			const mounts: any[] = vm.get_mounts?.() ?? [];
			for (const mnt of mounts) {
				try {
					const rootFile = mnt.get_root?.();
					const uri = String(rootFile?.get_uri?.() ?? '');
					const kind = classifyUri(uri);
					if (!kind) continue;
					if (seenUris.has(uri)) continue;
					seenUris.add(uri);

					const mountPath = rootFile?.get_path?.() ?? null;
					const name = String(mnt.get_name?.() ?? uri);
					records.push({
						drive: {
							id: `gvfs:${uri}`,
							name,
							device: uri,
							mountPoint: mountPath,
							sizeBytes: 0,
							usedBytes: null,
							removable: true,
							encrypted: false,
							unlocked: true,
							mounted: true,
							kind
						},
						blockPath: '',
						fsPath: null,
						encryptedPath: null,
						drivePath: '',
						canPowerOff: false,
						uuid: String(mnt.get_uuid?.() ?? ''),
						gioVolume: mnt.get_volume?.() ?? null,
						gioMount: mnt
					});
				} catch {
					// ignore individual mount error
				}
			}
		} catch {
			// VolumeMonitor query failed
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

	async mount(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec) throw new Error(`Storage volume not found: ${id}`);
		if (rec.gioVolume) {
			const Gio = getGI('Gio', '2.0');
			await new Promise<void>((resolve, reject) => {
				try {
					rec.gioVolume.mount(
						Gio?.MountMountFlags?.NONE ?? 0,
						null,
						null,
						(_v: any, res: any) => {
							try {
								rec.gioVolume.mount_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				} catch (err) {
					reject(err);
				}
			});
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

		await callDbusMethod<string>({
			bus: 'system',
			name: UDISKS_BUS,
			path: targetPath,
			iface: UDISKS_FS_IFACE,
			method: 'Mount',
			signature: '(a{sv})',
			args: [{}],
			timeoutMs: 10_000
		});
		await this.#refresh();
	}

	async unmount(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec) return;
		if (rec.gioMount) {
			const Gio = getGI('Gio', '2.0');
			await new Promise<void>((resolve, reject) => {
				try {
					rec.gioMount.unmount_with_operation(
						Gio?.MountUnmountFlags?.NONE ?? 0,
						null,
						null,
						(_m: any, res: any) => {
							try {
								rec.gioMount.unmount_with_operation_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				} catch (err) {
					reject(err);
				}
			});
			await this.#refresh();
			return;
		}
		if (!rec.fsPath) return;

		await callDbusMethod({
			bus: 'system',
			name: UDISKS_BUS,
			path: rec.fsPath,
			iface: UDISKS_FS_IFACE,
			method: 'Unmount',
			signature: '(a{sv})',
			args: [{}],
			timeoutMs: 10_000
		});
		await this.#refresh();
	}

	async unlockLuks(id: string, passphrase: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec || !rec.encryptedPath) {
			throw new Error(`Encrypted LUKS volume not found: ${id}`);
		}

		const cleartextPath = await callDbusMethod<string>({
			bus: 'system',
			name: UDISKS_BUS,
			path: rec.encryptedPath,
			iface: UDISKS_ENCRYPTED_IFACE,
			method: 'Unlock',
			signature: '(sa{sv})',
			args: [passphrase, {}],
			timeoutMs: 15_000
		});

		// Auto-mount the unlocked cleartext filesystem cleanly
		if (typeof cleartextPath === 'string' && cleartextPath.startsWith('/')) {
			try {
				await callDbusMethod<string>({
					bus: 'system',
					name: UDISKS_BUS,
					path: cleartextPath,
					iface: UDISKS_FS_IFACE,
					method: 'Mount',
					signature: '(a{sv})',
					args: [{}],
					timeoutMs: 10_000
				});
			} catch {
				// Unlocked cleanly even if auto-mount is unsupported or already mounted
			}
		}

		await this.#refresh();
	}

	async eject(id: string): Promise<void> {
		const rec = this.#findRecord(id);
		if (!rec) return;
		if (rec.gioMount || rec.gioVolume) {
			const Gio = getGI('Gio', '2.0');
			const target = rec.gioMount?.can_eject?.() ? rec.gioMount : rec.gioVolume?.can_eject?.() ? rec.gioVolume : null;
			if (target) {
				await new Promise<void>((resolve, reject) => {
					try {
						target.eject_with_operation(
							Gio?.MountUnmountFlags?.NONE ?? 0,
							null,
							null,
							(_t: any, res: any) => {
								try {
									target.eject_with_operation_finish(res);
									resolve();
								} catch (err) {
									reject(err);
								}
							}
						);
					} catch (err) {
						reject(err);
					}
				});
				await this.#refresh();
				return;
			}
			if (rec.gioMount) {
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
				await callDbusMethod({
					bus: 'system',
					name: UDISKS_BUS,
					path: sibling.fsPath,
					iface: UDISKS_FS_IFACE,
					method: 'Unmount',
					signature: '(a{sv})',
					args: [{}],
					timeoutMs: 10_000
				});
			}
		}

		// 2. Lock any unlocked LUKS containers on this drive
		for (const sibling of siblings) {
			if (sibling.encryptedPath && sibling.drive.unlocked) {
				await callDbusMethod({
					bus: 'system',
					name: UDISKS_BUS,
					path: sibling.encryptedPath,
					iface: UDISKS_ENCRYPTED_IFACE,
					method: 'Lock',
					signature: '(a{sv})',
					args: [{}],
					timeoutMs: 8000
				}).catch(() => {});
			}
		}

		// 3. Power off the underlying drive if supported
		if (rec.canPowerOff && rec.drivePath && rec.drivePath !== '/') {
			await callDbusMethod({
				bus: 'system',
				name: UDISKS_BUS,
				path: rec.drivePath,
				iface: UDISKS_DRIVE_IFACE,
				method: 'PowerOff',
				signature: '(a{sv})',
				args: [{}],
				timeoutMs: 8000
			}).catch(() => {});
		}

		await this.#refresh();
	}
}

/** Creates a native UDisks2 storage & LUKS backend bound to `ctx`. */
export function createUdisksStorage(ctx: ModuleContext<any>): StorageService {
	return new UdisksStorage(ctx);
}
