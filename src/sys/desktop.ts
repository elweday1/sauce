import {
	announce as gtkAnnounce,
	copyToClipboard,
	desktopStyle,
	getApp,
	getGI,
	getMonitors,
	isGjsEnvironment,
	isReducedMotion,
	MonitorQuery,
	readClipboardText,
	watchClipboard
} from '#gtk';
import { safeRemoveSource } from '../gtk/runtime/signal-scope.ts';
import { bindAbortToCancellable, getNodeBuiltin } from './abort.ts';
import { launchDesktopApp, spawnInAppScope } from './desktop-launch.ts';
import type {
	DesktopA11yApi,
	DesktopAppAction,
	DesktopAppInfo,
	DesktopAppsApi,
	DesktopClipboardApi,
	DesktopEnvApi,
	DesktopIconsApi,
	DesktopKeyboardLockStates,
	DesktopMemoryPressureApi,
	DesktopMonitorsApi,
	DesktopPathsApi,
	DesktopSeatApi,
	DesktopSeatCapabilities,
	DesktopSettingsApi,
	DesktopSettingValue,
	DesktopUdevApi,
	DesktopVolumeInfo,
	DesktopVolumesApi,
	InhibitScope,
	MonitorInfo,
	UdevEvent,
	Unsubscribe
} from './types.ts';

export interface DesktopAdapter {
	readonly env: DesktopEnvApi;
	readonly paths: DesktopPathsApi;
	readonly apps: DesktopAppsApi;
	readonly clipboard: DesktopClipboardApi;
	readonly monitors: DesktopMonitorsApi;
	readonly settings: DesktopSettingsApi;
	readonly a11y: DesktopA11yApi;
	readonly icons?: DesktopIconsApi;
	readonly udev?: DesktopUdevApi;
	readonly appId?: string;
	readonly memoryPressure?: DesktopMemoryPressureApi;
	readonly seat?: DesktopSeatApi;
	readonly volumes?: DesktopVolumesApi;
	inhibit(reason: string, scopes?: readonly InhibitScope[]): Unsubscribe;
	scheduleIdle(fn: () => void): Unsubscribe;
}

function joinParts(...parts: string[]): string {
	return parts
		.filter((p) => p.length > 0)
		.join('/')
		.replace(/\/{2,}/g, '/');
}

function mapGjsMonitor(raw: any, index: number): MonitorInfo {
	const geo = raw?.get_geometry?.();
	const connector = raw?.get_connector?.() ?? null;
	const refreshMHz = Number(raw?.get_refresh_rate?.() ?? 0);
	return {
		id: connector ?? `monitor-${index}`,
		connector,
		model: raw?.get_model?.() ?? null,
		manufacturer: raw?.get_manufacturer?.() ?? null,
		geometry: {
			x: Number(geo?.x ?? 0),
			y: Number(geo?.y ?? 0),
			width: Math.max(0, Number(geo?.width ?? 0)),
			height: Math.max(0, Number(geo?.height ?? 0))
		},
		scaleFactor: Math.max(1, Number(raw?.get_scale_factor?.() ?? 1)),
		refreshHz: refreshMHz > 0 ? Math.round(refreshMHz / 1000) : 60
	};
}

function createGjsDesktopAdapter(): DesktopAdapter {
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');

	const monitorQuery = new MonitorQuery();

	const env: DesktopEnvApi = {
		get(key) {
			return (GLib?.getenv?.(key) as string | null) ?? undefined;
		},
		set(key, value, overwrite = true) {
			try {
				return Boolean(GLib?.setenv?.(key, value, overwrite));
			} catch {
				return false;
			}
		},
		get user() {
			return String(GLib?.get_user_name?.() ?? GLib?.getenv?.('USER') ?? 'user');
		},
		get host() {
			return String(GLib?.get_host_name?.() ?? 'localhost');
		},
		get desktopSession() {
			return String(GLib?.getenv?.('XDG_CURRENT_DESKTOP') ?? GLib?.getenv?.('DESKTOP_SESSION') ?? '');
		},
		get waylandDisplay() {
			return (GLib?.getenv?.('WAYLAND_DISPLAY') as string | null) ?? undefined;
		}
	};

	const paths: DesktopPathsApi = {
		home: () => String(GLib?.get_home_dir?.() ?? env.get('HOME') ?? '/'),
		config: (...sub) => joinParts(String(GLib?.get_user_config_dir?.() ?? `${paths.home()}/.config`), ...sub),
		data: (...sub) => joinParts(String(GLib?.get_user_data_dir?.() ?? `${paths.home()}/.local/share`), ...sub),
		state: (...sub) => joinParts(String(GLib?.get_user_state_dir?.() ?? `${paths.home()}/.local/state`), ...sub),
		cache: (...sub) => joinParts(String(GLib?.get_user_cache_dir?.() ?? `${paths.home()}/.cache`), ...sub),
		runtime: (...sub) =>
			joinParts(String(GLib?.get_user_runtime_dir?.() ?? `/run/user/${GLib?.getenv?.('UID') ?? '1000'}`), ...sub),
		join: (...parts) => joinParts(...parts)
	};

	const getDesktopAppInfoCtor = () => getGI('GioUnix', '2.0')?.DesktopAppInfo ?? Gio?.DesktopAppInfo;

	const toAppInfo = (info: any): DesktopAppInfo => {
		const iconObj = info.get_icon?.();
		let iconNames: string[] = [];
		let iconPath: string | null = null;
		let iconStr: string | null = null;
		try {
			const rawNames = iconObj?.get_names?.();
			if (Array.isArray(rawNames)) {
				iconNames = rawNames.map((n) => String(n)).filter(Boolean);
			}
		} catch {
			// ignore
		}
		try {
			const p = iconObj?.get_file?.()?.get_path?.();
			if (typeof p === 'string' && p) iconPath = p;
		} catch {
			// ignore
		}
		try {
			const s = typeof iconObj?.to_string === 'function' ? iconObj.to_string() : null;
			if (typeof s === 'string' && s) iconStr = s;
		} catch {
			// ignore
		}
		if (!iconStr) {
			iconStr = iconNames[0] ?? iconPath ?? null;
		}

		const catsRaw = info.get_categories?.();
		const kwRaw = info.get_keywords?.();
		const actions: DesktopAppAction[] = [];
		try {
			const rawActs = info.list_actions?.();
			if (Array.isArray(rawActs)) {
				for (const actIdRaw of rawActs) {
					const actId = String(actIdRaw ?? '').trim();
					if (!actId) continue;
					const actName =
						String(info.get_action_name?.(actId) ?? actId).trim() || actId;
					actions.push({ id: actId, name: actName });
				}
			}
		} catch {
			// ignore non-DesktopAppInfo
		}
		let startupWmClass: string | null = null;
		try {
			const wm = info.get_startup_wm_class?.() ?? info.get_string?.('StartupWMClass');
			if (typeof wm === 'string' && wm.trim()) startupWmClass = wm.trim();
		} catch {
			// ignore
		}

		return {
			id: String(info.get_id?.() ?? ''),
			name: String(info.get_display_name?.() ?? info.get_name?.() ?? ''),
			description: String(info.get_description?.() ?? ''),
			icon: iconStr,
			iconNames,
			iconPath,
			startupWmClass,
			actions,
			categories: typeof catsRaw === 'string' ? catsRaw.split(';').filter(Boolean) : [],
			keywords: Array.isArray(kwRaw) ? kwRaw.map(String) : [],
			executable: info.get_executable?.() ?? null,
			terminal: Boolean(info.get_string?.('Terminal') === 'true')
		};
	};

	const apps: DesktopAppsApi = {
		list() {
			if (!Gio?.AppInfo?.get_all) return [];
			try {
				return (Gio.AppInfo.get_all() as any[])
					.filter((a) => a && (typeof a.should_show !== 'function' || a.should_show()))
					.map(toAppInfo);
			} catch {
				return [];
			}
		},
		listAll() {
			if (!Gio?.AppInfo?.get_all) return [];
			try {
				return (Gio.AppInfo.get_all() as any[]).filter(Boolean).map(toAppInfo);
			} catch {
				return [];
			}
		},
		find(desktopId) {
			const Ctor = getDesktopAppInfoCtor();
			try {
				const raw = Ctor?.new?.(desktopId);
				return raw ? toAppInfo(raw) : null;
			} catch {
				return null;
			}
		},
		search(query) {
			const Ctor = getDesktopAppInfoCtor();
			if (!Ctor || typeof Ctor.search !== 'function' || !query.trim()) return [];
			try {
				const groups: string[][] = Ctor.search(query) ?? [];
				const seen = new Set<string>();
				const out: DesktopAppInfo[] = [];
				for (const grp of groups) {
					if (!Array.isArray(grp)) continue;
					for (const id of grp) {
						const clean = String(id ?? '').trim();
						if (!clean || seen.has(clean)) continue;
						seen.add(clean);
						const raw = Ctor.new?.(clean);
						if (raw) out.push(toAppInfo(raw));
					}
				}
				return out;
			} catch {
				return [];
			}
		},
		launch(desktopId, uris) {
			return launchDesktopApp({
				appId: desktopId,
				files: uris && uris.length > 0 ? [...uris] : undefined
			});
		},
		launchAction(desktopId, actionId) {
			return launchDesktopApp({
				appId: desktopId,
				actionId
			});
		},
		getDefaultForType(mimeType) {
			try {
				const raw = Gio?.AppInfo?.get_default_for_type?.(mimeType, false);
				return raw ? toAppInfo(raw) : null;
			} catch {
				return null;
			}
		},
		getAllForType(mimeType) {
			try {
				const list = Gio?.AppInfo?.get_all_for_type?.(mimeType) ?? [];
				return Array.isArray(list) ? list.filter(Boolean).map(toAppInfo) : [];
			} catch {
				return [];
			}
		},
		setDefaultForType(mimeType, desktopId) {
			const Ctor = getDesktopAppInfoCtor();
			try {
				let raw = Ctor?.new?.(desktopId);
				if (!raw && typeof Gio?.AppInfo?.get_all_for_type === 'function') {
					const list: any[] = Gio.AppInfo.get_all_for_type(mimeType) ?? [];
					raw = list.find((a) => String(a?.get_id?.() ?? '') === desktopId) ?? null;
				}
				if (!raw || typeof raw.set_as_default_for_type !== 'function') return false;
				return Boolean(raw.set_as_default_for_type(mimeType));
			} catch {
				return false;
			}
		},
		async openUri(uri) {
			const clean = String(uri ?? '').trim();
			if (!clean) return false;
			if (spawnInAppScope('xdg-open', ['xdg-open', clean])) {
				return true;
			}
			if (!Gio?.AppInfo?.launch_default_for_uri_async) return false;
			return new Promise<boolean>((resolve) => {
				try {
					Gio.AppInfo.launch_default_for_uri_async(clean, null, null, (_o: any, res: any) => {
						try {
							resolve(Boolean(Gio.AppInfo.launch_default_for_uri_finish(res)));
						} catch {
							resolve(false);
						}
					});
				} catch {
					resolve(false);
				}
			});
		},
		watchInstalled(cb) {
			if (!Gio?.AppInfoMonitor?.get) return () => {};
			try {
				const mon = Gio.AppInfoMonitor.get();
				const id = mon.connect('changed', () => cb());
				return () => {
					try {
						mon.disconnect(id);
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		}
	};

	const clipboard: DesktopClipboardApi = {
		async readText(signal) {
			if (signal?.aborted) return null;
			return (await readClipboardText()) ?? null;
		},
		writeText(text) {
			copyToClipboard(text);
		},
		writeSecret(text) {
			try {
				const disp = Gdk?.Display?.get_default?.();
				const cb = disp?.get_clipboard?.();
				if (cb && Gdk?.ContentProvider && GLib?.Bytes) {
					const textProvider = Gdk.ContentProvider.new_for_value(text);
					const secretHint = Gdk.ContentProvider.new_for_bytes(
						'x-kde-passwordManagerHint',
						new GLib.Bytes(new TextEncoder().encode('secret'))
					);
					const union = Gdk.ContentProvider.new_union([textProvider, secretHint]);
					cb.set_content(union);
					return;
				}
			} catch {
				// fallback
			}
			copyToClipboard(text);
		},
		writeBytes(mime, data) {
			try {
				const disp = Gdk?.Display?.get_default?.();
				const cb = disp?.get_clipboard?.();
				if (!cb || !Gdk?.ContentProvider?.new_for_bytes || !GLib?.Bytes) return false;
				const gbytes = GLib.Bytes.new ? GLib.Bytes.new(data) : new GLib.Bytes(data);
				const provider = Gdk.ContentProvider.new_for_bytes(mime || 'application/octet-stream', gbytes);
				cb.set_content(provider);
				return true;
			} catch {
				return false;
			}
		},
		watch(cb) {
			return watchClipboard(() => cb()) ?? (() => {});
		}
	};

	const monitors: DesktopMonitorsApi = {
		get all() {
			return getMonitors().map((m, i) => mapGjsMonitor(m, i));
		},
		get primary() {
			const list = monitors.all;
			return list[0] ?? null;
		},
		subscribe(cb) {
			const listModel = monitorQuery as any;
			const disp = Gdk?.Display?.get_default?.();
			const gList = disp?.get_monitors?.();
			if (gList && typeof gList.connect === 'function') {
				const id = gList.connect('items-changed', () => cb(monitors.all));
				return () => {
					try {
						gList.disconnect(id);
					} catch {
						// ignore
					}
				};
			}
			void listModel;
			return () => {};
		}
	};

	const SETTINGS_CACHE_MAX = 64;
	const settingsCache = new Map<string, any>();
	const getGSettings = (schema: string) => {
		if (!Gio?.Settings) return null;
		if (settingsCache.has(schema)) return settingsCache.get(schema);
		try {
			const src = Gio.SettingsSchemaSource?.get_default?.();
			if (src && !src.lookup(schema, true)) return null;
			const s = new Gio.Settings({ schema_id: schema });
			if (settingsCache.size >= SETTINGS_CACHE_MAX) {
				const oldest = settingsCache.keys().next().value;
				if (oldest !== undefined) settingsCache.delete(oldest);
			}
			settingsCache.set(schema, s);
			return s;
		} catch {
			return null;
		}
	};

	const settings: DesktopSettingsApi = {
		get(schema, key) {
			const s = getGSettings(schema);
			if (!s) return undefined;
			try {
				return s.get_value(key)?.recursiveUnpack?.() as any;
			} catch {
				return undefined;
			}
		},
		set(schema, key, value) {
			const s = getGSettings(schema);
			if (!s) return false;
			try {
				const sig = s.settings_schema?.get_key?.(key)?.get_value_type?.()?.dup_string?.();
				if (sig === 'b') return Boolean(s.set_boolean(key, Boolean(value)));
				if (sig === 'd') return Boolean(s.set_double(key, Number(value)));
				if (sig === 'u') return Boolean(s.set_uint(key, Math.max(0, Math.round(Number(value)))));
				if (sig === 'i') return Boolean(s.set_int(key, Math.round(Number(value))));
				if (sig === 's') return Boolean(s.set_string(key, String(value)));
				if (sig === 'as') return Boolean(s.set_strv(key, Array.isArray(value) ? value.map(String) : []));
				if (sig === 'x' && GLib?.Variant) {
					return Boolean(s.set_value(key, GLib.Variant.new_int64(Math.trunc(Number(value)))));
				}
				if (sig === 't' && GLib?.Variant) {
					return Boolean(s.set_value(key, GLib.Variant.new_uint64(Math.max(0, Math.trunc(Number(value))))));
				}
				if (typeof value === 'boolean') return Boolean(s.set_boolean(key, value));
				if (typeof value === 'number') {
					return Number.isInteger(value) ? Boolean(s.set_int(key, value)) : Boolean(s.set_double(key, value));
				}
				if (typeof value === 'string') return Boolean(s.set_string(key, value));
				if (Array.isArray(value)) return Boolean(s.set_strv(key, value));
				return false;
			} catch {
				return false;
			}
		},
		reset(schema, key) {
			const s = getGSettings(schema);
			if (!s) return false;
			try {
				if (typeof s.settings_schema?.has_key === 'function' && !s.settings_schema.has_key(key)) {
					return false;
				}
				s.reset?.(key);
				return true;
			} catch {
				return false;
			}
		},
		watch(schema, key, cb) {
			const s = getGSettings(schema);
			if (!s) return () => {};
			try {
				const id = s.connect(`changed::${key}`, () => {
					const val = settings.get(schema, key);
					if (val !== undefined) cb(val as any);
				});
				return () => {
					try {
						s.disconnect(id);
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		}
	};

	const a11y: DesktopA11yApi = {
		announce(text, priority = 'polite') {
			gtkAnnounce(text, priority);
		},
		get reducedMotion() {
			return isReducedMotion();
		},
		get highContrast() {
			return desktopStyle.highContrast;
		}
	};

	const icons: DesktopIconsApi = {
		exists(name) {
			if (!name) return false;
			try {
				const disp = Gdk?.Display?.get_default?.();
				const theme = disp ? Gtk?.IconTheme?.get_for_display?.(disp) : null;
				if (theme && typeof theme.has_icon === 'function') {
					return Boolean(theme.has_icon(name));
				}
			} catch {
				// fallback cleanly
			}
			return true;
		}
	};

	const udev: DesktopUdevApi = {
		watch(subsystems, cb) {
			let active = true;
			let client: any = null;
			let sigId: number | null = null;
			const modUrl = 'gi://GUdev?version=1.0';
			void import(/* @vite-ignore */ modUrl)
				.then((mod: any) => {
					if (!active) return;
					const GUdev = mod?.default ?? mod;
					if (!GUdev?.Client) return;
					client = new GUdev.Client({ subsystems: [...subsystems] });
					sigId = client.connect('uevent', (_c: unknown, action: string, device: any) => {
						if (!active) return;
						cb({
							action: String(action ?? ''),
							subsystem: device?.get_subsystem?.() ?? null,
							name: device?.get_name?.() ?? null,
							syspath: device?.get_sysfs_path?.() ?? null,
							getSysfsAttr(attr: string) {
								const raw = device?.get_sysfs_attr?.(attr);
								return raw !== null && raw !== undefined ? String(raw) : null;
							}
						});
					});
				})
				.catch(() => {
					// GUdev optional on systems without libgudev
				});
			return () => {
				active = false;
				if (client && sigId !== null) {
					try {
						client.disconnect(sigId);
					} catch {
						// ignore
					}
				}
				client = null;
				sigId = null;
			};
		}
	};

	const memoryPressure: DesktopMemoryPressureApi = {
		subscribe(cb) {
			if (!Gio?.MemoryMonitor?.dup_default) return () => {};
			try {
				const mon = Gio.MemoryMonitor.dup_default();
				if (!mon || typeof mon.connect !== 'function') return () => {};
				const id = mon.connect('low-memory-warning', (_m: unknown, warningLevel: number) => {
					cb(Number(warningLevel ?? 50));
				});
				return () => {
					try {
						mon.disconnect?.(id);
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		}
	};

	const readLockProp = (dev: any, getter: string, prop: string): boolean | null => {
		try {
			if (typeof dev?.[getter] === 'function') return Boolean(dev[getter]());
			if (typeof dev?.[prop] === 'boolean') return dev[prop];
		} catch {
			// ignore
		}
		return null;
	};

	const seat: DesktopSeatApi = {
		getCapabilities(): DesktopSeatCapabilities {
			const caps = Number(Gdk?.Display?.get_default?.()?.get_default_seat?.()?.get_capabilities?.() ?? 0);
			const Caps = Gdk?.SeatCapabilities;
			return {
				hasPointer: (caps & (Caps?.POINTER ?? 1)) !== 0,
				hasTouch: (caps & (Caps?.TOUCH ?? 2)) !== 0,
				hasStylus: (caps & (Caps?.TABLET_STYLUS ?? 4)) !== 0,
				hasKeyboard: (caps & (Caps?.KEYBOARD ?? 8)) !== 0
			};
		},
		subscribe(cb) {
			const display = Gdk?.Display?.get_default?.();
			if (!display) return () => {};
			const displaySigIds: number[] = [];
			let boundSeat: any = null;
			let seatSigIds: number[] = [];

			const unbindSeat = () => {
				if (boundSeat) {
					for (const sid of seatSigIds) {
						try {
							boundSeat.disconnect?.(sid);
						} catch {
							// ignore
						}
					}
				}
				boundSeat = null;
				seatSigIds = [];
			};

			const bindCurrentSeat = (emit: boolean) => {
				unbindSeat();
				const s = display.get_default_seat?.();
				if (s && typeof s.connect === 'function') {
					boundSeat = s;
					for (const sig of ['device-added', 'device-removed', 'tool-added', 'tool-removed']) {
						try {
							const sid = s.connect(sig, () => cb(seat.getCapabilities()));
							if (typeof sid === 'number' && sid > 0) seatSigIds.push(sid);
						} catch {
							// ignore
						}
					}
				}
				if (emit) cb(seat.getCapabilities());
			};

			bindCurrentSeat(false);
			if (typeof display.connect === 'function') {
				for (const sig of ['seat-added', 'seat-removed']) {
					try {
						const sid = display.connect(sig, () => bindCurrentSeat(true));
						if (typeof sid === 'number' && sid > 0) displaySigIds.push(sid);
					} catch {
						// ignore
					}
				}
			}

			return () => {
				unbindSeat();
				for (const sid of displaySigIds) {
					try {
						display.disconnect?.(sid);
					} catch {
						// ignore
					}
				}
			};
		},
		getKeyboardLockStates(): DesktopKeyboardLockStates {
			try {
				const kbd = Gdk?.Display?.get_default?.()?.get_default_seat?.()?.get_keyboard?.() ?? null;
				if (!kbd) return { capsLock: null, numLock: null, scrollLock: null };
				return {
					capsLock: readLockProp(kbd, 'get_caps_lock_state', 'caps_lock_state'),
					numLock: readLockProp(kbd, 'get_num_lock_state', 'num_lock_state'),
					scrollLock: readLockProp(kbd, 'get_scroll_lock_state', 'scroll_lock_state')
				};
			} catch {
				return { capsLock: null, numLock: null, scrollLock: null };
			}
		},
		subscribeKeyboardLockStates(cb) {
			const display = Gdk?.Display?.get_default?.();
			const defaultSeat = display?.get_default_seat?.();
			if (!defaultSeat) return () => {};

			let boundKbd: any = null;
			let kbdSigIds: number[] = [];
			const seatSigIds: number[] = [];

			const unbindKbd = () => {
				if (boundKbd) {
					for (const sid of kbdSigIds) {
						try {
							boundKbd.disconnect?.(sid);
						} catch {
							// ignore
						}
					}
				}
				boundKbd = null;
				kbdSigIds = [];
			};

			const bindKbd = () => {
				let kbd: any;
				try {
					kbd = defaultSeat.get_keyboard?.() ?? null;
				} catch {
					kbd = null;
				}
				if (kbd === boundKbd) return;
				unbindKbd();
				boundKbd = kbd;
				if (!kbd || typeof kbd.connect !== 'function') return;
				for (const sig of ['notify::caps-lock-state', 'notify::num-lock-state', 'notify::scroll-lock-state']) {
					try {
						const sid = kbd.connect(sig, () => cb(seat.getKeyboardLockStates()));
						if (typeof sid === 'number' && sid > 0) kbdSigIds.push(sid);
					} catch {
						// ignore
					}
				}
			};

			bindKbd();
			if (typeof defaultSeat.connect === 'function') {
				for (const sig of ['device-added', 'device-removed']) {
					try {
						const sid = defaultSeat.connect(sig, () => bindKbd());
						if (typeof sid === 'number' && sid > 0) seatSigIds.push(sid);
					} catch {
						// ignore
					}
				}
			}

			return () => {
				unbindKbd();
				for (const sid of seatSigIds) {
					try {
						defaultSeat.disconnect?.(sid);
					} catch {
						// ignore
					}
				}
			};
		}
	};

	const GVFS_MTP_SCHEMES = new Set(['mtp', 'gphoto2', 'afc']);
	const GVFS_NET_SCHEMES = new Set(['smb', 'sftp', 'ftp', 'ftps', 'dav', 'davs', 'nfs', 'afp', 'ssh']);
	const volumeHandles = new Map<string, { gioVolume?: any; gioMount?: any }>();
	let cachedVolumeMonitor: any = null;
	const getVolumeMonitor = () => {
		if (!cachedVolumeMonitor && Gio?.VolumeMonitor?.get) {
			try {
				cachedVolumeMonitor = Gio.VolumeMonitor.get();
			} catch {
				cachedVolumeMonitor = null;
			}
		}
		return cachedVolumeMonitor;
	};
	const classifyVolumeUri = (uri: string): 'mtp' | 'network' | null => {
		const colon = uri.indexOf(':');
		if (colon <= 0) return null;
		const scheme = uri.slice(0, colon).toLowerCase();
		if (GVFS_MTP_SCHEMES.has(scheme)) return 'mtp';
		if (GVFS_NET_SCHEMES.has(scheme)) return 'network';
		return null;
	};

	const volumes: DesktopVolumesApi = {
		list(): DesktopVolumeInfo[] {
			const vm = getVolumeMonitor();
			volumeHandles.clear();
			if (!vm) return [];

			const out: DesktopVolumeInfo[] = [];
			const seenUris = new Set<string>();

			try {
				const rawVols: any[] = vm.get_volumes?.() ?? [];
				for (const vol of rawVols) {
					try {
						const isUnixDevice = Boolean(vol.get_identifier?.('unix-device'));
						if (isUnixDevice) continue;
						const actRoot = vol.get_activation_root?.();
						const mount = vol.get_mount?.() ?? null;
						const rootFile = mount?.get_root?.() ?? actRoot ?? null;
						const uri = String(rootFile?.get_uri?.() ?? '');
						const kind = classifyVolumeUri(uri);
						if (!kind) continue;
						const key = uri || String(vol.get_uuid?.() ?? vol.get_name?.() ?? '');
						if (!key || seenUris.has(key)) continue;
						seenUris.add(key);

						const id = `gvfs:${key}`;
						const mountPoint = mount?.get_root?.()?.get_path?.() ?? null;
						const name = String(vol.get_name?.() ?? mount?.get_name?.() ?? uri);
						volumeHandles.set(id, { gioVolume: vol, gioMount: mount });
						out.push({
							id,
							name,
							uri,
							mountPoint,
							kind,
							mounted: Boolean(mount),
							canUnmount: Boolean(mount?.can_unmount?.() ?? mount),
							canEject: Boolean(mount?.can_eject?.() || vol.can_eject?.()),
							uuid: String(vol.get_uuid?.() ?? ''),
							isUnixDevice
						});
					} catch {
						// ignore
					}
				}

				const rawMounts: any[] = vm.get_mounts?.() ?? [];
				for (const mnt of rawMounts) {
					try {
						const rootFile = mnt.get_root?.();
						const uri = String(rootFile?.get_uri?.() ?? '');
						const mountPoint = rootFile?.get_path?.() ?? null;
						let kind: 'mtp' | 'network' | 'block' | null = classifyVolumeUri(uri);
						const canUnmount = Boolean(mnt.can_unmount?.());

						if (!kind && uri.startsWith('file://') && mountPoint && canUnmount) {
							const lower = `${String(mnt.get_name?.() ?? '')} ${mountPoint}`.toLowerCase();
							if (/(phone|android|adb|mtp|gphoto|iphone|ipad|ios)/.test(lower)) {
								kind = 'mtp';
							} else if (/(sshfs|sftp|smb|cifs|nfs|webdav|davfs|rclone|gdrive|nextcloud)/.test(lower)) {
								kind = 'network';
							} else {
								kind = 'block';
							}
						}

						if (!kind || !uri || seenUris.has(uri)) continue;
						seenUris.add(uri);
						const id = `gvfs:${uri}`;
						const vol = mnt.get_volume?.() ?? null;
						volumeHandles.set(id, { gioVolume: vol, gioMount: mnt });
						out.push({
							id,
							name: String(mnt.get_name?.() ?? uri),
							uri,
							mountPoint,
							kind,
							mounted: true,
							canUnmount,
							canEject: Boolean(mnt.can_eject?.() || vol?.can_eject?.()),
							uuid: String(mnt.get_uuid?.() ?? ''),
							isUnixDevice: false
						});
					} catch {
						// ignore
					}
				}
			} catch {
				// ignore
			}
			return out;
		},
		subscribe(cb) {
			const vm = getVolumeMonitor();
			if (!vm || typeof vm.connect !== 'function') return () => {};
			const sigIds: number[] = [];
			for (const sig of [
				'volume-added',
				'volume-removed',
				'volume-changed',
				'mount-added',
				'mount-removed',
				'mount-changed'
			]) {
				try {
					const sid = vm.connect(sig, () => cb());
					if (typeof sid === 'number' && sid > 0) sigIds.push(sid);
				} catch {
					// ignore
				}
			}
			return () => {
				for (const sid of sigIds) {
					try {
						vm.disconnect?.(sid);
					} catch {
						// ignore
					}
				}
			};
		},
		async mount(id, signal) {
			if (!volumeHandles.has(id)) volumes.list();
			const handle = volumeHandles.get(id);
			if (!handle?.gioVolume) throw new Error(`Volume not mountable: ${id}`);
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			return new Promise<void>((resolve, reject) => {
				try {
					handle.gioVolume.mount(
						Gio?.MountMountFlags?.NONE ?? 0,
						null,
						cancellable,
						(_v: any, res: any) => {
							dispose();
							try {
								handle.gioVolume.mount_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				} catch (err) {
					dispose();
					reject(err);
				}
			});
		},
		async unmount(id, signal) {
			if (!volumeHandles.has(id)) volumes.list();
			const handle = volumeHandles.get(id);
			if (!handle?.gioMount) return;
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			return new Promise<void>((resolve, reject) => {
				try {
					handle.gioMount.unmount_with_operation(
						Gio?.MountUnmountFlags?.NONE ?? 0,
						null,
						cancellable,
						(_m: any, res: any) => {
							dispose();
							try {
								handle.gioMount.unmount_with_operation_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				} catch (err) {
					dispose();
					reject(err);
				}
			});
		},
		async eject(id, signal) {
			if (!volumeHandles.has(id)) volumes.list();
			const handle = volumeHandles.get(id);
			if (!handle) return;
			const target = handle.gioMount?.can_eject?.()
				? handle.gioMount
				: handle.gioVolume?.can_eject?.()
					? handle.gioVolume
					: null;
			if (!target) return;
			const { cancellable, dispose } = bindAbortToCancellable(signal);
			return new Promise<void>((resolve, reject) => {
				try {
					target.eject_with_operation(
						Gio?.MountUnmountFlags?.NONE ?? 0,
						null,
						cancellable,
						(_t: any, res: any) => {
							dispose();
							try {
								target.eject_with_operation_finish(res);
								resolve();
							} catch (err) {
								reject(err);
							}
						}
					);
				} catch (err) {
					dispose();
					reject(err);
				}
			});
		}
	};

	const getActiveApp = (): any => {
		try {
			const ctxApp = getApp();
			if (ctxApp) return ctxApp;
		} catch {
			// Safe outside Svelte component context
		}
		try {
			return Gio?.Application?.get_default?.() ?? null;
		} catch {
			return null;
		}
	};

	return {
		env,
		paths,
		apps,
		clipboard,
		monitors,
		settings,
		a11y,
		icons,
		udev,
		get appId() {
			return String(getActiveApp()?.get_application_id?.() ?? '');
		},
		memoryPressure,
		seat,
		volumes,
		inhibit(reason, scopes = ['idle']) {
			const app = getActiveApp();
			const Flags = Gtk?.ApplicationInhibitFlags;
			if (!app?.inhibit || !Flags) return () => {};
			let mask = 0;
			for (const s of scopes) {
				if (s === 'idle' && Flags.IDLE !== undefined) mask |= Flags.IDLE;
				else if (s === 'suspend' && Flags.SUSPEND !== undefined) mask |= Flags.SUSPEND;
				else if (s === 'logout' && Flags.LOGOUT !== undefined) mask |= Flags.LOGOUT;
			}
			if (mask === 0) mask = Flags.IDLE ?? 8;
			try {
				const cookie = Number(app.inhibit(null, mask, reason));
				return () => {
					try {
						if (cookie) app.uninhibit?.(cookie);
					} catch {
						// ignore
					}
				};
			} catch {
				return () => {};
			}
		},
		scheduleIdle(fn) {
			if (typeof GLib?.idle_add === 'function') {
				let done = false;
				// sauce-lint-allow core/no-raw-glib-timers: scheduleIdle primitive returns a safeRemoveSource cancel disposer
				const id = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, () => {
					done = true;
					fn();
					return GLib.SOURCE_REMOVE ?? false;
				});
				return () => {
					if (!done) {
						done = true;
						safeRemoveSource(GLib, id);
					}
				};
			}
			// sauce-lint-allow core/no-raw-js-timers: scheduleIdle fallback returns a clearTimeout cancel disposer
			const t = setTimeout(fn, 0);
			return () => clearTimeout(t);
		}
	};
}

function createNodeDesktopAdapter(): DesktopAdapter {
	const nodeOs = getNodeBuiltin<typeof import('node:os')>('node:os');
	const nodePath = getNodeBuiltin<typeof import('node:path')>('node:path');

	const homeDir = () => nodeOs?.homedir?.() ?? process.env.HOME ?? '/';
	const joinPath = (...parts: string[]) => (nodePath ? nodePath.join(...parts) : joinParts(...parts));

	const env: DesktopEnvApi = {
		get: (k) => process.env[k],
		set: (k, v, overwrite = true) => {
			if (!overwrite && process.env[k] !== undefined) return false;
			process.env[k] = String(v);
			return true;
		},
		get user() {
			return nodeOs?.userInfo?.().username ?? process.env.USER ?? 'user';
		},
		get host() {
			return nodeOs?.hostname?.() ?? 'localhost';
		},
		get desktopSession() {
			return process.env.XDG_CURRENT_DESKTOP ?? process.env.DESKTOP_SESSION ?? '';
		},
		get waylandDisplay() {
			return process.env.WAYLAND_DISPLAY;
		}
	};

	const paths: DesktopPathsApi = {
		home: homeDir,
		config: (...sub) => joinPath(process.env.XDG_CONFIG_HOME || joinPath(homeDir(), '.config'), ...sub),
		data: (...sub) => joinPath(process.env.XDG_DATA_HOME || joinPath(homeDir(), '.local', 'share'), ...sub),
		state: (...sub) => joinPath(process.env.XDG_STATE_HOME || joinPath(homeDir(), '.local', 'state'), ...sub),
		cache: (...sub) => joinPath(process.env.XDG_CACHE_HOME || joinPath(homeDir(), '.cache'), ...sub),
		runtime: (...sub) =>
			joinPath(process.env.XDG_RUNTIME_DIR || `/run/user/${process.getuid?.() ?? 1000}`, ...sub),
		join: (...parts) => joinPath(...parts)
	};

	const noop = () => () => {};
	let memoryClipboard = '';

	return {
		env,
		paths,
		apps: {
			list: () => [],
			listAll: () => [],
			find: () => null,
			search: () => [],
			launch: () => false,
			launchAction: () => false,
			getDefaultForType: () => null,
			getAllForType: () => [],
			setDefaultForType: () => false,
			openUri: async () => false,
			watchInstalled: noop
		},
		clipboard: {
			readText: async () => memoryClipboard,
			writeText: (t) => {
				memoryClipboard = t;
			},
			writeSecret: (t) => {
				memoryClipboard = t;
			},
			writeBytes: () => true,
			watch: noop
		},
		monitors: {
			all: [],
			primary: null,
			subscribe: noop
		},
		settings: {
			get: () => undefined,
			set: () => false,
			reset: () => false,
			watch: noop
		},
		a11y: {
			announce: () => {},
			reducedMotion: false,
			highContrast: false
		},
		icons: {
			exists: (name) => Boolean(name)
		},
		udev: {
			watch: noop
		},
		appId: '',
		memoryPressure: {
			subscribe: noop
		},
		seat: {
			getCapabilities: () => ({
				hasTouch: false,
				hasStylus: false,
				hasPointer: false,
				hasKeyboard: false
			}),
			subscribe: noop,
			getKeyboardLockStates: () => ({
				capsLock: null,
				numLock: null,
				scrollLock: null
			}),
			subscribeKeyboardLockStates: noop
		},
		volumes: {
			list: () => [],
			subscribe: noop,
			mount: async () => {},
			unmount: async () => {},
			eject: async () => {}
		},
		inhibit: noop,
		scheduleIdle(fn) {
			if (typeof setImmediate === 'function') {
				const handle = setImmediate(fn);
				return () => clearImmediate(handle);
			}
			// sauce-lint-allow core/no-raw-js-timers: Node scheduleIdle fallback returns a clearTimeout cancel disposer
			const t = setTimeout(fn, 0);
			return () => clearTimeout(t);
		}
	};
}

let customAdapter: DesktopAdapter | null = null;
let defaultAdapter: DesktopAdapter | null = null;

function getAdapter(): DesktopAdapter {
	if (customAdapter) return customAdapter;
	if (!defaultAdapter) {
		defaultAdapter = isGjsEnvironment() ? createGjsDesktopAdapter() : createNodeDesktopAdapter();
	}
	return defaultAdapter;
}

export function setDesktopAdapter(adapter: DesktopAdapter): void {
	customAdapter = adapter;
}

export function resetDesktopAdapter(): void {
	customAdapter = null;
	defaultAdapter = null;
}

export const env: DesktopEnvApi = {
	get: (k) => getAdapter().env.get(k),
	set: (k, v, overwrite = true) => getAdapter().env.set?.(k, v, overwrite) ?? false,
	get user() {
		return getAdapter().env.user;
	},
	get host() {
		return getAdapter().env.host;
	},
	get desktopSession() {
		return getAdapter().env.desktopSession;
	},
	get waylandDisplay() {
		return getAdapter().env.waylandDisplay;
	}
};

export const paths: DesktopPathsApi = {
	home: () => getAdapter().paths.home(),
	config: (...sub) => getAdapter().paths.config(...sub),
	data: (...sub) => getAdapter().paths.data(...sub),
	state: (...sub) => getAdapter().paths.state(...sub),
	cache: (...sub) => getAdapter().paths.cache(...sub),
	runtime: (...sub) => getAdapter().paths.runtime(...sub),
	join: (...parts) => getAdapter().paths.join(...parts)
};

export const apps: DesktopAppsApi = {
	list: () => getAdapter().apps.list(),
	listAll: () => getAdapter().apps.listAll?.() ?? getAdapter().apps.list(),
	find: (id) => getAdapter().apps.find(id),
	search: (q) => getAdapter().apps.search?.(q) ?? [],
	launch: (id, uris) => getAdapter().apps.launch(id, uris),
	launchAction: (id, actionId) => getAdapter().apps.launchAction?.(id, actionId) ?? false,
	getDefaultForType: (mime) => getAdapter().apps.getDefaultForType?.(mime) ?? null,
	getAllForType: (mime) => getAdapter().apps.getAllForType?.(mime) ?? [],
	setDefaultForType: (mime, id) => getAdapter().apps.setDefaultForType?.(mime, id) ?? false,
	openUri: (uri) => getAdapter().apps.openUri(uri),
	watchInstalled: (cb) => getAdapter().apps.watchInstalled(cb)
};

export const clipboard: DesktopClipboardApi = {
	readText: (signal) => getAdapter().clipboard.readText(signal),
	writeText: (text) => getAdapter().clipboard.writeText(text),
	writeSecret: (text) => getAdapter().clipboard.writeSecret(text),
	writeBytes: (mime, data) => getAdapter().clipboard.writeBytes?.(mime, data) ?? false,
	watch: (cb) => getAdapter().clipboard.watch(cb)
};

export const monitors: DesktopMonitorsApi = {
	get all() {
		return getAdapter().monitors.all;
	},
	get primary() {
		return getAdapter().monitors.primary;
	},
	subscribe: (cb) => getAdapter().monitors.subscribe(cb)
};

export const settings: DesktopSettingsApi = {
	get: (schema, key) => getAdapter().settings.get(schema, key),
	set: (schema, key, value) => getAdapter().settings.set(schema, key, value),
	reset: (schema, key) => getAdapter().settings.reset?.(schema, key) ?? false,
	watch: (schema, key, cb) => getAdapter().settings.watch(schema, key, cb)
};

export function getAppId(): string {
	return getAdapter().appId ?? '';
}

export const memoryPressure: DesktopMemoryPressureApi = {
	subscribe: (cb) => getAdapter().memoryPressure?.subscribe(cb) ?? (() => {})
};

export const seat: DesktopSeatApi = {
	getCapabilities: () =>
		getAdapter().seat?.getCapabilities() ?? {
			hasTouch: false,
			hasStylus: false,
			hasPointer: false,
			hasKeyboard: false
		},
	subscribe: (cb) => getAdapter().seat?.subscribe(cb) ?? (() => {}),
	getKeyboardLockStates: () =>
		getAdapter().seat?.getKeyboardLockStates() ?? {
			capsLock: null,
			numLock: null,
			scrollLock: null
		},
	subscribeKeyboardLockStates: (cb) =>
		getAdapter().seat?.subscribeKeyboardLockStates(cb) ?? (() => {})
};

export const volumes: DesktopVolumesApi = {
	list: () => getAdapter().volumes?.list() ?? [],
	subscribe: (cb) => getAdapter().volumes?.subscribe(cb) ?? (() => {}),
	mount: (id, signal) => getAdapter().volumes?.mount(id, signal) ?? Promise.resolve(),
	unmount: (id, signal) => getAdapter().volumes?.unmount(id, signal) ?? Promise.resolve(),
	eject: (id, signal) => getAdapter().volumes?.eject(id, signal) ?? Promise.resolve()
};

export const a11y: DesktopA11yApi = {
	announce: (text, priority) => getAdapter().a11y.announce(text, priority),
	get reducedMotion() {
		return getAdapter().a11y.reducedMotion;
	},
	get highContrast() {
		return getAdapter().a11y.highContrast;
	}
};

export const icons: DesktopIconsApi = {
	exists: (name) => getAdapter().icons?.exists(name) ?? Boolean(name)
};

export const udev: DesktopUdevApi = {
	watch: (subsystems, cb) => getAdapter().udev?.watch(subsystems, cb) ?? (() => {})
};

export const inhibit = (reason: string, scopes?: readonly InhibitScope[]): Unsubscribe =>
	getAdapter().inhibit(reason, scopes);

export const scheduleIdle = (fn: () => void): Unsubscribe => getAdapter().scheduleIdle(fn);

export type {
	DesktopA11yApi,
	DesktopAppAction,
	DesktopAppInfo,
	DesktopAppsApi,
	DesktopClipboardApi,
	DesktopEnvApi,
	DesktopIconsApi,
	DesktopKeyboardLockStates,
	DesktopMemoryPressureApi,
	DesktopMonitorsApi,
	DesktopPathsApi,
	DesktopSeatApi,
	DesktopSeatCapabilities,
	DesktopSettingsApi,
	DesktopSettingValue,
	DesktopUdevApi,
	DesktopVolumeInfo,
	DesktopVolumesApi,
	InhibitScope,
	MonitorInfo,
	UdevEvent
};
