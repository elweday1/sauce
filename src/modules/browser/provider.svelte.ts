import type { EventEmitter, EventHandle, ModuleContext } from '#host';
import { getEnv } from '#host/env';
import { apps, clipboard } from '#sys/desktop';
import { existsSync, readTextSync, watch, writeText, writeTextSync } from '#sys/fs';
import { launchDetached } from '#sys/process';
import { connectUnix, type UnixSocket } from '#sys/socket';
import { BrowserAssetCache } from './asset-cache.ts';
import {
	buildShareTargetUrl,
	computeAutoPauseDecision,
	detectDownloadTransitions,
	extractHostname,
	extractPwaHostFromAppId,
	formatSiteLabel,
	INITIAL_AUTO_PAUSE_STATE,
	matchBrowserTabForWindow,
	matchManifestForUrl,
	normalizeBrowserBookmark,
	normalizeBrowserDownload,
	normalizeBrowserHistory,
	normalizeBrowserManifest,
	normalizeBrowserMediaPlayer,
	normalizeBrowserPrivacy,
	normalizeBrowserSession,
	normalizeBrowserTab,
	resolveProtocolUri as matchResolveProtocolUri,
	type AutoPauseState
} from './match.ts';
import type {
	BrowserAppManifest,
	BrowserBookmarkEntry,
	BrowserContract,
	BrowserDownloadAction,
	BrowserDownloadInfo,
	BrowserPipInfo,
	BrowserHistoryEntry,
	BrowserMediaAction,
	BrowserMediaPlayerInfo,
	BrowserPrivacyEntry,
	BrowserProtocolResolution,
	BrowserSessionEntry,
	BrowserSharePayload,
	BrowserTabAction,
	BrowserTabInfo,
	BrowserWindowHint
} from './types.ts';

const SOCKET_FILENAME = 'sauce-browser.sock';
const DEFAULT_CONNECT_TIMEOUT_MS = 3000;
const DEFAULT_RPC_TIMEOUT_MS = 5000;
const DOWNLOAD_TOAST_THROTTLE_MS = 500;
const MAX_BACKOFF_MS = 8000;
const MAX_STALE_CONNECT_ATTEMPTS = 5;
const MAX_MANIFESTS = 160;
const MANIFEST_SAVE_DEBOUNCE_MS = 500;
const WORKER_ASSET_FAILED_TTL_MS = 60_000;

interface PendingRpc {
	readonly resolve: (value: unknown) => void;
	readonly reject: (err: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

export interface BrowserProviderOptions {
	readonly sockPath?: string;
	readonly rpcTimeoutMs?: number;
	readonly cacheDir?: string;
	readonly fetchAssets?: boolean;
}

interface NotificationsBridge {
	notify?(options: {
		appName: string;
		summary: string;
		body?: string;
		appIcon?: string;
		imagePath?: string | null;
		desktopEntry?: string;
		replacesKey?: string;
		silent?: boolean;
		resident?: boolean;
		expireTimeoutMs?: number;
		actions?: ReadonlyArray<{ id: string; label: string }>;
		onAction?: (actionId: string) => void;
		onDismiss?: () => void;
	}): number;
	registerEnricher?(
		enricher: (input: {
			appName: string;
			summary: string;
			body: string;
			appIcon: string;
			imagePath: string | null;
			desktopEntry: string;
			category: string;
			hints: Readonly<Record<string, unknown>>;
		}) => { appName?: string; appIcon?: string; imagePath?: string | null } | null | undefined
	): () => void;
}

export function formatBytesCompact(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
	const units = ['B', 'KB', 'MB', 'GB', 'TB'];
	let val = bytes;
	let idx = 0;
	while (val >= 1024 && idx < units.length - 1) {
		val /= 1024;
		idx++;
	}
	return idx >= 2 ? `${val.toFixed(1)} ${units[idx]}` : `${Math.round(val)} ${units[idx]}`;
}

export function formatEtaCompact(etaSec: number | null): string {
	if (etaSec === null || !Number.isFinite(etaSec) || etaSec <= 0) return '';
	const total = Math.round(etaSec);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	if (h > 0) return `${h}h ${m}m`;
	if (m > 0) return `${m}m ${s}s`;
	return `${s}s`;
}

function formatDownloadToastBody(d: BrowserDownloadInfo): string {
	if (d.paused) return 'Paused';
	const parts: string[] = [];
	if (d.totalBytes > 0) {
		parts.push(`${formatBytesCompact(d.bytesReceived)} / ${formatBytesCompact(d.totalBytes)}`);
	} else if (d.bytesReceived > 0) {
		parts.push(formatBytesCompact(d.bytesReceived));
	}
	if (d.speedBps > 0) {
		parts.push(`${formatBytesCompact(d.speedBps)}/s`);
	}
	const eta = formatEtaCompact(d.etaSec);
	if (eta) parts.push(`${eta} left`);
	return parts.join(' · ') || 'Downloading…';
}

function toFileUri(filePath: string): string {
	const normalized = filePath.replace(/\/{2,}/g, '/');
	const encoded = normalized
		.split('/')
		.map((seg) => encodeURIComponent(seg))
		.join('/');
	return normalized.startsWith('/') ? `file://${encoded}` : `file:///${encoded}`;
}

function parentDir(filePath: string): string {
	const clean = filePath.replace(/\/+$/, '');
	const idx = clean.lastIndexOf('/');
	return idx > 0 ? clean.slice(0, idx) : '/';
}

function normalizeList<T>(raw: unknown, mapItem: (item: unknown) => T | null): T[] {
	if (!Array.isArray(raw)) return [];
	const out: T[] = [];
	for (const item of raw) {
		const normalized = mapItem(item);
		if (normalized !== null) out.push(normalized);
	}
	return out;
}

function sameBrowserTabs(a: readonly BrowserTabInfo[], b: readonly BrowserTabInfo[]): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.id !== y.id ||
			x.windowId !== y.windowId ||
			x.title !== y.title ||
			x.url !== y.url ||
			x.hostname !== y.hostname ||
			x.siteName !== y.siteName ||
			x.iconPath !== y.iconPath ||
			x.favIconUrl !== y.favIconUrl ||
			x.active !== y.active ||
			x.focused !== y.focused ||
			x.audible !== y.audible ||
			x.muted !== y.muted ||
			x.loading !== y.loading ||
			x.pinned !== y.pinned ||
			x.themeColor !== y.themeColor ||
			x.badgeCount !== y.badgeCount ||
			x.badgeFlag !== y.badgeFlag ||
			x.wakeLockActive !== y.wakeLockActive
		) {
			return false;
		}
	}
	return true;
}

function sameBrowserMediaPlayers(
	a: readonly BrowserMediaPlayerInfo[],
	b: readonly BrowserMediaPlayerInfo[]
): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.id !== y.id ||
			x.tabId !== y.tabId ||
			x.windowId !== y.windowId ||
			x.url !== y.url ||
			x.hostname !== y.hostname ||
			x.siteName !== y.siteName ||
			x.iconPath !== y.iconPath ||
			x.title !== y.title ||
			x.artist !== y.artist ||
			x.album !== y.album ||
			x.artUrl !== y.artUrl ||
			x.artLocalPath !== y.artLocalPath ||
			x.playing !== y.playing ||
			x.muted !== y.muted ||
			x.positionSec !== y.positionSec ||
			x.durationSec !== y.durationSec ||
			x.rate !== y.rate ||
			x.volume !== y.volume ||
			x.canNext !== y.canNext ||
			x.canPrev !== y.canPrev ||
			x.canSeek !== y.canSeek ||
			x.updatedAtMs !== y.updatedAtMs ||
			x.isMusic !== y.isMusic ||
			x.isCall !== y.isCall
		) {
			return false;
		}
	}
	return true;
}

function sameBrowserDownloads(
	a: readonly BrowserDownloadInfo[],
	b: readonly BrowserDownloadInfo[]
): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.id !== y.id ||
			x.filename !== y.filename ||
			x.basename !== y.basename ||
			x.url !== y.url ||
			x.state !== y.state ||
			x.paused !== y.paused ||
			x.bytesReceived !== y.bytesReceived ||
			x.totalBytes !== y.totalBytes ||
			x.progress !== y.progress ||
			x.speedBps !== y.speedBps ||
			x.etaSec !== y.etaSec ||
			x.mime !== y.mime ||
			x.exists !== y.exists ||
			x.startTime !== y.startTime ||
			x.endTime !== y.endTime
		) {
			return false;
		}
	}
	return true;
}

function sameBrowserPrivacy(
	a: readonly BrowserPrivacyEntry[],
	b: readonly BrowserPrivacyEntry[]
): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.tabId !== y.tabId ||
			x.windowId !== y.windowId ||
			x.origin !== y.origin ||
			x.hostname !== y.hostname ||
			x.siteName !== y.siteName ||
			x.title !== y.title ||
			x.iconPath !== y.iconPath ||
			x.mic !== y.mic ||
			x.camera !== y.camera ||
			x.screen !== y.screen ||
			x.isCall !== y.isCall
		) {
			return false;
		}
	}
	return true;
}

function sameBrowserSessions(
	a: readonly BrowserSessionEntry[],
	b: readonly BrowserSessionEntry[]
): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.sessionId !== y.sessionId ||
			x.title !== y.title ||
			x.url !== y.url ||
			x.hostname !== y.hostname ||
			x.iconPath !== y.iconPath ||
			x.closedAtMs !== y.closedAtMs
		) {
			return false;
		}
	}
	return true;
}

function sameBrowserManifests(
	a: readonly BrowserAppManifest[],
	b: readonly BrowserAppManifest[]
): boolean {
	if (a === b) return true;
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const x = a[i];
		const y = b[i];
		if (
			x.origin !== y.origin ||
			x.manifestUrl !== y.manifestUrl ||
			x.name !== y.name ||
			x.shortName !== y.shortName ||
			x.description !== y.description ||
			x.startUrl !== y.startUrl ||
			x.scope !== y.scope ||
			x.themeColor !== y.themeColor ||
			x.iconUrl !== y.iconUrl ||
			x.iconPath !== y.iconPath ||
			x.updatedAtMs !== y.updatedAtMs ||
			x.shortcuts.length !== y.shortcuts.length ||
			Boolean(x.shareTarget) !== Boolean(y.shareTarget)
		) {
			return false;
		}
		for (let j = 0; j < x.shortcuts.length; j++) {
			if (
				x.shortcuts[j].name !== y.shortcuts[j].name ||
				x.shortcuts[j].url !== y.shortcuts[j].url ||
				x.shortcuts[j].iconPath !== y.shortcuts[j].iconPath
			) {
				return false;
			}
		}
	}
	return true;
}

export class BrowserBridgeProvider implements BrowserContract {
	readonly id = 'browser-bridge';

	#ctx: ModuleContext<any> | null;
	#explicitSockPath: string | null;
	#rpcTimeoutMs: number;
	#cacheDirOption: string | undefined;
	#fetchAssetsOption: boolean | undefined;
	#assetCache: BrowserAssetCache | null = null;
	#workerUnsub: (() => void) | null = null;
	#workerReadyUnsub: (() => void) | null = null;
	#workerInflightFavicons = new Set<string>();
	#workerInflightArt = new Set<string>();
	#workerInflightManifests = new Set<string>();
	#workerFailedAt = new Map<string, number>();
	#workerHostIcons = new Map<string, string>();
	#workerTitleIcons = new Map<string, string>();
	#tabFavById = new Map<number, string>();
	#sessionFavById = new Map<string, string>();
	#started = false;
	#connecting = false;
	#runGen = 0;
	#stopController: AbortController | null = null;
	#dirWatchUnsub: (() => void) | null = null;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#socket: UnixSocket | null = null;
	#nextRpcId = 1;
	#pendingRpcs = new Map<number, PendingRpc>();
	#connectAttempt = 0;

	#connected = $state.raw(false);
	#noTabsEnabled = $state.raw(true);
	#settingsRev = $state(0);
	#tabs = $state.raw<BrowserTabInfo[]>([]);
	#mediaPlayers = $state.raw<BrowserMediaPlayerInfo[]>([]);
	#downloads = $state.raw<BrowserDownloadInfo[]>([]);
	#pip = $state.raw<BrowserPipInfo | null>(null);
	#privacyEntries = $state.raw<BrowserPrivacyEntry[]>([]);
	#recentSessions = $state.raw<BrowserSessionEntry[]>([]);
	#manifests = $state.raw<BrowserAppManifest[]>([]);

	#manifestStorePath: string;
	#manifestSaveTimer: ReturnType<typeof setTimeout> | null = null;
	#bookmarksCache: BrowserBookmarkEntry[] | null = null;
	#autoPauseState: AutoPauseState = INITIAL_AUTO_PAUSE_STATE;
	#callQuietActive = false;
	#lastDownloadToastMs = new Map<number, number>();
	#activeToastHandle: EventHandle | null = null;
	#emitDownloadToast: EventEmitter | null = null;
	#emitDownloadPreview: EventEmitter | null = null;
	#emitWakeLockInhibit: EventEmitter | null = null;
	#emitWakeLockActivity: EventEmitter | null = null;
	#wakeLockInhibitHandle: EventHandle | null = null;
	#wakeLockActivityHandle: EventHandle | null = null;
	#wakeLockLabelKey = '';
	#unsubNotifEnricher: (() => void) | null = null;
	#notifLifecycleUnsubs: Array<() => void> = [];
	#boundNotifRef: NotificationsBridge | null = null;

	constructor(ctx: ModuleContext<any> | null = null, opts?: BrowserProviderOptions) {
		this.#ctx = ctx;
		this.#explicitSockPath = opts?.sockPath?.trim() ? opts.sockPath.trim() : null;
		this.#rpcTimeoutMs = opts?.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
		this.#cacheDirOption = opts?.cacheDir;
		this.#fetchAssetsOption = opts?.fetchAssets;
		this.#assetCache = this.#createAssetCache();
		this.#manifestStorePath = this.#resolveManifestStorePath(opts?.cacheDir);
		this.#loadPersistedManifests();
	}

	get connected(): boolean {
		return this.#connected;
	}

	get noTabsEnabled(): boolean {
		return this.#noTabsEnabled;
	}

	get tabThemeTint(): boolean {
		void this.#settingsRev;
		return this.#readBoolConfig('tabThemeTint', 'tab-theme-tint', true);
	}

	get tabs(): BrowserTabInfo[] {
		return this.#tabs;
	}

	get focusedTab(): BrowserTabInfo | null {
		return this.#tabs.find((t) => t.focused) ?? this.#tabs.find((t) => t.active) ?? null;
	}

	get mediaPlayers(): BrowserMediaPlayerInfo[] {
		return this.#mediaPlayers;
	}

	get downloads(): BrowserDownloadInfo[] {
		return this.#downloads;
	}

	get pip(): BrowserPipInfo | null {
		return this.#pip;
	}

	get activeDownloads(): BrowserDownloadInfo[] {
		return this.#downloads.filter((d) => d.state === 'in_progress');
	}

	get privacyEntries(): BrowserPrivacyEntry[] {
		return this.#privacyEntries;
	}

	get activeCallTabs(): BrowserPrivacyEntry[] {
		return this.#privacyEntries.filter((p) => p.isCall && (p.mic || p.camera || p.screen));
	}

	get recentSessions(): BrowserSessionEntry[] {
		return this.#recentSessions;
	}

	get manifests(): BrowserAppManifest[] {
		return this.#manifests;
	}

	get activeWakeLockTabs(): BrowserTabInfo[] {
		return this.#tabs.filter((t) => t.wakeLockActive);
	}

	findTabForWindow(win: BrowserWindowHint): BrowserTabInfo | null {
		return matchBrowserTabForWindow(win, this.#tabs);
	}

	findManifestForUrl(url: string): BrowserAppManifest | null {
		return matchManifestForUrl(url, this.#manifests);
	}

	findManifestForWindow(win: BrowserWindowHint): BrowserAppManifest | null {
		const tab = this.findTabForWindow(win);
		if (tab?.url) {
			const byTab = this.findManifestForUrl(tab.url);
			if (byTab) return byTab;
		}
		const pwaHost = extractPwaHostFromAppId(win.appId);
		if (!pwaHost || this.#manifests.length === 0) return null;

		const exact = this.#manifests.find((m) => m.hostname === pwaHost);
		if (exact) return exact;

		return (
			this.#manifests.find(
				(m) => m.hostname.endsWith(`.${pwaHost}`) || pwaHost.endsWith(`.${m.hostname}`)
			) ?? null
		);
	}

	async launchManifestApp(
		manifest: BrowserAppManifest,
		opts?: { url?: string; newWindow?: boolean }
	): Promise<void> {
		const targetUrl = String(opts?.url ?? '').trim() || manifest.startUrl;
		if (!targetUrl) throw new Error('Manifest has no startUrl');
		if (this.#connected) {
			if (opts?.newWindow) {
				await this.openAppWindow(targetUrl);
			} else {
				await this.navigate(targetUrl);
			}
			return;
		}
		try {
			const opened = await apps.openUri(targetUrl);
			if (opened) return;
		} catch {
			// Fall back to xdg-open
		}
		launchDetached(['xdg-open', targetUrl]);
	}

	async openAppWindow(url: string): Promise<void> {
		const cleanUrl = String(url ?? '').trim();
		if (!cleanUrl) throw new Error('Missing URL');
		if (this.#connected) {
			try {
				await this.#rpc('open_app', { url: cleanUrl });
				return;
			} catch {
				await this.navigate(cleanUrl, { newWindow: true });
				return;
			}
		}
		try {
			const opened = await apps.openUri(cleanUrl);
			if (opened) return;
		} catch {
			// Fall back to xdg-open
		}
		launchDetached(['xdg-open', cleanUrl]);
	}

	async shareToManifest(
		manifest: BrowserAppManifest,
		payload: BrowserSharePayload,
		opts?: { newWindow?: boolean }
	): Promise<boolean> {
		const targetUrl = buildShareTargetUrl(manifest.shareTarget, payload);
		if (!targetUrl) return false;
		await this.navigate(targetUrl, { newWindow: opts?.newWindow });
		return true;
	}

	resolveProtocolUri(uri: string): BrowserProtocolResolution | null {
		return matchResolveProtocolUri(uri, this.#manifests);
	}

	async openProtocolUri(uri: string, opts?: { newWindow?: boolean }): Promise<boolean> {
		const resolved = this.resolveProtocolUri(uri);
		if (!resolved) return false;
		if (this.#connected) {
			if (opts?.newWindow) {
				await this.openAppWindow(resolved.url);
			} else {
				await this.navigate(resolved.url);
			}
			return true;
		}
		try {
			const opened = await apps.openUri(resolved.url);
			if (opened) return true;
		} catch {
			// Fall back to xdg-open
		}
		launchDetached(['xdg-open', resolved.url]);
		return true;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#runGen += 1;
		this.#connectAttempt = 0;
		this.#stopController = new AbortController();
		if (!this.#assetCache) {
			this.#assetCache = this.#createAssetCache();
		}
		this.#bindWorkerAssets();
		if (this.#manifests.length > 0) {
			this.#manifests = this.#enrichManifests(this.#manifests, true);
		}

		this.#emitDownloadToast =
			this.#ctx?.register?.('toast', {
				id: 'browser-download-progress',
				source: 'browser-download',
				label: 'Browser Download Progress',
				icon: 'downloading',
				singleton: true
			}) ?? null;

		this.#emitDownloadPreview =
			this.#ctx?.register?.('preview', {
				id: 'browser-download',
				source: 'browser-download',
				label: 'Browser Downloads',
				icon: 'download_done',
				retain: true,
				singleton: true
			}) ?? null;

		this.#emitWakeLockInhibit =
			this.#ctx?.register?.('idle-inhibit', {
				id: 'browser-wakelock',
				label: 'Web Wake Lock',
				icon: 'visibility',
				retain: true,
				singleton: true
			}) ?? null;

		this.#emitWakeLockActivity =
			this.#ctx?.register?.('activity', {
				id: 'browser-wakelock',
				label: 'Web Wake Lock',
				icon: 'visibility',
				retain: true,
				singleton: true
			}) ?? null;

		this.#clearNotifBindings();
		this.#bindNotifications();
		if (typeof this.#ctx?.on === 'function') {
			const onModuleEvent = (ev: unknown) => {
				const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
				if (!modId || modId === 'notifications') {
					this.#bindNotifications();
				}
			};
			this.#notifLifecycleUnsubs.push(
				this.#ctx.on('host:started', () => this.#bindNotifications()),
				this.#ctx.on('host:module-enabled', onModuleEvent),
				this.#ctx.on('host:module-reloaded', onModuleEvent),
				this.#ctx.on('host:module-disabled', (ev) => {
					const modId = (ev as { moduleId?: unknown } | null)?.moduleId;
					if (modId === 'notifications') {
						this.#unbindNotifEnricher();
					}
				})
			);
		}

		const sockPath = this.#getSocketPath();
		const dirPath = parentDir(sockPath);
		if (existsSync(dirPath)) {
			this.#dirWatchUnsub = watch(dirPath, (ev) => {
				if (!this.#started) return;
				const changedSelf = ev.path === sockPath || ev.path === dirPath;
				if (!changedSelf) return;
				if (ev.kind === 'deleted' && ev.path === sockPath) {
					return;
				}
				if (!this.#connected && !this.#connecting && existsSync(sockPath)) {
					this.#connectAttempt = 0;
					this.#clearReconnectTimer();
					void this.#ensureConnected();
				}
			});
		}

		if (existsSync(sockPath)) {
			void this.#ensureConnected();
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runGen += 1;
		this.#connecting = false;

		this.#clearReconnectTimer();
		try {
			this.#dirWatchUnsub?.();
		} catch {
			// ignore
		}
		this.#dirWatchUnsub = null;

		this.#stopController?.abort();
		this.#stopController = null;

		try {
			this.#socket?.close();
		} catch {
			// ignore
		}
		this.#socket = null;

		this.#rejectPendingRpcs(new Error('Browser bridge stopped'));
		this.#clearNotifBindings();
		this.#activeToastHandle?.dispose('module-stopped');
		this.#activeToastHandle = null;
		this.#emitDownloadToast = null;
		this.#emitDownloadPreview = null;
		this.#wakeLockInhibitHandle?.dispose('module-stopped');
		this.#wakeLockInhibitHandle = null;
		this.#wakeLockActivityHandle?.dispose('module-stopped');
		this.#wakeLockActivityHandle = null;
		this.#wakeLockLabelKey = '';
		this.#emitWakeLockInhibit = null;
		this.#emitWakeLockActivity = null;

		if (this.#manifestSaveTimer !== null) {
			clearTimeout(this.#manifestSaveTimer);
			this.#manifestSaveTimer = null;
			this.#flushManifestsSync();
		}

		this.#resetLiveState();
		this.#unbindWorkerAssets();
		this.#assetCache?.dispose();
		this.#assetCache = null;
		if (this.#callQuietActive) {
			this.#callQuietActive = false;
			this.#ctx?.emit('notifications:quiet', { active: false, source: 'browser-call' });
		}
	}

	syncSettings(): void {
		if (!this.#started) return;
		this.#settingsRev += 1;
		if (!this.#readBoolConfig('autoPauseMusic', 'auto-pause-music', false)) {
			this.#autoPauseState = INITIAL_AUTO_PAUSE_STATE;
		}
		this.#syncCallQuietState();
	}

	#unbindNotifEnricher(): void {
		try {
			this.#unsubNotifEnricher?.();
		} catch {
			// ignore
		}
		this.#unsubNotifEnricher = null;
		this.#boundNotifRef = null;
	}

	#clearNotifBindings(): void {
		this.#unbindNotifEnricher();
		for (const unsub of this.#notifLifecycleUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#notifLifecycleUnsubs = [];
	}

	#bindNotifications(): void {
		if (!this.#started) return;
		const notif = this.#ctx?.useOptional<NotificationsBridge>('notifications') ?? null;
		if (notif === this.#boundNotifRef && (notif === null || this.#unsubNotifEnricher !== null)) {
			return;
		}
		this.#unbindNotifEnricher();
		this.#boundNotifRef = notif;
		if (!notif?.registerEnricher) return;

		this.#unsubNotifEnricher = notif.registerEnricher((input) => {
			if (
				!/^(?:helium|chromium|google[- ]?chrome|chrome|brave|edge|msedge|vivaldi)$/i.test(
					input.appName
				)
			) {
				return null;
			}
			const originHint = String(input.hints['x-kde-origin-name'] ?? '').trim();
			let lookupUrl = '';
			if (/^https?:\/\//i.test(originHint)) {
				lookupUrl = originHint;
			} else if (/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(originHint)) {
				lookupUrl = `https://${originHint}/`;
			}
			if (!lookupUrl && input.desktopEntry) {
				const pwaMatch =
					/^(?:chrome|chromium|helium|brave|vivaldi|msedge)-([a-z0-9.-]+\.[a-z]{2,})(?:__|[-_]|$)/i.exec(
						input.desktopEntry
					);
				if (pwaMatch) {
					lookupUrl = `https://${pwaMatch[1]}/`;
				}
			}
			if (!lookupUrl) {
				for (const candidate of [input.body, input.summary]) {
					const firstLine = candidate.split(/\r?\n/)[0]?.trim() ?? '';
					const hostMatch = /^(?:https?:\/\/)?([a-z0-9.-]+\.[a-z]{2,})(?:[/:?#]|$)/i.exec(
						firstLine
					);
					if (hostMatch) {
						lookupUrl = `https://${hostMatch[1]}/`;
						break;
					}
				}
			}
			if (!lookupUrl) return null;
			const mf = this.findManifestForUrl(lookupUrl);
			if (!mf) return null;
			return {
				appName: mf.shortName || mf.name || input.appName,
				...(!input.imagePath && mf.iconPath ? { imagePath: mf.iconPath } : {})
			};
		});
	}

	async pipToggle(): Promise<void> {
		await this.#rpc('pip_toggle', {});
	}

	async mediaControl(tabId: number, action: BrowserMediaAction, value?: number): Promise<void> {
		const params: Record<string, unknown> = { tabId, action };
		if (value !== undefined) params.value = value;
		await this.#rpc('media_control', params);
	}

	async tabAction(
		tabId: number,
		action: BrowserTabAction,
		opts?: { muted?: boolean }
	): Promise<void> {
		const params: Record<string, unknown> = { tabId, action };
		if (opts?.muted !== undefined) params.muted = Boolean(opts.muted);
		await this.#rpc('tab_action', params);
		if (action === 'bookmark') {
			this.#bookmarksCache = null;
		}
	}

	async navigate(
		url: string,
		opts?: { tabId?: number; newWindow?: boolean; normal?: boolean }
	): Promise<void> {
		const cleanUrl = String(url ?? '').trim();
		if (!cleanUrl) throw new Error('Missing URL');
		const params: Record<string, unknown> = { url: cleanUrl };
		if (opts?.tabId !== undefined) params.tabId = opts.tabId;
		if (opts?.newWindow !== undefined) params.newWindow = Boolean(opts.newWindow);
		if (opts?.normal !== undefined) params.normal = Boolean(opts.normal);
		await this.#rpc('navigate', params);
	}

	async downloadAction(downloadId: number, action: BrowserDownloadAction): Promise<void> {
		if (!this.#connected && (action === 'open' || action === 'show')) {
			const match = this.#downloads.find((d) => d.id === downloadId);
			if (match?.filename) {
				await this.#openLocalPath(
					action === 'show' ? parentDir(match.filename) : match.filename
				);
				return;
			}
		}
		try {
			await this.#rpc('download_action', { downloadId, action });
		} catch (err) {
			if (action === 'open' || action === 'show') {
				const match = this.#downloads.find((d) => d.id === downloadId);
				if (match?.filename) {
					await this.#openLocalPath(
						action === 'show' ? parentDir(match.filename) : match.filename
					);
					return;
				}
			}
			throw err;
		}
	}

	async listBookmarks(forceRefresh = false): Promise<BrowserBookmarkEntry[]> {
		if (!forceRefresh && this.#bookmarksCache !== null) {
			return this.#bookmarksCache;
		}
		const res = await this.#rpc('bookmarks_list', {});
		const normalized = this.#enrichBookmarks(normalizeList(res, normalizeBrowserBookmark));
		this.#bookmarksCache = normalized;
		return normalized;
	}

	async bookmarkAdd(url: string, title?: string): Promise<void> {
		const cleanUrl = String(url ?? '').trim();
		if (!cleanUrl) throw new Error('Missing bookmark URL');
		const params: Record<string, unknown> = { url: cleanUrl };
		if (title !== undefined) params.title = String(title);
		await this.#rpc('bookmark_add', params);
		this.#bookmarksCache = null;
	}

	async bookmarkRemove(target: { id?: string; url?: string } | string): Promise<void> {
		const params: Record<string, unknown> =
			typeof target === 'string'
				? target.includes('://')
					? { url: target }
					: { id: target }
				: {
						...(target?.id ? { id: String(target.id) } : {}),
						...(target?.url ? { url: String(target.url) } : {})
					};
		if (!params.id && !params.url) {
			throw new Error('Missing bookmark id or url');
		}
		await this.#rpc('bookmark_remove', params);
		this.#bookmarksCache = null;
	}

	async searchHistory(query: string, limit = 20): Promise<BrowserHistoryEntry[]> {
		const res = await this.#rpc('history_search', {
			query: String(query ?? ''),
			limit: Math.max(1, Math.min(200, Math.round(Number(limit) || 20)))
		});
		return this.#enrichHistory(normalizeList(res, normalizeBrowserHistory));
	}

	async restoreSession(sessionId?: string): Promise<void> {
		const clean = typeof sessionId === 'string' ? sessionId.trim() : '';
		await this.#rpc('session_restore', clean ? { sessionId: clean } : {});
	}

	async setNoTabsEnabled(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		const res = (await this.#rpc('set_config', { noTabsEnabled: next })) as
			| { noTabsEnabled?: unknown }
			| undefined;
		this.#noTabsEnabled =
			typeof res?.noTabsEnabled === 'boolean' ? res.noTabsEnabled : next;
	}

	#getSocketPath(): string {
		if (this.#explicitSockPath) return this.#explicitSockPath;
		const runtimeDir = (getEnv('XDG_RUNTIME_DIR') || '/tmp').replace(/\/+$/, '');
		return `${runtimeDir}/${SOCKET_FILENAME}`;
	}

	#readBoolConfig(camelKey: string, kebabKey: string, fallback: boolean): boolean {
		const cfg = this.#ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.[camelKey] ?? cfg?.[kebabKey];
		if (typeof raw === 'boolean') return raw;
		if (raw === 'true' || raw === 'on') return true;
		if (raw === 'false' || raw === 'off') return false;
		return fallback;
	}

	#clearReconnectTimer(): void {
		if (this.#reconnectTimer !== null) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
	}

	#rejectPendingRpcs(err: Error): void {
		for (const [id, pending] of this.#pendingRpcs) {
			clearTimeout(pending.timer);
			this.#pendingRpcs.delete(id);
			pending.reject(err);
		}
	}

	#createAssetCache(): BrowserAssetCache {
		return new BrowserAssetCache({
			cacheDir: this.#cacheDirOption,
			fetchEnabled: this.#fetchAssetsOption,
			onAssetReady: () => this.#reapplyCachedAssets()
		});
	}

	#getAssetCache(): BrowserAssetCache {
		if (!this.#assetCache) {
			this.#assetCache = this.#createAssetCache();
		}
		return this.#assetCache;
	}

	#bindWorkerAssets(): void {
		this.#unbindWorkerAssets();
		const worker = this.#ctx?.worker;
		if (worker) {
			if (
				worker.running &&
				(this.#cacheDirOption !== undefined || this.#fetchAssetsOption !== undefined)
			) {
				void worker
					.call('browser', 'configure', {
						...(this.#cacheDirOption ? { cacheDir: this.#cacheDirOption } : {}),
						...(this.#fetchAssetsOption !== undefined ? { fetchEnabled: this.#fetchAssetsOption } : {})
					})
					.catch(() => {});
			}
			this.#workerUnsub = worker.subscribe('browser', (msg) => {
				if (!this.#started || msg.topic !== 'assets:ready') return;
				const payload =
					msg.payload && typeof msg.payload === 'object'
						? (msg.payload as {
								kind?: string;
								host?: string;
								title?: string;
								path?: string | null;
							})
						: null;
				if (!payload?.path) return;
				if (payload.kind === 'favicon') {
					if (payload.host) this.#workerHostIcons.set(payload.host, payload.path);
					if (payload.title) this.#workerTitleIcons.set(payload.title, payload.path);
				}
				this.#reapplyCachedAssets();
			});
		}
		if (typeof this.#ctx?.on === 'function') {
			this.#workerReadyUnsub = this.#ctx.on('worker:ready', () => {
				if (!this.#started) return;
				this.#workerInflightFavicons.clear();
				this.#workerInflightArt.clear();
				this.#workerInflightManifests.clear();
				this.#workerFailedAt.clear();
				this.#reapplyCachedAssets();
			});
		}
	}

	#unbindWorkerAssets(): void {
		try {
			this.#workerUnsub?.();
		} catch {
			// ignore
		}
		this.#workerUnsub = null;
		try {
			this.#workerReadyUnsub?.();
		} catch {
			// ignore
		}
		this.#workerReadyUnsub = null;
		this.#workerInflightFavicons.clear();
		this.#workerInflightArt.clear();
		this.#workerInflightManifests.clear();
		this.#workerFailedAt.clear();
		this.#workerHostIcons.clear();
		this.#workerTitleIcons.clear();
	}

	#isWorkerRecentlyFailed(key: string): boolean {
		const ts = this.#workerFailedAt.get(key);
		if (ts === undefined) return false;
		if (Date.now() - ts < WORKER_ASSET_FAILED_TTL_MS) return true;
		this.#workerFailedAt.delete(key);
		return false;
	}

	#resolveIconFast(favUrl: string, pageUrl: string, title = ''): string | null {
		const cache = this.#getAssetCache();
		const direct = cache.resolveIconFast(favUrl, pageUrl, title);
		if (direct) return direct;
		const host = extractHostname(pageUrl);
		if (host) {
			const byHost = this.#workerHostIcons.get(host);
			if (byHost && existsSync(byHost)) return byHost;
		}
		const cleanTitle = title.trim();
		if (cleanTitle) {
			const byTitle = this.#workerTitleIcons.get(cleanTitle);
			if (byTitle && existsSync(byTitle)) return byTitle;
		}
		return null;
	}

	#scheduleFaviconAsset(favUrl: string, pageUrl: string, title = ''): void {
		const worker = this.#ctx?.worker;
		if (!worker?.running) {
			this.#getAssetCache().scheduleFaviconFetch(favUrl, pageUrl, title);
			return;
		}
		if (!this.#started || !favUrl || favUrl.startsWith('chrome://')) return;
		if (!favUrl.startsWith('http://') && !favUrl.startsWith('https://') && !favUrl.startsWith('data:')) {
			return;
		}
		if (this.#fetchAssetsOption === false && !favUrl.startsWith('data:')) return;
		const host = extractHostname(pageUrl);
		const key = `${favUrl}|${host}`;
		const failKey = `fav:${key}`;
		if (this.#workerInflightFavicons.has(key) || this.#isWorkerRecentlyFailed(failKey)) return;
		const gen = this.#runGen;
		this.#workerInflightFavicons.add(key);
		void worker
			.call<{ path?: string | null; host?: string; title?: string }>('browser', 'ensureFavicon', {
				favUrl,
				pageUrl,
				title,
				...(this.#cacheDirOption ? { cacheDir: this.#cacheDirOption } : {}),
				...(this.#fetchAssetsOption !== undefined ? { fetchEnabled: this.#fetchAssetsOption } : {})
			})
			.then((res) => {
				if (!this.#started || gen !== this.#runGen) return;
				if (!res?.path) {
					this.#workerFailedAt.set(failKey, Date.now());
					return;
				}
				if (host) this.#workerHostIcons.set(host, res.path);
				const cleanTitle = title.trim();
				if (cleanTitle) this.#workerTitleIcons.set(cleanTitle, res.path);
				this.#reapplyCachedAssets();
			})
			.catch(() => {
				this.#workerFailedAt.set(failKey, Date.now());
			})
			.finally(() => {
				this.#workerInflightFavicons.delete(key);
			});
	}

	#scheduleArtworkAsset(artUrl: string): void {
		const worker = this.#ctx?.worker;
		if (!worker?.running) {
			this.#getAssetCache().scheduleArtworkFetch(artUrl);
			return;
		}
		if (!this.#started || !artUrl) return;
		if (!artUrl.startsWith('http://') && !artUrl.startsWith('https://') && !artUrl.startsWith('data:')) {
			return;
		}
		if (this.#fetchAssetsOption === false && !artUrl.startsWith('data:')) return;
		const failKey = `art:${artUrl}`;
		if (this.#workerInflightArt.has(artUrl) || this.#isWorkerRecentlyFailed(failKey)) return;
		const gen = this.#runGen;
		this.#workerInflightArt.add(artUrl);
		void worker
			.call<{ path?: string | null }>('browser', 'ensureArt', {
				artUrl,
				...(this.#cacheDirOption ? { cacheDir: this.#cacheDirOption } : {}),
				...(this.#fetchAssetsOption !== undefined ? { fetchEnabled: this.#fetchAssetsOption } : {})
			})
			.then((res) => {
				if (!this.#started || gen !== this.#runGen) return;
				if (!res?.path) {
					this.#workerFailedAt.set(failKey, Date.now());
					return;
				}
				this.#reapplyCachedAssets();
			})
			.catch(() => {
				this.#workerFailedAt.set(failKey, Date.now());
			})
			.finally(() => {
				this.#workerInflightArt.delete(artUrl);
			});
	}

	#scheduleManifestIconAsset(iconUrl: string): void {
		const worker = this.#ctx?.worker;
		if (!worker?.running) {
			this.#getAssetCache().scheduleManifestIconFetch(iconUrl);
			return;
		}
		if (!this.#started || !iconUrl) return;
		if (!iconUrl.startsWith('http://') && !iconUrl.startsWith('https://') && !iconUrl.startsWith('data:')) {
			return;
		}
		if (this.#fetchAssetsOption === false && !iconUrl.startsWith('data:')) return;
		const failKey = `manifest:${iconUrl}`;
		if (this.#workerInflightManifests.has(iconUrl) || this.#isWorkerRecentlyFailed(failKey)) return;
		const gen = this.#runGen;
		this.#workerInflightManifests.add(iconUrl);
		void worker
			.call<{ path?: string | null }>('browser', 'ensureManifestIcon', {
				iconUrl,
				...(this.#cacheDirOption ? { cacheDir: this.#cacheDirOption } : {}),
				...(this.#fetchAssetsOption !== undefined ? { fetchEnabled: this.#fetchAssetsOption } : {})
			})
			.then((res) => {
				if (!this.#started || gen !== this.#runGen) return;
				if (!res?.path) {
					this.#workerFailedAt.set(failKey, Date.now());
					return;
				}
				this.#reapplyCachedAssets();
			})
			.catch(() => {
				this.#workerFailedAt.set(failKey, Date.now());
			})
			.finally(() => {
				this.#workerInflightManifests.delete(iconUrl);
			});
	}

	#resolveManifestStorePath(cacheDirOpt?: string): string {
		if (cacheDirOpt?.trim()) {
			return `${cacheDirOpt.trim().replace(/\/+$/, '')}/manifests.json`;
		}
		const xdgCache =
			getEnv('XDG_CACHE_HOME')?.trim() || `${(getEnv('HOME') || '/tmp').replace(/\/+$/, '')}/.cache`;
		return `${xdgCache.replace(/\/+$/, '')}/sauce/browser-manifests.json`;
	}

	#loadPersistedManifests(): void {
		try {
			if (!existsSync(this.#manifestStorePath)) return;
			const raw = readTextSync(this.#manifestStorePath);
			if (!raw.trim()) return;
			const parsed = JSON.parse(raw);
			const normalized = normalizeList(parsed, normalizeBrowserManifest)
				.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
				.slice(0, MAX_MANIFESTS);
			if (normalized.length > 0) {
				this.#manifests = this.#enrichManifests(normalized, false);
			}
		} catch {
			// Ignore corrupt/unreadable persisted manifest cache
		}
	}

	#scheduleSaveManifests(): void {
		if (this.#manifestSaveTimer !== null) clearTimeout(this.#manifestSaveTimer);
		this.#manifestSaveTimer = setTimeout(() => {
			this.#manifestSaveTimer = null;
			void this.#flushManifestsToDisk();
		}, MANIFEST_SAVE_DEBOUNCE_MS);
	}

	#serializeManifests(): string {
		const serializable = this.#manifests.map((m) => ({
			...m,
			iconPath: null,
			shortcuts: m.shortcuts.map((sc) => ({ ...sc, iconPath: null }))
		}));
		return `${JSON.stringify(serializable)}\n`;
	}

	async #flushManifestsToDisk(): Promise<void> {
		try {
			await writeText(this.#manifestStorePath, this.#serializeManifests(), {
				atomic: true,
				mkdir: true
			});
		} catch {
			// Ignore manifest persistence failures
		}
	}

	#flushManifestsSync(): void {
		try {
			writeTextSync(this.#manifestStorePath, this.#serializeManifests(), {
				atomic: true,
				mkdir: true
			});
		} catch {
			// Ignore manifest persistence failures
		}
	}

	#enrichManifests(
		items: readonly BrowserAppManifest[],
		schedule = true
	): BrowserAppManifest[] {
		const cache = this.#getAssetCache();
		return items.map((m) => {
			let iconPath = m.iconPath;
			if (m.iconUrl) {
				const cached = cache.getCachedManifestIconPath(m.iconUrl);
				if (cached) {
					iconPath = cached;
				} else if (schedule) {
					this.#scheduleManifestIconAsset(m.iconUrl);
				}
			}

			let shortcutsChanged = false;
			const nextShortcuts = m.shortcuts.map((sc) => {
				let scIconPath = sc.iconPath;
				if (sc.iconUrl) {
					const cached = cache.getCachedManifestIconPath(sc.iconUrl);
					if (cached) {
						scIconPath = cached;
					} else if (schedule) {
						this.#scheduleManifestIconAsset(sc.iconUrl);
					}
				}
				if (scIconPath !== sc.iconPath) {
					shortcutsChanged = true;
					return { ...sc, iconPath: scIconPath };
				}
				return sc;
			});

			if (iconPath !== m.iconPath || shortcutsChanged) {
				return {
					...m,
					iconPath,
					shortcuts: shortcutsChanged ? nextShortcuts : m.shortcuts
				};
			}
			return m;
		});
	}

	#mergeManifests(incoming: readonly BrowserAppManifest[], schedule = true): void {
		if (incoming.length === 0) return;
		const byOrigin = new Map<string, BrowserAppManifest>();
		for (const m of this.#manifests) {
			byOrigin.set(m.origin, m);
		}
		for (const m of incoming) {
			byOrigin.set(m.origin, m);
		}
		const merged = Array.from(byOrigin.values())
			.sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))
			.slice(0, MAX_MANIFESTS);
		const enriched = this.#enrichManifests(merged, schedule);
		if (!sameBrowserManifests(this.#manifests, enriched)) {
			this.#manifests = enriched;
			this.#scheduleSaveManifests();
		}
	}

	#enrichTabs(tabs: readonly BrowserTabInfo[], schedule = true): BrowserTabInfo[] {
		const nextTabFavs = new Map<number, string>();
		const out: BrowserTabInfo[] = [];

		for (const t of tabs) {
			const favUrl =
				t.favIconUrl && !t.favIconUrl.startsWith('chrome://') ? t.favIconUrl : '';
			if (favUrl) nextTabFavs.set(t.id, favUrl);

			const mf = matchManifestForUrl(t.url, this.#manifests);
			const nextThemeColor = t.themeColor ?? mf?.themeColor ?? null;
			let nextIconPath = mf?.iconPath ?? t.iconPath;

			if (!nextIconPath) {
				const resolved = this.#resolveIconFast(favUrl, t.url, t.title);
				if (resolved) {
					nextIconPath = resolved;
				} else if (schedule && favUrl) {
					this.#scheduleFaviconAsset(favUrl, t.url, t.title);
				}
			}

			if (nextIconPath !== t.iconPath || nextThemeColor !== t.themeColor) {
				out.push({
					...t,
					iconPath: nextIconPath,
					themeColor: nextThemeColor
				});
			} else {
				out.push(t);
			}
		}

		if (schedule) {
			this.#tabFavById = nextTabFavs;
		}
		return out;
	}

	#enrichMediaPlayers(
		players: readonly BrowserMediaPlayerInfo[],
		schedule = true
	): BrowserMediaPlayerInfo[] {
		const cache = this.#getAssetCache();
		const out: BrowserMediaPlayerInfo[] = [];
		for (const p of players) {
			const favUrl = this.#tabFavById.get(p.tabId) ?? '';
			let iconPath = p.iconPath;
			if (!iconPath) {
				iconPath = this.#resolveIconFast(favUrl, p.url, '');
				if (!iconPath && schedule && favUrl) {
					this.#scheduleFaviconAsset(favUrl, p.url, '');
				}
			}
			let artLocalPath = p.artLocalPath;
			if (!artLocalPath && p.artUrl) {
				artLocalPath = cache.getCachedArtworkPath(p.artUrl);
				if (!artLocalPath && schedule) {
					this.#scheduleArtworkAsset(p.artUrl);
				}
			}
			if (iconPath !== p.iconPath || artLocalPath !== p.artLocalPath) {
				out.push({ ...p, iconPath, artLocalPath });
			} else {
				out.push(p);
			}
		}
		return out;
	}

	#enrichPrivacyEntries(
		entries: readonly BrowserPrivacyEntry[],
		schedule = true
	): BrowserPrivacyEntry[] {
		const out: BrowserPrivacyEntry[] = [];
		for (const p of entries) {
			if (p.iconPath) {
				out.push(p);
				continue;
			}
			const favUrl = this.#tabFavById.get(p.tabId) ?? '';
			const pageUrl = p.origin;
			const resolved = this.#resolveIconFast(favUrl, pageUrl, p.title);
			if (resolved) {
				out.push({ ...p, iconPath: resolved });
			} else {
				if (schedule && favUrl) {
					this.#scheduleFaviconAsset(favUrl, pageUrl, p.title);
				}
				out.push(p);
			}
		}
		return out;
	}

	#recordSessionFavicons(rawSessions: unknown): void {
		if (!Array.isArray(rawSessions)) return;
		const next = new Map<string, string>();
		for (const item of rawSessions) {
			if (!item || typeof item !== 'object') continue;
			const r = item as Record<string, unknown>;
			const sessionId = String(r.sessionId ?? r.id ?? '').trim();
			const favUrl = typeof r.favIconUrl === 'string' ? r.favIconUrl.trim() : '';
			if (sessionId && favUrl && !favUrl.startsWith('chrome://')) {
				next.set(sessionId, favUrl);
			}
		}
		this.#sessionFavById = next;
	}

	#enrichSessionEntries(
		entries: readonly BrowserSessionEntry[],
		schedule = true
	): BrowserSessionEntry[] {
		const out: BrowserSessionEntry[] = [];
		for (const s of entries) {
			if (s.iconPath) {
				out.push(s);
				continue;
			}
			const favUrl = this.#sessionFavById.get(s.sessionId) ?? '';
			const resolved = this.#resolveIconFast(favUrl, s.url, s.title);
			if (resolved) {
				out.push({ ...s, iconPath: resolved });
			} else {
				if (schedule && favUrl) {
					this.#scheduleFaviconAsset(favUrl, s.url, s.title);
				}
				out.push(s);
			}
		}
		return out;
	}

	#enrichBookmarks(entries: readonly BrowserBookmarkEntry[]): BrowserBookmarkEntry[] {
		return entries.map((b) => {
			if (b.iconPath) return b;
			const iconPath = this.#resolveIconFast('', b.url, b.title);
			return iconPath ? { ...b, iconPath } : b;
		});
	}

	#enrichHistory(entries: readonly BrowserHistoryEntry[]): BrowserHistoryEntry[] {
		return entries.map((h) => {
			if (h.iconPath) return h;
			const iconPath = this.#resolveIconFast('', h.url, h.title);
			return iconPath ? { ...h, iconPath } : h;
		});
	}

	#reapplyCachedAssets(): void {
		if (!this.#started) return;
		if (this.#manifests.length > 0) {
			const nextManifests = this.#enrichManifests(this.#manifests, false);
			if (!sameBrowserManifests(this.#manifests, nextManifests)) {
				this.#manifests = nextManifests;
			}
		}
		if (this.#tabs.length > 0) {
			const nextTabs = this.#enrichTabs(this.#tabs, false);
			if (!sameBrowserTabs(this.#tabs, nextTabs)) {
				this.#tabs = nextTabs;
			}
		}
		if (this.#mediaPlayers.length > 0) {
			const nextMedia = this.#enrichMediaPlayers(this.#mediaPlayers, false);
			if (!sameBrowserMediaPlayers(this.#mediaPlayers, nextMedia)) {
				this.#mediaPlayers = nextMedia;
			}
		}
		if (this.#privacyEntries.length > 0) {
			const nextPrivacy = this.#enrichPrivacyEntries(this.#privacyEntries, false);
			if (!sameBrowserPrivacy(this.#privacyEntries, nextPrivacy)) {
				this.#privacyEntries = nextPrivacy;
			}
		}
		if (this.#recentSessions.length > 0) {
			const nextSessions = this.#enrichSessionEntries(this.#recentSessions, false);
			if (!sameBrowserSessions(this.#recentSessions, nextSessions)) {
				this.#recentSessions = nextSessions;
			}
		}
	}

	#resetLiveState(): void {
		this.#connected = false;
		this.#tabs = [];
		this.#mediaPlayers = [];
		this.#downloads = [];
		this.#privacyEntries = [];
		this.#recentSessions = [];
		this.#tabFavById.clear();
		this.#sessionFavById.clear();
		this.#bookmarksCache = null;
		this.#autoPauseState = INITIAL_AUTO_PAUSE_STATE;
		this.#lastDownloadToastMs.clear();
		this.#syncCallQuietState();
		this.#syncWakeLockState();
	}

	#syncWakeLockState(): void {
		const wakeTabs = this.#started ? this.activeWakeLockTabs : [];
		if (wakeTabs.length === 0) {
			if (this.#wakeLockInhibitHandle) {
				this.#wakeLockInhibitHandle.dispose('released');
				this.#wakeLockInhibitHandle = null;
			}
			if (this.#wakeLockActivityHandle) {
				this.#wakeLockActivityHandle.dispose('released');
				this.#wakeLockActivityHandle = null;
			}
			this.#wakeLockLabelKey = '';
			return;
		}

		const labels: string[] = [];
		for (const t of wakeTabs) {
			const name = t.siteName || t.hostname || t.title || 'Web Page';
			if (!labels.includes(name)) labels.push(name);
		}
		const summary = labels.join(', ');
		const reason = `Web Wake Lock: ${summary}`;
		if (this.#wakeLockLabelKey === reason && this.#wakeLockInhibitHandle) {
			return;
		}
		this.#wakeLockLabelKey = reason;

		if (this.#emitWakeLockInhibit) {
			if (this.#wakeLockInhibitHandle && !this.#wakeLockInhibitHandle.disposed) {
				this.#wakeLockInhibitHandle.emit({ reason });
			} else {
				this.#wakeLockInhibitHandle = this.#emitWakeLockInhibit({ reason });
			}
		}
		if (this.#emitWakeLockActivity) {
			const actPayload = {
				priority: 35,
				icon: 'visibility',
				text: summary,
				subtext: 'Keeping screen awake',
				tone: 'neutral'
			};
			if (this.#wakeLockActivityHandle && !this.#wakeLockActivityHandle.disposed) {
				this.#wakeLockActivityHandle.emit(actPayload);
			} else {
				this.#wakeLockActivityHandle = this.#emitWakeLockActivity(actPayload);
			}
		}
	}

	#syncCallQuietState(): void {
		const shouldBeQuiet =
			this.#started &&
			this.#readBoolConfig('autoCallDnd', 'auto-call-dnd', true) &&
			this.activeCallTabs.length > 0;
		if (shouldBeQuiet === this.#callQuietActive) return;
		this.#callQuietActive = shouldBeQuiet;
		this.#ctx?.emit('notifications:quiet', {
			active: shouldBeQuiet,
			source: 'browser-call'
		});
	}

	async #ensureConnected(): Promise<void> {
		if (!this.#started || this.#connecting || this.#connected) return;
		const sockPath = this.#getSocketPath();
		if (!existsSync(sockPath)) return;

		const gen = this.#runGen;
		this.#connecting = true;
		this.#clearReconnectTimer();
		const signal = this.#stopController?.signal;
		let receivedFrame = false;
		let sock: UnixSocket | null = null;

		try {
			const connectAc = new AbortController();
			const onStopAbort = () => connectAc.abort(signal?.reason);
			if (signal?.aborted) {
				connectAc.abort(signal.reason);
			} else {
				signal?.addEventListener('abort', onStopAbort, { once: true });
			}
			const connectTimer = setTimeout(
				() => connectAc.abort(new Error('Browser bridge connect timed out')),
				DEFAULT_CONNECT_TIMEOUT_MS
			);
			try {
				sock = await connectUnix(sockPath, {
					signal: connectAc.signal
				});
			} finally {
				clearTimeout(connectTimer);
				signal?.removeEventListener('abort', onStopAbort);
			}
			if (gen !== this.#runGen || !this.#started || signal?.aborted) {
				sock.close();
				sock = null;
				return;
			}
			this.#socket = sock;
			await sock.writeLine(JSON.stringify({ cmd: 'subscribe' }));

			for await (const line of sock.lines(signal)) {
				if (gen !== this.#runGen || !this.#started || signal?.aborted) break;
				const trimmed = line.trim();
				if (!trimmed) continue;
				let frame: unknown;
				try {
					frame = JSON.parse(trimmed);
				} catch {
					continue;
				}
				if (frame && typeof frame === 'object') {
					if (!receivedFrame) {
						receivedFrame = true;
						this.#connectAttempt = 0;
					}
					this.#handleFrame(frame as Record<string, unknown>);
				}
			}
		} catch {
			// Disconnect / failed connect handled in finally
		} finally {
			if (sock) {
				try {
					sock.close();
				} catch {
					// ignore
				}
			}
			if (gen === this.#runGen) {
				this.#connecting = false;
				if (this.#socket === sock) {
					this.#socket = null;
				}
				this.#rejectPendingRpcs(new Error('Browser bridge disconnected'));
				this.#resetLiveState();

				if (this.#started && !signal?.aborted && existsSync(sockPath)) {
					if (receivedFrame) {
						this.#connectAttempt = 0;
					} else {
						this.#connectAttempt += 1;
					}
					if (receivedFrame || this.#connectAttempt < MAX_STALE_CONNECT_ATTEMPTS) {
						const exp = Math.min(5, Math.max(0, this.#connectAttempt));
						const delay = Math.min(MAX_BACKOFF_MS, 250 * 2 ** exp);
						this.#clearReconnectTimer();
						this.#reconnectTimer = setTimeout(() => {
							this.#reconnectTimer = null;
							void this.#ensureConnected();
						}, delay);
					}
				}
			}
		}
	}

	#rpc(cmd: string, params: Record<string, unknown>): Promise<unknown> {
		const sock = this.#socket;
		if (!this.#started || !this.#connected || !sock) {
			return Promise.reject(new Error('Browser bridge not connected'));
		}
		const id = this.#nextRpcId++;
		return new Promise<unknown>((resolve, reject) => {
			const timer = setTimeout(() => {
				if (this.#pendingRpcs.delete(id)) {
					reject(new Error(`Browser bridge RPC "${cmd}" timed out`));
				}
			}, this.#rpcTimeoutMs);
			this.#pendingRpcs.set(id, { resolve, reject, timer });

			const payload = JSON.stringify({ id, cmd, params });
			void sock.writeLine(payload).catch((err) => {
				const pending = this.#pendingRpcs.get(id);
				if (!pending) return;
				clearTimeout(pending.timer);
				this.#pendingRpcs.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			});
		});
	}

	#handleFrame(msg: Record<string, unknown>): void {
		const type = String(msg.type ?? '');
		switch (type) {
			case 'snapshot': {
				this.#connected = true;
				const data =
					msg.data && typeof msg.data === 'object'
						? (msg.data as Record<string, unknown>)
						: msg;
				const cfg =
					data.config && typeof data.config === 'object'
						? (data.config as Record<string, unknown>)
						: null;
				if (typeof cfg?.noTabsEnabled === 'boolean') {
					this.#noTabsEnabled = cfg.noTabsEnabled;
				}
				if (Array.isArray(data.manifests)) {
					this.#mergeManifests(normalizeList(data.manifests, normalizeBrowserManifest));
				}
				const nextTabs = this.#enrichTabs(normalizeList(data.tabs, normalizeBrowserTab));
				if (!sameBrowserTabs(this.#tabs, nextTabs)) {
					this.#tabs = nextTabs;
				}
				const nextMedia = this.#enrichMediaPlayers(
					normalizeList(data.media ?? data.players, normalizeBrowserMediaPlayer)
				);
				if (!sameBrowserMediaPlayers(this.#mediaPlayers, nextMedia)) {
					this.#mediaPlayers = nextMedia;
				}
				const nextDownloads = normalizeList(data.downloads, normalizeBrowserDownload);
				if (!sameBrowserDownloads(this.#downloads, nextDownloads)) {
					this.#downloads = nextDownloads;
				}
				const nextPrivacy = this.#enrichPrivacyEntries(
					normalizeList(data.privacy ?? data.entries, normalizeBrowserPrivacy)
				);
				if (!sameBrowserPrivacy(this.#privacyEntries, nextPrivacy)) {
					this.#privacyEntries = nextPrivacy;
				}
				this.#recordSessionFavicons(data.sessions);
				const nextSessions = this.#enrichSessionEntries(
					normalizeList(data.sessions, normalizeBrowserSession)
				);
				if (!sameBrowserSessions(this.#recentSessions, nextSessions)) {
					this.#recentSessions = nextSessions;
				}
				this.#syncCallQuietState();
				this.#syncWakeLockState();
				break;
			}

			case 'tabs_updated': {
				this.#connected = true;
				const nextTabs = this.#enrichTabs(normalizeList(msg.tabs, normalizeBrowserTab));
				if (!sameBrowserTabs(this.#tabs, nextTabs)) {
					this.#tabs = nextTabs;
				}
				this.#syncWakeLockState();
				break;
			}

			case 'media_updated': {
				this.#connected = true;
				const prevPlayers = this.#mediaPlayers;
				const nextPlayers = this.#enrichMediaPlayers(
					normalizeList(msg.media ?? msg.players, normalizeBrowserMediaPlayer)
				);
				if (!sameBrowserMediaPlayers(prevPlayers, nextPlayers)) {
					this.#mediaPlayers = nextPlayers;
				}
				if (this.#readBoolConfig('autoPauseMusic', 'auto-pause-music', false)) {
					const decision = computeAutoPauseDecision(
						prevPlayers,
						nextPlayers,
						this.#autoPauseState,
						Date.now()
					);
					this.#autoPauseState = decision.nextState;
					if (decision.action) {
						const mediaAction = decision.action.type === 'resume' ? 'play' : 'pause';
						void this.mediaControl(decision.action.tabId, mediaAction).catch(
							() => {}
						);
					}
				}
				break;
			}

			case 'pip_updated': {
				this.#connected = true;
				const pip = msg.pip as { tabId?: unknown; title?: unknown } | null | undefined;
				this.#pip =
					pip && typeof pip === 'object' && pip.tabId != null
						? {
								tabId: Number(pip.tabId),
								title: String(pip.title ?? ''),
								active: true
							}
						: null;
				break;
			}

			case 'downloads_updated': {
				this.#connected = true;
				const prevDownloads = this.#downloads;
				const nextDownloads = normalizeList(msg.downloads, normalizeBrowserDownload);
				if (!sameBrowserDownloads(prevDownloads, nextDownloads)) {
					this.#downloads = nextDownloads;
				}
				this.#handleDownloadAlerts(prevDownloads, nextDownloads);
				break;
			}

			case 'privacy_updated': {
				this.#connected = true;
				const nextPrivacy = this.#enrichPrivacyEntries(
					normalizeList(msg.privacy ?? msg.entries, normalizeBrowserPrivacy)
				);
				if (!sameBrowserPrivacy(this.#privacyEntries, nextPrivacy)) {
					this.#privacyEntries = nextPrivacy;
				}
				this.#syncCallQuietState();
				break;
			}

			case 'sessions_updated': {
				this.#connected = true;
				this.#recordSessionFavicons(msg.sessions);
				const nextSessions = this.#enrichSessionEntries(
					normalizeList(msg.sessions, normalizeBrowserSession)
				);
				if (!sameBrowserSessions(this.#recentSessions, nextSessions)) {
					this.#recentSessions = nextSessions;
				}
				break;
			}

			case 'config_updated': {
				this.#connected = true;
				const cfg =
					msg.config && typeof msg.config === 'object'
						? (msg.config as Record<string, unknown>)
						: msg;
				if (typeof cfg.noTabsEnabled === 'boolean') {
					this.#noTabsEnabled = cfg.noTabsEnabled;
				}
				break;
			}

			case 'manifests_updated': {
				this.#connected = true;
				this.#mergeManifests(normalizeList(msg.manifests, normalizeBrowserManifest));
				if (this.#tabs.length > 0) {
					const nextTabs = this.#enrichTabs(this.#tabs, false);
					if (!sameBrowserTabs(this.#tabs, nextTabs)) {
						this.#tabs = nextTabs;
					}
				}
				break;
			}

			case 'web_notification': {
				this.#connected = true;
				const raw =
					msg.notification && typeof msg.notification === 'object'
						? (msg.notification as Record<string, unknown>)
						: null;
				if (!raw) break;
				const notifId = String(raw.id ?? '').trim();
				const tabId = Number(raw.tabId ?? -1);
				const url = String(raw.url ?? '').trim();
				const origin = String(raw.origin ?? '').trim();
				const lookupUrl = url || origin;
				const mf = lookupUrl ? matchManifestForUrl(lookupUrl, this.#manifests) : null;
				const iconUrl = String(raw.icon ?? '').trim();
				let iconPath = mf?.iconPath ?? null;
				if (!iconPath && lookupUrl) {
					iconPath = this.#resolveIconFast(iconUrl, lookupUrl, '');
					if (!iconPath && iconUrl) {
						this.#scheduleFaviconAsset(iconUrl, lookupUrl, '');
					}
				}
				const hostname = extractHostname(lookupUrl);
				const siteName = String(raw.siteName ?? '').trim();
				const appName =
					mf?.shortName ||
					mf?.name ||
					siteName ||
					formatSiteLabel(hostname) ||
					'Web Notification';
				const title = String(raw.title ?? '').trim();
				const body = String(raw.body ?? '').trim();
				const tag = String(raw.tag ?? '').trim();
				const silent = Boolean(raw.silent);
				const requireInteraction = Boolean(raw.requireInteraction);
				const notif = this.#ctx?.useOptional<NotificationsBridge>('notifications');
				notif?.notify?.({
					appName,
					summary: title || appName,
					body,
					imagePath: iconPath,
					desktopEntry: lookupUrl ? `web:${extractHostname(lookupUrl) || 'page'}` : undefined,
					replacesKey: tag ? `browser:${origin || lookupUrl}:${tag}` : undefined,
					silent,
					resident: requireInteraction,
					expireTimeoutMs: requireInteraction ? 0 : -1,
					actions: [{ id: 'default', label: 'Open Tab' }],
					onAction: () => {
						if (!this.#started || !this.#connected || !Number.isFinite(tabId) || tabId < 0) {
							return;
						}
						void this.#rpc('notification_action', {
							tabId,
							notifId,
							action: 'click'
						}).catch(() => {});
					},
					onDismiss: () => {
						if (
							!this.#started ||
							!this.#connected ||
							!Number.isFinite(tabId) ||
							tabId < 0 ||
							!notifId
						) {
							return;
						}
						void this.#rpc('notification_action', {
							tabId,
							notifId,
							action: 'close'
						}).catch(() => {});
					}
				});
				break;
			}

			case 'rpc_response': {
				const reqId = Number(msg.id);
				const pending = this.#pendingRpcs.get(reqId);
				if (!pending) break;
				clearTimeout(pending.timer);
				this.#pendingRpcs.delete(reqId);
				if (msg.ok) {
					pending.resolve(msg.result);
				} else {
					pending.reject(
						new Error(String(msg.error || 'Browser bridge RPC returned an error'))
					);
				}
				break;
			}
		}
	}

	#handleDownloadAlerts(
		prev: readonly BrowserDownloadInfo[],
		next: readonly BrowserDownloadInfo[]
	): void {
		const enabled = this.#readBoolConfig('showDownloadAlerts', 'show-download-alerts', true);
		const transitions = detectDownloadTransitions(prev, next);

		for (const done of transitions.newlyCompleted) {
			this.#lastDownloadToastMs.delete(done.id);
		}
		if (!enabled) return;

		const now = Date.now();
		for (const item of [...transitions.newlyActive, ...transitions.progressUpdated]) {
			const isNew = transitions.newlyActive.includes(item);
			const last = this.#lastDownloadToastMs.get(item.id) ?? 0;
			if (!isNew && now - last < DOWNLOAD_TOAST_THROTTLE_MS) continue;
			this.#lastDownloadToastMs.set(item.id, now);
			this.#emitProgressToast(item);
		}

		if (transitions.newlyCompleted.length > 0) {
			for (const done of transitions.newlyCompleted) {
				this.#emitCompletionPreview(done);
			}
		}
	}

	#emitProgressToast(d: BrowserDownloadInfo): void {
		const pct = d.progress !== null ? Math.round(d.progress * 100) : null;
		const statusNote = [
			d.basename || 'Downloading…',
			pct !== null ? `${pct}%` : formatBytesCompact(d.bytesReceived)
		]
			.filter(Boolean)
			.join(' · ');
		const payload = {
			id: 'browser-download',
			source: 'browser-download',
			icon: d.paused ? 'pause_circle' : 'downloading',
			title: d.paused ? 'Download Paused' : 'Downloading…',
			detail: formatDownloadToastBody(d),
			statusNote,
			status: 'active' as const,
			progress: d.progress !== null ? Math.max(0, Math.min(1, d.progress)) : -1,
			persistent: !d.paused,
			durationMs: 8000,
			shelvable: true,
			actions: [
				{
					id: d.paused ? 'resume' : 'pause',
					label: d.paused ? 'Resume' : 'Pause',
					icon: d.paused ? 'play_arrow' : 'pause',
					primary: true,
					onActivate: () =>
						void this.downloadAction(d.id, d.paused ? 'resume' : 'pause').catch(() => {})
				},
				{
					id: 'cancel',
					label: 'Cancel',
					icon: 'close',
					onActivate: () => {
						const h = this.#activeToastHandle;
						this.#activeToastHandle = null;
						if (h && !h.disposed) h.dispose('cancelled');
						void this.downloadAction(d.id, 'cancel').catch(() => {});
					}
				}
			]
		};
		if (this.#activeToastHandle && !this.#activeToastHandle.disposed) {
			this.#activeToastHandle.emit(payload);
		} else {
			this.#activeToastHandle =
				this.#emitDownloadPreview?.(payload) ?? this.#ctx?.emit('preview', payload) ?? null;
		}
	}

	#emitCompletionPreview(d: BrowserDownloadInfo): void {
		const sizeText = d.totalBytes > 0 ? formatBytesCompact(d.totalBytes) : '';
		const statusNote = [d.basename || 'File', sizeText].filter(Boolean).join(' · ');
		const payload = {
			id: 'browser-download',
			source: 'browser-download',
			icon: 'download_done',
			title: 'Download Complete',
			detail: d.filename || d.url,
			statusNote,
			status: 'done' as const,
			persistent: false,
			shelvable: true,
			durationMs: 6500,
			...(d.filename && d.exists !== false
				? {
						media: {
							path: d.filename,
							draggable: true,
							tooltip: `Drag ${d.basename || 'file'} into any app`
						}
					}
				: {}),
			actions: [
				{
					id: 'open',
					label: 'Open',
					icon: 'open_in_new',
					tooltip: 'Open downloaded file',
					primary: true,
					onActivate: () => void this.downloadAction(d.id, 'open').catch(() => {})
				},
				{
					id: 'show',
					label: 'Show in Folder',
					icon: 'folder_open',
					tooltip: 'Reveal in file manager',
					onActivate: () => void this.downloadAction(d.id, 'show').catch(() => {})
				},
				{
					id: 'copy',
					label: 'Copy Path',
					icon: 'content_copy',
					tooltip: 'Copy file path to clipboard',
					onActivate: () => {
						if (d.filename) clipboard.writeText(d.filename);
					}
				}
			]
		};
		if (this.#activeToastHandle && !this.#activeToastHandle.disposed) {
			this.#activeToastHandle.emit(payload);
			this.#activeToastHandle = null;
		} else if (this.#emitDownloadPreview) {
			this.#emitDownloadPreview(payload);
		} else {
			this.#ctx?.emit('preview', payload);
		}
	}

	async #openLocalPath(target: string): Promise<void> {
		const clean = String(target ?? '').trim();
		if (!clean) return;
		try {
			const opened = await apps.openUri(toFileUri(clean));
			if (opened) return;
		} catch {
			// Fall back to xdg-open
		}
		try {
			launchDetached(['xdg-open', clean]);
		} catch {
			// ignore in headless test environments
		}
	}
}
