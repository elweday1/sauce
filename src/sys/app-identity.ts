/**
 * Shared App, Browser, Site Identity & Fuzzy Search Engine (`#sys/app-identity`).
 *
 * Pure TypeScript with zero GTK/GI/Svelte/Node static imports — safe for GJS UI modules,
 * Node/Bun `sauce-core` workers (`launcher/worker.ts`), and unit tests.
 */

// =============================================================================
// Browser & Generic Wrapper Identities
// =============================================================================

/** Lowercase display names / desktop tokens that identify a generic browser wrapper. */
export const GENERIC_BROWSER_IDENTITIES: ReadonlySet<string> = new Set([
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

/** Canonical engine family tokens for Chromium-based browsers. */
export const CHROMIUM_FAMILY_TOKENS = [
	'helium',
	'chromium',
	'google-chrome',
	'chrome',
	'brave',
	'vivaldi',
	'msedge',
	'edge',
	'opera',
	'thorium',
	'ungoogled-chromium',
	'arc'
] as const;

/** Canonical engine family tokens for Gecko-based browsers. */
export const GECKO_FAMILY_TOKENS = [
	'firefox',
	'mozilla',
	'librewolf',
	'floorp',
	'waterfox',
	'zen'
] as const;

/** Matches generic browser tokens inside D-Bus names or `.desktop` IDs. */
export const BROWSER_FAMILY_TOKEN_RE =
	/(?:^|[._-])(chromium|chrome|firefox|helium|brave|vivaldi|edge|opera|zen|librewolf|floorp|waterfox|thorium|plasma-browser-integration|electron)(?:$|[._-])/i;

/** Ordered browser names stripped from the end of compositor window titles. */
export const KNOWN_BROWSER_SUFFIX_NAMES = [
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
] as const;

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Matches a trailing `" - <Browser>"` / `" — <Browser>"` window-title suffix. */
export const BROWSER_TITLE_SUFFIX_RE = new RegExp(
	`\\s+[-—–|·•]\\s+(?:${KNOWN_BROWSER_SUFFIX_NAMES.map(escapeRegExp).join('|')})$`,
	'i'
);

/** Extracts the hostname from a domain-based Chromium-family PWA `appId`. */
export const PWA_HOST_RE =
	/^(?:chrome|chromium|helium|brave|msedge|edge|vivaldi|opera|arc)-([a-z0-9.-]+\.[a-z]{2,})(?:__|[-_]|$)/i;

/** Matches a Chromium-family PWA `appId` prefix (`chrome-*`, `helium-*`, etc.). */
export const PWA_APP_ID_PREFIX_RE =
	/^(?:chrome|chromium|helium|brave|msedge|edge|vivaldi|opera|arc)-/i;

/** Matches Chromium-family PWA `appId`s containing a path suffix after `__`. */
export const CHROMIUM_PWA_ID_RE =
	/^(chrome|chromium|brave|edge|msedge|vivaldi|opera|helium|arc)-([a-z0-9.-]+)__.*-(default|profile\s+\d+|[^-]+)$/i;

function compactAlnum(raw: string): string {
	return raw.replace(/[^a-z0-9]+/g, '');
}

/** Returns true if `name` is a generic browser or wrapper identity (e.g. `"Helium"`, `"Firefox"`). */
export function isGenericBrowserIdentity(name: string | null | undefined): boolean {
	let norm = String(name ?? '')
		.trim()
		.toLowerCase()
		.replace(/\s+/g, ' ')
		.replace(/\.desktop$/i, '');
	if (!norm) return false;
	if (norm.startsWith('/')) {
		norm = norm.split('/').pop() ?? '';
		if (!norm) return false;
	}
	return (
		GENERIC_BROWSER_IDENTITIES.has(norm) ||
		GENERIC_BROWSER_IDENTITIES.has(norm.replace(/[-_]+/g, ' '))
	);
}

/** Detects whether a set of normalized app/player tokens belongs to Chromium or Gecko. */
export function detectBrowserFamily(tokens: readonly string[]): 'chromium' | 'gecko' | null {
	for (const tok of tokens) {
		const clean = tok.trim().toLowerCase();
		if (!clean) continue;
		if (
			CHROMIUM_FAMILY_TOKENS.some(
				(k) => clean === k || clean === compactAlnum(k) || clean.startsWith(`${k}-`)
			)
		) {
			return 'chromium';
		}
		if (
			GECKO_FAMILY_TOKENS.some(
				(k) => clean === k || clean === compactAlnum(k) || clean.startsWith(`${k}-`)
			)
		) {
			return 'gecko';
		}
	}
	return null;
}

/** Repeatedly strips trailing browser names (e.g. `" - Helium"`, `" — Mozilla Firefox"`) from a title. */
export function stripBrowserTitleSuffix(title: string, extraBrowserName?: string): string {
	let cleaned = String(title ?? '').trim();
	if (!cleaned) return '';
	const extra = extraBrowserName?.trim() ?? '';
	const extraRe = extra
		? new RegExp(`\\s+[-—–|·•]\\s+${escapeRegExp(extra)}$`, 'i')
		: null;

	for (;;) {
		let next = cleaned;
		if (extraRe && extraRe.test(next)) {
			next = next.replace(extraRe, '').trim();
		} else if (BROWSER_TITLE_SUFFIX_RE.test(next)) {
			next = next.replace(BROWSER_TITLE_SUFFIX_RE, '').trim();
		}
		if (next === cleaned) break;
		cleaned = next;
	}
	return cleaned;
}

/** Extracts the lowercase hostname from a domain-based Chromium-family PWA `appId`, or `null`. */
export function extractPwaHost(appId: string | null | undefined): string | null {
	const match = PWA_HOST_RE.exec(String(appId ?? '').trim());
	return match?.[1]?.toLowerCase() ?? null;
}

/** Extracts an embedded process ID from MPRIS bus names like `...chromium.instance6349`. */
export function extractMprisBusPid(busName: string | null | undefined): number | null {
	if (!busName) return null;
	const match = /\.instance_?(\d+)$/i.exec(busName.trim());
	if (!match) return null;
	const pid = Number.parseInt(match[1], 10);
	return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// =============================================================================
// Known Web Site & Media Host Catalog
// =============================================================================

/**
 * Media, streaming, and social hosts whose browser tabs / PWAs can originate MPRIS audio/video.
 * Ordered most-specific-subdomain first (e.g. `music.youtube.com` before `youtube.com`).
 */
export const KNOWN_MEDIA_HOST_RULES: ReadonlyArray<readonly [string, string]> = [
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

const EXTRA_KNOWN_SITE_RULES: ReadonlyArray<readonly [string, string]> = [
	['meet.google.com', 'Google Meet'],
	['mail.google.com', 'Gmail'],
	['docs.google.com', 'Google Docs'],
	['drive.google.com', 'Google Drive'],
	['calendar.google.com', 'Google Calendar'],
	['zoom.us', 'Zoom'],
	['teams.microsoft.com', 'Microsoft Teams'],
	['teams.live.com', 'Microsoft Teams'],
	['app.slack.com', 'Slack'],
	['slack.com', 'Slack'],
	['webex.com', 'Webex'],
	['meet.jit.si', 'Jitsi Meet'],
	['whereby.com', 'Whereby'],
	['github.com', 'GitHub'],
	['gitlab.com', 'GitLab'],
	['notion.so', 'Notion'],
	['linear.app', 'Linear'],
	['figma.com', 'Figma'],
	['chatgpt.com', 'ChatGPT'],
	['claude.ai', 'Claude'],
	['news.ycombinator.com', 'Hacker News'],
	['stackoverflow.com', 'Stack Overflow'],
	['wikipedia.org', 'Wikipedia']
];

/** Unified hostname -> display-name rules covering media, social, comms, dev, and productivity sites. */
export const KNOWN_SITE_RULES: ReadonlyArray<readonly [string, string]> = [
	...KNOWN_MEDIA_HOST_RULES,
	...EXTRA_KNOWN_SITE_RULES
];

/** Hostnames classified as dedicated music services (for auto-pause & album heuristics). */
export const MUSIC_HOSTS: readonly string[] = [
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

/** Window-title brand segment patterns mapped to canonical media/social service names. */
export const KNOWN_TITLE_SITE_RULES: ReadonlyArray<readonly [RegExp, string]> = [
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

/** Returns true if `hostname` equals `domain` or is a subdomain of `domain`. */
export function hostMatchesDomain(hostname: string, domain: string): boolean {
	return hostname === domain || hostname.endsWith(`.${domain}`);
}

function matchHostWithRules(
	hostname: string,
	rules: ReadonlyArray<readonly [string, string]>
): string | null {
	let host = String(hostname ?? '').trim().toLowerCase().replace(/\.+$/, '');
	if (!host) return null;
	if (host.startsWith('www.')) host = host.slice(4);
	else if (host.startsWith('m.') && host !== 'm.twitch.tv') host = host.slice(2);
	if (host === 'm.twitch.tv') return 'Twitch';

	for (const [domain, label] of rules) {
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

/** Maps a media/social hostname (e.g. `music.youtube.com`) to its canonical service name, or `null`. */
export function matchKnownMediaHost(hostname: string): string | null {
	return matchHostWithRules(hostname, KNOWN_MEDIA_HOST_RULES);
}

/** Maps any known site hostname (media, social, comms, dev, productivity) to its display label, or `null`. */
export function matchKnownSiteHost(hostname: string): string | null {
	return matchHostWithRules(hostname, KNOWN_SITE_RULES);
}

/** Matches a window-title segment against canonical known media/social site names. */
export function matchKnownTitleSite(segment: string): string | null {
	const trimmed = String(segment ?? '').trim();
	if (!trimmed) return null;
	for (const [re, label] of KNOWN_TITLE_SITE_RULES) {
		if (re.test(trimmed)) return label;
	}
	if (/\byoutube music\b/i.test(trimmed)) return 'YouTube Music';
	if (/\bspotify\s*[-—–]\s*web player\b/i.test(trimmed)) return 'Spotify';
	return null;
}

/**
 * Matches a URL, hostname, or title brand segment against the unified known-site catalog.
 * Pass `{ mediaOnly: true }` to restrict host matching to `KNOWN_MEDIA_HOST_RULES`.
 */
export function matchKnownSite(
	hostOrTitle: string | null | undefined,
	options?: { readonly mediaOnly?: boolean }
): string | null {
	const trimmed = String(hostOrTitle ?? '').trim();
	if (!trimmed) return null;

	const matchHost = options?.mediaOnly ? matchKnownMediaHost : matchKnownSiteHost;

	if (/^https?:\/\//i.test(trimmed)) {
		try {
			const host = new URL(trimmed).hostname;
			return host ? matchHost(host) : null;
		} catch {
			return null;
		}
	}

	if (!/\s/.test(trimmed) && (trimmed.includes('.') || trimmed.toLowerCase() === 'jellyfin')) {
		const hostHit = matchHost(trimmed);
		if (hostHit) return hostHit;
	}

	return matchKnownTitleSite(trimmed);
}

// =============================================================================
// App-Key Normalization, Humanization & `.desktop` INI Parsing
// =============================================================================

export interface NormalizeAppIdOptions {
	/** Collapse Chromium PWA path variants (`chrome-host__subpath-Default` -> `chrome-host__-default`). */
	readonly normalizeChromiumPwa?: boolean;
	/** Value returned when `raw` is empty or whitespace-only (defaults to `''`). */
	readonly fallback?: string;
}

/** Normalizes a `.desktop` ID or Wayland `appId` (trim, strip `.desktop`, lowercase, optional PWA folding). */
export function normalizeAppId(
	raw: string | null | undefined,
	options?: NormalizeAppIdOptions
): string {
	const base = String(raw ?? '')
		.trim()
		.replace(/\.desktop$/i, '')
		.toLowerCase();
	if (!base) return options?.fallback ?? '';
	if (options?.normalizeChromiumPwa) {
		const m = CHROMIUM_PWA_ID_RE.exec(base);
		if (m) {
			return `${m[1]}-${m[2]}__-${m[3]}`;
		}
	}
	return base;
}

export interface HumanizeAppIdOptions {
	/** Optional window title used to infer a brand name for empty or PWA app IDs. */
	readonly title?: string;
	/** Fallback label when `raw` cannot be humanized (defaults to `'Application'`). */
	readonly fallback?: string;
	/** Handle Chromium-family PWA `appId`s (`chrome-<host>-Default` and 32-char hash IDs). */
	readonly pwaAware?: boolean;
}

function titleCaseAppSegment(raw: string): string {
	return raw
		.split(/[-_]+/)
		.filter(Boolean)
		.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
		.join(' ');
}

function extractTitleBrand(title: string | undefined): string | null {
	const t = (title ?? '').trim();
	if (!t) return null;
	const parts = t
		.split(/\s+(?:\||-|—)\s+/)
		.map((p) => p.trim())
		.filter(Boolean);
	if (parts.length > 1) {
		const tail = parts[parts.length - 1]!;
		if (tail.length >= 2 && tail.length <= 28) return tail;
	}
	return t.length <= 24 ? t : null;
}

/** Formats a reverse-DNS `.desktop` ID, Wayland `appId`, or PWA ID into a readable label. */
export function humanizeAppId(
	raw: string | null | undefined,
	options?: HumanizeAppIdOptions
): string {
	const fallback = options?.fallback ?? 'Application';
	const stripped = String(raw ?? '')
		.trim()
		.replace(/\.desktop$/i, '');
	if (!stripped) {
		return (options?.title ? extractTitleBrand(options.title) : null) ?? fallback;
	}

	if (options?.pwaAware) {
		const pwaMatch =
			/^(?:chrome|chromium|brave|msedge|edge|vivaldi|opera|helium|arc)-(.+?)-(?:default|profile\s+\d+)$/i.exec(
				stripped
			);
		if (pwaMatch) {
			const rawHost = pwaMatch[1]!.replace(/_+$/, '');
			if (/^[a-p]{32}$/i.test(rawHost)) {
				return extractTitleBrand(options.title) ?? 'Web App';
			}
			const brand = extractTitleBrand(options.title);
			if (brand) return brand;
			if (rawHost.includes('.')) {
				const knownSite = matchKnownSiteHost(rawHost);
				if (knownSite) return knownSite;
				const host = rawHost.replace(/^www\./i, '');
				const labels = host.split('.').filter(Boolean);
				const primary =
					labels.length >= 2 && labels[0]!.toLowerCase() === 'music'
						? `${labels[1]} ${labels[0]}`
						: (labels[0] ?? host);
				return titleCaseAppSegment(primary) || fallback;
			}
			return titleCaseAppSegment(rawHost) || fallback;
		}
	}

	const segments = stripped.split('.');
	const tail = segments[segments.length - 1] || stripped;
	return titleCaseAppSegment(tail) || fallback;
}

/**
 * Parses key-value pairs from a single section (default `[Desktop Entry]`) of a
 * FreeDesktop `.desktop` INI file. Preserves the first occurrence of each key.
 */
export function parseSimpleDesktopIni(
	text: string,
	section = 'Desktop Entry'
): Record<string, string> {
	const out: Record<string, string> = {};
	if (!text) return out;
	const targetHeader = `[${section}]`;
	let inSection = false;
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		if (line.startsWith('[') && line.endsWith(']')) {
			inSection = line === targetHeader;
			continue;
		}
		if (!inSection) continue;
		const eq = line.indexOf('=');
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		const val = line.slice(eq + 1).trim();
		if (key && !(key in out)) {
			out[key] = val;
		}
	}
	return out;
}

// =============================================================================
// Fast In-Memory Fuzzy Scoring Engine
// =============================================================================

function editDistanceAtMostOne(a: string, b: string): boolean {
	if (a === b) return true;
	const la = a.length;
	const lb = b.length;
	if (Math.abs(la - lb) > 1) return false;
	let i = 0;
	let j = 0;
	let edits = 0;
	while (i < la && j < lb) {
		if (a[i] === b[j]) {
			i++;
			j++;
			continue;
		}
		edits++;
		if (edits > 1) return false;
		if (la > lb) i++;
		else if (lb > la) j++;
		else {
			i++;
			j++;
		}
	}
	if (i < la || j < lb) edits++;
	return edits <= 1;
}

/** Scores a single query token against `target` (`0` on non-match, `40..1000` on match). */
export function scoreSingleToken(token: string, target: string): number {
	if (!token || !target) return 0;
	const q = token.toLowerCase();
	const t = target.toLowerCase();

	if (t === q) return 1000;
	if (t.startsWith(q)) return 860 - Math.min(80, t.length - q.length);

	const subIdx = t.indexOf(q);
	if (subIdx >= 0) {
		const prev = target[subIdx - 1];
		const isBoundary =
			prev === ' ' ||
			prev === '-' ||
			prev === '_' ||
			prev === '.' ||
			prev === '/' ||
			(target[subIdx]! >= 'A' && target[subIdx]! <= 'Z');
		return (isBoundary ? 740 : 620) - Math.min(100, subIdx * 2);
	}

	// Subsequence fuzzy match with consecutive-run & word-boundary bonuses
	let qi = 0;
	let score = 0;
	let run = 0;
	let firstMatchIdx = -1;

	for (let ti = 0; ti < t.length && qi < q.length; ti++) {
		if (t[ti] === q[qi]) {
			if (firstMatchIdx === -1) firstMatchIdx = ti;
			run++;
			const prev = ti > 0 ? target[ti - 1]! : ' ';
			const boundary =
				ti === 0 ||
				prev === ' ' ||
				prev === '-' ||
				prev === '_' ||
				prev === '.' ||
				prev === '/' ||
				(target[ti]! >= 'A' && target[ti]! <= 'Z');
			score += 18 + run * 12 + (boundary ? 24 : 0);
			qi++;
		} else {
			run = 0;
		}
	}

	if (qi < q.length) {
		// Small typo tolerance for >=4 char tokens against individual target words.
		if (q.length >= 4) {
			const words = t.split(/[\s\-_./]+/).filter(Boolean);
			for (const word of words) {
				if (Math.abs(word.length - q.length) > 1) continue;
				if (editDistanceAtMostOne(q, word)) return 300;
			}
		}
		return 0;
	}
	const spanPenalty = Math.min(120, Math.max(0, t.length - q.length) * 1.5);
	const startPenalty = Math.min(80, firstMatchIdx * 2);
	return Math.max(40, Math.min(580, Math.round(score - spanPenalty - startPenalty)));
}

/** Multi-token fuzzy matcher returning `0` on non-match and `1..1000` on match. */
export function fuzzyScore(query: string, target: string): number {
	const trimmed = query.trim();
	if (!trimmed || !target) return 0;
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length === 1) {
		return scoreSingleToken(tokens[0]!, target);
	}

	let total = 0;
	for (const tok of tokens) {
		const s = scoreSingleToken(tok, target);
		if (s <= 0) return 0;
		total += s;
	}
	return Math.round(total / tokens.length);
}
