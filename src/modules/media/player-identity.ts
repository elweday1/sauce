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
const SEGMENT_SEP_RE = /\s+(?:\||—|–|·|•|-)\s+/;
const NOISE_SUFFIX_RE =
	/^(?:\d{3,4}p|\d+:\d{2}(?::\d{2})?|\(.*\)|\[.*\]|official(?:\s+(?:audio|video|music video))?|lyrics?|audio|video|hd|4k|live|web player)$/i;

function normalizeText(value: string): string {
	return value.toLowerCase().replace(/\s+/g, ' ').trim();
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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

/**
 * Resolves the display identity and associated compositor window ID for an MPRIS player.
 */
export function resolvePlayerIdentity(
	input: PlayerIdentityInput,
	windows: readonly WmWindowLite[],
	opts?: {
		lookupDesktopAppName?: (appId: string) => string | null;
		remembered?: { identity: string; matchedWindowId: string | number | null } | null;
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

	// Tier 2a: Window title contains the current track title
	if (normTrackTitle.length >= 3) {
		const pool = samePidWindows.length > 0 ? samePidWindows : windows;
		let bestMatch: { win: WmWindowLite; score: number } | null = null;
		for (const w of pool) {
			const wTitle = w.title ?? '';
			const normWinTitle = normalizeText(wTitle);
			if (!normWinTitle || !normWinTitle.includes(normTrackTitle)) continue;

			let score = 0;
			if (input.pid && w.pid === input.pid) score += 100;
			const pwaHost = w.appId ? hostFromPwaAppId(w.appId) : null;
			if (pwaHost && matchMediaHost(pwaHost)) score += 40;
			if (siteFromWindowTitle(wTitle, input.rawIdentity, { allowGenericSuffix: false })) score += 20;
			if (w.focused) score += 5;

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

	// Tier 2b: Same-PID known media PWA or known media window (e.g. PWA on home view)
	if (samePidWindows.length > 0) {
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

			let score = GENERAL_SOCIAL_SITES.has(site) ? 20 : 100;
			if (pwaSite || desktopMediaSite) score += 15;
			if (w.focused) score += 5;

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
		const rememberedId = opts.remembered.matchedWindowId;
		const stillPresent =
			rememberedId !== null && windows.some((w) => w.id === rememberedId);
		return {
			identity: opts.remembered.identity,
			matchedWindowId: stillPresent ? rememberedId : pickPreferredWindowId(samePidWindows),
			fromMediaHint: true
		};
	}

	// Tier 5: Generic fallback
	return {
		identity: input.rawIdentity,
		matchedWindowId: pickPreferredWindowId(samePidWindows),
		fromMediaHint: false
	};
}
