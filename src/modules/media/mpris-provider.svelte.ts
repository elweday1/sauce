/**
 * Native MPRIS2 D-Bus Media Capability Provider (`shell.media` -> `mpris`).
 *
 * - Zero import-time side effects: subscribes to MPRIS2 signals only inside `start()`,
 *   and unsubscribes every signal ID + cancels every in-flight HTTP request in `stop()`.
 * - 0 Hz idle position tracking: extrapolates `positionSec` smoothly from
 *   `anchorPosSec + rate * (Date.now() - anchorTs) / 1000`, resyncing ONLY on MPRIS
 *   `Seeked`, `PropertiesChanged`, player switches, and explicit seeks (zero polling loops).
 * - Web `fetch()` cover-art fetcher with `AbortController` / `AbortSignal.timeout()`
 *   and strict 5 MiB response cap (zero child process spawning).
 * - Stores cached artwork in `$XDG_CACHE_HOME/shell/art/` with 100-file LRU eviction.
 * - Privacy-first: iTunes HD studio cover lookup is strictly opt-in (`hdArtLookup: false` default).
 */

import { apps } from '#sys/desktop';
import {
	createDbusService,
	dbusCallUnpacked,
	getBusNameOwner,
	getDbusProperty,
	getDbusPropsUnpacked,
	hasDbusBus,
	listBusNames,
	setDbusProperty,
	watchNameOwnerChanged
} from '#sys/dbus';
import { existsSync, listDir, readBytes, remove, stat, touch, writeBytes } from '#sys/fs';
import { getCacheDir } from '#sys/storage';
import { getImageSize, loadImage, releaseImage } from '#ui/image';
import {
	extractPidFromBusName,
	hostFromPwaAppId,
	isGenericBrowserPlayer,
	matchMediaHost,
	matchTabForMprisPlayer,
	resolvePlayerIdentity,
	siteFromWindowTitle,
	type WmWindowLite
} from './player-identity.ts';
import type {
	BrowserContract,
	BrowserMediaPlayerInfo,
	BrowserTabInfo
} from './deps.types.ts';
import type { MediaContract, MediaLoopStatus, MediaPlayerInfo } from './types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';
import { clamp, fnv1aHex } from '#sys/util';
import { createProviderLifecycle, type ProviderLifecycle } from '#ui/lib/provider-lifecycle.ts';

const DBUS_NAME = 'org.freedesktop.DBus';
const DBUS_PATH = '/org/freedesktop/DBus';

const MPRIS_PREFIX = 'org.mpris.MediaPlayer2.';
const MPRIS_PATH = '/org/mpris/MediaPlayer2';
const MPRIS_ROOT_IFACE = 'org.mpris.MediaPlayer2';
const MPRIS_PLAYER_IFACE = 'org.mpris.MediaPlayer2.Player';

const MAX_ART_BYTES = 5 * 1024 * 1024; // 5 MiB hard cap
const ART_LRU_LIMIT = 100;
const TRACK_SWITCH_GRACE_MS = 1200;

const PLAYER_COMPARE_KEYS: ReadonlyArray<keyof PlayerRecord> = [
	'identity',
	'rawIdentity',
	'desktopEntry',
	'pid',
	'matchedWindowId',
	'status',
	'playing',
	'title',
	'artist',
	'album',
	'trackUrl',
	'artUrl',
	'trackId',
	'durationSec',
	'rate',
	'minRate',
	'maxRate',
	'volume',
	'canRaise',
	'canQuit',
	'canControl',
	'canNext',
	'canPrev',
	'canSeek',
	'canShuffle',
	'canLoop',
	'shuffle',
	'loopStatus'
];

interface PlayerRecord {
	busName: string;
	identity: string;
	rawIdentity: string;
	desktopEntry?: string;
	pid: number | null;
	tabId?: number;
	url?: string;
	source?: 'mpris' | 'browser';
	matchedWindowId: string | number | null;
	status: string;
	playing: boolean;
	title: string;
	artist: string;
	album: string;
	trackUrl: string;
	artUrl: string;
	artLocalPath: string | null;
	trackId: string;
	durationSec: number;
	rate: number;
	minRate: number;
	maxRate: number;
	volume: number | null;
	canRaise: boolean;
	canQuit: boolean;
	canControl: boolean;
	canNext: boolean;
	canPrev: boolean;
	canSeek: boolean;
	canShuffle: boolean;
	canLoop: boolean;
	shuffle: boolean;
	loopStatus: MediaLoopStatus;
	lastActiveAt: number;
	browserPositionSec?: number;
	browserUpdatedAtMs?: number;
}

function shortBusIdentity(busName: string): string {
	const raw = busName.startsWith(MPRIS_PREFIX) ? busName.slice(MPRIS_PREFIX.length) : busName;
	const base = raw.split('.')[0] || raw;
	return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'Media Player';
}

function normalizeLoopStatus(raw: unknown): MediaLoopStatus {
	const val = String(raw ?? 'None');
	if (val === 'Track' || val === 'Playlist') return val;
	return 'None';
}

function upgradeArtUrl(url: string): string {
	if (/ytimg\.com|googleusercontent\.com|ggpht\.com/i.test(url)) {
		return url
			.replace(/=w\d+-h\d+[^&]*/i, '=w544-h544-l90-rj')
			.replace(/\/(default|mqdefault|hqdefault|sddefault)\.(jpg|webp)/i, '/maxresdefault.$2');
	}
	return url;
}

function isEphemeralArtPath(localPath: string): boolean {
	return (
		localPath.startsWith('/tmp/') ||
		localPath.startsWith('/var/tmp/') ||
		localPath.startsWith('/dev/shm/') ||
		localPath.startsWith('/run/user/')
	);
}

function hashArtBytes(bytes: Uint8Array): string {
	let h1 = 2166136261;
	let h2 = 0x811c9dc5 ^ 0x9e3779b9;
	for (let i = 0; i < bytes.byteLength; i++) {
		const b = bytes[i];
		h1 = Math.imul(h1 ^ b, 16777619);
		h2 = Math.imul(h2 ^ ((b + (i & 0xff)) & 0xff), 2654435761);
	}
	return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}_${bytes.byteLength.toString(16)}`;
}

function extractLocalArtFilePath(artUrl: string): string | null {
	if (!artUrl.startsWith('file://')) return null;
	const raw = artUrl.slice(7);
	let decoded: string;
	try {
		decoded = decodeURIComponent(raw);
	} catch {
		decoded = raw;
	}
	return decoded || null;
}

function isMeaningfulPlayer(rec: Pick<PlayerRecord, 'playing' | 'title' | 'artist'>): boolean {
	return rec.playing || Boolean(rec.title || rec.artist);
}

function parseMetadata(raw: Record<string, any> | null | undefined): {
	title: string;
	artist: string;
	album: string;
	trackUrl: string;
	artUrl: string;
	trackId: string;
	durationSec: number;
} {
	const m = raw && typeof raw === 'object' ? raw : {};
	const rawArtist = m['xesam:artist'];
	const artist = Array.isArray(rawArtist)
		? rawArtist.map((s) => String(s)).filter(Boolean).join(', ')
		: typeof rawArtist === 'string'
			? rawArtist
			: '';
	const lenUs = Number(m['mpris:length'] ?? 0);
	const validLen = Number.isFinite(lenUs) && lenUs > 0 && lenUs < 1e15;
	return {
		title: String(m['xesam:title'] ?? '').trim(),
		artist: artist.trim(),
		album: String(m['xesam:album'] ?? '').trim(),
		trackUrl: String(m['xesam:url'] ?? '').trim(),
		artUrl: String(m['mpris:artUrl'] ?? '').trim(),
		trackId: String(m['mpris:trackid'] ?? ''),
		durationSec: validLen ? lenUs / 1_000_000 : 0
	};
}

async function isLowResImage(filePath: string): Promise<boolean> {
	const handle = await loadImage(filePath);
	if (!handle) return false;
	try {
		const size = getImageSize(handle);
		if (!size) return false;
		const { width: w, height: h } = size;
		return w < 220 || h < 220 || Math.abs(w - h) > Math.max(w, h) * 0.35;
	} catch {
		return false;
	} finally {
		releaseImage(handle);
	}
}

function touchFileMtime(filePath: string): void {
	void touch(filePath).catch(() => {});
}

async function evictArtCacheLru(cacheDir: string, maxFiles = ART_LRU_LIMIT): Promise<void> {
	try {
		if (!existsSync(cacheDir)) return;
		const listed = await listDir(cacheDir);
		const candidates = listed.filter(
			(entry) => entry.kind === 'file' && entry.name && !entry.name.includes('.tmp.')
		);
		if (candidates.length <= maxFiles) return;

		const entries = await Promise.all(
			candidates.map(async (entry) => {
				try {
					const st = await stat(entry.path);
					return { path: entry.path, mtime: st?.mtimeMs ?? 0 };
				} catch {
					return { path: entry.path, mtime: 0 };
				}
			})
		);

		if (entries.length <= maxFiles) return;
		entries.sort((a, b) => a.mtime - b.mtime);
		const toDelete = entries.slice(0, entries.length - maxFiles);
		await Promise.allSettled(toDelete.map((item) => remove(item.path)));
	} catch {
		// ignore
	}
}

function parseBrowserTabBusId(busName: string): number | null {
	if (!busName.startsWith('browser:tab:')) return null;
	const raw = Number(busName.slice('browser:tab:'.length));
	return Number.isInteger(raw) && raw > 0 ? raw : null;
}

function isChromiumBrowserMpris(
	rec: Pick<PlayerRecord, 'busName' | 'rawIdentity' | 'desktopEntry' | 'source'>
): boolean {
	if (rec.source === 'browser') return false;
	if (!isGenericBrowserPlayer(rec.busName, rec.rawIdentity, rec.desktopEntry)) {
		return false;
	}
	const lowerBus = rec.busName.toLowerCase();
	const lowerId = rec.rawIdentity.trim().toLowerCase();
	const lowerDesk = (rec.desktopEntry ?? '').trim().toLowerCase();
	if (
		lowerBus.startsWith('org.mpris.mediaplayer2.chromium') ||
		lowerBus.startsWith('org.mpris.mediaplayer2.chrome') ||
		lowerBus.startsWith('org.mpris.mediaplayer2.helium')
	) {
		return true;
	}
	return (
		lowerId === 'helium' ||
		lowerId === 'chromium' ||
		lowerId === 'chrome' ||
		lowerId === 'google chrome' ||
		lowerDesk.includes('helium') ||
		lowerDesk.includes('chromium') ||
		lowerDesk.includes('chrome')
	);
}

function toPublicPlayerInfo(rec: PlayerRecord): MediaPlayerInfo {
	return {
		busName: rec.busName,
		identity: rec.identity,
		...(rec.desktopEntry ? { desktopEntry: rec.desktopEntry } : {}),
		...(rec.pid !== undefined && (rec.pid !== null || rec.source === 'browser') ? { pid: rec.pid } : {}),
		...(rec.tabId !== undefined ? { tabId: rec.tabId } : {}),
		...(rec.url !== undefined ? { url: rec.url } : {}),
		...(rec.source !== undefined ? { source: rec.source } : {}),
		playing: rec.playing,
		title: rec.title,
		artist: rec.artist,
		album: rec.album,
		artUrl: rec.artUrl,
		artLocalPath: rec.artLocalPath
	};
}

class MprisMediaProvider implements MediaContract {
	readonly id = 'mpris';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext;
	#lifecycle = createProviderLifecycle();
	#playerDisposers = new Map<string, ProviderLifecycle>();
	#ownerToBus = new Map<string, string>();
	#ignoredSenders = new Set<string>();
	#discoverInFlight = false;
	#lastPosSyncByBus = new Map<string, number>();
	#posSyncInFlight = new Set<string>();
	#inspectInFlight = new Set<string>();
	#stopController: AbortController | null = null;
	#hdArtLookup: boolean;
	#artRequestSeq = new Map<string, number>();
	#busEpochs = new Map<string, number>();
	#wmWindows: WmWindowLite[] = [];
	#resolvedSiteByBus = new Map<
		string,
		{ identity: string; matchedWindowId: string | number | null; trackKey: string }
	>();
	#desktopNameCache = new Map<string, string | null>();
	#ephemeralArtCache = new Map<string, string>();
	#winFocusOrder = new Map<string, number>();
	#focusSeq = 0;
	#explicitQuitBuses = new Set<string>();
	#graceTimer: ReturnType<typeof setTimeout> | null = null;

	#playersMap = $state.raw<Record<string, PlayerRecord>>({});
	#graceRecord = $state.raw<PlayerRecord | null>(null);
	#selectedBusName = $state<string | null>(null);
	#browserRev = $state(0);
	#browserSeekOverride = $state.raw<{
		busName: string;
		prevPosSec: number;
		posSec: number;
		baseUpdatedAt: number;
		trackSig: string;
		setAt: number;
	} | null>(null);
	#browserSeekTimer: ReturnType<typeof setTimeout> | null = null;

	// 0 Hz position extrapolation anchor (updated ONLY on Seeked / PropertiesChanged / seek / player change)
	#anchorPosSec = $state(0);
	#anchorTs = $state(0);
	#anchorPlaying = $state(false);
	#anchorRate = $state(1);

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#hdArtLookup = Boolean(ctx.config.hdArtLookup ?? ctx.config['hd-art-lookup'] ?? false);
	}

	#getBrowser(): BrowserContract | undefined {
		void this.#browserRev;
		return this.#ctx.useOptional<BrowserContract>('browser');
	}

	#getArtCacheDir(): string {
		return `${getCacheDir('shell')}/art`;
	}

	#lookupDesktopAppName(appId: string): string | null {
		if (!appId) return null;
		if (this.#desktopNameCache.has(appId)) {
			return this.#desktopNameCache.get(appId) ?? null;
		}
		let name: string | null;
		try {
			const lower = appId.toLowerCase();
			const info =
				apps.find(appId) ??
				(appId.endsWith('.desktop') ? null : apps.find(`${appId}.desktop`)) ??
				(lower !== appId ? apps.find(lower) ?? apps.find(`${lower}.desktop`) : null);
			name = info?.name?.trim() || null;
		} catch {
			name = null;
		}
		this.#desktopNameCache.set(appId, name);
		return name;
	}

	#resolveRecordIdentity(rec: {
		busName: string;
		rawIdentity: string;
		desktopEntry?: string;
		pid: number | null;
		title: string;
		artist: string;
		album: string;
		trackUrl: string;
		artUrl: string;
	}) {
		const browser = this.#getBrowser();
		const browserTabs =
			browser?.connected && browser.mediaPlayers.length === 0 ? browser.tabs : undefined;
		const resolved = resolvePlayerIdentity(
			{
				busName: rec.busName,
				rawIdentity: rec.rawIdentity,
				desktopEntry: rec.desktopEntry,
				pid: rec.pid,
				title: rec.title,
				artist: rec.artist,
				album: rec.album,
				trackUrl: rec.trackUrl,
				artUrl: rec.artUrl
			},
			this.#wmWindows,
			{
				lookupDesktopAppName: (appId) => this.#lookupDesktopAppName(appId),
				remembered: this.#resolvedSiteByBus.get(rec.busName) ?? null,
				browserTabs
			}
		);
		if (resolved.fromMediaHint) {
			const trackKey = `${rec.title.trim().replace(/\s+/g, ' ').toLowerCase()}|${rec.artist.trim().replace(/\s+/g, ' ').toLowerCase()}`;
			this.#resolvedSiteByBus.set(rec.busName, {
				identity: resolved.identity,
				matchedWindowId: resolved.matchedWindowId,
				trackKey
			});
		}
		return resolved;
	}

	#resolveLocalArtImmediate(artUrl: string): string | null {
		const decoded = extractLocalArtFilePath(artUrl);
		if (!decoded) return null;
		if (isEphemeralArtPath(decoded)) {
			const cached = this.#ephemeralArtCache.get(decoded);
			if (cached && existsSync(cached)) return cached;
		}
		return existsSync(decoded) ? decoded : null;
	}

	#onWmWindowsChanged(rawWindows: any[]): void {
		const validRaw = rawWindows.filter((w) => w && typeof w === 'object');
		const liveWinKeys = new Set<string>();
		let prevTopFocusedKey: string | null = null;
		let prevTopOrder = 0;
		for (const [k, ord] of this.#winFocusOrder.entries()) {
			if (ord > prevTopOrder) {
				prevTopOrder = ord;
				prevTopFocusedKey = k;
			}
		}
		for (const w of validRaw) {
			if (w.id === undefined || w.id === null) continue;
			const k = String(w.id);
			liveWinKeys.add(k);
			if (Boolean(w.focused ?? w.is_focused) && k !== prevTopFocusedKey) {
				this.#focusSeq += 1;
				this.#winFocusOrder.set(k, this.#focusSeq);
				prevTopFocusedKey = k;
			}
		}
		for (const k of this.#winFocusOrder.keys()) {
			if (!liveWinKeys.has(k)) {
				this.#winFocusOrder.delete(k);
			}
		}

		this.#wmWindows = validRaw.map((w) => ({
			id: w.id,
			title: typeof w.title === 'string' ? w.title : '',
			appId:
				typeof w.appId === 'string'
					? w.appId
					: typeof w.app_id === 'string'
						? w.app_id
						: '',
			pid: typeof w.pid === 'number' ? w.pid : undefined,
			focused: Boolean(w.focused ?? w.is_focused),
			focusOrder:
				w.id !== undefined && w.id !== null ? (this.#winFocusOrder.get(String(w.id)) ?? 0) : 0
		}));

		const currentEntries = Object.entries(this.#playersMap);
		if (currentEntries.length > 0) {
			let changed = false;
			const updated: Record<string, PlayerRecord> = {};
			for (const [bus, rec] of currentEntries) {
				const resolved = this.#resolveRecordIdentity(rec);
				if (resolved.identity !== rec.identity || resolved.matchedWindowId !== rec.matchedWindowId) {
					updated[bus] = {
						...rec,
						identity: resolved.identity,
						matchedWindowId: resolved.matchedWindowId
					};
					changed = true;
				} else {
					updated[bus] = rec;
				}
			}
			if (changed) {
				this.#playersMap = updated;
			}
		}

		if (this.#graceRecord) {
			const rec = this.#graceRecord;
			const resolved = this.#resolveRecordIdentity(rec);
			if (resolved.identity !== rec.identity || resolved.matchedWindowId !== rec.matchedWindowId) {
				this.#graceRecord = {
					...rec,
					identity: resolved.identity,
					matchedWindowId: resolved.matchedWindowId
				};
			}
		}
	}

	#clearGraceHold(): void {
		if (this.#graceTimer !== null) {
			clearTimeout(this.#graceTimer);
			this.#graceTimer = null;
		}
		this.#graceRecord = null;
	}

	#enterGraceHold(snapshot: PlayerRecord): void {
		const frozen = this.#computeExtrapolatedPosition(snapshot.durationSec);
		this.#setPositionAnchor(frozen, false, snapshot.rate);

		if (this.#graceTimer !== null) {
			clearTimeout(this.#graceTimer);
		}
		if (!(this.#graceRecord?.busName === snapshot.busName && isMeaningfulPlayer(this.#graceRecord))) {
			this.#graceRecord = snapshot;
		}
		this.#graceTimer = setTimeout(() => {
			this.#onGraceExpired();
		}, TRACK_SWITCH_GRACE_MS);
	}

	#onGraceExpired(): void {
		this.#graceTimer = null;
		const expiredBus = this.#graceRecord?.busName ?? null;
		this.#graceRecord = null;
		if (expiredBus && !(expiredBus in this.#playersMap)) {
			this.#resolvedSiteByBus.delete(expiredBus);
			if (this.#selectedBusName === expiredBus) {
				this.#selectedBusName = null;
			}
		}
		const active = this.#pickActiveRecord();
		if (active) {
			this.#setPositionAnchor(0, active.playing, active.rate);
			void this.#syncPositionForBus(active.busName, true);
		} else {
			this.#setPositionAnchor(0, false, 1);
		}
	}

	async #fetchBytes(url: string, timeoutMs = 8000, maxBytes = MAX_ART_BYTES): Promise<Uint8Array> {
		const stopSignal = this.#stopController?.signal;
		if (!this.#lifecycle.alive || stopSignal?.aborted) {
			throw new Error('Provider stopped');
		}
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const signal = stopSignal ? AbortSignal.any([stopSignal, timeoutSignal]) : timeoutSignal;
		const resp = await fetch(url, { signal });
		if (!resp.ok) {
			throw new Error(`HTTP ${resp.status} for ${url}`);
		}
		const contentLength = Number(resp.headers.get('content-length') ?? 0);
		if (Number.isFinite(contentLength) && contentLength > maxBytes) {
			throw new Error(`Response exceeds ${maxBytes} byte cap`);
		}
		const buf = await resp.arrayBuffer();
		if (buf.byteLength > maxBytes) {
			throw new Error(`Response exceeds ${maxBytes} byte cap`);
		}
		return new Uint8Array(buf);
	}

	#matchWindowForBrowserPlayer(
		p: BrowserMediaPlayerInfo,
		tabs: readonly BrowserTabInfo[]
	): string | number | null {
		if (this.#wmWindows.length === 0) return null;
		const tab = tabs.find((t) => t.id === p.tabId) ?? null;
		const tabTitle = (tab?.title ?? p.title ?? '').trim().toLowerCase();
		const siteLower = (p.siteName || p.hostname || '').trim().toLowerCase();
		const hostLower = (p.hostname || '').trim().toLowerCase().replace(/^www\./, '');
		let bestId: string | number | null = null;
		let bestScore = 0;

		for (const w of this.#wmWindows) {
			const wTitle = (w.title ?? '').trim().toLowerCase();
			const wApp = (w.appId ?? '').trim().toLowerCase();
			const pwaHost = w.appId ? hostFromPwaAppId(w.appId) : null;
			const isBrowserOrPwa =
				Boolean(pwaHost) ||
				wApp.includes('helium') ||
				wApp.includes('chromium') ||
				wApp.includes('chrome');
			if (!isBrowserOrPwa) continue;

			let score = 5;
			if (pwaHost && hostLower && (pwaHost === hostLower || pwaHost.endsWith(`.${hostLower}`))) {
				score += 60;
			}
			if (pwaHost && matchMediaHost(pwaHost) === p.siteName) {
				score += 30;
			}
			if (tabTitle && tabTitle.length >= 3 && wTitle.includes(tabTitle)) {
				score += 50;
			} else if (
				p.title &&
				p.title.trim().length >= 3 &&
				wTitle.includes(p.title.trim().toLowerCase())
			) {
				score += 40;
			}
			if (
				siteLower &&
				(wTitle.includes(siteLower) || siteFromWindowTitle(w.title ?? '', 'Helium') === p.siteName)
			) {
				score += 20;
			}
			if (tab?.focused && w.focused) score += 15;
			else if (w.focused) score += 5;

			if (score > bestScore) {
				bestScore = score;
				bestId = w.id ?? null;
			}
		}
		return bestId;
	}

	#browserPlayerToRecord(p: BrowserMediaPlayerInfo): PlayerRecord {
		const busName = `browser:tab:${p.tabId}`;
		const identity = (p.siteName || p.hostname || 'Helium').trim();
		const durationSec = Number.isFinite(p.durationSec) && p.durationSec > 0 ? p.durationSec : 0;
		const rate = Number.isFinite(p.rate) && p.rate > 0 ? p.rate : 1;
		const volume = Number.isFinite(p.volume) ? Math.max(0, Math.min(1, p.volume)) : 1;
		const updatedAtMs =
			Number.isFinite(p.updatedAtMs) && p.updatedAtMs > 0 ? p.updatedAtMs : Date.now();
		const validArtPath =
			p.artLocalPath && existsSync(p.artLocalPath) ? p.artLocalPath : null;
		const fallbackIconPath =
			!p.artUrl && p.iconPath && existsSync(p.iconPath) ? p.iconPath : null;
		return {
			busName,
			identity,
			rawIdentity: identity,
			desktopEntry: 'helium',
			pid: null,
			tabId: p.tabId,
			url: p.url,
			source: 'browser',
			matchedWindowId: null,
			status: p.playing ? 'Playing' : 'Paused',
			playing: Boolean(p.playing),
			title: p.title ?? '',
			artist: p.artist ?? '',
			album: p.album ?? '',
			trackUrl: p.url ?? '',
			artUrl: p.artUrl ?? '',
			artLocalPath: validArtPath ?? fallbackIconPath,
			trackId: '',
			durationSec,
			rate,
			minRate: 0.5,
			maxRate: 2,
			volume,
			canRaise: true,
			canQuit: true,
			canControl: true,
			canNext: Boolean(p.canNext),
			canPrev: Boolean(p.canPrev),
			canSeek: Boolean(p.canSeek || durationSec > 0),
			canShuffle: false,
			canLoop: false,
			shuffle: false,
			loopStatus: 'None',
			lastActiveAt: updatedAtMs,
			browserPositionSec: Math.max(0, Number.isFinite(p.positionSec) ? p.positionSec : 0),
			browserUpdatedAtMs: updatedAtMs
		};
	}

	#resolveEffectiveMprisRecord(
		rec: PlayerRecord,
		browser: BrowserContract | undefined
	): PlayerRecord {
		if (
			browser?.connected &&
			browser.mediaPlayers.length === 0 &&
			isChromiumBrowserMpris(rec) &&
			browser.tabs.length > 0
		) {
			const input = {
				busName: rec.busName,
				rawIdentity: rec.rawIdentity,
				desktopEntry: rec.desktopEntry,
				pid: rec.pid,
				title: rec.title,
				artist: rec.artist,
				album: rec.album,
				trackUrl: rec.trackUrl,
				artUrl: rec.artUrl
			};
			const tabMatch = matchTabForMprisPlayer(input, browser.tabs, this.#wmWindows);
			const resolved = resolvePlayerIdentity(input, this.#wmWindows, {
				lookupDesktopAppName: (appId) => this.#lookupDesktopAppName(appId),
				remembered: this.#resolvedSiteByBus.get(rec.busName) ?? null,
				browserTabs: browser.tabs
			});
			const fallbackIcon =
				!rec.artLocalPath && tabMatch?.iconPath && existsSync(tabMatch.iconPath)
					? tabMatch.iconPath
					: rec.artLocalPath;
			return {
				...rec,
				source: 'mpris',
				identity: resolved.identity,
				matchedWindowId: resolved.matchedWindowId ?? rec.matchedWindowId,
				artLocalPath: fallbackIcon
			};
		}
		return rec.source ? rec : { ...rec, source: 'mpris' };
	}

	#collectLiveRecords(): PlayerRecord[] {
		const browser = this.#getBrowser();
		const browserConnected = Boolean(browser?.connected);
		const browserMedia = browserConnected ? (browser?.mediaPlayers ?? []) : [];
		const suppressChromium = browserConnected && browserMedia.length > 0;

		const list: PlayerRecord[] = [];
		for (const rec of Object.values(this.#playersMap)) {
			if (suppressChromium && isChromiumBrowserMpris(rec)) continue;
			if (!isMeaningfulPlayer(rec)) continue;
			list.push(this.#resolveEffectiveMprisRecord(rec, browser));
		}
		for (const p of browserMedia) {
			const rec = this.#browserPlayerToRecord(p);
			if (isMeaningfulPlayer(rec)) {
				list.push(rec);
			}
		}
		return list;
	}

	#pickRealActiveRecord(): PlayerRecord | null {
		const meaningful = this.#collectLiveRecords();
		if (meaningful.length === 0) return null;

		if (this.#selectedBusName) {
			const exact = meaningful.find(
				(p) =>
					p.busName === this.#selectedBusName ||
					p.identity === this.#selectedBusName ||
					p.rawIdentity === this.#selectedBusName
			);
			if (exact) return exact;
		}

		const playing = meaningful.filter((p) => p.playing);
		if (playing.length > 0) {
			playing.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
			return playing[0];
		}

		meaningful.sort((a, b) => b.lastActiveAt - a.lastActiveAt);
		return meaningful[0];
	}

	#pickActiveRecord(): PlayerRecord | null {
		const browser = this.#getBrowser();
		const suppressChromium = Boolean(browser?.connected && browser.mediaPlayers.length > 0);
		if (
			this.#graceRecord &&
			!(suppressChromium && isChromiumBrowserMpris(this.#graceRecord))
		) {
			if (this.#collectLiveRecords().some((p) => p.playing)) {
				return this.#pickRealActiveRecord();
			}
			return this.#resolveEffectiveMprisRecord(this.#graceRecord, browser);
		}
		return this.#pickRealActiveRecord();
	}

	#setPositionAnchor(posSec: number, playing: boolean, rate: number): void {
		this.#anchorPosSec = Math.max(0, Number.isFinite(posSec) ? posSec : 0);
		this.#anchorTs = Date.now();
		this.#anchorPlaying = playing;
		this.#anchorRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
	}

	#computeExtrapolatedPosition(durationSec: number): number {
		if (!this.#anchorPlaying) return this.#anchorPosSec;
		const elapsedSec = Math.max(0, (Date.now() - this.#anchorTs) / 1000);
		const extrapolated = this.#anchorPosSec + elapsedSec * this.#anchorRate;
		return durationSec > 0 ? Math.min(durationSec, extrapolated) : extrapolated;
	}

	#clearBrowserSeekOverride(): void {
		if (this.#browserSeekTimer !== null) {
			clearTimeout(this.#browserSeekTimer);
			this.#browserSeekTimer = null;
		}
		this.#browserSeekOverride = null;
	}

	#computeBrowserPosition(rec: PlayerRecord): number {
		const basePos = rec.browserPositionSec ?? 0;
		const override = this.#browserSeekOverride;
		const trackSig = `${rec.title}|${rec.artist}`;
		if (
			override &&
			override.busName === rec.busName &&
			override.trackSig === trackSig &&
			Date.now() - override.setAt < 1600
		) {
			const hasNewerPacket = (rec.browserUpdatedAtMs ?? 0) > override.baseUpdatedAt;
			const converged =
				hasNewerPacket &&
				(Math.abs(basePos - override.posSec) <= 2.0 ||
					Math.abs(basePos - override.posSec) < Math.abs(override.prevPosSec - override.posSec) * 0.5);
			if (!converged) {
				const seekElapsed = rec.playing ? Math.max(0, (Date.now() - override.setAt) / 1000) : 0;
				const seekRate = Number.isFinite(rec.rate) && rec.rate > 0 ? rec.rate : 1;
				const seekPos = override.posSec + seekElapsed * seekRate;
				return rec.durationSec > 0 ? Math.min(rec.durationSec, seekPos) : seekPos;
			}
		}
		if (!rec.playing) {
			return rec.durationSec > 0 ? Math.min(rec.durationSec, basePos) : basePos;
		}
		const elapsedSec = Math.max(0, (Date.now() - (rec.browserUpdatedAtMs ?? Date.now())) / 1000);
		const rate = Number.isFinite(rec.rate) && rec.rate > 0 ? rec.rate : 1;
		const extrapolated = basePos + elapsedSec * rate;
		return rec.durationSec > 0 ? Math.min(rec.durationSec, extrapolated) : extrapolated;
	}

	get players(): MediaPlayerInfo[] {
		const browser = this.#getBrowser();
		const suppressChromium = Boolean(browser?.connected && browser.mediaPlayers.length > 0);
		const list = this.#collectLiveRecords();
		if (
			this.#graceRecord &&
			!(suppressChromium && isChromiumBrowserMpris(this.#graceRecord)) &&
			!list.some((p) => p.busName === this.#graceRecord!.busName)
		) {
			list.push(this.#resolveEffectiveMprisRecord(this.#graceRecord, browser));
		}
		return list
			.sort((a, b) => Number(b.playing) - Number(a.playing) || b.lastActiveAt - a.lastActiveAt)
			.map(toPublicPlayerInfo);
	}

	get activePlayer(): MediaPlayerInfo | null {
		const rec = this.#pickActiveRecord();
		return rec ? toPublicPlayerInfo(rec) : null;
	}

	get playing(): boolean {
		return this.#pickActiveRecord()?.playing ?? false;
	}

	get title(): string {
		return this.#pickActiveRecord()?.title ?? '';
	}

	get artist(): string {
		return this.#pickActiveRecord()?.artist ?? '';
	}

	get album(): string {
		return this.#pickActiveRecord()?.album ?? '';
	}

	get artUrl(): string {
		return this.#pickActiveRecord()?.artUrl ?? '';
	}

	get artLocalPath(): string | null {
		return this.#pickActiveRecord()?.artLocalPath ?? null;
	}

	get positionSec(): number {
		const rec = this.#pickActiveRecord();
		if (!rec) return 0;
		if (rec.source === 'browser') {
			return this.#computeBrowserPosition(rec);
		}
		return this.#computeExtrapolatedPosition(rec.durationSec);
	}

	get durationSec(): number {
		return this.#pickActiveRecord()?.durationSec ?? 0;
	}

	get canNext(): boolean {
		return this.#pickActiveRecord()?.canNext ?? false;
	}

	get canPrev(): boolean {
		return this.#pickActiveRecord()?.canPrev ?? false;
	}

	get canSeek(): boolean {
		const rec = this.#pickActiveRecord();
		return rec ? rec.canSeek || rec.durationSec > 0 : false;
	}

	get canShuffle(): boolean {
		return Boolean(this.#pickActiveRecord()?.canShuffle);
	}

	get canLoop(): boolean {
		return Boolean(this.#pickActiveRecord()?.canLoop);
	}

	get shuffle(): boolean {
		return this.#pickActiveRecord()?.shuffle ?? false;
	}

	get loopStatus(): MediaLoopStatus {
		return this.#pickActiveRecord()?.loopStatus ?? 'None';
	}

	get rate(): number {
		return this.#pickActiveRecord()?.rate ?? 1;
	}

	get minRate(): number {
		return this.#pickActiveRecord()?.minRate ?? 1;
	}

	get maxRate(): number {
		return this.#pickActiveRecord()?.maxRate ?? 1;
	}

	get volume(): number | null {
		return this.#pickActiveRecord()?.volume ?? null;
	}

	get canRaise(): boolean {
		const rec = this.#pickActiveRecord();
		return Boolean(rec && (rec.canRaise || rec.matchedWindowId !== null));
	}

	get canQuit(): boolean {
		return Boolean(this.#pickActiveRecord()?.canQuit);
	}

	async start(): Promise<void> {
		if (!this.#lifecycle.start()) return;
		this.#stopController = new AbortController();

		// Subscribe to retained compositor window list (zero cross-module coupling)
		if (this.#ctx.on) {
			let activeWinEv: any = null;
			let unsubWinUpdate: (() => void) | null = null;
			let unsubWinDispose: (() => void) | null = null;
			const unsubWm = this.#ctx.on('wm:windows', (data: any, ev: any) => {
				unsubWinUpdate?.();
				unsubWinDispose?.();
				activeWinEv = ev;
				this.#onWmWindowsChanged(Array.isArray(data?.windows) ? data.windows : []);
				unsubWinUpdate = ev.onUpdate((next: any) => {
					if (activeWinEv === ev) {
						this.#onWmWindowsChanged(Array.isArray(next?.windows) ? next.windows : []);
					}
				});
				unsubWinDispose = ev.onDispose(() => {
					if (activeWinEv === ev) {
						activeWinEv = null;
						this.#onWmWindowsChanged([]);
					}
				});
			});
			this.#lifecycle.track(() => {
				unsubWm?.();
				unsubWinUpdate?.();
				unsubWinDispose?.();
				activeWinEv = null;
			});

			const bumpBrowser = () => {
				this.#browserRev += 1;
			};
			for (const ev of ['host:module-enabled', 'host:module-disabled', 'host:module-reloaded', 'host:started'] as const) {
				this.#lifecycle.track(this.#ctx.on(ev, bumpBrowser));
			}
		}

		if (!hasDbusBus('session')) return;

		// Watch MPRIS2 players appearing and disappearing
		this.#lifecycle.track(
			watchNameOwnerChanged('session', (name, oldOwner, newOwner) => {
				if (!this.#lifecycle.alive || !name.startsWith(MPRIS_PREFIX)) return;
				if (name === 'org.mpris.MediaPlayer2.playerctld') {
					if (oldOwner) this.#ignoredSenders.delete(oldOwner);
					if (newOwner) this.#ignoredSenders.add(newOwner);
					return;
				}

				if (oldOwner) this.#ownerToBus.delete(oldOwner);
				if (newOwner) {
					this.#ownerToBus.set(newOwner, name);
					this.#busEpochs.set(name, (this.#busEpochs.get(name) ?? 0) + 1);
					this.#ensurePlayerSignals(name);
					void this.#inspectPlayer(name, newOwner);
				} else {
					this.#detachPlayerSignals(name);
					this.#busEpochs.set(name, (this.#busEpochs.get(name) ?? 0) + 1);
					if (name in this.#playersMap) {
						const wasExplicitQuit = this.#explicitQuitBuses.delete(name);
						const prevRealActive = this.#pickRealActiveRecord();
						const removed = this.#playersMap[name];
						const next = { ...this.#playersMap };
						delete next[name];
						this.#playersMap = next;
						this.#artRequestSeq.delete(name);
						this.#lastPosSyncByBus.delete(name);

						const anotherPlaying = Object.values(next).some((p) => p.playing);
						const shouldHoldGrace =
							!wasExplicitQuit &&
							!anotherPlaying &&
							(prevRealActive?.busName === name || this.#graceRecord?.busName === name) &&
							(isMeaningfulPlayer(removed) || this.#graceRecord?.busName === name);

						if (shouldHoldGrace) {
							this.#enterGraceHold(removed);
						} else {
							if (this.#selectedBusName === name) {
								this.#selectedBusName = null;
							}
							this.#resolvedSiteByBus.delete(name);
							if (this.#graceRecord?.busName === name) {
								this.#clearGraceHold();
							}
							const active = this.#pickActiveRecord();
							if (active) {
								this.#setPositionAnchor(0, active.playing, active.rate);
								void this.#syncPositionForBus(active.busName, true);
							} else {
								this.#setPositionAnchor(0, false, 1);
							}
						}
					}
				}
			})
		);

		await this.#discoverPlayers();
	}

	#ensurePlayerSignals(busName: string): void {
		if (
			!this.#lifecycle.alive ||
			!busName ||
			busName === 'org.mpris.MediaPlayer2.playerctld' ||
			this.#playerDisposers.has(busName)
		) {
			return;
		}

		const bag = createProviderLifecycle();
		bag.start();
		const svc = createDbusService('session', busName);
		const match = (meta: { sender: string }) => !this.#ignoredSenders.has(meta.sender);

		// Scope PropertiesChanged & Seeked strictly to this tracked player's bus name, path, and Player interface
		bag.track(
			svc.watchProps(
				MPRIS_PLAYER_IFACE,
				(changed) => {
					if (this.#lifecycle.alive) this.#applyPlayerPatch(busName, changed);
				},
				{ path: MPRIS_PATH, match }
			)
		);
		bag.track(
			svc.watchSignal(
				MPRIS_PLAYER_IFACE,
				'Seeked',
				(unpacked) => {
					if (!this.#lifecycle.alive) return;
					const posUs = Number(Array.isArray(unpacked) ? unpacked[0] : unpacked);
					const active = this.#pickActiveRecord();
					if (
						active &&
						active.busName === busName &&
						Number.isFinite(posUs) &&
						posUs >= 0 &&
						posUs < 1e15
					) {
						this.#setPositionAnchor(posUs / 1_000_000, active.playing, active.rate);
					}
				},
				{ path: MPRIS_PATH, match }
			)
		);

		this.#playerDisposers.set(busName, bag);
	}

	#detachPlayerSignals(busName: string): void {
		const bag = this.#playerDisposers.get(busName);
		if (!bag) return;
		this.#playerDisposers.delete(busName);
		bag.stop();
	}

	stop(): void {
		if (!this.#lifecycle.alive) return;

		this.#clearGraceHold();
		this.#stopController?.abort();
		this.#stopController = null;

		for (const bag of this.#playerDisposers.values()) bag.stop();
		this.#playerDisposers.clear();
		this.#lifecycle.stop();
		this.#ownerToBus.clear();
		this.#ignoredSenders.clear();
		this.#lastPosSyncByBus.clear();
		this.#posSyncInFlight.clear();
		this.#inspectInFlight.clear();
		this.#artRequestSeq.clear();
		this.#busEpochs.clear();
		this.#explicitQuitBuses.clear();
		this.#resolvedSiteByBus.clear();
		this.#desktopNameCache.clear();
		this.#ephemeralArtCache.clear();
		this.#winFocusOrder.clear();
		this.#focusSeq = 0;
		this.#wmWindows = [];
		this.#discoverInFlight = false;
		this.#playersMap = {};
		this.#selectedBusName = null;
		this.#clearBrowserSeekOverride();
		this.#setPositionAnchor(0, false, 1);
	}

	async #discoverPlayers(): Promise<void> {
		if (this.#discoverInFlight || !this.#lifecycle.alive) return;
		this.#discoverInFlight = true;
		try {
			const names = await listBusNames('session', 2500);
			if (!this.#lifecycle.alive) return;

			const tasks: Array<Promise<unknown>> = [];
			// Cache playerctld's unique bus owner in parallel so its mirrored MPRIS signals are dropped in O(1)
			if (names.includes('org.mpris.MediaPlayer2.playerctld')) {
				tasks.push(
					getBusNameOwner('session', 'org.mpris.MediaPlayer2.playerctld', 1200).then((pcOwner) => {
						if (pcOwner) this.#ignoredSenders.add(pcOwner);
					})
				);
			}

			const mprisNames = names.filter(
				(n) => n.startsWith(MPRIS_PREFIX) && n !== 'org.mpris.MediaPlayer2.playerctld'
			);
			for (const n of mprisNames) {
				this.#ensurePlayerSignals(n);
				tasks.push(this.#inspectPlayer(n));
			}
			await Promise.all(tasks);
		} catch {
			// Session bus unavailable
		} finally {
			this.#discoverInFlight = false;
		}
	}

	async #inspectPlayer(busName: string, knownOwner?: string): Promise<void> {
		if (!this.#lifecycle.alive || busName === 'org.mpris.MediaPlayer2.playerctld') return;
		if (this.#inspectInFlight.has(busName)) return;
		this.#inspectInFlight.add(busName);
		const epoch = this.#busEpochs.get(busName) ?? 0;
		const busPid = extractPidFromBusName(busName);
		try {
			const [playerProps, rootProps, owner, rawPid] = await Promise.all([
				getDbusPropsUnpacked('session', busName, MPRIS_PATH, MPRIS_PLAYER_IFACE),
				getDbusPropsUnpacked('session', busName, MPRIS_PATH, MPRIS_ROOT_IFACE).catch(
					() => ({} as Record<string, any>)
				),
				knownOwner ? Promise.resolve(knownOwner) : getBusNameOwner('session', busName, 1500),
				busPid === null
					? dbusCallUnpacked<number | [number]>(
							'session',
							DBUS_NAME,
							DBUS_PATH,
							DBUS_NAME,
							'GetConnectionUnixProcessID',
							'(s)',
							[busName],
							1200
						).catch(() => null)
					: Promise.resolve(busPid)
			]);
			if (!this.#lifecycle.alive || (this.#busEpochs.get(busName) ?? 0) !== epoch) return;

			if (owner) this.#ownerToBus.set(owner, busName);

			const numericPid = Array.isArray(rawPid) ? Number(rawPid[0]) : Number(rawPid);
			const pid = Number.isInteger(numericPid) && numericPid > 0 ? numericPid : null;

			const meta = parseMetadata(playerProps.Metadata);
			const status = String(playerProps.PlaybackStatus ?? 'Stopped');
			const playing = status === 'Playing';
			const rate = Number(playerProps.Rate ?? 1);
			const rawIdentity = String(rootProps.Identity ?? '').trim() || shortBusIdentity(busName);
			const desktopEntry = String(rootProps.DesktopEntry ?? '').trim() || undefined;
			const resolved = this.#resolveRecordIdentity({
				busName,
				rawIdentity,
				desktopEntry,
				pid,
				title: meta.title,
				artist: meta.artist,
				album: meta.album,
				trackUrl: meta.trackUrl,
				artUrl: meta.artUrl
			});

			const prev = this.#playersMap[busName];
			const canControl = Boolean(playerProps.CanControl ?? true);
			const nextRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
			const rawMinRate = Number(playerProps.MinimumRate ?? 1);
			const rawMaxRate = Number(playerProps.MaximumRate ?? 1);
			const minRate =
				canControl && Number.isFinite(rawMinRate) && rawMinRate > 0 ? rawMinRate : 1;
			const maxRate =
				canControl && Number.isFinite(rawMaxRate) && rawMaxRate >= minRate
					? rawMaxRate
					: Math.max(1, minRate);
			const hasVolume = 'Volume' in playerProps && Number.isFinite(Number(playerProps.Volume));
			const canShuffle =
				canControl && 'Shuffle' in playerProps && typeof playerProps.Shuffle === 'boolean';
			const canLoop =
				canControl && 'LoopStatus' in playerProps && typeof playerProps.LoopStatus === 'string';

			const nextFields = {
				busName,
				identity: resolved.identity,
				rawIdentity,
				desktopEntry,
				pid,
				matchedWindowId: resolved.matchedWindowId,
				status,
				playing,
				title: meta.title,
				artist: meta.artist,
				album: meta.album,
				trackUrl: meta.trackUrl,
				artUrl: meta.artUrl,
				trackId: meta.trackId,
				durationSec: meta.durationSec,
				rate: nextRate,
				minRate,
				maxRate,
				volume: hasVolume ? clamp(Number(playerProps.Volume), 0, 1) : null,
				canRaise: Boolean(rootProps.CanRaise),
				canQuit: Boolean(rootProps.CanQuit),
				canControl,
				canNext: canControl && Boolean(playerProps.CanGoNext ?? false),
				canPrev: canControl && Boolean(playerProps.CanGoPrevious ?? false),
				canSeek: canControl && Boolean(playerProps.CanSeek ?? meta.durationSec > 0),
				canShuffle,
				canLoop,
				shuffle: canShuffle ? Boolean(playerProps.Shuffle) : false,
				loopStatus: canLoop ? normalizeLoopStatus(playerProps.LoopStatus) : 'None'
			};

			if (prev && PLAYER_COMPARE_KEYS.every((k) => prev[k] === (nextFields as any)[k])) {
				return;
			}

			const sameArt = Boolean(
				prev &&
					prev.artUrl === meta.artUrl &&
					prev.title === meta.title &&
					prev.artist === meta.artist &&
					prev.artLocalPath !== null &&
					existsSync(prev.artLocalPath)
			);
			const record: PlayerRecord = {
				...nextFields,
				artLocalPath: sameArt ? prev!.artLocalPath : this.#resolveLocalArtImmediate(meta.artUrl),
				lastActiveAt: prev && !playing && !meta.title ? prev.lastActiveAt : Date.now()
			};

			this.#playersMap = { ...this.#playersMap, [busName]: record };
			if (isMeaningfulPlayer(record)) {
				this.#explicitQuitBuses.delete(busName);
				if (this.#graceRecord) {
					const graceBus = this.#graceRecord.busName;
					this.#clearGraceHold();
					if (graceBus !== busName && !(graceBus in this.#playersMap)) {
						this.#resolvedSiteByBus.delete(graceBus);
					}
				}
			}

			if (!sameArt) {
				void this.#resolveArtForPlayer(busName, record.artUrl, record.title, record.artist, record.album);
			}

			if (this.#pickActiveRecord()?.busName === busName && !this.#graceRecord) {
				await this.#syncPositionForBus(busName);
			}
		} catch {
			// Player exited mid-inspection
		} finally {
			this.#inspectInFlight.delete(busName);
		}
	}

	#applyPlayerPatch(busName: string, changed: Record<string, any>): void {
		const existing = this.#playersMap[busName];
		if (!existing) {
			if (!this.#inspectInFlight.has(busName)) {
				void this.#inspectPlayer(busName);
			}
			return;
		}

		const next: PlayerRecord = { ...existing };
		let anyChanged = false;
		let trackChanged = false;
		let artChanged = false;
		let playbackChanged = false;
		let identityHintsChanged = false;

		const setField = <K extends keyof PlayerRecord>(k: K, v: PlayerRecord[K]): boolean => {
			if (next[k] === v) return false;
			next[k] = v;
			anyChanged = true;
			return true;
		};

		if ('PlaybackStatus' in changed) {
			const nextStatus = String(changed.PlaybackStatus ?? 'Stopped');
			const nextPlaying = nextStatus === 'Playing';
			const sChanged = setField('status', nextStatus);
			const pChanged = setField('playing', nextPlaying);
			if (sChanged || pChanged) {
				playbackChanged = true;
				if (nextPlaying) next.lastActiveAt = Date.now();
			}
		}
		if ('Metadata' in changed) {
			const meta = parseMetadata(changed.Metadata);
			if (meta.title !== next.title || meta.artist !== next.artist || meta.trackId !== next.trackId) {
				trackChanged = true;
				identityHintsChanged = true;
				anyChanged = true;
				next.lastActiveAt = Date.now();
			}
			if (meta.artUrl !== next.artUrl || trackChanged) {
				artChanged = true;
				identityHintsChanged = true;
				next.artLocalPath = this.#resolveLocalArtImmediate(meta.artUrl);
				anyChanged = true;
			}
			if (meta.trackUrl !== next.trackUrl || meta.album !== next.album) {
				identityHintsChanged = true;
				anyChanged = true;
			}
			if (meta.durationSec !== next.durationSec) {
				anyChanged = true;
			}
			Object.assign(next, meta);
		}
		if ('Rate' in changed) {
			const r = Number(changed.Rate);
			if (Number.isFinite(r) && r > 0 && setField('rate', r)) playbackChanged = true;
		}
		if ('MinimumRate' in changed) {
			const r = Number(changed.MinimumRate);
			if (Number.isFinite(r) && r > 0) setField('minRate', r);
		}
		if ('MaximumRate' in changed) {
			const r = Number(changed.MaximumRate);
			if (Number.isFinite(r) && r > 0) setField('maxRate', r);
		}
		if ('Volume' in changed) {
			const v = Number(changed.Volume);
			if (Number.isFinite(v)) setField('volume', clamp(v, 0, 1));
		}
		if ('CanControl' in changed && setField('canControl', Boolean(changed.CanControl)) && !next.canControl) {
			next.canNext = false;
			next.canPrev = false;
			next.canSeek = false;
			next.canShuffle = false;
			next.canLoop = false;
			next.minRate = 1;
			next.maxRate = 1;
		}
		if ('CanGoNext' in changed) setField('canNext', next.canControl && Boolean(changed.CanGoNext));
		if ('CanGoPrevious' in changed) setField('canPrev', next.canControl && Boolean(changed.CanGoPrevious));
		if ('CanSeek' in changed) setField('canSeek', next.canControl && Boolean(changed.CanSeek));
		if ('Shuffle' in changed) {
			const nextCanShuffle = next.canControl && typeof changed.Shuffle === 'boolean';
			setField('canShuffle', nextCanShuffle);
			setField('shuffle', nextCanShuffle ? Boolean(changed.Shuffle) : false);
		}
		if ('LoopStatus' in changed) {
			const nextCanLoop = next.canControl && typeof changed.LoopStatus === 'string';
			setField('canLoop', nextCanLoop);
			setField('loopStatus', nextCanLoop ? normalizeLoopStatus(changed.LoopStatus) : 'None');
		}

		if (!anyChanged) return;

		if (identityHintsChanged) {
			const resolved = this.#resolveRecordIdentity({
				busName,
				rawIdentity: existing.rawIdentity,
				desktopEntry: existing.desktopEntry,
				pid: existing.pid,
				title: next.title,
				artist: next.artist,
				album: next.album,
				trackUrl: next.trackUrl,
				artUrl: next.artUrl
			});
			next.identity = resolved.identity;
			next.matchedWindowId = resolved.matchedWindowId;
		}

		const prevRealActive = this.#pickRealActiveRecord();
		const wasActive = prevRealActive?.busName === busName || this.#graceRecord?.busName === busName;
		const droppedToEmpty = isMeaningfulPlayer(existing) && !isMeaningfulPlayer(next);
		const droppedToStopped = existing.playing && next.status === 'Stopped';
		const transientEmptyMeta =
			Boolean(existing.title || existing.artist) && !next.title && !next.artist;
		const enteringGrace =
			wasActive &&
			(droppedToEmpty ||
				(droppedToStopped && !trackChanged) ||
				(transientEmptyMeta && next.playing));

		this.#playersMap = { ...this.#playersMap, [busName]: next };

		if (artChanged) {
			void this.#resolveArtForPlayer(busName, next.artUrl, next.title, next.artist, next.album);
		}

		if (enteringGrace) {
			this.#enterGraceHold(existing);
			return;
		}

		if (isMeaningfulPlayer(next) && !(droppedToStopped && !trackChanged)) {
			if (this.#graceRecord) {
				const graceBus = this.#graceRecord.busName;
				this.#clearGraceHold();
				if (graceBus !== busName && !(graceBus in this.#playersMap)) {
					this.#resolvedSiteByBus.delete(graceBus);
				}
			}
		}

		const active = this.#pickActiveRecord();
		if (active?.busName === busName) {
			if (trackChanged) {
				this.#setPositionAnchor(0, next.playing, next.rate);
				void this.#syncPositionForBus(busName, true);
			} else if (playbackChanged) {
				// Freeze/resume anchor smoothly immediately, then resync exact MPRIS Position once
				const current = this.#computeExtrapolatedPosition(next.durationSec);
				this.#setPositionAnchor(current, next.playing, next.rate);
				void this.#syncPositionForBus(busName);
			}
		}
	}

	async #syncPositionForBus(busName: string, force = false): Promise<void> {
		if (!this.#lifecycle.alive) return;
		if (this.#posSyncInFlight.has(busName)) return;
		const now = Date.now();
		const last = this.#lastPosSyncByBus.get(busName) ?? 0;
		if (!force && now - last < 750) return;

		this.#posSyncInFlight.add(busName);
		this.#lastPosSyncByBus.set(busName, now);
		try {
			const posUs = await getDbusProperty<number>(
				{ bus: 'session', name: busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
				'Position'
			);
			if (!this.#lifecycle.alive) return;
			const active = this.#pickActiveRecord();
			if (
				active?.busName === busName &&
				Number.isFinite(posUs) &&
				posUs >= 0 &&
				posUs < 1e15
			) {
				this.#setPositionAnchor(posUs / 1_000_000, active.playing, active.rate);
			}
		} catch {
			// Some players omit Position property; anchor remains cleanly extrapolated
		} finally {
			this.#posSyncInFlight.delete(busName);
		}
	}

	#setPlayerArtPath(busName: string, seq: number, localPath: string | null): void {
		if (!this.#lifecycle.alive) return;
		if (this.#artRequestSeq.get(busName) !== seq) return;
		const existing = this.#playersMap[busName];
		if (!existing || existing.artLocalPath === localPath) return;
		this.#playersMap = {
			...this.#playersMap,
			[busName]: { ...existing, artLocalPath: localPath }
		};
	}

	async #maybeUpgradeHdArt(
		busName: string,
		seq: number,
		cacheDir: string,
		localPath: string | null,
		title: string,
		artist: string,
		album: string
	): Promise<void> {
		if (!this.#hdArtLookup || !title) return;
		if (!localPath || (await isLowResImage(localPath))) {
			await this.#fetchOptInHdArt(busName, seq, cacheDir, title, artist, album);
		}
	}

	async #resolveArtForPlayer(
		busName: string,
		artUrl: string,
		title: string,
		artist: string,
		album: string
	): Promise<void> {
		const seq = (this.#artRequestSeq.get(busName) ?? 0) + 1;
		this.#artRequestSeq.set(busName, seq);

		const cacheDir = this.#getArtCacheDir();

		if (!artUrl) {
			this.#setPlayerArtPath(busName, seq, null);
			await this.#maybeUpgradeHdArt(busName, seq, cacheDir, null, title, artist, album);
			return;
		}

		if (artUrl.startsWith('file://')) {
			const localPath = extractLocalArtFilePath(artUrl) ?? '';

			if (localPath && isEphemeralArtPath(localPath)) {
				const cachedPath = this.#ephemeralArtCache.get(localPath);
				if (cachedPath && existsSync(cachedPath)) {
					touchFileMtime(cachedPath);
					this.#setPlayerArtPath(busName, seq, cachedPath);
					await this.#maybeUpgradeHdArt(busName, seq, cacheDir, cachedPath, title, artist, album);
					return;
				}
			}

			if (!localPath || !existsSync(localPath)) {
				this.#setPlayerArtPath(busName, seq, null);
				await this.#maybeUpgradeHdArt(busName, seq, cacheDir, null, title, artist, album);
				return;
			}

			let effectivePath: string | null = localPath;
			this.#setPlayerArtPath(busName, seq, localPath);

			if (isEphemeralArtPath(localPath)) {
				try {
					const bytes = await readBytes(localPath, {
						signal: this.#stopController?.signal
					});
					if (!this.#lifecycle.alive) return;
					if (bytes.byteLength > 0 && bytes.byteLength <= MAX_ART_BYTES) {
						const destPath = `${cacheDir}/local_${hashArtBytes(bytes)}.img`;
						if (existsSync(destPath)) {
							touchFileMtime(destPath);
						} else {
							await writeBytes(destPath, bytes, { atomic: true, mkdir: true });
							if (!this.#lifecycle.alive) return;
						}
						if (this.#ephemeralArtCache.size >= 64) {
							this.#ephemeralArtCache.clear();
						}
						this.#ephemeralArtCache.set(localPath, destPath);
						effectivePath = destPath;
						this.#setPlayerArtPath(busName, seq, destPath);
						void evictArtCacheLru(cacheDir, ART_LRU_LIMIT);
					}
				} catch {
					if (!this.#lifecycle.alive || this.#artRequestSeq.get(busName) !== seq) return;
					if (!existsSync(localPath)) {
						effectivePath = null;
						this.#setPlayerArtPath(busName, seq, null);
					}
				}
			}

			await this.#maybeUpgradeHdArt(busName, seq, cacheDir, effectivePath, title, artist, album);
			return;
		}

		if (!artUrl.startsWith('https://') && !artUrl.startsWith('http://')) {
			this.#setPlayerArtPath(busName, seq, null);
			return;
		}

		const targetUrl = upgradeArtUrl(artUrl);
		const destPath = `${cacheDir}/${fnv1aHex(targetUrl)}.img`;

		if (existsSync(destPath)) {
			touchFileMtime(destPath);
			this.#setPlayerArtPath(busName, seq, destPath);
			await this.#maybeUpgradeHdArt(busName, seq, cacheDir, destPath, title, artist, album);
			return;
		}

		try {
			const bytes = await this.#fetchBytes(targetUrl, 8000, MAX_ART_BYTES);
			if (!this.#lifecycle.alive || this.#artRequestSeq.get(busName) !== seq) return;
			if (bytes.byteLength > 0) {
				await writeBytes(destPath, bytes, { atomic: true, mkdir: true });
				await evictArtCacheLru(cacheDir, ART_LRU_LIMIT);
				if (!this.#lifecycle.alive || this.#artRequestSeq.get(busName) !== seq) return;
				this.#setPlayerArtPath(busName, seq, destPath);
				await this.#maybeUpgradeHdArt(busName, seq, cacheDir, destPath, title, artist, album);
			}
		} catch {
			// Remote cover unavailable; keep null gracefully
		}
	}

	async #fetchOptInHdArt(
		busName: string,
		seq: number,
		cacheDir: string,
		title: string,
		artist: string,
		album: string
	): Promise<void> {
		if (!this.#hdArtLookup || !this.#lifecycle.alive) return;
		const cleanTitle = title.replace(/\s*\([^)]*(official|video|lyrics|audio)[^)]*\)/gi, '').trim();
		if (!cleanTitle) return;

		const key = `${artist.toLowerCase()}|${cleanTitle.toLowerCase()}`;
		const destPath = `${cacheDir}/hd_${fnv1aHex(key)}.jpg`;

		if (existsSync(destPath)) {
			touchFileMtime(destPath);
			this.#setPlayerArtPath(busName, seq, destPath);
			return;
		}

		try {
			const term = encodeURIComponent([artist, cleanTitle, album].filter(Boolean).join(' '));
			const searchUrl = `https://itunes.apple.com/search?term=${term}&entity=song&limit=3`;
			const jsonBytes = await this.#fetchBytes(searchUrl, 6000, 512 * 1024);
			if (!this.#lifecycle.alive || this.#artRequestSeq.get(busName) !== seq) return;

			const json = JSON.parse(new TextDecoder('utf-8').decode(jsonBytes));
			const results: any[] = Array.isArray(json?.results) ? json.results : [];
			const art100 = results.find((r) => typeof r?.artworkUrl100 === 'string')?.artworkUrl100;
			if (!art100) return;

			const art600 = String(art100).replace(/\/\d+x\d+bb\./i, '/600x600bb.');
			const imgBytes = await this.#fetchBytes(art600, 8000, MAX_ART_BYTES);
			if (!this.#lifecycle.alive || this.#artRequestSeq.get(busName) !== seq) return;

			if (imgBytes.byteLength > 0) {
				await writeBytes(destPath, imgBytes, { atomic: true, mkdir: true });
				await evictArtCacheLru(cacheDir, ART_LRU_LIMIT);
				if (!this.#lifecycle.alive || this.#artRequestSeq.get(busName) !== seq) return;
				this.#setPlayerArtPath(busName, seq, destPath);
			}
		} catch {
			// Keep existing local cover gracefully
		}
	}

	#callPlayer(
		busName: string,
		method: string,
		opts?: { iface?: string; sig?: string; args?: readonly unknown[] }
	): Promise<void> {
		return dbusCallUnpacked(
			'session',
			busName,
			MPRIS_PATH,
			opts?.iface ?? MPRIS_PLAYER_IFACE,
			method,
			opts?.sig,
			opts?.args,
			2500
		);
	}

	#setPlayerProp(busName: string, prop: string, sig: string, value: unknown): Promise<void> {
		return setDbusProperty(
			{ bus: 'session', name: busName, path: MPRIS_PATH, iface: MPRIS_PLAYER_IFACE },
			prop,
			sig,
			value
		);
	}

	async #dispatchSimpleAction(
		browserAction: 'toggle' | 'next' | 'prev',
		mprisMethod: 'PlayPause' | 'Next' | 'Previous'
	): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		if (active.source === 'browser' && active.tabId !== undefined) {
			await this.#getBrowser()?.mediaControl(active.tabId, browserAction);
			return;
		}
		if (!(active.busName in this.#playersMap)) return;
		await this.#callPlayer(active.busName, mprisMethod);
	}

	async playPause(busName?: string): Promise<void> {
		if (busName) {
			const tabId = parseBrowserTabBusId(busName);
			if (tabId !== null) {
				await this.#getBrowser()?.mediaControl(tabId, 'toggle');
				return;
			}
			if (!(busName in this.#playersMap)) return;
			await this.#callPlayer(busName, 'PlayPause');
			return;
		}
		await this.#dispatchSimpleAction('toggle', 'PlayPause');
	}

	next(): Promise<void> {
		return this.#dispatchSimpleAction('next', 'Next');
	}

	prev(): Promise<void> {
		return this.#dispatchSimpleAction('prev', 'Previous');
	}

	async seek(sec: number): Promise<void> {
		if (!Number.isFinite(sec)) return;
		const active = this.#pickActiveRecord();
		if (!active) return;
		const clamped = Math.max(
			0,
			active.durationSec > 0 ? Math.min(active.durationSec, sec) : sec
		);
		if (active.source === 'browser' && active.tabId !== undefined) {
			const trackSig = `${active.title}|${active.artist}`;
			const prevPosSec = this.#computeBrowserPosition(active);
			if (this.#browserSeekTimer !== null) {
				clearTimeout(this.#browserSeekTimer);
				this.#browserSeekTimer = null;
			}
			this.#browserSeekOverride = {
				busName: active.busName,
				prevPosSec,
				posSec: clamped,
				baseUpdatedAt: active.browserUpdatedAtMs ?? 0,
				trackSig,
				setAt: Date.now()
			};
			this.#browserSeekTimer = setTimeout(() => {
				this.#browserSeekTimer = null;
				this.#browserSeekOverride = null;
			}, 1650);
			await this.#getBrowser()?.mediaControl(active.tabId, 'seek', clamped);
			return;
		}
		if (!(active.busName in this.#playersMap)) return;
		const targetUs = Math.round(clamped * 1_000_000);
		const current = this.#computeExtrapolatedPosition(active.durationSec);
		this.#setPositionAnchor(clamped, active.playing, active.rate);

		if (active.trackId && active.trackId.startsWith('/')) {
			try {
				await this.#callPlayer(active.busName, 'SetPosition', {
					sig: '(ox)',
					args: [active.trackId, targetUs]
				});
				return;
			} catch {
				// Fall back to relative Seek if player rejects SetPosition
			}
		}

		const deltaUs = Math.round((clamped - current) * 1_000_000);
		try {
			await this.#callPlayer(active.busName, 'Seek', { sig: '(x)', args: [deltaUs] });
		} catch {
			void this.#syncPositionForBus(active.busName, true);
		}
	}

	async selectPlayer(busName: string): Promise<void> {
		this.#clearGraceHold();
		this.#selectedBusName = busName || null;
		const active = this.#pickActiveRecord();
		if (active) {
			if (active.source === 'browser') {
				this.#setPositionAnchor(this.#computeBrowserPosition(active), active.playing, active.rate);
			} else {
				this.#setPositionAnchor(0, active.playing, active.rate);
				await this.#syncPositionForBus(active.busName, true);
			}
		} else {
			this.#setPositionAnchor(0, false, 1);
		}
	}

	async setShuffle(enabled: boolean): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !active.canShuffle || !(active.busName in this.#playersMap)) return;
		await this.#setPlayerProp(active.busName, 'Shuffle', 'b', enabled);
	}

	async setLoopStatus(status: MediaLoopStatus): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !active.canLoop || !(active.busName in this.#playersMap)) return;
		await this.#setPlayerProp(active.busName, 'LoopStatus', 's', status);
	}

	async setRate(rate: number): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !Number.isFinite(rate) || rate <= 0) return;
		const clamped = clamp(rate, active.minRate, active.maxRate);
		if (active.source === 'browser' && active.tabId !== undefined) {
			await this.#getBrowser()?.mediaControl(active.tabId, 'setRate', clamped);
			return;
		}
		if (!(active.busName in this.#playersMap)) return;
		await this.#setPlayerProp(active.busName, 'Rate', 'd', clamped);
	}

	async setVolume(volume: number): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active || !Number.isFinite(volume)) return;
		const clamped = clamp(volume, 0, 1);
		if (active.source === 'browser' && active.tabId !== undefined) {
			await this.#getBrowser()?.mediaControl(active.tabId, 'setVolume', clamped);
			return;
		}
		if (!(active.busName in this.#playersMap)) return;
		await this.#setPlayerProp(active.busName, 'Volume', 'd', clamped);
	}

	async raise(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		if (active.source === 'browser' && active.tabId !== undefined) {
			const browser = this.#getBrowser();
			const bPlayer = browser?.mediaPlayers.find((m) => m.tabId === active.tabId);
			const winId = bPlayer
				? this.#matchWindowForBrowserPlayer(bPlayer, browser?.tabs ?? [])
				: null;
			if (winId !== null && this.#ctx?.emit) {
				this.#ctx.emit('wm:focus-window', { id: winId });
			}
			await browser?.tabAction(active.tabId, 'focus');
			return;
		}
		if (active.matchedWindowId !== null && this.#ctx?.emit) {
			this.#ctx.emit('wm:focus-window', { id: active.matchedWindowId });
			return;
		}
		if (!active.canRaise || !(active.busName in this.#playersMap)) return;
		await this.#callPlayer(active.busName, 'Raise', { iface: MPRIS_ROOT_IFACE });
	}

	async quit(): Promise<void> {
		const active = this.#pickActiveRecord();
		if (!active) return;
		if (active.source === 'browser' && active.tabId !== undefined) {
			if (this.#selectedBusName === active.busName) {
				this.#selectedBusName = null;
			}
			await this.#getBrowser()?.tabAction(active.tabId, 'close');
			return;
		}
		this.#explicitQuitBuses.add(active.busName);
		if (this.#graceRecord?.busName === active.busName) {
			this.#clearGraceHold();
		}
		if (!active.canQuit || !(active.busName in this.#playersMap)) return;
		await this.#callPlayer(active.busName, 'Quit', { iface: MPRIS_ROOT_IFACE });
	}
}

export const mprisModule: ModuleBehavior = {
	probe: () => hasDbusBus('session'),
	async start(ctx: ModuleContext) {
		const instance = new MprisMediaProvider(ctx);
		await instance.start();
		ctx.provide<MediaContract>('media', instance);
		const emitMedia = ctx.register?.('toast', {
			id: 'media-playback',
			kind: 'media',
			label: 'Media Playback',
			icon: 'music_note',
			durationMs: 2200,
			singleton: true
		});
		let prevMedia: { busName: string; playing: boolean; title: string } | null = null;
		let osdInitialized = false;
		const stopOsd = $effect.root(() => {
			$effect(() => {
				const active = instance.activePlayer;
				if (!active) {
					prevMedia = null;
					osdInitialized = true;
					return;
				}
				const busName = active.busName;
				const playing = instance.playing;
				const title = instance.title || active.identity || '';
				const artist = instance.artist || '';
				const rawArt = instance.artLocalPath ?? null;
				const art = rawArt && existsSync(rawArt) ? rawArt : null;
				const isChromiumToBrowserHandoff = Boolean(
					prevMedia &&
						prevMedia.busName.startsWith('org.mpris.MediaPlayer2.chromium') &&
						busName.startsWith('browser:tab:') &&
						prevMedia.playing === playing &&
						prevMedia.title === title
				);
				const switchedPlayer = Boolean(
					prevMedia &&
						prevMedia.busName !== busName &&
						!isChromiumToBrowserHandoff &&
						(playing || prevMedia.playing)
				);
				const startedAfterIdle = osdInitialized && prevMedia === null && playing;
				if (
					startedAfterIdle ||
					(prevMedia !== null &&
						(prevMedia.playing !== playing ||
							switchedPlayer ||
							(playing && prevMedia.title !== title && Boolean(title))))
				) {
					emitMedia?.({
						icon: playing ? 'play_arrow' : 'pause',
						label: title || 'Media',
						subtitle: artist || undefined,
						artPath: art,
						muted: !playing
					});
				}
				prevMedia = { busName, playing, title };
				osdInitialized = true;
			});
		});
		return () => {
			stopOsd();
			return instance.stop();
		};
	}
};

export default mprisModule;
