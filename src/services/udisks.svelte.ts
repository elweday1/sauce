/**
 * Native Event-Driven UDisks2 Removable Drive & USB Manager (`org.freedesktop.UDisks2`).
 *
 * - Zero polling / 0.00% idle CPU: watches `InterfacesAdded`, `InterfacesRemoved`, and
 *   `PropertiesChanged` on `org.freedesktop.UDisks2` over the system D-Bus.
 * - Detects removable USB sticks, external SSDs, and SD cards.
 * - Provides one-click `mount()`, `unmount()`, and safe `eject()` (Unmount + Drive.PowerOff).
 */

import { execAsync, getGI } from 'svelte-gjs';
import { toast } from './toast.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';

export interface RemovableVolume {
	blockPath: string;
	drivePath: string;
	device: string;
	label: string;
	model: string;
	bus: string;
	sizeBytes: number;
	sizeLabel: string;
	mountPoint: string | null;
	mounted: boolean;
	canPowerOff: boolean;
	busy?: boolean;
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

function formatSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '';
	if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(1)} TB`;
	if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
	if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} MB`;
	return `${Math.round(bytes / 1024)} KB`;
}

function unpack(v: any): any {
	return v && typeof v.deepUnpack === 'function' ? v.deepUnpack() : v;
}

export class UDisksService {
	volumes = $state<RemovableVolume[]>([]);

	#started = false;
	#subIds: number[] = [];
	#knownPaths = new Set<string>();
	#hydrated = false;
	#refreshTimer: ReturnType<typeof setTimeout> | null = null;

	start(): void {
		if (this.#started) return;
		this.#started = true;
		const Gio = getGI('Gio', '2.0');
		const bus = Gio?.DBus?.system;
		if (!bus) return;

		try {
			const id1 = bus.signal_subscribe(
				'org.freedesktop.UDisks2',
				'org.freedesktop.DBus.ObjectManager',
				'InterfacesAdded',
				'/org/freedesktop/UDisks2',
				null,
				Gio.DBusSignalFlags.NONE,
				() => this.#scheduleRefresh(180)
			);
			const id2 = bus.signal_subscribe(
				'org.freedesktop.UDisks2',
				'org.freedesktop.DBus.ObjectManager',
				'InterfacesRemoved',
				'/org/freedesktop/UDisks2',
				null,
				Gio.DBusSignalFlags.NONE,
				() => this.#scheduleRefresh(180)
			);
			const id3 = bus.signal_subscribe(
				'org.freedesktop.UDisks2',
				'org.freedesktop.DBus.Properties',
				'PropertiesChanged',
				null,
				'org.freedesktop.UDisks2.Filesystem',
				Gio.DBusSignalFlags.NONE,
				() => this.#scheduleRefresh(150)
			);
			this.#subIds.push(id1, id2, id3);
		} catch {
			// UDisks2 unavailable
		}
		void this.refresh();
	}

	stop(): void {
		this.#started = false;
		if (this.#refreshTimer) {
			clearTimeout(this.#refreshTimer);
			this.#refreshTimer = null;
		}
		const bus = getGI('Gio', '2.0')?.DBus?.system;
		if (bus) {
			for (const id of this.#subIds) {
				try {
					bus.signal_unsubscribe(id);
				} catch {
					// ignore
				}
			}
		}
		this.#subIds = [];
	}

	#scheduleRefresh(delayMs: number): void {
		if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = setTimeout(() => {
			this.#refreshTimer = null;
			void this.refresh();
		}, delayMs);
	}

	refresh(): Promise<void> {
		return new Promise((resolve) => {
			const Gio = getGI('Gio', '2.0');
			const bus = Gio?.DBus?.system;
			if (!bus) {
				resolve();
				return;
			}
			try {
				bus.call(
					'org.freedesktop.UDisks2',
					'/org/freedesktop/UDisks2',
					'org.freedesktop.DBus.ObjectManager',
					'GetManagedObjects',
					null,
					null,
					Gio.DBusCallFlags.NONE,
					3000,
					null,
					(_conn: any, res: any) => {
						try {
							const reply = bus.call_finish(res);
							const objs = (reply?.deepUnpack?.()?.[0] ?? {}) as Record<
								string,
								Record<string, Record<string, any>>
							>;
							const drives = new Map<string, Record<string, any>>();
							for (const [objPath, ifaces] of Object.entries(objs)) {
								if (ifaces['org.freedesktop.UDisks2.Drive']) {
									drives.set(objPath, ifaces['org.freedesktop.UDisks2.Drive']);
								}
							}

							const found: RemovableVolume[] = [];
							for (const [objPath, ifaces] of Object.entries(objs)) {
								const fsIface = ifaces['org.freedesktop.UDisks2.Filesystem'];
								const blkIface = ifaces['org.freedesktop.UDisks2.Block'];
								if (!fsIface || !blkIface) continue;

								const hintIgnore = Boolean(unpack(blkIface.HintIgnore));
								const hintSystem = Boolean(unpack(blkIface.HintSystem));
								const drivePath = String(unpack(blkIface.Drive) ?? '');
								const drive = drives.get(drivePath);
								if (!drive) continue;

								const removable = Boolean(unpack(drive.Removable) || unpack(drive.MediaRemovable));
								const busName = String(unpack(drive.ConnectionBus) ?? '').toLowerCase();
								const isExternal = removable || busName === 'usb' || busName === 'sdio' || busName === 'ieee1394';
								if (!isExternal || hintIgnore || hintSystem) continue;

								const mountRaw = unpack(fsIface.MountPoints);
								const mountPoints = Array.isArray(mountRaw)
									? mountRaw.map((mp) => decodeByteArray(mp)).filter(Boolean)
									: [];
								const mountPoint = mountPoints[0] ?? null;

								const idLabel = String(unpack(blkIface.IdLabel) ?? '').trim();
								const model = String(unpack(drive.Model) ?? '').trim();
								const dev = decodeByteArray(unpack(blkIface.Device)) || objPath.split('/').pop() || 'USB';
								const sizeBytes = Number(unpack(blkIface.Size) ?? 0);
								const canPowerOff = Boolean(unpack(drive.CanPowerOff));

								found.push({
									blockPath: objPath,
									drivePath,
									device: dev,
									label: idLabel || model || dev.replace('/dev/', ''),
									model: model || 'External Drive',
									bus: busName || 'usb',
									sizeBytes,
									sizeLabel: formatSize(sizeBytes),
									mountPoint,
									mounted: Boolean(mountPoint),
									canPowerOff
								});
							}

							found.sort((a, b) => a.label.localeCompare(b.label));
							const nextPaths = new Set(found.map((v) => v.blockPath));

							if (this.#hydrated) {
								for (const vol of found) {
									if (!this.#knownPaths.has(vol.blockPath)) {
										toast.info(
											'External Drive Connected',
											`${vol.label}${vol.sizeLabel ? ` (${vol.sizeLabel})` : ''}`
										);
										shellHooks.emit('drive-event', {
											action: 'added',
											label: vol.label,
											mountPoint: vol.mountPoint ?? ''
										});
									}
								}
								for (const old of this.volumes) {
									if (!nextPaths.has(old.blockPath)) {
										shellHooks.emit('drive-event', {
											action: 'removed',
											label: old.label,
											mountPoint: ''
										});
									}
								}
							}
							this.#knownPaths = nextPaths;
							this.#hydrated = true;
							this.volumes = found;
						} catch {
							// ignore parse error
						} finally {
							resolve();
						}
					}
				);
			} catch {
				resolve();
			}
		});
	}

	async mount(vol: RemovableVolume, openAfter = false): Promise<string | null> {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const bus = Gio?.DBus?.system;
		if (!bus || !GLib?.Variant) return null;

		this.volumes = this.volumes.map((v) => (v.blockPath === vol.blockPath ? { ...v, busy: true } : v));
		return new Promise((resolve) => {
			try {
				bus.call(
					'org.freedesktop.UDisks2',
					vol.blockPath,
					'org.freedesktop.UDisks2.Filesystem',
					'Mount',
					new GLib.Variant('(a{sv})', [{}]),
					null,
					Gio.DBusCallFlags.NONE,
					8000,
					null,
					(_c: any, res: any) => {
						try {
							const out = bus.call_finish(res);
							const mp = String(out?.deepUnpack?.()?.[0] ?? '');
							if (mp) {
								toast.info('Drive Mounted', `${vol.label} → ${mp}`);
								shellHooks.emit('drive-event', { action: 'mounted', label: vol.label, mountPoint: mp });
								if (openAfter) execAsync(['xdg-open', mp]).catch(() => {});
							}
							void this.refresh();
							resolve(mp || null);
						} catch {
							toast.error('Mount Failed', `Could not mount ${vol.label}`);
							void this.refresh();
							resolve(null);
						}
					}
				);
			} catch {
				void this.refresh();
				resolve(null);
			}
		});
	}

	async unmount(vol: RemovableVolume): Promise<boolean> {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const bus = Gio?.DBus?.system;
		if (!bus || !GLib?.Variant) return false;

		return new Promise((resolve) => {
			try {
				bus.call(
					'org.freedesktop.UDisks2',
					vol.blockPath,
					'org.freedesktop.UDisks2.Filesystem',
					'Unmount',
					new GLib.Variant('(a{sv})', [{}]),
					null,
					Gio.DBusCallFlags.NONE,
					8000,
					null,
					(_c: any, res: any) => {
						try {
							bus.call_finish(res);
							resolve(true);
						} catch {
							resolve(false);
						}
					}
				);
			} catch {
				resolve(false);
			}
		});
	}

	async eject(vol: RemovableVolume): Promise<boolean> {
		this.volumes = this.volumes.map((v) => (v.drivePath === vol.drivePath ? { ...v, busy: true } : v));
		const siblings = this.volumes.filter((v) => v.drivePath === vol.drivePath && v.mounted);
		for (const s of siblings) {
			const ok = await this.unmount(s);
			if (!ok) {
				toast.error('Drive Busy', `Close files using ${s.label} before ejecting`);
				void this.refresh();
				return false;
			}
		}

		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const bus = Gio?.DBus?.system;
		if (vol.canPowerOff && bus && GLib?.Variant) {
			await new Promise<void>((resolve) => {
				try {
					bus.call(
						'org.freedesktop.UDisks2',
						vol.drivePath,
						'org.freedesktop.UDisks2.Drive',
						'PowerOff',
						new GLib.Variant('(a{sv})', [{}]),
						null,
						Gio.DBusCallFlags.NONE,
						8000,
						null,
						(_c: any, res: any) => {
							try {
								bus.call_finish(res);
							} catch {
								// ignore if already powered down
							}
							resolve();
						}
					);
				} catch {
					resolve();
				}
			});
		}
		toast.info('Safe to Remove', `${vol.label} has been ejected`);
		shellHooks.emit('drive-event', { action: 'ejected', label: vol.label, mountPoint: '' });
		void this.refresh();
		return true;
	}
}

export const udisks = new UDisksService();
