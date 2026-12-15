/**
 * Raycast / Vicinae Icon & Color Resolver (`src/modules/launcher/icons.ts`).
 *
 * Maps `@raycast/api` & `@vicinae/api` `Icon.*` enum identifiers, asset paths,
 * HTTP/data URLs, GTK icon theme names, and emoji glyphs into a normalized
 * render descriptor for `LauncherIcon.svelte`.
 */

import type { IRColor, IRIcon, IRImageMask } from './ir.ts';

export type ResolvedIconKind = 'material' | 'theme' | 'file' | 'url' | 'emoji';

export interface ResolvedIcon {
	readonly kind: ResolvedIconKind;
	readonly value: string;
	readonly mask: IRImageMask;
	readonly tintColor?: string;
}

const COLOR_MAP: Record<string, string> = {
	blue: '#3b82f6',
	green: '#22c55e',
	magenta: '#ec4899',
	orange: '#f97316',
	purple: '#a855f7',
	red: '#ef4444',
	yellow: '#eab308',
	primary: 'var(--shell-fg)',
	secondary: 'var(--shell-fg-muted)',
	'raycast-blue': '#3b82f6',
	'raycast-green': '#22c55e',
	'raycast-magenta': '#ec4899',
	'raycast-orange': '#f97316',
	'raycast-purple': '#a855f7',
	'raycast-red': '#ef4444',
	'raycast-yellow': '#eab308',
	'raycast-primary-text': 'var(--shell-fg)',
	'raycast-secondary-text': 'var(--shell-fg-muted)'
};

const RAYCAST_ICON_TO_MATERIAL: Record<string, string> = {
	// Search & Navigation
	magnifyingglass: 'search',
	'magnifying-glass': 'search',
	search: 'search',
	globe: 'public',
	'globe-01': 'public',
	compass: 'explore',
	link: 'link',
	'arrow-right': 'arrow_forward',
	arrowright: 'arrow_forward',
	'arrow-left': 'arrow_back',
	arrowleft: 'arrow_back',
	'arrow-up': 'arrow_upward',
	arrowup: 'arrow_upward',
	'arrow-down': 'arrow_downward',
	arrowdown: 'arrow_downward',
	'arrow-ne': 'open_in_new',
	arrowne: 'open_in_new',
	'arrow-clockwise': 'refresh',
	arrowclockwise: 'refresh',
	'rotate-clockwise': 'refresh',
	repeat: 'repeat',
	'chevron-right': 'chevron_right',
	chevronright: 'chevron_right',
	'chevron-left': 'chevron_left',
	chevronleft: 'chevron_left',
	'chevron-down': 'expand_more',
	chevrondown: 'expand_more',
	'chevron-up': 'expand_less',
	chevronup: 'expand_less',

	// Clipboard, Files & Actions
	clipboard: 'content_paste',
	copyclipboard: 'content_copy',
	'copy-clipboard': 'content_copy',
	copy: 'content_copy',
	document: 'description',
	blankdocument: 'description',
	'blank-document': 'description',
	folder: 'folder',
	finder: 'folder_open',
	download: 'download',
	upload: 'upload',
	trash: 'delete',
	'trash-can': 'delete',
	pencil: 'edit',
	edit: 'edit',
	plus: 'add',
	'plus-circle': 'add_circle',
	minus: 'remove',
	'minus-circle': 'remove_circle',
	checkmark: 'check',
	check: 'check',
	checkcircle: 'check_circle',
	'check-circle': 'check_circle',
	xmark: 'close',
	xmarkcircle: 'cancel',
	'xmark-circle': 'cancel',
	exclamationmark: 'warning',
	'exclamation-mark': 'warning',
	warning: 'warning',
	info: 'info',
	questionmark: 'help',
	'question-mark': 'help',

	// Security & Credentials (Bitwarden etc.)
	key: 'key',
	lock: 'lock',
	lockunlocked: 'lock_open',
	'lock-unlocked': 'lock_open',
	shield: 'shield',
	fingerprint: 'fingerprint',
	eye: 'visibility',
	eyedisabled: 'visibility_off',
	'eye-disabled': 'visibility_off',
	person: 'person',
	twopeople: 'group',
	'two-people': 'group',
	envelope: 'mail',
	at: 'alternate_email',

	// Windows, Desktop & System (Niri, AWWW, Shell)
	window: 'web_asset',
	appwindow: 'web_asset',
	'app-window': 'web_asset',
	appwindowlist: 'view_list',
	'app-window-list': 'view_list',
	appwindowgrid2x2: 'grid_view',
	appwindowgrid3x3: 'apps',
	'app-window-grid-3x3': 'apps',
	appwindowsidebarleft: 'dock_to_left',
	appwindowsidebarright: 'dock_to_right',
	desktop: 'desktop_windows',
	monitor: 'monitor',
	display: 'monitor',
	terminal: 'terminal',
	code: 'code',
	codeblock: 'code',
	'code-block': 'code',
	gear: 'settings',
	cog: 'settings',
	wrenchscrewdriver: 'build',
	hammer: 'build',
	plug: 'extension',
	bolt: 'bolt',
	power: 'power_settings_new',
	moon: 'dark_mode',
	sun: 'light_mode',
	stars: 'auto_awesome',
	sparkles: 'auto_awesome',
	wand: 'auto_fix_high',
	brush: 'palette',
	image: 'image',
	camera: 'photo_camera',
	video: 'videocam',
	filmstrip: 'movie',
	music: 'music_note',
	play: 'play_arrow',
	pause: 'pause',
	stop: 'stop',
	speakeron: 'volume_up',
	speakeroff: 'volume_off',
	wifi: 'wifi',
	network: 'lan',
	cloud: 'cloud',
	harddrive: 'hard_drive',
	memorychip: 'memory',
	cpu: 'memory',
	battery: 'battery_full',

	// Organization, Time & Text
	star: 'star',
	stardisabled: 'star_outline',
	heart: 'favorite',
	heartdisabled: 'favorite_border',
	bookmark: 'bookmark',
	book: 'menu_book',
	tag: 'label',
	pin: 'push_pin',
	pindisabled: 'push_pin',
	list: 'list',
	sidebar: 'view_sidebar',
	filter: 'filter_list',
	calendar: 'calendar_today',
	clock: 'schedule',
	stopwatch: 'timer',
	alarm: 'alarm',
	calculator: 'calculate',
	text: 'text_fields',
	paragraph: 'notes',
	speechbubble: 'chat_bubble',
	message: 'chat',
	bell: 'notifications',
	belldisabled: 'notifications_off',
	bug: 'bug_report',
	rocket: 'rocket_launch',
	command: 'keyboard_command_key',
	keyboard: 'keyboard',
	switch: 'toggle_on',
	circle: 'circle',
	dot: 'fiber_manual_record',
	ellipsis: 'more_horiz',
	tray: 'inbox',
	box: 'inventory_2',
	gift: 'redeem',
	emoji: 'mood',
	smiley: 'mood',
	snippets: 'content_cut',
	paperclip: 'attach_file',
	layers: 'layers',
	eyedropper: 'colorize',
	colorpicker: 'colorize',
	logout: 'logout',
	sleep: 'bedtime',
	restart: 'restart_alt'
};

export function resolveIRColor(color?: IRColor): string | undefined {
	if (!color) return undefined;
	if (typeof color !== 'string') return undefined;
	const key = color.trim().toLowerCase();
	if (key in COLOR_MAP) return COLOR_MAP[key];
	if (color.startsWith('#') || color.startsWith('rgb') || color.startsWith('hsl') || color.startsWith('oklch') || color.startsWith('var(')) {
		return color;
	}
	return undefined;
}

function isLikelyEmoji(str: string): boolean {
	if (!str || str.length > 12) return false;
	return /[\p{Extended_Pictographic}\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u.test(str);
}

function isLikelyAppThemeIcon(name: string): boolean {
	return /^(?:steam_icon|lutris|heroic)_/.test(name) || /_\d{3,}$/.test(name);
}

export function resolveIRIcon(
	icon: IRIcon | undefined,
	opts: {
		isDark?: boolean;
		assetDir?: string;
		fallbackMaterial?: string;
		hasThemeIcon?: (name: string) => boolean;
	} = {}
): ResolvedIcon {
	const fallback = opts.fallbackMaterial ?? 'apps';
	if (!icon) {
		return { kind: 'material', value: fallback, mask: 'none' };
	}

	let rawSource = '';
	let mask: IRImageMask = 'none';
	let tintColor: string | undefined;

	if (typeof icon === 'string') {
		rawSource = icon.trim();
	} else {
		mask = icon.mask ?? 'none';
		tintColor = resolveIRColor(icon.tintColor);
		const src = icon.source;
		if (typeof src === 'string') {
			rawSource = src.trim();
		} else if (src && typeof src === 'object') {
			rawSource = String((opts.isDark !== false ? src.dark : src.light) ?? src.dark ?? src.light ?? '').trim();
		}
		if (!rawSource && icon.fallback) {
			rawSource = icon.fallback.trim();
		}
	}

	if (!rawSource) {
		return { kind: 'material', value: fallback, mask, tintColor };
	}

	// Strip raycast-icon:// or vicinae:// prefixes if present
	if (rawSource.startsWith('raycast-icon://')) {
		rawSource = rawSource.slice('raycast-icon://'.length);
	} else if (rawSource.startsWith('builtin:')) {
		rawSource = rawSource.slice('builtin:'.length);
	}

	// File URI or absolute path
	if (rawSource.startsWith('file://')) {
		return { kind: 'file', value: rawSource.slice('file://'.length), mask, tintColor };
	}
	if (rawSource.startsWith('/')) {
		return { kind: 'file', value: rawSource, mask, tintColor };
	}

	// HTTP / data URL
	if (rawSource.startsWith('http://') || rawSource.startsWith('https://') || rawSource.startsWith('data:')) {
		return { kind: 'url', value: rawSource, mask, tintColor };
	}

	// Emoji glyph
	if (isLikelyEmoji(rawSource)) {
		return { kind: 'emoji', value: rawSource, mask, tintColor };
	}

	// Relative asset file inside an extension directory (e.g. "icon.png", "extension_icon.svg")
	if (/\.(png|jpg|jpeg|webp|svg|gif|ico)$/i.test(rawSource)) {
		if (opts.assetDir) {
			const cleanRel = rawSource.replace(/^\.?\//, '');
			return { kind: 'file', value: `${opts.assetDir}/${cleanRel}`, mask, tintColor };
		}
		return { kind: 'material', value: fallback, mask, tintColor };
	}

	// Raycast / Vicinae Icon enum lookup (normalized lowercase without punctuation)
	const lower = rawSource.toLowerCase();
	const compact = lower.replace(/[-_\s]/g, '');
	if (lower in RAYCAST_ICON_TO_MATERIAL) {
		return { kind: 'material', value: RAYCAST_ICON_TO_MATERIAL[lower], mask, tintColor };
	}
	if (compact in RAYCAST_ICON_TO_MATERIAL) {
		return { kind: 'material', value: RAYCAST_ICON_TO_MATERIAL[compact], mask, tintColor };
	}

	// Prefer real GTK icon theme entries (e.g. "steam_icon_2767030", "custom_app_icon")
	// and known app/game icon identifiers before assuming snake_case is a Material Symbol.
	if (opts.hasThemeIcon?.(rawSource)) {
		return { kind: 'theme', value: rawSource, mask, tintColor };
	}

	// Snake_case Material Symbol name directly (e.g. "content_paste", "web_asset")
	if (/^[a-z0-9_]+$/.test(rawSource) && rawSource.includes('_') && !isLikelyAppThemeIcon(rawSource)) {
		return { kind: 'material', value: rawSource, mask, tintColor };
	}

	// Otherwise treat as GTK icon theme name (with Material fallback handled by component)
	return { kind: 'theme', value: rawSource, mask, tintColor };
}
