import type {
	ScreenTimeCategory,
	ScreenTimeCategorySummary,
	ScreenTimeDailyRecord,
	ScreenTimeDaySummary,
	ScreenTimeTarget
} from './types.ts';

export const CATEGORY_LABELS: Readonly<Record<ScreenTimeCategory, string>> = {
	dev: 'Development',
	productivity: 'Productivity',
	communication: 'Communication',
	social: 'Social',
	media: 'Media',
	gaming: 'Gaming',
	web: 'Browsing',
	other: 'Other'
};

export const ALL_CATEGORIES: readonly ScreenTimeCategory[] = [
	'dev',
	'productivity',
	'communication',
	'media',
	'social',
	'gaming',
	'web',
	'other'
];

const SITE_LABELS: Readonly<Record<string, string>> = {
	'youtube.com': 'YouTube',
	'music.youtube.com': 'YouTube Music',
	'studio.youtube.com': 'YouTube Studio',
	'github.com': 'GitHub',
	'gitlab.com': 'GitLab',
	'x.com': 'X',
	'twitter.com': 'X',
	'instagram.com': 'Instagram',
	'reddit.com': 'Reddit',
	'mail.google.com': 'Gmail',
	'calendar.google.com': 'Google Calendar',
	'docs.google.com': 'Google Docs',
	'drive.google.com': 'Google Drive',
	'meet.google.com': 'Google Meet',
	'discord.com': 'Discord',
	'slack.com': 'Slack',
	'notion.so': 'Notion',
	'figma.com': 'Figma',
	'claude.ai': 'Claude',
	'chatgpt.com': 'ChatGPT',
	'gemini.google.com': 'Gemini',
	'spotify.com': 'Spotify',
	'open.spotify.com': 'Spotify',
	'twitch.tv': 'Twitch',
	'netflix.com': 'Netflix',
	'news.ycombinator.com': 'Hacker News',
	'stackoverflow.com': 'Stack Overflow',
	'linear.app': 'Linear',
	'whatsapp.com': 'WhatsApp',
	'web.whatsapp.com': 'WhatsApp',
	'web.telegram.org': 'Telegram'
};

const DEV_RE =
	/(?:kitty|foot|alacritty|wezterm|ghostty|konsole|gnome-terminal|tilix|xterm|code|codium|vscodium|zed|neovide|helix|nvim|cursor|windsurf|antigravity|intellij|pycharm|webstorm|clion|rustrover|android-studio|postman|insomnia|dbeaver|docker|podman|gitkraken|github\.com|gitlab\.com|stackoverflow\.com|localhost|127\.0\.0\.1|npmjs\.com|crates\.io|pypi\.org|developer\.|docs\.rs|svelte\.dev|typescriptlang\.org|archlinux\.org|wiki\.|news\.ycombinator\.com)/i;

const SOCIAL_RE =
	/(?:x\.com|twitter\.com|instagram\.com|reddit\.com|threads\.net|tiktok\.com|facebook\.com|linkedin\.com|bsky\.app|mastodon)/i;

const COMM_RE =
	/(?:discord|slack|telegram|whatsapp|signal|element|thunderbird|geary|mailspring|teams|zoom|meet\.google|mail\.google|proton\.me|fastmail)/i;

const MEDIA_RE =
	/(?:youtube\.com|youtu\.be|spotify|vlc|mpv|celluloid|totem|kodi|plex|jellyfin|netflix|twitch\.tv|soundcloud|tidal|deezer|amberol|lollypop|rhythmbox|audacious|obs)/i;

const PRODUCTIVITY_RE =
	/(?:libreoffice|obsidian|notion|figma|inkscape|gimp|blender|krita|darktable|libre|calc|writer|impress|docs\.google|drive\.google|calendar\.google|linear\.app|trello|asana|jira|todoist|nautilus|dolphin|thunar|files|calculator|settings)/i;

const GAMING_RE =
	/(?:steam|lutris|heroic|bottles|retroarch|pcsx2|dolphin-emu|rpcs3|prism|minecraft|gamescope)/i;

const BROWSER_APP_RE =
	/(?:helium|chromium|chrome|google-chrome|firefox|librewolf|zen|brave|vivaldi|opera|epiphany|midori|falkon)/i;

export function createEmptyDailyRecord(): ScreenTimeDailyRecord {
	return {
		totalSeconds: 0,
		hourlySeconds: Array.from({ length: 24 }, () => 0),
		byTarget: {},
		switches: 0,
		longestFocusSeconds: 0
	};
}

/** Returns local calendar `YYYY-MM-DD` for `tsMs`. */
export function localDateKey(tsMs = Date.now()): string {
	const d = new Date(tsMs);
	const y = d.getFullYear();
	const m = String(d.getMonth() + 1).padStart(2, '0');
	const day = String(d.getDate()).padStart(2, '0');
	return `${y}-${m}-${day}`;
}

/** Shifts a `YYYY-MM-DD` key by `deltaDays` in local calendar time. */
export function shiftDateKey(dateKey: string, deltaDays: number): string {
	const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
	if (!parts) return localDateKey();
	const d = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]) + deltaDays);
	return localDateKey(d.getTime());
}

/** Formats a local weekday short label (e.g. `Mon`, `Today`) for chart axes. */
export function formatDayShortLabel(dateKey: string, todayKey: string): string {
	if (dateKey === todayKey) return 'Today';
	const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
	if (!parts) return dateKey;
	const d = new Date(Number(parts[1]), Number(parts[2]) - 1, Number(parts[3]));
	return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][d.getDay()] ?? dateKey.slice(5);
}

/** Compact human duration formatter (`0m`, `<1m`, `14m`, `2h 15m`, `3h`). */
export function formatDurationCompact(totalSeconds: number, showSeconds = false): string {
	const sec = Math.max(0, Math.round(Number(totalSeconds) || 0));
	if (sec === 0) return '0m';
	if (sec < 60) {
		return showSeconds ? `${sec}s` : '<1m';
	}
	const totalMin = Math.round(sec / 60);
	const h = Math.floor(totalMin / 60);
	const m = totalMin % 60;
	if (h === 0) return `${m}m`;
	if (m === 0) return `${h}h`;
	return `${h}h ${m}m`;
}

/** Computes a signed percentage delta string comparing today against an average baseline. */
export function formatDurationDelta(
	todaySec: number,
	avgSec: number
): { readonly text: string; readonly tone: 'up' | 'down' | 'even' } {
	if (!Number.isFinite(avgSec) || avgSec < 60) {
		return { text: 'Building 7d baseline', tone: 'even' };
	}
	const pct = Math.round(((todaySec - avgSec) / avgSec) * 100);
	if (Math.abs(pct) < 3) {
		return { text: 'On pace with 7d avg', tone: 'even' };
	}
	if (pct > 0) {
		return { text: `+${pct}% vs 7d avg`, tone: 'up' };
	}
	return { text: `${pct}% vs 7d avg`, tone: 'down' };
}

export function normalizeAppKey(rawAppId: string): string {
	return rawAppId
		.trim()
		.replace(/\.desktop$/i, '')
		.toLowerCase();
}

export function humanizeAppLabel(rawAppId: string): string {
	const clean = normalizeAppKey(rawAppId);
	if (!clean) return 'Unknown App';
	const segments = clean.split('.');
	const tail = segments[segments.length - 1] || clean;
	return tail
		.split(/[-_]+/)
		.filter(Boolean)
		.map((s) => s[0]!.toUpperCase() + s.slice(1))
		.join(' ');
}

export function normalizeSiteHost(rawHost: string): string | null {
	const clean = String(rawHost ?? '')
		.trim()
		.toLowerCase()
		.replace(/\/+$/, '')
		.replace(/^www\./, '');
	if (!clean) return null;
	if (!/^(?:localhost(?::\d{1,5})?|[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?)$/.test(clean)) {
		return null;
	}
	return clean;
}

export function formatSiteLabel(host: string): string {
	const norm = normalizeSiteHost(host) ?? host.toLowerCase();
	if (SITE_LABELS[norm]) return SITE_LABELS[norm]!;
	if (norm.startsWith('localhost')) return norm;
	const parts = norm.split('.');
	const primary =
		parts.length >= 3 && parts[parts.length - 2]!.length <= 3
			? parts[parts.length - 3]!
			: parts.length >= 2
				? parts[parts.length - 2]!
				: parts[0]!;
	if (!primary) return norm;
	return primary[0]!.toUpperCase() + primary.slice(1);
}

/** Classifies a desktop app ID or web hostname into a high-level digital wellbeing category. */
export function classifyScreenTimeTarget(
	appId: string,
	host?: string,
	title?: string
): ScreenTimeCategory {
	const hayHost = String(host ?? '').trim();
	const hayApp = normalizeAppKey(appId);
	const combined = `${hayHost} ${hayApp} ${String(title ?? '')}`.trim();
	if (!combined) return 'other';

	if (GAMING_RE.test(combined)) return 'gaming';
	if (COMM_RE.test(combined)) return 'communication';
	if (MEDIA_RE.test(combined)) return 'media';
	if (SOCIAL_RE.test(combined)) return 'social';
	if (DEV_RE.test(combined)) return 'dev';
	if (PRODUCTIVITY_RE.test(combined)) return 'productivity';
	if (hayHost || BROWSER_APP_RE.test(hayApp)) return 'web';
	return 'other';
}

export interface TrackingTargetWindow {
	readonly appId?: string | null;
	readonly title?: string | null;
	readonly iconName?: string | null;
}

export interface TrackingTargetDecoration {
	readonly subtitle?: string | null;
	readonly iconPath?: string | null;
}

/**
 * Resolves the canonical usage target (`site:<host>` when a window decorator provides a valid
 * site hostname, otherwise `app:<normalizedAppId>`) without importing browser internals.
 */
export function resolveTrackingTarget(
	win: TrackingTargetWindow | null | undefined,
	decor: TrackingTargetDecoration | null | undefined,
	lookupDesktopName?: (appId: string) => { name?: string; icon?: string | null } | null,
	categoryOverrides?: Readonly<Record<string, ScreenTimeCategory>>
): ScreenTimeTarget | null {
	if (!win) return null;
	const rawAppId = String(win.appId ?? '').trim();
	if (!rawAppId) return null;

	const normHost = normalizeSiteHost(decor?.subtitle ?? '');
	if (normHost) {
		const key = `site:${normHost}`;
		const overrideCat = categoryOverrides?.[key];
		return {
			key,
			kind: 'site',
			label: formatSiteLabel(normHost),
			appId: rawAppId,
			host: normHost,
			category: overrideCat ?? classifyScreenTimeTarget(rawAppId, normHost, win.title ?? undefined),
			iconPath: decor?.iconPath?.trim() || null,
			iconName: null
		};
	}

	const normApp = normalizeAppKey(rawAppId);
	if (!normApp) return null;
	const key = `app:${normApp}`;
	const desktop = lookupDesktopName?.(rawAppId) ?? null;
	const overrideCat = categoryOverrides?.[key];
	return {
		key,
		kind: 'app',
		label: desktop?.name?.trim() || humanizeAppLabel(rawAppId),
		appId: rawAppId,
		category: overrideCat ?? classifyScreenTimeTarget(rawAppId, undefined, win.title ?? undefined),
		iconPath: decor?.iconPath?.trim() || null,
		iconName: desktop?.icon?.trim() || win.iconName?.trim() || null
	};
}

/** Credits `[startMs, endMs]` across local 24-hour buckets (clamped within a single calendar day). */
export function addElapsedToHourlyBuckets(
	hourly: number[],
	startMs: number,
	endMs: number
): number {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return 0;
	let cursor = startMs;
	let totalAdded = 0;
	while (cursor < endMs) {
		const d = new Date(cursor);
		const hour = d.getHours();
		const nextHour = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour + 1, 0, 0, 0).getTime();
		const sliceEnd = Math.min(endMs, nextHour);
		const deltaSec = Math.max(0, (sliceEnd - cursor) / 1000);
		hourly[hour] = (hourly[hour] ?? 0) + deltaSec;
		totalAdded += deltaSec;
		if (sliceEnd <= cursor) break;
		cursor = sliceEnd;
	}
	return totalAdded;
}

/** Splits `[startMs, endMs]` across local midnight boundaries into `(dateKey, startMs, endMs)` chunks. */
export function splitSpanByLocalDay(
	startMs: number,
	endMs: number
): Array<{ readonly dateKey: string; readonly startMs: number; readonly endMs: number }> {
	if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return [];
	const out: Array<{ readonly dateKey: string; readonly startMs: number; readonly endMs: number }> =
		[];
	let cursor = startMs;
	while (cursor < endMs) {
		const d = new Date(cursor);
		const dateKey = localDateKey(cursor);
		const nextMidnight = new Date(
			d.getFullYear(),
			d.getMonth(),
			d.getDate() + 1,
			0,
			0,
			0,
			0
		).getTime();
		const chunkEnd = Math.min(endMs, nextMidnight);
		if (chunkEnd > cursor) {
			out.push({ dateKey, startMs: cursor, endMs: chunkEnd });
		}
		if (chunkEnd <= cursor) break;
		cursor = chunkEnd;
	}
	return out;
}

/** Aggregates target usage rows into sorted category summaries with exact shares. */
export function buildCategoryBreakdown(
	targets: ReadonlyArray<{ readonly category: ScreenTimeCategory; readonly seconds: number }>,
	totalSeconds: number
): ScreenTimeCategorySummary[] {
	const totals = new Map<ScreenTimeCategory, number>();
	for (const item of targets) {
		if (item.seconds <= 0) continue;
		totals.set(item.category, (totals.get(item.category) ?? 0) + item.seconds);
	}
	const denom = Math.max(1, totalSeconds);
	return [...totals.entries()]
		.map(([category, seconds]) => ({
			category,
			label: CATEGORY_LABELS[category],
			seconds: Math.round(seconds),
			share: Math.max(0, Math.min(1, seconds / denom))
		}))
		.sort((a, b) => b.seconds - a.seconds);
}

/** Builds a chronological 7-day summary ending on `todayKey`. */
export function buildWeekSummary(
	daysByDate: Readonly<Record<string, ScreenTimeDailyRecord>>,
	todayKey: string,
	numDays = 7
): { readonly days: ScreenTimeDaySummary[]; readonly avgSeconds: number } {
	const days: ScreenTimeDaySummary[] = [];
	let historicalTotal = 0;
	let historicalCount = 0;

	for (let offset = -(numDays - 1); offset <= 0; offset++) {
		const dateKey = shiftDateKey(todayKey, offset);
		const rec = daysByDate[dateKey];
		const totalSeconds = Math.round(rec?.totalSeconds ?? 0);
		let topLabel: string | null = null;
		let topSec = 0;
		if (rec?.byTarget) {
			for (const entry of Object.values(rec.byTarget)) {
				if (entry.seconds > topSec) {
					topSec = entry.seconds;
					topLabel = entry.label;
				}
			}
		}
		days.push({
			dateKey,
			label: formatDayShortLabel(dateKey, todayKey),
			totalSeconds,
			switches: Math.round(rec?.switches ?? 0),
			longestFocusSeconds: Math.round(rec?.longestFocusSeconds ?? 0),
			topLabel
		});
		if (offset < 0 && totalSeconds >= 60) {
			historicalTotal += totalSeconds;
			historicalCount += 1;
		}
	}

	const avgSeconds = historicalCount > 0 ? Math.round(historicalTotal / historicalCount) : 0;
	return { days, avgSeconds };
}

/** Prunes persisted daily records to the newest `retentionDays` dates relative to `todayKey`. */
export function pruneDailyHistory(
	daysByDate: Readonly<Record<string, ScreenTimeDailyRecord>>,
	todayKey: string,
	retentionDays: number
): Record<string, ScreenTimeDailyRecord> {
	const keepDays = Math.max(1, Math.round(retentionDays));
	const cutoff = shiftDateKey(todayKey, -(keepDays - 1));
	const next: Record<string, ScreenTimeDailyRecord> = {};
	for (const [k, v] of Object.entries(daysByDate)) {
		if (k >= cutoff && k <= todayKey && v && typeof v === 'object') {
			next[k] = v;
		}
	}
	return next;
}
