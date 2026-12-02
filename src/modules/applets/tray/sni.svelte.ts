/**
 * Standalone StatusNotifierWatcher / StatusNotifierItem + `com.canonical.dbusmenu`
 * System Tray Backend (`src/modules/applets/tray/sni.svelte.ts`).
 *
 * - Zero import-time side effects: claims `org.kde.StatusNotifierWatcher` (coexisting cleanly
 *   if another watcher is already active), subscribes to D-Bus signals, and loads visibility
 *   preferences ONLY inside `start()`, cleanly unexporting & unsubscribing everything in `stop()`.
 * - Eliminates the N×8 D-Bus storm: `NewIcon`, `NewTitle`, `NewToolTip`, `NewStatus`, and
 *   `NewAttentionIcon` signals refresh ONLY the emitting tray item (and inspect via `GetAll`
 *   with targeted per-property fallback).
 * - Normalizes volatile PID-suffixed SNI IDs (KDE Plasma lesson) and persists 3-tier
 *   visibility (`'visible' | 'hidden' | 'disabled'`) per normalized app key.
 * - Produces toolkit-independent `TrayIconPixmap` (`rgba` `Uint8Array`) buffers.
 */

import { getGI } from '#gtk';
import {
	callDbusMethod,
	exportDbusService,
	getAllDbusProperties,
	getDbusConnection,
	getDbusProperty,
	packVariant,
	unpackVariant,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from '#gtk/dbus';
import { getStateDir } from '#gtk/storage';
import type { ModuleContext } from '#host';
import type {
	TrayIconPixmap,
	TrayItemInfo,
	TrayItemVisibility,
	TrayMenuEntry,
	TrayService
} from './types.ts';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';

const SNW_BUS = 'org.kde.StatusNotifierWatcher';
const SNW_PATH = '/StatusNotifierWatcher';
const SNW_IFACE = 'org.kde.StatusNotifierWatcher';
const SNI_IFACE = 'org.kde.StatusNotifierItem';
const DBUSMENU_IFACE = 'com.canonical.dbusmenu';

const SNW_SPEC: DbusInterfaceSpec = {
	name: SNW_IFACE,
	methods: [
		{
			name: 'RegisterStatusNotifierItem',
			args: [{ name: 'service', type: 's', direction: 'in' }]
		},
		{
			name: 'RegisterStatusNotifierHost',
			args: [{ name: 'service', type: 's', direction: 'in' }]
		}
	],
	properties: [
		{ name: 'RegisteredStatusNotifierItems', type: 'as', access: 'read' },
		{ name: 'IsStatusNotifierHostRegistered', type: 'b', access: 'read' },
		{ name: 'ProtocolVersion', type: 'i', access: 'read' }
	],
	signals: [
		{ name: 'StatusNotifierItemRegistered', args: [{ name: 'service', type: 's' }] },
		{ name: 'StatusNotifierItemUnregistered', args: [{ name: 'service', type: 's' }] },
		{ name: 'StatusNotifierHostRegistered' }
	]
};

interface InternalTrayRecord {
	id: string;
	normalizedId: string;
	busName: string;
	ownerUniqueName: string;
	objectPath: string;
	sniId: string;
	title: string;
	tooltip: string;
	iconName: string | null;
	iconPixmap: TrayIconPixmap | null;
	menuPath: string | null;
	itemIsMenu: boolean;
	status: string;
}

function stripMnemonic(raw: string): string {
	let out = '';
	for (let i = 0; i < raw.length; i++) {
		if (raw[i] === '_' && i + 1 < raw.length) {
			if (raw[i + 1] === '_') {
				out += '_';
				i++;
			}
		} else {
			out += raw[i];
		}
	}
	return out;
}

/**
 * Normalizes volatile PID / instance-suffixed SNI identifiers into stable application keys
 * (e.g. `chrome_status_icon_1` -> `chrome`, `discord-43122` -> `discord`,
 * `org.kde.StatusNotifierItem-9812-1` -> derived from title).
 */
function normalizeSniId(sniId: string, title: string, busName: string): string {
	let raw = sniId.trim();

	// Generic KDE/AppIndicator PID-based IDs carry no stable app name; fall back to title
	if (!raw || /^org\.kde\.StatusNotifierItem-\d+(?:-\d+)?$/i.test(raw) || /^sni[-_]\d+$/i.test(raw)) {
		raw = title.trim() || busName.replace(/^:/, '');
	}

	let cleaned = raw
		.replace(/^org\.kde\.StatusNotifierItem\./i, '')
		.replace(/_status_icon_\d+$/i, '')
		.replace(/[-_:]status[-_]?icon[-_]?\d*$/i, '')
		.replace(/[-_:]pid[-_]?\d+$/i, '')
		.replace(/[-_:]\d+(?:[-_]\d+)?$/g, '')
		.replace(/[^A-Za-z0-9._-]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.toLowerCase();

	if (!cleaned) {
		cleaned = (title.trim() || busName.replace(/^:/, '') || 'tray-item')
			.toLowerCase()
			.replace(/[^a-z0-9._-]+/g, '-')
			.replace(/^-+|-+$/g, '');
	}
	return cleaned || 'tray-item';
}

function prettifyTitle(sniId: string, busName: string): string {
	if (sniId) {
		const cleaned = sniId
			.replace(/_status_icon_\d+$/i, '')
			.replace(/[-_:]\d+(?:[-_]\d+)?$/g, '')
			.replace(/[-_]+/g, ' ')
			.trim();
		if (cleaned) return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
	}
	return busName.replace(/^:/, '');
}

function decodeSniPixmapToRgba(pixmaps: unknown): TrayIconPixmap | null {
	if (!Array.isArray(pixmaps) || pixmaps.length === 0) return null;

	// Select closest icon >= 24px (prefer 32..64px to avoid copying huge 512px buffers unnecessarily)
	let best: { width: number; height: number; raw: Uint8Array } | null = null;
	let bestScore = Infinity;

	for (const entry of pixmaps) {
		if (!Array.isArray(entry) || entry.length < 3) continue;
		const w = Number(entry[0]);
		const h = Number(entry[1]);
		const rawBytes = entry[2];
		if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0 || w > 1024 || h > 1024) continue;
		const bytes =
			rawBytes instanceof Uint8Array
				? rawBytes
				: Array.isArray(rawBytes)
					? Uint8Array.from(rawBytes as number[])
					: null;
		if (!bytes || bytes.byteLength < w * h * 4) continue;

		const dim = Math.max(w, h);
		const score = dim >= 24 ? dim - 24 : 1000 + (24 - dim);
		if (score < bestScore) {
			bestScore = score;
			best = { width: w, height: h, raw: bytes };
		}
	}

	if (!best) return null;

	const len = best.width * best.height * 4;
	const rgba = new Uint8Array(len);
	// SNI IconPixmap is network byte order (big-endian) ARGB32 -> host RGBA32
	for (let i = 0; i < len; i += 4) {
		rgba[i] = best.raw[i + 1]; // R
		rgba[i + 1] = best.raw[i + 2]; // G
		rgba[i + 2] = best.raw[i + 3]; // B
		rgba[i + 3] = best.raw[i]; // A
	}

	return {
		width: best.width,
		height: best.height,
		format: 'rgba',
		data: rgba
	};
}

function findIconInThemePath(themePath: string, iconName: string): string | null {
	if (!themePath || !iconName) return null;
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;
	for (const ext of ['', '.svg', '.png']) {
		const candidate = `${themePath}/${iconName}${ext}`;
		if (GLib.file_test(candidate, GLib.FileTest.IS_REGULAR)) return candidate;
	}
	return null;
}

function resolveIconPair(
	rawIconName: string,
	iconThemePath: string,
	rawPixmaps: unknown
): { iconName: string | null; iconPixmap: TrayIconPixmap | null } {
	const GLib = getGI('GLib', '2.0');
	const trimmed = rawIconName.trim();

	// 1. Direct file path
	if (trimmed.startsWith('/') && GLib?.file_test?.(trimmed, GLib.FileTest.IS_REGULAR)) {
		return { iconName: trimmed, iconPixmap: null };
	}

	// 2. IconThemePath + IconName
	const themed = findIconInThemePath(iconThemePath.trim(), trimmed);
	if (themed) {
		return { iconName: themed, iconPixmap: null };
	}

	// 3. Raw SNI IconPixmap (Electron, Discord, Steam, etc.)
	const pixmap = decodeSniPixmapToRgba(rawPixmaps);
	if (pixmap && !trimmed) {
		return { iconName: null, iconPixmap: pixmap };
	}

	// 4. Named icon (preserve pixmap alongside if theme might not carry it)
	return {
		iconName: trimmed || null,
		iconPixmap: pixmap
	};
}

function parseTooltipText(rawTooltip: unknown): { title: string; body: string } {
	if (!Array.isArray(rawTooltip)) return { title: '', body: '' };
	const title = typeof rawTooltip[2] === 'string' ? rawTooltip[2].trim() : '';
	const body = typeof rawTooltip[3] === 'string' ? rawTooltip[3].trim() : '';
	return { title, body };
}

function parseDBusMenuNode(rawNode: unknown): TrayMenuEntry | null {
	try {
		const unpacked = unpackVariant(rawNode);
		if (!Array.isArray(unpacked) || unpacked.length < 3) return null;
		const id = Number(unpacked[0]);
		const props = (unpacked[1] && typeof unpacked[1] === 'object' ? unpacked[1] : {}) as Record<
			string,
			any
		>;
		const rawChildren = Array.isArray(unpacked[2]) ? unpacked[2] : [];

		const visible = props.visible !== false;
		if (!visible) return null;

		const type = String(props.type ?? 'standard');
		const isSeparator = type === 'separator';
		const label = stripMnemonic(String(props.label ?? '')).trim();
		const enabled = props.enabled !== false;
		const toggleRaw = String(props['toggle-type'] ?? '');
		const toggleType: 'none' | 'checkmark' | 'radio' =
			toggleRaw === 'checkmark' ? 'checkmark' : toggleRaw === 'radio' ? 'radio' : 'none';
		const toggleState = Number(props['toggle-state'] ?? -1);
		const iconNameRaw = String(props['icon-name'] ?? '').trim();

		const rawParsedChildren: TrayMenuEntry[] = [];
		for (const ch of rawChildren) {
			const parsed = parseDBusMenuNode(ch);
			if (parsed) rawParsedChildren.push(parsed);
		}

		// Clean leading, trailing, and consecutive separators
		const children: TrayMenuEntry[] = [];
		for (const ch of rawParsedChildren) {
			if (ch.isSeparator) {
				if (children.length === 0 || children[children.length - 1].isSeparator) continue;
			}
			children.push(ch);
		}
		while (children.length > 0 && children[children.length - 1].isSeparator) {
			children.pop();
		}

		return {
			id,
			label,
			enabled,
			visible,
			isSeparator,
			toggleType,
			toggleState: Number.isFinite(toggleState) ? toggleState : -1,
			iconName: iconNameRaw || null,
			children
		};
	} catch {
		return null;
	}
}

function splitSniServiceId(raw: string): { busName: string; objectPath: string } {
	const slashIdx = raw.indexOf('/');
	if (slashIdx === -1) {
		return { busName: raw, objectPath: '/StatusNotifierItem' };
	}
	return {
		busName: raw.slice(0, slashIdx),
		objectPath: raw.slice(slashIdx) || '/StatusNotifierItem'
	};
}

function readJsonAsync<T>(filePath: string): Promise<T | null> {
	const Gio = getGI('Gio', '2.0');
	if (!Gio?.File) return Promise.resolve(null);
	return new Promise((resolve) => {
		try {
			const file = Gio.File.new_for_path(filePath);
			file.load_contents_async(null, (_f: any, res: any) => {
				try {
					const [ok, bytes] = file.load_contents_finish(res);
					if (!ok || !bytes) {
						resolve(null);
						return;
					}
					resolve(JSON.parse(new TextDecoder('utf-8').decode(bytes)) as T);
				} catch {
					resolve(null);
				}
			});
		} catch {
			resolve(null);
		}
	});
}

function writeJsonAsync(filePath: string, payload: unknown): Promise<void> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File || !GLib) return Promise.resolve();
	return new Promise((resolve) => {
		try {
			const slash = filePath.lastIndexOf('/');
			if (slash > 0) GLib.mkdir_with_parents?.(filePath.slice(0, slash), 0o755);
			const file = Gio.File.new_for_path(filePath);
			const encoded = new TextEncoder().encode(JSON.stringify(payload, null, 2) + '\n');
			file.replace_contents_async(
				encoded,
				null,
				false,
				Gio.FileCreateFlags?.REPLACE_DESTINATION ?? 2,
				null,
				(_f: any, res: any) => {
					try {
						file.replace_contents_finish(res);
					} catch {
						// ignore
					}
					resolve();
				}
			);
		} catch {
			resolve();
		}
	});
}

class SniTray implements TrayService {
	readonly id = 'sni';
	readonly apiVersion = 1 as const;

	#started = false;
	#ownsWatcher = false;
	#watcherExport: ExportedDbusService | null = null;
	#localRegisteredIds: string[] = [];
	#signalIds: number[] = [];
	#persistTimer: ReturnType<typeof setTimeout> | null = null;
	#visibilityDirty = false;

	#itemMap = new Map<string, InternalTrayRecord>();
	#items = $state.raw<TrayItemInfo[]>([]);
	#visibilityMap = $state.raw<Record<string, TrayItemVisibility>>({});

	constructor(_ctx: ModuleContext<any>) {}

	#getVisibilityPath(): string {
		return `${getStateDir('shell')}/tray_visibility.json`;
	}

	get items(): TrayItemInfo[] {
		return this.#items;
	}

	#rebuildItems(): void {
		const out: TrayItemInfo[] = [];
		for (const rec of this.#itemMap.values()) {
			const vis: TrayItemVisibility = this.#visibilityMap[rec.normalizedId] ?? 'visible';
			out.push({
				id: rec.id,
				normalizedId: rec.normalizedId,
				title: rec.title,
				iconName: rec.iconName,
				iconPixmap: rec.iconPixmap,
				tooltip: rec.tooltip,
				visibility: vis,
				hasMenu: Boolean(rec.menuPath) || rec.itemIsMenu
			});
		}
		out.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
		this.#items = out;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		// Load persisted 3-tier visibility rules asynchronously
		const savedVis = await readJsonAsync<Record<string, TrayItemVisibility>>(this.#getVisibilityPath());
		if (!this.#started) return;
		if (savedVis && typeof savedVis === 'object') {
			const clean: Record<string, TrayItemVisibility> = {};
			for (const [k, v] of Object.entries(savedVis)) {
				if (v === 'visible' || v === 'hidden' || v === 'disabled') {
					clean[k] = v;
				}
			}
			this.#visibilityMap = clean;
		}

		const conn = getDbusConnection('session');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) return;

		const flags = Gio.DBusSignalFlags?.NONE ?? 0;

		this.#startStandaloneWatcher();

		// Clean up local watcher items when their owning D-Bus client exits
		this.#signalIds.push(
			conn.signal_subscribe(
				DBUS_NAME,
				DBUS_NAME,
				'NameOwnerChanged',
				DBUS_PATH,
				null,
				flags,
				(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
					if (!this.#started) return;
					const unpacked = unpackVariant(params);
					if (!Array.isArray(unpacked) || unpacked.length < 3) return;
					const [name, _oldOwner, newOwner] = unpacked;
					if (newOwner || typeof name !== 'string') return;

					// Remove vanished clients from local watcher
					if (this.#ownsWatcher && this.#localRegisteredIds.length > 0) {
						const gone = this.#localRegisteredIds.filter(
							(id) => id.startsWith(`${name}/`) || id === name
						);
						if (gone.length > 0) {
							this.#localRegisteredIds = this.#localRegisteredIds.filter((id) => !gone.includes(id));
							for (const itemId of gone) {
								this.#itemMap.delete(itemId);
								try {
									this.#watcherExport?.emitSignal('StatusNotifierItemUnregistered', '(s)', [itemId]);
								} catch {
									// ignore
								}
							}
							this.#rebuildItems();
							return;
						}
					}

					// Also prune any cached item whose unique owner exited
					let removedAny = false;
					for (const [itemId, rec] of [...this.#itemMap.entries()]) {
						if (rec.busName === name || rec.ownerUniqueName === name) {
							this.#itemMap.delete(itemId);
							removedAny = true;
						}
					}
					if (removedAny) this.#rebuildItems();
				}
			)
		);

		// Watch external watcher registration/unregistration signals
		this.#signalIds.push(
			conn.signal_subscribe(
				SNW_BUS,
				SNW_IFACE,
				'StatusNotifierItemRegistered',
				SNW_PATH,
				null,
				flags,
				(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
					if (!this.#started) return;
					const unpacked = unpackVariant(params);
					const serviceId = String(Array.isArray(unpacked) ? unpacked[0] : unpacked ?? '').trim();
					if (serviceId) {
						void this.#refreshSingleItem(serviceId);
					}
				}
			)
		);

		this.#signalIds.push(
			conn.signal_subscribe(
				SNW_BUS,
				SNW_IFACE,
				'StatusNotifierItemUnregistered',
				SNW_PATH,
				null,
				flags,
				(_c: any, _s: string, _p: string, _i: string, _sig: string, params: any) => {
					if (!this.#started) return;
					const unpacked = unpackVariant(params);
					const serviceId = String(Array.isArray(unpacked) ? unpacked[0] : unpacked ?? '').trim();
					if (serviceId && this.#itemMap.delete(serviceId)) {
						this.#rebuildItems();
					}
				}
			)
		);

		// Targeted single-item updates ONLY (eliminates N×8 D-Bus storm!)
		for (const sig of ['NewIcon', 'NewAttentionIcon', 'NewTitle', 'NewToolTip', 'NewStatus']) {
			this.#signalIds.push(
				conn.signal_subscribe(
					null,
					SNI_IFACE,
					sig,
					null,
					null,
					flags,
					(_c: any, sender: string, objPath: string) => {
						if (!this.#started) return;
						const targetId = this.#resolveItemIdForSignal(sender, objPath);
						if (targetId) {
							void this.#refreshSingleItem(targetId, sig);
						}
					}
				)
			);
		}

		await this.#syncInitialItems();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		if (this.#persistTimer !== null) {
			clearTimeout(this.#persistTimer);
			this.#persistTimer = null;
		}
		if (this.#visibilityDirty) {
			this.#visibilityDirty = false;
			void writeJsonAsync(this.#getVisibilityPath(), this.#visibilityMap);
		}

		if (this.#watcherExport) {
			try {
				this.#watcherExport.unexport();
			} catch {
				// ignore
			}
			this.#watcherExport = null;
		}
		this.#ownsWatcher = false;
		this.#localRegisteredIds = [];

		const conn = getDbusConnection('session');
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
		this.#itemMap.clear();
		this.#items = [];
	}

	#startStandaloneWatcher(): void {
		const self = this;
		const impl = {
			get RegisteredStatusNotifierItems(): string[] {
				return [...self.#localRegisteredIds];
			},
			get IsStatusNotifierHostRegistered(): boolean {
				return true;
			},
			get ProtocolVersion(): number {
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

				if (itemId && !self.#localRegisteredIds.includes(itemId)) {
					self.#localRegisteredIds = [...self.#localRegisteredIds, itemId];
					try {
						self.#watcherExport?.emitSignal('StatusNotifierItemRegistered', '(s)', [itemId]);
						self.#watcherExport?.notifyPropertiesChanged({
							RegisteredStatusNotifierItems: {
								signature: 'as',
								value: self.#localRegisteredIds
							}
						});
					} catch {
						// ignore
					}
					void self.#refreshSingleItem(itemId);
				}
				try {
					invocation.return_value(null);
				} catch {
					// ignore
				}
			},
			RegisterStatusNotifierHost(_service: string) {
				try {
					self.#watcherExport?.emitSignal('StatusNotifierHostRegistered');
				} catch {
					// ignore
				}
			}
		};

		try {
			this.#watcherExport = exportDbusService({
				bus: 'session',
				ownName: SNW_BUS,
				replace: false,
				path: SNW_PATH,
				interfaceSpec: SNW_SPEC,
				implementation: impl,
				onNameAcquired: () => {
					this.#ownsWatcher = true;
					try {
						this.#watcherExport?.emitSignal('StatusNotifierHostRegistered');
					} catch {
						// ignore
					}
				},
				onNameLost: () => {
					this.#ownsWatcher = false;
					// External StatusNotifierWatcher owns the bus name: unexport our copy and act as host client
					if (this.#watcherExport) {
						this.#watcherExport.unexport();
						this.#watcherExport = null;
					}
					void this.#registerAsHostClient();
				}
			});
		} catch {
			// Session bus unavailable
		}
	}

	async #registerAsHostClient(): Promise<void> {
		if (!this.#started) return;
		try {
			const hostName = `org.kde.StatusNotifierHost-shell-${Date.now()}`;
			await callDbusMethod({
				bus: 'session',
				name: SNW_BUS,
				path: SNW_PATH,
				iface: SNW_IFACE,
				method: 'RegisterStatusNotifierHost',
				signature: '(s)',
				args: [hostName],
				timeoutMs: 1500
			});
		} catch {
			// ignore
		}
		await this.#syncInitialItems();
	}

	async #syncInitialItems(): Promise<void> {
		if (!this.#started) return;
		let rawList: string[] = [];
		if (this.#ownsWatcher) {
			rawList = [...this.#localRegisteredIds];
		} else {
			try {
				const res = await getDbusProperty<string[]>(
					{ bus: 'session', name: SNW_BUS, path: SNW_PATH, iface: SNW_IFACE },
					'RegisteredStatusNotifierItems'
				);
				if (Array.isArray(res)) rawList = res.map(String);
			} catch {
				// No external watcher active
			}
		}

		const validSet = new Set(rawList);
		for (const key of this.#itemMap.keys()) {
			if (!validSet.has(key)) this.#itemMap.delete(key);
		}
		await Promise.all(rawList.map((id) => this.#refreshSingleItem(id)));
		if (this.#started) this.#rebuildItems();
	}

	#resolveItemIdForSignal(sender: string, objPath: string): string | null {
		// Exact match on busName/objectPath or unique owner name + objectPath
		for (const rec of this.#itemMap.values()) {
			if ((rec.busName === sender || rec.ownerUniqueName === sender) && rec.objectPath === objPath) {
				return rec.id;
			}
		}
		for (const rec of this.#itemMap.values()) {
			if (rec.busName === sender || rec.ownerUniqueName === sender) {
				return rec.id;
			}
		}
		return null;
	}

	async #getPropSafe<T = any>(busName: string, objectPath: string, prop: string): Promise<T | null> {
		try {
			return await getDbusProperty<T>(
				{ bus: 'session', name: busName, path: objectPath, iface: SNI_IFACE },
				prop
			);
		} catch {
			return null;
		}
	}

	async #refreshSingleItem(rawId: string, signalHint?: string): Promise<void> {
		if (!this.#started || !rawId) return;
		const existing = this.#itemMap.get(rawId);
		const { busName, objectPath } = splitSniServiceId(rawId);

		// Fast path: targeted property-only update when handling a live signal on a known item!
		if (existing && signalHint) {
			try {
				const updated: InternalTrayRecord = { ...existing };
				if (signalHint === 'NewIcon' || signalHint === 'NewAttentionIcon') {
					const [iconRaw, themeRaw, pixmapsRaw] = await Promise.all([
						this.#getPropSafe<string>(busName, objectPath, 'IconName'),
						this.#getPropSafe<string>(busName, objectPath, 'IconThemePath'),
						this.#getPropSafe<any>(busName, objectPath, 'IconPixmap')
					]);
					if (!this.#started) return;
					const resolved = resolveIconPair(
						String(iconRaw ?? ''),
						String(themeRaw ?? ''),
						pixmapsRaw
					);
					updated.iconName = resolved.iconName;
					updated.iconPixmap = resolved.iconPixmap;
				} else if (signalHint === 'NewTitle') {
					const titleRaw = await this.#getPropSafe<string>(busName, objectPath, 'Title');
					if (!this.#started) return;
					const nextTitle = String(titleRaw ?? '').trim();
					if (nextTitle) updated.title = nextTitle;
				} else if (signalHint === 'NewToolTip') {
					const tipRaw = await this.#getPropSafe<any>(busName, objectPath, 'ToolTip');
					if (!this.#started) return;
					const tip = parseTooltipText(tipRaw);
					updated.tooltip = [tip.title, tip.body].filter(Boolean).join(' — ');
				} else if (signalHint === 'NewStatus') {
					const statusRaw = await this.#getPropSafe<string>(busName, objectPath, 'Status');
					if (!this.#started) return;
					updated.status = String(statusRaw ?? 'Active');
				}
				this.#itemMap.set(rawId, updated);
				this.#rebuildItems();
				return;
			} catch {
				// Fall through to full single-item query
			}
		}

		// Full inspection for THIS SINGLE item (prefer 1 GetAll call; fallback to individual Get)
		try {
			let props: Record<string, any> | null = null;
			try {
				props = await getAllDbusProperties({
					bus: 'session',
					name: busName,
					path: objectPath,
					iface: SNI_IFACE
				});
			} catch {
				props = null;
			}

			if (!props || Object.keys(props).length === 0) {
				const [idV, titleV, tipV, iconV, themeV, pixV, menuV, isMenuV, statusV] = await Promise.all([
					this.#getPropSafe(busName, objectPath, 'Id'),
					this.#getPropSafe(busName, objectPath, 'Title'),
					this.#getPropSafe(busName, objectPath, 'ToolTip'),
					this.#getPropSafe(busName, objectPath, 'IconName'),
					this.#getPropSafe(busName, objectPath, 'IconThemePath'),
					this.#getPropSafe(busName, objectPath, 'IconPixmap'),
					this.#getPropSafe(busName, objectPath, 'Menu'),
					this.#getPropSafe(busName, objectPath, 'ItemIsMenu'),
					this.#getPropSafe(busName, objectPath, 'Status')
				]);
				props = {
					Id: idV,
					Title: titleV,
					ToolTip: tipV,
					IconName: iconV,
					IconThemePath: themeV,
					IconPixmap: pixV,
					Menu: menuV,
					ItemIsMenu: isMenuV,
					Status: statusV
				};
			}
			if (!this.#started) return;

			let ownerUniqueName = existing?.ownerUniqueName ?? '';
			if (!ownerUniqueName) {
				if (busName.startsWith(':')) {
					ownerUniqueName = busName;
				} else {
					ownerUniqueName = await callDbusMethod<string>({
						bus: 'session',
						name: DBUS_NAME,
						path: DBUS_PATH,
						iface: DBUS_NAME,
						method: 'GetNameOwner',
						signature: '(s)',
						args: [busName],
						timeoutMs: 1200
					}).catch(() => '');
				}
			}

			const sniId = String(props.Id ?? '').trim();
			const tip = parseTooltipText(props.ToolTip);
			const title = String(props.Title ?? '').trim() || tip.title || prettifyTitle(sniId, busName);
			const tooltip = [tip.title, tip.body].filter(Boolean).join(' — ');
			const normalizedId = normalizeSniId(sniId, title, busName);
			const menuRaw = props.Menu;
			const menuPath =
				typeof menuRaw === 'string' && menuRaw.startsWith('/') && menuRaw !== '/' ? menuRaw : null;
			const resolvedIcon = resolveIconPair(
				String(props.IconName ?? ''),
				String(props.IconThemePath ?? ''),
				props.IconPixmap
			);

			this.#itemMap.set(rawId, {
				id: rawId,
				normalizedId,
				busName,
				ownerUniqueName,
				objectPath,
				sniId,
				title,
				tooltip,
				iconName: resolvedIcon.iconName,
				iconPixmap: resolvedIcon.iconPixmap,
				menuPath,
				itemIsMenu: Boolean(props.ItemIsMenu),
				status: String(props.Status ?? 'Active')
			});
			this.#rebuildItems();
		} catch {
			// Item disappeared mid-query
		}
	}

	async activate(id: string, x: number, y: number): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;
		await callDbusMethod({
			bus: 'session',
			name: rec.busName,
			path: rec.objectPath,
			iface: SNI_IFACE,
			method: 'Activate',
			signature: '(ii)',
			args: [Math.round(x), Math.round(y)],
			timeoutMs: 2000
		}).catch(() => {});
	}

	async secondaryActivate(id: string, x = 0, y = 0): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;
		await callDbusMethod({
			bus: 'session',
			name: rec.busName,
			path: rec.objectPath,
			iface: SNI_IFACE,
			method: 'SecondaryActivate',
			signature: '(ii)',
			args: [Math.round(x), Math.round(y)],
			timeoutMs: 2000
		}).catch(() => {});
	}

	async scroll(
		id: string,
		delta: number,
		orientation: 'horizontal' | 'vertical' = 'vertical'
	): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;
		const roundedDelta = Math.round(Number(delta));
		if (!Number.isFinite(roundedDelta) || roundedDelta === 0) return;
		const dir = orientation === 'horizontal' ? 'horizontal' : 'vertical';
		await callDbusMethod({
			bus: 'session',
			name: rec.busName,
			path: rec.objectPath,
			iface: SNI_IFACE,
			method: 'Scroll',
			signature: '(is)',
			args: [roundedDelta, dir],
			timeoutMs: 2000
		}).catch(() => {});
	}

	async contextMenu(id: string): Promise<TrayMenuEntry[] | void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;

		if (rec.menuPath) {
			await callDbusMethod({
				bus: 'session',
				name: rec.busName,
				path: rec.menuPath,
				iface: DBUSMENU_IFACE,
				method: 'AboutToShow',
				signature: '(i)',
				args: [0],
				timeoutMs: 800
			}).catch(() => {});

			try {
				const reply = await callDbusMethod<[number, any]>({
					bus: 'session',
					name: rec.busName,
					path: rec.menuPath,
					iface: DBUSMENU_IFACE,
					method: 'GetLayout',
					signature: '(iias)',
					args: [0, 4, []],
					timeoutMs: 2000
				});
				const layoutNode = Array.isArray(reply) ? reply[1] : null;
				const root = parseDBusMenuNode(layoutNode);
				if (root) return root.children;
			} catch {
				// Fall back to native SNI ContextMenu if dbusmenu failed
			}
		}

		await callDbusMethod({
			bus: 'session',
			name: rec.busName,
			path: rec.objectPath,
			iface: SNI_IFACE,
			method: 'ContextMenu',
			signature: '(ii)',
			args: [0, 0],
			timeoutMs: 2000
		}).catch(() => {});
	}

	async invokeMenuItem(id: string, menuItemId: number): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec?.menuPath) return;
		const timestampSec = Math.floor(Date.now() / 1000);
		await callDbusMethod({
			bus: 'session',
			name: rec.busName,
			path: rec.menuPath,
			iface: DBUSMENU_IFACE,
			method: 'Event',
			signature: '(isvu)',
			args: [menuItemId, 'clicked', packVariant('s', ''), timestampSec],
			timeoutMs: 2000
		});
	}

	async setVisibility(normalizedId: string, vis: TrayItemVisibility): Promise<void> {
		const key = normalizedId.trim().toLowerCase();
		if (!key) return;
		this.#visibilityMap = { ...this.#visibilityMap, [key]: vis };
		this.#rebuildItems();

		this.#visibilityDirty = true;
		if (this.#persistTimer !== null) clearTimeout(this.#persistTimer);
		this.#persistTimer = setTimeout(() => {
			this.#persistTimer = null;
			if (!this.#visibilityDirty) return;
			this.#visibilityDirty = false;
			void writeJsonAsync(this.#getVisibilityPath(), this.#visibilityMap);
		}, 300);
	}
}

/** Creates a standalone SNI StatusNotifierWatcher + DBusMenu tray backend bound to `ctx`. */
export function createSniTray(ctx: ModuleContext<any>): TrayService {
	return new SniTray(ctx);
}
