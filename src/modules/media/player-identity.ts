/**
 * Pure MPRIS Player-Identity Resolver (`src/modules/media/player-identity.ts`).
 *
 * Layer-2 pure module (zero GTK/GJS/Svelte/D-Bus imports) that resolves generic
 * browser MPRIS identities (e.g., `"Helium"`, `"Chromium"`, `"Firefox"`) to the
 * actual playing web app or media service (e.g., `"YouTube Music"`, `"Spotify"`)
 * by correlating MPRIS metadata with live compositor window state.
 */

export interface WmWindowLite {
	readonly id?: string | number;
	readonly title?: string;
	readonly appId?: string;
	readonly pid?: number;
	readonly focused?: boolean;
	readonly focusOrder?: number;
}

export interface BrowserTabLite {
	readonly id: number;
	readonly windowId?: number;
	readonly title: string;
	readonly url: string;
	readonly hostname: string;
	readonly siteName: string;
	readonly iconPath: string | null;
	readonly active?: boolean;
	readonly focused?: boolean;
	readonly audible?: boolean;
	readonly muted?: boolean;
	readonly lastAudibleAt?: number;
	readonly lastFocusedAt?: number;
}

export interface PlayerIdentityInput {
	readonly busName: string;
	readonly rawIdentity: string;
	readonly desktopEntry?: string;
	readonly pid?: number | null;
	readonly title: string;
	readonly artist: string;
	readonly album: string;
	readonly trackUrl?: string;
	readonly artUrl?: string;
}

export interface ResolvedPlayerIdentity {
	readonly identity: string;
	readonly matchedWindowId: string | number | null;
	readonly fromMediaHint: boolean;
}

const GENERIC_BROWSER_NAMES = new Set([
	'helium',
	'chromium',
	'chrome',
	'google chrome',
	'google-chrome',
	'firefox',
	'mozilla firefox',
	'zen',
	'zen browser',
	'brave',
	'brave browser',
	'vivaldi',
	'microsoft edge',
	'edge',
	'opera',
	'librewolf',
	'floorp',
	'waterfox',
	'thorium',
	'epiphany',
	'gnome web',
	'web',
	'qutebrowser',
	'falkon',
	'midori',
	'electron',
	'plasma browser integration',
	'browser',
	'media player'
]);

const BROWSER_TOKEN_RE =
	/(?:^|[._-])(chromium|chrome|firefox|helium|brave|vivaldi|edge|opera|zen|librewolf|floorp|waterfox|thorium|plasma-browser-integration|electron)(?:$|[._-])/i;

const KNOWN_HOST_RULES: ReadonlyArray<readonly [string, string]> = [
	['music.youtube.com', 'YouTube Music'],
	['youtube.com', 'YouTube'],
	['youtu.be', 'YouTube'],
	['youtube-nocookie.com', 'YouTube'],
	['open.spotify.com', 'Spotify'],
	['spotify.com', 'Spotify'],
	['soundcloud.com', 'SoundCloud'],
	['music.apple.com', 'Apple Music'],
	['listen.tidal.com', 'Tidal'],
	['tidal.com', 'Tidal'],
	['deezer.com', 'Deezer'],
	['twitch.tv', 'Twitch'],
	['twitch.com', 'Twitch'],
	['kick.com', 'Kick'],
	['bandcamp.com', 'Bandcamp'],
	['netflix.com', 'Netflix'],
	['disneyplus.com', 'Disney+'],
	['primevideo.com', 'Prime Video'],
	['crunchyroll.com', 'Crunchyroll'],
	['vimeo.com', 'Vimeo'],
	['bilibili.com', 'Bilibili'],
	['nicovideo.jp', 'Niconico'],
	['mixcloud.com', 'Mixcloud'],
	['pocketcasts.com', 'Pocket Casts'],
	['qobuz.com', 'Qobuz'],
	['plex.tv', 'Plex'],
	['pandora.com', 'Pandora'],
	['iheart.com', 'iHeartRadio'],
	['tunein.com', 'TuneIn'],
	['radio.garden', 'Radio Garden'],
	['last.fm', 'Last.fm'],
	['audiomack.com', 'Audiomack'],
	['dailymotion.com', 'Dailymotion'],
	['instagram.com', 'Instagram'],
	['tiktok.com', 'TikTok'],
	['x.com', 'X'],
	['twitter.com', 'X'],
	['reddit.com', 'Reddit'],
	['discord.com', 'Discord'],
	['web.whatsapp.com', 'WhatsApp'],
	['web.telegram.org', 'Telegram']
];

const ART_CDN_RULES: ReadonlyArray<readonly [string, string]> = [
	['i.ytimg.com', 'YouTube'],
	['yt3.ggpht.com', 'YouTube'],
	['i.scdn.co', 'Spotify'],
	['mosaic.scdn.co', 'Spotify'],
	['i1.sndcdn.com', 'SoundCloud'],
	['a1.sndcdn.com', 'SoundCloud'],
	['static-cdn.jtvnw.net', 'Twitch'],
	['mzstatic.com', 'Apple Music'],
	['resources.tidal.com', 'Tidal'],
	['dzcdn.net', 'Deezer'],
	['bcbits.com', 'Bandcamp']
];

const KNOWN_TITLE_SITES: ReadonlyArray<readonly [RegExp, string]> = [
	[/^youtube music$/i, 'YouTube Music'],
	[/^youtube$/i, 'YouTube'],
	[/^spotify(?:\s*[-—–·]\s*web player)?$/i, 'Spotify'],
	[/^soundcloud$/i, 'SoundCloud'],
	[/^apple music$/i, 'Apple Music'],
	[/^tidal$/i, 'Tidal'],
	[/^deezer$/i, 'Deezer'],
	[/^twitch$/i, 'Twitch'],
	[/^kick$/i, 'Kick'],
	[/^bandcamp$/i, 'Bandcamp'],
	[/^netflix$/i, 'Netflix'],
	[/^disney\+$/i, 'Disney+'],
	[/^prime video$/i, 'Prime Video'],
	[/^crunchyroll$/i, 'Crunchyroll'],
	[/^vimeo$/i, 'Vimeo'],
	[/^bilibili$/i, 'Bilibili'],
	[/^niconico$/i, 'Niconico'],
	[/^mixcloud$/i, 'Mixcloud'],
	[/^pocket casts$/i, 'Pocket Casts'],
	[/^amazon music$/i, 'Amazon Music'],
	[/^qobuz$/i, 'Qobuz'],
	[/^plex$/i, 'Plex'],
	[/^jellyfin$/i, 'Jellyfin'],
	[/^audible$/i, 'Audible'],
	[/^pandora$/i, 'Pandora'],
	[/^iheartradio$/i, 'iHeartRadio'],
	[/^tunein$/i, 'TuneIn'],
	[/^radio garden$/i, 'Radio Garden'],
	[/^last\.fm$/i, 'Last.fm'],
	[/^audiomack$/i, 'Audiomack'],
	[/^dailymotion$/i, 'Dailymotion'],
	[/^instagram$/i, 'Instagram'],
	[/^tiktok$/i, 'TikTok'],
	[/^x$/i, 'X'],
	[/^twitter$/i, 'X'],
	[/^reddit$/i, 'Reddit'],
	[/^discord$/i, 'Discord'],
	[/^whatsapp$/i, 'WhatsApp'],
	[/^telegram$/i, 'Telegram']
];

const GENERAL_SOCIAL_SITES = new Set([
	'Instagram',
	'TikTok',
	'X',
	'Reddit',
	'Discord',
	'WhatsApp',
	'Telegram'
]);

const MUSIC_SITES = new Set([
	'YouTube Music',
	'Spotify',
	'Apple Music',
	'Tidal',
	'Deezer',
	'SoundCloud',
	'Bandcamp',
	'Amazon Music',
	'Qobuz',
	'Pandora',
	'Last.fm',
	'Audiomack'
]);

const KNOWN_BROWSER_SUFFIX_NAMES = [
	'Helium',
	'Mozilla Firefox',
	'Firefox',
	'Google Chrome',
	'Chromium',
	'Chrome',
	'Brave Browser',
	'Brave',
	'Zen Browser',
	'Zen',
	'Microsoft Edge',
	'Edge',
	'Vivaldi',
	'Opera',
	'LibreWolf',
	'Floorp',
	'Waterfox',
	'Thorium',
	'GNOME Web',
	'Epiphany',
	'Falkon',
	'Qutebrowser',
	'Midori'
];

const TITLE_PREFIX_RE = /^(?:\(\d+\+?\)\s*|(?:▶\uFE0E?|🔊|•|🔔|🎵|🎶|⏸)+\s*)+/u;
const SEGMENT_SEP_RE = /\s+(?:\||—|–|·|•|-|\/)\s+/;
const NOISE_SUFFIX_RE =
	/^(?:\d{3,4}p|\d+:\d{2}(?::\d{2})?|\(.*\)|\[.*\]|official(?:\s+(?:audio|video|music video))?|lyrics?|audio|video|hd|4k|live|web player)$/i;

const ARTIST_MATCH_NOISE = new Set([
	'live',
	'official',
	'music',
	'video',
	'audio',
	'topic',
	'various artists',
	'unknown',
	'unknown artist',
	'podcast'
]);

function collectArtistMatchTokens(rawArtist: string): string[] {
	const full = normalizeText(rawArtist);
	if (!full) return [];
	const out = new Set<string>();
	if (full.length >= 3 && !ARTIST_MATCH_NOISE.has(full)) {
		out.add(full);
	}
	for (const part of full.split(/\s*(?:,|&|\band\b|\bft\.?\b|\bfeat\.?\b|×)\s*/i)) {
		const trimmed = part.trim();
		if (trimmed.length >= 4 && !ARTIST_MATCH_NOISE.has(trimmed)) {
			out.add(trimmed);
		}
	}
	return [...out];
}

function normalizeText(value: string): string {
	return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsWholePhrase(haystack: string, needle: string): boolean {
	if (!haystack || !needle) return false;
	try {
		const re = new RegExp(
			`(?<![\\p{L}\\p{N}])${escapeRegExp(needle)}(?![\\p{L}\\p{N}])`,
			'iu'
		);
		return re.test(haystack);
	} catch {
		return haystack.includes(needle);
	}
}

function stripTrailingTruncation(raw: string): string {
	return normalizeText(
		raw
			.replace(/(?:["”'’]+|\s*[…]+|\s*\.{3,})+$/gu, '')
			.replace(/["“]+$/gu, '')
	);
}

function matchesTruncatedWindowTitle(
	wTitle: string,
	rawBrowserName: string,
	normTrackTitle: string
): boolean {
	if (normTrackTitle.length < 16) return false;
	let cleaned = stripBrowserSuffix(wTitle, rawBrowserName);
	if (!cleaned) return false;

	const segments = cleaned
		.split(SEGMENT_SEP_RE)
		.map((s) => s.trim())
		.filter(Boolean);
	if (segments.length >= 2 && matchKnownTitleSite(segments[segments.length - 1])) {
		const lastSegRe = new RegExp(
			`\\s+(?:\\||—|–|·|•|-|/)\\s+${escapeRegExp(segments[segments.length - 1])}\\s*$`,
			'i'
		);
		cleaned = cleaned.replace(lastSegRe, '').trim();
	}

	const candidates: string[] = [];
	const quoteMatch = /^[^"“]+["“](.+?)(?:["”])?\s*$/u.exec(cleaned);
	if (quoteMatch?.[1]) {
		const normQuoted = stripTrailingTruncation(quoteMatch[1]);
		if (normQuoted.length >= 16) candidates.push(normQuoted);
	}
	const normCleaned = stripTrailingTruncation(cleaned);
	if (normCleaned.length >= 16) candidates.push(normCleaned);

	const trackPrefix = normTrackTitle.slice(0, Math.min(28, normTrackTitle.length));
	return candidates.some(
		(cand) => normTrackTitle.includes(cand) || cand.includes(trackPrefix)
	);
}

function hostMatchesDomain(host: string, domain: string): boolean {
	return host === domain || host.endsWith(`.${domain}`);
}

/** Extracts an embedded process ID from bus names like `...chromium.instance6349`. */
export function extractPidFromBusName(busName: string): number | null {
	const match = /\.instance_?(\d+)$/i.exec(busName.trim());
	if (!match) return null;
	const pid = Number.parseInt(match[1], 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Returns true if the supplied identity string is a generic browser or wrapper name. */
export function isGenericBrowserIdentity(name: string): boolean {
	const norm = normalizeText(name);
	return norm.length > 0 && GENERIC_BROWSER_NAMES.has(norm);
}

/**
 * Returns true if the MPRIS player represents a generic browser wrapper rather
 * than a dedicated desktop or Electron media app with its own identity.
 */
export function isGenericBrowserPlayer(
	busName: string,
	rawIdentity: string,
	desktopEntry?: string
): boolean {
	const trimmedIdentity = rawIdentity.trim();
	if (trimmedIdentity.length > 0 && !isGenericBrowserIdentity(trimmedIdentity)) {
		return false;
	}
	if (trimmedIdentity.length > 0 && isGenericBrowserIdentity(trimmedIdentity)) {
		return true;
	}
	const busTail = busName.replace(/^org\.mpris\.MediaPlayer2\./i, '');
	return Boolean(
		(desktopEntry && BROWSER_TOKEN_RE.test(desktopEntry)) || BROWSER_TOKEN_RE.test(busTail)
	);
}

/** Maps a hostname (e.g. `music.youtube.com`) to a canonical media service name. */
export function matchMediaHost(hostname: string): string | null {
	let host = hostname.trim().toLowerCase().replace(/\.+$/, '');
	if (!host) return null;
	if (host.startsWith('www.')) host = host.slice(4);
	else if (host.startsWith('m.') && host !== 'm.twitch.tv') host = host.slice(2);
	if (host === 'm.twitch.tv') return 'Twitch';

	for (const [domain, label] of KNOWN_HOST_RULES) {
		if (hostMatchesDomain(host, domain)) {
			return label;
		}
	}
	if (/^music\.amazon\.[a-z.]+$/i.test(host)) return 'Amazon Music';
	if (/^audible\.[a-z.]+$/i.test(host)) return 'Audible';
	if (host === 'jellyfin' || host.startsWith('jellyfin.') || host.includes('.jellyfin.')) {
		return 'Jellyfin';
	}
	return null;
}

/** Maps a known album-art CDN HTTP(S) URL to its originating media service. */
export function matchArtCdnHost(artUrl: string): string | null {
	const trimmed = artUrl.trim();
	if (!trimmed.startsWith('https://') && !trimmed.startsWith('http://')) return null;
	let host: string;
	try {
		host = new URL(trimmed).hostname.toLowerCase();
	} catch {
		return null;
	}
	for (const [domain, label] of ART_CDN_RULES) {
		if (hostMatchesDomain(host, domain)) {
			return label;
		}
	}
	return null;
}

/** Extracts the target hostname from a Chromium/Helium domain-based PWA `appId`. */
export function hostFromPwaAppId(appId: string): string | null {
	const match = /^(?:chrome|chromium|helium|brave|msedge|vivaldi)-([a-z0-9.-]+\.[a-z]{2,})(?:__|[-_]|$)/i.exec(
		appId.trim()
	);
	return match?.[1]?.toLowerCase() ?? null;
}

function matchKnownTitleSite(segment: string): string | null {
	const trimmed = segment.trim();
	if (!trimmed) return null;
	for (const [re, label] of KNOWN_TITLE_SITES) {
		if (re.test(trimmed)) return label;
	}
	if (/\byoutube music\b/i.test(trimmed)) return 'YouTube Music';
	if (/\bspotify\s*[-—–]\s*web player\b/i.test(trimmed)) return 'Spotify';
	return null;
}

function stripBrowserSuffix(winTitle: string, rawBrowserName: string): string {
	let cleaned = winTitle.replace(TITLE_PREFIX_RE, '').trim();
	const names = rawBrowserName.trim()
		? [rawBrowserName.trim(), ...KNOWN_BROWSER_SUFFIX_NAMES]
		: KNOWN_BROWSER_SUFFIX_NAMES;

	let changed = true;
	while (changed) {
		changed = false;
		for (const name of names) {
			const re = new RegExp(`\\s+[-—–|·•]\\s+${escapeRegExp(name)}$`, 'i');
			if (re.test(cleaned)) {
				cleaned = cleaned.replace(re, '').trim();
				changed = true;
				break;
			}
		}
	}
	return cleaned;
}

function isConflictingMetadataSegment(
	candidate: string,
	opts?: { artist?: string; album?: string; trackTitle?: string }
): boolean {
	const normCand = normalizeText(candidate);
	if (!normCand) return true;
	const fields = [opts?.artist, opts?.album, opts?.trackTitle];
	for (const field of fields) {
		const normField = normalizeText(field ?? '');
		if (!normField) continue;
		if (normField === normCand || normField.includes(normCand) || normCand.includes(normField)) {
			return true;
		}
	}
	return false;
}

/** Extracts a playing web service or app name from a compositor window title. */
export function siteFromWindowTitle(
	winTitle: string,
	rawBrowserName: string,
	opts?: { allowGenericSuffix?: boolean; artist?: string; album?: string; trackTitle?: string }
): string | null {
	const stripped = stripBrowserSuffix(winTitle, rawBrowserName);
	if (!stripped) return null;

	const exact = matchKnownTitleSite(stripped);
	if (exact) return exact;

	const segments = stripped.split(SEGMENT_SEP_RE).map((s) => s.trim()).filter(Boolean);
	for (let i = segments.length - 1; i >= 0; i--) {
		const hit = matchKnownTitleSite(segments[i]);
		if (hit) return hit;
	}

	if (opts?.allowGenericSuffix && segments.length >= 2) {
		const candidate = segments[segments.length - 1];
		if (
			candidate.length >= 2 &&
			candidate.length <= 28 &&
			/[a-zA-Z\p{L}]/u.test(candidate) &&
			!isGenericBrowserIdentity(candidate) &&
			!NOISE_SUFFIX_RE.test(candidate) &&
			!isConflictingMetadataSegment(candidate, opts)
		) {
			return candidate;
		}
	}

	return null;
}

function fallbackHostLabel(hostname: string): string | null {
	let clean = hostname.toLowerCase();
	if (clean.startsWith('www.')) clean = clean.slice(4);
	else if (clean.startsWith('m.')) clean = clean.slice(2);
	const first = clean.split('.')[0];
	if (!first || first.length < 2) return null;
	return first.charAt(0).toUpperCase() + first.slice(1);
}

function pickPreferredWindowId(windows: readonly WmWindowLite[]): string | number | null {
	const focused = windows.find((w) => w.focused && w.id !== undefined);
	if (focused?.id !== undefined) return focused.id;
	const first = windows.find((w) => w.id !== undefined);
	return first?.id !== undefined ? first.id : null;
}

function findBestWindowForSite(
	windows: readonly WmWindowLite[],
	site: string,
	normTrackTitle: string,
	rawBrowserName: string
): WmWindowLite | null {
	let best: WmWindowLite | null = null;
	let bestScore = -1;
	for (const w of windows) {
		const wTitle = w.title ?? '';
		const normWTitle = normalizeText(wTitle);
		const pwaHost = w.appId ? hostFromPwaAppId(w.appId) : null;
		const pwaSite = pwaHost ? matchMediaHost(pwaHost) : null;
		const titleSite = siteFromWindowTitle(wTitle, rawBrowserName, { allowGenericSuffix: false });

		let score = 0;
		if (pwaSite === site) score += 40;
		if (titleSite === site) score += 25;
		if (normTrackTitle.length >= 3 && normWTitle.includes(normTrackTitle)) score += 30;
		if (w.focused) score += 5;

		if (score > 0 && score > bestScore) {
			bestScore = score;
			best = w;
		}
	}
	return best;
}

function resolveRememberedSite(
	remembered: { identity: string; matchedWindowId: string | number | null; trackKey?: string },
	windows: readonly WmWindowLite[],
	samePidWindows: readonly WmWindowLite[]
): ResolvedPlayerIdentity {
	const rememberedId = remembered.matchedWindowId;
	const stillPresent = rememberedId !== null && windows.some((w) => w.id === rememberedId);
	return {
		identity: remembered.identity,
		matchedWindowId: stillPresent ? rememberedId : pickPreferredWindowId(samePidWindows),
		fromMediaHint: true
	};
}

function isWebTabUrl(url: string): boolean {
	const clean = url.trim().toLowerCase();
	return (
		clean.startsWith('https://') ||
		clean.startsWith('http://') ||
		clean.startsWith('file://')
	);
}

function resolveTabSiteIdentity(
	tab: BrowserTabLite,
	input: Pick<PlayerIdentityInput, 'rawIdentity' | 'title' | 'artist' | 'album'>
): string | null {
	const hostSite = tab.hostname ? matchMediaHost(tab.hostname) : null;
	if (hostSite) return hostSite;

	const cleanSiteName = tab.siteName?.trim() ?? '';
	if (cleanSiteName && !isGenericBrowserIdentity(cleanSiteName)) {
		return cleanSiteName;
	}

	const titleSite = siteFromWindowTitle(tab.title ?? '', input.rawIdentity, {
		allowGenericSuffix: true,
		artist: input.artist,
		album: input.album,
		trackTitle: input.title
	});
	if (titleSite && !isGenericBrowserIdentity(titleSite)) {
		return titleSite;
	}

	return tab.hostname ? fallbackHostLabel(tab.hostname) : null;
}

export interface MatchedMprisTab {
	readonly tab: BrowserTabLite;
	readonly identity: string;
	readonly iconPath: string | null;
	readonly matchedWindowId: string | number | null;
}

/**
 * Matches a Chromium MPRIS player against live browser tabs (prioritizing URL/track/artist,
 * audible tabs, known media sites, and focused/active tabs) to recover site identity + favicon.
 */
export function matchTabForMprisPlayer(
	input: PlayerIdentityInput,
	tabs: readonly BrowserTabLite[],
	windows: readonly WmWindowLite[] = []
): MatchedMprisTab | null {
	if (tabs.length === 0) return null;

	const webTabs = tabs.filter((t) => isWebTabUrl(t.url));
	const pool = webTabs.length > 0 ? webTabs : tabs;
	const samePidWindows = input.pid ? windows.filter((w) => w.pid === input.pid) : [];
	const winPool = samePidWindows.length > 0 ? samePidWindows : windows;

	const normTrackTitle = normalizeText(input.title);
	const artistCandidates = collectArtistMatchTokens(input.artist);
	const hasTrackTerm = normTrackTitle.length >= 3;
	const rawAlbum = input.album.trim();
	const hasAlbum =
		rawAlbum.length > 0 && !matchKnownTitleSite(rawAlbum) && !matchMediaHost(rawAlbum);

	let parsedTrackUrl: URL | null = null;
	if (input.trackUrl) {
		try {
			const u = new URL(input.trackUrl);
			if (u.protocol === 'http:' || u.protocol === 'https:') parsedTrackUrl = u;
		} catch {
			// ignore invalid URL
		}
	}

	let best: {
		tab: BrowserTabLite;
		identity: string;
		score: number;
		lastAudibleAt: number;
		lastFocusedAt: number;
	} | null = null;

	for (const tab of pool) {
		const site = resolveTabSiteIdentity(tab, input);
		if (!site) continue;

		const tabTitle = tab.title ?? '';
		const normTabTitle = normalizeText(tabTitle);
		const tabHost = (tab.hostname ?? '').trim().toLowerCase();

		let urlMatch = false;
		let hostMatch = false;
		if (parsedTrackUrl) {
			if (tab.url === parsedTrackUrl.href) urlMatch = true;
			else if (tabHost && parsedTrackUrl.hostname.toLowerCase() === tabHost) hostMatch = true;
		}

		const titleMatch =
			hasTrackTerm &&
			(normTabTitle.includes(normTrackTitle) ||
				matchesTruncatedWindowTitle(tabTitle, input.rawIdentity, normTrackTitle));
		const artistMatch =
			artistCandidates.length > 0 &&
			artistCandidates.some((tok) => containsWholePhrase(normTabTitle, tok));
		const knownMediaSite = tabHost ? matchMediaHost(tabHost) !== null : false;
		const isSocialOnlyArtist = Boolean(
			!titleMatch && !tab.audible && GENERAL_SOCIAL_SITES.has(site)
		);

		let score = 0;
		if (urlMatch) score += 250;
		else if (hostMatch) score += 120;
		if (titleMatch) score += 140;
		if (artistMatch && !isSocialOnlyArtist) score += 70;
		if (tab.audible && !tab.muted) score += 100;
		else if (tab.audible && tab.muted) score += 25;
		if (knownMediaSite) score += 30;
		if (hasAlbum && MUSIC_SITES.has(site)) score += 45;
		if (tab.focused) score += 20;
		else if (tab.active) score += 10;

		if (score < 20) continue;

		const lastAudibleAt = tab.lastAudibleAt ?? 0;
		const lastFocusedAt = tab.lastFocusedAt ?? 0;
		if (
			!best ||
			score > best.score ||
			(score === best.score &&
				(lastAudibleAt > best.lastAudibleAt ||
					(lastAudibleAt === best.lastAudibleAt && lastFocusedAt > best.lastFocusedAt)))
		) {
			best = { tab, identity: site, score, lastAudibleAt, lastFocusedAt };
		}
	}

	if (!best) return null;

	const matchedWin =
		findBestWindowForSite(
			winPool,
			best.identity,
			normalizeText(best.tab.title || input.title),
			input.rawIdentity
		) ?? null;

	return {
		tab: best.tab,
		identity: best.identity,
		iconPath: best.tab.iconPath ?? null,
		matchedWindowId: matchedWin?.id ?? pickPreferredWindowId(samePidWindows)
	};
}

/**
 * Resolves the display identity and associated compositor window ID for an MPRIS player.
 */
export function resolvePlayerIdentity(
	input: PlayerIdentityInput,
	windows: readonly WmWindowLite[],
	opts?: {
		lookupDesktopAppName?: (appId: string) => string | null;
		remembered?: { identity: string; matchedWindowId: string | number | null; trackKey?: string } | null;
		browserTabs?: readonly BrowserTabLite[];
	}
): ResolvedPlayerIdentity {
	if (!isGenericBrowserPlayer(input.busName, input.rawIdentity, input.desktopEntry)) {
		const samePid = input.pid ? windows.filter((w) => w.pid === input.pid) : [];
		let matchedId = pickPreferredWindowId(samePid);
		if (matchedId === null && input.desktopEntry) {
			const normEntry = input.desktopEntry.toLowerCase().replace(/\.desktop$/i, '');
			const entryWin = windows.find((w) => {
				const normApp = (w.appId ?? '').toLowerCase().replace(/\.desktop$/i, '');
				return normApp.length > 0 && normApp === normEntry;
			});
			if (entryWin?.id !== undefined) matchedId = entryWin.id;
		}
		return {
			identity: input.rawIdentity,
			matchedWindowId: matchedId,
			fromMediaHint: false
		};
	}

	const samePidWindows = input.pid ? windows.filter((w) => w.pid === input.pid) : [];
	const normTrackTitle = normalizeText(input.title);
	const currentTrackKey = `${normTrackTitle}|${normalizeText(input.artist)}`;

	// Tier 1: Explicit xesam:url reported by player
	if (input.trackUrl) {
		try {
			const parsed = new URL(input.trackUrl);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
				const urlSite = matchMediaHost(parsed.hostname);
				if (urlSite) {
					const matchedWin = findBestWindowForSite(
						samePidWindows.length > 0 ? samePidWindows : windows,
						urlSite,
						normTrackTitle,
						input.rawIdentity
					);
					return {
						identity: urlSite,
						matchedWindowId: matchedWin?.id ?? pickPreferredWindowId(samePidWindows),
						fromMediaHint: true
					};
				}
			}
		} catch {
			// Ignore invalid URL
		}
	}

	// Tier 2a: Window title contains the current track title or artist/channel name
	const artistCandidates = collectArtistMatchTokens(input.artist);
	const hasTrackTerm = normTrackTitle.length >= 3;
	if (hasTrackTerm || artistCandidates.length > 0) {
		const pool = samePidWindows.length > 0 ? samePidWindows : windows;
		let bestMatch: { win: WmWindowLite; score: number } | null = null;
		for (const w of pool) {
			const wTitle = w.title ?? '';
			const normWinTitle = normalizeText(wTitle);
			if (!normWinTitle) continue;

			const titleMatch =
				(hasTrackTerm && normWinTitle.includes(normTrackTitle)) ||
				matchesTruncatedWindowTitle(wTitle, input.rawIdentity, normTrackTitle);
			const artistMatch =
				artistCandidates.length > 0 &&
				artistCandidates.some((tok) => containsWholePhrase(normWinTitle, tok));
			if (!titleMatch && !artistMatch) continue;

			const pwaHost = w.appId ? hostFromPwaAppId(w.appId) : null;
			const pwaSite = pwaHost ? matchMediaHost(pwaHost) : null;
			const titleSite = siteFromWindowTitle(wTitle, input.rawIdentity, { allowGenericSuffix: false });
			const detectedSite = pwaSite ?? titleSite;
			if (detectedSite && GENERAL_SOCIAL_SITES.has(detectedSite) && !titleMatch) continue;

			let score = 0;
			if (titleMatch) score += 60;
			if (artistMatch) score += 35;
			if (input.pid && w.pid === input.pid) score += 100;
			if (pwaSite) score += 40;
			if (titleSite) score += 20;
			if (w.focused) score += 15;

			if (!bestMatch || score > bestMatch.score) {
				bestMatch = { win: w, score };
			}
		}

		if (bestMatch) {
			const w = bestMatch.win;
			const pwaHost = w.appId ? hostFromPwaAppId(w.appId) : null;
			const pwaSite = pwaHost ? matchMediaHost(pwaHost) : null;
			const titleSite = siteFromWindowTitle(w.title ?? '', input.rawIdentity, {
				allowGenericSuffix: true,
				artist: input.artist,
				album: input.album,
				trackTitle: input.title
			});
			const rawDesktopName = w.appId ? opts?.lookupDesktopAppName?.(w.appId) ?? null : null;
			const desktopSite =
				rawDesktopName && !isGenericBrowserIdentity(rawDesktopName)
					? rawDesktopName.trim()
					: null;
			const hostSite = pwaHost ? fallbackHostLabel(pwaHost) : null;

			const resolved = pwaSite ?? titleSite ?? desktopSite ?? hostSite;
			if (resolved && !isGenericBrowserIdentity(resolved)) {
				return {
					identity: resolved,
					matchedWindowId: w.id ?? null,
					fromMediaHint: true
				};
			}
		}
	}

	// Track-scoped retention: if this exact track already resolved previously, keep its identity
	// even if another media window is currently focused (prevents focus hijacking in Tier 2b).
	if (
		opts?.remembered?.identity &&
		opts.remembered.trackKey &&
		currentTrackKey !== '|' &&
		opts.remembered.trackKey === currentTrackKey
	) {
		return resolveRememberedSite(opts.remembered, windows, samePidWindows);
	}

	// Browser tabs (when connected & mediaPlayers is empty): resolve directly before Tier 2b heuristics
	if (opts?.browserTabs && opts.browserTabs.length > 0) {
		const tabMatch = matchTabForMprisPlayer(input, opts.browserTabs, windows);
		if (tabMatch) {
			return {
				identity: tabMatch.identity,
				matchedWindowId: tabMatch.matchedWindowId,
				fromMediaHint: true
			};
		}
	}

	// Tier 2b: Same-PID known media PWA or known media window (e.g. PWA on home view)
	if (samePidWindows.length > 0) {
		const rawAlbum = input.album.trim();
		const hasAlbum =
			rawAlbum.length > 0 && !matchKnownTitleSite(rawAlbum) && !matchMediaHost(rawAlbum);
		const hasFocusedSamePid = samePidWindows.some((w) => Boolean(w.focused));
		let mostRecentSamePidId: string | number | null = null;
		if (!hasFocusedSamePid) {
			let bestOrder = 0;
			for (const w of samePidWindows) {
				const ord = w.focusOrder ?? 0;
				if (w.id !== undefined && ord > bestOrder) {
					bestOrder = ord;
					mostRecentSamePidId = w.id;
				}
			}
		}

		let bestKnown: { site: string; win: WmWindowLite; score: number } | null = null;
		for (const w of samePidWindows) {
			const pwaHost = w.appId ? hostFromPwaAppId(w.appId) : null;
			const pwaSite = pwaHost ? matchMediaHost(pwaHost) : null;
			const titleSite = siteFromWindowTitle(w.title ?? '', input.rawIdentity, {
				allowGenericSuffix: false
			});
			const rawDesktopName = w.appId ? opts?.lookupDesktopAppName?.(w.appId) ?? null : null;
			const desktopMediaSite = rawDesktopName ? matchKnownTitleSite(rawDesktopName) : null;

			const site = pwaSite ?? titleSite ?? desktopMediaSite;
			if (!site) continue;

			const strippedTitle = stripBrowserSuffix(w.title ?? '', input.rawIdentity);
			const isBareServiceTitle = Boolean(
				strippedTitle && matchKnownTitleSite(strippedTitle) === site
			);
			const isSocial = GENERAL_SOCIAL_SITES.has(site);
			const isRecentlyFocused =
				!hasFocusedSamePid && w.id !== undefined && w.id === mostRecentSamePidId;
			const isExplicitOtherContent = !isSocial && !isBareServiceTitle && strippedTitle.length > 0;

			let score = isSocial ? 20 : 100;
			if (pwaSite || desktopMediaSite) score += 15;
			if (w.focused) score += isSocial && !hasAlbum ? 125 : 30;
			else if (isRecentlyFocused) score += isSocial && !hasAlbum ? 120 : 20;
			if (hasAlbum && MUSIC_SITES.has(site)) score += 45;
			if (isBareServiceTitle && !isSocial) score += 20;
			if (isExplicitOtherContent && !hasAlbum && !w.focused) score -= 25;

			if (!bestKnown || score > bestKnown.score) {
				bestKnown = { site, win: w, score };
			}
		}

		if (bestKnown) {
			return {
				identity: bestKnown.site,
				matchedWindowId: bestKnown.win.id ?? null,
				fromMediaHint: true
			};
		}
	}

	// Tier 3: Album art CDN URL host
	if (input.artUrl) {
		const cdnSite = matchArtCdnHost(input.artUrl);
		if (cdnSite) {
			return {
				identity: cdnSite,
				matchedWindowId: pickPreferredWindowId(samePidWindows),
				fromMediaHint: true
			};
		}
	}

	// Tier 4: Sticky remembered site for this bus
	if (opts?.remembered?.identity) {
		return resolveRememberedSite(opts.remembered, windows, samePidWindows);
	}

	// Tier 5: Generic fallback
	return {
		identity: input.rawIdentity,
		matchedWindowId: pickPreferredWindowId(samePidWindows),
		fromMediaHint: false
	};
}
