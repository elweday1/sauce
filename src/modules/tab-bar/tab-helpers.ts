import { apps, icons } from '#sys/desktop';
import type { ContextMenuItem, WmBusClient, WmColumnInfo, WmColumnTab } from '#ui';
import type { AudioContract, AudioStreamInfo } from './deps.types.ts';

export type ChromeEdge = 'top' | 'bottom';

export interface TabBarConfig {
	readonly enabled: boolean;
	readonly edge: ChromeEdge;
	readonly height: number;
	readonly gap: number;
	readonly hideWhenSingleTab: boolean;
	readonly showIcons: boolean;
	readonly showCloseButton: boolean;
	readonly showPreviews: boolean;
	readonly showColumnActions: boolean;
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

/** Normalizes module config with safe bounds for compositor chrome geometry. */
export function parseTabBarConfig(rawConfig: Record<string, unknown> | undefined): TabBarConfig {
	const cfg = rawConfig ?? {};
	const rawEdge = cfg.edge;
	const edge: ChromeEdge = rawEdge === 'bottom' ? 'bottom' : 'top';
	return {
		enabled: readBool(cfg, 'enabled', 'enabled', true),
		edge,
		height: readClampedInt(cfg, 'height', 'height', 34, 26, 44),
		gap: readClampedInt(cfg, 'gap', 'gap', 5, 0, 16),
		hideWhenSingleTab: readBool(cfg, 'hideWhenSingleTab', 'hide-when-single-tab', true),
		showIcons: readBool(cfg, 'showIcons', 'show-icons', true),
		showCloseButton: readBool(cfg, 'showCloseButton', 'show-close-button', true),
		showPreviews: readBool(cfg, 'showPreviews', 'show-previews', true),
		showColumnActions: readBool(cfg, 'showColumnActions', 'show-column-actions', true)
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

/** Resolves the best available icon for a tab using xdg-toplevel-icon, desktop entry, or Material fallback. */
export function resolveTabIcon(tab: WmColumnTab): ResolvedTabIcon {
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

function normAudioTok(raw: string | undefined): string {
	const clean = (raw || '').trim().replace(/\.desktop$/i, '').toLowerCase();
	if (!clean) return '';
	const last = clean.split('.').pop() ?? clean;
	return last.replace(/[-_](desktop|bin|wrapper)$/g, '');
}

function directAudioMatch(tab: WmColumnTab, st: AudioStreamInfo): boolean {
	const stApp = normAudioTok(st.appId);
	const stName = normAudioTok(st.name);
	const mediaLower = (st.mediaName || '').trim().toLowerCase();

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
		const titleLower = (tab.title || '').trim().toLowerCase();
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

	let fallback: AudioStreamInfo | null = null;
	for (const st of streams) {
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

	const bestPwa =
		pwaTabs.find((t) => MEDIA_PWA_RE.test(t.appId) || MEDIA_PWA_RE.test(t.title)) ??
		pwaTabs.find((t) => t.focused) ??
		pwaTabs[0];
	if (!bestPwa || bestPwa.id !== tab.id) return null;

	for (const st of streams) {
		const stApp = normAudioTok(st.appId);
		const stName = normAudioTok(st.name);
		if (!CHROMIUM_AUDIO_TOKENS.has(stApp) && !CHROMIUM_AUDIO_TOKENS.has(stName)) continue;

		const hasDirectBrowserTab = allTabs.some((candidate) => !isPwaTab(candidate) && directAudioMatch(candidate, st));
		if (hasDirectBrowserTab) continue;

		if (st.active && !st.muted) return st;
		if (!fallback) fallback = st;
	}
	return fallback;
}

/** Builds right-click / long-press actions for an individual window tab. */
export function buildTabMenuItems(
	wm: WmBusClient,
	col: WmColumnInfo,
	tab: WmColumnTab,
	tabIndex: number,
	audioStream: AudioStreamInfo | null,
	audio: AudioContract | null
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

	if (audioStream && audio) {
		items.push({
			id: 'mute-audio',
			label: audioStream.muted ? 'Unmute Tab Audio' : 'Mute Tab Audio',
			icon: audioStream.muted ? 'volume_up' : 'volume_off',
			action: () => void audio.toggleStreamMute(audioStream.id)
		});
	}

	items.push(
		{
			id: 'pin',
			label: tab.pinned ? 'Unpin Tab' : 'Pin Tab',
			icon: 'keep',
			checked: tab.pinned,
			action: () => void wm.toggleWindowTabPin(tab.id)
		},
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

/** Builds column-level actions for the right-edge column menu button. */
export function buildColumnMenuItems(wm: WmBusClient, col: WmColumnInfo): ContextMenuItem[] {
	const targetId = col.activeWindowId ?? col.tabs[0]?.id;
	const hasOtherClosable =
		targetId !== undefined && col.tabs.some((other) => other.id !== targetId && !other.pinned);
	return [
		{
			id: 'consume-right',
			label: 'Consume Window to Right',
			icon: 'add_box',
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.consumeWindowIntoColumn(targetId);
			}
		},
		{
			id: 'unstack',
			label: 'Unstack to Vertical Split',
			icon: 'view_agenda',
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.toggleColumnTabbedDisplay(targetId);
			}
		},
		{
			id: 'expel-all',
			label: 'Expel All Tabs to Columns',
			icon: 'view_column',
			disabled: targetId === undefined || col.tabs.length <= 1,
			action: () => {
				if (targetId !== undefined) void wm.expelAllTabs(targetId);
			}
		},
		{ id: 'sep-layout', label: '', separator: true },
		{
			id: 'cycle-width',
			label: 'Cycle Column Width',
			icon: 'aspect_ratio',
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.switchPresetColumnWidth(targetId);
			}
		},
		{
			id: 'max-col',
			label: 'Maximize / Restore Column',
			icon: 'open_in_full',
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.maximizeColumn(targetId);
			}
		},
		{
			id: 'move-col-left',
			label: 'Move Column Left',
			icon: 'arrow_back',
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.moveColumnLeft(targetId);
			}
		},
		{
			id: 'move-col-right',
			label: 'Move Column Right',
			icon: 'arrow_forward',
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.moveColumnRight(targetId);
			}
		},
		{ id: 'sep-col-state', label: '', separator: true },
		{
			id: 'lock-col',
			label: col.isTabLocked ? 'Unlock Column Stacking' : 'Lock Column Stacking',
			icon: col.isTabLocked ? 'lock_open' : 'lock',
			checked: col.isTabLocked,
			disabled: targetId === undefined,
			action: () => {
				if (targetId !== undefined) void wm.toggleColumnTabLock(targetId);
			}
		},
		{
			id: 'close-others',
			label: 'Close Other Tabs',
			icon: 'tab_close_right',
			danger: true,
			disabled: !hasOtherClosable,
			action: () => {
				if (targetId !== undefined) void wm.closeOtherTabs(targetId);
			}
		}
	];
}
