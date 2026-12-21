import type {
	BrowserAppManifest,
	BrowserBookmarkEntry,
	BrowserDownloadInfo,
	BrowserHistoryEntry,
	BrowserManifestProtocolHandler,
	BrowserManifestShareTarget,
	BrowserManifestShortcut,
	BrowserMediaPlayerInfo,
	BrowserPrivacyEntry,
	BrowserProtocolResolution,
	BrowserSessionEntry,
	BrowserSharePayload,
	BrowserTabInfo,
	BrowserWindowHint
} from './types.ts';

const KNOWN_SITE_RULES: ReadonlyArray<readonly [string, string]> = [
	['music.youtube.com', 'YouTube Music'],
	['youtube.com', 'YouTube'],
	['youtu.be', 'YouTube'],
	['youtube-nocookie.com', 'YouTube'],
	['open.spotify.com', 'Spotify'],
	['spotify.com', 'Spotify'],
	['music.apple.com', 'Apple Music'],
	['listen.tidal.com', 'Tidal'],
	['tidal.com', 'Tidal'],
	['deezer.com', 'Deezer'],
	['soundcloud.com', 'SoundCloud'],
	['bandcamp.com', 'Bandcamp'],
	['qobuz.com', 'Qobuz'],
	['pandora.com', 'Pandora'],
	['mixcloud.com', 'Mixcloud'],
	['audiomack.com', 'Audiomack'],
	['meet.google.com', 'Google Meet'],
	['mail.google.com', 'Gmail'],
	['docs.google.com', 'Google Docs'],
	['drive.google.com', 'Google Drive'],
	['calendar.google.com', 'Google Calendar'],
	['zoom.us', 'Zoom'],
	['teams.microsoft.com', 'Microsoft Teams'],
	['teams.live.com', 'Microsoft Teams'],
	['discord.com', 'Discord'],
	['app.slack.com', 'Slack'],
	['slack.com', 'Slack'],
	['webex.com', 'Webex'],
	['meet.jit.si', 'Jitsi Meet'],
	['whereby.com', 'Whereby'],
	['twitch.tv', 'Twitch'],
	['kick.com', 'Kick'],
	['netflix.com', 'Netflix'],
	['disneyplus.com', 'Disney+'],
	['primevideo.com', 'Prime Video'],
	['crunchyroll.com', 'Crunchyroll'],
	['vimeo.com', 'Vimeo'],
	['bilibili.com', 'Bilibili'],
	['github.com', 'GitHub'],
	['gitlab.com', 'GitLab'],
	['x.com', 'X'],
	['twitter.com', 'X'],
	['reddit.com', 'Reddit'],
	['web.whatsapp.com', 'WhatsApp'],
	['web.telegram.org', 'Telegram'],
	['notion.so', 'Notion'],
	['linear.app', 'Linear'],
	['figma.com', 'Figma'],
	['chatgpt.com', 'ChatGPT'],
	['claude.ai', 'Claude'],
	['news.ycombinator.com', 'Hacker News'],
	['stackoverflow.com', 'Stack Overflow'],
	['wikipedia.org', 'Wikipedia']
];

const MUSIC_HOSTS: readonly string[] = [
	'music.youtube.com',
	'open.spotify.com',
	'play.spotify.com',
	'music.apple.com',
	'tidal.com',
	'listen.tidal.com',
	'deezer.com',
	'soundcloud.com',
	'bandcamp.com',
	'qobuz.com',
	'play.qobuz.com',
	'pandora.com',
	'mixcloud.com',
	'audiomack.com'
];

const CALL_HOSTS: readonly string[] = [
	'meet.google.com',
	'hangouts.google.com',
	'zoom.us',
	'teams.microsoft.com',
	'teams.live.com',
	'discord.com',
	'discordapp.com',
	'app.slack.com',
	'webex.com',
	'meet.jit.si',
	'8x8.vc',
	'whereby.com',
	'around.co',
	'gather.town',
	'chime.aws',
	'bluejeans.com',
	'daily.co'
];

const NON_CALL_VIDEO_HOSTS: readonly string[] = [
	'youtube.com',
	'youtu.be',
	'twitch.tv',
	'kick.com',
	'netflix.com',
	'vimeo.com',
	'bilibili.com',
	'crunchyroll.com',
	'disneyplus.com',
	'primevideo.com'
];

const NON_MUSIC_ALBUM_LABELS = new Set([
	'youtube',
	'twitch',
	'netflix',
	'vimeo',
	'bilibili',
	'crunchyroll',
	'reddit',
	'x',
	'twitter',
	'tiktok',
	'instagram',
	'kick',
	'disney+',
	'prime video',
	'discord',
	'zoom',
	'google meet'
]);

const GENERIC_SITE_NAMES = new Set(['home', 'index', 'untitled', 'new tab', 'helium', 'chrome']);
const SECOND_LEVEL_TLDS = new Set(['co', 'com', 'org', 'net', 'edu', 'gov', 'ac']);
const BROWSER_SUFFIX_RE = /\s*[-—–]\s*(?:Helium|Chromium|Google Chrome|Brave|Vivaldi|Microsoft Edge)$/i;
const NOTIF_PREFIX_RE = /^(?:\(\d+\+?\)|\[\d+\+?\])\s+/;
const PWA_HOST_RE = /^(?:chrome|chromium|helium)-([a-z0-9.-]+\.[a-z]{2,})(?:__|[-_]|$)/i;
const BARE_HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

export const AUTO_PAUSE_RESUME_WINDOW_MS = 30 * 60 * 1000;

export interface AutoPauseState {
	readonly pausedMusicTabId: number | null;
	readonly pausedAtMs: number | null;
	readonly triggerTabIds: readonly number[];
}

export interface AutoPauseAction {
	readonly type: 'pause' | 'resume';
	readonly tabId: number;
}

export interface AutoPauseDecision {
	readonly nextState: AutoPauseState;
	readonly action: AutoPauseAction | null;
}

export const INITIAL_AUTO_PAUSE_STATE: AutoPauseState = {
	pausedMusicTabId: null,
	pausedAtMs: null,
	triggerTabIds: []
};

export interface DownloadTransitions {
	readonly newlyActive: readonly BrowserDownloadInfo[];
	readonly progressUpdated: readonly BrowserDownloadInfo[];
	readonly newlyCompleted: readonly BrowserDownloadInfo[];
}

function hostMatchesDomain(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

function titleCaseSegment(segment: string): string {
	return segment
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
}

export function extractHostname(urlOrOrigin: string): string {
	const raw = String(urlOrOrigin ?? '').trim();
	if (!raw) return '';
	try {
		return new URL(raw).hostname.toLowerCase();
	} catch {
		return '';
	}
}

export function isBrowserWindowAppId(appId?: string): boolean {
	const norm = String(appId ?? '').trim().toLowerCase();
	if (!norm) return false;
	return (
		norm === 'helium' ||
		norm === 'net.imput.helium' ||
		norm.startsWith('helium-') ||
		norm.startsWith('chrome-')
	);
}

export function formatSiteLabel(hostname: string, rawSiteName?: string): string {
	const cleanHost = String(hostname ?? '').trim().toLowerCase();
	for (const [domain, label] of KNOWN_SITE_RULES) {
		if (cleanHost && hostMatchesDomain(cleanHost, domain)) {
			return label;
		}
	}

	const cleanedSite = String(rawSiteName ?? '').trim().replace(/\s+/g, ' ');
	if (
		cleanedSite &&
		cleanedSite.length <= 48 &&
		!/^[a-z]+:\/\//i.test(cleanedSite) &&
		!BARE_HOSTNAME_RE.test(cleanedSite) &&
		!GENERIC_SITE_NAMES.has(cleanedSite.toLowerCase())
	) {
		return cleanedSite;
	}

	if (!cleanHost) return cleanedSite;
	if (/^\d+(?:\.\d+)+$/.test(cleanHost)) return cleanHost;
	const parts = cleanHost.replace(/^(?:www|m)\./, '').split('.').filter(Boolean);
	if (parts.length === 0) return '';
	if (parts.length === 1) return titleCaseSegment(parts[0]);

	let stem = parts[parts.length - 2];
	if (
		parts.length >= 3 &&
		parts[parts.length - 1].length === 2 &&
		SECOND_LEVEL_TLDS.has(stem)
	) {
		stem = parts[parts.length - 3];
	}
	return titleCaseSegment(stem) || cleanHost;
}

export function validateThemeColorHex(raw: string | null | undefined): string | null {
	if (typeof raw !== 'string') return null;
	const trimmed = raw.trim();
	if (!trimmed) return null;
	if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
		return trimmed.toLowerCase();
	}
	if (/^#[0-9a-f]{3}$/i.test(trimmed)) {
		return `#${trimmed[1]}${trimmed[1]}${trimmed[2]}${trimmed[2]}${trimmed[3]}${trimmed[3]}`.toLowerCase();
	}
	return null;
}

export function isMusicHostOrAlbum(hostname: string, album?: string): boolean {
	const cleanHost = String(hostname ?? '').trim().toLowerCase();
	if (cleanHost && MUSIC_HOSTS.some((domain) => hostMatchesDomain(cleanHost, domain))) {
		return true;
	}

	const cleanAlbum = String(album ?? '').trim();
	if (!cleanAlbum) return false;
	const normAlbum = cleanAlbum.toLowerCase();
	const bareHost = cleanHost.replace(/^www\./, '');
	const siteLabel = cleanHost ? formatSiteLabel(cleanHost).toLowerCase() : '';
	if (
		BARE_HOSTNAME_RE.test(cleanAlbum) ||
		normAlbum === cleanHost ||
		normAlbum === bareHost ||
		(siteLabel && normAlbum === siteLabel) ||
		NON_MUSIC_ALBUM_LABELS.has(normAlbum)
	) {
		return false;
	}
	return true;
}

export function isCallHostOrTitle(hostname: string, title?: string): boolean {
	const cleanHost = String(hostname ?? '').trim().toLowerCase();
	if (cleanHost && CALL_HOSTS.some((domain) => hostMatchesDomain(cleanHost, domain))) {
		return true;
	}
	if (cleanHost && NON_CALL_VIDEO_HOSTS.some((domain) => hostMatchesDomain(cleanHost, domain))) {
		return false;
	}

	const cleanTitle = String(title ?? '').trim();
	if (!cleanTitle) return false;
	return (
		/^(?:meet\s*[-–—]|zoom\s+meeting\b|microsoft\s+teams\b|slack\s*\|\s*huddle\b)/i.test(cleanTitle) ||
		/\b(?:google meet|zoom meeting|webex meeting|jitsi meet|voice connected|in a call|video call|slack huddle)\b/i.test(
			cleanTitle
		)
	);
}

function stripWindowDecorations(rawTitle: string): string {
	let current = String(rawTitle ?? '').trim();
	for (;;) {
		const next = current.replace(BROWSER_SUFFIX_RE, '').replace(NOTIF_PREFIX_RE, '').trim();
		if (next === current) break;
		current = next;
	}
	return current;
}

function stripTruncationSuffix(title: string): string {
	return title
		.replace(/(?:\.\.\.|…)+$/, '')
		.replace(/[\s"'“”‘’]+$/, '')
		.trim();
}

function pickPreferredTab(candidates: readonly BrowserTabInfo[]): BrowserTabInfo | null {
	if (candidates.length === 0) return null;
	return [...candidates].sort((a, b) => {
		if (a.focused !== b.focused) return a.focused ? -1 : 1;
		if (a.active !== b.active) return a.active ? -1 : 1;
		return (b.lastFocusedAt || 0) - (a.lastFocusedAt || 0);
	})[0];
}

export function matchBrowserTabForWindow(
	win: BrowserWindowHint,
	tabs: readonly BrowserTabInfo[]
): BrowserTabInfo | null {
	if (!tabs || tabs.length === 0) return null;
	if (win.appId !== undefined && win.appId.trim() !== '' && !isBrowserWindowAppId(win.appId)) {
		return null;
	}

	const rawWinTitle = String(win.title ?? '').trim();
	const cleanWinTitle = stripWindowDecorations(rawWinTitle);

	// 1. Exact title match (raw or stripped)
	if (cleanWinTitle) {
		const exactMatches = tabs.filter((tab) => {
			const cleanTabTitle = stripWindowDecorations(tab.title);
			return tab.title === rawWinTitle || (cleanTabTitle !== '' && cleanTabTitle === cleanWinTitle);
		});
		if (exactMatches.length > 0) return pickPreferredTab(exactMatches);

		const lowerWinTitle = cleanWinTitle.toLowerCase();
		const ciExactMatches = tabs.filter((tab) => {
			const cleanTabTitle = stripWindowDecorations(tab.title).toLowerCase();
			return cleanTabTitle !== '' && cleanTabTitle === lowerWinTitle;
		});
		if (ciExactMatches.length > 0) return pickPreferredTab(ciExactMatches);

		// 2. Truncated X / long quote prefix match (>= 16 chars)
		const winPrefix = stripTruncationSuffix(cleanWinTitle).toLowerCase();
		if (winPrefix.length >= 16) {
			const prefixMatches = tabs
				.map((tab) => {
					const tabPrefix = stripTruncationSuffix(stripWindowDecorations(tab.title)).toLowerCase();
					if (tabPrefix.length < 16) return null;
					if (tabPrefix.startsWith(winPrefix) || winPrefix.startsWith(tabPrefix)) {
						return { tab, overlap: Math.min(winPrefix.length, tabPrefix.length) };
					}
					return null;
				})
				.filter((m): m is { tab: BrowserTabInfo; overlap: number } => m !== null)
				.sort((a, b) => {
					if (a.overlap !== b.overlap) return b.overlap - a.overlap;
					if (a.tab.focused !== b.tab.focused) return a.tab.focused ? -1 : 1;
					if (a.tab.active !== b.tab.active) return a.tab.active ? -1 : 1;
					return (b.tab.lastFocusedAt || 0) - (a.tab.lastFocusedAt || 0);
				});
			if (prefixMatches.length > 0) return prefixMatches[0].tab;
		}
	}

	// 3. chrome-<host> PWA host match
	const appId = String(win.appId ?? '').trim();
	const pwaMatch = PWA_HOST_RE.exec(appId);
	if (pwaMatch) {
		const pwaHost = pwaMatch[1].toLowerCase();
		const exactHostTabs = tabs.filter((t) => t.hostname.toLowerCase() === pwaHost);
		if (exactHostTabs.length > 0) return pickPreferredTab(exactHostTabs);

		const domainTabs = tabs.filter((t) => {
			const h = t.hostname.toLowerCase();
			return Boolean(h) && (hostMatchesDomain(h, pwaHost) || hostMatchesDomain(pwaHost, h));
		});
		if (domainTabs.length > 0) return pickPreferredTab(domainTabs);
	}

	// 4. Focused / active single-candidate match
	const focusedTabs = tabs.filter((t) => t.focused);
	if (focusedTabs.length === 1) return focusedTabs[0];

	const activeTabs = tabs.filter((t) => t.active);
	if (activeTabs.length === 1) return activeTabs[0];

	if (tabs.length === 1) return tabs[0];

	return null;
}

function isMediaInterruptor(player: BrowserMediaPlayerInfo): boolean {
	return !player.isMusic && player.playing && (!player.muted || player.isCall);
}

export function computeAutoPauseDecision(
	prevPlayers: readonly BrowserMediaPlayerInfo[],
	nextPlayers: readonly BrowserMediaPlayerInfo[],
	state: AutoPauseState = INITIAL_AUTO_PAUSE_STATE,
	nowMs = Date.now()
): AutoPauseDecision {
	const prevInterruptorIds = new Set(
		prevPlayers.filter(isMediaInterruptor).map((p) => p.tabId)
	);
	const nextInterruptors = nextPlayers.filter(isMediaInterruptor);
	const nextInterruptorIds = nextInterruptors.map((p) => p.tabId);
	const newInterruptorStarted = nextInterruptors.some((p) => !prevInterruptorIds.has(p.tabId));

	if (state.pausedMusicTabId !== null) {
		const pausedMusic = nextPlayers.find((p) => p.tabId === state.pausedMusicTabId);
		const withinWindow =
			state.pausedAtMs !== null && nowMs - state.pausedAtMs <= AUTO_PAUSE_RESUME_WINDOW_MS;

		if (!pausedMusic || !withinWindow) {
			if (newInterruptorStarted) {
				const activeMusic = pickActiveMusicPlayer(nextPlayers);
				if (activeMusic) {
					return {
						nextState: {
							pausedMusicTabId: activeMusic.tabId,
							pausedAtMs: nowMs,
							triggerTabIds: nextInterruptorIds
						},
						action: { type: 'pause', tabId: activeMusic.tabId }
					};
				}
			}
			return { nextState: INITIAL_AUTO_PAUSE_STATE, action: null };
		}

		if (pausedMusic.playing) {
			return { nextState: INITIAL_AUTO_PAUSE_STATE, action: null };
		}

		if (nextInterruptors.length === 0) {
			return {
				nextState: INITIAL_AUTO_PAUSE_STATE,
				action: { type: 'resume', tabId: pausedMusic.tabId }
			};
		}

		return {
			nextState: {
				pausedMusicTabId: pausedMusic.tabId,
				pausedAtMs: state.pausedAtMs,
				triggerTabIds: nextInterruptorIds
			},
			action: null
		};
	}

	if (newInterruptorStarted) {
		const activeMusic = pickActiveMusicPlayer(nextPlayers);
		if (activeMusic) {
			return {
				nextState: {
					pausedMusicTabId: activeMusic.tabId,
					pausedAtMs: nowMs,
					triggerTabIds: nextInterruptorIds
				},
				action: { type: 'pause', tabId: activeMusic.tabId }
			};
		}
	}

	return { nextState: INITIAL_AUTO_PAUSE_STATE, action: null };
}

function pickActiveMusicPlayer(players: readonly BrowserMediaPlayerInfo[]): BrowserMediaPlayerInfo | null {
	const playingMusic = players.filter((p) => p.isMusic && p.playing);
	if (playingMusic.length === 0) return null;
	return [...playingMusic].sort((a, b) => {
		if (a.muted !== b.muted) return a.muted ? 1 : -1;
		return (b.updatedAtMs || 0) - (a.updatedAtMs || 0);
	})[0];
}

export function detectDownloadTransitions(
	prev: readonly BrowserDownloadInfo[],
	next: readonly BrowserDownloadInfo[]
): DownloadTransitions {
	const prevById = new Map<number, BrowserDownloadInfo>();
	for (const d of prev) prevById.set(d.id, d);

	const newlyActive: BrowserDownloadInfo[] = [];
	const progressUpdated: BrowserDownloadInfo[] = [];
	const newlyCompleted: BrowserDownloadInfo[] = [];

	for (const item of next) {
		const old = prevById.get(item.id);
		if (item.state === 'in_progress') {
			if (!old || old.state !== 'in_progress') {
				newlyActive.push(item);
			} else if (
				item.bytesReceived !== old.bytesReceived ||
				item.totalBytes !== old.totalBytes ||
				item.progress !== old.progress ||
				item.paused !== old.paused
			) {
				progressUpdated.push(item);
			}
		} else if (old?.state === 'in_progress' && item.state === 'complete') {
			newlyCompleted.push(item);
		}
	}

	return { newlyActive, progressUpdated, newlyCompleted };
}

export function normalizeBrowserTab(raw: unknown): BrowserTabInfo | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const id = Number(r.id);
	if (!Number.isFinite(id)) return null;
	const url = String(r.url ?? '');
	const hostname = String(r.hostname ?? '').trim().toLowerCase() || extractHostname(url);
	const siteName = formatSiteLabel(hostname, typeof r.siteName === 'string' ? r.siteName : undefined);
	const rawBadge = r.badgeCount;
	const badgeCount =
		rawBadge !== null &&
		rawBadge !== undefined &&
		Number.isFinite(Number(rawBadge)) &&
		Number(rawBadge) > 0
			? Math.floor(Number(rawBadge))
			: null;
	const badgeFlag = Boolean(r.badgeFlag) || badgeCount !== null;
	const wakeLockActive = Boolean(r.wakeLockActive);
	return {
		id,
		windowId: Number(r.windowId ?? -1),
		title: String(r.title ?? ''),
		url,
		hostname,
		siteName,
		iconPath: typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null,
		favIconUrl: String(r.favIconUrl ?? ''),
		active: Boolean(r.active),
		focused: Boolean(r.focused),
		audible: Boolean(r.audible),
		muted: Boolean(r.muted),
		loading: Boolean(r.loading),
		pinned: Boolean(r.pinned),
		themeColor: validateThemeColorHex(typeof r.themeColor === 'string' ? r.themeColor : null),
		badgeCount,
		badgeFlag,
		wakeLockActive,
		lastAudibleAt: Number(r.lastAudibleAt ?? 0) || 0,
		lastFocusedAt: Number(r.lastFocusedAt ?? 0) || 0
	};
}

export function normalizeBrowserMediaPlayer(raw: unknown): BrowserMediaPlayerInfo | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const tabId = Number(r.tabId);
	if (!Number.isFinite(tabId)) return null;
	const url = String(r.url ?? '');
	const hostname = String(r.hostname ?? '').trim().toLowerCase() || extractHostname(url);
	const siteName = formatSiteLabel(hostname, typeof r.siteName === 'string' ? r.siteName : undefined);
	const title = String(r.title ?? '');
	const album = String(r.album ?? '');
	return {
		id: typeof r.id === 'string' && r.id ? r.id : `browser:tab:${tabId}`,
		tabId,
		windowId: Number(r.windowId ?? -1),
		url,
		hostname,
		siteName,
		iconPath: typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null,
		title,
		artist: String(r.artist ?? ''),
		album,
		artUrl: String(r.artUrl ?? ''),
		artLocalPath: typeof r.artLocalPath === 'string' && r.artLocalPath.trim() ? r.artLocalPath.trim() : null,
		playing: Boolean(r.playing),
		muted: Boolean(r.muted),
		positionSec: Math.max(0, Number(r.positionSec ?? 0) || 0),
		durationSec: Math.max(0, Number(r.durationSec ?? 0) || 0),
		rate: Number.isFinite(Number(r.rate)) && Number(r.rate) > 0 ? Number(r.rate) : 1,
		volume:
			Number.isFinite(Number(r.volume))
				? Math.max(0, Math.min(1, Number(r.volume)))
				: 1,
		canNext: Boolean(r.canNext),
		canPrev: Boolean(r.canPrev),
		canSeek: Boolean(r.canSeek),
		updatedAtMs: Number(r.updatedAtMs ?? 0) || 0,
		isMusic: typeof r.isMusic === 'boolean' ? r.isMusic : isMusicHostOrAlbum(hostname, album),
		isCall: typeof r.isCall === 'boolean' ? r.isCall : isCallHostOrTitle(hostname, title)
	};
}

function basenameFromDownload(filename: string, url: string): string {
	const cleanFile = filename.trim();
	if (cleanFile) {
		const idx = cleanFile.lastIndexOf('/');
		const seg = idx >= 0 ? cleanFile.slice(idx + 1) : cleanFile;
		if (seg) return seg;
	}
	try {
		const parsed = new URL(url);
		const seg = parsed.pathname.split('/').filter(Boolean).pop();
		if (seg) return decodeURIComponent(seg);
	} catch {
		// ignore
	}
	return url.trim() || 'Download';
}

export function normalizeBrowserDownload(raw: unknown): BrowserDownloadInfo | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const id = Number(r.id);
	if (!Number.isFinite(id)) return null;
	const filename = String(r.filename ?? '');
	const url = String(r.url ?? '');
	const rawState = String(r.state ?? 'in_progress');
	const state: BrowserDownloadInfo['state'] =
		rawState === 'complete' || rawState === 'interrupted' ? rawState : 'in_progress';
	const bytesReceived = Math.max(0, Number(r.bytesReceived ?? 0) || 0);
	const totalBytes = Math.max(0, Number(r.totalBytes ?? 0) || 0);
	const rawProg = r.progress;
	const progress =
		typeof rawProg === 'number' && Number.isFinite(rawProg)
			? Math.max(0, Math.min(1, rawProg))
			: totalBytes > 0
				? Math.max(0, Math.min(1, bytesReceived / totalBytes))
				: null;
	const rawEta = r.etaSec;
	const etaSec =
		typeof rawEta === 'number' && Number.isFinite(rawEta) ? Math.max(0, rawEta) : null;
	const basename =
		typeof r.basename === 'string' && r.basename.trim()
			? r.basename.trim()
			: basenameFromDownload(filename, url);
	return {
		id,
		filename,
		basename,
		url,
		state,
		paused: Boolean(r.paused),
		bytesReceived,
		totalBytes,
		progress,
		speedBps: Math.max(0, Number(r.speedBps ?? 0) || 0),
		etaSec,
		mime: String(r.mime ?? ''),
		exists: r.exists !== false,
		startTime: String(r.startTime ?? ''),
		...(typeof r.endTime === 'string' && r.endTime ? { endTime: r.endTime } : {})
	};
}

export function normalizeBrowserPrivacy(raw: unknown): BrowserPrivacyEntry | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const tabId = Number(r.tabId);
	if (!Number.isFinite(tabId)) return null;
	const origin = String(r.origin ?? '');
	const url = String(r.url ?? origin);
	const hostname = String(r.hostname ?? '').trim().toLowerCase() || extractHostname(origin || url);
	const title = String(r.title ?? '');
	const siteName = formatSiteLabel(hostname, typeof r.siteName === 'string' ? r.siteName : undefined);
	return {
		tabId,
		windowId: Number(r.windowId ?? -1),
		origin,
		hostname,
		siteName,
		title,
		iconPath: typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null,
		mic: Boolean(r.mic),
		camera: Boolean(r.camera),
		screen: Boolean(r.screen),
		isCall: typeof r.isCall === 'boolean' ? r.isCall : isCallHostOrTitle(hostname, title)
	};
}

export function normalizeBrowserSession(raw: unknown): BrowserSessionEntry | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const sessionId = String(r.sessionId ?? r.id ?? '').trim();
	if (!sessionId) return null;
	const url = String(r.url ?? '');
	const hostname = String(r.hostname ?? '').trim().toLowerCase() || extractHostname(url);
	return {
		sessionId,
		title: String(r.title ?? url),
		url,
		hostname,
		iconPath: typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null,
		closedAtMs: Number(r.closedAtMs ?? r.lastModified ?? 0) || 0
	};
}

export function normalizeBrowserBookmark(raw: unknown): BrowserBookmarkEntry | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const id = String(r.id ?? '').trim();
	const url = String(r.url ?? '').trim();
	if (!id && !url) return null;
	return {
		id: id || url,
		title: String(r.title ?? url),
		url,
		folder: String(r.folder ?? ''),
		iconPath: typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null
	};
}

export function normalizeBrowserHistory(raw: unknown): BrowserHistoryEntry | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const url = String(r.url ?? '').trim();
	const id = String(r.id ?? url).trim();
	if (!id && !url) return null;
	const hostname = String(r.hostname ?? '').trim().toLowerCase() || extractHostname(url);
	return {
		id,
		title: String(r.title ?? url),
		url,
		hostname,
		visitCount: Math.max(0, Number(r.visitCount ?? 0) || 0),
		lastVisitTime: Math.max(0, Number(r.lastVisitTime ?? 0) || 0),
		iconPath: typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null
	};
}

function normalizeHttpUrl(raw: unknown): string {
	const str = String(raw ?? '').trim();
	if (!str) return '';
	try {
		const parsed = new URL(str);
		if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
			return parsed.href;
		}
	} catch {
		// Ignore malformed URLs
	}
	return '';
}

function normalizeIconAssetUrl(raw: unknown): string {
	const str = String(raw ?? '').trim();
	if (!str) return '';
	if (str.startsWith('data:')) {
		return str.length <= 16384 ? str : '';
	}
	return normalizeHttpUrl(str);
}

export function extractPwaHostFromAppId(appId?: string): string {
	const match = PWA_HOST_RE.exec(String(appId ?? '').trim());
	return match ? match[1].toLowerCase() : '';
}

export function normalizeBrowserManifest(raw: unknown): BrowserAppManifest | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const r = raw as Record<string, unknown>;

	const rawOrigin = normalizeHttpUrl(r.origin);
	const manifestUrl = normalizeHttpUrl(r.manifestUrl);
	if (!rawOrigin || !manifestUrl) return null;

	let origin: string;
	try {
		origin = new URL(rawOrigin).origin;
	} catch {
		return null;
	}
	const hostname =
		String(r.hostname ?? '').trim().toLowerCase() || extractHostname(origin);
	if (!hostname) return null;

	const startUrl = normalizeHttpUrl(r.startUrl) || `${origin}/`;
	const scope = normalizeHttpUrl(r.scope) || `${origin}/`;
	const id = String(r.id ?? '').trim().slice(0, 256) || startUrl;

	const rawName = String(r.name ?? '').trim().replace(/\s+/g, ' ').slice(0, 120);
	const shortName = String(r.shortName ?? '').trim().replace(/\s+/g, ' ').slice(0, 64);
	const name = rawName || shortName || formatSiteLabel(hostname);
	const resolvedShortName = shortName || (rawName && rawName.length <= 24 ? rawName : formatSiteLabel(hostname, name));
	const description = String(r.description ?? '').trim().replace(/\s+/g, ' ').slice(0, 280);
	const display = String(r.display ?? '').trim().toLowerCase().slice(0, 32);

	const iconUrl = normalizeIconAssetUrl(r.iconUrl);
	const iconPath =
		typeof r.iconPath === 'string' && r.iconPath.trim() ? r.iconPath.trim() : null;

	const categories: string[] = [];
	if (Array.isArray(r.categories)) {
		for (const cat of r.categories) {
			const clean = String(cat ?? '').trim().slice(0, 48);
			if (clean && !categories.includes(clean)) categories.push(clean);
			if (categories.length >= 6) break;
		}
	}

	const shortcuts: BrowserManifestShortcut[] = [];
	if (Array.isArray(r.shortcuts)) {
		for (const item of r.shortcuts) {
			if (!item || typeof item !== 'object') continue;
			const s = item as Record<string, unknown>;
			const scUrl = normalizeHttpUrl(s.url);
			const scName = String(s.name ?? s.shortName ?? '')
				.trim()
				.replace(/\s+/g, ' ')
				.slice(0, 80);
			if (!scUrl || !scName) continue;
			shortcuts.push({
				name: scName,
				shortName: String(s.shortName ?? '').trim().replace(/\s+/g, ' ').slice(0, 48),
				description: String(s.description ?? '').trim().replace(/\s+/g, ' ').slice(0, 160),
				url: scUrl,
				iconUrl: normalizeIconAssetUrl(s.iconUrl),
				iconPath:
					typeof s.iconPath === 'string' && s.iconPath.trim()
						? s.iconPath.trim()
						: null
			});
			if (shortcuts.length >= 10) break;
		}
	}

	let shareTarget: BrowserManifestShareTarget | null = null;
	if (r.shareTarget && typeof r.shareTarget === 'object' && !Array.isArray(r.shareTarget)) {
		const st = r.shareTarget as Record<string, unknown>;
		const action = normalizeHttpUrl(st.action);
		const method = String(st.method ?? 'GET').trim().toUpperCase();
		if (action && method === 'GET' && st.params && typeof st.params === 'object') {
			const p = st.params as Record<string, unknown>;
			const titleParam = typeof p.title === 'string' ? p.title.trim().slice(0, 64) : '';
			const textParam = typeof p.text === 'string' ? p.text.trim().slice(0, 64) : '';
			const urlParam = typeof p.url === 'string' ? p.url.trim().slice(0, 64) : '';
			if (titleParam || textParam || urlParam) {
				shareTarget = {
					action,
					method: 'GET',
					params: {
						...(titleParam ? { title: titleParam } : {}),
						...(textParam ? { text: textParam } : {}),
						...(urlParam ? { url: urlParam } : {})
					}
				};
			}
		}
	}

	const protocolHandlers: BrowserManifestProtocolHandler[] = [];
	if (Array.isArray(r.protocolHandlers)) {
		for (const item of r.protocolHandlers) {
			if (!item || typeof item !== 'object') continue;
			const ph = item as Record<string, unknown>;
			const protocol = String(ph.protocol ?? '').trim().toLowerCase().slice(0, 48);
			const phUrl = normalizeHttpUrl(ph.url);
			if (!protocol || !/^[a-z0-9+.-]+$/i.test(protocol) || !phUrl || !phUrl.includes('%s')) {
				continue;
			}
			protocolHandlers.push({ protocol, url: phUrl });
			if (protocolHandlers.length >= 6) break;
		}
	}

	const updatedAtMs = Math.max(0, Number(r.updatedAtMs ?? 0) || 0);

	return {
		origin,
		hostname,
		manifestUrl,
		id,
		name,
		shortName: resolvedShortName,
		description,
		startUrl,
		scope,
		display,
		themeColor: validateThemeColorHex(typeof r.themeColor === 'string' ? r.themeColor : null),
		backgroundColor: validateThemeColorHex(
			typeof r.backgroundColor === 'string' ? r.backgroundColor : null
		),
		iconUrl,
		iconPath,
		iconMaskable: Boolean(r.iconMaskable),
		categories,
		shortcuts,
		shareTarget,
		protocolHandlers,
		updatedAtMs
	};
}

export function matchManifestForUrl(
	url: string,
	manifests: readonly BrowserAppManifest[]
): BrowserAppManifest | null {
	if (!manifests || manifests.length === 0) return null;
	const clean = normalizeHttpUrl(url);
	if (!clean) return null;

	let targetOrigin: string;
	try {
		targetOrigin = new URL(clean).origin;
	} catch {
		return null;
	}

	const sameOrigin = manifests.filter((m) => m.origin === targetOrigin);
	if (sameOrigin.length === 0) return null;

	let best: BrowserAppManifest | null = null;
	let bestLen = -1;
	for (const mf of sameOrigin) {
		if (mf.scope && clean.startsWith(mf.scope)) {
			if (mf.scope.length > bestLen) {
				best = mf;
				bestLen = mf.scope.length;
			}
		}
	}
	if (best) return best;

	// Never leak a subpath-scoped manifest (e.g. `https://www.google.com/maps`) onto
	// unrelated pages on the same origin (like `www.google.com/search`).
	const rootOriginScoped = sameOrigin.filter((m) => {
		const sc = (m.scope ?? '').trim().replace(/\/+$/, '');
		return !sc || sc === targetOrigin;
	});
	if (rootOriginScoped.length === 0) return null;
	return [...rootOriginScoped].sort((a, b) => (b.updatedAtMs || 0) - (a.updatedAtMs || 0))[0];
}

export function buildShareTargetUrl(
	shareTarget: BrowserManifestShareTarget | null | undefined,
	payload: BrowserSharePayload
): string | null {
	if (!shareTarget || shareTarget.method !== 'GET') return null;
	const action = normalizeHttpUrl(shareTarget.action);
	if (!action) return null;

	let targetUrl: URL;
	try {
		targetUrl = new URL(action);
	} catch {
		return null;
	}

	const title = typeof payload.title === 'string' ? payload.title.trim() : '';
	const text = typeof payload.text === 'string' ? payload.text.trim() : '';
	const url = typeof payload.url === 'string' ? payload.url.trim() : '';

	let added = false;
	if (shareTarget.params.title && title) {
		targetUrl.searchParams.set(shareTarget.params.title, title);
		added = true;
	}
	if (shareTarget.params.url && url) {
		targetUrl.searchParams.set(shareTarget.params.url, url);
		added = true;
	}
	if (shareTarget.params.text) {
		const effectiveText = text || (!shareTarget.params.url ? url : '');
		if (effectiveText) {
			targetUrl.searchParams.set(shareTarget.params.text, effectiveText);
			added = true;
		}
	}

	return added ? targetUrl.href : null;
}

const APP_DISPLAY_MODES = new Set([
	'standalone',
	'minimal-ui',
	'fullscreen',
	'window-controls-overlay'
]);

export function isLikelyWebApp(mf: BrowserAppManifest | null | undefined): boolean {
	if (!mf) return false;
	return (
		APP_DISPLAY_MODES.has(mf.display) ||
		mf.shortcuts.length > 0 ||
		mf.shareTarget !== null ||
		mf.protocolHandlers.length > 0
	);
}

const IGNORED_PROTOCOL_SCHEMES = new Set([
	'http',
	'https',
	'file',
	'chrome',
	'about',
	'javascript',
	'data',
	'blob'
]);

export function resolveProtocolUri(
	rawUri: string,
	manifests: readonly BrowserAppManifest[] = []
): BrowserProtocolResolution | null {
	const trimmed = String(rawUri ?? '').trim();
	if (!trimmed || /\s/.test(trimmed) && !/^(?:geo|cal|docs):/i.test(trimmed)) return null;
	const match = /^([a-z][a-z0-9+.-]*):(.*)$/i.exec(trimmed);
	if (!match) return null;
	const scheme = match[1]!.toLowerCase();
	const rest = (match[2] ?? '').trim();
	if (IGNORED_PROTOCOL_SCHEMES.has(scheme)) return null;

	// 1. Check harvested manifest protocol_handlers first
	for (const mf of manifests) {
		for (const ph of mf.protocolHandlers) {
			if (ph.protocol === scheme || ph.protocol === `web+${scheme}`) {
				const expanded = ph.url.replace('%s', encodeURIComponent(trimmed));
				const validUrl = normalizeHttpUrl(expanded);
				if (validUrl) {
					return {
						protocol: scheme,
						url: validUrl,
						appName: mf.shortName || mf.name || mf.hostname,
						manifest: mf,
						iconPath: mf.iconPath
					};
				}
			}
		}
	}

	const findHostManifest = (domain: string): BrowserAppManifest | null =>
		manifests.find((m) => hostMatchesDomain(m.hostname, domain)) ?? null;

	// 2. Built-in smart handlers for mailto, webcal, cal, geo, docs, tel
	switch (scheme) {
		case 'mailto': {
			if (!rest) return null;
			const mf = findHostManifest('mail.google.com');
			return {
				protocol: 'mailto',
				url: `https://mail.google.com/mail/?extsrc=mailto&url=${encodeURIComponent(trimmed)}`,
				appName: mf?.shortName || mf?.name || 'Gmail',
				manifest: mf,
				iconPath: mf?.iconPath ?? null
			};
		}

		case 'webcal':
		case 'cal': {
			const mf = findHostManifest('calendar.google.com');
			const appName = mf?.shortName || mf?.name || 'Google Calendar';
			if (scheme === 'webcal' || /^\/\//.test(rest)) {
				if (!rest) return null;
				const cidUri = trimmed.replace(/^cal:/i, 'webcal:');
				return {
					protocol: scheme,
					url: `https://calendar.google.com/calendar/r?cid=${encodeURIComponent(cidUri)}`,
					appName,
					manifest: mf,
					iconPath: mf?.iconPath ?? null
				};
			}
			const cleanQuery = rest.replace(/^\/\//, '').trim();
			const url = cleanQuery
				? `https://calendar.google.com/calendar/u/0/r/search?q=${encodeURIComponent(cleanQuery)}`
				: 'https://calendar.google.com/calendar/u/0/r';
			return {
				protocol: 'cal',
				url,
				appName,
				manifest: mf,
				iconPath: mf?.iconPath ?? null
			};
		}

		case 'geo': {
			if (!rest) return null;
			const qIdx = rest.indexOf('?');
			const coordsPart = (qIdx >= 0 ? rest.slice(0, qIdx) : rest).split(';')[0]!.trim();
			let query = coordsPart;
			if (qIdx >= 0) {
				try {
					const sp = new URLSearchParams(rest.slice(qIdx + 1));
					const qParam = (sp.get('q') ?? '').trim();
					if (qParam) query = qParam;
				} catch {
					// keep coordsPart
				}
			}
			if (!query) return null;
			const mf = findHostManifest('maps.google.com') ?? findHostManifest('openstreetmap.org');
			return {
				protocol: 'geo',
				url: `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(query)}`,
				appName: mf?.shortName || mf?.name || 'Google Maps',
				manifest: mf,
				iconPath: mf?.iconPath ?? null
			};
		}

		case 'docs': {
			const cleanRest = rest.replace(/^\/\//, '').trim();
			const mf = findHostManifest('docs.google.com');
			const appName = mf?.shortName || mf?.name || 'Google Docs';
			const url =
				!cleanRest || cleanRest.toLowerCase() === 'new'
					? 'https://docs.google.com/document/create'
					: `https://docs.google.com/document/u/0/?q=${encodeURIComponent(cleanRest)}`;
			return {
				protocol: 'docs',
				url,
				appName,
				manifest: mf,
				iconPath: mf?.iconPath ?? null
			};
		}

		case 'tel': {
			if (!rest) return null;
			const mf = findHostManifest('voice.google.com');
			return {
				protocol: 'tel',
				url: `https://voice.google.com/calls?a=nc,${encodeURIComponent(trimmed)}`,
				appName: mf?.shortName || mf?.name || 'Google Voice',
				manifest: mf,
				iconPath: mf?.iconPath ?? null
			};
		}

		default:
			return null;
	}
}
