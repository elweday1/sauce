/**
 * Unified Sub-16 ms Fuzzy Launcher Backend (`src/modules/launcher/unified.svelte.ts`).
 *
 * - Zero import-time side effects: indexes desktop apps, watches app directories,
 *   and discovers `org.gnome.Shell.SearchProvider2` `.ini` manifests ONLY in `start()`,
 *   and cleanly cancels/disconnects every watcher, abort controller, and timer in `stop()`.
 * - Per-keystroke cancellation via generation counter + `AbortController`.
 * - Built-in Search Providers:
 *   1. Apps (`Gio.AppInfo.get_all()` + live `apps.watchInstalled` auto-reindex)
 *   2. Safe Calculator & Unit Converter (pure recursive-descent parser — ZERO `eval()`)
 *   3. Open Windows (`'compositor'`)
 *   4. Clipboard History (`'clipboard'`)
 *   5. Curated 200+ Emoji & NerdFont / Material Symbol Quick Search
 *   6. Shell Actions (Lock, Suspend, Reboot, Power Off, DND, Night Light, Theme, Screenshot, Color Picker, Doctor)
 *   7. Federated `org.gnome.Shell.SearchProvider2` D-Bus providers (`/usr/share/gnome-shell/search-providers/*.ini`)
 *   8. Optional external launcher bridge (`vicinae` / `fuzzel`) when configured
 */

import { call, hasDbusBus, t, type DbusCodec } from '#sys/dbus';
import { apps, clipboard, env, paths } from '#sys/desktop';
import { existsSync, listDir, listDirSync, readText, readTextSync, stat } from '#sys/fs';
import { exec, which } from '#sys/process';
import {
	launchDesktopActionInScope,
	launchDesktopAppInScope,
	openUriInAppScope,
	parseCommandArgv,
	spawnInAppScope
} from './app-scope.ts';
import type {
	ClipboardContract,
	CompositorContract,
	NetworkContract,
	NightLightContract,
	NotificationsContract,
	SessionContract
} from './deps.types.ts';
import type {
	IRAction,
	IRActionEntry,
	IRActionPanel,
	IRListAccessory,
	IRListItemDetail,
	IRMetadataItem,
	IRViewNode
} from './ir.ts';
import type {
	LauncherService,
	SearchCategory,
	SearchProvider,
	SearchResult
} from './types.ts';
import { createShellStore } from '#host/state-store';
import type { ModuleContext, Unsubscribe } from '#host';
import { EMOJI_AND_SYMBOLS } from '#ui/lib/emoji-data.ts';

const GNOME_SEARCH_IFACE = 'org.gnome.Shell.SearchProvider2';
const GNOME_SEARCH_TIMEOUT_MS = 350;

import {
	canonicalizeUrl,
	detectFileTypeLabel,
	formatFileSize,
	formatRelativeTime,
	fuzzyScore,
	looksLikeNavigableUrl,
	makeSafeCodeFence,
	parseBrowserSearchScope
} from './text-helpers.ts';
export {
	canonicalizeUrl,
	formatCleanUrl,
	formatFileSize,
	formatRelativeTime,
	fuzzyScore,
	looksLikeNavigableUrl,
	parseBrowserSearchScope
} from './text-helpers.ts';
export type { BrowserSearchScope, BrowserSearchScopeKind } from './text-helpers.ts';
import { evaluateMathOrUnit, parseColorSwatch } from './result-helpers.ts';
export { evaluateMathOrUnit, parseColorSwatch } from './result-helpers.ts';
export type { CalcEvaluation, ColorSwatchInfo } from './result-helpers.ts';

type KeyMod = 'cmd' | 'ctrl' | 'opt' | 'alt' | 'shift' | 'super';
type Shortcut = { modifiers: KeyMod[]; key: string };

function makeCallbackAction(
	id: string,
	title: string,
	icon: string,
	onAction: () => unknown,
	opts?: { shortcut?: Shortcut; style?: 'regular' | 'destructive' }
): IRAction {
	return {
		kind: 'action',
		id,
		title,
		icon,
		actionType: 'callback',
		onAction: () => {
			const res = onAction();
			return res instanceof Promise ? res.then(() => undefined) : undefined;
		},
		...opts
	};
}

function makeCloseAction(
	ctx: ModuleContext<any>,
	id: string,
	title: string,
	icon: string,
	fn: () => unknown,
	shortcut?: Shortcut
): IRAction {
	return makeCallbackAction(
		id,
		title,
		icon,
		() => {
			ctx.emit('launcher:close');
			return fn();
		},
		shortcut ? { shortcut } : undefined
	);
}

function makeCopyAction(
	id: string,
	title: string,
	content: string,
	opts?: { icon?: string; shortcut?: Shortcut }
): IRAction {
	return {
		kind: 'action',
		id,
		title,
		icon: opts?.icon ?? 'CopyClipboard',
		...(opts?.shortcut ? { shortcut: opts.shortcut } : {}),
		actionType: 'copyToClipboard',
		content
	};
}

function makeActionSection(id: string, title: string, items: readonly IRAction[]): IRActionEntry {
	return { kind: 'section', id, title, items };
}

function metaLabel(title: string, text: string, icon?: string): IRMetadataItem {
	return icon ? { kind: 'label', title, text, icon } : { kind: 'label', title, text };
}

function runSafe(fn: (() => void) | null | undefined): void {
	if (!fn) return;
	try {
		fn();
	} catch {
		// ignore cleanup error
	}
}

// =============================================================================
// Indexed Desktop App & GNOME SearchProvider2 Types
// =============================================================================

export interface DesktopAppAction {
	readonly id: string;
	readonly label: string;
	activate(): void;
}

export interface LauncherSearchResult extends SearchResult {
	readonly actions?: readonly DesktopAppAction[];
	readonly imagePath?: string;
}

const IMAGE_FILE_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;
const TEXT_FILE_RE =
	/\.(?:txt|md|markdown|json|jsonc|kdl|ts|tsx|js|jsx|mjs|cjs|svelte|py|rs|go|c|h|cpp|hpp|css|scss|html|xml|sh|bash|zsh|fish|toml|yaml|yml|ini|conf|service|desktop|env|log|sql)$/i;


const TERMINAL_EMULATOR_IDS = new Set([
	'foot',
	'footclient',
	'kitty',
	'ghostty',
	'alacritty',
	'wezterm',
	'xterm',
	'konsole',
	'gnome-terminal',
	'kgx',
	'tilix',
	'terminator',
	'st',
	'urxvt'
]);

const TERMINAL_FRIENDLY_CATEGORIES = new Set([
	'ConsoleOnly',
	'Development',
	'IDE',
	'Debugger',
	'RevisionControl',
	'System',
	'Monitor',
	'PackageManager',
	'Utility'
]);

const TERMINAL_CANDIDATES = ['foot', 'ghostty', 'kitty', 'wezterm', 'alacritty', 'xterm'];

interface IndexedDesktopApp {
	id: string;
	name: string;
	description: string;
	executable: string;
	keywords: string;
	categories: readonly string[];
	terminal: boolean;
	iconName?: string;
	desktopActions: readonly { id: string; label: string }[];
}

function shouldOfferLaunchInTerminal(app: IndexedDesktopApp): boolean {
	if (!app.executable) return false;
	const execParts = parseCommandArgv(app.executable);
	const execBase = (execParts[0]?.split('/').pop() ?? '').toLowerCase();
	const idBase = app.id.replace(/\.desktop$/i, '').split('.').pop()?.toLowerCase() ?? '';
	if (TERMINAL_EMULATOR_IDS.has(execBase) || TERMINAL_EMULATOR_IDS.has(idBase)) {
		return false;
	}
	if (app.terminal) return true;
	if (app.categories.some((c) => TERMINAL_FRIENDLY_CATEGORIES.has(c))) return true;
	return /\b(?:cli|tui|terminal|console|shell)\b/i.test(app.keywords);
}

function buildTerminalLaunchArgv(executable: string): string[] | null {
	const rawArgv = parseCommandArgv(executable).filter((tok) => !/^%[uUfFick]$/.test(tok));
	if (rawArgv.length === 0) return null;

	const envTerm = (env.get('TERMINAL') ?? '').trim();
	const candidates = envTerm ? [envTerm, ...TERMINAL_CANDIDATES] : TERMINAL_CANDIDATES;
	for (const term of candidates) {
		const bin = which(term);
		if (!bin) continue;
		const base = term.split('/').pop() ?? term;
		if (base === 'wezterm') return [bin, 'start', '--', ...rawArgv];
		if (base === 'kitty') return [bin, '--', ...rawArgv];
		return [bin, '-e', ...rawArgv];
	}
	return null;
}

interface PersistedLauncherFrecency {
	counts: Record<string, number>;
	lastUsed?: Record<string, number>;
	pinned?: string[];
}

interface GnomeSearchManifest {
	desktopId: string;
	busName: string;
	objectPath: string;
	defaultDisabled: boolean;
}

function parseSimpleIni(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
			continue;
		}
		const eq = trimmed.indexOf('=');
		if (eq > 0) {
			out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
		}
	}
	return out;
}

function listIniFilesInDir(dirPath: string): string[] {
	try {
		if (!existsSync(dirPath)) return [];
		return listDirSync(dirPath)
			.filter((entry) => entry.name.endsWith('.ini'))
			.map((entry) => entry.path);
	} catch {
		return [];
	}
}

async function callSessionDbusCancellable<T = any>(
	busName: string,
	objectPath: string,
	iface: string,
	method: string,
	codecs: readonly DbusCodec<any>[],
	args: readonly unknown[],
	signal: AbortSignal | null,
	timeoutMs = GNOME_SEARCH_TIMEOUT_MS
): Promise<T | null> {
	if (!hasDbusBus('session')) return null;
	try {
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const res = await call(
			{ bus: 'session', name: busName, path: objectPath, iface },
			method,
			args,
			codecs,
			combinedSignal
		);
		return (res ?? null) as T | null;
	} catch {
		return null;
	}
}

// =============================================================================
// Unified Launcher Backend Implementation
// =============================================================================

class UnifiedLauncher implements LauncherService {
	readonly id = 'unified';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext<any>;
	#started = false;
	#initialized = false;
	#deferredInitTimer: ReturnType<typeof setTimeout> | null = null;
	#eventUnsubs: Unsubscribe[] = [];
	#providers = new Map<string, SearchProvider>();
	#builtinUnsubscribes: Unsubscribe[] = [];

	#apps: IndexedDesktopApp[] = [];
	#appsSyncedToWorker = false;
	#usageCounts = new Map<string, number>();
	#usageLastUsed = new Map<string, number>();
	#pinnedIds = new Set<string>();
	#recentResults = new Map<string, { result: SearchResult; ts: number }>();
	#frecencyStore: ReturnType<typeof createShellStore<PersistedLauncherFrecency>> | null = null;
	#appWatchUnsub: Unsubscribe | null = null;
	#reindexTimer: ReturnType<typeof setTimeout> | null = null;

	#gnomeProviders: GnomeSearchManifest[] = [];
	#enableGnomeSearch: boolean;
	#externalCmd: string | null;

	// Per-keystroke cancellation tracking
	#querySeq = 0;
	#activeAbort: AbortController | null = null;

	constructor(ctx: ModuleContext<any>) {
		this.#ctx = ctx;
		this.#enableGnomeSearch = true;
		this.#externalCmd = null;
		this.#applyLiveConfig();
	}

	/** Re-reads `gnomeSearch` / `externalCommand` from the live module config (settings UI + `config.kdl`). */
	#applyLiveConfig(): void {
		const cfg = (this.#ctx.config ?? {}) as Record<string, unknown>;
		this.#enableGnomeSearch = cfg.gnomeSearch !== false && cfg['gnome-search'] !== false;
		const rawExt = cfg.externalCommand ?? cfg.external ?? cfg.command;
		const extRaw = Array.isArray(rawExt)
			? rawExt.map(String).join(' ').trim()
			: String(rawExt ?? '').trim();
		this.#externalCmd = extRaw || null;
		if (this.#initialized && this.#enableGnomeSearch && this.#gnomeProviders.length === 0) {
			this.#discoverGnomeSearchProviders();
		}
	}

	#ensureInitialized(): void {
		if (!this.#started || this.#initialized) return;
		this.#initialized = true;
		if (this.#deferredInitTimer !== null) {
			clearTimeout(this.#deferredInitTimer);
			this.#deferredInitTimer = null;
		}

		this.#loadFrecency();
		this.#reindexApps();
		this.#watchApplicationDirs();

		if (this.#enableGnomeSearch) {
			this.#discoverGnomeSearchProviders();
		}

		this.#registerBuiltinProviders();
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		if (typeof this.#ctx.on === 'function') {
			this.#eventUnsubs.push(
				this.#ctx.on('launcher:open', () => {
					this.#ensureInitialized();
				}),
				this.#ctx.on('launcher:omnibox', () => {
					this.#ensureInitialized();
				}),
				this.#ctx.on('launcher:toggle', () => {
					this.#ensureInitialized();
				}),
				this.#ctx.on('launcher:state', (payload: unknown) => {
					if (payload && typeof payload === 'object' && (payload as { open?: unknown }).open === true) {
						this.#ensureInitialized();
					}
				}),
				this.#ctx.on('host:setting-changed', (ev) => {
					if (ev.moduleId === 'launcher') this.#applyLiveConfig();
				}),
				this.#ctx.on('host:config-applied', () => {
					this.#applyLiveConfig();
				}),
				this.#ctx.on('worker:ready', () => {
					this.#appsSyncedToWorker = false;
					this.#syncAppsToWorker();
				})
			);
		}

		// Defer heavy desktop app indexing & GNOME SearchProvider discovery past shell startup
		this.#deferredInitTimer = setTimeout(() => {
			this.#deferredInitTimer = null;
			this.#ensureInitialized();
		}, 4_000);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#initialized = false;

		if (this.#deferredInitTimer !== null) {
			clearTimeout(this.#deferredInitTimer);
			this.#deferredInitTimer = null;
		}
		for (const unsub of this.#eventUnsubs) runSafe(unsub);
		this.#eventUnsubs = [];

		this.#querySeq++;
		if (this.#activeAbort) {
			runSafe(() => this.#activeAbort!.abort());
			this.#activeAbort = null;
		}
		if (this.#reindexTimer !== null) {
			clearTimeout(this.#reindexTimer);
			this.#reindexTimer = null;
		}
		runSafe(this.#appWatchUnsub);
		this.#appWatchUnsub = null;

		for (const unsub of this.#builtinUnsubscribes) runSafe(unsub);
		this.#builtinUnsubscribes = [];
		this.#providers.clear();
		this.#apps = [];
		this.#appsSyncedToWorker = false;
		this.#gnomeProviders = [];
		if (this.#frecencyStore) {
			runSafe(() => this.#frecencyStore!.destroy());
			this.#frecencyStore = null;
		}
	}

	#loadFrecency(): void {
		try {
			this.#frecencyStore = createShellStore<PersistedLauncherFrecency>(
				'launcher_frecency.json',
				{ counts: {}, lastUsed: {}, pinned: [] },
				{ debounceMs: 80 }
			);
			const rawStore = this.#frecencyStore as unknown as {
				current?: PersistedLauncherFrecency;
				load?: () => PersistedLauncherFrecency;
			};
			const data = rawStore.current ?? rawStore.load?.();
			const loadNumMap = (src: Record<string, number> | undefined, dest: Map<string, number>) => {
				if (!src || typeof src !== 'object') return;
				for (const [id, rawVal] of Object.entries(src)) {
					const n = Number(rawVal);
					if (id && Number.isFinite(n) && n > 0) dest.set(id, Math.round(n));
				}
			};
			loadNumMap(data?.counts, this.#usageCounts);
			loadNumMap(data?.lastUsed, this.#usageLastUsed);
			if (Array.isArray(data?.pinned)) {
				for (const id of data.pinned) {
					if (typeof id === 'string' && id) this.#pinnedIds.add(id);
				}
			}
		} catch {
			this.#frecencyStore = null;
		}
	}

	#persistFrecency(): void {
		if (!this.#frecencyStore) return;
		try {
			const entries = [...this.#usageCounts.keys()]
				.map((k) => [k, this.#getFrecencyBoost(k)] as const)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 256);
			const counts: Record<string, number> = {};
			const lastUsed: Record<string, number> = {};
			for (const [k] of entries) {
				const c = this.#usageCounts.get(k);
				if (c !== undefined) counts[k] = c;
				const t = this.#usageLastUsed.get(k);
				if (t !== undefined) lastUsed[k] = t;
			}
			const payload: PersistedLauncherFrecency = {
				counts,
				lastUsed,
				pinned: [...this.#pinnedIds].slice(0, 128)
			};
			const rawStore = this.#frecencyStore as unknown as {
				set?: (v: PersistedLauncherFrecency) => void;
				save?: (v: PersistedLauncherFrecency) => void;
			};
			if (typeof rawStore.set === 'function') rawStore.set(payload);
			else rawStore.save?.(payload);
		} catch {
			// ignore persistence error
		}
	}

	#rememberResult(result: SearchResult): void {
		if (!result?.id) return;
		this.#recentResults.set(result.id, { result, ts: Date.now() });
		if (this.#recentResults.size > 320) {
			const oldest = [...this.#recentResults.entries()]
				.sort((a, b) => a[1].ts - b[1].ts)
				.slice(0, 64)
				.map(([id]) => id);
			for (const id of oldest) this.#recentResults.delete(id);
		}
	}

	getRecentResults(): SearchResult[] {
		return [...this.#recentResults.entries()]
			.map(([id, entry]) => ({
				result: entry.result,
				ts: this.#usageLastUsed.get(id) ?? entry.ts
			}))
			.sort((a, b) => b.ts - a.ts)
			.map((entry) => entry.result)
			.slice(0, 24);
	}

	getPinnedItems(): SearchResult[] {
		const out: SearchResult[] = [];
		for (const id of this.#pinnedIds) {
			const cached = this.#recentResults.get(id)?.result;
			if (cached) out.push(cached);
		}
		return out;
	}

	togglePin(itemId: string): boolean {
		const key = String(itemId ?? '').trim();
		if (!key) return false;
		if (this.#pinnedIds.has(key)) this.#pinnedIds.delete(key);
		else this.#pinnedIds.add(key);
		const pinned = this.#pinnedIds.has(key);
		this.#persistFrecency();
		return pinned;
	}

	isPinned(itemId: string): boolean {
		return this.#pinnedIds.has(String(itemId ?? '').trim());
	}

	#getFrecencyBoost(id: string): number {
		const count = this.#usageCounts.get(id) ?? 0;
		if (count <= 0) return 0;
		const freqScore = Math.min(100, Math.round(Math.log2(1 + count) * 28));
		const ts = this.#usageLastUsed.get(id) ?? 0;
		const ageMs = ts > 0 ? Math.max(0, Date.now() - ts) : Number.POSITIVE_INFINITY;
		const recencyBonus =
			ageMs < 3_600_000
				? 75
				: ageMs < 86_400_000
					? 48
					: ageMs < 7 * 86_400_000
						? 24
						: ageMs < 30 * 86_400_000
							? 10
							: 0;
		return freqScore + recencyBonus;
	}

	recordUsage(itemId: string): void {
		const key = String(itemId ?? '').trim();
		if (!key || key.startsWith('calc:') || key.startsWith('win:')) return;
		const normKey = key.startsWith('app:') ? key.slice(4) : key;
		this.#usageCounts.set(normKey, (this.#usageCounts.get(normKey) ?? 0) + 1);
		this.#usageLastUsed.set(normKey, Date.now());
		const cached = this.#recentResults.get(key);
		if (cached) cached.ts = Date.now();
		this.#persistFrecency();
	}

	registerProvider(provider: SearchProvider): Unsubscribe {
		const subs = (provider as SearchProvider & { subProviders?: readonly SearchProvider[] }).subProviders;
		const registered: SearchProvider[] = [provider, ...(Array.isArray(subs) ? subs : [])];
		for (const p of registered) {
			this.#providers.set(p.id, p);
		}
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			for (const p of registered) {
				if (this.#providers.get(p.id) === p) {
					this.#providers.delete(p.id);
				}
			}
		};
	}

	/** Optional helper to open the configured external launcher (`vicinae` / `fuzzel`). */
	async openExternal(): Promise<boolean> {
		if (!this.#externalCmd) return false;
		const parts = parseCommandArgv(this.#externalCmd);
		if (parts.length === 0) return false;
		const bin = which(parts[0]);
		if (!bin) return false;
		const argv = [bin, ...parts.slice(1)];
		if (spawnInAppScope('external-launcher', argv)) {
			return true;
		}
		try {
			const res = await exec(argv);
			return res.ok;
		} catch {
			return false;
		}
	}

	#reindexApps(): void {
		try {
			const all = apps.list();
			const indexed: IndexedDesktopApp[] = [];
			const seen = new Set<string>();

			for (const info of all) {
				try {
					const id = info.id.trim();
					const name = info.name.trim();
					if (!name) continue;
					const key = id || name.toLowerCase();
					if (seen.has(key)) continue;
					seen.add(key);

					const description = info.description.trim();
					const executable = String(info.executable ?? '').trim();
					const keywords = info.keywords.join(' ');
					const categories = Array.isArray(info.categories) ? info.categories : [];
					const terminal = Boolean(info.terminal);
					const iconName = info.icon?.trim() || undefined;
					const desktopActions = (info.actions ?? []).map((act) => ({
						id: act.id,
						label: act.name
					}));

					indexed.push({
						id: key,
						name,
						description,
						executable,
						keywords,
						categories,
						terminal,
						iconName,
						desktopActions
					});
				} catch {
					// skip broken desktop entry
				}
			}
			indexed.sort((a, b) => a.name.localeCompare(b.name));
			this.#apps = indexed;
			this.#syncAppsToWorker();
		} catch {
			this.#apps = [];
			this.#appsSyncedToWorker = false;
		}
	}

	#syncAppsToWorker(): void {
		const bridge = this.#ctx.worker;
		if (!bridge?.running || this.#apps.length === 0) return;
		const slim = this.#apps.map((a) => ({
			id: a.id,
			name: a.name,
			...(a.executable ? { executable: a.executable } : {}),
			...(a.keywords ? { keywords: a.keywords } : {}),
			...(a.description ? { description: a.description } : {})
		}));
		void bridge
			.call('launcher', 'setAppCatalog', slim)
			.then(() => {
				if (this.#started) this.#appsSyncedToWorker = true;
			})
			.catch(() => {
				this.#appsSyncedToWorker = false;
			});
	}

	#watchApplicationDirs(): void {
		this.#appWatchUnsub?.();
		this.#appWatchUnsub = apps.watchInstalled(() => {
			if (!this.#started) return;
			if (this.#reindexTimer !== null) clearTimeout(this.#reindexTimer);
			this.#reindexTimer = setTimeout(() => {
				this.#reindexTimer = null;
				if (this.#started) this.#reindexApps();
			}, 400);
		});
	}

	#discoverGnomeSearchProviders(): void {
		const dirs = [
			'/usr/share/gnome-shell/search-providers',
			paths.data('gnome-shell', 'search-providers')
		];

		const manifests: GnomeSearchManifest[] = [];
		const seenBus = new Set<string>();

		for (const dir of dirs) {
			for (const filePath of listIniFilesInDir(dir)) {
				let raw: string;
				try {
					raw = readTextSync(filePath);
				} catch {
					continue;
				}
				if (!raw) continue;
				const kv = parseSimpleIni(raw);
				const busName = kv.BusName ?? '';
				const objectPath = kv.ObjectPath ?? '';
				const desktopId = kv.DesktopId ?? '';
				const version = Number(kv.Version ?? 2);
				const defaultDisabled = kv.DefaultDisabled?.toLowerCase() === 'true';
				if (!busName || !objectPath || version !== 2 || defaultDisabled) continue;
				if (seenBus.has(`${busName}:${objectPath}`)) continue;
				seenBus.add(`${busName}:${objectPath}`);
				manifests.push({ desktopId, busName, objectPath, defaultDisabled });
			}
		}

		this.#gnomeProviders = manifests;
	}

	#registerBuiltinProviders(): void {
		const add = (p: SearchProvider) => {
			this.#builtinUnsubscribes.push(this.registerProvider(p));
		};

		// 1. Desktop Applications
		add({
			id: 'apps',
			name: 'Applications',
			categories: ['app'],
			priority: 90,
			search: (text) => {
				const q = text.trim();
				const buildLegacyActions = (app: IndexedDesktopApp): readonly DesktopAppAction[] | undefined =>
					app.desktopActions.length > 0
						? app.desktopActions.map((act) => ({
								id: act.id,
								label: act.label,
								activate: () => this.#launchAppAction(app, act.id)
							}))
						: undefined;

				const buildAppActionPanel = (app: IndexedDesktopApp): IRActionPanel => {
					const items: IRActionPanel['items'][number][] = [
						makeCloseAction(this.#ctx, `app-open:${app.id}`, 'Launch Application', 'Play', () =>
							this.#launchApp(app)
						)
					];
					if (shouldOfferLaunchInTerminal(app)) {
						items.push(
							makeCloseAction(
								this.#ctx,
								`app-term:${app.id}`,
								'Launch in Terminal',
								'Terminal',
								() => this.#launchAppInTerminal(app),
								{ modifiers: ['ctrl', 'shift'], key: 'return' }
							)
						);
					}
					if (app.desktopActions.length > 0) {
						items.push(
							makeActionSection(
								`app-sec-acts:${app.id}`,
								'App Actions',
								app.desktopActions.map((act) =>
									makeCloseAction(this.#ctx, `app-act:${app.id}:${act.id}`, act.label, 'ArrowRight', () =>
										this.#launchAppAction(app, act.id)
									)
								)
							)
						);
					}
					items.push(
						makeActionSection(`app-sec-copy:${app.id}`, 'Copy', [
							...(app.executable
								? [
										makeCopyAction(`app-copy-exec:${app.id}`, 'Copy Executable', app.executable, {
											icon: 'Terminal',
											shortcut: { modifiers: ['ctrl', 'shift'], key: 'e' }
										})
									]
								: []),
							makeCopyAction(`app-copy-id:${app.id}`, 'Copy Desktop ID', app.id, {
								shortcut: { modifiers: ['ctrl', 'shift'], key: 'c' }
							})
						])
					);
					return { title: app.name, items };
				};

				const toAppResult = (app: IndexedDesktopApp, score: number): LauncherSearchResult => {
					const meta: IRMetadataItem[] = [
						metaLabel('Desktop ID', app.id, 'AppWindow'),
						...(app.executable ? [metaLabel('Executable', app.executable, 'Terminal')] : []),
						...(app.description ? [metaLabel('Description', app.description)] : []),
						...(app.terminal ? [metaLabel('Terminal', 'Yes', 'Terminal')] : [])
					];
					return {
						id: `app:${app.id}`,
						provider: 'apps',
						title: app.name,
						subtitle: app.description || app.executable || undefined,
						copyValue: app.executable || app.id,
						icon: app.iconName,
						score,
						category: 'app',
						accessories: app.terminal ? [{ tag: 'Terminal' }] : [{ text: 'Application' }],
						detail: {
							markdown: `### ${app.name}${app.description ? `\n\n${app.description}` : ''}`,
							metadata: meta
						},
						actions: buildLegacyActions(app),
						actionPanel: buildAppActionPanel(app),
						activate: () => this.#launchApp(app)
					};
				};

				if (!q) {
					const ranked = [...this.#apps].sort(
						(a, b) =>
							this.#getFrecencyBoost(b.id) - this.#getFrecencyBoost(a.id) ||
							a.name.localeCompare(b.name)
					);
					return ranked.slice(0, 16).map((app, i) => toAppResult(app, 500 + this.#getFrecencyBoost(app.id) - i));
				}

				const scoreAppsLocally = (): LauncherSearchResult[] => {
					const localOut: LauncherSearchResult[] = [];
					for (const app of this.#apps) {
						const nameScore = fuzzyScore(q, app.name);
						const execScore = app.executable ? Math.round(fuzzyScore(q, app.executable) * 0.85) : 0;
						const kwScore = app.keywords ? Math.round(fuzzyScore(q, app.keywords) * 0.78) : 0;
						const descScore = app.description ? Math.round(fuzzyScore(q, app.description) * 0.6) : 0;
						const best = Math.max(nameScore, execScore, kwScore, descScore);
						if (best <= 0) continue;
						const boost = Math.min(140, this.#getFrecencyBoost(app.id));
						localOut.push(toAppResult(app, best + boost));
					}
					return localOut;
				};

				if (this.#appsSyncedToWorker && this.#ctx.worker?.running) {
					return (async (): Promise<LauncherSearchResult[]> => {
						let timer: ReturnType<typeof setTimeout> | null = null;
						try {
							const workerCall = this.#ctx.worker!.call<
								Array<{ readonly id: string; readonly score: number }>
							>('launcher', 'searchApps', q, 48);
							const timeout = new Promise<null>((resolve) => {
								timer = setTimeout(() => resolve(null), 800);
							});
							const hits = await Promise.race([workerCall, timeout]);
							if (hits === null) {
								workerCall.catch(() => {});
								this.#appsSyncedToWorker = false;
							} else if (Array.isArray(hits)) {
								const byId = new Map<string, IndexedDesktopApp>();
								for (const a of this.#apps) byId.set(a.id, a);
								const out: LauncherSearchResult[] = [];
								for (const h of hits) {
									const app = byId.get(h.id);
									if (!app) continue;
									const boost = Math.min(140, this.#getFrecencyBoost(app.id));
									out.push(toAppResult(app, h.score + boost));
								}
								return out;
							}
						} catch {
							this.#appsSyncedToWorker = false;
						} finally {
							if (timer) clearTimeout(timer);
						}
						return scoreAppsLocally();
					})();
				}

				return scoreAppsLocally();
			}
		});

		// 2. Safe Calculator & Unit Converter (ZERO eval()!)
		add({
			id: 'calc',
			name: 'Calculator',
			categories: ['calc'],
			priority: 100,
			search: (text) => {
				const evalRes = evaluateMathOrUnit(text);
				if (!evalRes) return [];

				const intMatch = /^-?\d+$/.exec(evalRes.result);
				const intVal = intMatch ? Number(evalRes.result) : Number.NaN;
				const isSafeInt = Number.isSafeInteger(intVal);
				const hexVal = isSafeInt ? `0x${(intVal >>> 0).toString(16).toUpperCase()}` : undefined;
				const binVal = isSafeInt && Math.abs(intVal) <= 0xffffffff ? `0b${(intVal >>> 0).toString(2)}` : undefined;

				const metadata: IRMetadataItem[] = [
					metaLabel('Expression', evalRes.expression),
					{ kind: 'label', title: 'Result', text: { value: evalRes.result, color: 'green' }, icon: 'Calculator' },
					...(hexVal ? [metaLabel('Hexadecimal', hexVal)] : []),
					...(binVal ? [metaLabel('Binary', binVal)] : []),
					{ kind: 'separator' },
					metaLabel('Copy', 'Enter or Ctrl+C')
				];

				const panelItems: IRActionPanel['items'][number][] = [
					makeCopyAction('calc-copy-result', 'Copy Result', evalRes.result, {
						shortcut: { modifiers: ['ctrl'], key: 'c' }
					}),
					makeCopyAction('calc-copy-expr', 'Copy Expression & Result', `${evalRes.expression} = ${evalRes.result}`, {
						icon: 'Document',
						shortcut: { modifiers: ['ctrl', 'shift'], key: 'c' }
					})
				];

				if (hexVal || binVal) {
					const fmtItems: IRAction[] = [
						...(hexVal ? [makeCopyAction('calc-copy-hex', `Copy Hex (${hexVal})`, hexVal, { icon: 'Code' })] : []),
						...(binVal ? [makeCopyAction('calc-copy-bin', `Copy Binary (${binVal})`, binVal, { icon: 'Code' })] : [])
					];
					panelItems.push({
						kind: 'submenu',
						id: 'calc-formats',
						title: 'Other Formats',
						icon: 'Code',
						items: fmtItems
					});
				}

				return [
					{
						id: `calc:${evalRes.result}`,
						provider: 'calc',
						title: evalRes.result,
						subtitle: `${evalRes.expression} — Press Enter to copy`,
						copyValue: evalRes.result,
						icon: 'accessories-calculator',
						irIcon: 'Calculator',
						score: 1200,
						category: 'calc',
						accessories: [{ tag: { value: 'Result', color: 'blue' } }, { text: '↵ Copy' }],
						detail: {
							markdown: `# ${evalRes.result}\n\n> ${evalRes.expression}`,
							metadata
						},
						actionPanel: {
							title: evalRes.result,
							items: panelItems
						},
						activate: () => {
							clipboard.writeText(evalRes.result);
						}
					}
				];
			}
		});

		// 3. Open Windows & Workspaces (via optional 'compositor' provider)
		add({
			id: 'windows',
			name: 'Open Windows',
			categories: ['window'],
			priority: 85,
			search: (text, category) => {
				const comp = this.#ctx.useOptional<CompositorContract>('compositor');
				if (!comp) return [];
				const trimmed = text.trim();
				const wsPrefix = /^(?:ws:|workspace\s+)/i.test(trimmed);
				const winPrefix = /^(?:w|win):/i.test(trimmed);
				const q = wsPrefix
					? trimmed.replace(/^(?:ws:|workspace\s+)/i, '').trim()
					: winPrefix
						? trimmed.replace(/^(?:w|win):/i, '').trim()
						: trimmed;

				const out: LauncherSearchResult[] = [];
				const wsById = new Map((comp.workspaces ?? []).map((ws) => [ws.id, ws]));

				// Direct workspace jump ("ws:2", "ws:dock", "workspace 3")
				if (wsPrefix && Array.isArray(comp.workspaces)) {
					for (const ws of comp.workspaces) {
						const wsTitle = ws.name ? `Workspace ${ws.idx}: ${ws.name}` : `Workspace ${ws.idx}`;
						const hay = `${ws.idx} ${ws.name ?? ''} ${ws.output ?? ''}`;
						const score = !q ? (ws.focused ? 960 : 900 - ws.idx) : fuzzyScore(q, hay);
						if (q && score <= 0) continue;

						const wsMeta: IRMetadataItem[] = [
							{ kind: 'label', title: 'Workspace', text: String(ws.idx), icon: 'AppWindowGrid2x2' }
						];
						if (ws.name) wsMeta.push({ kind: 'label', title: 'Name', text: ws.name });
						if (ws.output) wsMeta.push({ kind: 'label', title: 'Display', text: ws.output, icon: 'Monitor' });
						if (Number.isFinite(ws.windowCount)) {
							wsMeta.push({ kind: 'label', title: 'Windows', text: String(ws.windowCount) });
						}
						wsMeta.push({
							kind: 'tagList',
							title: 'Status',
							tags: [
								ws.focused
									? { text: 'Focused', color: 'green' }
									: ws.active
										? { text: 'Active', color: 'blue' }
										: { text: 'Inactive', color: 'secondary' },
								...(ws.urgent ? [{ text: 'Urgent', color: 'red' as const }] : [])
							]
						});

						out.push({
							id: `ws:${ws.id}`,
							provider: 'windows',
							title: wsTitle,
							subtitle: ws.output
								? `${ws.output}${ws.focused ? ' · Active' : ''}`
								: ws.focused
									? 'Active workspace'
									: 'Switch workspace',
							icon: 'view-grid',
							irIcon: 'AppWindowGrid2x2',
							score: q ? score + 220 : score,
							category: 'window',
							accessories: [
								...(ws.focused ? [{ tag: { value: 'Active', color: 'green' as const } }] : []),
								...(ws.output ? [{ text: ws.output }] : [])
							],
							detail: {
								markdown: `### ${wsTitle}\n\nJump to workspace${ws.output ? ` on **${ws.output}**` : ''}.`,
								metadata: wsMeta
							},
							actionPanel: {
								title: wsTitle,
								items: [
									makeCloseAction(this.#ctx, `ws-focus:${ws.id}`, 'Switch to Workspace', 'ArrowRight', () =>
										comp.focusWorkspace(ws.name || ws.idx)
									)
								]
							},
							activate: () => comp.focusWorkspace(ws.name || ws.idx)
						});
					}
					return out;
				}

				if (!Array.isArray(comp.windows) || comp.windows.length === 0) return [];
				for (const win of comp.windows) {
					const label = win.title || win.appId || `Window ${win.id}`;
					let score: number;
					if (!q) {
						if (!winPrefix && category !== 'window') continue;
						score = win.focused ? 780 : 700;
					} else {
						const titleScore = fuzzyScore(q, win.title);
						const appScore = Math.round(fuzzyScore(q, win.appId) * 0.9);
						score = Math.max(titleScore, appScore);
						if (score <= 0) continue;
						score = winPrefix ? score + 160 : Math.round(score * 0.96);
					}
					const ws = win.workspaceId !== null ? wsById.get(win.workspaceId) : undefined;
					const wsTag = ws ? (ws.name ? ws.name : `WS ${ws.idx}`) : undefined;
					const subParts = [win.appId, wsTag, win.output].filter(Boolean);

					const stateTags: Array<{ text: string; color?: string }> = [
						win.focused ? { text: 'Focused', color: 'green' } : { text: 'Background', color: 'secondary' },
						win.floating ? { text: 'Floating', color: 'blue' } : { text: 'Tiled', color: 'secondary' }
					];
					if (win.fullscreen) stateTags.push({ text: 'Fullscreen', color: 'purple' });
					if (win.urgent) stateTags.push({ text: 'Urgent', color: 'red' });

					const winMeta: IRMetadataItem[] = [
						metaLabel('Application', win.appId || 'Unknown', win.appId || 'AppWindow'),
						metaLabel('Workspace', wsTag ?? 'Unassigned', 'AppWindowGrid2x2'),
						metaLabel('Display', win.output ?? 'Default', 'Monitor'),
						{ kind: 'separator' },
						{ kind: 'tagList', title: 'State', tags: stateTags },
						...(win.pid !== undefined ? [metaLabel('PID', String(win.pid))] : [])
					];

					const winAccessories: LauncherSearchResult['accessories'] = [
						...(win.focused
							? [{ tag: { value: 'Focused', color: 'green' as const } }]
							: win.urgent
								? [{ tag: { value: 'Urgent', color: 'red' as const } }]
								: []),
						...(wsTag ? [{ text: wsTag }] : [])
					];
					const floatLabel = win.floating ? 'Tile Window' : 'Toggle Floating';
					const fsLabel = win.fullscreen ? 'Exit Fullscreen' : 'Toggle Fullscreen';

					out.push({
						id: `win:${win.id}`,
						provider: 'windows',
						title: label,
						subtitle: subParts.length > 0 ? subParts.join(' · ') : undefined,
						copyValue: win.title || win.appId,
						icon: win.iconName || win.appId || 'window',
						score,
						category: 'window',
						accessories: winAccessories.length > 0 ? winAccessories : [{ text: 'Window' }],
						detail: {
							markdown: `### ${label}${win.appId ? `\n\n\`${win.appId}\`` : ''}`,
							metadata: winMeta
						},
						actions: [
							{ id: `win-float:${win.id}`, label: floatLabel, activate: () => comp.toggleWindowFloating(win.id) },
							{ id: `win-fs:${win.id}`, label: fsLabel, activate: () => comp.toggleWindowFullscreen(win.id) },
							{ id: `win-close:${win.id}`, label: 'Close Window', activate: () => comp.closeWindow(win.id) }
						],
						actionPanel: {
							title: label,
							items: [
								makeCloseAction(this.#ctx, `win-focus:${win.id}`, 'Focus Window', 'AppWindow', () =>
									comp.focusWindow(win.id)
								),
								makeActionSection(`win-sec-layout:${win.id}`, 'Layout', [
									makeCallbackAction(`win-float:${win.id}`, floatLabel, 'Layers', () => comp.toggleWindowFloating(win.id), {
										shortcut: { modifiers: ['ctrl'], key: 'f' }
									}),
									makeCallbackAction(`win-fs:${win.id}`, fsLabel, 'Monitor', () => comp.toggleWindowFullscreen(win.id), {
										shortcut: { modifiers: ['ctrl', 'shift'], key: 'f' }
									})
								]),
								makeActionSection(`win-sec-manage:${win.id}`, 'Manage', [
									makeCopyAction(`win-copy:${win.id}`, 'Copy Window Title', label, {
										shortcut: { modifiers: ['ctrl'], key: 'c' }
									}),
									makeCallbackAction(`win-close:${win.id}`, 'Close Window', 'XmarkCircle', () => comp.closeWindow(win.id), {
										style: 'destructive',
										shortcut: { modifiers: ['ctrl'], key: 'x' }
									})
								])
							]
						},
						activate: () => comp.focusWindow(win.id)
					});
				}
				return out;
			}
		});

		// 4. Clipboard History (via optional 'clipboard' provider)
		add({
			id: 'clipboard',
			name: 'Clipboard',
			categories: ['clipboard'],
			priority: 70,
			search: (text, category) => {
				const clip = this.#ctx.useOptional<ClipboardContract>('clipboard');
				if (!clip || !Array.isArray(clip.entries) || clip.entries.length === 0) return [];

				const trimmed = text.trim();
				const explicitPrefix = /^(?:cb|clip):/i.test(trimmed);
				const queryBody = explicitPrefix ? trimmed.replace(/^(?:cb|clip):/i, '').trim() : trimmed;

				if (!explicitPrefix && category !== 'clipboard' && queryBody.length < 2) {
					return [];
				}

				const out: SearchResult[] = [];
				for (let i = 0; i < clip.entries.length; i++) {
					const entry = clip.entries[i];
					const hay = entry.preview || entry.text || entry.mime;
					let score: number;
					if (!queryBody) {
						score = (entry.pinned ? 820 : 700) - i;
					} else {
						const s = fuzzyScore(queryBody, hay);
						if (s <= 0) continue;
						score = explicitPrefix || category === 'clipboard' ? s + 100 : Math.round(s * 0.72);
					}
					const imgPath =
						entry.kind === 'image' && typeof entry.imagePath === 'string' && entry.imagePath.trim()
							? entry.imagePath.trim()
							: undefined;
					const rawText = entry.text ?? entry.preview ?? '';
					const trimmedText = rawText.trim();
					const swatch = entry.kind === 'text' ? parseColorSwatch(trimmedText) : null;
					const isUrl = entry.kind === 'text' && /^https?:\/\/\S+$/i.test(trimmedText);
					const relTime = formatRelativeTime(entry.timestamp);

					const statusTag: IRMetadataItem = {
						kind: 'tagList',
						title: 'Status',
						tags: [
							entry.pinned
								? { text: 'Pinned', color: 'yellow', icon: 'Pin' }
								: { text: 'Recent', color: 'secondary' }
						]
					};
					const copiedMeta: IRMetadataItem[] = relTime
						? [{ kind: 'label', title: 'Copied', text: relTime, icon: 'Clock' }]
						: [];

					let detail: IRListItemDetail;
					if (imgPath) {
						detail = {
							markdown: `![Clipboard Image](${imgPath})`,
							metadata: [
								{ kind: 'label', title: 'Type', text: entry.mime || 'Image', icon: 'Image' },
								{ kind: 'label', title: 'Size', text: formatFileSize(entry.size) },
								...copiedMeta,
								statusTag,
								{ kind: 'label', title: 'Path', text: imgPath }
							]
						};
					} else if (swatch) {
						detail = {
							markdown: makeSafeCodeFence(trimmedText),
							metadata: [
								{
									kind: 'label',
									title: 'Color',
									text: { value: swatch.hex, color: swatch.css },
									icon: { source: 'Circle', tintColor: swatch.css }
								},
								{ kind: 'label', title: 'RGB', text: swatch.rgb },
								{ kind: 'label', title: 'HSL', text: swatch.hsl },
								...copiedMeta,
								statusTag
							]
						};
					} else {
						const lineCount = rawText ? rawText.split(/\r?\n/).length : 0;
						const wordCount = trimmedText ? trimmedText.split(/\s+/).length : 0;
						const snippet = rawText.slice(0, 2400);
						const md = isUrl
							? `[${trimmedText}](${trimmedText})\n\n${makeSafeCodeFence(snippet)}`
							: makeSafeCodeFence(snippet);
						const clipMeta: IRMetadataItem[] = [
							{
								kind: 'label',
								title: 'Type',
								text: isUrl ? 'URL' : lineCount > 1 ? 'Multi-line Text' : 'Text',
								icon: isUrl ? 'Globe' : 'Text'
							},
							{ kind: 'label', title: 'Length', text: `${rawText.length} chars · ${wordCount} words` },
							...(lineCount > 1 ? [{ kind: 'label' as const, title: 'Lines', text: String(lineCount) }] : []),
							...copiedMeta,
							statusTag
						];
						detail = { markdown: md, metadata: clipMeta };
					}

					const clipPanelItems: IRActionPanel['items'][number][] = [
						makeCloseAction(this.#ctx, `clip-copy:${entry.id}`, 'Copy to Clipboard', 'CopyClipboard', () =>
							clip.select(entry.id)
						),
						makeCloseAction(
							this.#ctx,
							`clip-paste:${entry.id}`,
							'Paste',
							'Clipboard',
							() => clip.select(entry.id),
							{ modifiers: ['ctrl', 'shift'], key: 'v' }
						)
					];
					if (isUrl) {
						clipPanelItems.push({
							kind: 'action',
							id: `clip-open-url:${entry.id}`,
							title: 'Open URL in Browser',
							icon: 'Globe',
							actionType: 'openInBrowser',
							url: trimmedText
						});
					}
					if (swatch) {
						clipPanelItems.push({
							kind: 'submenu',
							id: `clip-color-fmts:${entry.id}`,
							title: 'Copy Color Format',
							icon: 'Brush',
							items: [
								makeCopyAction(`clip-hex:${entry.id}`, `Copy Hex (${swatch.hex})`, swatch.hex),
								makeCopyAction(`clip-rgb:${entry.id}`, `Copy RGB (${swatch.rgb})`, swatch.rgb),
								makeCopyAction(`clip-hsl:${entry.id}`, `Copy HSL (${swatch.hsl})`, swatch.hsl)
							]
						});
					}
					clipPanelItems.push(
						makeActionSection(`clip-sec-manage:${entry.id}`, 'Manage', [
							makeCallbackAction(
								`clip-pin:${entry.id}`,
								entry.pinned ? 'Unpin Entry' : 'Pin Entry',
								'Pin',
								() => clip.togglePin(entry.id),
								{ shortcut: { modifiers: ['ctrl', 'shift'], key: 'p' } }
							),
							makeCallbackAction(`clip-rm:${entry.id}`, 'Delete Entry', 'Trash', () => clip.remove(entry.id), {
								style: 'destructive',
								shortcut: { modifiers: ['ctrl'], key: 'x' }
							})
						])
					);

					const clipAccessories: NonNullable<LauncherSearchResult['accessories']> = [
						...(entry.pinned ? [{ icon: 'Pin', tag: { value: 'Pinned', color: 'yellow' as const } }] : []),
						...(swatch ? [{ tag: { value: swatch.hex, color: swatch.css } }] : []),
						...(entry.timestamp ? [{ date: new Date(entry.timestamp) }] : [])
					];

					const clipItem: LauncherSearchResult = {
						id: `clip:${entry.id}`,
						provider: 'clipboard',
						title: entry.preview || (entry.kind === 'image' ? 'Image' : 'Clipboard Entry'),
						subtitle: entry.pinned ? `Pinned · ${entry.mime}` : entry.mime,
						copyValue: entry.text || entry.preview,
						icon: imgPath ?? (entry.kind === 'image' ? 'image-x-generic' : 'edit-paste'),
						irIcon: swatch
							? { source: 'Circle', tintColor: swatch.css }
							: imgPath ?? (entry.kind === 'image' ? 'Image' : isUrl ? 'Globe' : 'Clipboard'),
						imagePath: imgPath,
						score,
						category: 'clipboard',
						accessories: clipAccessories,
						detail,
						actionPanel: {
							title: entry.kind === 'image' ? 'Clipboard Image' : 'Clipboard Entry',
							items: clipPanelItems
						},
						actions: [
							{
								id: `clip-pin:${entry.id}`,
								label: entry.pinned ? 'Unpin Entry' : 'Pin Entry',
								activate: () => clip.togglePin(entry.id)
							},
							{
								id: `clip-rm:${entry.id}`,
								label: 'Delete Entry',
								activate: () => clip.remove(entry.id)
							}
						],
						activate: () => clip.select(entry.id)
					};
					out.push(clipItem);
				}
				return out.slice(0, explicitPrefix || category === 'clipboard' ? 16 : 6);
			}
		});

		// 5. Files & Path Search (non-blocking fd + directory browser)
		add({
			id: 'files',
			name: 'Files',
			categories: ['file'],
			priority: 68,
			search: async (text, category, signal) => {
				const trimmed = text.trim();
				const explicitPrefix = /^(?:f|file):/i.test(trimmed);
				const isPathQuery = trimmed.startsWith('/') || trimmed.startsWith('~/') || trimmed === '~';
				if (!explicitPrefix && !isPathQuery && category !== 'file') {
					if (trimmed.length < 3) return [];
					if (/^(?:cb|clip|w|win|ws|workspace|:|emoji:|icon:|nf:)/i.test(trimmed)) return [];
					if (evaluateMathOrUnit(trimmed) !== null) return [];
				}

				const home = paths.home();
				const candidates: Array<{ fullPath: string; name: string; kindHint: 'file' | 'directory' | 'symlink' | 'other'; score: number }> = [];

				const scanDir = async (dir: string, leaf: string, dirScore: number, fileScore: number, bonus: number) => {
					try {
						const entries = await listDir(dir);
						if (signal?.aborted) return;
						for (const ent of entries) {
							if (!leaf && ent.name.startsWith('.')) continue;
							const s = leaf ? fuzzyScore(leaf, ent.name) : ent.kind === 'directory' ? dirScore : fileScore;
							if (leaf && s <= 0) continue;
							candidates.push({ fullPath: ent.path, name: ent.name, kindHint: ent.kind, score: s + bonus });
						}
					} catch {
						// ignore missing or unreadable directory
					}
				};

				if (isPathQuery) {
					const expanded =
						trimmed === '~' ? `${home}/` : trimmed.startsWith('~/') ? `${home}/${trimmed.slice(2)}` : trimmed;
					const lastSlash = expanded.lastIndexOf('/');
					await scanDir(lastSlash <= 0 ? '/' : expanded.slice(0, lastSlash), expanded.slice(lastSlash + 1), 860, 820, 120);
				} else {
					const qBody = explicitPrefix ? trimmed.replace(/^(?:f|file):/i, '').trim() : trimmed;
					if (!qBody) {
						await scanDir(home, '', 760, 720, 0);
					} else {
						const fdBin = which('fd');
						if (!fdBin) return [];
						const maxResults = explicitPrefix || category === 'file' ? '12' : '6';
						try {
							const res = await exec(
								[fdBin, '--max-results', maxResults, '--max-depth', '5', '--ignore-case', '--', qBody, home],
								{ signal, timeoutMs: 450, isolate: false }
							);
							if (signal?.aborted || !res.ok || !res.stdout) return [];
							for (const rawLine of res.stdout.split(/\r?\n/)) {
								const cleanPath = rawLine.trim().replace(/\/+$/, '');
								if (!cleanPath) continue;
								const name = cleanPath.split('/').pop() ?? cleanPath;
								const nameScore = fuzzyScore(qBody, name);
								const pathScore = Math.round(fuzzyScore(qBody, cleanPath) * 0.72);
								const base = Math.max(nameScore, pathScore, 320);
								const score =
									explicitPrefix || category === 'file'
										? base + 120
										: Math.min(460, Math.round(base * 0.58));
								candidates.push({
									fullPath: cleanPath,
									name,
									kindHint: rawLine.trim().endsWith('/') ? 'directory' : 'file',
									score
								});
							}
						} catch {
							return [];
						}
					}
				}

				candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
				const top = candidates.slice(0, explicitPrefix || isPathQuery || category === 'file' ? 12 : 6);

				const enriched = await Promise.all(
					top.map(async (cand): Promise<SearchResult | null> => {
						if (signal?.aborted) return null;
						const st = await stat(cand.fullPath, { signal }).catch(() => null);
						if (signal?.aborted) return null;

						const kind = st?.kind ?? cand.kindHint;
						const isDir = kind === 'directory';
						const isImg = !isDir && IMAGE_FILE_RE.test(cand.name);
						const isText = !isDir && TEXT_FILE_RE.test(cand.name);
						const slash = cand.fullPath.lastIndexOf('/');
						const parentDir = slash > 0 ? cand.fullPath.slice(0, slash) : '/';
						const displayPath = cand.fullPath.startsWith(home)
							? `~${cand.fullPath.slice(home.length)}`
							: cand.fullPath;
						const relDir = parentDir.startsWith(home)
							? (parentDir.length === home.length ? '~' : `~${parentDir.slice(home.length)}`)
							: parentDir;
						const typeLabel = detectFileTypeLabel(cand.name, kind);
						const sizeStr = !isDir && st ? formatFileSize(st.size) : '';
						const modStr = st?.mtimeMs ? formatRelativeTime(st.mtimeMs) : '';

						let markdown = `### ${cand.name}\n\n\`${displayPath}\``;
						if (isImg) {
							markdown = `![${cand.name}](${cand.fullPath})`;
						} else if (isText && st && st.size > 0 && st.size <= 131_072) {
							try {
								const raw = await readText(cand.fullPath, { signal });
								if (raw) {
									const ext = cand.name.includes('.') ? cand.name.split('.').pop()?.toLowerCase() ?? '' : '';
									markdown = makeSafeCodeFence(raw.slice(0, 1400), ext);
								}
							} catch {
								// keep summary markdown
							}
						}

						const fileMeta: IRMetadataItem[] = [
							{ kind: 'label', title: 'Name', text: cand.name },
							{ kind: 'label', title: 'Type', text: typeLabel },
							...(sizeStr ? [{ kind: 'label' as const, title: 'Size', text: sizeStr }] : []),
							...(modStr ? [{ kind: 'label' as const, title: 'Modified', text: modStr, icon: 'Clock' }] : []),
							{ kind: 'label', title: 'Path', text: displayPath },
							...(st?.readonly
								? [{ kind: 'tagList' as const, title: 'Permissions', tags: [{ text: 'Read-only', color: 'orange' as const }] }]
								: [])
						];

						return {
							id: `file:${cand.fullPath}`,
							provider: 'files',
							title: cand.name,
							subtitle: relDir,
							copyValue: cand.fullPath,
							icon: isDir ? 'folder' : isImg ? cand.fullPath : 'text-x-generic',
							irIcon: isDir ? 'Folder' : isImg ? cand.fullPath : 'Document',
							score: cand.score,
							category: 'file',
							accessories: [
								{ tag: isDir ? 'Folder' : typeLabel.split(' ')[0] },
								...(sizeStr ? [{ text: sizeStr }] : [])
							],
							detail: {
								markdown,
								metadata: fileMeta
							},
							actionPanel: {
								title: cand.name,
								items: [
									{
										kind: 'action',
										id: `file-open:${cand.fullPath}`,
										title: isDir ? 'Open Folder' : 'Open File',
										icon: isDir ? 'Folder' : 'ArrowNe',
										actionType: 'open',
										target: cand.fullPath
									},
									{
										kind: 'action',
										id: `file-parent:${cand.fullPath}`,
										title: 'Open Parent Folder',
										icon: 'Finder',
										shortcut: { modifiers: ['ctrl', 'shift'], key: 'o' },
										actionType: 'showInFinder',
										target: cand.fullPath
									},
									makeActionSection(`file-sec-copy:${cand.fullPath}`, 'Copy', [
										makeCopyAction(`file-copy-path:${cand.fullPath}`, 'Copy Path', cand.fullPath, {
											shortcut: { modifiers: ['ctrl', 'shift'], key: '.' }
										}),
										makeCopyAction(`file-copy-name:${cand.fullPath}`, 'Copy Name', cand.name, {
											icon: 'Text',
											shortcut: { modifiers: ['ctrl', 'shift'], key: 'c' }
										})
									])
								]
							},
							activate: () => {
								openUriInAppScope(cand.fullPath);
							}
						};
					})
				);

				return enriched.filter((r): r is SearchResult => r !== null);
			}
		});

		// 6. Curated 200+ Emoji & NerdFont Quick Search
		add({
			id: 'emoji',
			name: 'Emoji & Symbols',
			categories: ['emoji'],
			priority: 65,
			search: (text, category) => {
				const trimmed = text.trim();
				const explicitPrefix = /^(?::|emoji:|icon:|nf:)/i.test(trimmed);
				const q = explicitPrefix ? trimmed.replace(/^(?::|emoji:|icon:|nf:)/i, '').trim() : trimmed;

				if (!explicitPrefix && category !== 'emoji' && q.length < 2) {
					return [];
				}

				const out: SearchResult[] = [];
				for (let i = 0; i < EMOJI_AND_SYMBOLS.length; i++) {
					const item = EMOJI_AND_SYMBOLS[i];
					let score: number;
					if (!q) {
						score = 600 - i;
					} else {
						const nameScore = fuzzyScore(q, item.name);
						const tagScore = Math.round(fuzzyScore(q, item.tags) * 0.92);
						const best = Math.max(nameScore, tagScore);
						if (best <= 0) continue;
						score = explicitPrefix || category === 'emoji' ? best + 120 : Math.round(best * 0.5);
					}
					out.push({
						id: `emoji:${i}:${item.name}`,
						provider: 'emoji',
						title: `${item.glyph}  ${item.name}`,
						subtitle: 'Copy to clipboard',
						copyValue: item.glyph,
						icon: item.glyph,
						score,
						category: 'emoji',
						actionPanel: {
							title: item.name,
							items: [
								makeCopyAction(`emoji-copy:${i}`, 'Copy Symbol', item.glyph),
								makeCopyAction(`emoji-copy-name:${i}`, 'Copy Name', item.name, { icon: 'Text' })
							]
						},
						activate: () => {
							clipboard.writeText(item.glyph);
						}
					});
				}
				return out
					.sort((a, b) => b.score - a.score)
					.slice(0, explicitPrefix || category === 'emoji' ? 20 : 4);
			}
		});

		// 7. Shell Actions (plus optional external launcher bridge)
		add({
			id: 'actions',
			name: 'Shell Actions',
			categories: ['action'],
			priority: 80,
			search: (text, category) => {
				const q = text.trim();
				const actions = this.#buildShellActions();
				const out: SearchResult[] = [];

				for (let i = 0; i < actions.length; i++) {
					const act = actions[i];
					let score: number;
					if (!q) {
						if (category !== 'action') continue;
						score = 680 - i;
					} else {
						const titleScore = fuzzyScore(q, act.title);
						const kwScore = Math.round(fuzzyScore(q, act.keywords) * 0.88);
						const best = Math.max(titleScore, kwScore);
						if (best <= 0) continue;
						score = best;
					}
					out.push({
						id: `action:${act.id}`,
						provider: 'actions',
						title: act.title,
						subtitle: act.subtitle,
						icon: act.icon,
						score,
						category: 'action',
						...(act.openView ? { openView: act.openView } : {}),
						activate: act.run
					});
				}
				return out;
			}
		});
	}

	#launchApp(app: IndexedDesktopApp): void {
		this.recordUsage(app.id);
		if (launchDesktopAppInScope(app.id, undefined)) {
			return;
		}
		const execArgv = app.executable ? parseCommandArgv(app.executable) : [];
		if (execArgv.length > 0 && spawnInAppScope(app.id, execArgv)) {
			return;
		}
		if (apps.launch(app.id)) {
			return;
		}
		if (execArgv.length > 0) {
			void exec(['setsid', '--fork', ...execArgv]).catch(() => {});
		}
	}

	#launchAppInTerminal(app: IndexedDesktopApp): void {
		this.recordUsage(app.id);
		const termArgv = app.executable ? buildTerminalLaunchArgv(app.executable) : null;
		if (termArgv && termArgv.length > 0) {
			if (spawnInAppScope(`${app.id}-term`, termArgv)) {
				return;
			}
			void exec(['setsid', '--fork', ...termArgv]).catch(() => {});
			return;
		}
		this.#launchApp(app);
	}

	#launchAppAction(app: IndexedDesktopApp, actionId: string): void {
		this.recordUsage(app.id);
		if (launchDesktopActionInScope(app.id, undefined, actionId)) {
			return;
		}
		if (apps.launchAction?.(app.id, actionId)) {
			return;
		}
		this.#launchApp(app);
	}

	#buildShellActions(): Array<{
		id: string;
		title: string;
		subtitle: string;
		icon: string;
		keywords: string;
		run: () => void | Promise<void>;
		openView?: () => Promise<IRViewNode>;
	}> {
		const session = this.#ctx.useOptional<SessionContract>('session');
		const comp = this.#ctx.useOptional<CompositorContract>('compositor');
		const notifs = this.#ctx.useOptional<NotificationsContract>('notifications');
		const nightLight = this.#ctx.useOptional<NightLightContract>('night-light');
		const net = this.#ctx.useOptional<NetworkContract>('network');

		type ShellActionSpec = {
			id: string;
			title: string;
			subtitle: string;
			icon: string;
			keywords: string;
			run: () => void | Promise<void>;
			openView?: () => Promise<IRViewNode>;
		};
		const act = (
			id: string,
			title: string,
			subtitle: string,
			icon: string,
			keywords: string,
			run: () => void | Promise<void>
		): ShellActionSpec => ({ id, title, subtitle, icon, keywords, run });

		const emitAct = (
			id: string,
			title: string,
			subtitle: string,
			icon: string,
			keywords: string,
			event: string,
			payload?: unknown
		): ShellActionSpec =>
			act(id, title, subtitle, icon, keywords, () => {
				if (payload !== undefined) this.#ctx.emit(event, payload);
				else this.#ctx.emit(event);
			});

		const list: ShellActionSpec[] = [
			emitAct('lock', 'Lock Session', 'Engage Wayland session lockscreen', 'system-lock-screen', 'lock screen sleep secure', 'lock:engage'),
			act('suspend', 'Suspend', 'Put the computer to sleep', 'system-suspend', 'suspend sleep standby', () => session?.suspend()),
			act('reboot', 'Reboot', 'Restart the system', 'system-reboot', 'reboot restart power', () => session?.reboot()),
			act('poweroff', 'Power Off', 'Shut down the computer', 'system-shutdown', 'power off shutdown halt', () => session?.powerOff()),
			act(
				'toggle-dnd',
				notifs?.dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb',
				'Toggle desktop notification popups',
				'notifications-disabled',
				'dnd do not disturb mute notifications quiet focus',
				() => notifs?.setDnd(!notifs.dnd)
			),
			act(
				'toggle-night-light',
				nightLight?.enabled ? 'Disable Night Light' : 'Enable Night Light',
				'Toggle warm display color temperature',
				'night-light',
				'night light blue filter gamma temperature warm redshift',
				() => nightLight?.setEnabled(!nightLight.enabled)
			),
			act(
				'restart-extensions',
				'Restart Extension Host',
				'Reset Raycast / Vicinae extension sessions and reload commands',
				'view-refresh',
				'extension raycast vicinae restart reload reset host commands',
				async () => {
					try {
						await this.#ctx.worker?.call('launcher', 'extRestart');
					} catch {
						// ignore when worker unavailable
					}
				}
			),
			{
				...act(
					'extension-logs',
					'Extension Host Logs',
					'Inspect recent Raycast / Vicinae extension runtime errors and activity',
					'article',
					'extension logs debug errors diagnostics raycast vicinae host console',
					() => {}
				),
				openView: async () => {
					let logs: string[] = [];
					try {
						const res = await this.#ctx.worker?.call<string[]>('launcher', 'extGetLogs');
						if (Array.isArray(res)) logs = res.map(String);
					} catch {
						// ignore
					}
					const body = logs.length
						? makeSafeCodeFence(logs.join('\n'))
						: 'No extension host activity has been recorded yet.';
					return {
						type: 'detail',
						navigationTitle: 'Extension Host Logs',
						markdown: `## Extension Host Logs\n\n${body}`
					};
				}
			},
			emitAct('switch-theme', 'Switch Theme', 'Cycle shell color scheme / aesthetic skin', 'preferences-desktop-theme', 'theme dark light style skin color appearance', 'shell:switch-theme'),
			emitAct('screenshot', 'Screenshot', 'Capture screen or region', 'applets-screenshooter', 'screenshot capture snip screen region', 'capture:open', { mode: 'screenshot', scope: 'region' }),
			emitAct('screen-record', 'Record Screen', 'Start screen or region recording', 'camera-video', 'record video screencast capture screen', 'capture:open', { mode: 'record', scope: 'region' }),
			emitAct('capture-ocr', 'OCR Text Capture', 'Extract text from a screen region to clipboard', 'accessories-text-editor', 'ocr extract text scan copy screenshot', 'capture:open', { mode: 'ocr', scope: 'region' }),
			emitAct('capture-lens', 'Visual Lens', 'Search or inspect a selected screen region', 'system-search', 'lens visual search image inspect capture', 'capture:open', { mode: 'lens', scope: 'region' }),
			emitAct('color-picker', 'Color Picker', 'Sample pixel color from screen', 'color-select', 'color picker eyedropper hex rgb sample', 'color-picker:pick'),
			emitAct('settings', 'Shell Settings', 'Configure appearance, bar, dock, and modules', 'preferences-system', 'settings preferences config shell customize', 'host:settings-open', {}),
			emitAct('wallpapers', 'Wallpapers', 'Browse and switch desktop wallpapers', 'preferences-desktop-wallpaper', 'wallpaper background theme photo gallery', 'wallpaper:open'),
			emitAct('next-wallpaper', 'Next Wallpaper', 'Cycle to the next wallpaper in the active folder', 'media-skip-forward', 'next wallpaper cycle random background', 'wallpaper:next', {}),
			emitAct('control-center', 'Control Center', 'Open quick settings, Wi-Fi, Bluetooth, and audio', 'preferences-other', 'control center quick settings wifi bluetooth audio', 'panel:toggle', { capability: 'control-center' }),
			emitAct('dashboard', 'Dashboard', 'Open calendar, weather, media, and widgets', 'x-office-calendar', 'dashboard calendar agenda weather widgets dash', 'panel:toggle', { capability: 'dash' }),
			emitAct('notifications', 'Notification Center', 'Toggle notification history drawer', 'preferences-system-notifications', 'notifications history alerts drawer', 'notifications:toggle'),
			emitAct('window-switcher', 'Window Switcher', 'Open live-preview window switcher', 'preferences-system-windows', 'window switcher alt tab open windows', 'window-switcher:open'),
			emitAct('keybinds-hud', 'Keybind Cheat Sheet', 'Browse compositor and shell keyboard shortcuts', 'input-keyboard', 'keybinds shortcuts hotkeys cheat sheet hud', 'keybinds-hud:open'),
			emitAct('power-menu', 'Power Menu', 'Open session power actions overlay', 'system-shutdown', 'power menu logout shutdown reboot suspend lock', 'powermenu:open'),
			emitAct('doctor', 'Shell Doctor', 'Run environment, daemon, and security diagnostics', 'utilities-system-monitor', 'doctor diagnostics health check debug status', 'shell:doctor')
		];

		if (net) {
			list.push(
				act(
					'airplane-mode',
					net.airplaneMode ? 'Disable Airplane Mode' : 'Enable Airplane Mode',
					'Toggle Wi-Fi and Bluetooth radios together',
					'airplane-mode',
					'airplane flight mode radio wifi bluetooth offline',
					() => net.setAirplaneMode(!net.airplaneMode)
				)
			);
		}
		if (comp?.overview) {
			list.push(
				act('overview', 'Toggle Workspace Overview', 'Open or close compositor overview', 'view-grid', 'overview workspaces windows expose', () =>
					comp.overview?.toggle()
				)
			);
		}
		if (this.#externalCmd) {
			list.push(
				act(
					'external-launcher',
					`Open ${this.#externalCmd}`,
					'Launch configured external launcher bridge',
					'system-search',
					`external launcher ${this.#externalCmd} vicinae fuzzel`,
					async () => {
						await this.openExternal();
					}
				)
			);
		}

		return list;
	}

	async #queryGnomeSearchProviders(
		text: string,
		seq: number,
		signal: AbortSignal,
		onProviderResults?: (batch: SearchResult[]) => void
	): Promise<SearchResult[]> {
		if (!this.#enableGnomeSearch || this.#gnomeProviders.length === 0) return [];
		const terms = text.trim().split(/\s+/).filter(Boolean);
		if (terms.length === 0 || text.trim().length < 2) return [];
		if (!hasDbusBus('session')) return [];

		const perProvider = await Promise.all(
			this.#gnomeProviders.map(async (manifest): Promise<SearchResult[]> => {
				if (this.#querySeq !== seq) return [];
				const rawIds = await callSessionDbusCancellable<string[]>(
					manifest.busName,
					manifest.objectPath,
					GNOME_SEARCH_IFACE,
					'GetInitialResultSet',
					[t.array(t.str)],
					[terms],
					signal
				);
				if (this.#querySeq !== seq || !Array.isArray(rawIds) || rawIds.length === 0) return [];

				const topIds = rawIds.slice(0, 5).map(String);
				const metas = await callSessionDbusCancellable<Array<Record<string, any>>>(
					manifest.busName,
					manifest.objectPath,
					GNOME_SEARCH_IFACE,
					'GetResultMetas',
					[t.array(t.str)],
					[topIds],
					signal
				);
				if (this.#querySeq !== seq || !Array.isArray(metas)) return [];

				const results: SearchResult[] = [];
				for (let i = 0; i < metas.length; i++) {
					const meta = metas[i];
					if (!meta || typeof meta !== 'object') continue;
					const resultId = String(meta.id ?? topIds[i] ?? '');
					const name = String(meta.name ?? '').trim();
					if (!resultId || !name) continue;
					const description = String(meta.description ?? '').trim();
					const gicon = typeof meta.gicon === 'string' ? meta.gicon : undefined;
					const providerTag = manifest.desktopId || manifest.busName;

					let localPath: string | undefined;
					if (resultId.startsWith('file://')) {
						try {
							localPath = decodeURIComponent(resultId.slice('file://'.length));
						} catch {
							localPath = resultId.slice('file://'.length);
						}
					} else if (resultId.startsWith('/')) {
						localPath = resultId;
					}

					const activateResult = async () => {
						const ts = Math.floor(Date.now() / 1000);
						await callSessionDbusCancellable(
							manifest.busName,
							manifest.objectPath,
							GNOME_SEARCH_IFACE,
							'ActivateResult',
							[t.str, t.array(t.str), t.u32],
							[resultId, terms, ts],
							null,
							2000
						);
					};

					let detail: IRListItemDetail | undefined;
					let actionPanel: IRActionPanel | undefined;
					if (localPath) {
						const slashIdx = localPath.lastIndexOf('/');
						const parentDir = slashIdx > 0 ? localPath.slice(0, slashIdx) : '/';
						detail = {
							markdown: `### ${name}\n\n\`${localPath}\`${description ? `\n\n${description}` : ''}`,
							metadata: [metaLabel('Path', localPath), metaLabel('Source', providerTag)]
						};
						actionPanel = {
							items: [
								makeCallbackAction(`gnome-open:${resultId}`, 'Open', 'OpenInNew', activateResult),
								makeCallbackAction(
									`gnome-parent:${resultId}`,
									'Open Parent Folder',
									'Folder',
									() => openUriInAppScope(`file://${encodeURI(parentDir)}`),
									{ shortcut: { modifiers: ['cmd', 'shift'], key: 'o' } }
								),
								makeCopyAction(`gnome-copy-path:${resultId}`, 'Copy Path', localPath, {
									shortcut: { modifiers: ['cmd', 'shift'], key: '.' }
								})
							]
						};
					}

					results.push({
						id: `gnome:${manifest.busName}:${resultId}`,
						provider: `gnome:${providerTag}`,
						title: name,
						subtitle: description || localPath || providerTag,
						icon: gicon,
						score: 480 - i * 10,
						category: 'file',
						copyValue: localPath,
						detail,
						actionPanel,
						activate: activateResult
					});
				}
				if (results.length > 0 && this.#querySeq === seq) {
					onProviderResults?.(results);
				}
				return results;
			})
		);

		return perProvider.flat();
	}

	#webEntityPriority(item: SearchResult): number {
		if (item.id.startsWith('browser-tab:')) return 50;
		if (item.id.startsWith('browser-url:')) return 40;
		if (item.id.startsWith('browser-closed:')) return 35;
		if (item.id.startsWith('browser-bm:')) return 30;
		if (item.id.startsWith('browser-hist:')) return 20;
		return 10;
	}

	#isMergeableWebResult(item: SearchResult): string | null {
		if (item.category !== 'web') return null;
		if (item.id.startsWith('browser-dl:') || item.id.startsWith('browser-proto:')) return null;
		if (item.id.startsWith('browser-shortcut:') || item.id.startsWith('browser-share:')) return null;
		if (typeof item.copyValue !== 'string' || !item.copyValue) return null;
		return canonicalizeUrl(item.copyValue);
	}

	#extractTagLabel(acc: IRListAccessory): string | null {
		if (!acc || !('tag' in acc) || acc.tag == null) return null;
		if (typeof acc.tag === 'string') return acc.tag;
		return typeof acc.tag.value === 'string' ? acc.tag.value : null;
	}

	#mergeTwoWebResults(a: SearchResult, b: SearchResult): SearchResult {
		const aPrio = this.#webEntityPriority(a);
		const bPrio = this.#webEntityPriority(b);
		const primary = aPrio >= bPrio ? a : b;
		const secondary = primary === a ? b : a;

		// Combine tags without duplicates; drop redundant "History" tag when already Open/Focused/Bookmark/Closed.
		const mergedAcc: IRListAccessory[] = [];
		const seenTags = new Set<string>();
		const hasStrongerTag = [...(primary.accessories ?? []), ...(secondary.accessories ?? [])].some(
			(acc) => {
				const label = this.#extractTagLabel(acc)?.toLowerCase();
				return (
					label === 'open' ||
					label === 'focused' ||
					label === 'audible' ||
					label === 'muted' ||
					label === 'bookmark' ||
					label === 'closed' ||
					label === 'app'
				);
			}
		);
		for (const acc of [...(primary.accessories ?? []), ...(secondary.accessories ?? [])]) {
			const label = this.#extractTagLabel(acc);
			if (label) {
				const key = label.toLowerCase();
				if (key === 'history' && hasStrongerTag) continue;
				if (seenTags.has(key)) continue;
				seenTags.add(key);
			}
			mergedAcc.push(acc);
		}

		// Merge unique action items (by lowercase title) from secondary into primary's action panel.
		let actionPanel = primary.actionPanel;
		if (primary.actionPanel && secondary.actionPanel) {
			const seenTitles = new Set<string>();
			const collectTitles = (entries: readonly IRActionEntry[]) => {
				for (const entry of entries) {
					if (entry.kind === 'section') collectTitles(entry.items);
					else if (entry.kind === 'action') seenTitles.add(entry.title.trim().toLowerCase());
				}
			};
			collectTitles(primary.actionPanel.items);

			const extras: IRAction[] = [];
			const collectExtras = (entries: readonly IRActionEntry[]) => {
				for (const entry of entries) {
					if (entry.kind === 'section') {
						collectExtras(entry.items);
						continue;
					}
					if (entry.kind !== 'action') continue;
					const k = entry.title.trim().toLowerCase();
					// Avoid redundant "Open Bookmark"/"Open in Current Tab" when primary already focuses/opens.
					if (
						seenTitles.has(k) ||
						k === 'open bookmark' ||
						k === 'open in current tab' ||
						k === 'focus tab'
					) {
						continue;
					}
					if (k === 'bookmark' && seenTitles.has('bookmark page')) continue;
					if (k === 'bookmark page' && seenTitles.has('bookmark')) continue;
					if (k === 'bookmark' && seenTitles.has('remove bookmark')) continue;
					seenTitles.add(k);
					extras.push(entry);
				}
			};
			collectExtras(secondary.actionPanel.items);
			if (extras.length > 0) {
				actionPanel = {
					...primary.actionPanel,
					items: [...primary.actionPanel.items, ...extras]
				};
			}
		}

		const icon = primary.icon ?? secondary.icon;
		const irIcon = primary.icon ? primary.irIcon : secondary.icon ? secondary.irIcon : primary.irIcon;
		const title =
			primary.title && !/^https?:\/\//i.test(primary.title)
				? primary.title
				: secondary.title || primary.title;
		const subtitle = primary.subtitle || secondary.subtitle;
		const score = Math.max(primary.score, secondary.score) + 12;

		return {
			...primary,
			title,
			subtitle,
			...(icon ? { icon } : {}),
			irIcon,
			accessories: mergedAcc,
			actionPanel,
			score
		};
	}

	#buildFallbackUrlResult(url: string): LauncherSearchResult {
		const openUrl = () => {
			openUriInAppScope(url);
		};
		return {
			id: `browser-url:${url}`,
			provider: 'url',
			title: `Go to ${url}`,
			subtitle: 'Open URL in default browser',
			copyValue: url,
			irIcon: 'Globe',
			score: 1060,
			category: 'web',
			accessories: [{ tag: { value: 'URL', color: 'blue' } }],
			actionPanel: {
				title: url,
				items: [
					makeCloseAction(this.#ctx, `url-go:${url}`, `Go to ${url}`, 'Globe', openUrl),
					makeCopyAction(`url-copy:${url}`, 'Copy URL', url, {
						shortcut: { modifiers: ['ctrl'], key: 'c' }
					})
				]
			},
			activate: openUrl
		};
	}

	#mergeResults(
		batches: readonly (readonly SearchResult[])[],
		fallbackUrl?: string | null
	): SearchResult[] {
		const merged: SearchResult[] = [];
		const seenIds = new Set<string>();
		const webByCanonical = new Map<string, number>();
		let hasUrlResult = false;
		for (const batch of batches) {
			for (const item of batch) {
				if (seenIds.has(item.id)) continue;
				seenIds.add(item.id);
				if (item.id.startsWith('browser-url:')) hasUrlResult = true;
				const canonical = this.#isMergeableWebResult(item);
				if (canonical) {
					const existingIdx = webByCanonical.get(canonical);
					if (existingIdx !== undefined) {
						merged[existingIdx] = this.#mergeTwoWebResults(merged[existingIdx]!, item);
						continue;
					}
					webByCanonical.set(canonical, merged.length);
				}
				merged.push(item);
			}
		}
		if (fallbackUrl && !hasUrlResult) {
			const fallback = this.#buildFallbackUrlResult(fallbackUrl);
			const canonical = this.#isMergeableWebResult(fallback);
			const existingIdx = canonical ? webByCanonical.get(canonical) : undefined;
			if (existingIdx !== undefined) {
				merged[existingIdx] = this.#mergeTwoWebResults(merged[existingIdx]!, fallback);
			} else {
				merged.push(fallback);
			}
		}
		merged.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
		return merged;
	}

	async query(
		text: string,
		category?: SearchCategory,
		onProgress?: (results: SearchResult[], complete: boolean) => void
	): Promise<SearchResult[]> {
		this.#ensureInitialized();
		const queryStartedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
		const seq = ++this.#querySeq;

		// Quick-filter prefixes (`ext:`, `app:`, `cb:`, `emoji:`, `file:`, `web:`, `win:`)
		let queryText = String(text ?? '');
		let effectiveCategory = category;
		if (!effectiveCategory) {
			const prefix =
				/^(ext|extension|extensions|app|apps|application|applications|cb|clip|clipboard|emoji|file|files|web|win|window|windows):\s*([\s\S]*)$/i.exec(
					queryText.trim()
				);
			if (prefix) {
				const k = prefix[1]!.toLowerCase();
				queryText = prefix[2] ?? '';
				effectiveCategory = k.startsWith('ext')
					? 'extension'
					: k.startsWith('app')
						? 'app'
						: k === 'cb' || k.startsWith('clip')
							? 'clipboard'
							: k === 'emoji'
								? 'emoji'
								: k.startsWith('file')
									? 'file'
									: k === 'web'
										? 'web'
										: 'window';
			}
		}
		text = queryText;
		category = effectiveCategory;

		// Cancel any in-flight federated search or subprocess scan from the previous keystroke immediately
		if (this.#activeAbort) {
			try {
				this.#activeAbort.abort();
			} catch {
				// ignore
			}
			this.#activeAbort = null;
		}

		const abort = new AbortController();
		this.#activeAbort = abort;

		const matchingProviders = [...this.#providers.values()].filter(
			(p) => !category || p.categories.includes(category)
		);

		const isStreamingAsyncProvider = (id: string) =>
			id === 'files' ||
			id === 'browser-bookmarks' ||
			id === 'browser-history' ||
			id.startsWith('krunner') ||
			id.startsWith('rofi');

		const fastProviders = matchingProviders.filter((p) => !isStreamingAsyncProvider(p.id));
		const asyncProviders = matchingProviders.filter((p) => isStreamingAsyncProvider(p.id));

		const runProvider = async (p: SearchProvider): Promise<SearchResult[]> => {
			try {
				const res = await p.search(text, category, abort.signal);
				if (this.#querySeq !== seq) return [];
				const weight = (p.priority ?? 0) * 0.01;
				const mapped = res
					.filter((r) => !category || r.category === category || (category === 'app' && p.id === 'browser-webapps'))
					.map((r) => {
						const boost = r.provider === 'apps' ? 0 : this.#getFrecencyBoost(r.id);
						return { ...r, score: r.score + weight + boost };
					});
				for (const item of mapped) {
					if (item.category === 'app' || item.category === 'extension' || item.category === 'clipboard') {
						this.#rememberResult(item);
					}
				}
				return mapped;
			} catch {
				return [];
			}
		};

		const shouldQueryGnome =
			this.#enableGnomeSearch &&
			this.#gnomeProviders.length > 0 &&
			text.trim().length >= 2 &&
			(!category || category === 'file' || category === 'app' || category === 'web');

		const fallbackUrl =
			(!category || category === 'web') && parseBrowserSearchScope(text).scope === 'all'
				? looksLikeNavigableUrl(text)
				: null;

		const progressiveAsyncBatches: SearchResult[][] = [];
		let localReady = false;
		let localBatches: SearchResult[][] = [];

		const emitProgressive = () => {
			if (this.#querySeq !== seq || !localReady || !onProgress) return;
			onProgress(this.#mergeResults([...localBatches, ...progressiveAsyncBatches], fallbackUrl), false);
		};

		const backgroundTasks: Promise<SearchResult[]>[] = asyncProviders.map(async (p) => {
			const batch = await runProvider(p);
			if (this.#querySeq === seq && batch.length > 0) {
				progressiveAsyncBatches.push(batch);
				emitProgressive();
			}
			return batch;
		});

		if (shouldQueryGnome) {
			backgroundTasks.push(
				this.#queryGnomeSearchProviders(text, seq, abort.signal, (batch) => {
					if (this.#querySeq !== seq || batch.length === 0) return;
					progressiveAsyncBatches.push(batch);
					emitProgressive();
				})
			);
		}

		// 1. Emit instant local results (apps, calc, windows, clipboard, emoji, actions, scripts) immediately
		localBatches = await Promise.all(fastProviders.map(runProvider));
		if (this.#querySeq !== seq) return [];
		localReady = true;

		const hasBackgroundWork = backgroundTasks.length > 0;
		const initialMerged = this.#mergeResults([...localBatches, ...progressiveAsyncBatches], fallbackUrl);
		if (onProgress) {
			onProgress(initialMerged, !hasBackgroundWork);
		}

		if (!hasBackgroundWork) {
			if (this.#activeAbort === abort) {
				this.#activeAbort = null;
			}
			return initialMerged;
		}

		// 2. Merge streaming async providers (files/fd, KRunner, Rofi, GNOME SearchProvider2) as they settle
		const settledBackground = await Promise.all(backgroundTasks);
		if (this.#querySeq !== seq) return [];
		if (this.#activeAbort === abort) {
			this.#activeAbort = null;
		}

		const finalMerged = this.#mergeResults([...localBatches, ...settledBackground], fallbackUrl);
		if (onProgress) {
			onProgress(finalMerged, true);
		}
		if (typeof performance !== 'undefined') {
			const elapsed = performance.now() - queryStartedAt;
			if (elapsed > 300) {
				try {
					console.warn(`[launcher] slow query "${text}" (${Math.round(elapsed)}ms)`);
				} catch {
					// ignore logging failures
				}
			}
		}
		return finalMerged;
	}
}

/** Creates a unified sub-16ms fuzzy launcher backend bound to `ctx`. */
export function createUnifiedLauncher(ctx: ModuleContext<any>): LauncherService {
	return new UnifiedLauncher(ctx);
}
