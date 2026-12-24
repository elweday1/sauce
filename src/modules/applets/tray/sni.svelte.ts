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

import {
	createDbusService,
	dbusCallUnpacked,
	exportService,
	extractDict,
	getBusNameOwner,
	getDbusProperty,
	getDbusPropsUnpacked,
	hasDbusBus,
	packVariant,
	subscribeDbusSignal,
	t,
	unpackVariant,
	watchNameOwnerChanged,
	type DbusExportHandle
} from '#sys/dbus';
import { exists, readJson, writeJson } from '#sys/fs';
import { getStateDir } from '#sys/storage';
import { createProviderLifecycle, type ProviderLifecycle } from '#ui/lib/provider-lifecycle.ts';
import type { ModuleContext } from '#host';
import type {
	TrayIconPixmap,
	TrayItemInfo,
	TrayItemVisibility,
	TrayMenuEntry,
	TrayService
} from './types.ts';

const SNW_BUS = 'org.kde.StatusNotifierWatcher';
const SNW_PATH = '/StatusNotifierWatcher';
const SNW_IFACE = 'org.kde.StatusNotifierWatcher';
const SNI_IFACE = 'org.kde.StatusNotifierItem';
const DBUSMENU_IFACE = 'com.canonical.dbusmenu';
const SNI_REFRESH_SIGNALS = new Set([
	'NewIcon',
	'NewAttentionIcon',
	'NewTitle',
	'NewToolTip',
	'NewStatus'
]);
const SNI_ICON_KEYS = [
	'AttentionIconName',
	'AttentionIconPixmap',
	'IconName',
	'IconThemePath',
	'IconPixmap'
] as const;
const SNI_FALLBACK_KEYS = [
	'Id',
	'Title',
	'ToolTip',
	'IconName',
	'IconThemePath',
	'IconPixmap',
	'Menu',
	'ItemIsMenu',
	'Status'
] as const;

const snwSvc = createDbusService('session', SNW_BUS);

const SNW_SCHEMA = {
	methods: {
		RegisterStatusNotifierItem: { args: [t.str] },
		RegisterStatusNotifierHost: { args: [t.str] }
	},
	properties: {
		RegisteredStatusNotifierItems: { type: t.array(t.str) },
		IsStatusNotifierHostRegistered: { type: t.bool },
		ProtocolVersion: { type: t.i32 }
	},
	signals: {
		StatusNotifierItemRegistered: [t.str],
		StatusNotifierItemUnregistered: [t.str],
		StatusNotifierHostRegistered: []
	}
} as const;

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
		if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w > 1024 || h > 1024) continue;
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

async function findIconInThemePath(themePath: string, iconName: string): Promise<string | null> {
	const base = themePath.replace(/\/+$/, '');
	if (!base || !iconName) return null;
	for (const ext of ['', '.svg', '.png']) {
		const candidate = `${base}/${iconName}${ext}`;
		if (await exists(candidate)) return candidate;
	}
	return null;
}

async function resolveIconPair(
	rawIconName: string,
	iconThemePath: string,
	rawPixmaps: unknown
): Promise<{ iconName: string | null; iconPixmap: TrayIconPixmap | null }> {
	const trimmed = rawIconName.trim();

	// 1. Direct file path
	if (trimmed.startsWith('/')) {
		if (await exists(trimmed)) {
			return { iconName: trimmed, iconPixmap: null };
		}
		// Non-existent file path: fall back to raw pixmap if provided
		return {
			iconName: null,
			iconPixmap: decodeSniPixmapToRgba(rawPixmaps)
		};
	}

	// 2. IconThemePath + IconName
	const themed = await findIconInThemePath(iconThemePath.trim(), trimmed);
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

async function resolveEffectiveIcon(
	status: string,
	iconThemePath: string,
	iconName: unknown,
	iconPixmap: unknown,
	attentionIconName?: unknown,
	attentionIconPixmap?: unknown
): Promise<{ iconName: string | null; iconPixmap: TrayIconPixmap | null }> {
	if (status === 'NeedsAttention') {
		const attName = String(attentionIconName ?? '').trim();
		const hasAttPix = Array.isArray(attentionIconPixmap) && attentionIconPixmap.length > 0;
		if (attName || hasAttPix) {
			const attResolved = await resolveIconPair(attName, iconThemePath, attentionIconPixmap);
			if (attResolved.iconName || attResolved.iconPixmap) {
				return attResolved;
			}
		}
	}
	return resolveIconPair(String(iconName ?? ''), iconThemePath, iconPixmap);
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
		const props = extractDict(unpacked[1]);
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

async function readJsonAsync<T>(filePath: string): Promise<T | null> {
	try {
		return await readJson<T>(filePath);
	} catch {
		return null;
	}
}

async function writeJsonAsync(filePath: string, payload: unknown): Promise<void> {
	try {
		await writeJson(filePath, payload, { mkdir: true, atomic: true });
	} catch {
		// ignore
	}
}

class SniTray implements TrayService {
	readonly id = 'sni';
	readonly apiVersion = 1 as const;

	#lifecycle = createProviderLifecycle();
	#runGeneration = 0;
	#ownsWatcher = false;
	#watcherExport: DbusExportHandle<typeof SNW_SCHEMA> | null = null;
	#localRegisteredIds: string[] = [];
	#itemDisposers = new Map<string, ProviderLifecycle>();
	#persistTimer: ReturnType<typeof setTimeout> | null = null;
	#visibilityDirty = false;

	#itemMap = new Map<string, InternalTrayRecord>();
	#itemSeq = new Map<string, number>();
	#pendingSignals = new Map<string, { timer: ReturnType<typeof setTimeout>; signals: Set<string> }>();
	#items = $state.raw<TrayItemInfo[]>([]);
	#visibilityMap = $state.raw<Record<string, TrayItemVisibility>>({});

	constructor(_ctx: ModuleContext<any>) {}

	#getVisibilityPath(): string {
		return `${getStateDir('shell')}/tray_visibility.json`;
	}

	get items(): TrayItemInfo[] {
		return this.#items;
	}

	#cancelPendingSignal(rawId: string): void {
		const pending = this.#pendingSignals.get(rawId);
		if (pending) {
			clearTimeout(pending.timer);
			this.#pendingSignals.delete(rawId);
		}
	}

	#bumpItemSeq(rawId: string): number {
		const next = (this.#itemSeq.get(rawId) ?? 0) + 1;
		this.#itemSeq.set(rawId, next);
		return next;
	}

	#invalidateItem(rawId: string): void {
		this.#cancelPendingSignal(rawId);
		this.#detachItemSignals(rawId);
		this.#bumpItemSeq(rawId);
	}

	#detachItemSignals(rawId: string): void {
		const bag = this.#itemDisposers.get(rawId);
		if (!bag) return;
		this.#itemDisposers.delete(rawId);
		bag.stop();
	}

	#ensureItemSignals(rawId: string, busName: string, objectPath: string, gen: number): void {
		if (
			!this.#lifecycle.alive ||
			this.#runGeneration !== gen ||
			!rawId ||
			!busName ||
			this.#itemDisposers.has(rawId)
		) {
			return;
		}

		const bag = createProviderLifecycle();
		bag.start();
		// Watch NameOwnerChanged strictly for this tracked item's bus name (eliminates session-wide NameOwnerChanged churn)
		bag.track(
			watchNameOwnerChanged(
				'session',
				(name, _oldOwner, newOwner) => {
					if (this.#lifecycle.alive && this.#runGeneration === gen && !newOwner) {
						this.#handleOwnerVanished(name);
					}
				},
				busName
			)
		);
		// Watch SNI item signals strictly scoped to this tracked item's sender & object path
		bag.track(
			subscribeDbusSignal(
				'session',
				{
					sender: busName,
					interfaceName: SNI_IFACE,
					member: null,
					objectPath,
					match: (meta) => SNI_REFRESH_SIGNALS.has(meta.member)
				},
				(_unpacked, meta) => {
					if (this.#lifecycle.alive && this.#runGeneration === gen && this.#itemMap.has(rawId)) {
						this.#scheduleSignalRefresh(rawId, meta.member);
					}
				}
			)
		);
		this.#itemDisposers.set(rawId, bag);
	}

	#notifyRegisteredItemsChanged(): void {
		try {
			this.#watcherExport?.propsChanged({
				RegisteredStatusNotifierItems: {
					type: t.array(t.str),
					value: this.#localRegisteredIds
				}
			});
		} catch {
			// ignore
		}
	}

	#handleOwnerVanished(name: string): void {
		let removedAny = false;

		// Remove vanished clients from local watcher (match well-known prefix or owner unique name)
		if (this.#ownsWatcher && this.#localRegisteredIds.length > 0) {
			const gone: string[] = [];
			for (const id of this.#localRegisteredIds) {
				const rec = this.#itemMap.get(id);
				if (
					id.startsWith(`${name}/`) ||
					id === name ||
					rec?.busName === name ||
					rec?.ownerUniqueName === name
				) {
					gone.push(id);
				}
			}
			if (gone.length > 0) {
				const goneSet = new Set(gone);
				this.#localRegisteredIds = this.#localRegisteredIds.filter((id) => !goneSet.has(id));
				for (const itemId of gone) {
					this.#invalidateItem(itemId);
					this.#itemMap.delete(itemId);
					removedAny = true;
					try {
						this.#watcherExport?.emit('StatusNotifierItemUnregistered', itemId);
					} catch {
						// ignore
					}
				}
				this.#notifyRegisteredItemsChanged();
			}
		}

		// Also prune any cached item whose bus or unique owner exited
		for (const [itemId, rec] of [...this.#itemMap.entries()]) {
			if (rec.busName === name || rec.ownerUniqueName === name) {
				this.#invalidateItem(itemId);
				this.#itemMap.delete(itemId);
				removedAny = true;
			}
		}
		if (removedAny) this.#rebuildItems();
	}

	#scheduleSignalRefresh(rawId: string, sig: string): void {
		if (!this.#lifecycle.alive || !rawId) return;
		const existing = this.#pendingSignals.get(rawId);
		if (existing) {
			existing.signals.add(sig);
			return;
		}
		const gen = this.#runGeneration;
		const signals = new Set<string>([sig]);
		const timer = setTimeout(() => {
			this.#pendingSignals.delete(rawId);
			if (!this.#lifecycle.alive || this.#runGeneration !== gen) return;
			const hint = signals.size === 1 ? Array.from(signals)[0] : undefined;
			void this.#refreshSingleItem(rawId, hint);
		}, 24);
		this.#pendingSignals.set(rawId, { timer, signals });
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
				hasMenu: Boolean(rec.menuPath) || rec.itemIsMenu,
				itemIsMenu: rec.itemIsMenu
			});
		}
		out.sort((a, b) => a.title.localeCompare(b.title) || a.id.localeCompare(b.id));
		this.#items = out;
	}

	async start(): Promise<void> {
		if (!this.#lifecycle.start()) return;
		const gen = ++this.#runGeneration;

		// Load persisted 3-tier visibility rules asynchronously
		const savedVis = await readJsonAsync<Record<string, TrayItemVisibility>>(this.#getVisibilityPath());
		if (!this.#lifecycle.alive || this.#runGeneration !== gen) return;
		if (savedVis && typeof savedVis === 'object') {
			const clean: Record<string, TrayItemVisibility> = {};
			for (const [k, v] of Object.entries(savedVis)) {
				if (v === 'visible' || v === 'hidden' || v === 'disabled') {
					clean[k] = v;
				}
			}
			this.#visibilityMap = clean;
		}

		if (!hasDbusBus('session')) return;

		this.#startStandaloneWatcher();

		// Watch external watcher registration/unregistration signals (skip self-emitted duplicates when owning watcher)
		this.#lifecycle.track(
			snwSvc.watchSignal(
				SNW_IFACE,
				'StatusNotifierItemRegistered',
				(unpacked) => {
					if (!this.#lifecycle.alive || this.#runGeneration !== gen || this.#ownsWatcher) return;
					const serviceId = String(Array.isArray(unpacked) ? unpacked[0] : (unpacked ?? '')).trim();
					if (serviceId) void this.#refreshSingleItem(serviceId);
				},
				{ path: SNW_PATH }
			)
		);
		this.#lifecycle.track(
			snwSvc.watchSignal(
				SNW_IFACE,
				'StatusNotifierItemUnregistered',
				(unpacked) => {
					if (!this.#lifecycle.alive || this.#runGeneration !== gen || this.#ownsWatcher) return;
					const serviceId = String(Array.isArray(unpacked) ? unpacked[0] : (unpacked ?? '')).trim();
					if (serviceId) {
						this.#invalidateItem(serviceId);
						if (this.#itemMap.delete(serviceId)) this.#rebuildItems();
					}
				},
				{ path: SNW_PATH }
			)
		);

		await this.#syncInitialItems();
	}

	stop(): void {
		if (!this.#lifecycle.alive) return;
		this.#runGeneration++;

		for (const pending of this.#pendingSignals.values()) clearTimeout(pending.timer);
		this.#pendingSignals.clear();
		this.#itemSeq.clear();

		if (this.#persistTimer !== null) {
			clearTimeout(this.#persistTimer);
			this.#persistTimer = null;
		}
		if (this.#visibilityDirty) {
			this.#visibilityDirty = false;
			void writeJsonAsync(this.#getVisibilityPath(), this.#visibilityMap);
		}

		try {
			this.#watcherExport?.dispose();
		} catch {
			// ignore
		}
		this.#watcherExport = null;
		this.#ownsWatcher = false;
		this.#localRegisteredIds = [];

		for (const bag of this.#itemDisposers.values()) bag.stop();
		this.#itemDisposers.clear();
		this.#lifecycle.stop();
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

				if (itemId) {
					if (!self.#localRegisteredIds.includes(itemId)) {
						self.#localRegisteredIds = [...self.#localRegisteredIds, itemId];
						try {
							self.#watcherExport?.emit('StatusNotifierItemRegistered', itemId);
						} catch {
							// ignore
						}
						self.#notifyRegisteredItemsChanged();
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
					self.#watcherExport?.emit('StatusNotifierHostRegistered');
				} catch {
					// ignore
				}
			}
		};

		try {
			this.#watcherExport = exportService({
				bus: 'session',
				ownName: SNW_BUS,
				replace: false,
				path: SNW_PATH,
				iface: SNW_IFACE,
				schema: SNW_SCHEMA,
				implementation: impl,
				onNameAcquired: () => {
					if (!this.#lifecycle.alive) return;
					this.#ownsWatcher = true;
					try {
						this.#watcherExport?.emit('StatusNotifierHostRegistered');
					} catch {
						// ignore
					}
				},
				onNameLost: () => {
					this.#ownsWatcher = false;
					// External StatusNotifierWatcher owns the bus name: unexport our copy and act as host client
					this.#watcherExport?.dispose();
					this.#watcherExport = null;
					if (this.#lifecycle.alive) void this.#registerAsHostClient();
				}
			});
		} catch {
			// Session bus unavailable
		}
	}

	async #registerAsHostClient(): Promise<void> {
		if (!this.#lifecycle.alive) return;
		const gen = this.#runGeneration;
		try {
			const hostName = `org.kde.StatusNotifierHost-shell-${Date.now()}`;
			await snwSvc.call(SNW_PATH, SNW_IFACE, 'RegisterStatusNotifierHost', '(s)', [hostName], 1500);
		} catch {
			// ignore
		}
		if (!this.#lifecycle.alive || this.#runGeneration !== gen) return;
		await this.#syncInitialItems();
	}

	async #syncInitialItems(): Promise<void> {
		if (!this.#lifecycle.alive) return;
		const gen = this.#runGeneration;
		let rawList: string[] = [];
		if (this.#ownsWatcher) {
			rawList = [...this.#localRegisteredIds];
		} else {
			try {
				const res = await snwSvc.getProp<string[]>(SNW_PATH, SNW_IFACE, 'RegisteredStatusNotifierItems');
				if (Array.isArray(res)) rawList = res.map(String);
			} catch {
				// No external watcher active
			}
		}
		if (!this.#lifecycle.alive || this.#runGeneration !== gen) return;

		const validSet = new Set(rawList);
		for (const key of this.#itemMap.keys()) {
			if (!validSet.has(key)) {
				this.#invalidateItem(key);
				this.#itemMap.delete(key);
			}
		}
		await Promise.all(rawList.map((id) => this.#refreshSingleItem(id, undefined, false)));
		if (this.#lifecycle.alive && this.#runGeneration === gen) this.#rebuildItems();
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

	async #getPropsSafe(
		busName: string,
		objectPath: string,
		keys: readonly string[]
	): Promise<Record<string, any>> {
		const entries = await Promise.all(
			keys.map(async (k) => [k, await this.#getPropSafe(busName, objectPath, k)] as const)
		);
		return Object.fromEntries(entries);
	}

	async #refreshSingleItem(rawId: string, signalHint?: string, rebuild = true): Promise<void> {
		if (!this.#lifecycle.alive || !rawId) return;
		const gen = this.#runGeneration;
		const seq = this.#bumpItemSeq(rawId);
		const isCurrent = () =>
			this.#lifecycle.alive && this.#runGeneration === gen && this.#itemSeq.get(rawId) === seq;
		const existing = this.#itemMap.get(rawId);
		const { busName, objectPath } = splitSniServiceId(rawId);
		this.#ensureItemSignals(rawId, busName, objectPath, gen);

		// Fast path: targeted property-only update when handling a live signal on a known item!
		if (existing && signalHint) {
			try {
				const updated: InternalTrayRecord = { ...existing };
				if (signalHint === 'NewIcon') {
					const p = await this.#getPropsSafe(busName, objectPath, ['IconName', 'IconThemePath', 'IconPixmap']);
					if (!isCurrent()) return;
					const resolved = await resolveIconPair(
						String(p.IconName ?? ''),
						String(p.IconThemePath ?? ''),
						p.IconPixmap
					);
					if (!isCurrent()) return;
					updated.iconName = resolved.iconName;
					updated.iconPixmap = resolved.iconPixmap;
				} else if (signalHint === 'NewAttentionIcon') {
					const p = await this.#getPropsSafe(busName, objectPath, ['Status', ...SNI_ICON_KEYS]);
					if (!isCurrent()) return;
					updated.status = String(p.Status ?? updated.status ?? 'Active');
					const resolved = await resolveEffectiveIcon(
						updated.status,
						String(p.IconThemePath ?? ''),
						p.IconName,
						p.IconPixmap,
						p.AttentionIconName,
						p.AttentionIconPixmap
					);
					if (!isCurrent()) return;
					updated.iconName = resolved.iconName;
					updated.iconPixmap = resolved.iconPixmap;
				} else if (signalHint === 'NewTitle') {
					const titleRaw = await this.#getPropSafe<string>(busName, objectPath, 'Title');
					if (!isCurrent()) return;
					const nextTitle = String(titleRaw ?? '').trim();
					if (nextTitle) updated.title = nextTitle;
				} else if (signalHint === 'NewToolTip') {
					const tipRaw = await this.#getPropSafe<any>(busName, objectPath, 'ToolTip');
					if (!isCurrent()) return;
					const tip = parseTooltipText(tipRaw);
					updated.tooltip = [tip.title, tip.body].filter(Boolean).join(' — ');
				} else if (signalHint === 'NewStatus') {
					const statusRaw = await this.#getPropSafe<string>(busName, objectPath, 'Status');
					if (!isCurrent()) return;
					const nextStatus = String(statusRaw ?? 'Active');
					const attentionChanged = (updated.status === 'NeedsAttention') !== (nextStatus === 'NeedsAttention');
					updated.status = nextStatus;
					if (attentionChanged) {
						const p = await this.#getPropsSafe(busName, objectPath, SNI_ICON_KEYS);
						if (!isCurrent()) return;
						const resolved = await resolveEffectiveIcon(
							nextStatus,
							String(p.IconThemePath ?? ''),
							p.IconName,
							p.IconPixmap,
							p.AttentionIconName,
							p.AttentionIconPixmap
						);
						if (!isCurrent()) return;
						updated.iconName = resolved.iconName;
						updated.iconPixmap = resolved.iconPixmap;
					}
				}
				if (!isCurrent()) return;
				this.#itemMap.set(rawId, updated);
				if (rebuild) this.#rebuildItems();
				return;
			} catch {
				// Fall through to full single-item query
			}
		}

		// Full inspection for THIS SINGLE item (prefer 1 GetAll call; fallback to individual Get)
		try {
			let props = await getDbusPropsUnpacked('session', busName, objectPath, SNI_IFACE).catch(() => null);
			if (!isCurrent()) return;

			if (!props || Object.keys(props).length === 0) {
				props = await this.#getPropsSafe(busName, objectPath, SNI_FALLBACK_KEYS);
			}
			if (!isCurrent()) return;

			let ownerUniqueName = existing?.ownerUniqueName ?? '';
			if (!ownerUniqueName) {
				ownerUniqueName = busName.startsWith(':')
					? busName
					: await getBusNameOwner('session', busName, 1200);
			}
			if (!isCurrent()) return;

			const sniId = String(props.Id ?? '').trim();
			const tip = parseTooltipText(props.ToolTip);
			const title = String(props.Title ?? '').trim() || tip.title || prettifyTitle(sniId, busName);
			const tooltip = [tip.title, tip.body].filter(Boolean).join(' — ');
			const normalizedId = normalizeSniId(sniId, title, busName);
			const menuRaw = props.Menu;
			const menuPath =
				typeof menuRaw === 'string' && menuRaw.startsWith('/') && menuRaw !== '/' ? menuRaw : null;
			const status = String(props.Status ?? 'Active');
			const resolvedIcon = await resolveEffectiveIcon(
				status,
				String(props.IconThemePath ?? ''),
				props.IconName,
				props.IconPixmap,
				props.AttentionIconName,
				props.AttentionIconPixmap
			);
			if (!isCurrent()) return;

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
				status
			});
			if (rebuild) this.#rebuildItems();
		} catch {
			// Item disappeared mid-query
			if (!this.#itemMap.has(rawId)) {
				this.#detachItemSignals(rawId);
			}
		}
	}

	#callItem<T = void>(
		rec: InternalTrayRecord,
		method: string,
		signature: string,
		args: readonly unknown[],
		opts?: { path?: string; iface?: string; timeoutMs?: number }
	): Promise<T> {
		return dbusCallUnpacked<T>(
			'session',
			rec.busName,
			opts?.path ?? rec.objectPath,
			opts?.iface ?? SNI_IFACE,
			method,
			signature,
			args,
			opts?.timeoutMs ?? 2000
		);
	}

	async activate(id: string, x: number, y: number): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;
		await this.#callItem(rec, 'Activate', '(ii)', [Math.round(x), Math.round(y)]).catch(() => {});
	}

	async secondaryActivate(id: string, x = 0, y = 0): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;
		await this.#callItem(rec, 'SecondaryActivate', '(ii)', [Math.round(x), Math.round(y)]).catch(() => {});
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
		await this.#callItem(rec, 'Scroll', '(is)', [roundedDelta, dir]).catch(() => {});
	}

	async contextMenu(id: string): Promise<TrayMenuEntry[] | void> {
		const rec = this.#itemMap.get(id);
		if (!rec) return;

		if (rec.menuPath) {
			const menuOpts = { path: rec.menuPath, iface: DBUSMENU_IFACE };
			await this.#callItem(rec, 'AboutToShow', '(i)', [0], { ...menuOpts, timeoutMs: 800 }).catch(() => {});

			try {
				const reply = await this.#callItem<[number, any]>(rec, 'GetLayout', '(iias)', [0, 4, []], menuOpts);
				const layoutNode = Array.isArray(reply) ? reply[1] : null;
				const root = parseDBusMenuNode(layoutNode);
				if (root) return root.children;
			} catch {
				// Fall back to native SNI ContextMenu if dbusmenu failed
			}
		}

		await this.#callItem(rec, 'ContextMenu', '(ii)', [0, 0]).catch(() => {});
	}

	async invokeMenuItem(id: string, menuItemId: number): Promise<void> {
		const rec = this.#itemMap.get(id);
		if (!rec?.menuPath) return;
		const timestampSec = Math.floor(Date.now() / 1000);
		await this.#callItem(
			rec,
			'Event',
			'(isvu)',
			[menuItemId, 'clicked', packVariant('s', ''), timestampSec],
			{ path: rec.menuPath, iface: DBUSMENU_IFACE }
		).catch(() => {});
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
