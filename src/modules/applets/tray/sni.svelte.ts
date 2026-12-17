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
	callDbusMethod,
	exportDbusService,
	getAllDbusProperties,
	getDbusProperty,
	hasDbusBus,
	packVariant,
	subscribeDbusSignal,
	unpackVariant,
	type DbusInterfaceSpec,
	type ExportedDbusService
} from '#sys/dbus';
import { exists, readJson, writeJson } from '#sys/fs';
import { getStateDir } from '#sys/storage';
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
const SNI_REFRESH_SIGNALS = new Set([
	'NewIcon',
	'NewAttentionIcon',
	'NewTitle',
	'NewToolTip',
	'NewStatus'
]);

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

	#started = false;
	#runGeneration = 0;
	#ownsWatcher = false;
	#watcherExport: ExportedDbusService | null = null;
	#localRegisteredIds: string[] = [];
	#signalUnsubs: Array<() => void> = [];
	#itemSignalUnsubs = new Map<string, Array<() => void>>();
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
		const unsubs = this.#itemSignalUnsubs.get(rawId);
		if (!unsubs) return;
		this.#itemSignalUnsubs.delete(rawId);
		for (const unsub of unsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
	}

	#ensureItemSignals(rawId: string, busName: string, objectPath: string, gen: number): void {
		if (
			!this.#started ||
			this.#runGeneration !== gen ||
			!rawId ||
			!busName ||
			this.#itemSignalUnsubs.has(rawId)
		) {
			return;
		}

		const unsubs: Array<() => void> = [];

		// Watch NameOwnerChanged strictly for this tracked item's bus name (eliminates session-wide NameOwnerChanged churn)
		unsubs.push(
			subscribeDbusSignal(
				'session',
				{
					sender: DBUS_NAME,
					interfaceName: DBUS_NAME,
					member: 'NameOwnerChanged',
					objectPath: DBUS_PATH,
					arg0: busName
				},
				(unpacked) => {
					if (!this.#started || this.#runGeneration !== gen) return;
					if (!Array.isArray(unpacked) || unpacked.length < 3) return;
					const [name, _oldOwner, newOwner] = unpacked;
					if (newOwner || typeof name !== 'string') return;
					this.#handleOwnerVanished(name);
				}
			)
		);

		// Watch SNI item signals strictly scoped to this tracked item's sender & object path
		unsubs.push(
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
					if (!this.#started || this.#runGeneration !== gen) return;
					if (this.#itemMap.has(rawId)) {
						this.#scheduleSignalRefresh(rawId, meta.member);
					}
				}
			)
		);

		this.#itemSignalUnsubs.set(rawId, unsubs);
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
						this.#watcherExport?.emitSignal('StatusNotifierItemUnregistered', '(s)', [itemId]);
					} catch {
						// ignore
					}
				}
				try {
					this.#watcherExport?.notifyPropertiesChanged({
						RegisteredStatusNotifierItems: {
							signature: 'as',
							value: this.#localRegisteredIds
						}
					});
				} catch {
					// ignore
				}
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
		if (!this.#started || !rawId) return;
		const existing = this.#pendingSignals.get(rawId);
		if (existing) {
			existing.signals.add(sig);
			return;
		}
		const gen = this.#runGeneration;
		const signals = new Set<string>([sig]);
		const timer = setTimeout(() => {
			this.#pendingSignals.delete(rawId);
			if (!this.#started || this.#runGeneration !== gen) return;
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
		if (this.#started) return;
		this.#started = true;
		const gen = ++this.#runGeneration;

		// Load persisted 3-tier visibility rules asynchronously
		const savedVis = await readJsonAsync<Record<string, TrayItemVisibility>>(this.#getVisibilityPath());
		if (!this.#started || this.#runGeneration !== gen) return;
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
		this.#signalUnsubs.push(
			subscribeDbusSignal(
				'session',
				{
					sender: SNW_BUS,
					interfaceName: SNW_IFACE,
					member: 'StatusNotifierItemRegistered',
					objectPath: SNW_PATH
				},
				(unpacked) => {
					if (!this.#started || this.#runGeneration !== gen || this.#ownsWatcher) return;
					const serviceId = String(Array.isArray(unpacked) ? unpacked[0] : unpacked ?? '').trim();
					if (serviceId) {
						void this.#refreshSingleItem(serviceId);
					}
				}
			)
		);

		this.#signalUnsubs.push(
			subscribeDbusSignal(
				'session',
				{
					sender: SNW_BUS,
					interfaceName: SNW_IFACE,
					member: 'StatusNotifierItemUnregistered',
					objectPath: SNW_PATH
				},
				(unpacked) => {
					if (!this.#started || this.#runGeneration !== gen || this.#ownsWatcher) return;
					const serviceId = String(Array.isArray(unpacked) ? unpacked[0] : unpacked ?? '').trim();
					if (serviceId) {
						this.#invalidateItem(serviceId);
						if (this.#itemMap.delete(serviceId)) {
							this.#rebuildItems();
						}
					}
				}
			)
		);

		await this.#syncInitialItems();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runGeneration++;

		for (const pending of this.#pendingSignals.values()) {
			clearTimeout(pending.timer);
		}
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

		for (const rawId of [...this.#itemSignalUnsubs.keys()]) {
			this.#detachItemSignals(rawId);
		}

		for (const unsub of this.#signalUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#signalUnsubs = [];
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
					if (!this.#started) return;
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
					if (this.#started) {
						void this.#registerAsHostClient();
					}
				}
			});
		} catch {
			// Session bus unavailable
		}
	}

	async #registerAsHostClient(): Promise<void> {
		if (!this.#started) return;
		const gen = this.#runGeneration;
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
		if (!this.#started || this.#runGeneration !== gen) return;
		await this.#syncInitialItems();
	}

	async #syncInitialItems(): Promise<void> {
		if (!this.#started) return;
		const gen = this.#runGeneration;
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
		if (!this.#started || this.#runGeneration !== gen) return;

		const validSet = new Set(rawList);
		for (const key of this.#itemMap.keys()) {
			if (!validSet.has(key)) {
				this.#invalidateItem(key);
				this.#itemMap.delete(key);
			}
		}
		await Promise.all(rawList.map((id) => this.#refreshSingleItem(id, undefined, false)));
		if (this.#started && this.#runGeneration === gen) this.#rebuildItems();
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

	async #refreshSingleItem(rawId: string, signalHint?: string, rebuild = true): Promise<void> {
		if (!this.#started || !rawId) return;
		const gen = this.#runGeneration;
		const seq = this.#bumpItemSeq(rawId);
		const isCurrent = () =>
			this.#started && this.#runGeneration === gen && this.#itemSeq.get(rawId) === seq;
		const existing = this.#itemMap.get(rawId);
		const { busName, objectPath } = splitSniServiceId(rawId);
		this.#ensureItemSignals(rawId, busName, objectPath, gen);

		// Fast path: targeted property-only update when handling a live signal on a known item!
		if (existing && signalHint) {
			try {
				const updated: InternalTrayRecord = { ...existing };
				if (signalHint === 'NewIcon') {
					const [iconRaw, themeRaw, pixmapsRaw] = await Promise.all([
						this.#getPropSafe<string>(busName, objectPath, 'IconName'),
						this.#getPropSafe<string>(busName, objectPath, 'IconThemePath'),
						this.#getPropSafe<any>(busName, objectPath, 'IconPixmap')
					]);
					if (!isCurrent()) return;
					const resolved = await resolveIconPair(
						String(iconRaw ?? ''),
						String(themeRaw ?? ''),
						pixmapsRaw
					);
					if (!isCurrent()) return;
					updated.iconName = resolved.iconName;
					updated.iconPixmap = resolved.iconPixmap;
				} else if (signalHint === 'NewAttentionIcon') {
					const [statusRaw, attNameRaw, attPixRaw, iconRaw, themeRaw, pixmapsRaw] = await Promise.all([
						this.#getPropSafe<string>(busName, objectPath, 'Status'),
						this.#getPropSafe<string>(busName, objectPath, 'AttentionIconName'),
						this.#getPropSafe<any>(busName, objectPath, 'AttentionIconPixmap'),
						this.#getPropSafe<string>(busName, objectPath, 'IconName'),
						this.#getPropSafe<string>(busName, objectPath, 'IconThemePath'),
						this.#getPropSafe<any>(busName, objectPath, 'IconPixmap')
					]);
					if (!isCurrent()) return;
					updated.status = String(statusRaw ?? updated.status ?? 'Active');
					const resolved = await resolveEffectiveIcon(
						updated.status,
						String(themeRaw ?? ''),
						iconRaw,
						pixmapsRaw,
						attNameRaw,
						attPixRaw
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
					const wasAttention = updated.status === 'NeedsAttention';
					const isAttention = nextStatus === 'NeedsAttention';
					updated.status = nextStatus;
					if (wasAttention !== isAttention) {
						const [attNameRaw, attPixRaw, iconRaw, themeRaw, pixmapsRaw] = await Promise.all([
							this.#getPropSafe<string>(busName, objectPath, 'AttentionIconName'),
							this.#getPropSafe<any>(busName, objectPath, 'AttentionIconPixmap'),
							this.#getPropSafe<string>(busName, objectPath, 'IconName'),
							this.#getPropSafe<string>(busName, objectPath, 'IconThemePath'),
							this.#getPropSafe<any>(busName, objectPath, 'IconPixmap')
						]);
						if (!isCurrent()) return;
						const resolved = await resolveEffectiveIcon(
							nextStatus,
							String(themeRaw ?? ''),
							iconRaw,
							pixmapsRaw,
							attNameRaw,
							attPixRaw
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
			if (!isCurrent()) return;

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
			if (!isCurrent()) return;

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
		}).catch(() => {});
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
