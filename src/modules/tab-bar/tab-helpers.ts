import { apps, icons } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import {
	collectWindowMenuItems,
	type ContextMenuItem,
	type WindowAudioDecoration,
	type WmBusClient,
	type WmColumnInfo,
	type WmColumnTab
} from '#ui';
import type { AudioContract, AudioStreamInfo } from './deps.types.ts';

export type ChromeMode = 'docked' | 'pill' | 'rail' | 'corner';
export type ChromeEdge = 'top' | 'bottom';
export type ChromeRailSide = 'left' | 'right';

export interface TabBarConfig {
	readonly enabled: boolean;
	readonly mode: ChromeMode;
	readonly edge: ChromeEdge;
	readonly railSide: ChromeRailSide;
	readonly railWidth: number;
	readonly height: number;
	readonly gap: number;
	readonly hideWhenSingleTab: boolean;
	readonly showIcons: boolean;
	readonly showCloseButton: boolean;
	readonly showPreviews: boolean;
}

export type ResolvedTabIcon =
	| { readonly kind: 'file'; readonly value: string }
	| { readonly kind: 'name'; readonly value: string }
	| { readonly kind: 'mat'; readonly value: string };

const TERMINAL_RE = /(?:kitty|foot|alacritty|wezterm|ghostty|konsole|gnome-terminal|tilix|xterm)/i;
const BROWSER_RE = /(?:firefox|chromium|chrome|brave|helium|zen|vivaldi|epiphany|librewolf)/i;
const EDITOR_RE = /(?:code|vscodium|neovide|zed|sublime|kate|helix|nvim)/i;

const TRAILING_APP_SUFFIX_RE =
	/\s+(?:-|—|–)\s+(?:Google Chrome|Mozilla Firefox|Chromium|Helium|Brave|Zen Browser)$/i;
const MEDIA_TITLE_PREFIX_RE = /^\(\d+\+?\)\s*/;
const MEDIA_TITLE_SUFFIX_RE =
	/\s+(?:-|—|–|\|)\s+(?:YouTube Music|YouTube|Google Chrome|Mozilla Firefox|Chromium|Helium|Brave|Zen Browser)$/i;

const CHROMIUM_AUDIO_TOKENS = new Set([
	'helium',
	'chromium',
	'chrome',
	'google-chrome',
	'brave',
	'vivaldi',
	'msedge',
	'edge',
	'opera'
]);
const PWA_APP_RE = /^(?:chrome|chromium|brave|helium|vivaldi|msedge)-/i;
const MEDIA_PWA_RE =
	/(music|youtube|spotify|soundcloud|twitch|netflix|vimeo|tidal|deezer|podcast|radio|plex|jellyfin)/i;

function readBool(cfg: Record<string, unknown>, camel: string, kebab: string, fallback: boolean): boolean {
	const raw = cfg[camel] ?? cfg[kebab];
	return typeof raw === 'boolean' ? raw : fallback;
}

function readClampedInt(
	cfg: Record<string, unknown>,
	camel: string,
	kebab: string,
	fallback: number,
	min: number,
	max: number
): number {
	const raw = cfg[camel] ?? cfg[kebab];
	const num = typeof raw === 'number' ? raw : Number(raw);
	if (!Number.isFinite(num)) return fallback;
	return Math.max(min, Math.min(max, Math.round(num)));
}

/** Normalizes module config with safe bounds for compositor container chrome geometry. */
export function parseTabBarConfig(rawConfig: Record<string, unknown> | undefined): TabBarConfig {
	const cfg = rawConfig ?? {};
	const rawMode = cfg.mode;
	const mode: ChromeMode =
		rawMode === 'pill' || rawMode === 'rail' || rawMode === 'corner' ? rawMode : 'docked';
	const rawEdge = cfg.edge;
	const edge: ChromeEdge = rawEdge === 'bottom' ? 'bottom' : 'top';
	const rawRailSide = cfg.railSide ?? cfg['rail-side'];
	const railSide: ChromeRailSide = rawRailSide === 'right' ? 'right' : 'left';
	return {
		enabled: readBool(cfg, 'enabled', 'enabled', true),
		mode,
		edge,
		railSide,
		railWidth: readClampedInt(cfg, 'railWidth', 'rail-width', 44, 40, 220),
		height: readClampedInt(cfg, 'height', 'height', 32, 26, 44),
		gap: readClampedInt(cfg, 'gap', 'gap', 0, 0, 16),
		hideWhenSingleTab: readBool(cfg, 'hideWhenSingleTab', 'hide-when-single-tab', true),
		showIcons: readBool(cfg, 'showIcons', 'show-icons', true),
		showCloseButton: readBool(cfg, 'showCloseButton', 'show-close-button', true),
		showPreviews: readBool(cfg, 'showPreviews', 'show-previews', true)
	};
}

function asFileOrThemeIcon(candidate: string | null | undefined): ResolvedTabIcon | null {
	if (!candidate) return null;
	const trimmed = candidate.trim();
	if (!trimmed) return null;
	if (trimmed.startsWith('file://')) {
		return { kind: 'file', value: trimmed.slice(7) };
	}
	if (trimmed.startsWith('/')) {
		return { kind: 'file', value: trimmed };
	}
	if (icons.exists(trimmed)) {
		return { kind: 'name', value: trimmed };
	}
	return null;
}

function findMatchingDesktopApp(appId: string) {
	if (!appId) return null;
	const exact = apps.find(appId);
	if (exact) return exact;
	const lower = appId.toLowerCase();
	if (lower !== appId) {
		const lowerHit = apps.find(lower);
		if (lowerHit) return lowerHit;
	}
	const lastSeg = appId.split('.').pop();
	if (lastSeg && lastSeg !== appId) {
		const segHit = apps.find(lastSeg) ?? apps.find(lastSeg.toLowerCase());
		if (segHit) return segHit;
	}
	return null;
}

function humanizeAppId(rawAppId: string): string {
	const stripped = rawAppId.trim().replace(/\.desktop$/i, '');
	if (!stripped) return 'Window';
	if (PWA_APP_RE.test(stripped)) {
		const withoutPrefix = stripped.replace(PWA_APP_RE, '').replace(/-(?:Default|Profile[_ ]?\d+)$/i, '');
		const cleanHost = withoutPrefix.replace(/__+$/, '').replace(/^www\./i, '');
		if (cleanHost) return cleanHost;
	}
	const tail = stripped.split('.').pop() || stripped;
	return tail
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part[0].toUpperCase() + part.slice(1))
		.join(' ');
}

/** Formats concise display title for tab pills while keeping full text for tooltips and previews. */
export function formatTabTitle(tab: WmColumnTab): string {
	const base = (tab.title || '').trim();
	if (!base) return formatTabSubtitle(tab);
	const stripped = base.replace(TRAILING_APP_SUFFIX_RE, '').trim();
	return stripped || base;
}

/** Returns friendly application name or cleaned host subtitle for a window tab. */
export function formatTabSubtitle(tab: WmColumnTab): string {
	const desktopApp = findMatchingDesktopApp(tab.appId);
	if (desktopApp?.name?.trim()) return desktopApp.name.trim();
	return humanizeAppId(tab.appId || '');
}

const TAB_ICON_CACHE = new Map<string, ResolvedTabIcon>();
const MAX_TAB_ICON_CACHE_ENTRIES = 128;

function resolveTabIconUncached(tab: WmColumnTab): ResolvedTabIcon {
	const direct = asFileOrThemeIcon(tab.iconName);
	if (direct) return direct;

	const desktopApp = findMatchingDesktopApp(tab.appId);
	if (desktopApp) {
		const pathIcon = asFileOrThemeIcon(desktopApp.iconPath);
		if (pathIcon) return pathIcon;
		const mainIcon = asFileOrThemeIcon(desktopApp.icon);
		if (mainIcon) return mainIcon;
		for (const candidate of desktopApp.iconNames ?? []) {
			const hit = asFileOrThemeIcon(candidate);
			if (hit) return hit;
		}
	}

	const rawId = tab.appId.trim();
	for (const candidate of [rawId, rawId.toLowerCase(), rawId.split('.').pop()?.toLowerCase() ?? '']) {
		const hit = asFileOrThemeIcon(candidate);
		if (hit) return hit;
	}

	if (TERMINAL_RE.test(rawId) || desktopApp?.terminal) {
		return { kind: 'mat', value: 'terminal' };
	}
	if (BROWSER_RE.test(rawId)) {
		return { kind: 'mat', value: 'language' };
	}
	if (EDITOR_RE.test(rawId)) {
		return { kind: 'mat', value: 'code' };
	}
	return { kind: 'mat', value: 'web_asset' };
}

/** Resolves the best available icon for a tab using xdg-toplevel-icon, desktop entry, or Material fallback. */
export function resolveTabIcon(tab: WmColumnTab): ResolvedTabIcon {
	const cacheKey = `${tab.iconName ?? ''}\0${tab.appId}`;
	const cached = TAB_ICON_CACHE.get(cacheKey);
	if (cached) return cached;

	const resolved = resolveTabIconUncached(tab);
	if (TAB_ICON_CACHE.size >= MAX_TAB_ICON_CACHE_ENTRIES) {
		const oldestKey = TAB_ICON_CACHE.keys().next().value;
		if (oldestKey !== undefined) TAB_ICON_CACHE.delete(oldestKey);
	}
	TAB_ICON_CACHE.set(cacheKey, resolved);
	return resolved;
}

function normAudioTok(raw: string | undefined): string {
	const clean = (raw || '').trim().replace(/\.desktop$/i, '').toLowerCase();
	if (!clean) return '';
	const last = clean.split('.').pop() ?? clean;
	return last.replace(/[-_](desktop|bin|wrapper)$/g, '');
}

function cleanMediaTitle(raw: string): string {
	return raw
		.trim()
		.replace(MEDIA_TITLE_PREFIX_RE, '')
		.replace(MEDIA_TITLE_SUFFIX_RE, '')
		.trim()
		.toLowerCase();
}

function directAudioMatch(tab: WmColumnTab, st: AudioStreamInfo): boolean {
	const stApp = normAudioTok(st.appId);
	const stName = normAudioTok(st.name);
	const mediaLower = cleanMediaTitle(st.mediaName || '');

	const tokens = new Set<string>();
	const desktopApp = findMatchingDesktopApp(tab.appId);
	for (const raw of [tab.appId, desktopApp?.id ?? '', desktopApp?.name ?? '', desktopApp?.executable ?? '']) {
		const tok = normAudioTok(raw);
		if (tok) tokens.add(tok);
	}
	if (tokens.has(stApp) || tokens.has(stName)) return true;

	const stAlnum = stName.replace(/[^a-z0-9]/g, '');
	if (stAlnum.length >= 3) {
		for (const tok of tokens) {
			const tokAlnum = tok.replace(/[^a-z0-9]/g, '');
			if (tokAlnum.length >= 3 && (stAlnum.includes(tokAlnum) || tokAlnum.includes(stAlnum))) {
				return true;
			}
		}
	}

	if (mediaLower.length >= 4) {
		const titleLower = cleanMediaTitle(tab.title || '');
		if (titleLower.length >= 4 && (titleLower.includes(mediaLower) || mediaLower.includes(titleLower))) {
			return true;
		}
	}
	return false;
}

/** Matches an active PipeWire playback stream to a specific tab (with Chromium PWA fallback). */
export function findTabAudioStream(
	tab: WmColumnTab,
	allTabs: readonly WmColumnTab[],
	audio: AudioContract | null
): AudioStreamInfo | null {
	const streams = audio?.streams;
	if (!streams || streams.length === 0) return null;

	const liveStreams = streams.filter((st) => st.active || st.muted);
	if (liveStreams.length === 0) return null;

	let fallback: AudioStreamInfo | null = null;
	for (const st of liveStreams) {
		if (directAudioMatch(tab, st)) {
			if (st.active && !st.muted) return st;
			if (!fallback) fallback = st;
		}
	}
	if (fallback) return fallback;

	const isPwaTab = (candidate: WmColumnTab): boolean => PWA_APP_RE.test(candidate.appId.trim());
	if (!isPwaTab(tab)) return null;

	const pwaTabs = allTabs.filter(isPwaTab);
	if (pwaTabs.length === 0) return null;

	const isMediaPwa = (t: WmColumnTab): boolean =>
		MEDIA_PWA_RE.test(t.appId) || MEDIA_PWA_RE.test(t.title);
	const bestPwa =
		pwaTabs.find((t) => t.focused && isMediaPwa(t)) ??
		pwaTabs.find((t) => t.focused) ??
		pwaTabs.find((t) => isMediaPwa(t)) ??
		pwaTabs[0];
	if (!bestPwa || bestPwa.id !== tab.id) return null;

	for (const st of liveStreams) {
		const stApp = normAudioTok(st.appId);
		const stName = normAudioTok(st.name);
		if (!CHROMIUM_AUDIO_TOKENS.has(stApp) && !CHROMIUM_AUDIO_TOKENS.has(stName)) continue;

		const hasDirectTab = allTabs.some(
			(candidate) => candidate.id !== tab.id && directAudioMatch(candidate, st)
		);
		if (hasDirectTab) continue;

		if (st.active && !st.muted) return st;
		if (!fallback) fallback = st;
	}
	return fallback;
}

const HEX_ACCENT_RE = /^#[0-9a-fA-F]{6}$/;

/** Validates strict 6-digit hex color strings for safe GTK4 accent rendering. */
export function isValidHexAccent(color: string | null | undefined): color is string {
	return typeof color === 'string' && HEX_ACCENT_RE.test(color);
}

/**
 * Filters out near-achromatic dark/white browser chrome `<meta name="theme-color">`
 * values (`#131313`, `#212121`, `#ffffff`, etc.) so only vivid brand accents tint active tabs.
 */
export function pickVisibleTabThemeAccent(color: string | null | undefined): string | null {
	if (!isValidHexAccent(color)) return null;
	const hex = color.slice(1).toLowerCase();
	const r = parseInt(hex.slice(0, 2), 16) / 255;
	const g = parseInt(hex.slice(2, 4), 16) / 255;
	const b = parseInt(hex.slice(4, 6), 16) / 255;
	const max = Math.max(r, g, b);
	const min = Math.min(r, g, b);
	const d = max - min;
	const l = (max + min) / 2;
	const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
	if (s < 0.14 || l < 0.08 || l > 0.94) return null;
	return `#${hex}`;
}

export interface TabAudioState {
	readonly muted: boolean;
	readonly audible: boolean;
	readonly source: 'decorator' | 'audio';
	readonly label?: string;
	readonly toggleMute?: () => void | Promise<void>;
}

/**
 * Resolves per-tab audio state, preferring exact window decorator audio metadata over
 * PipeWire stream heuristics and avoiding cross-window misattribution when `owned` is true.
 */
export function resolveDecoratedTabAudioState(
	decorAudio: WindowAudioDecoration | null | undefined,
	stream: AudioStreamInfo | null | undefined
): TabAudioState | null {
	if (decorAudio?.owned) {
		if (!decorAudio.audible && !decorAudio.muted) return null;
		return {
			muted: Boolean(decorAudio.muted),
			audible: Boolean(decorAudio.audible),
			source: 'decorator',
			label: decorAudio.label,
			toggleMute: decorAudio.toggleMute
		};
	}
	if (stream && (stream.active || stream.muted)) {
		return {
			muted: Boolean(stream.muted),
			audible: Boolean(stream.active),
			source: 'audio'
		};
	}
	return null;
}

/** Resolves a tab icon while filling missing/generic icons from a registered window decorator path. */
export function resolveEffectiveTabIcon(
	tab: WmColumnTab,
	decorIconPath?: string | null,
	fileExists: (path: string) => boolean = existsSync
): ResolvedTabIcon {
	const base = resolveTabIcon(tab);
	const decIcon = decorIconPath?.trim();
	if (decIcon && fileExists(decIcon) && (base.kind !== 'file' || !fileExists(base.value))) {
		return { kind: 'file', value: decIcon };
	}
	return base;
}

/** Builds right-click / long-press actions for an individual window tab. */
export function buildTabMenuItems(
	wm: WmBusClient,
	col: WmColumnInfo,
	tab: WmColumnTab,
	tabIndex: number,
	audioStream: AudioStreamInfo | null,
	audio: AudioContract | null,
	decorAudio?: WindowAudioDecoration | null
): ContextMenuItem[] {
	const hasOtherClosable = col.tabs.some((other) => other.id !== tab.id && !other.pinned);
	const items: ContextMenuItem[] = [
		{
			id: 'focus',
			label: 'Switch to Tab',
			icon: 'tab',
			disabled: tab.id === col.activeWindowId && col.isFocusedColumn,
			action: () => void wm.focusWindow(tab.id)
		}
	];

	if (!decorAudio?.owned && audioStream && audio) {
		items.push({
			id: 'mute-audio',
			label: audioStream.muted ? 'Unmute Tab Audio' : 'Mute Tab Audio',
			icon: audioStream.muted ? 'volume_up' : 'volume_off',
			action: () => void audio.toggleStreamMute(audioStream.id)
		});
	}

	items.push({
		id: 'pin',
		label: tab.pinned ? 'Unpin Tab' : 'Pin Tab',
		icon: 'keep',
		checked: tab.pinned,
		action: () => void wm.toggleWindowTabPin(tab.id)
	});

	const extraItems = collectWindowMenuItems({ id: tab.id, title: tab.title, appId: tab.appId });
	if (extraItems.length > 0) {
		items.push(...extraItems);
	}

	items.push(
		{ id: 'sep-move', label: '', separator: true },
		{
			id: 'move-left',
			label: 'Move Tab Left',
			icon: 'arrow_back',
			disabled: tabIndex <= 0,
			action: () => void wm.moveTabLeft(tab.id)
		},
		{
			id: 'move-right',
			label: 'Move Tab Right',
			icon: 'arrow_forward',
			disabled: tabIndex < 0 || tabIndex >= col.tabs.length - 1,
			action: () => void wm.moveTabRight(tab.id)
		},
		{
			id: 'expel',
			label: 'Expel to New Column',
			icon: 'open_in_new',
			disabled: col.tabs.length <= 1,
			action: () => void wm.expelWindow(tab.id)
		},
		{
			id: 'float',
			label: 'Float Window',
			icon: 'picture_in_picture_alt',
			action: () => void wm.toggleWindowFloating(tab.id)
		},
		{
			id: 'fullscreen',
			label: 'Fullscreen Window',
			icon: 'fullscreen',
			action: () => void wm.toggleWindowFullscreen(tab.id)
		},
		{ id: 'sep-col', label: '', separator: true },
		{
			id: 'unstack',
			label: 'Unstack to Vertical Split',
			icon: 'view_agenda',
			action: () => void wm.toggleColumnTabbedDisplay(tab.id)
		},
		{
			id: 'expel-all',
			label: 'Expel All Tabs',
			icon: 'view_column',
			disabled: col.tabs.length <= 1,
			action: () => void wm.expelAllTabs(tab.id)
		},
		{
			id: 'lock-col',
			label: col.isTabLocked ? 'Unlock Column Stacking' : 'Lock Column Stacking',
			icon: col.isTabLocked ? 'lock_open' : 'lock',
			checked: col.isTabLocked,
			action: () => void wm.toggleColumnTabLock(tab.id)
		},
		{ id: 'sep-close', label: '', separator: true },
		{
			id: 'close-others',
			label: 'Close Other Tabs',
			icon: 'tab_close_right',
			danger: true,
			disabled: !hasOtherClosable,
			action: () => void wm.closeOtherTabs(tab.id)
		},
		{
			id: 'close',
			label: 'Close Tab',
			icon: 'close',
			danger: true,
			disabled: tab.pinned,
			action: () => void wm.closeWindow(tab.id)
		}
	);

	return items;
}
