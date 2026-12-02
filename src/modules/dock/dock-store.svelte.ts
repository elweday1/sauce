/**
 * Standalone Pinned + Running App Dock Store (`src/modules/dock/dock-store.svelte.ts`).
 *
 * - Consolidates pinned `.desktop` entries with live `CompositorContract.windows` by normalized `appId`.
 * - Resolves icons, names, and `Gio.AppInfo.launch` handles lazily from `Gio.AppInfo.get_all()`.
 * - Supports click-to-focus, multi-window cycling, launch, new window, close all, and persistent pinning.
 */

import { getGI, getStateDir, JsonStore } from '#gtk';
import type { ModuleContext } from '#host';
import { launchDesktopApp } from '../../ui/lib/desktop-launch.ts';
import type { CompositorContract, WindowInfo } from '#modules/niri/types';
import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { WindowThumbsContract } from '#modules/window-switcher/types';

export type DockPosition = 'bottom' | 'left' | 'right';
export type DockVisibility = 'always' | 'dodge-windows' | 'auto-hide';

export interface DockConfig {
	position: DockPosition;
	visibility: DockVisibility;
	iconSize: number;
	margin: number;
	dwellMs: number;
	leaveDelayMs: number;
	showSeparator: boolean;
	multiMonitor: boolean;
	pinned: string[];
}

export interface ResolvedDesktopApp {
	desktopId: string;
	key: string;
	name: string;
	iconName: string;
	gicon: any | null;
	appInfo: any | null;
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

export function normalizeAppKey(rawAppId: string): string {
	return rawAppId
		.trim()
		.replace(/\.desktop$/i, '')
		.toLowerCase();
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

export function parseDockConfig(rawInput: Record<string, unknown> = {}): DockConfig {
	const raw = rawInput ?? {};
	const pos = raw.position;
	const position: DockPosition =
		pos === 'left' || pos === 'right' || pos === 'bottom' ? pos : 'bottom';
	const vis = raw.visibility;
	const visibility: DockVisibility =
		vis === 'always' || vis === 'dodge-windows' || vis === 'auto-hide' ? vis : 'dodge-windows';

	const seen = new Set<string>();
	const pinned: string[] = [];
	for (const p of toStringList(raw.pinned)) {
		const k = normalizeAppKey(p);
		if (!k || seen.has(k)) continue;
		seen.add(k);
		pinned.push(p);
	}

	return {
		position,
		visibility,
		iconSize: parseNum(readOpt(raw, 'iconSize', 'icon-size'), 38, 24, 72),
		margin: parseNum(raw.margin, 8, 0, 32),
		dwellMs: parseNum(readOpt(raw, 'dwellMs', 'dwell-ms'), 150, 0, 1000),
		leaveDelayMs: parseNum(readOpt(raw, 'leaveDelayMs', 'leave-delay-ms'), 320, 0, 2000),
		showSeparator: parseBool(readOpt(raw, 'showSeparator', 'show-separator'), true),
		multiMonitor: parseBool(readOpt(raw, 'multiMonitor', 'multi-monitor'), false),
		pinned
	};
}

/**
 * Pure consolidation helper merging pinned app IDs and live compositor windows by normalized `appId`.
 */
export function consolidateDockEntries(
	pinnedIds: readonly string[],
	windows: readonly WindowInfo[],
	resolveDesktop: (appId: string) => ResolvedDesktopApp | null,
	unityByKey?: Readonly<Record<string, UnityLauncherState>>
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
			progress: null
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
		const rawId = win.appId?.trim();
		if (!rawId) continue;
		const entry = ensureEntry(rawId, false);
		entry.windows.push(win);
		entry.runningCount = entry.windows.length;
		entry.indicatorDots = Math.min(3, entry.runningCount);
		if (win.focused) entry.focused = true;
		if (win.urgent) entry.urgent = true;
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
	pinned: string[] | null;
}

const dockPinStore = new JsonStore<PersistedDockPins>({
	path: `${getStateDir('shell')}/dock_pins.json`,
	defaults: { pinned: null },
	debounceMs: 120
});

export class DockStore {
	config = $state<DockConfig>(parseDockConfig({}));
	visible = $state(true);
	forceReveal = $state(false);
	userSuppressed = $state(false);
	hideSignalSeq = $state(0);
	shownOnAnyMonitor = $state(false);
	pinnedIds = $state<string[]>([]);

	ctx = $state.raw<ModuleContext<Record<string, unknown>> | null>(null);
	compositor = $state.raw<CompositorContract | null>(null);
	inputMode = $state.raw<InputModeContract | null>(null);
	thumbs = $state.raw<WindowThumbsContract | null>(null);

	#desktopIndex: Map<string, ResolvedDesktopApp> | null = null;
	#focusHandler: ((monitorKey?: string) => boolean) | null = null;
	#unitySubId: number | null = null;
	#unityByKey = $state<Record<string, UnityLauncherState>>({});

	isVertical = $derived(this.config.position === 'left' || this.config.position === 'right');

	entries = $derived.by<DockAppEntry[]>(() => {
		const windows = this.compositor?.windows ?? [];
		return consolidateDockEntries(
			this.pinnedIds,
			windows,
			(id) => this.resolveDesktopApp(id),
			this.#unityByKey
		);
	});

	pinnedEntries = $derived(this.entries.filter((e) => e.pinned));
	runningOnlyEntries = $derived(this.entries.filter((e) => !e.pinned));

	#subscribeUnityLauncher(): void {
		this.#unsubscribeUnityLauncher();
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.DBus?.session?.signal_subscribe) return;
		try {
			this.#unitySubId = Gio.DBus.session.signal_subscribe(
				null,
				'com.canonical.Unity.LauncherEntry',
				'Update',
				null,
				null,
				Gio.DBusSignalFlags?.NONE ?? 0,
				(_conn: any, _sender: string, _path: string, _iface: string, _signal: string, params: any) => {
					try {
						const unpacked = params?.deepUnpack?.();
						if (!Array.isArray(unpacked) || unpacked.length < 2) return;
						const rawUri = String(unpacked[0] ?? '').trim();
						const propsRaw = unpacked[1];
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
			this.#unitySubId = null;
		}
	}

	#unsubscribeUnityLauncher(): void {
		if (this.#unitySubId === null) return;
		const id = this.#unitySubId;
		this.#unitySubId = null;
		try {
			getGI('Gio', '2.0')?.DBus?.session?.signal_unsubscribe?.(id);
		} catch {
			// ignore
		}
	}

	configure(
		rawConfig: Record<string, unknown>,
		ctx: ModuleContext<Record<string, unknown>>,
		compositor: CompositorContract,
		inputMode: InputModeContract | null = null,
		thumbs: WindowThumbsContract | null = null
	): void {
		const parsed = parseDockConfig(rawConfig);
		this.config = parsed;
		this.ctx = ctx;
		this.compositor = compositor;
		this.inputMode = inputMode;
		this.thumbs = thumbs;
		this.visible = true;
		this.forceReveal = false;
		this.userSuppressed = false;
		this.shownOnAnyMonitor = false;

		const persisted = dockPinStore.current;
		if (Array.isArray(persisted?.pinned)) {
			this.pinnedIds = [...persisted.pinned];
		} else {
			this.pinnedIds = [...parsed.pinned];
		}

		this.#subscribeUnityLauncher();
	}

	teardown(): void {
		this.#unsubscribeUnityLauncher();
		this.#unityByKey = {};
		this.#desktopIndex = null;
		this.#focusHandler = null;
		this.ctx = null;
		this.compositor = null;
		this.inputMode = null;
		this.thumbs = null;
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

	#ensureDesktopIndex(): Map<string, ResolvedDesktopApp> {
		if (this.#desktopIndex) return this.#desktopIndex;
		const index = new Map<string, ResolvedDesktopApp>();
		this.#desktopIndex = index;

		const Gio = getGI('Gio', '2.0');
		if (!Gio?.AppInfo?.get_all) return index;

		try {
			const all = Gio.AppInfo.get_all();
			if (!Array.isArray(all)) return index;
			for (const info of all) {
				if (!info) continue;
				const desktopId = String(info.get_id?.() ?? '').trim();
				if (!desktopId) continue;
				const key = normalizeAppKey(desktopId);
				const name = String(info.get_display_name?.() ?? info.get_name?.() ?? humanizeAppId(desktopId));
				const gicon = info.get_icon?.() ?? null;
				const iconName =
					typeof gicon?.to_string === 'function'
						? String(gicon.to_string())
						: 'application-x-executable';

				const record: ResolvedDesktopApp = {
					desktopId,
					key,
					name,
					iconName,
					gicon,
					appInfo: info
				};

				index.set(key, record);
				index.set(desktopId.toLowerCase(), record);

				// Map StartupWMClass and reverse-DNS tail stem so Wayland `app_id` matches reliably
				const wmClass = String(info.get_startup_wm_class?.() ?? '').trim().toLowerCase();
				if (wmClass && !index.has(wmClass)) {
					index.set(wmClass, record);
				}
				const tail = key.split('.').pop();
				if (tail && !index.has(tail)) {
					index.set(tail, record);
				}
				const execBin = String(info.get_executable?.() ?? '')
					.split('/')
					.pop()
					?.trim()
					.toLowerCase();
				if (execBin && !index.has(execBin)) {
					index.set(execBin, record);
				}
			}
		} catch {
			// headless / Gio unavailable
		}

		return index;
	}

	#desktopIndexVersion = $state(0);
	#desktopIndexScheduled = false;
	#directLookupCache = new Map<string, ResolvedDesktopApp | null>();

	#scheduleDesktopIndexWarmup(): void {
		if (this.#desktopIndex || this.#desktopIndexScheduled) return;
		this.#desktopIndexScheduled = true;
		const GLib = getGI('GLib', '2.0');
		const run = () => {
			this.#desktopIndexScheduled = false;
			if (this.#desktopIndex) return;
			this.#ensureDesktopIndex();
			this.#desktopIndexVersion += 1;
		};
		if (GLib?.timeout_add) {
			GLib.timeout_add(GLib.PRIORITY_LOW ?? 300, 600, () => {
				run();
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			setTimeout(run, 600);
		}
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

		// Fast path 2: O(1) direct DesktopAppInfo lookup (avoids blocking boot with Gio.AppInfo.get_all())
		if (this.#directLookupCache.has(key)) {
			const cached = this.#directLookupCache.get(key) ?? null;
			if (cached) return cached;
		} else {
			const DesktopAppInfo =
				getGI('GioUnix', '2.0')?.DesktopAppInfo ?? getGI('Gio', '2.0')?.DesktopAppInfo;
			if (DesktopAppInfo?.new) {
				const candidate = clean.endsWith('.desktop') ? clean : `${clean}.desktop`;
				try {
					const info = DesktopAppInfo.new(candidate);
					if (info) {
						const gicon = info.get_icon?.() ?? null;
						const rec: ResolvedDesktopApp = {
							desktopId: candidate,
							key,
							name: String(info.get_display_name?.() ?? humanizeAppId(clean)),
							iconName:
								typeof gicon?.to_string === 'function'
									? String(gicon.to_string())
									: 'application-x-executable',
							gicon,
							appInfo: info
						};
						this.#directLookupCache.set(key, rec);
						this.#desktopIndex?.set(key, rec);
						return rec;
					}
				} catch {
					// not found
				}
			}
			this.#directLookupCache.set(key, null);
		}

		// Defer full Gio.AppInfo.get_all() scan to low-priority post-boot idle
		if (!this.#desktopIndex) {
			this.#scheduleDesktopIndexWarmup();
		}
		return null;
	}

	refreshDesktopCache(): void {
		this.#desktopIndex = null;
		this.#directLookupCache.clear();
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

	#persistPins(): void {
		dockPinStore.set({ pinned: [...this.pinnedIds] });
	}

	#matchesPinnedItem(rawPinned: string, targetKey: string): boolean {
		if (normalizeAppKey(rawPinned) === targetKey) return true;
		const resolved = this.resolveDesktopApp(rawPinned);
		return Boolean(resolved && resolved.key === targetKey);
	}

	isPinned(appId: string): boolean {
		const resolvedTarget = this.resolveDesktopApp(appId);
		const targetKey = resolvedTarget?.key || normalizeAppKey(appId);
		return this.pinnedIds.some((p) => this.#matchesPinnedItem(p, targetKey));
	}

	pin(appId: string): boolean {
		const clean = appId.trim();
		if (!clean) return false;
		const resolved = this.resolveDesktopApp(clean);
		const canonical = resolved?.desktopId ?? clean;
		const targetKey = resolved?.key || normalizeAppKey(canonical);
		if (this.pinnedIds.some((p) => this.#matchesPinnedItem(p, targetKey))) {
			return false;
		}
		this.pinnedIds = [...this.pinnedIds, canonical];
		this.#persistPins();
		return true;
	}

	unpin(appId: string): boolean {
		const resolvedTarget = this.resolveDesktopApp(appId);
		const targetKey = resolvedTarget?.key || normalizeAppKey(appId);
		const before = this.pinnedIds.length;
		this.pinnedIds = this.pinnedIds.filter((p) => !this.#matchesPinnedItem(p, targetKey));
		if (this.pinnedIds.length === before) return false;
		this.#persistPins();
		return true;
	}

	movePinned(appIdOrKey: string, targetIndex: number): boolean {
		const resolvedTarget = this.resolveDesktopApp(appIdOrKey);
		const targetKey = resolvedTarget?.key || normalizeAppKey(appIdOrKey);
		const fromIdx = this.pinnedIds.findIndex((p) => this.#matchesPinnedItem(p, targetKey));
		if (fromIdx < 0 || this.pinnedIds.length < 2) return false;
		const toIdx = Math.max(0, Math.min(this.pinnedIds.length - 1, Math.round(targetIndex)));
		if (fromIdx === toIdx) return false;
		const next = [...this.pinnedIds];
		const [moved] = next.splice(fromIdx, 1);
		next.splice(toIdx, 0, moved);
		this.pinnedIds = next;
		this.#persistPins();
		return true;
	}

	togglePin(appId: string): boolean {
		if (this.isPinned(appId)) {
			this.unpin(appId);
			return false;
		}
		this.pin(appId);
		return true;
	}

	launchApp(appId: string): boolean {
		const resolved = this.resolveDesktopApp(appId);
		const appInfo = resolved?.appInfo;
		if (!appInfo) return false;
		const ok = launchDesktopApp({
			appId: resolved?.desktopId ?? appId,
			appInfo
		});
		if (!ok) {
			console.error(`[shell:dock] Failed launching "${appId}"`);
		}
		return ok;
	}

	launchAppWithFiles(appId: string, files: readonly string[]): boolean {
		const cleanFiles = files.map((f) => f.trim()).filter(Boolean);
		if (cleanFiles.length === 0) return this.launchApp(appId);
		const resolved = this.resolveDesktopApp(appId);
		const appInfo = resolved?.appInfo;
		if (!appInfo) return false;
		const ok = launchDesktopApp({
			appId: resolved?.desktopId ?? appId,
			appInfo,
			files: cleanFiles
		});
		if (!ok) {
			console.error(`[shell:dock] Failed launching "${appId}" with files`);
		}
		return ok;
	}

	/**
	 * Smart dock click behavior:
	 * - 0 windows: launches app via `Gio.AppInfo.launch`
	 * - 1 window: focuses that window
	 * - 2+ windows: cycles cleanly across open windows of this app!
	 */
	async activateEntry(entry: DockAppEntry): Promise<void> {
		const comp = this.compositor;
		if (!comp || entry.windows.length === 0) {
			this.launchApp(entry.desktopId ?? entry.appId);
			return;
		}
		if (entry.windows.length === 1) {
			await comp.focusWindow(entry.windows[0].id);
			return;
		}
		await this.cycleEntryWindows(entry, 1);
	}

	async cycleEntryWindows(entry: DockAppEntry, delta: 1 | -1): Promise<void> {
		const comp = this.compositor;
		if (!comp || entry.windows.length === 0) return;
		if (entry.windows.length === 1) {
			await comp.focusWindow(entry.windows[0].id);
			return;
		}
		const focusedIdx = entry.windows.findIndex((w) => w.focused);
		const baseIdx = focusedIdx >= 0 ? focusedIdx : delta > 0 ? -1 : 0;
		const nextIdx = (baseIdx + delta + entry.windows.length) % entry.windows.length;
		await comp.focusWindow(entry.windows[nextIdx].id);
	}

	async focusWindow(win: WindowInfo): Promise<void> {
		if (!this.compositor) return;
		await this.compositor.focusWindow(win.id);
	}

	async closeAllWindows(entry: DockAppEntry): Promise<void> {
		const comp = this.compositor;
		if (!comp || entry.windows.length === 0) return;
		await Promise.allSettled(entry.windows.map((w) => comp.closeWindow(w.id)));
	}
}

export const dockStore = new DockStore();
