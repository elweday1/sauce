/**
 * Layer-1 Host Reactive Settings Registry, 3-Level Android Material 3 Taxonomy, Typed Field DSL
 * & multi-signal fuzzy Settings Search Engine.
 *
 * Pure TypeScript — ZERO GTK imports, ZERO desktop module names, ZERO UI imports.
 * Distinguishes two setting sources cleanly:
 * - `owned.*` — Shell owns the truth; stored in `~/.config/shell/settings.json`, affected by
 *   profiles, reset-to-default, and export/import.
 * - `live.*`  — External system service owns the truth (BlueZ, NM, PipeWire, Niri, UPower);
 *   never written to `settings.json`, read & mutated directly on the live capability.
 *
 * Search ("100% findability"): every page, group, field, keyword, custom-pane `searchEntry`, and
 * the host-owned built-in Theme Studio / System pages are indexed and ranked by a multi-signal
 * scorer (exact / prefix / substring / acronym / subsequence fuzzy / Damerau-Levenshtein typo
 * tolerance / desktop synonym expansion).
 */

import type { ModuleContext, Unsubscribe } from './types.ts';

/** Android Material 3 category accent color token. */
export type SettingsCategoryColor =
	| 'blue'
	| 'violet'
	| 'teal'
	| 'amber'
	| 'green'
	| 'indigo'
	| 'slate';

/** Level-1 Category (sidebar section + color-coded Material 3 icon badge). */
export interface SettingsCategoryDef {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly color: SettingsCategoryColor;
	readonly order: number;
	/** Optional one-line explanation of the category's mental model. */
	readonly description?: string;
	/** Optional extra search terms (low-weight context for every page in the category). */
	readonly keywords?: readonly string[];
}

/** Level-2 Page (clickable sidebar item belonging to a category). */
export interface SettingsPageDef {
	readonly id: string;
	readonly category: string;
	readonly label: string;
	readonly description: string;
	readonly icon: string;
	readonly order: number;
	/** Extra search terms for this page (scored by `SettingsRegistry.search`). */
	readonly keywords?: readonly string[];
	/** Explicit "See also" page IDs surfaced by `SettingsRegistry.getRelatedPages`. */
	readonly relatedPages?: readonly string[];
}

/**
 * Canonical 3-level categories, ordered for a clear mental model:
 * how it looks → how the desktop behaves → what it connects to → the hardware → protection →
 * assistive tech → the shell itself. Category IDs are stable API (module declarations target them).
 */
export const DEFAULT_SETTINGS_CATEGORIES: readonly SettingsCategoryDef[] = [
	{
		id: 'look-and-feel',
		label: 'Appearance',
		icon: 'palette',
		color: 'violet',
		order: 10,
		description: 'Theme, colors, wallpaper, fonts, icons, and motion',
		keywords: ['look and feel', 'appearance', 'style', 'personalize', 'customize']
	},
	{
		id: 'workspace',
		label: 'Desktop & Shell',
		icon: 'space_dashboard',
		color: 'teal',
		order: 20,
		description: 'Bar, dock, launcher, workspaces, windows, and notifications',
		keywords: ['desktop', 'shell', 'workspace', 'windows']
	},
	{
		id: 'connectivity',
		label: 'Network & Bluetooth',
		icon: 'wifi',
		color: 'blue',
		order: 30,
		description: 'Wi-Fi, Ethernet, VPN, Bluetooth, and sharing',
		keywords: ['connectivity', 'network', 'wireless', 'connections']
	},
	{
		id: 'hardware',
		label: 'Displays, Audio & Power',
		icon: 'devices',
		color: 'amber',
		order: 40,
		description: 'Monitors, sound devices, input devices, battery, and power',
		keywords: ['hardware', 'devices', 'peripherals']
	},
	{
		id: 'security-privacy',
		label: 'Privacy & Lock Screen',
		icon: 'shield_lock',
		color: 'green',
		order: 50,
		description: 'Lock screen, authentication, permissions, and privacy indicators',
		keywords: ['security', 'privacy', 'lock screen', 'permissions']
	},
	{
		id: 'accessibility',
		label: 'Accessibility',
		icon: 'accessibility_new',
		color: 'indigo',
		order: 60,
		description: 'Vision, hearing, motion, and input assistance',
		keywords: ['accessibility', 'a11y', 'assistive']
	},
	{
		id: 'system',
		label: 'System & Modules',
		icon: 'settings',
		color: 'slate',
		order: 70,
		description: 'Profiles, modules, diagnostics, and device information',
		keywords: ['system', 'modules', 'about']
	}
] as const;

/** Stable host-owned built-in page IDs (rendered natively by the Settings window, not by modules). */
export const BUILTIN_SETTINGS_PAGE_IDS = {
	theme: 'look-and-feel/theme',
	modules: 'system/modules',
	about: 'system/about'
} as const;

/** Host-owned built-in pages ONLY. All desktop/module pages are self-registered by their owning modules. */
export const DEFAULT_SETTINGS_PAGES: readonly SettingsPageDef[] = [
	{
		id: BUILTIN_SETTINGS_PAGE_IDS.theme,
		category: 'look-and-feel',
		label: 'Theme & Style',
		description: 'Theme presets, dark/light polarity, surface material, typography, icons, cursors, and motion',
		icon: 'palette',
		order: 10,
		keywords: ['theme', 'theme studio', 'style', 'appearance', 'preset', 'dark mode', 'light mode'],
		relatedPages: ['accessibility/vision']
	},
	{
		id: BUILTIN_SETTINGS_PAGE_IDS.modules,
		category: 'system',
		label: 'Modules & Profiles',
		description: 'Switch config profiles, toggle modules, inspect isolation, and recover faults',
		icon: 'extension',
		order: 25,
		keywords: ['modules', 'profiles', 'plugins', 'extensions', 'quarantine', 'recover', 'isolation'],
		relatedPages: [BUILTIN_SETTINGS_PAGE_IDS.about]
	},
	{
		id: BUILTIN_SETTINGS_PAGE_IDS.about,
		category: 'system',
		label: 'About & Diagnostics',
		description: 'Device hardware, OS specs, runtime health, and live module dependency graph',
		icon: 'info',
		order: 30,
		keywords: ['about', 'diagnostics', 'hardware info', 'device info', 'system info', 'version', 'health'],
		relatedPages: [BUILTIN_SETTINGS_PAGE_IDS.modules]
	}
] as const;

/**
 * Static search index for host-owned built-in pages whose controls are rendered natively by the
 * Settings window (Theme Studio, Modules & Profiles, About & Diagnostics). Indexed by
 * `SettingsRegistry.search` even when no module contributes to these pages. Entries sharing an
 * `id` with a registered pane `searchEntry` on the same page are merged (never duplicated).
 */
export const BUILTIN_SETTINGS_SEARCH_ENTRIES: Readonly<
	Record<string, { readonly moduleId: string; readonly entries: readonly SettingsSearchEntry[] }>
> = {
	[BUILTIN_SETTINGS_PAGE_IDS.theme]: {
		moduleId: 'theme',
		entries: [
			{
				id: 'theme-preset',
				title: 'Theme Preset',
				description: 'Switch between the Glass, Paper, Ink, and Slate presets or save your own',
				keywords: ['preset', 'presets', 'theme', 'themes', 'glass', 'paper', 'ink', 'slate', 'style', 'save preset', 'custom theme']
			},
			{
				id: 'color-mode',
				title: 'Dark / Light Mode',
				description: 'Switch the palette between Dark and Light polarity',
				keywords: ['dark', 'light', 'dark mode', 'light mode', 'color mode', 'polarity', 'night mode']
			},
			{
				id: 'surface-finish',
				title: 'Surface Finish, Blur & Opacity',
				description: 'Glass, matte, tonal, or flat surfaces with backdrop blur and opacity',
				keywords: ['surface', 'finish', 'blur', 'background blur', 'opacity', 'transparency', 'translucent', 'glass', 'frosted', 'matte', 'tonal', 'flat']
			},
			{
				id: 'accent-color',
				title: 'Accent Color & Dynamic Wallpaper Palette',
				description: 'Static accent color or a dynamic OKLCH palette extracted from the wallpaper',
				keywords: ['accent', 'accent color', 'color', 'colour', 'primary', 'palette', 'palette scheme', 'dynamic color', 'wallpaper colors', 'oklch', 'matugen', 'scheme']
			},
			{
				id: 'geometry-controls',
				title: 'Corner Style, Radius, Borders & Controls',
				description: 'Corner geometry, border width, elevation, sliders, meters, tabs, and density',
				keywords: ['corner', 'corners', 'radius', 'corner radius', 'rounded', 'sharp', 'border', 'border width', 'stroke', 'elevation', 'shadow', 'slider', 'meter', 'tabs', 'density', 'compact']
			},
			{
				id: 'typography',
				title: 'Interface & Monospace Fonts',
				description: 'System UI typeface, monospace font, and base font size',
				keywords: ['font', 'fonts', 'typeface', 'typography', 'sans', 'monospace', 'font size', 'text size']
			},
			{
				id: 'icons-cursors',
				title: 'Icon Theme, Cursor Theme & Cursor Size',
				description: 'XDG icon pack, pointer cursor theme and size, and shell glyph style',
				keywords: ['icon', 'icons', 'icon theme', 'icon weight', 'icon fill', 'cursor', 'cursor theme', 'cursor size', 'pointer', 'mouse', 'xcursor', 'glyph']
			},
			{
				id: 'motion-feel',
				title: 'Motion Feel & Animation Speed',
				description: 'Spring physics (instant, snappy, smooth, bouncy) and global animation speed',
				keywords: ['motion', 'animation', 'animations', 'spring', 'speed', 'animation speed', 'bouncy', 'snappy', 'smooth', 'instant']
			},
			{
				id: 'popup-animation',
				title: 'Popup Shader Animation',
				description: 'Compositor open/close shader animation preset for popups and windows',
				keywords: ['popup', 'popups', 'popup animation', 'shader', 'animation', 'open animation', 'close animation', 'window animation']
			}
		]
	},
	[BUILTIN_SETTINGS_PAGE_IDS.modules]: {
		moduleId: 'settings',
		entries: [
			{
				id: 'profiles',
				title: 'Configuration Profiles',
				description: 'Switch between named owned-settings profiles',
				keywords: ['profile', 'profiles', 'switch profile', 'config', 'configuration']
			},
			{
				id: 'modules',
				title: 'Modules',
				description: 'Enable, disable, filter, and inspect shell modules',
				keywords: ['module', 'modules', 'plugin', 'plugins', 'extension', 'extensions', 'enable module', 'disable module', 'protected', 'isolated']
			},
			{
				id: 'fault-recovery',
				title: 'Fault Isolation & Recovery',
				description: 'Recover modules quarantined after a runtime fault',
				keywords: ['fault', 'faults', 'crash', 'crashed', 'quarantine', 'quarantined', 'recover', 'recovery', 'isolation', 'error']
			}
		]
	},
	[BUILTIN_SETTINGS_PAGE_IDS.about]: {
		moduleId: 'settings',
		entries: [
			{
				id: 'about-device',
				title: 'About This Device',
				description: 'Hardware and operating system identity',
				keywords: ['about', 'device', 'hardware', 'hardware info', 'cpu', 'processor', 'memory', 'ram', 'gpu', 'os', 'kernel', 'version', 'hostname', 'specs']
			},
			{
				id: 'diagnostics',
				title: 'Diagnostics & Runtime Health',
				description: 'Active modules, capabilities, session uptime, and quarantined modules',
				keywords: ['diagnostics', 'health', 'uptime', 'capabilities', 'status', 'runtime', 'stats']
			},
			{
				id: 'dependency-graph',
				title: 'Module Dependency Graph',
				description: 'Live graph of modules and the capabilities they provide and consume',
				keywords: ['graph', 'dependency', 'dependencies', 'capability graph']
			},
			{
				id: 'compositor-config',
				title: 'Compositor Config Health & Backups',
				description: 'Validate the compositor config and restore recent backups',
				keywords: ['compositor', 'config', 'backup', 'backups', 'restore', 'validate']
			}
		]
	}
};

export type SettingFieldKind =
	| 'toggle'
	| 'slider'
	| 'number'
	| 'select'
	| 'text'
	| 'color'
	| 'font'
	| 'path'
	| 'tags'
	| 'action';

export interface SelectOption<T extends string = string> {
	readonly value: T;
	readonly label: string;
	readonly description?: string;
	readonly icon?: string;
	readonly previewFont?: string;
	readonly disabled?: boolean;
}

export type DynamicSelectOptions<T extends string = string> =
	| readonly SelectOption<T>[]
	| ((ctx?: ModuleContext<any>) => readonly SelectOption<T>[]);

export interface SettingFieldBase<T = unknown> {
	readonly kind: SettingFieldKind;
	readonly source: 'owned' | 'live';
	/** Setting key within the owning module (e.g. `'height'` or `'theme.radius'`). */
	readonly key: string;
	readonly label: string;
	readonly description?: string;
	/** Optional dynamic subtitle overriding `description` when evaluated in live/settings UI. */
	readonly subtitle?: string | ((values: Record<string, unknown>, ctx?: ModuleContext<any>) => string);
	/** Optional secondary hint shown when disabled or as contextual guidance. */
	readonly hint?: string;
	readonly icon?: string;
	readonly keywords?: readonly string[];
	/** Optional target pages to also mirror this live control (e.g. `['accessibility/vision']`). */
	readonly alsoIn?: readonly string[];
	/** Hide from auto-rendered settings UI (still persisted & validated). */
	readonly hidden?: boolean;
	/** Power-user setting (UIs may collapse it behind an "Advanced" disclosure; ranks slightly lower in search). */
	readonly advanced?: boolean;
	/** Changing this setting only takes effect after restarting the shell / owning module. */
	readonly requiresRestart?: boolean;
	readonly defaultValue?: T;
	readonly min?: number;
	readonly max?: number;
	readonly step?: number;
	readonly unit?: string;
	readonly formatValue?: (value: number) => string;
	readonly placeholder?: string;
	readonly options?: readonly SelectOption<any>[];
	/** Optional dynamic options supplier for live select/font controls. */
	readonly getOptions?: (ctx?: ModuleContext<any>) => readonly SelectOption<any>[];
	/** Presentation override for `select` fields (`'auto'` defaults to segmented for <=4 items, combo for >4). */
	readonly presentation?: 'auto' | 'combo' | 'segmented';
	/** Explicit search toggle for combo rows. */
	readonly searchable?: boolean;
	readonly swatches?: readonly string[];
	readonly actionLabel?: string;
	/** Optional dynamic visibility predicate given current module setting values. */
	readonly visible?: (values: Record<string, unknown>, ctx?: ModuleContext<any>) => boolean;
	/** Optional dynamic disabled predicate. */
	readonly disabled?: (values: Record<string, unknown>, ctx?: ModuleContext<any>) => boolean;
	/** Optional custom runtime getter (required for `live` fields, optional override for `owned`). */
	readonly get?: (ctx: ModuleContext<any>) => T;
	/** Optional custom runtime setter (required for `live` fields, optional side-effect for `owned`). */
	readonly set?: (value: T, ctx: ModuleContext<any>) => void | Promise<void>;
	/** Action callback for `kind === 'action'`. */
	readonly onAction?: (ctx: ModuleContext<any>) => void | Promise<void>;
}

/** Static search entry for interactive controls inside a custom `presentation="settings"` pane. */
export interface SettingsSearchEntry {
	readonly id: string;
	readonly title: string;
	readonly description?: string;
	readonly keywords?: readonly string[];
}

/** Lazy Svelte component rendered inside a Settings page with `presentation="settings"`. */
export interface SettingsCustomPane {
	readonly id: string;
	readonly order?: number;
	readonly title?: string;
	/** Optional setting keys covered by this pane (suppresses duplicate auto-rendered rows). */
	readonly covers?: readonly string[];
	/** When true, renders without an outer card wrapper (for panes using native `adw-preferencesgroup`). */
	readonly seamless?: boolean;
	readonly searchEntries?: readonly SettingsSearchEntry[];
	readonly load: () => Promise<{ default: any } | any>;
}

/** Level-3 Group contributed by a module into a Level-2 Page. */
export interface SettingsGroupDef {
	readonly id: string;
	/** Target Level-2 page ID (e.g. `'workspace/bar'`, `'connectivity/wifi'`). */
	readonly page: string;
	readonly title: string;
	readonly description?: string;
	readonly order?: number;
	readonly fields: readonly SettingFieldBase<any>[];
}

/** Complete settings contribution declared by a module via `defineSettings(...)`. */
export interface ModuleSettingsContribution {
	readonly moduleId: string;
	/** Target default page ID for summary/deep-links. */
	readonly page?: string;
	readonly categories?: readonly SettingsCategoryDef[];
	readonly pages?: readonly SettingsPageDef[];
	readonly groups?: readonly SettingsGroupDef[];
	readonly panes?: readonly (SettingsCustomPane & { readonly page: string })[];
	/** Optional live summary shown under the page title in the Android Material 3 sidebar. */
	readonly pageSummary?: (ctx: ModuleContext<any>) => string | null;
}

type OwnedMeta<T, ExtraOmit extends keyof SettingFieldBase<T> = never> = Omit<
	SettingFieldBase<T>,
	'kind' | 'source' | 'key' | 'defaultValue' | ExtraOmit
>;

type LiveMeta<T, ExtraOmit extends keyof SettingFieldBase<T> = never> = Omit<
	SettingFieldBase<T>,
	'kind' | 'source' | 'key' | ExtraOmit
> & {
	get: (ctx: ModuleContext<any>) => T;
	set: (value: T, ctx: ModuleContext<any>) => void | Promise<void>;
};

function withDynamicOptions<T extends string>(
	base: Omit<SettingFieldBase<T>, 'options' | 'getOptions'>,
	options?: DynamicSelectOptions<T>
): SettingFieldBase<T> {
	if (typeof options === 'function') {
		const out = { ...base, getOptions: options } as Record<string, unknown>;
		Object.defineProperty(out, 'options', {
			enumerable: true,
			configurable: true,
			get(): readonly SelectOption<T>[] {
				try {
					return options();
				} catch {
					return [];
				}
			}
		});
		return out as unknown as SettingFieldBase<T>;
	}
	return options !== undefined ? { ...base, options } : base;
}

/** Typed builder helpers for `owned` (persisted in `settings.json`) and `live` (external service) fields. */
export const owned = {
	toggle(key: string, defaultValue: boolean, meta: OwnedMeta<boolean>): SettingFieldBase<boolean> {
		return { kind: 'toggle', source: 'owned', key, defaultValue, ...meta };
	},
	slider(
		key: string,
		defaultValue: number,
		meta: OwnedMeta<number> & { min: number; max: number; step?: number }
	): SettingFieldBase<number> {
		return { kind: 'slider', source: 'owned', key, defaultValue, ...meta };
	},
	number(key: string, defaultValue: number, meta: OwnedMeta<number>): SettingFieldBase<number> {
		return { kind: 'number', source: 'owned', key, defaultValue, ...meta };
	},
	select<T extends string>(
		key: string,
		defaultValue: T,
		options: readonly SelectOption<T>[],
		meta: OwnedMeta<T, 'options'>
	): SettingFieldBase<T> {
		return { kind: 'select', source: 'owned', key, defaultValue, options, ...meta };
	},
	text(key: string, defaultValue: string, meta: OwnedMeta<string>): SettingFieldBase<string> {
		return { kind: 'text', source: 'owned', key, defaultValue, ...meta };
	},
	color(key: string, defaultValue: string, meta: OwnedMeta<string>): SettingFieldBase<string> {
		return { kind: 'color', source: 'owned', key, defaultValue, ...meta };
	},
	font(key: string, defaultValue: string, meta: OwnedMeta<string>): SettingFieldBase<string> {
		return { kind: 'font', source: 'owned', key, defaultValue, ...meta };
	},
	path(key: string, defaultValue: string, meta: OwnedMeta<string>): SettingFieldBase<string> {
		return { kind: 'path', source: 'owned', key, defaultValue, ...meta };
	},
	tags(
		key: string,
		defaultValue: readonly string[],
		meta: OwnedMeta<readonly string[]>
	): SettingFieldBase<readonly string[]> {
		return { kind: 'tags', source: 'owned', key, defaultValue, ...meta };
	}
} as const;

export const live = {
	toggle(key: string, meta: LiveMeta<boolean>): SettingFieldBase<boolean> {
		return { kind: 'toggle', source: 'live', key, ...meta };
	},
	slider(
		key: string,
		meta: LiveMeta<number> & { min: number; max: number; step?: number }
	): SettingFieldBase<number> {
		return { kind: 'slider', source: 'live', key, ...meta };
	},
	select<T extends string>(
		key: string,
		options: DynamicSelectOptions<T>,
		meta: LiveMeta<T, 'options' | 'getOptions'>
	): SettingFieldBase<T> {
		return withDynamicOptions<T>({ kind: 'select', source: 'live', key, ...meta }, options);
	},
	text(key: string, meta: LiveMeta<string>): SettingFieldBase<string> {
		return { kind: 'text', source: 'live', key, ...meta };
	},
	color(key: string, meta: LiveMeta<string>): SettingFieldBase<string> {
		return { kind: 'color', source: 'live', key, ...meta };
	},
	font(
		key: string,
		meta: LiveMeta<string, 'options' | 'getOptions'> & {
			options?: DynamicSelectOptions<string>;
		}
	): SettingFieldBase<string> {
		const { options, ...rest } = meta;
		return withDynamicOptions<string>({ kind: 'font', source: 'live', key, ...rest }, options);
	},
	action(
		key: string,
		meta: Omit<SettingFieldBase<void>, 'kind' | 'source' | 'key'> & {
			actionLabel: string;
			onAction: (ctx: ModuleContext<any>) => void | Promise<void>;
		}
	): SettingFieldBase<void> {
		return { kind: 'action', source: 'live', key, ...meta };
	}
} as const;

/** Identity helper providing full type checking for module settings declarations. */
export function defineSettings(contribution: ModuleSettingsContribution): ModuleSettingsContribution {
	return contribution;
}

/* ────────────────────────────────────────────────────────────────────────────────────────────
 * Fuzzy Search Engine primitives (pure, exported for reuse by Launcher & tests)
 * ──────────────────────────────────────────────────────────────────────────────────────────── */

/**
 * Built-in desktop synonym / concept groups. Searching for any member also finds the others
 * (at a reduced weight), and `getRelatedPages` uses the same concepts for semantic pairing.
 * Multi-word members are matched as phrases.
 */
export const SETTINGS_SYNONYM_GROUPS: Readonly<Record<string, readonly string[]>> = {
	network: ['wifi', 'wi fi', 'wireless', 'internet', 'ssid', 'wlan', 'net', 'network', 'networks', 'hotspot', 'ethernet', 'vpn', 'connection'],
	bluetooth: ['bluetooth', 'bt', 'pair', 'pairing', 'bluez'],
	audio: ['sound', 'sounds', 'audio', 'volume', 'vol', 'speaker', 'speakers', 'mic', 'microphone', 'pipewire', 'pulseaudio', 'headphones', 'mute'],
	display: ['screen', 'display', 'displays', 'monitor', 'monitors', 'brightness', 'hz', 'refresh rate', 'resolution', 'dpi', 'scale', 'scaling', 'night light', 'nightlight', 'blue light', 'color temperature'],
	theme: ['theme', 'themes', 'dark', 'light', 'dark mode', 'light mode', 'appearance', 'style', 'preset', 'accent', 'color', 'colour', 'palette'],
	surface: ['glass', 'blur', 'opacity', 'transparency', 'transparent', 'translucent', 'frosted', 'acrylic'],
	shape: ['radius', 'corner', 'corners', 'rounded', 'roundness', 'border'],
	typography: ['font', 'fonts', 'typeface', 'typography', 'text size'],
	cursor: ['cursor', 'cursors', 'pointer', 'xcursor'],
	icons: ['icon', 'icons', 'icon theme', 'glyph', 'glyphs'],
	wallpaper: ['wallpaper', 'wallpapers', 'background', 'backdrop', 'bg'],
	power: 'lock|sleep|suspend|idle|timeout|power|battery|hibernate|shutdown|energy'.split('|'),
	lockscreen: 'lock|lock screen|lockscreen|screen lock|screen security|screensaver|screen saver|password|pin|login'.split('|'),
	battery: ['battery', 'charge', 'charging', 'upower', 'power saver', 'power profile'],
	panel: ['bar', 'panel', 'dock', 'taskbar', 'launcher', 'topbar', 'top bar', 'status bar', 'statusbar', 'tray', 'app menu'],
	notifications: ['notification', 'notifications', 'notif', 'notifs', 'dnd', 'do not disturb', 'alert', 'alerts', 'toast', 'toasts', 'otp', 'banner', 'banners'],
	accessibility: ['a11y', 'accessibility', 'vision', 'hearing', 'contrast', 'high contrast', 'motion', 'reduce motion', 'animation', 'animations', 'zoom', 'magnifier', 'screen reader', 'large text'],
	motion: ['motion', 'animation', 'animations', 'transition', 'transitions', 'spring', 'springs'],
	keyboard: ['keyboard', 'kb', 'keymap', 'keyboard layout', 'shortcut', 'shortcuts', 'hotkey', 'hotkeys', 'keybind', 'keybinding', 'keybindings'],
	input: ['mouse', 'touchpad', 'trackpad', 'scroll', 'scrolling', 'gesture', 'gestures', 'tap to click'],
	privacy: ['privacy', 'security', 'permission', 'permissions', 'camera', 'location', 'polkit', 'authentication'],
	storage: ['storage', 'disk', 'disks', 'drive', 'drives', 'mount', 'mounts', 'filesystem', 'partition'],
	modules: ['module', 'modules', 'plugin', 'plugins', 'extension', 'extensions', 'addon', 'addons', 'profile', 'profiles'],
	about: ['about', 'diagnostics', 'hardware info', 'device info', 'system info', 'specs', 'version', 'health', 'uptime']
};

/** Cross-concept pairs used by `getRelatedPages` for "smart" cross-category suggestions. */
export const SETTINGS_RELATED_CONCEPTS: readonly (readonly [string, string])[] = [
	['wallpaper', 'theme'],
	['theme', 'accessibility'],
	['surface', 'accessibility'],
	['motion', 'accessibility'],
	['typography', 'accessibility'],
	['display', 'power'],
	['display', 'accessibility'],
	['lockscreen', 'power'],
	['lockscreen', 'privacy'],
	['battery', 'display'],
	['bluetooth', 'audio'],
	['network', 'bluetooth'],
	['notifications', 'audio'],
	['panel', 'theme'],
	['keyboard', 'input'],
	['keyboard', 'accessibility'],
	['cursor', 'input'],
	['storage', 'about'],
	['modules', 'about']
];

const STOPWORDS = new Set([
	'the', 'a', 'an', 'of', 'to', 'for', 'and', 'my', 'in', 'on', 'off', 'how', 'change', 'set',
	'setting', 'settings', 'turn', 'make', 'i', 'me', 'is', 'where', 'can', 'with'
]);

/** Normalizes text for matching: splits camelCase/snake/kebab, strips diacritics & punctuation. */
export function normalizeSearchText(text: string): string {
	return String(text ?? '')
		.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
		.replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
		.normalize('NFKD')
		.replace(/[\u0300-\u036f]/g, '')
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, ' ')
		.trim();
}

/**
 * Restricted Damerau-Levenshtein (optimal string alignment) distance with an early-exit
 * `maxDistance` cutoff (returns `maxDistance + 1` once the bound is exceeded).
 */
export function damerauLevenshtein(a: string, b: string, maxDistance = Number.POSITIVE_INFINITY): number {
	if (a === b) return 0;
	const n = a.length;
	const m = b.length;
	if (Math.abs(n - m) > maxDistance) return maxDistance + 1;
	if (n === 0) return m;
	if (m === 0) return n;
	let prevPrev = new Array<number>(m + 1).fill(0);
	let prev = new Array<number>(m + 1);
	let cur = new Array<number>(m + 1);
	for (let j = 0; j <= m; j++) prev[j] = j;
	for (let i = 1; i <= n; i++) {
		cur[0] = i;
		let rowMin = cur[0];
		const ai = a.charCodeAt(i - 1);
		for (let j = 1; j <= m; j++) {
			const bj = b.charCodeAt(j - 1);
			const cost = ai === bj ? 0 : 1;
			let v = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + cost);
			if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
				v = Math.min(v, prevPrev[j - 2]! + 1);
			}
			cur[j] = v;
			if (v < rowMin) rowMin = v;
		}
		if (rowMin > maxDistance) return maxDistance + 1;
		const tmp = prevPrev;
		prevPrev = prev;
		prev = cur;
		cur = tmp;
	}
	return prev[m]!;
}

/** Maximum typo distance tolerated for a query term: 0 (<4 chars), 1 (4–6 chars), 2 (≥7 chars). */
export function maxTypoDistance(termLength: number): number {
	if (termLength >= 7) return 2;
	if (termLength >= 4) return 1;
	return 0;
}

/**
 * Subsequence fuzzy quality in `[0, 1]` of `term` against already-normalized `text`
 * (word-boundary, camelCase-boundary (via normalization) and consecutive-character bonuses,
 * gap penalties). Returns 0 when `term` is not a subsequence of `text`.
 */
export function subsequenceScore(term: string, text: string): number {
	const m = term.length;
	const n = text.length;
	if (m === 0 || m > n) return 0;
	const GAP = 0.15;
	const NEG = Number.NEGATIVE_INFINITY;
	let prev = new Float64Array(n).fill(NEG);
	let cur = new Float64Array(n).fill(NEG);
	const isStart = (j: number) => j === 0 || text.charCodeAt(j - 1) === 32;
	const c0 = term.charCodeAt(0);
	let any = false;
	for (let j = 0; j < n; j++) {
		if (text.charCodeAt(j) === c0) {
			prev[j] = 1 + (isStart(j) ? 4 : 0) - Math.min(j * 0.02, 1);
			any = true;
		}
	}
	if (!any) return 0;
	for (let i = 1; i < m; i++) {
		cur.fill(NEG);
		const ci = term.charCodeAt(i);
		let runMax = NEG; // max over k <= j-2 of prev[k] + GAP*k
		let found = false;
		for (let j = i; j < n; j++) {
			if (j - 2 >= 0) {
				const cand = prev[j - 2]! + GAP * (j - 2);
				if (cand > runMax) runMax = cand;
			}
			if (text.charCodeAt(j) !== ci) continue;
			const base = 1 + (isStart(j) ? 4 : 0);
			let best = NEG;
			if (prev[j - 1]! > NEG) best = prev[j - 1]! + base + 3;
			if (runMax > NEG) best = Math.max(best, runMax - GAP * (j - 1) + base);
			if (best > NEG) {
				cur[j] = best;
				found = true;
			}
		}
		if (!found) return 0;
		const tmp = prev;
		prev = cur;
		cur = tmp;
	}
	let best = NEG;
	for (let j = 0; j < n; j++) if (prev[j]! > best) best = prev[j]!;
	if (best === NEG) return 0;
	return Math.max(0, Math.min(1, best / (4 * m + 1)));
}

/** Which part of an indexed document a query term matched. */
export type SettingsMatchField = 'title' | 'keywords' | 'key' | 'group' | 'description' | 'context';

/** How a query term matched. */
export type SettingsMatchKind =
	| 'exact'
	| 'token'
	| 'phrase'
	| 'prefix'
	| 'acronym'
	| 'compact'
	| 'substring'
	| 'typo'
	| 'fuzzy'
	| 'synonym';

/** Per-term match explanation attached to every search hit. */
export interface SettingsSearchMatch {
	/** The (normalized) query term. */
	readonly term: string;
	readonly field: SettingsMatchField;
	readonly kind: SettingsMatchKind;
	/** The indexed token or phrase that satisfied the term (synonym target for `kind: 'synonym'`). */
	readonly matched: string;
	readonly score: number;
}

interface IndexedText {
	readonly field: SettingsMatchField;
	readonly weight: number;
	readonly primary: boolean;
	readonly norm: string;
	readonly padded: string;
	readonly compact: string;
	readonly tokens: readonly string[];
	readonly initials: string;
}

interface TermMatch {
	readonly score: number;
	readonly kind: SettingsMatchKind;
	readonly matched: string;
}

const FIELD_WEIGHTS: Readonly<Record<SettingsMatchField, number>> = {
	title: 1,
	keywords: 0.85,
	key: 0.7,
	group: 0.5,
	description: 0.45,
	context: 0.25
};

const SYNONYM_FACTOR = 0.6;

function indexText(field: SettingsMatchField, raw: string, primary = field !== 'context'): IndexedText | null {
	const norm = normalizeSearchText(raw);
	if (!norm) return null;
	const tokens = norm.split(' ');
	return {
		field,
		weight: FIELD_WEIGHTS[field],
		primary,
		norm,
		padded: ` ${norm} `,
		compact: tokens.join(''),
		tokens,
		initials: tokens.map((t) => t.charAt(0)).join('')
	};
}

/** Scores a single normalized query term against an indexed text (unweighted, 0 = no match). */
function matchTerm(term: string, text: IndexedText, allowLoose: boolean): TermMatch | null {
	if (text.norm === term) return { score: 100, kind: 'exact', matched: text.norm };
	const isPhrase = term.includes(' ');
	if (isPhrase) {
		const at = text.padded.indexOf(` ${term} `);
		if (at >= 0) return { score: 88 - Math.min(at, 20) * 0.2, kind: 'phrase', matched: term };
		const pre = text.padded.indexOf(` ${term}`);
		if (pre >= 0) return { score: 72 - Math.min(pre, 20) * 0.2, kind: 'prefix', matched: term };
		const compactTerm = term.replace(/ /g, '');
		if (compactTerm.length >= 4 && text.compact.includes(compactTerm)) {
			return { score: text.compact === compactTerm ? 88 : 58, kind: 'compact', matched: compactTerm };
		}
		return null;
	}

	let best: TermMatch | null = null;
	const consider = (m: TermMatch) => {
		if (!best || m.score > best.score) best = m;
	};
	const tokens = text.tokens;
	for (let i = 0; i < tokens.length; i++) {
		const tok = tokens[i]!;
		const posPenalty = Math.min(i, 5) * 2;
		if (tok === term) {
			consider({ score: 92 - posPenalty, kind: 'token', matched: tok });
			break;
		}
		if (tok.startsWith(term)) {
			consider({ score: 68 + 16 * (term.length / tok.length) - posPenalty, kind: 'prefix', matched: tok });
		} else if (allowLoose && term.length >= 3 && tok.includes(term)) {
			consider({ score: 42 - Math.min(i, 5), kind: 'substring', matched: tok });
		}
	}
	if (text.compact === term) {
		consider({ score: 90, kind: 'compact', matched: text.norm });
	}
	if (best && (best as TermMatch).score >= 80) return best;

	// Acronyms ("dnd" → "Do Not Disturb", "hc" → "High Contrast")
	if (term.length >= 2 && tokens.length >= term.length && text.initials.startsWith(term)) {
		consider({ score: 66, kind: 'acronym', matched: text.norm });
	}
	// Space-insensitive matches ("wifi" ↔ "Wi-Fi", "darkmode" ↔ "Dark Mode")
	if (term.length >= 4) {
		const at = text.compact.indexOf(term);
		if (at >= 0) consider({ score: at === 0 ? 62 : 46, kind: 'compact', matched: term });
	}
	if (!allowLoose) return best;

	// Damerau-Levenshtein typo tolerance against whole tokens and same-length token prefixes
	const maxD = maxTypoDistance(term.length);
	if (maxD > 0 && (!best || (best as TermMatch).score < 56)) {
		for (const tok of tokens) {
			if (tok.length < 3) continue;
			const d = damerauLevenshtein(term, tok, maxD);
			if (d <= maxD) {
				consider({ score: d === 1 ? 56 : 42, kind: 'typo', matched: tok });
				continue;
			}
			if (term.length >= 5 && tok.length > term.length) {
				const dp = damerauLevenshtein(term, tok.slice(0, term.length), maxD);
				if (dp <= maxD) consider({ score: dp === 1 ? 46 : 34, kind: 'typo', matched: tok });
			}
		}
	}
	// Subsequence fuzzy ("btpwr" → "Bluetooth Power", "nitlit" → "Night Light", "rmotion" → "Reduce Motion")
	if (term.length >= 3 && (!best || (best as TermMatch).score < 64)) {
		const q = subsequenceScore(term, text.norm);
		if (q >= 0.5) consider({ score: 20 + 44 * q, kind: 'fuzzy', matched: text.norm });
	}
	return best;
}

interface QueryTerm {
	readonly term: string;
	readonly optional: boolean;
	/** Synonym expansions (normalized, never including `term` itself). */
	readonly variants: readonly string[];
}

let synonymLookupCache: Map<string, Set<string>> | null = null;
let sortedPhraseMembersCache: readonly (readonly [string, Set<string>])[] | null = null;

/** member (normalized) → set of concept IDs containing it. */
function synonymLookup(): Map<string, Set<string>> {
	if (synonymLookupCache) return synonymLookupCache;
	const map = new Map<string, Set<string>>();
	for (const [concept, members] of Object.entries(SETTINGS_SYNONYM_GROUPS)) {
		for (const member of members) {
			const norm = normalizeSearchText(member);
			const set = map.get(norm) ?? new Set<string>();
			set.add(concept);
			map.set(norm, set);
		}
	}
	synonymLookupCache = map;
	return map;
}

function sortedMultiwordMembers(): readonly (readonly [string, Set<string>])[] {
	if (sortedPhraseMembersCache) return sortedPhraseMembersCache;
	sortedPhraseMembersCache = [...synonymLookup().entries()]
		.filter(([m]) => m.includes(' '))
		.sort((a, b) => b[0].length - a[0].length);
	return sortedPhraseMembersCache;
}

/** Returns concept IDs a normalized term belongs to (exact, prefix ≥4 chars, or tolerated typo ≥5 chars). */
function conceptsForTerm(term: string): Set<string> {
	const lookup = synonymLookup();
	const out = new Set<string>(lookup.get(term) ?? []);
	if (out.size > 0 || term.length < 4) return out;
	const maxD = maxTypoDistance(term.length);
	for (const [member, concepts] of lookup) {
		if (member.includes(' ')) continue;
		const prefixHit = member.length > term.length && member.startsWith(term);
		const typoHit = term.length >= 5 && member.length >= 5 && damerauLevenshtein(term, member, maxD) <= maxD;
		if (prefixHit || typoHit) for (const c of concepts) out.add(c);
	}
	return out;
}

/** Expands a normalized term into the members of every synonym group it belongs to. */
export function expandSearchSynonyms(rawTerm: string): string[] {
	const term = normalizeSearchText(rawTerm);
	if (!term) return [];
	const out = new Set<string>();
	for (const concept of conceptsForTerm(term)) {
		for (const member of SETTINGS_SYNONYM_GROUPS[concept] ?? []) {
			const norm = normalizeSearchText(member);
			if (norm && norm !== term) out.add(norm);
		}
	}
	return [...out];
}

/** Tokenizes a raw query into required/optional terms, collapsing known multi-word phrases. */
function parseQuery(rawQuery: string): QueryTerm[] {
	const norm = normalizeSearchText(rawQuery);
	if (!norm) return [];
	let words = norm.split(' ');
	const lookup = synonymLookup();
	const out: string[] = [];
	for (let i = 0; i < words.length; i++) {
		// Greedy phrase collapse: "do not disturb", "night light", "wi fi", "lock screen"
		let merged = false;
		for (let len = Math.min(3, words.length - i); len >= 2; len--) {
			const slice = words.slice(i, i + len);
			const phrase = slice.join(' ');
			const joined = slice.join('');
			if (lookup.has(phrase)) {
				out.push(phrase);
				i += len - 1;
				merged = true;
				break;
			}
			if (lookup.has(joined) && slice.every((w) => w.length <= 3)) {
				out.push(joined);
				i += len - 1;
				merged = true;
				break;
			}
		}
		if (!merged) out.push(words[i]!);
	}
	words = [...new Set(out)];
	const allStop = words.every((w) => STOPWORDS.has(w));
	return words.map((term) => ({
		term,
		optional: !allStop && STOPWORDS.has(term),
		variants: STOPWORDS.has(term) ? [] : expandSearchSynonyms(term)
	}));
}

/**
 * Standalone multi-signal fuzzy score of `query` against arbitrary `text` (0 = no match).
 * Useful for Launcher providers that want Settings-grade matching on plain strings.
 */
export function fuzzySearchScore(query: string, text: string, keywords: readonly string[] = []): number {
	const terms = parseQuery(query);
	if (terms.length === 0) return 0;
	const fields = [indexText('title', text), keywords.length ? indexText('keywords', keywords.join(' ')) : null].filter(
		(f): f is IndexedText => f !== null
	);
	const res = scoreDocument(terms, normalizeSearchText(query), fields);
	return res ? res.score : 0;
}

function scoreDocument(
	terms: readonly QueryTerm[],
	normQuery: string,
	fields: readonly IndexedText[]
): { score: number; matches: SettingsSearchMatch[] } | null {
	let total = 0;
	let anyPrimary = false;
	let titleTerms = 0;
	const matches: SettingsSearchMatch[] = [];
	for (const qt of terms) {
		let best: { score: number; field: IndexedText; m: TermMatch } | null = null;
		for (const f of fields) {
			const m = matchTerm(qt.term, f, true);
			if (m) {
				const s = m.score * f.weight;
				if (!best || s > best.score) best = { score: s, field: f, m };
			}
			for (const variant of qt.variants) {
				const vm = matchTerm(variant, f, false);
				if (!vm || vm.kind === 'acronym') continue;
				const s = vm.score * f.weight * SYNONYM_FACTOR;
				if (!best || s > best.score) {
					best = { score: s, field: f, m: { score: vm.score * SYNONYM_FACTOR, kind: 'synonym', matched: variant } };
				}
			}
		}
		if (!best) {
			if (qt.optional) continue;
			return null;
		}
		total += best.score;
		if (best.field.primary) anyPrimary = true;
		if (best.field.field === 'title') titleTerms++;
		matches.push({
			term: qt.term,
			field: best.field.field,
			kind: best.m.kind,
			matched: best.m.matched,
			score: Math.round(best.score * 10) / 10
		});
	}
	if (!anyPrimary || matches.length === 0) return null;

	// Whole-phrase bonuses on the title ("reduce motion" → "Reduce Motion")
	const title = fields.find((f) => f.field === 'title');
	if (title && normQuery) {
		if (title.norm === normQuery) total += 80;
		else if (title.norm.startsWith(normQuery)) total += 40;
		else if (title.padded.includes(` ${normQuery}`)) total += 25;
	}
	const required = terms.filter((t) => !t.optional).length;
	if (required > 1 && titleTerms >= required) total += 15;
	return { score: total, matches };
}

/* ──────────────────────────────────────────────────────────────────────────────────────────── */

export interface SettingsSearchHit {
	readonly pageId: string;
	readonly categoryId: string;
	readonly categoryLabel: string;
	readonly categoryColor: SettingsCategoryColor;
	readonly pageLabel: string;
	readonly pageIcon: string;
	readonly moduleId: string;
	readonly anchorKey?: string;
	readonly title: string;
	readonly description: string;
	readonly score: number;
	/** What kind of item matched: a whole page, a custom/built-in pane entry, or a setting field. */
	readonly kind?: 'page' | 'entry' | 'field';
	/** Per-term match explanations (field, match kind, matched token). */
	readonly matches?: readonly SettingsSearchMatch[];
	/** True when every term matched only via synonym, typo, or fuzzy signals. */
	readonly approximate?: boolean;
	readonly advanced?: boolean;
	readonly requiresRestart?: boolean;
}

export interface ResolvedSettingsPage {
	readonly page: SettingsPageDef;
	readonly category: SettingsCategoryDef;
	readonly panes: readonly (SettingsCustomPane & { readonly moduleId: string; readonly page: string })[];
	readonly groups: readonly (SettingsGroupDef & {
		readonly moduleId: string;
		readonly mirroredFrom?: string;
	})[];
	readonly summaryLoaders: readonly { readonly moduleId: string; readonly fn: (ctx: ModuleContext<any>) => string | null }[];
}

interface SearchDoc {
	readonly kind: 'page' | 'entry' | 'field';
	readonly page: SettingsPageDef;
	readonly category: SettingsCategoryDef;
	readonly moduleId: string;
	readonly anchorKey?: string;
	readonly title: string;
	readonly description: string;
	readonly fields: readonly IndexedText[];
	readonly advanced?: boolean;
	readonly requiresRestart?: boolean;
}

const APPROXIMATE_KINDS = new Set<SettingsMatchKind>(['synonym', 'typo', 'fuzzy']);

function compactFields(list: readonly (IndexedText | null)[]): IndexedText[] {
	return list.filter((f): f is IndexedText => f !== null);
}

/**
 * Host-owned registry collecting settings contributions from all active modules,
 * merging multi-module groups + `alsoIn` mirrors into the 3-level hierarchy,
 * and powering instant fuzzy search + related-page discovery for Settings UI and Launcher.
 */
export class SettingsRegistry {
	private readonly contributions = new Map<string, ModuleSettingsContribution>();
	private readonly listeners = new Set<() => void>();
	private searchIndex: SearchDoc[] | null = null;

	register(contribution: ModuleSettingsContribution): Unsubscribe {
		this.contributions.set(contribution.moduleId, contribution);
		this.notify();
		return () => {
			if (this.contributions.get(contribution.moduleId) === contribution) {
				this.contributions.delete(contribution.moduleId);
				this.notify();
			}
		};
	}

	unregister(moduleId: string): void {
		if (this.contributions.delete(moduleId)) {
			this.notify();
		}
	}

	subscribe(fn: () => void): Unsubscribe {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	private notify(): void {
		this.searchIndex = null;
		for (const fn of this.listeners) {
			try {
				fn();
			} catch {
				// ignore listener errors
			}
		}
	}

	getCategories(): SettingsCategoryDef[] {
		const map = new Map<string, SettingsCategoryDef>();
		for (const cat of DEFAULT_SETTINGS_CATEGORIES) map.set(cat.id, cat);
		for (const contrib of this.contributions.values()) {
			for (const cat of contrib.categories ?? []) map.set(cat.id, cat);
		}
		return [...map.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
	}

	getPagesMap(): Map<string, SettingsPageDef> {
		const map = new Map<string, SettingsPageDef>();
		const put = (page: SettingsPageDef) => {
			const prev = map.get(page.id);
			if (!prev) {
				map.set(page.id, page);
				return;
			}
			const keywords =
				prev.keywords?.length || page.keywords?.length
					? [...new Set([...(prev.keywords ?? []), ...(page.keywords ?? [])])]
					: undefined;
			const relatedPages =
				prev.relatedPages?.length || page.relatedPages?.length
					? [...new Set([...(prev.relatedPages ?? []), ...(page.relatedPages ?? [])])]
					: undefined;
			map.set(page.id, {
				...prev,
				...page,
				description: page.description || prev.description,
				...(keywords ? { keywords } : {}),
				...(relatedPages ? { relatedPages } : {})
			});
		};
		for (const page of DEFAULT_SETTINGS_PAGES) put(page);
		for (const contrib of this.contributions.values()) {
			for (const page of contrib.pages ?? []) put(page);
		}
		return map;
	}

	/** Returns all non-empty pages grouped under their categories, sorted deterministically. */
	getResolvedPages(): ResolvedSettingsPage[] {
		const cats = new Map(this.getCategories().map((c) => [c.id, c]));
		const pages = this.getPagesMap();
		const panesByPage = new Map<string, Array<SettingsCustomPane & { moduleId: string; page: string }>>();
		const groupsByPage = new Map<string, Array<SettingsGroupDef & { moduleId: string; mirroredFrom?: string }>>();
		const summariesByPage = new Map<string, Array<{ moduleId: string; fn: (ctx: ModuleContext<any>) => string | null }>>();

		for (const contrib of this.contributions.values()) {
			if (contrib.page && contrib.pageSummary) {
				const arr = summariesByPage.get(contrib.page) ?? [];
				arr.push({ moduleId: contrib.moduleId, fn: contrib.pageSummary });
				summariesByPage.set(contrib.page, arr);
			}
			for (const pane of contrib.panes ?? []) {
				const arr = panesByPage.get(pane.page) ?? [];
				arr.push({ ...pane, moduleId: contrib.moduleId });
				panesByPage.set(pane.page, arr);
			}
			for (const group of contrib.groups ?? []) {
				const visibleFields = group.fields.filter((f) => !f.hidden);
				if (visibleFields.length > 0) {
					const arr = groupsByPage.get(group.page) ?? [];
					arr.push({ ...group, fields: visibleFields, moduleId: contrib.moduleId });
					groupsByPage.set(group.page, arr);
				}
				// Mirror `alsoIn` fields cleanly into secondary pages with zero state duplication
				const mirrorBuckets = new Map<string, SettingFieldBase<any>[]>();
				for (const field of visibleFields) {
					for (const targetPage of field.alsoIn ?? []) {
						if (targetPage === group.page) continue;
						const list = mirrorBuckets.get(targetPage) ?? [];
						list.push(field);
						mirrorBuckets.set(targetPage, list);
					}
				}
				for (const [targetPage, mirroredFields] of mirrorBuckets) {
					const arr = groupsByPage.get(targetPage) ?? [];
					arr.push({
						id: `${group.id}__mirror__${contrib.moduleId}`,
						page: targetPage,
						title: group.title,
						description: group.description,
						order: (group.order ?? 50) + 100,
						fields: mirroredFields,
						moduleId: contrib.moduleId,
						mirroredFrom: group.page
					});
					groupsByPage.set(targetPage, arr);
				}
			}
		}

		// Auto-synthesize fallback page metadata for any `category/slug` targeted by a module
		// that did not explicitly declare a `pages` entry (zero hardcoded module pages in host).
		const referencedPageIds = new Set<string>([...panesByPage.keys(), ...groupsByPage.keys()]);
		for (const pageId of referencedPageIds) {
			if (pages.has(pageId)) continue;
			const slashIdx = pageId.indexOf('/');
			const catId = slashIdx > 0 ? pageId.slice(0, slashIdx) : 'system';
			const slug = slashIdx > 0 ? pageId.slice(slashIdx + 1) : pageId;
			const cat = cats.get(catId) ?? DEFAULT_SETTINGS_CATEGORIES[DEFAULT_SETTINGS_CATEGORIES.length - 1]!;
			const label = slug
				.split(/[-_]+/)
				.filter(Boolean)
				.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
				.join(' ');
			pages.set(pageId, {
				id: pageId,
				category: cat.id,
				label: label || pageId,
				description: '',
				icon: cat.icon,
				order: 90
			});
		}

		const resolved: ResolvedSettingsPage[] = [];
		for (const page of pages.values()) {
			const pagePanes = (panesByPage.get(page.id) ?? []).sort((a, b) => (a.order ?? 10) - (b.order ?? 10));
			const pageGroups = (groupsByPage.get(page.id) ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
			if (pagePanes.length === 0 && pageGroups.length === 0) continue;
			const category = cats.get(page.category) ?? DEFAULT_SETTINGS_CATEGORIES[DEFAULT_SETTINGS_CATEGORIES.length - 1]!;
			resolved.push({
				page,
				category,
				panes: pagePanes,
				groups: pageGroups,
				summaryLoaders: summariesByPage.get(page.id) ?? []
			});
		}

		return resolved.sort(
			(a, b) =>
				a.category.order - b.category.order ||
				a.page.order - b.page.order ||
				a.page.label.localeCompare(b.page.label)
		);
	}

	/**
	 * Every navigable page: all non-empty resolved pages plus the host-owned built-in pages
	 * (Theme Studio, Modules & Profiles, About & Diagnostics), which the Settings window always
	 * renders natively even when no module contributes to them.
	 */
	getNavigablePages(): ResolvedSettingsPage[] {
		const resolved = this.getResolvedPages();
		const seen = new Set(resolved.map((rp) => rp.page.id));
		const cats = new Map(this.getCategories().map((c) => [c.id, c]));
		const pages = this.getPagesMap();
		for (const pageId of Object.values(BUILTIN_SETTINGS_PAGE_IDS)) {
			if (seen.has(pageId)) continue;
			const page = pages.get(pageId);
			const category = page ? cats.get(page.category) : undefined;
			if (!page || !category) continue;
			resolved.push({ page, category, panes: [], groups: [], summaryLoaders: [] });
		}
		return resolved.sort(
			(a, b) =>
				a.category.order - b.category.order ||
				a.page.order - b.page.order ||
				a.page.label.localeCompare(b.page.label)
		);
	}

	private buildSearchIndex(): SearchDoc[] {
		if (this.searchIndex) return this.searchIndex;
		const docs: SearchDoc[] = [];
		for (const rp of this.getNavigablePages()) {
			const { page, category } = rp;
			const slug = page.id.includes('/') ? page.id.slice(page.id.indexOf('/') + 1) : page.id;
			const categoryRaw = [category.id, category.label, ...(category.keywords ?? [])].join(' ');
			// Category context can match whole pages (e.g. searching "a11y" or "network"),
			// but stays secondary on individual entries/fields so it never floods results.
			const pageCategoryContext = indexText('context', categoryRaw, true);
			const itemCategoryContext = indexText('context', categoryRaw, false);
			const pageContext = indexText('context', page.label, false);

			docs.push({
				kind: 'page',
				page,
				category,
				moduleId: rp.panes[0]?.moduleId ?? rp.groups[0]?.moduleId ?? BUILTIN_SETTINGS_SEARCH_ENTRIES[page.id]?.moduleId ?? 'settings',
				title: page.label,
				description: page.description,
				fields: compactFields([
					indexText('title', page.label),
					indexText('keywords', [slug, ...(page.keywords ?? [])].join(' ')),
					indexText('description', page.description),
					pageCategoryContext
				])
			});

			// Built-in entries merged with pane searchEntries by `id` (no duplicate hits)
			const entries = new Map<string, { moduleId: string; entry: SettingsSearchEntry; paneTitle?: string }>();
			const builtin = BUILTIN_SETTINGS_SEARCH_ENTRIES[page.id];
			for (const entry of builtin?.entries ?? []) entries.set(entry.id, { moduleId: builtin!.moduleId, entry });
			for (const pane of rp.panes) {
				for (const entry of pane.searchEntries ?? []) {
					const existing = entries.get(entry.id);
					if (existing) {
						entries.set(entry.id, {
							moduleId: pane.moduleId,
							paneTitle: pane.title,
							entry: {
								id: entry.id,
								title: entry.title || existing.entry.title,
								description: entry.description ?? existing.entry.description,
								keywords: [...new Set([...(existing.entry.keywords ?? []), ...(entry.keywords ?? [])])]
							}
						});
					} else {
						entries.set(entry.id, { moduleId: pane.moduleId, entry, paneTitle: pane.title });
					}
				}
			}
			for (const { moduleId, entry, paneTitle } of entries.values()) {
				docs.push({
					kind: 'entry',
					page,
					category,
					moduleId,
					anchorKey: entry.id,
					title: entry.title,
					description: entry.description ?? `${category.label} › ${page.label}`,
					fields: compactFields([
						indexText('title', entry.title),
						indexText('keywords', (entry.keywords ?? []).join(' ')),
						indexText('description', entry.description ?? ''),
						paneTitle && paneTitle !== page.label ? indexText('group', paneTitle) : null,
						pageContext,
						itemCategoryContext
					])
				});
			}

			for (const group of rp.groups) {
				if (group.mirroredFrom) continue; // avoid duplicate search hits for `alsoIn` mirrors
				const groupText = indexText('group', group.title);
				for (const field of group.fields) {
					docs.push({
						kind: 'field',
						page,
						category,
						moduleId: group.moduleId,
						anchorKey: `${group.moduleId}.${field.key}`,
						title: field.label,
						description: field.description ?? `${category.label} › ${page.label}`,
						advanced: field.advanced,
						requiresRestart: field.requiresRestart,
						fields: compactFields([
							indexText('title', field.label),
							indexText(
								'keywords',
								[...(field.keywords ?? []), ...(field.options ?? []).map((o) => o.label)].join(' ')
							),
							indexText('key', field.key),
							indexText('description', field.description ?? ''),
							groupText,
							pageContext,
							itemCategoryContext
						])
					});
				}
			}
		}
		this.searchIndex = docs;
		return docs;
	}

	/**
	 * Multi-signal fuzzy search across every page, group, field, keyword, custom-pane searchEntry,
	 * and the built-in Theme Studio / System indexes. Ranks exact > prefix > acronym > substring >
	 * typo > subsequence > synonym matches, weighted by where they matched (title > keywords > key
	 * > group > description > context).
	 */
	search(rawQuery: string, limit = 24): SettingsSearchHit[] {
		const normQuery = normalizeSearchText(rawQuery);
		if (!normQuery) return [];
		const terms = parseQuery(rawQuery);
		if (terms.length === 0) return [];
		const scoredQuery = terms.map((t) => t.term).join(' ');

		const hits: SettingsSearchHit[] = [];
		const seen = new Set<string>();
		for (const doc of this.buildSearchIndex()) {
			const res = scoreDocument(terms, scoredQuery, doc.fields);
			if (!res) continue;
			const dedupeKey = `${doc.page.id}::${doc.anchorKey ?? '#page'}`;
			if (seen.has(dedupeKey)) continue;
			seen.add(dedupeKey);
			let score = res.score + (doc.kind === 'page' ? 5 : 0);
			if (doc.advanced) score *= 0.92;
			hits.push({
				pageId: doc.page.id,
				categoryId: doc.category.id,
				categoryLabel: doc.category.label,
				categoryColor: doc.category.color,
				pageLabel: doc.page.label,
				pageIcon: doc.page.icon,
				moduleId: doc.moduleId,
				...(doc.anchorKey !== undefined ? { anchorKey: doc.anchorKey } : {}),
				title: doc.title,
				description: doc.description,
				score: Math.round(score * 10) / 10,
				kind: doc.kind,
				matches: res.matches,
				approximate: res.matches.every((m) => APPROXIMATE_KINDS.has(m.kind)),
				...(doc.advanced ? { advanced: true } : {}),
				...(doc.requiresRestart ? { requiresRestart: true } : {})
			});
		}
		if (hits.length === 0) return hits;
		hits.sort(
			(a, b) =>
				b.score - a.score ||
				(a.kind === 'page' ? 0 : 1) - (b.kind === 'page' ? 0 : 1) ||
				a.title.localeCompare(b.title)
		);
		// Relative relevance cutoff keeps weak synonym/fuzzy noise out once strong hits exist
		const floor = hits[0]!.score * 0.12;
		return hits.filter((h) => h.score >= floor).slice(0, Math.max(0, limit));
	}

	/** Concept IDs (see `SETTINGS_SYNONYM_GROUPS`) describing a page, derived from its slug, label, and keywords. */
	private pageConcepts(page: SettingsPageDef, category: SettingsCategoryDef): Set<string> {
		const slug = page.id.includes('/') ? page.id.slice(page.id.indexOf('/') + 1) : page.id;
		const text = indexText('keywords', [slug, page.label, ...(page.keywords ?? [])].join(' '));
		const out = new Set<string>();
		if (category.id === 'accessibility') out.add('accessibility');
		if (!text) return out;
		const lookup = synonymLookup();
		let remaining = text.padded;
		for (const [phrase, concepts] of sortedMultiwordMembers()) {
			const needle = ` ${phrase} `;
			if (remaining.includes(needle)) {
				for (const c of concepts) out.add(c);
				remaining = remaining.split(needle).join(' ');
			}
		}
		for (const tok of remaining.trim().split(' ').filter(Boolean)) {
			const concepts = lookup.get(tok);
			if (concepts) for (const c of concepts) out.add(c);
		}
		if (out.size === 0) {
			const catConcepts = lookup.get(normalizeSearchText(category.id));
			if (catConcepts) for (const c of catConcepts) out.add(c);
		}
		return out;
	}

	/**
	 * "See also" suggestions for a page, combining (highest weight first):
	 * 1. explicit `relatedPages` declared on the page, 2. `alsoIn` mirror targets & sources,
	 * 3. pages that list this page in their own `relatedPages`, 4. smart cross-category semantic
	 * pairs (e.g. Wallpaper ↔ Theme, Display ↔ Power, Bluetooth ↔ Sound, Lock Screen ↔ Power).
	 * Only navigable pages are returned; never the page itself.
	 */
	getRelatedPages(pageId: string, limit = 6): ResolvedSettingsPage[] {
		const all = this.getNavigablePages();
		const byId = new Map(all.map((rp) => [rp.page.id, rp]));
		const self = byId.get(pageId) ?? null;
		const selfPage = self?.page ?? this.getPagesMap().get(pageId) ?? null;
		const scores = new Map<string, number>();
		const bump = (id: string, score: number) => {
			if (id === pageId || !byId.has(id)) return;
			scores.set(id, (scores.get(id) ?? 0) + score);
		};

		(selfPage?.relatedPages ?? []).forEach((id, i) => bump(id, 100 - i));

		if (self) {
			for (const group of self.groups) {
				if (group.mirroredFrom) bump(group.mirroredFrom, 80);
				else for (const field of group.fields) for (const target of field.alsoIn ?? []) bump(target, 80);
			}
		}
		for (const rp of all) {
			if (rp.page.id === pageId) continue;
			if ((rp.page.relatedPages ?? []).includes(pageId)) bump(rp.page.id, 60);
			if (!self) {
				for (const group of rp.groups) {
					if (group.mirroredFrom === pageId) bump(rp.page.id, 80);
					else if (group.fields.some((f) => (f.alsoIn ?? []).includes(pageId))) bump(rp.page.id, 80);
				}
			}
		}

		const selfCategory = self?.category ?? (selfPage ? this.getCategories().find((c) => c.id === selfPage.category) : undefined);
		if (selfPage && selfCategory) {
			const mine = this.pageConcepts(selfPage, selfCategory);
			if (mine.size > 0) {
				for (const rp of all) {
					if (rp.page.id === pageId) continue;
					const theirs = this.pageConcepts(rp.page, rp.category);
					let semantic = 0;
					for (const [a, b] of SETTINGS_RELATED_CONCEPTS) {
						if ((mine.has(a) && theirs.has(b)) || (mine.has(b) && theirs.has(a))) semantic += semantic === 0 ? 40 : 5;
					}
					for (const c of mine) if (theirs.has(c) && c !== 'accessibility') semantic += 30;
					if (semantic > 0) bump(rp.page.id, rp.category.id === selfCategory.id ? semantic * 0.85 : semantic);
				}
			}
		}

		return [...scores.entries()]
			.sort((a, b) => {
				const pa = byId.get(a[0])!;
				const pb = byId.get(b[0])!;
				return (
					b[1] - a[1] ||
					pa.category.order - pb.category.order ||
					pa.page.order - pb.page.order ||
					pa.page.label.localeCompare(pb.page.label)
				);
			})
			.slice(0, Math.max(0, limit))
			.map(([id]) => byId.get(id)!);
	}
}
