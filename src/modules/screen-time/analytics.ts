import type {
	ScreenTimeCategory,
	ScreenTimeCategorySummary,
	ScreenTimeDailyRecord,
	ScreenTimeDaySummary,
	ScreenTimeLimitRule,
	ScreenTimePeriodBar,
	ScreenTimePeriodSummary,
	ScreenTimeRangeMode,
	ScreenTimeTarget,
	ScreenTimeUsageEntry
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

const GENERIC_WINDOW_TITLE_RE =
	/^(?:untitled|new tab|loading\.{0,3}|blank|about:blank|unknown|none|n\/a|window|main window|dialog|alert|error|warning|home)$/i;
const URL_TITLE_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)/i;
const PATH_TITLE_RE = /^(?:~\/|\/|\.{1,2}\/|[a-zA-Z]:\\)/;
const NON_TITLE_NOISE_RE = /^[\d\s._\-:/\\|()[\]]+$/;
const DYNAMIC_TITLE_TAIL_RE =
	/(?:[a-z][a-z0-9+.-]*:\/\/|www\.|\.[a-z0-9]{1,5}\b|\(\d+\)|\b\d+\s*(?:fps|%)\b|\.{3}|modified|unsaved)/i;

/**
 * Derives a clean, human-readable app label from a window title when no `.desktop` name exists.
 * Generic across all launchers/runtimes: rejects empty/URL/placeholder strings and strips
 * clearly dynamic trailing doc separators while preserving clean titles (e.g. "Marvel Rivals").
 */
export function deriveWindowTitleLabel(rawTitle: string | null | undefined): string | null {
	let clean = String(rawTitle ?? '')
		.replace(/\s+/g, ' ')
		.trim();
	if (!clean) return null;

	// Strip leading unsaved/unread markers (e.g. "* ", "• ", "(3) ")
	clean = clean.replace(/^(?:[*•·]\s+|\(\d+\)\s+)/, '').trim();
	if (
		!clean ||
		URL_TITLE_RE.test(clean) ||
		PATH_TITLE_RE.test(clean) ||
		GENERIC_WINDOW_TITLE_RE.test(clean) ||
		NON_TITLE_NOISE_RE.test(clean)
	) {
		return null;
	}

	const parts = clean.split(/\s+(?:—|–|\||·|-)\s+/);
	if (parts.length > 1) {
		while (parts.length > 1 && DYNAMIC_TITLE_TAIL_RE.test(parts[parts.length - 1] ?? '')) {
			parts.pop();
		}
		clean = parts.join(' - ').trim();
	}

	if (
		clean.length < 2 ||
		URL_TITLE_RE.test(clean) ||
		PATH_TITLE_RE.test(clean) ||
		GENERIC_WINDOW_TITLE_RE.test(clean) ||
		NON_TITLE_NOISE_RE.test(clean)
	) {
		return null;
	}

	return clean.length > 60 ? `${clean.slice(0, 57).trimEnd()}...` : clean;
}

const CHROMIUM_WEBAPP_ID_RE =
	/^(?:chrome|chromium|brave|msedge|vivaldi|helium)-(.+?)(?:_+-default|-default)$/i;

/**
 * Extracts a normalized site hostname from a Chromium/Helium/Brave web-app window `app_id`
 * (e.g. `chrome-github.com__-Default` -> `github.com`) so the first frames before the browser
 * bridge connects don't split into a duplicate `app:` row with a raw title like `github.com_/`.
 */
export function extractHostFromWebAppId(rawAppId: string): string | null {
	const m = CHROMIUM_WEBAPP_ID_RE.exec(String(rawAppId ?? '').trim());
	if (!m) return null;
	const candidate = m[1]!.replace(/_+$/, '').replace(/__.*$/, '');
	return normalizeSiteHost(candidate);
}

/**
 * Resolves the canonical usage target (`site:<host>` when a window decorator or web-app ID
 * provides a valid site hostname, otherwise `app:<normalizedAppId>`).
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

	const normHost =
		normalizeSiteHost(decor?.subtitle ?? '') ?? extractHostFromWebAppId(rawAppId);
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
			iconName: decor?.iconPath?.trim() ? null : (win.iconName?.trim() || null)
		};
	}

	const normApp = normalizeAppKey(rawAppId);
	if (!normApp) return null;
	const key = `app:${normApp}`;
	const desktop = lookupDesktopName?.(rawAppId) ?? null;
	const desktopName = desktop?.name?.trim() || '';
	const titleLabel = !desktopName ? deriveWindowTitleLabel(win.title) : null;
	const overrideCat = categoryOverrides?.[key];
	return {
		key,
		kind: 'app',
		label: desktopName || titleLabel || humanizeAppLabel(rawAppId),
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

const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const LONG_MONTHS = [
	'January',
	'February',
	'March',
	'April',
	'May',
	'June',
	'July',
	'August',
	'September',
	'October',
	'November',
	'December'
] as const;
const SHORT_DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] as const;

function parseDateKeyLocal(dateKey: string): Date | null {
	const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateKey);
	if (!m) return null;
	return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function daysInMonthLocal(year: number, monthIndex: number): number {
	return new Date(year, monthIndex + 1, 0).getDate();
}

/** Returns the Monday date key starting the week that contains `dateKey`. */
export function startOfWeekKey(dateKey: string): string {
	const d = parseDateKeyLocal(dateKey);
	if (!d) return dateKey;
	const dow = d.getDay();
	const offset = (dow + 6) % 7; // Mon=0 .. Sun=6
	return shiftDateKey(dateKey, -offset);
}

/** Returns the first calendar day key (`YYYY-MM-01`) of `dateKey`'s month. */
export function startOfMonthKey(dateKey: string): string {
	const d = parseDateKeyLocal(dateKey);
	if (!d) return dateKey;
	return localDateKey(new Date(d.getFullYear(), d.getMonth(), 1).getTime());
}

/** Shifts a period anchor by `delta` days/weeks/months, clamped so it never exceeds `todayKey`. */
export function shiftPeriodAnchor(
	mode: ScreenTimeRangeMode,
	anchorDateKey: string,
	delta: number,
	todayKey: string
): string {
	const base = parseDateKeyLocal(anchorDateKey) ? anchorDateKey : todayKey;
	let next: string;
	if (mode === 'day') {
		next = shiftDateKey(base, delta);
	} else if (mode === 'week') {
		next = shiftDateKey(base, delta * 7);
	} else {
		const d = parseDateKeyLocal(base)!;
		const targetMonthDate = new Date(d.getFullYear(), d.getMonth() + delta, 1);
		const maxDay = daysInMonthLocal(targetMonthDate.getFullYear(), targetMonthDate.getMonth());
		const clampedDay = Math.min(d.getDate(), maxDay);
		next = localDateKey(
			new Date(targetMonthDate.getFullYear(), targetMonthDate.getMonth(), clampedDay).getTime()
		);
	}
	return next > todayKey ? todayKey : next;
}

/** Formats a human-readable header label for a `day`, `week`, or `month` period. */
export function formatPeriodLabel(
	mode: ScreenTimeRangeMode,
	anchorDateKey: string,
	todayKey: string
): string {
	const d = parseDateKeyLocal(anchorDateKey);
	const t = parseDateKeyLocal(todayKey);
	if (!d || !t) return anchorDateKey;

	if (mode === 'day') {
		if (anchorDateKey === todayKey) return 'Today';
		if (anchorDateKey === shiftDateKey(todayKey, -1)) return 'Yesterday';
		const dow = SHORT_DAYS[d.getDay()] ?? '';
		const mon = SHORT_MONTHS[d.getMonth()] ?? '';
		const yearSuffix = d.getFullYear() !== t.getFullYear() ? `, ${d.getFullYear()}` : '';
		return `${dow}, ${mon} ${d.getDate()}${yearSuffix}`;
	}

	if (mode === 'week') {
		const startKey = startOfWeekKey(anchorDateKey);
		const endKey = shiftDateKey(startKey, 6);
		const s = parseDateKeyLocal(startKey)!;
		const e = parseDateKeyLocal(endKey)!;
		const sMon = SHORT_MONTHS[s.getMonth()] ?? '';
		const eMon = SHORT_MONTHS[e.getMonth()] ?? '';
		if (s.getMonth() === e.getMonth() && s.getFullYear() === e.getFullYear()) {
			const yearSuffix = s.getFullYear() !== t.getFullYear() ? `, ${s.getFullYear()}` : '';
			return `${sMon} ${s.getDate()} – ${e.getDate()}${yearSuffix}`;
		}
		if (s.getFullYear() === e.getFullYear()) {
			const yearSuffix = s.getFullYear() !== t.getFullYear() ? `, ${s.getFullYear()}` : '';
			return `${sMon} ${s.getDate()} – ${eMon} ${e.getDate()}${yearSuffix}`;
		}
		return `${sMon} ${s.getDate()}, ${s.getFullYear()} – ${eMon} ${e.getDate()}, ${e.getFullYear()}`;
	}

	const mon = LONG_MONTHS[d.getMonth()] ?? '';
	return `${mon} ${d.getFullYear()}`;
}

export interface BuildPeriodSummaryOptions {
	readonly activeTargetKey?: string | null;
	readonly liveSec?: number;
	readonly liveLongestFocusSeconds?: number;
	readonly nowMs?: number;
	readonly limits?: Readonly<Record<string, ScreenTimeLimitRule>>;
	readonly categoryOverrides?: Readonly<Record<string, ScreenTimeCategory>>;
}

/**
 * Pure aggregator over persisted `#daysByDate` for `'day' | 'week' | 'month'` views.
 * Zero extra storage needed; live elapsed time is added seamlessly whenever `todayKey` falls
 * within the requested range.
 */
export function buildPeriodSummary(
	daysByDate: Readonly<Record<string, ScreenTimeDailyRecord>>,
	mode: ScreenTimeRangeMode,
	rawAnchorDateKey: string,
	todayKey: string,
	opts?: BuildPeriodSummaryOptions
): ScreenTimePeriodSummary {
	const safeAnchor = parseDateKeyLocal(rawAnchorDateKey) ? rawAnchorDateKey : todayKey;
	const anchorDateKey = safeAnchor > todayKey ? todayKey : safeAnchor;

	let dateKeys: string[];
	if (mode === 'day') {
		dateKeys = [anchorDateKey];
	} else if (mode === 'week') {
		const startKey = startOfWeekKey(anchorDateKey);
		dateKeys = Array.from({ length: 7 }, (_, i) => shiftDateKey(startKey, i));
	} else {
		const d = parseDateKeyLocal(anchorDateKey)!;
		const count = daysInMonthLocal(d.getFullYear(), d.getMonth());
		const startKey = localDateKey(new Date(d.getFullYear(), d.getMonth(), 1).getTime());
		dateKeys = Array.from({ length: count }, (_, i) => shiftDateKey(startKey, i));
	}

	const startDateKey = dateKeys[0] ?? anchorDateKey;
	const endDateKey = dateKeys[dateKeys.length - 1] ?? anchorDateKey;
	const isCurrent =
		mode === 'day'
			? anchorDateKey >= todayKey
			: mode === 'week'
				? endDateKey >= todayKey
				: anchorDateKey.slice(0, 7) >= todayKey.slice(0, 7);

	const nowMs = opts?.nowMs ?? Date.now();
	const liveSec = Math.max(0, opts?.liveSec ?? 0);
	const activeKey = opts?.activeTargetKey ?? null;
	const limits = opts?.limits;
	const categoryOverrides = opts?.categoryOverrides;

	let totalSecondsRaw = 0;
	let switches = 0;
	let longestFocusRaw = 0;
	let activeDays = 0;
	const hourlyBuckets = Array.from({ length: 24 }, () => 0);

	type AggTarget = {
		key: string;
		kind: 'app' | 'site';
		label: string;
		appId: string;
		host?: string;
		category: ScreenTimeCategory;
		seconds: number;
		launches: number;
		iconName: string | null;
		iconPath: string | null;
		lastSeenMs: number;
	};
	const merged = new Map<string, AggTarget>();
	const bars: ScreenTimePeriodBar[] = [];

	for (let i = 0; i < dateKeys.length; i++) {
		const dateKey = dateKeys[i]!;
		const rec = daysByDate[dateKey];
		const isToday = dateKey === todayKey;
		const dayLive = isToday ? liveSec : 0;
		const dayTotal = (rec?.totalSeconds ?? 0) + dayLive;

		totalSecondsRaw += dayTotal;
		switches += rec?.switches ?? 0;
		const dayFocus = isToday
			? Math.max(rec?.longestFocusSeconds ?? 0, opts?.liveLongestFocusSeconds ?? 0)
			: (rec?.longestFocusSeconds ?? 0);
		if (dayFocus > longestFocusRaw) longestFocusRaw = dayFocus;
		if (dayTotal >= 60) activeDays += 1;

		if (rec?.hourlySeconds) {
			for (let h = 0; h < 24; h++) {
				hourlyBuckets[h] = (hourlyBuckets[h] ?? 0) + (rec.hourlySeconds[h] ?? 0);
			}
		}

		let topLabel: string | null = null;
		let topSec = 0;
		if (rec?.byTarget) {
			for (const item of Object.values(rec.byTarget)) {
				if (!item) continue;
				const itemSec = item.seconds + (isToday && activeKey === item.key ? dayLive : 0);
				if (itemSec <= 0) continue;
				if (itemSec > topSec) {
					topSec = itemSec;
					topLabel = item.label;
				}
				const existing = merged.get(item.key);
				if (!existing) {
					merged.set(item.key, {
						key: item.key,
						kind: item.kind,
						label: item.label,
						appId: item.appId,
						...(item.host ? { host: item.host } : {}),
						category: categoryOverrides?.[item.key] ?? item.category,
						seconds: itemSec,
						launches: item.launches,
						iconName: item.iconName ?? null,
						iconPath: item.iconPath ?? null,
						lastSeenMs: item.lastSeenMs ?? 0
					});
				} else {
					existing.seconds += itemSec;
					existing.launches += item.launches;
					const fallback = item.kind === 'app' ? humanizeAppLabel(item.appId) : '';
					const existingIsFallback = item.kind === 'app' && existing.label === fallback;
					const nextIsFallback = item.kind === 'app' && item.label === fallback;
					if (
						(existingIsFallback && !nextIsFallback) ||
						((item.lastSeenMs ?? 0) >= existing.lastSeenMs && (existingIsFallback || !nextIsFallback))
					) {
						existing.label = item.label;
						existing.lastSeenMs = Math.max(existing.lastSeenMs, item.lastSeenMs ?? 0);
					}
					existing.iconPath = item.iconPath ?? existing.iconPath;
					existing.iconName = item.iconName ?? existing.iconName;
				}
			}
		}

		if (mode === 'week' || mode === 'month') {
			const d = parseDateKeyLocal(dateKey)!;
			const dayNum = d.getDate();
			const shortDate = `${SHORT_MONTHS[d.getMonth()] ?? ''} ${dayNum}`;
			const topNote = topLabel ? ` · Top: ${topLabel}` : '';
			const barLabel =
				mode === 'week'
					? (SHORT_DAYS[d.getDay()] ?? String(dayNum))
					: dayNum === 1 ||
						  dayNum === 8 ||
						  dayNum === 15 ||
						  dayNum === 22 ||
						  dayNum === dateKeys.length
						? String(dayNum)
						: '';
			const roundedDay = Math.round(dayTotal);
			bars.push({
				index: i,
				label: barLabel,
				tooltip:
					roundedDay > 0
						? `${shortDate} · ${formatDurationCompact(roundedDay)}${topNote}`
						: `${shortDate} · No activity`,
				seconds: roundedDay,
				isCurrent: isToday,
				dateKey,
				topLabel
			});
		}
	}

	const totalSeconds = Math.round(totalSecondsRaw);
	const denom = Math.max(1, totalSecondsRaw);
	const entries: ScreenTimeUsageEntry[] = [];
	for (const item of merged.values()) {
		const roundedSec = Math.round(item.seconds);
		const rule = limits?.[item.key];
		const limitMinutes = rule && rule.limitMinutes > 0 ? rule.limitMinutes : null;
		const snoozedUntilMs = rule?.snoozedUntilMs ?? null;
		const limitSec = mode === 'day' && anchorDateKey === todayKey && limitMinutes !== null ? limitMinutes * 60 : null;
		const remainingSeconds =
			limitSec !== null ? Math.max(0, Math.round(limitSec - item.seconds)) : null;
		const isSnoozed = Boolean(snoozedUntilMs && snoozedUntilMs > nowMs);
		entries.push({
			key: item.key,
			kind: item.kind,
			label: item.label,
			appId: item.appId,
			...(item.host ? { host: item.host } : {}),
			category: categoryOverrides?.[item.key] ?? item.category,
			seconds: roundedSec,
			share: Math.max(0, Math.min(1, item.seconds / denom)),
			launches: item.launches,
			iconName: item.iconName,
			iconPath: item.iconPath,
			limitMinutes,
			snoozedUntilMs: isSnoozed ? snoozedUntilMs : null,
			remainingSeconds,
			overLimit: Boolean(limitSec !== null && item.seconds >= limitSec && !isSnoozed)
		});
	}
	entries.sort((a, b) => b.seconds - a.seconds);

	const hourlySeconds = hourlyBuckets.map((s) => Math.round(s));
	if (mode === 'day') {
		const currentHour = new Date(nowMs).getHours();
		const isViewingToday = anchorDateKey === todayKey;
		for (let h = 0; h < 24; h++) {
			const sec = Math.max(0, hourlySeconds[h] ?? 0);
			const hh = String(h).padStart(2, '0');
			bars.push({
				index: h,
				label: h === 0 || h === 6 || h === 12 || h === 18 || h === 23 ? hh : '',
				tooltip:
					sec > 0
						? `${hh}:00 – ${hh}:59 · ${formatDurationCompact(sec)}`
						: `${hh}:00 – ${hh}:59 · No activity`,
				seconds: sec,
				isCurrent: isViewingToday && h === currentHour
			});
		}
	}

	const averageSeconds =
		mode === 'day'
			? totalSeconds
			: activeDays > 0
				? Math.round(totalSeconds / activeDays)
				: 0;

	return {
		mode,
		anchorDateKey,
		startDateKey,
		endDateKey,
		label: formatPeriodLabel(mode, anchorDateKey, todayKey),
		isCurrent,
		totalSeconds,
		averageSeconds,
		activeDays,
		switches: Math.round(switches),
		longestFocusSeconds: Math.round(longestFocusRaw),
		hourlySeconds,
		entries,
		categories: buildCategoryBreakdown(entries, totalSeconds),
		bars
	};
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
