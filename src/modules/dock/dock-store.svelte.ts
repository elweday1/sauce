/**
 * Standalone Pinned + Running App Dock Store (`src/modules/dock/dock-store.svelte.ts`).
 *
 * - Consolidates pinned `.desktop` entries with live `CompositorContract.windows` by normalized `appId`.
 * - Resolves icons, names, and app launches lazily via `#sys/desktop` (`apps`) and `#ui` (`launchDesktopApp`).
 * - Supports click-to-focus, multi-window cycling, launch, new window, close all, and persistent pinning.
 */

import { subscribeDbusSignal } from '#sys/dbus';
import { apps, paths, type DesktopAppInfo } from '#sys/desktop';
import { getStateDir, JsonStore } from '#sys/storage';
import type { ModuleContext } from '#host';
import { launchDesktopApp, resolveWindowDecoration, type WindowDecoration } from '#ui';
import type {
	AudioContract,
	AudioStreamInfo,
	CompositorContract,
	InputModeContract,
	WindowInfo,
	WindowThumbsContract
} from './deps.types.ts';
import {
	addAppToFolderSpec,
	createFolderFromAppSpec,
	createFolderSpec,
	deleteFolderSpec,
	extractStandalonePinIds,
	FOLDER_SLOT_PREFIX,
	insertStandalonePinAt,
	isDockAppFolder,
	makeFolderSlotKey,
	moveAppBetweenFoldersSpec,
	moveAppInsideFolderSpec,
	moveAppOutOfFolderSpec,
	movePinSpec,
	normalizePinSpecs,
	parseFolderSlotKey,
	removeAppFromFolderSpec,
	removePinSpecByKey,
	renameFolderSpec,
	ungroupFolderSpec,
	type DockAppFolder,
	type DockPinSpec
} from './dock-folder-ops.ts';

export {
	FOLDER_SLOT_PREFIX,
	isDockAppFolder,
	makeFolderSlotKey,
	parseFolderSlotKey,
	type DockAppFolder,
	type DockPinSpec
};

export type DockEntryAudioState =
	| {
			readonly source: 'decorator';
			readonly muted: boolean;
			readonly audible: boolean;
			readonly label?: string;
			readonly toggleMute?: () => void | Promise<void>;
	  }
	| {
			readonly source: 'audio';
			readonly muted: boolean;
			readonly audible: boolean;
			readonly stream: AudioStreamInfo;
	  };

export type DockPosition = 'bottom' | 'left' | 'right';
export type DockVisibility = 'always' | 'dodge-windows' | 'auto-hide';

export interface DockDesktopAction {
	readonly id: string;
	readonly name: string;
}

export interface DockConfig {
	position: DockPosition;
	visibility: DockVisibility;
	iconSize: number;
	margin: number;
	dwellMs: number;
	leaveDelayMs: number;
	showSeparator: boolean;
	multiMonitor: boolean;
	showFolderStacks: boolean;
	folderStacks: string[];
	recentsBadgeMode: 'unseen' | '24h' | 'off';
	showTrashStack: boolean;
	pinned: DockPinSpec[];
}

export interface DockFolderAppItem {
	readonly key: string;
	readonly appId: string;
	readonly desktopId: string | null;
	readonly name: string;
	readonly iconName: string;
	readonly gicon: any | null;
	readonly actions: readonly DockDesktopAction[];
}

export type DockPinnedSlot =
	| { readonly kind: 'app'; readonly key: string; readonly entry: DockAppEntry }
	| {
			readonly kind: 'folder';
			readonly key: string;
			readonly id: string;
			readonly name: string;
			readonly apps: readonly DockFolderAppItem[];
	  };

export interface ResolvedDesktopApp {
	desktopId: string;
	key: string;
	name: string;
	iconName: string;
	gicon: any | null;
	appInfo: any | null;
	executable?: string | null;
	actions?: readonly DockDesktopAction[];
}

export interface UnityLauncherState {
	count: number;
	countVisible: boolean;
	progress: number;
	progressVisible: boolean;
	urgent: boolean;
}

export interface DockAppEntry {
	key: string;
	appId: string;
	desktopId: string | null;
	name: string;
	iconName: string;
	gicon: any | null;
	pinned: boolean;
	windows: WindowInfo[];
	runningCount: number;
	indicatorDots: number;
	focused: boolean;
	urgent: boolean;
	badgeCount: number;
	progress: number | null;
	actions: readonly DockDesktopAction[];
}

function readOpt<T>(raw: Record<string, unknown>, camel: string, kebab: string): T | undefined {
	if (camel in raw && raw[camel] !== undefined) return raw[camel] as T;
	if (kebab in raw && raw[kebab] !== undefined) return raw[kebab] as T;
	return undefined;
}

function toStringList(raw: unknown): string[] {
	if (typeof raw === 'string') {
		const clean = raw.trim();
		return clean ? [clean] : [];
	}
	if (Array.isArray(raw)) {
		return raw
			.filter((x): x is string => typeof x === 'string')
			.map((x) => x.trim())
			.filter(Boolean);
	}
	return [];
}

function parseBool(raw: unknown, fallback: boolean): boolean {
	if (typeof raw === 'boolean') return raw;
	if (raw === 'true' || raw === 'on') return true;
	if (raw === 'false' || raw === 'off') return false;
	return fallback;
}

function parseNum(raw: unknown, fallback: number, min: number, max: number): number {
	const n = Number(raw);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(min, Math.min(max, n));
}

const CHROMIUM_PWA_ID_RE =
	/^(chrome|chromium|brave|edge|msedge|vivaldi|opera|helium|arc)-([a-z0-9.-]+)__.*-(default|profile\s+\d+|[^-]+)$/i;

export function normalizeAppKey(rawAppId: string): string {
	const base = rawAppId
		.trim()
		.replace(/\.desktop$/i, '')
		.toLowerCase();
	const m = base.match(CHROMIUM_PWA_ID_RE);
	if (m) {
		return `${m[1]}-${m[2]}__-${m[3]}`;
	}
	return base;
}

function humanizeAppId(rawAppId: string): string {
	const stripped = rawAppId.trim().replace(/\.desktop$/i, '');
	if (!stripped) return 'Application';
	const segments = stripped.split('.');
	const tail = segments[segments.length - 1] || stripped;
	return tail
		.split(/[-_]+/)
		.filter(Boolean)
		.map((s) => s[0].toUpperCase() + s.slice(1))
		.join(' ');
}

function expandFolderPath(rawPath: string): string {
	const trimmed = rawPath.trim().replace(/\/+$/, '');
	if (!trimmed) return '';
	if (trimmed === '~' || trimmed.startsWith('~/')) {
		try {
			const home = paths.home();
			if (home) {
				return trimmed === '~' ? home : `${home}${trimmed.slice(1)}`;
			}
		} catch {
			// ignore
		}
	}
	return trimmed;
}

function parseFolderStacks(raw: Record<string, unknown>): string[] {
	const rawVal = readOpt<unknown>(raw, 'folderStacks', 'folder-stacks');
	const items =
		rawVal === undefined
			? ['~/Downloads', '~/Pictures/Screenshots']
			: typeof rawVal === 'string'
				? rawVal.split(',')
				: toStringList(rawVal);

	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of items) {
		const expanded = expandFolderPath(String(item ?? ''));
		if (!expanded || seen.has(expanded)) continue;
		seen.add(expanded);
		out.push(expanded);
	}
	return out;
}

export function parseDockConfig(rawInput: Record<string, unknown> = {}): DockConfig {
	const raw = rawInput ?? {};
	const pos = raw.position;
	const position: DockPosition =
		pos === 'left' || pos === 'right' || pos === 'bottom' ? pos : 'bottom';
	const vis = raw.visibility;
	const visibility: DockVisibility =
		vis === 'always' || vis === 'dodge-windows' || vis === 'auto-hide' ? vis : 'dodge-windows';

	const pinned = normalizePinSpecs(
		Array.isArray(raw.pinned) ? raw.pinned : toStringList(raw.pinned),
		normalizeAppKey
	);

	return {
		position,
		visibility,
		iconSize: parseNum(readOpt(raw, 'iconSize', 'icon-size'), 38, 24, 72),
		margin: parseNum(raw.margin, 0, 0, 32),
		dwellMs: parseNum(readOpt(raw, 'dwellMs', 'dwell-ms'), 60, 0, 1000),
		leaveDelayMs: parseNum(readOpt(raw, 'leaveDelayMs', 'leave-delay-ms'), 220, 0, 2000),
		showSeparator: parseBool(readOpt(raw, 'showSeparator', 'show-separator'), true),
		multiMonitor: parseBool(readOpt(raw, 'multiMonitor', 'multi-monitor'), false),
		showFolderStacks: parseBool(readOpt(raw, 'showFolderStacks', 'show-folder-stacks'), true),
		folderStacks: parseFolderStacks(raw),
		recentsBadgeMode: (() => {
			const mode = String(readOpt(raw, 'recentsBadgeMode', 'recents-badge-mode') ?? 'unseen')
				.trim()
				.toLowerCase();
			return mode === '24h' || mode === 'off' ? mode : 'unseen';
		})(),
		showTrashStack: parseBool(readOpt(raw, 'showTrashStack', 'show-trash-stack'), true),
		pinned
	};
}

/**
 * Pure consolidation helper merging pinned `.desktop` app IDs and live compositor windows by normalized `appId`.
 */
export function consolidateDockEntries(
	pinnedIds: readonly string[],
	windows: readonly WindowInfo[],
	resolveDesktop: (appId: string) => ResolvedDesktopApp | null,
	unityByKey?: Readonly<Record<string, UnityLauncherState>>,
	resolveDecor?: (win: WindowInfo) => WindowDecoration | null
): DockAppEntry[] {
	const byKey = new Map<string, DockAppEntry>();
	const order: string[] = [];

	const ensureEntry = (rawAppId: string, pinned: boolean): DockAppEntry => {
		const resolved = resolveDesktop(rawAppId);
		const key = resolved?.key || normalizeAppKey(rawAppId);
		const existing = byKey.get(key);
		if (existing) {
			if (pinned) existing.pinned = true;
			return existing;
		}
		const entry: DockAppEntry = {
			key,
			appId: resolved?.desktopId ?? rawAppId,
			desktopId: resolved?.desktopId ?? null,
			name: resolved?.name ?? humanizeAppId(rawAppId),
			iconName: resolved?.iconName ?? 'application-x-executable',
			gicon: resolved?.gicon ?? null,
			pinned,
			windows: [],
			runningCount: 0,
			indicatorDots: 0,
			focused: false,
			urgent: false,
			badgeCount: 0,
			progress: null,
			actions: resolved?.actions ?? []
		};
		byKey.set(key, entry);
		order.push(key);
		return entry;
	};

	for (const pinId of pinnedIds) {
		if (!pinId.trim()) continue;
		ensureEntry(pinId, true);
	}

	for (const win of windows) {
		if (win.parentId != null || win.isPopupLike) continue;
		const rawId = win.appId?.trim();
		if (!rawId) continue;
		const entry = ensureEntry(rawId, false);
		entry.windows.push(win);
		entry.runningCount = entry.windows.length;
		entry.indicatorDots = Math.min(3, entry.runningCount);
		if (win.focused) entry.focused = true;
		if (win.urgent) entry.urgent = true;

		const decor = resolveDecor?.(win) ?? null;
		if (decor) {
			if (typeof decor.badgeCount === 'number' && decor.badgeCount > entry.badgeCount) {
				entry.badgeCount = Math.round(decor.badgeCount);
			}
			if (decor.badgeDot) {
				entry.urgent = true;
			}
		}

		const dynamicIcon = decor?.iconPath?.trim() || null;
		const effectiveIcon = dynamicIcon || win.iconName || null;
		if (effectiveIcon) {
			const isDynamicPng = effectiveIcon.startsWith('/');
			const hasDecoratorIcon = Boolean(dynamicIcon);
			if (
				(isDynamicPng && (!entry.desktopId || hasDecoratorIcon)) ||
				(!entry.desktopId && entry.iconName === 'application-x-executable')
			) {
				if (win.focused || entry.windows.length === 1 || entry.iconName === 'application-x-executable') {
					entry.iconName = effectiveIcon;
					entry.gicon = null;
				}
			}
		}
		if (!entry.desktopId && win.title?.trim() && (win.focused || entry.windows.length === 1)) {
			entry.name = win.title.trim();
		}
	}

	if (unityByKey) {
		for (const entry of byKey.values()) {
			const tail = entry.key.split('.').pop() ?? '';
			const u =
				unityByKey[entry.key] ??
				(entry.desktopId ? unityByKey[normalizeAppKey(entry.desktopId)] : undefined) ??
				(tail ? unityByKey[tail] : undefined);
			if (!u) continue;
			if (u.countVisible && u.count > 0) {
				entry.badgeCount = Math.round(u.count);
			}
			if (u.progressVisible) {
				entry.progress = Math.max(0, Math.min(1, u.progress));
			}
			if (u.urgent) {
				entry.urgent = true;
			}
		}
	}

	return order.map((k) => byKey.get(k)!);
}

interface PersistedDockPins {
	pinned: DockPinSpec[] | null;
}

let _dockPinStore: JsonStore<PersistedDockPins> | null = null;

function getDockPinStore(): JsonStore<PersistedDockPins> {
	if (!_dockPinStore) {
		_dockPinStore = new JsonStore<PersistedDockPins>({
			path: `${getStateDir('shell')}/dock_pins.json`,
			defaults: { pinned: null },
			debounceMs: 120
		});
	}
	return _dockPinStore;
}

export class DockStore {
	config = $state<DockConfig>(parseDockConfig({}));
	visible = $state(true);
	forceReveal = $state(false);
	userSuppressed = $state(false);
	hideSignalSeq = $state(0);
	shownOnAnyMonitor = $state(false);
	pinnedSpecs = $state<DockPinSpec[]>([]);
	pinnedIds = $derived<string[]>(extractStandalonePinIds(this.pinnedSpecs));

	ctx = $state.raw<ModuleContext<Record<string, unknown>> | null>(null);
	compositor = $state.raw<CompositorContract | null>(null);
	inputMode = $state.raw<InputModeContract | null>(null);
	thumbs = $state.raw<WindowThumbsContract | null>(null);
	audio = $state.raw<AudioContract | null>(null);
	#capRevision = $state(0);
	#capUnsubs: Array<() => void> = [];

	get resolvedThumbs(): WindowThumbsContract | null {
		void this.#capRevision;
		return this.ctx?.useOptional<WindowThumbsContract>('window-thumbs') ?? this.thumbs ?? null;
	}

	get resolvedAudio(): AudioContract | null {
		void this.#capRevision;
		return this.ctx?.useOptional<AudioContract>('audio') ?? this.audio ?? null;
	}

	#desktopIndex: Map<string, ResolvedDesktopApp> | null = null;
	#focusHandler: ((monitorKey?: string) => boolean) | null = null;
	#openFolderHandler:
		| ((folderId: string, opts?: { focusRename?: boolean; openPicker?: boolean }) => boolean)
		| null = null;
	#unityUnsub: (() => void) | null = null;
	#appsWatchUnsub: (() => void) | null = null;
	#unityByKey = $state<Record<string, UnityLauncherState>>({});

	isVertical = $derived(this.config.position === 'left' || this.config.position === 'right');

	entries = $derived.by<DockAppEntry[]>(() => {
		const windows = this.compositor?.windows ?? [];
		return consolidateDockEntries(
			this.pinnedIds,
			windows,
			(id) => this.resolveDesktopApp(id),
			this.#unityByKey,
			(win) => resolveWindowDecoration(win)
		);
	});

	pinnedEntries = $derived(this.entries.filter((e) => e.pinned));
	runningOnlyEntries = $derived(this.entries.filter((e) => !e.pinned));

	pinnedSlots = $derived.by<DockPinnedSlot[]>(() => {
		const pinnedByKey = new Map<string, DockAppEntry>();
		for (const e of this.pinnedEntries) {
			pinnedByKey.set(e.key, e);
		}
		const slots: DockPinnedSlot[] = [];
		for (const spec of this.pinnedSpecs) {
			if (isDockAppFolder(spec)) {
				const appsResolved: DockFolderAppItem[] = spec.apps.map((rawAppId) => {
					const resolved = this.resolveDesktopApp(rawAppId);
					const key = resolved?.key || normalizeAppKey(rawAppId);
					return {
						key,
						appId: resolved?.desktopId ?? rawAppId,
						desktopId: resolved?.desktopId ?? null,
						name: resolved?.name ?? humanizeAppId(rawAppId),
						iconName: resolved?.iconName ?? 'application-x-executable',
						gicon: resolved?.gicon ?? null,
						actions: resolved?.actions ?? []
					};
				});
				slots.push({
					kind: 'folder',
					key: makeFolderSlotKey(spec.id),
					id: spec.id,
					name: spec.name,
					apps: appsResolved
				});
				continue;
			}
			const resolved = this.resolveDesktopApp(spec);
			const key = resolved?.key || normalizeAppKey(spec);
			const entry = pinnedByKey.get(key);
			if (entry) {
				slots.push({ kind: 'app', key: entry.key, entry });
			}
		}
		return slots;
	});

	appFolders = $derived(
		this.pinnedSlots.filter(
			(s): s is Extract<DockPinnedSlot, { kind: 'folder' }> => s.kind === 'folder'
		)
	);

	#subscribeUnityLauncher(): void {
		this.#unsubscribeUnityLauncher();
		try {
			this.#unityUnsub = subscribeDbusSignal(
				'session',
				{
					interfaceName: 'com.canonical.Unity.LauncherEntry',
					member: 'Update'
				},
				(unpacked) => {
					try {
						if (!Array.isArray(unpacked) || unpacked.length < 2) return;
						const rawUri = String(unpacked[0] ?? '').trim();
						const propsRaw = unpacked[1] as Record<string, any> | null;
						if (!rawUri || !propsRaw || typeof propsRaw !== 'object') return;

						const stripped = rawUri.replace(/^application:\/\//i, '').trim();
						if (!stripped) return;
						const resolved = this.resolveDesktopApp(stripped);
						const key = resolved?.key || normalizeAppKey(stripped);
						if (!key) return;

						const unpackVal = (v: any) =>
							v && typeof v.deepUnpack === 'function' ? v.deepUnpack() : v;

						const prev: UnityLauncherState = this.#unityByKey[key] ?? {
							count: 0,
							countVisible: false,
							progress: 0,
							progressVisible: false,
							urgent: false
						};
						const next: UnityLauncherState = { ...prev };

						if ('count' in propsRaw) {
							const n = Number(unpackVal(propsRaw.count));
							if (Number.isFinite(n)) next.count = Math.max(0, Math.round(n));
						}
						if ('count-visible' in propsRaw) {
							next.countVisible = Boolean(unpackVal(propsRaw['count-visible']));
						}
						if ('progress' in propsRaw) {
							const p = Number(unpackVal(propsRaw.progress));
							if (Number.isFinite(p)) next.progress = Math.max(0, Math.min(1, p));
						}
						if ('progress-visible' in propsRaw) {
							next.progressVisible = Boolean(unpackVal(propsRaw['progress-visible']));
						}
						if ('urgent' in propsRaw) {
							next.urgent = Boolean(unpackVal(propsRaw.urgent));
						}

						this.#unityByKey = { ...this.#unityByKey, [key]: next };
					} catch {
						// ignore malformed D-Bus payload
					}
				}
			);
		} catch {
			this.#unityUnsub = null;
		}
	}

	#unsubscribeUnityLauncher(): void {
		if (!this.#unityUnsub) return;
		const unsub = this.#unityUnsub;
		this.#unityUnsub = null;
		try {
			unsub();
		} catch {
			// ignore
		}
	}

	configure(
		rawConfig: Record<string, unknown>,
		ctx: ModuleContext<Record<string, unknown>>,
		compositor: CompositorContract,
		inputMode: InputModeContract | null = null,
		thumbs: WindowThumbsContract | null = null,
		audio: AudioContract | null = null
	): void {
		const parsed = parseDockConfig(rawConfig);
		this.config = parsed;
		this.ctx = ctx;
		this.compositor = compositor;
		this.inputMode = inputMode;
		this.thumbs = thumbs;
		this.audio = audio;
		this.visible = true;
		this.forceReveal = false;
		this.userSuppressed = false;
		this.shownOnAnyMonitor = false;

		this.#clearCapListeners();
		if (typeof ctx?.on === 'function') {
			const bumpCaps = () => {
				this.#capRevision += 1;
			};
			this.#capUnsubs.push(
				ctx.on('host:module-enabled', bumpCaps),
				ctx.on('host:module-disabled', bumpCaps),
				ctx.on('host:module-reloaded', bumpCaps),
				ctx.on('host:started', bumpCaps),
				ctx.on('dock:toggle-pin', (ev) => {
					const rawAppId = (ev as { appId?: unknown } | null)?.appId;
					if (typeof rawAppId === 'string' && rawAppId.trim()) {
						this.refreshDesktopCache();
						this.togglePin(rawAppId.trim());
					}
				})
			);
		}

		const persisted = getDockPinStore().current;
		if (Array.isArray(persisted?.pinned)) {
			this.pinnedSpecs = normalizePinSpecs(persisted.pinned, (id) => this.#keyOf(id));
		} else {
			this.pinnedSpecs = normalizePinSpecs(parsed.pinned, (id) => this.#keyOf(id));
		}

		this.#subscribeUnityLauncher();
		this.#appsWatchUnsub?.();
		this.#appsWatchUnsub = apps.watchInstalled(() => this.refreshDesktopCache());
	}

	#clearCapListeners(): void {
		for (const unsub of this.#capUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#capUnsubs = [];
	}

	updateConfig(rawConfig: Record<string, unknown>): void {
		const parsed = parseDockConfig(rawConfig);
		this.config = parsed;
		const persisted = getDockPinStore().current;
		if (!Array.isArray(persisted?.pinned)) {
			this.pinnedSpecs = normalizePinSpecs(parsed.pinned, (id) => this.#keyOf(id));
		}
	}

	teardown(): void {
		this.#cancelDesktopIndexWarmup();
		this.#clearCapListeners();
		this.#unsubscribeUnityLauncher();
		this.#appsWatchUnsub?.();
		this.#appsWatchUnsub = null;
		this.#unityByKey = {};
		this.#desktopIndex = null;
		this.#directLookupCache.clear();
		this.#focusHandler = null;
		this.#openFolderHandler = null;
		this.ctx = null;
		this.compositor = null;
		this.inputMode = null;
		this.thumbs = null;
		this.audio = null;
	}

	registerFocusHandler(handler: (monitorKey?: string) => boolean): () => void {
		this.#focusHandler = handler;
		return () => {
			if (this.#focusHandler === handler) {
				this.#focusHandler = null;
			}
		};
	}

	requestFocus(monitorKey?: string): boolean {
		this.visible = true;
		this.userSuppressed = false;
		this.forceReveal = true;
		return this.#focusHandler ? Boolean(this.#focusHandler(monitorKey)) : false;
	}

	registerOpenFolderHandler(
		handler: (folderId: string, opts?: { focusRename?: boolean; openPicker?: boolean }) => boolean
	): () => void {
		this.#openFolderHandler = handler;
		return () => {
			if (this.#openFolderHandler === handler) {
				this.#openFolderHandler = null;
			}
		};
	}

	requestOpenFolder(
		folderId: string,
		opts?: { focusRename?: boolean; openPicker?: boolean }
	): boolean {
		this.visible = true;
		this.userSuppressed = false;
		this.forceReveal = true;
		return this.#openFolderHandler ? Boolean(this.#openFolderHandler(folderId, opts)) : false;
	}

	#toResolvedApp(info: DesktopAppInfo, fallbackId?: string): ResolvedDesktopApp {
		const desktopId = String(info.id || fallbackId || '').trim();
		const key = normalizeAppKey(desktopId);
		return {
			desktopId,
			key,
			name: info.name || humanizeAppId(desktopId),
			iconName: info.icon || 'application-x-executable',
			gicon: null,
			appInfo: null,
			executable: info.executable,
			actions: Array.isArray(info.actions)
				? info.actions.map((a) => ({ id: a.id, name: a.name }))
				: []
		};
	}

	#ensureDesktopIndex(): Map<string, ResolvedDesktopApp> {
		if (this.#desktopIndex) return this.#desktopIndex;
		const index = new Map<string, ResolvedDesktopApp>();
		this.#desktopIndex = index;

		const GENERIC_TAILS = new Set([
			'default',
			'app',
			'desktop',
			'main',
			'client',
			'browser',
			'launcher',
			'gui',
			'shell'
		]);
		const GENERIC_EXECS = new Set([
			'sh',
			'bash',
			'zsh',
			'fish',
			'env',
			'flatpak',
			'electron',
			'python',
			'python3',
			'node',
			'java',
			'xdg-open',
			'chromium',
			'google-chrome',
			'brave',
			'gtk-launch',
			'gio'
		]);

		try {
			const all = apps.list();
			for (const info of all) {
				const desktopId = String(info.id ?? '').trim();
				if (!desktopId) continue;
				const record = this.#toResolvedApp(info);
				index.set(record.key, record);
				index.set(desktopId.toLowerCase(), record);

				const tail = record.key.split('.').pop();
				if (tail && !GENERIC_TAILS.has(tail) && !index.has(tail)) {
					index.set(tail, record);
				}
				const execBin = String(info.executable ?? '')
					.split('/')
					.pop()
					?.trim()
					.toLowerCase();
				if (execBin && !GENERIC_EXECS.has(execBin) && !index.has(execBin)) {
					index.set(execBin, record);
				}
				const wmClassKey = info.startupWmClass ? normalizeAppKey(info.startupWmClass) : '';
				if (wmClassKey && !GENERIC_TAILS.has(wmClassKey) && !index.has(wmClassKey)) {
					index.set(wmClassKey, record);
				}
			}
		} catch {
			// headless / desktop apps unavailable
		}

		return index;
	}

	#desktopIndexVersion = $state(0);
	#desktopIndexScheduled = false;
	#warmupTimer: ReturnType<typeof setTimeout> | null = null;
	#directLookupCache = new Map<string, ResolvedDesktopApp | null>();

	#cancelDesktopIndexWarmup(): void {
		if (this.#warmupTimer !== null) {
			clearTimeout(this.#warmupTimer);
			this.#warmupTimer = null;
		}
		this.#desktopIndexScheduled = false;
	}

	#scheduleDesktopIndexWarmup(): void {
		if (this.#desktopIndex || this.#desktopIndexScheduled) return;
		this.#desktopIndexScheduled = true;
		this.#warmupTimer = setTimeout(() => {
			this.#warmupTimer = null;
			this.#desktopIndexScheduled = false;
			if (this.#desktopIndex) return;
			this.#ensureDesktopIndex();
			this.#desktopIndexVersion += 1;
		}, 600);
	}

	resolveDesktopApp(rawAppId: string): ResolvedDesktopApp | null {
		void this.#desktopIndexVersion;
		const clean = rawAppId.trim();
		if (!clean) return null;
		const key = normalizeAppKey(clean);

		// Fast path 1: already-warmed full index
		if (this.#desktopIndex) {
			const hit =
				this.#desktopIndex.get(key) ??
				this.#desktopIndex.get(clean.toLowerCase()) ??
				this.#desktopIndex.get(key.split('.').pop() ?? '');
			if (hit) return hit;
		}

		// Fast path 2: O(1) direct DesktopAppInfo lookup (avoids blocking boot with full scan)
		if (this.#directLookupCache.has(key)) {
			const cached = this.#directLookupCache.get(key) ?? null;
			if (cached) return cached;
		} else {
			const candidate = clean.endsWith('.desktop') ? clean : `${clean}.desktop`;
			const info = apps.find(candidate);
			if (info) {
				const rec = this.#toResolvedApp(info, candidate);
				this.#directLookupCache.set(key, rec);
				this.#desktopIndex?.set(key, rec);
				return rec;
			}
			this.#directLookupCache.set(key, null);
		}

		// Defer full desktop app index scan to post-boot timer
		if (!this.#desktopIndex) {
			this.#scheduleDesktopIndexWarmup();
		}
		return null;
	}

	refreshDesktopCache(): void {
		this.#desktopIndex = null;
		this.#directLookupCache.clear();
		this.#desktopIndexVersion += 1;
	}

	toggleVisible(force?: boolean): boolean {
		const wantShow = force === undefined ? !this.shownOnAnyMonitor : Boolean(force);
		if (wantShow) {
			this.visible = true;
			this.forceReveal = true;
			this.userSuppressed = false;
			return true;
		}
		this.forceReveal = false;
		this.hideSignalSeq += 1;
		if (this.config.visibility === 'always') {
			this.visible = false;
		} else {
			this.userSuppressed = true;
		}
		return false;
	}

	setShownState(shown: boolean): void {
		if (this.shownOnAnyMonitor !== shown) {
			this.shownOnAnyMonitor = shown;
		}
	}

	clearForceReveal(): void {
		if (this.forceReveal) this.forceReveal = false;
	}

	clearSuppressed(): void {
		if (this.userSuppressed) this.userSuppressed = false;
	}

	#keyOf(rawAppId: string): string {
		const resolved = this.resolveDesktopApp(rawAppId);
		return resolved?.key || normalizeAppKey(rawAppId);
	}

	#canonicalAppId(rawAppId: string): string {
		const clean = rawAppId.trim();
		if (!clean) return '';
		const resolved = this.resolveDesktopApp(clean);
		return resolved?.desktopId ?? clean;
	}

	#makeFolderId(name: string): string {
		const existing = new Set(
			this.pinnedSpecs.filter(isDockAppFolder).map((f) => f.id)
		);
		const slug =
			name
				.toLowerCase()
				.replace(/[^a-z0-9]+/g, '-')
				.replace(/^-+|-+$/g, '')
				.slice(0, 18) || 'folder';
		let candidate = `${slug}-${Math.random().toString(36).slice(2, 6)}`;
		let guard = 0;
		while (existing.has(candidate) && guard < 16) {
			candidate = `${slug}-${Date.now().toString(36).slice(-4)}-${guard++}`;
		}
		return candidate;
	}

	#persistPins(): void {
		getDockPinStore().set({
			pinned: this.pinnedSpecs.map((s) =>
				isDockAppFolder(s)
					? { type: 'folder', id: s.id, name: s.name, apps: [...s.apps] }
					: s
			)
		});
	}

	#matchesPinnedItem(rawPinned: string, targetKey: string): boolean {
		if (normalizeAppKey(rawPinned) === targetKey) return true;
		const resolved = this.resolveDesktopApp(rawPinned);
		return Boolean(resolved && resolved.key === targetKey);
	}

	isPinned(appId: string): boolean {
		const targetKey = this.#keyOf(appId);
		return this.pinnedSpecs.some(
			(p) => typeof p === 'string' && this.#matchesPinnedItem(p, targetKey)
		);
	}

	pin(appId: string): boolean {
		const canonical = this.#canonicalAppId(appId);
		if (!canonical) return false;
		const next = insertStandalonePinAt(
			this.pinnedSpecs,
			canonical,
			this.pinnedSpecs.length,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	pinAtIndex(appId: string, targetIndex: number): boolean {
		const canonical = this.#canonicalAppId(appId);
		if (!canonical) return false;
		const next = insertStandalonePinAt(
			this.pinnedSpecs,
			canonical,
			targetIndex,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	unpin(appId: string): boolean {
		const targetKey = this.#keyOf(appId);
		const next = removePinSpecByKey(this.pinnedSpecs, targetKey, (id) => this.#keyOf(id));
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	unpinSlot(slotKey: string): boolean {
		const next = removePinSpecByKey(this.pinnedSpecs, slotKey, (id) => this.#keyOf(id));
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	movePinnedSlot(slotKey: string, targetIndex: number): boolean {
		const next = movePinSpec(this.pinnedSpecs, slotKey, targetIndex, (id) => this.#keyOf(id));
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	movePinned(appIdOrKey: string, targetIndex: number): boolean {
		return this.movePinnedSlot(appIdOrKey, targetIndex);
	}

	togglePin(appId: string): boolean {
		if (this.isPinned(appId)) {
			this.unpin(appId);
			return false;
		}
		this.pin(appId);
		return true;
	}

	createFolder(name: string, initialApps: readonly string[] = [], insertAtIndex?: number): DockAppFolder {
		const cleanName = name.trim() || 'Folder';
		const id = this.#makeFolderId(cleanName);
		const canonicalApps = initialApps.map((a) => this.#canonicalAppId(a)).filter(Boolean);
		const next = createFolderSpec(
			this.pinnedSpecs,
			id,
			cleanName,
			canonicalApps,
			(appId) => this.#keyOf(appId),
			insertAtIndex
		);
		this.pinnedSpecs = next;
		this.#persistPins();
		return next.find((s): s is DockAppFolder => isDockAppFolder(s) && s.id === id)!;
	}

	createFolderFromApp(appId: string, name = 'New Folder'): DockAppFolder {
		const canonical = this.#canonicalAppId(appId);
		const cleanName = name.trim() || 'New Folder';
		const id = this.#makeFolderId(cleanName);
		const { next, folder } = createFolderFromAppSpec(
			this.pinnedSpecs,
			id,
			canonical,
			cleanName,
			(raw) => this.#keyOf(raw)
		);
		this.pinnedSpecs = next;
		this.#persistPins();
		return folder;
	}

	renameFolder(folderId: string, name: string): boolean {
		const next = renameFolderSpec(this.pinnedSpecs, folderId, name);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	deleteFolder(folderId: string): boolean {
		const next = deleteFolderSpec(this.pinnedSpecs, folderId);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	ungroupFolder(folderId: string): boolean {
		const next = ungroupFolderSpec(this.pinnedSpecs, folderId, (id) => this.#keyOf(id));
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	addAppToFolder(folderId: string, appId: string, removeStandalone = false): boolean {
		const canonical = this.#canonicalAppId(appId);
		if (!canonical) return false;
		const next = addAppToFolderSpec(
			this.pinnedSpecs,
			folderId,
			canonical,
			removeStandalone,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	removeAppFromFolder(folderId: string, appIdOrKey: string): boolean {
		const next = removeAppFromFolderSpec(
			this.pinnedSpecs,
			folderId,
			appIdOrKey,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	moveAppOutOfFolderToDock(folderId: string, appIdOrKey: string): boolean {
		const canonical = this.#canonicalAppId(appIdOrKey);
		const next = moveAppOutOfFolderSpec(
			this.pinnedSpecs,
			folderId,
			appIdOrKey,
			canonical,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	moveAppInsideFolder(folderId: string, appIdOrKey: string, targetIndex: number): boolean {
		const next = moveAppInsideFolderSpec(
			this.pinnedSpecs,
			folderId,
			appIdOrKey,
			targetIndex,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	moveAppBetweenFolders(fromFolderId: string, toFolderId: string, appIdOrKey: string): boolean {
		const canonical = this.#canonicalAppId(appIdOrKey);
		const next = moveAppBetweenFoldersSpec(
			this.pinnedSpecs,
			fromFolderId,
			toFolderId,
			appIdOrKey,
			canonical,
			(id) => this.#keyOf(id)
		);
		if (!next) return false;
		this.pinnedSpecs = next;
		this.#persistPins();
		return true;
	}

	async launchOrActivateFolderApp(
		item: DockFolderAppItem,
		originRect?: { x: number; y: number; width: number; height: number }
	): Promise<void> {
		const live = this.entries.find((e) => e.key === item.key && e.runningCount > 0);
		if (live) {
			await this.activateEntry(live, originRect);
			return;
		}
		this.launchApp(item.desktopId ?? item.appId);
	}

	launchApp(appId: string): boolean {
		const resolved = this.resolveDesktopApp(appId);
		if (!resolved) return false;
		const desktopId = resolved.desktopId;
		let ok = Boolean(desktopId && apps.launch(desktopId));
		if (!ok && resolved.executable) {
			ok = launchDesktopApp({
				appId: desktopId || appId,
				fallbackExec: resolved.executable
			});
		}
		if (!ok) {
			console.error(`[shell:dock] Failed launching "${appId}"`);
		}
		return ok;
	}

	launchAppAction(appId: string, actionId: string): boolean {
		const resolved = this.resolveDesktopApp(appId);
		const desktopId = resolved?.desktopId || (appId.endsWith('.desktop') ? appId : '');
		let ok = Boolean(desktopId && apps.launchAction?.(desktopId, actionId));
		if (!ok && desktopId) {
			ok = launchDesktopApp({
				appId: desktopId,
				actionId
			});
		}
		if (!ok) {
			console.error(`[shell:dock] Failed launching action "${actionId}" for "${appId}"`);
		}
		return ok;
	}

	findAudioStream(entry: DockAppEntry): AudioStreamInfo | null {
		const streams = this.resolvedAudio?.streams;
		if (!streams || streams.length === 0) return null;

		const CHROMIUM_TOKENS = new Set([
			'helium',
			'chromium',
			'chrome',
			'google-chrome',
			'brave',
			'vivaldi',
			'msedge',
			'edge',
			'opera'
		]);
		const PWA_ENTRY_RE = /^(?:chrome|chromium|brave|helium|vivaldi|msedge)-/i;
		const MEDIA_PWA_RE =
			/(music|youtube|spotify|soundcloud|twitch|netflix|vimeo|tidal|deezer|podcast|radio|plex|jellyfin)/i;

		const normTok = (s: string | undefined): string => {
			const clean = (s || '').trim().replace(/\.desktop$/i, '').toLowerCase();
			if (!clean) return '';
			const last = clean.split('.').pop() ?? clean;
			return last.replace(/[-_](desktop|bin|wrapper)$/g, '');
		};

		const directMatch = (candidate: DockAppEntry, st: AudioStreamInfo): boolean => {
			const stApp = normTok(st.appId);
			const stName = normTok(st.name);
			const mediaLower = (st.mediaName || '').trim().toLowerCase();

			const tokens = new Set<string>();
			for (const raw of [
				candidate.key,
				candidate.desktopId ?? '',
				candidate.appId,
				candidate.name
			]) {
				const t = normTok(raw);
				if (t) tokens.add(t);
			}

			if (tokens.has(stApp) || tokens.has(stName)) return true;

			const stAlnum = stName.replace(/[^a-z0-9]/g, '');
			if (stAlnum.length >= 3) {
				for (const tok of tokens) {
					const tokAlnum = tok.replace(/[^a-z0-9]/g, '');
					if (tokAlnum.length >= 3 && (stAlnum.includes(tokAlnum) || tokAlnum.includes(stAlnum))) {
						return true;
					}
				}
			}

			if (mediaLower.length >= 4) {
				for (const w of candidate.windows) {
					const wt = (w.title || '').trim().toLowerCase();
					if (wt.length >= 4 && (wt.includes(mediaLower) || mediaLower.includes(wt))) {
						return true;
					}
				}
			}
			return false;
		};

		let fallback: AudioStreamInfo | null = null;
		for (const st of streams) {
			if (directMatch(entry, st)) {
				if (st.active && !st.muted) return st;
				if (!fallback) fallback = st;
			}
		}
		if (fallback) return fallback;

		const isPwa = (e: DockAppEntry): boolean =>
			PWA_ENTRY_RE.test(e.key) || PWA_ENTRY_RE.test(e.appId);
		if (entry.runningCount === 0 || !isPwa(entry)) return null;

		const runningPwas = this.entries.filter((e) => e.runningCount > 0 && isPwa(e));
		if (runningPwas.length === 0) return null;

		const bestPwa =
			runningPwas.find(
				(e) =>
					MEDIA_PWA_RE.test(e.key) ||
					MEDIA_PWA_RE.test(e.appId) ||
					MEDIA_PWA_RE.test(e.name) ||
					e.windows.some((w) => MEDIA_PWA_RE.test(w.title || ''))
			) ??
			runningPwas.find((e) => e.focused) ??
			runningPwas[0];
		if (!bestPwa || bestPwa.key !== entry.key) return null;

		for (const st of streams) {
			const stApp = normTok(st.appId);
			const stName = normTok(st.name);
			if (!CHROMIUM_TOKENS.has(stApp) && !CHROMIUM_TOKENS.has(stName)) continue;

			const hasDirectBrowserEntry = this.entries.some(
				(e) => !isPwa(e) && directMatch(e, st)
			);
			if (hasDirectBrowserEntry) continue;

			if (st.active && !st.muted) return st;
			if (!fallback) fallback = st;
		}
		return fallback;
	}

	resolveEntryAudioState(entry: DockAppEntry): DockEntryAudioState | null {
		if (entry.windows.length > 0) {
			let ownedByDecorator = false;
			let mutedFallback: DockEntryAudioState | null = null;
			const ordered = [...entry.windows].sort((a, b) => Number(b.focused) - Number(a.focused));
			for (const win of ordered) {
				const decorAudio = resolveWindowDecoration(win).audio;
				if (!decorAudio) continue;
				if (decorAudio.owned) ownedByDecorator = true;
				if (decorAudio.audible && !decorAudio.muted) {
					return {
						source: 'decorator',
						muted: false,
						audible: true,
						label: decorAudio.label,
						toggleMute: decorAudio.toggleMute
					};
				}
				if ((decorAudio.audible || decorAudio.muted) && !mutedFallback) {
					mutedFallback = {
						source: 'decorator',
						muted: Boolean(decorAudio.muted),
						audible: Boolean(decorAudio.audible),
						label: decorAudio.label,
						toggleMute: decorAudio.toggleMute
					};
				}
			}
			if (mutedFallback) return mutedFallback;
			if (ownedByDecorator) return null;
		}
		const stream = this.findAudioStream(entry);
		if (!stream) return null;
		return {
			source: 'audio',
			muted: Boolean(stream.muted),
			audible: Boolean(stream.active),
			stream
		};
	}

	async toggleEntryAudioMute(entry: DockAppEntry): Promise<void> {
		const state = this.resolveEntryAudioState(entry);
		if (!state) return;
		if (state.source === 'decorator') {
			await state.toggleMute?.();
			return;
		}
		const audioApi = this.resolvedAudio;
		if (!audioApi) return;
		await audioApi.toggleStreamMute(state.stream.id);
	}

	launchAppWithFiles(appId: string, files: readonly string[]): boolean {
		const cleanFiles = files.map((f) => f.trim()).filter(Boolean);
		if (cleanFiles.length === 0) return this.launchApp(appId);
		const resolved = this.resolveDesktopApp(appId);
		if (!resolved) return false;
		const uris = cleanFiles.map((f) =>
			/^[a-z][a-z0-9+.-]*:\/\//i.test(f) ? f : `file://${encodeURI(f)}`
		);
		const desktopId = resolved.desktopId;
		let ok = Boolean(desktopId && apps.launch(desktopId, uris));
		if (!ok && resolved.executable) {
			ok = launchDesktopApp({
				appId: desktopId || appId,
				fallbackExec: resolved.executable,
				files: cleanFiles
			});
		}
		if (!ok) {
			console.error(`[shell:dock] Failed launching "${appId}" with files`);
		}
		return ok;
	}

	/**
	 * Smart dock click behavior:
	 * - 0 windows: launches app via `Gio.AppInfo.launch`
	 * - 1 window: restores if minimized, otherwise focuses that window
	 * - 2+ windows: cycles across open windows (restoring minimized ones)
	 */
	async activateEntry(
		entry: DockAppEntry,
		originRect?: { x: number; y: number; width: number; height: number }
	): Promise<void> {
		const comp = this.compositor;
		if (!comp || entry.windows.length === 0) {
			this.launchApp(entry.desktopId ?? entry.appId);
			return;
		}
		if (entry.windows.length === 1) {
			await this.focusOrRestoreWindow(entry.windows[0], originRect);
			return;
		}
		const nonMinimized = entry.windows.filter((w) => !w.minimized);
		if (nonMinimized.length === 0) {
			await this.focusOrRestoreWindow(entry.windows[0], originRect);
			return;
		}
		await this.cycleEntryWindows(entry, 1, originRect);
	}

	async cycleEntryWindows(
		entry: DockAppEntry,
		delta: 1 | -1,
		originRect?: { x: number; y: number; width: number; height: number }
	): Promise<void> {
		const comp = this.compositor;
		if (!comp || entry.windows.length === 0) return;
		if (entry.windows.length === 1) {
			await this.focusOrRestoreWindow(entry.windows[0], originRect);
			return;
		}
		const focusedIdx = entry.windows.findIndex((w) => w.focused);
		const baseIdx = focusedIdx >= 0 ? focusedIdx : delta > 0 ? -1 : 0;
		const nextIdx = (baseIdx + delta + entry.windows.length) % entry.windows.length;
		await this.focusOrRestoreWindow(entry.windows[nextIdx], originRect);
	}

	async focusOrRestoreWindow(
		win: WindowInfo,
		originRect?: { x: number; y: number; width: number; height: number }
	): Promise<void> {
		const comp = this.compositor;
		if (!comp) return;
		if (win.minimized && typeof comp.unminimizeWindow === 'function') {
			await comp.unminimizeWindow(win.id, originRect);
			return;
		}
		await comp.focusWindow(win.id);
	}

	async focusWindow(
		win: WindowInfo,
		originRect?: { x: number; y: number; width: number; height: number }
	): Promise<void> {
		await this.focusOrRestoreWindow(win, originRect);
	}

	async closeAllWindows(entry: DockAppEntry): Promise<void> {
		const comp = this.compositor;
		if (!comp || entry.windows.length === 0) return;
		await Promise.allSettled(entry.windows.map((w) => comp.closeWindow(w.id)));
	}
}

export const dockStore = new DockStore();
