/**
 * Zero-subprocess native `Gio.DBus` StatusNotifierWatcher / StatusNotifierItem +
 * `com.canonical.dbusmenu` tray service!
 *
 * Parity with upstream Dux Shell (`SystemTrayBar.qml` + `TrayMenuContent.qml`):
 *  - Reads `Id`, `Title`, `ToolTip`, `IconName`, `IconThemePath`, `IconPixmap`, `Menu`, `ItemIsMenu`
 *  - Decodes big-endian ARGB32 `IconPixmap` arrays into crisp `GdkPixbuf.Pixbuf`s (fixes Electron,
 *    Antigravity, whisrs, Vicinae, Discord, Steam, etc. showing real icons!)
 *  - Queries live `com.canonical.dbusmenu` (`AboutToShow` + `GetLayout` + `Event('clicked')`)
 *    including nested submenus, checkmarks, radios, icons, disabled entries, and separators
 *  - Persists hidden/pinned tray icon state in `tray_state.json`
 *  - Subscribes to `StatusNotifierItemRegistered`/`Unregistered` and per-item `NewIcon`/`NewTitle`
 */

import { createSubscriber } from 'svelte/reactivity';
import { getGI } from 'svelte-gjs';
import { readShellState, writeShellState } from '../shell/index.js';

export interface DBusMenuEntry {
	id: number;
	label: string;
	enabled: boolean;
	visible: boolean;
	isSeparator: boolean;
	toggleType: 'none' | 'checkmark' | 'radio';
	toggleState: number;
	iconName: string | null;
	hasChildren: boolean;
	children: DBusMenuEntry[];
}

export interface TrayItem {
	/** Unique D-Bus identifier (`busName/objectPath`) */
	id: string;
	/** Stable app-level key (`sniId || title || busName`) for persisting hide/pin rules */
	itemKey: string;
	busName: string;
	objectPath: string;
	sniId: string;
	title: string;
	tooltipBody: string;
	iconName: string | null;
	iconFile: string | null;
	pixbuf: any;
	fallbackMatIcon: string;
	menuPath: string | null;
	itemIsMenu: boolean;
}

interface TrayPersistedState {
	hiddenKeys: string[];
	pinnedKeys: string[];
	maxVisible: number;
}

const DEFAULT_TRAY_STATE: TrayPersistedState = {
	hiddenKeys: [],
	pinnedKeys: [],
	maxVisible: 3
};

let persisted = $state<TrayPersistedState>(
	readShellState<TrayPersistedState>('tray_state.json', DEFAULT_TRAY_STATE)
);

function savePersisted(next: TrayPersistedState) {
	persisted = next;
	writeShellState('tray_state.json', next);
}

function stripMnemonic(raw: string): string {
	let out = '';
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === '_' && i + 1 < raw.length) {
			if (raw[i + 1] === '_') {
				out += '_';
				i++;
			}
			// skip single mnemonic underscore
		} else {
			out += raw[i];
		}
	}
	return out;
}

function decodeArgbPixmap(pixmaps: any): any {
	if (!Array.isArray(pixmaps) || pixmaps.length === 0) return null;
	const GdkPixbuf = getGI('GdkPixbuf', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!GdkPixbuf?.Pixbuf?.new_from_bytes || !GLib?.Bytes) return null;

	// Choose the closest icon >= 24px (prefer 32..64px to avoid unnecessary 512px copy if smaller exists)
	let best: [number, number, Uint8Array] | null = null;
	let bestScore = Infinity;
	for (const entry of pixmaps) {
		if (!Array.isArray(entry) || entry.length < 3) continue;
		const w = Number(entry[0]);
		const h = Number(entry[1]);
		const rawBytes = entry[2];
		if (!w || !h || !rawBytes || rawBytes.length < w * h * 4) continue;
		const dim = Math.max(w, h);
		const score = dim >= 24 ? dim - 24 : 1000 + (24 - dim);
		if (score < bestScore) {
			bestScore = score;
			best = [w, h, rawBytes];
		}
	}
	if (!best) return null;

	try {
		const [w, h, src] = best;
		const len = w * h * 4;
		const rgba = new Uint8Array(len);
		// SNI IconPixmap is network byte order ARGB32 -> convert to GdkPixbuf RGBA32
		for (let i = 0; i < len; i += 4) {
			rgba[i] = src[i + 1]; // R
			rgba[i + 1] = src[i + 2]; // G
			rgba[i + 2] = src[i + 3]; // B
			rgba[i + 3] = src[i]; // A
		}
		const bytes = new GLib.Bytes(rgba);
		const pb = GdkPixbuf.Pixbuf.new_from_bytes(
			bytes,
			GdkPixbuf.Colorspace?.RGB ?? 0,
			true,
			8,
			w,
			h,
			w * 4
		);
		if (!pb) return null;
		// Downscale giant 512×512 icons immediately so drawing is instant and low-memory
		if (w > 48 || h > 48) {
			const scale = 36 / Math.max(w, h);
			const tw = Math.max(1, Math.round(w * scale));
			const th = Math.max(1, Math.round(h * scale));
			return pb.scale_simple(tw, th, GdkPixbuf.InterpType?.BILINEAR ?? 2) ?? pb;
		}
		return pb;
	} catch {
		return null;
	}
}

function findIconInThemePath(themePath: string, iconName: string): string | null {
	if (!themePath || !iconName) return null;
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;
	const exts = ['', '.svg', '.png'];
	for (const ext of exts) {
		const direct = `${themePath}/${iconName}${ext}`;
		if (GLib.file_test(direct, GLib.FileTest.IS_REGULAR)) return direct;
	}
	return null;
}

function resolveTrayIcon(
	rawIcon: string,
	iconThemePath: string,
	pixmaps: any,
	title: string,
	id: string
): {
	iconName: string | null;
	iconFile: string | null;
	pixbuf: any;
	fallbackMatIcon: string;
} {
	const GLib = getGI('GLib', '2.0');
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');

	// 1. Direct file path (e.g. /usr/lib/.../nobara-updater.svg)
	if (rawIcon && rawIcon.startsWith('/') && GLib?.file_test?.(rawIcon, GLib.FileTest.EXISTS)) {
		return { iconName: null, iconFile: rawIcon, pixbuf: null, fallbackMatIcon: 'apps' };
	}

	// 2. IconThemePath + IconName
	const themedFile = findIconInThemePath(iconThemePath, rawIcon);
	if (themedFile) {
		return { iconName: null, iconFile: themedFile, pixbuf: null, fallbackMatIcon: 'apps' };
	}

	// 3. Raw SNI IconPixmap (Electron, Antigravity, whisrs, Vicinae, Discord, etc.)
	const pb = decodeArgbPixmap(pixmaps);
	if (pb) {
		return { iconName: null, iconFile: null, pixbuf: pb, fallbackMatIcon: 'apps' };
	}

	// 4. Named icon in active Gtk.IconTheme
	if (rawIcon && Gtk && Gdk) {
		const display = Gdk.Display.get_default();
		const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
		if (theme?.has_icon(rawIcon)) {
			return { iconName: rawIcon, iconFile: null, pixbuf: null, fallbackMatIcon: 'apps' };
		}
	}

	// 5. Smart Material Symbols fallback
	const hint = `${title} ${id}`.toLowerCase();
	if (hint.includes('whisr') || hint.includes('voice') || hint.includes('mic')) {
		return { iconName: null, iconFile: null, pixbuf: null, fallbackMatIcon: 'graphic_eq' };
	}
	if (hint.includes('update') || hint.includes('dnf')) {
		return { iconName: null, iconFile: null, pixbuf: null, fallbackMatIcon: 'system_update' };
	}
	if (hint.includes('vicinae')) {
		return { iconName: null, iconFile: null, pixbuf: null, fallbackMatIcon: 'search' };
	}
	if (hint.includes('antigravity')) {
		return { iconName: null, iconFile: null, pixbuf: null, fallbackMatIcon: 'auto_awesome' };
	}
	return { iconName: null, iconFile: null, pixbuf: null, fallbackMatIcon: 'apps' };
}

function dbusGetProperty(
	busName: string,
	objectPath: string,
	iface: string,
	prop: string
): Promise<any> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio || !GLib) return Promise.resolve(null);

	return new Promise((resolve) => {
		try {
			Gio.DBus.session.call(
				busName,
				objectPath,
				'org.freedesktop.DBus.Properties',
				'Get',
				new GLib.Variant('(ss)', [iface, prop]),
				new GLib.VariantType('(v)'),
				Gio.DBusCallFlags.NONE,
				1500,
				null,
				(conn: any, res: any) => {
					try {
						const reply = conn.call_finish(res);
						const [inner] = reply.deepUnpack();
						resolve(inner?.deepUnpack?.() ?? null);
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

function dbusCallAsync(
	busName: string,
	objectPath: string,
	iface: string,
	method: string,
	params: any,
	timeoutMs = 1800
): Promise<any> {
	const Gio = getGI('Gio', '2.0');
	if (!Gio) return Promise.resolve(null);
	return new Promise((resolve) => {
		try {
			Gio.DBus.session.call(
				busName,
				objectPath,
				iface,
				method,
				params,
				null,
				Gio.DBusCallFlags.NONE,
				timeoutMs,
				null,
				(conn: any, res: any) => {
					try {
						resolve(conn.call_finish(res));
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

function dbusCallFireAndForget(
	busName: string,
	objectPath: string,
	iface: string,
	method: string,
	params: any
): void {
	void dbusCallAsync(busName, objectPath, iface, method, params, 1500);
}

function parseDBusMenuNode(rawVariant: any): DBusMenuEntry | null {
	try {
		const unpacked = typeof rawVariant?.deepUnpack === 'function' ? rawVariant.deepUnpack() : rawVariant;
		if (!Array.isArray(unpacked) || unpacked.length < 3) return null;
		const id = Number(unpacked[0]);
		const propsObj = unpacked[1] ?? {};
		const rawChildren = Array.isArray(unpacked[2]) ? unpacked[2] : [];

		const getProp = (k: string, fallback: any = undefined) => {
			const v = propsObj[k];
			if (v === undefined || v === null) return fallback;
			return typeof v?.deepUnpack === 'function' ? v.deepUnpack() : v;
		};

		const visible = getProp('visible', true) !== false;
		if (!visible) return null;

		const type = String(getProp('type', 'standard') ?? 'standard');
		const isSeparator = type === 'separator';
		const rawLabel = String(getProp('label', '') ?? '');
		const label = stripMnemonic(rawLabel).trim();
		const enabled = getProp('enabled', true) !== false;
		const toggleRaw = String(getProp('toggle-type', '') ?? '');
		const toggleType: 'none' | 'checkmark' | 'radio' =
			toggleRaw === 'checkmark' ? 'checkmark' : toggleRaw === 'radio' ? 'radio' : 'none';
		const toggleState = Number(getProp('toggle-state', -1));
		const iconNameRaw = String(getProp('icon-name', '') ?? '').trim();
		const childrenDisplay = String(getProp('children-display', '') ?? '');

		const children: DBusMenuEntry[] = [];
		for (const ch of rawChildren) {
			const parsed = parseDBusMenuNode(ch);
			if (parsed) children.push(parsed);
		}

		// Filter leading/trailing/consecutive separators cleanly
		const cleanedChildren: DBusMenuEntry[] = [];
		for (const c of children) {
			if (c.isSeparator) {
				if (cleanedChildren.length === 0 || cleanedChildren[cleanedChildren.length - 1].isSeparator) {
					continue;
				}
			}
			cleanedChildren.push(c);
		}
		while (cleanedChildren.length > 0 && cleanedChildren[cleanedChildren.length - 1].isSeparator) {
			cleanedChildren.pop();
		}

		return {
			id,
			label,
			enabled,
			visible,
			isSeparator,
			toggleType,
			toggleState,
			iconName: iconNameRaw || null,
			hasChildren: childrenDisplay === 'submenu' || cleanedChildren.length > 0,
			children: cleanedChildren
		};
	} catch {
		return null;
	}
}

function prettifySniId(sniId: string, busName: string): string {
	if (sniId) {
		const cleaned = sniId
			.replace(/_status_icon_\d+$/i, '')
			.replace(/[-_]+/g, ' ')
			.trim();
		if (cleaned) return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
	}
	return busName.replace(/^:/, '');
}

let trayItems: TrayItem[] = [];
const resolvedCache = new Map<string, TrayItem>();

async function querySingleItem(raw: string): Promise<TrayItem> {
	const slashIdx = raw.indexOf('/');
	const busName = slashIdx === -1 ? raw : raw.slice(0, slashIdx);
	const objectPath = slashIdx === -1 ? '/StatusNotifierItem' : raw.slice(slashIdx);

	const [sniIdRaw, titleRaw, tooltipRaw, iconRaw, themePathRaw, pixmapsRaw, menuRaw, itemIsMenuRaw] =
		await Promise.all([
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'Id'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'Title'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'ToolTip'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'IconName'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'IconThemePath'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'IconPixmap'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'Menu'),
			dbusGetProperty(busName, objectPath, 'org.kde.StatusNotifierItem', 'ItemIsMenu')
		]);

	const sniId = String(sniIdRaw || '').trim();
	const tooltipTitle =
		Array.isArray(tooltipRaw) && typeof tooltipRaw[2] === 'string' ? tooltipRaw[2].trim() : '';
	const tooltipBody =
		Array.isArray(tooltipRaw) && typeof tooltipRaw[3] === 'string' ? tooltipRaw[3].trim() : '';

	const title =
		String(titleRaw || '').trim() || tooltipTitle || prettifySniId(sniId, busName);
	const itemKey = (sniId || title || busName).toLowerCase();
	const menuPath =
		typeof menuRaw === 'string' && menuRaw.startsWith('/') && menuRaw !== '/' ? menuRaw : null;

	const resolvedIcon = resolveTrayIcon(
		String(iconRaw || ''),
		String(themePathRaw || ''),
		pixmapsRaw,
		title,
		sniId || raw
	);

	return {
		id: raw,
		itemKey,
		busName,
		objectPath,
		sniId,
		title,
		tooltipBody,
		...resolvedIcon,
		menuPath,
		itemIsMenu: Boolean(itemIsMenuRaw)
	};
}

const SNW_IFACE_XML = `
<node>
  <interface name="org.kde.StatusNotifierWatcher">
    <method name="RegisterStatusNotifierItem">
      <arg name="service" type="s" direction="in"/>
    </method>
    <method name="RegisterStatusNotifierHost">
      <arg name="service" type="s" direction="in"/>
    </method>
    <property name="RegisteredStatusNotifierItems" type="as" access="read"/>
    <property name="IsStatusNotifierHostRegistered" type="b" access="read"/>
    <property name="ProtocolVersion" type="i" access="read"/>
    <signal name="StatusNotifierItemRegistered">
      <arg name="service" type="s"/>
    </signal>
    <signal name="StatusNotifierItemUnregistered">
      <arg name="service" type="s"/>
    </signal>
    <signal name="StatusNotifierHostRegistered"/>
  </interface>
</node>`;

let ownsWatcher = false;
let localRegisteredItems: string[] = [];
let localWatcherExport: any = null;
let watcherStarted = false;
let onLocalWatcherChanged: (() => void) | null = null;

function ensureStandaloneWatcher() {
	if (watcherStarted) return;
	watcherStarted = true;
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.bus_own_name || !Gio?.DBusExportedObject?.wrapJSObject || !GLib?.Variant) return;

	try {
		const impl = {
			get RegisteredStatusNotifierItems() {
				return [...localRegisteredItems];
			},
			get IsStatusNotifierHostRegistered() {
				return true;
			},
			get ProtocolVersion() {
				return 0;
			},
			RegisterStatusNotifierItemAsync([service]: [string], invocation: any) {
				const sender = String(invocation?.get_sender?.() ?? '');
				const raw = String(service ?? '').trim();
				let itemId = '';
				if (raw.startsWith('/')) {
					itemId = sender ? `${sender}${raw}` : raw;
				} else if (raw.includes('/')) {
					itemId = raw;
				} else if (raw) {
					itemId = `${raw}/StatusNotifierItem`;
				} else if (sender) {
					itemId = `${sender}/StatusNotifierItem`;
				}

				if (itemId && !localRegisteredItems.includes(itemId)) {
					localRegisteredItems = [...localRegisteredItems, itemId];
					try {
						localWatcherExport?.emit_signal?.(
							'StatusNotifierItemRegistered',
							new GLib.Variant('(s)', [itemId])
						);
						localWatcherExport?.emit_property_changed?.(
							'RegisteredStatusNotifierItems',
							new GLib.Variant('as', localRegisteredItems)
						);
					} catch {
						// ignore
					}
					onLocalWatcherChanged?.();
				}
				invocation.return_value(null);
			},
			RegisterStatusNotifierHost(_service: string) {
				try {
					localWatcherExport?.emit_signal?.('StatusNotifierHostRegistered', null);
				} catch {
					// ignore
				}
			}
		};

		Gio.bus_own_name(
			Gio.BusType.SESSION,
			'org.kde.StatusNotifierWatcher',
			Gio.BusNameOwnerFlags.NONE,
			(conn: any) => {
				try {
					localWatcherExport = Gio.DBusExportedObject.wrapJSObject(SNW_IFACE_XML, impl);
					localWatcherExport.export(conn, '/StatusNotifierWatcher');
				} catch {
					localWatcherExport = null;
				}
			},
			() => {
				ownsWatcher = true;
				try {
					localWatcherExport?.emit_signal?.('StatusNotifierHostRegistered', null);
				} catch {
					// ignore
				}
				onLocalWatcherChanged?.();
			},
			() => {
				ownsWatcher = false;
			}
		);

		// Remove tray entries automatically when their owning D-Bus client exits
		Gio.DBus.session?.signal_subscribe?.(
			'org.freedesktop.DBus',
			'org.freedesktop.DBus',
			'NameOwnerChanged',
			'/org/freedesktop/DBus',
			null,
			Gio.DBusSignalFlags.NONE,
			(_c: any, _s: any, _p: any, _i: any, _sig: any, params: any) => {
				if (!ownsWatcher || localRegisteredItems.length === 0) return;
				try {
					const [name, _oldOwner, newOwner] = params.deepUnpack();
					if (newOwner) return;
					const gone = localRegisteredItems.filter((id) => id.startsWith(`${name}/`) || id === name);
					if (gone.length === 0) return;
					localRegisteredItems = localRegisteredItems.filter((id) => !gone.includes(id));
					for (const itemId of gone) {
						try {
							localWatcherExport?.emit_signal?.(
								'StatusNotifierItemUnregistered',
								new GLib.Variant('(s)', [itemId])
							);
						} catch {
							// ignore
						}
					}
					onLocalWatcherChanged?.();
				} catch {
					// ignore
				}
			}
		);
	} catch {
		// ignore
	}
}

async function queryTrayItems(forceRefresh = false): Promise<TrayItem[]> {
	let rawList: any = null;
	if (ownsWatcher) {
		rawList = [...localRegisteredItems];
	} else {
		rawList = await dbusGetProperty(
			'org.kde.StatusNotifierWatcher',
			'/StatusNotifierWatcher',
			'org.kde.StatusNotifierWatcher',
			'RegisteredStatusNotifierItems'
		);
	}

	if (!Array.isArray(rawList) || rawList.length === 0) {
		resolvedCache.clear();
		return [];
	}

	const rawItems = rawList.map(String);
	const currentSet = new Set(rawItems);
	for (const key of resolvedCache.keys()) {
		if (!currentSet.has(key)) resolvedCache.delete(key);
	}

	const resolved = await Promise.all(
		rawItems.map(async (raw): Promise<TrayItem> => {
			if (!forceRefresh) {
				const cached = resolvedCache.get(raw);
				if (cached) return cached;
			}
			const item = await querySingleItem(raw);
			resolvedCache.set(raw, item);
			return item;
		})
	);

	return resolved;
}

const subscribe = createSubscriber((update) => {
	const Gio = getGI('Gio', '2.0');
	let cancelled = false;

	const refresh = (force = false) => {
		queryTrayItems(force)
			.then((next) => {
				if (cancelled) return;
				trayItems = next;
				update();
			})
			.catch(() => {});
	};

	ensureStandaloneWatcher();
	onLocalWatcherChanged = () => refresh(false);
	refresh();

	const subIds: number[] = [];
	if (Gio?.DBus?.session?.signal_subscribe) {
		for (const sig of ['StatusNotifierItemRegistered', 'StatusNotifierItemUnregistered']) {
			try {
				const id = Gio.DBus.session.signal_subscribe(
					'org.kde.StatusNotifierWatcher',
					'org.kde.StatusNotifierWatcher',
					sig,
					'/StatusNotifierWatcher',
					null,
					Gio.DBusSignalFlags.NONE,
					() => refresh(false)
				);
				subIds.push(id);
			} catch {
				// ignore
			}
		}
		// Refresh icons/titles live when any tray app emits NewIcon / NewTitle / NewToolTip
		for (const sig of ['NewIcon', 'NewTitle', 'NewToolTip']) {
			try {
				const id = Gio.DBus.session.signal_subscribe(
					null,
					'org.kde.StatusNotifierItem',
					sig,
					null,
					null,
					Gio.DBusSignalFlags.NONE,
					() => refresh(true)
				);
				subIds.push(id);
			} catch {
				// ignore
			}
		}
	}

	return () => {
		cancelled = true;
		for (const id of subIds) {
			try {
				Gio?.DBus?.session?.signal_unsubscribe?.(id);
			} catch {
				// ignore
			}
		}
	};
});

export class TrayService {
	get items(): TrayItem[] {
		subscribe();
		return trayItems;
	}

	get visibleItems(): TrayItem[] {
		const all = this.items;
		const hiddenSet = new Set(persisted.hiddenKeys);
		const pinnedSet = new Set(persisted.pinnedKeys);
		const nonHidden = all.filter((i) => !hiddenSet.has(i.itemKey));
		const ordered = [
			...nonHidden.filter((i) => pinnedSet.has(i.itemKey)),
			...nonHidden.filter((i) => !pinnedSet.has(i.itemKey))
		];
		const limit = Math.max(1, persisted.maxVisible);
		return ordered.filter((i, idx) => idx < limit || pinnedSet.has(i.itemKey));
	}

	get overflowItems(): TrayItem[] {
		const visIds = new Set(this.visibleItems.map((i) => i.id));
		return this.items.filter((i) => !visIds.has(i.id));
	}

	isManualHidden(item: TrayItem): boolean {
		return persisted.hiddenKeys.includes(item.itemKey);
	}

	isAutoOverflow(item: TrayItem): boolean {
		return !this.isManualHidden(item) && this.overflowItems.some((o) => o.id === item.id);
	}

	hideItem(item: TrayItem) {
		const hiddenKeys = persisted.hiddenKeys.includes(item.itemKey)
			? persisted.hiddenKeys
			: [...persisted.hiddenKeys, item.itemKey];
		const pinnedKeys = persisted.pinnedKeys.filter((k) => k !== item.itemKey);
		savePersisted({ ...persisted, hiddenKeys, pinnedKeys });
	}

	showItem(item: TrayItem) {
		const hiddenKeys = persisted.hiddenKeys.filter((k) => k !== item.itemKey);
		const pinnedKeys = persisted.pinnedKeys.includes(item.itemKey)
			? persisted.pinnedKeys
			: [...persisted.pinnedKeys, item.itemKey];
		savePersisted({ ...persisted, hiddenKeys, pinnedKeys });
	}

	promoteToBar(item: TrayItem) {
		this.showItem(item);
	}

	activate(item: TrayItem) {
		const GLib = getGI('GLib', '2.0');
		if (!GLib) return;
		dbusCallFireAndForget(
			item.busName,
			item.objectPath,
			'org.kde.StatusNotifierItem',
			'Activate',
			new GLib.Variant('(ii)', [0, 0])
		);
	}

	secondaryActivate(item: TrayItem) {
		const GLib = getGI('GLib', '2.0');
		if (!GLib) return;
		dbusCallFireAndForget(
			item.busName,
			item.objectPath,
			'org.kde.StatusNotifierItem',
			'SecondaryActivate',
			new GLib.Variant('(ii)', [0, 0])
		);
	}

	contextMenuFallback(item: TrayItem) {
		const GLib = getGI('GLib', '2.0');
		if (!GLib) return;
		dbusCallFireAndForget(
			item.busName,
			item.objectPath,
			'org.kde.StatusNotifierItem',
			'ContextMenu',
			new GLib.Variant('(ii)', [0, 0])
		);
	}

	async fetchMenu(item: TrayItem, parentId = 0): Promise<DBusMenuEntry[]> {
		const GLib = getGI('GLib', '2.0');
		if (!GLib || !item.menuPath) return [];

		await dbusCallAsync(
			item.busName,
			item.menuPath,
			'com.canonical.dbusmenu',
			'AboutToShow',
			new GLib.Variant('(i)', [parentId]),
			600
		);

		const reply = await dbusCallAsync(
			item.busName,
			item.menuPath,
			'com.canonical.dbusmenu',
			'GetLayout',
			new GLib.Variant('(iias)', [parentId, 3, []]),
			1600
		);
		if (!reply) return [];
		try {
			const [, layout] = reply.deepUnpack();
			const rootNode = parseDBusMenuNode(layout);
			return rootNode?.children ?? [];
		} catch {
			return [];
		}
	}

	activateMenuItem(item: TrayItem, entryId: number) {
		const GLib = getGI('GLib', '2.0');
		if (!GLib || !item.menuPath) return;
		const ts = Math.floor(Date.now() / 1000);
		dbusCallFireAndForget(
			item.busName,
			item.menuPath,
			'com.canonical.dbusmenu',
			'Event',
			new GLib.Variant('(isvu)', [entryId, 'clicked', GLib.Variant.new_string(''), ts])
		);
	}
}

export const tray = new TrayService();
