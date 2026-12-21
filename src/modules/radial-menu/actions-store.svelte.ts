/**
 * Persistent Radial Wheel Actions Store (`src/modules/radial-menu/actions-store.svelte.ts`).
 *
 * Stores customizable slice lists for both `full` (360° stylus/center donut) and
 * `half` (right-edge side-button semicircle) wheels in `${getStateDir('shell')}/radial_menu_actions.json`.
 */

import { getStateDir, JsonStore } from '#sys/storage';

export type RadialWheelMode = 'full' | 'half';
export type RadialActionKind = 'builtin' | 'app' | 'command';
export type RadialIconKind = 'material' | 'desktop';

export interface RadialActionItem {
	id: string;
	kind: RadialActionKind;
	/** Builtin action key, desktop app ID, or shell command string. */
	action: string;
	label: string;
	icon: string;
	iconKind?: RadialIconKind;
}

export interface BuiltinRadialPreset {
	readonly id: string;
	readonly label: string;
	readonly shortLabel: string;
	readonly icon: string;
	readonly description: string;
}

export const BUILTIN_RADIAL_PRESETS: ReadonlyArray<BuiltinRadialPreset> = Object.freeze([
	{ id: 'dnd', label: 'Enable DND', shortLabel: 'DND', icon: 'do_not_disturb_on', description: 'Toggle Do Not Disturb' },
	{ id: 'screenshot', label: 'Screenshot', shortLabel: 'Capture', icon: 'screenshot_region', description: 'Open screen capture overlay' },
	{ id: 'color-picker', label: 'Color Picker', shortLabel: 'Picker', icon: 'colorize', description: 'Pick a color from screen' },
	{ id: 'settings', label: 'Settings', shortLabel: 'Settings', icon: 'settings', description: 'Open Shell Settings' },
	{ id: 'power', label: 'Power options', shortLabel: 'Power', icon: 'power_settings_new', description: 'Open Power Menu' },
	{ id: 'media', label: 'Pause media', shortLabel: 'Pause', icon: 'pause', description: 'Play or pause active media' },
	{ id: 'emoji', label: 'Characters', shortLabel: 'Chars', icon: 'mood', description: 'Open emoji & character picker' },
	{ id: 'lock', label: 'Lock Device', shortLabel: 'Lock', icon: 'lock', description: 'Lock the session' },
	{ id: 'launcher', label: 'Launcher', shortLabel: 'Search', icon: 'search', description: 'Toggle application launcher' },
	{ id: 'clipboard', label: 'Clipboard', shortLabel: 'Clips', icon: 'content_paste', description: 'Open clipboard history' },
	{ id: 'notifications', label: 'Notifications', shortLabel: 'Notifs', icon: 'notifications', description: 'Toggle notification center' },
	{ id: 'control-center', label: 'Control Center', shortLabel: 'Controls', icon: 'tune', description: 'Toggle Control Center' },
	{ id: 'performance', label: 'Power Profile', shortLabel: 'Profile', icon: 'speed', description: 'Cycle ROG / power profile' },
	{ id: 'bar-toggle', label: 'Toggle Bar', shortLabel: 'Bar', icon: 'dock_to_top', description: 'Show or hide the top bar' },
	{ id: 'night-light', label: 'Night Light', shortLabel: 'Night', icon: 'nightlight', description: 'Toggle blue-light filter' },
	{ id: 'keep-awake', label: 'Keep Awake', shortLabel: 'Awake', icon: 'coffee', description: 'Toggle idle inhibitor' }
]);

export const QUICK_MATERIAL_ICONS: ReadonlyArray<string> = Object.freeze([
	'lock',
	'do_not_disturb_on',
	'screenshot_region',
	'colorize',
	'settings',
	'power_settings_new',
	'pause',
	'play_arrow',
	'mood',
	'search',
	'content_paste',
	'notifications',
	'tune',
	'speed',
	'dock_to_top',
	'nightlight',
	'coffee',
	'terminal',
	'public',
	'folder',
	'music_note',
	'volume_off',
	'mic_off',
	'wifi',
	'bluetooth',
	'brightness_6',
	'photo_camera',
	'edit',
	'brush',
	'bolt',
	'star',
	'home',
	'apps',
	'layers',
	'rocket_launch',
	'favorite',
	'calculate',
	'code',
	'chat',
	'mail'
]);

export function createDefaultFullActions(): RadialActionItem[] {
	return [
		{ id: 'full-dnd', kind: 'builtin', action: 'dnd', label: 'Enable DND', icon: 'do_not_disturb_on', iconKind: 'material' },
		{ id: 'full-screenshot', kind: 'builtin', action: 'screenshot', label: 'Screenshot', icon: 'screenshot_region', iconKind: 'material' },
		{ id: 'full-picker', kind: 'builtin', action: 'color-picker', label: 'Color Picker', icon: 'colorize', iconKind: 'material' },
		{ id: 'full-settings', kind: 'builtin', action: 'settings', label: 'Settings', icon: 'settings', iconKind: 'material' },
		{ id: 'full-power', kind: 'builtin', action: 'power', label: 'Power options', icon: 'power_settings_new', iconKind: 'material' },
		{ id: 'full-media', kind: 'builtin', action: 'media', label: 'Pause media', icon: 'pause', iconKind: 'material' },
		{ id: 'full-emoji', kind: 'builtin', action: 'emoji', label: 'Characters', icon: 'mood', iconKind: 'material' },
		{ id: 'full-lock', kind: 'builtin', action: 'lock', label: 'Lock Device', icon: 'lock', iconKind: 'material' }
	];
}

export function createDefaultHalfActions(): RadialActionItem[] {
	return [
		{ id: 'half-lock', kind: 'builtin', action: 'lock', label: 'Lock', icon: 'lock', iconKind: 'material' },
		{ id: 'half-dnd', kind: 'builtin', action: 'dnd', label: 'DND', icon: 'do_not_disturb_on', iconKind: 'material' },
		{ id: 'half-screenshot', kind: 'builtin', action: 'screenshot', label: 'Capture', icon: 'screenshot_region', iconKind: 'material' },
		{ id: 'half-picker', kind: 'builtin', action: 'color-picker', label: 'Picker', icon: 'colorize', iconKind: 'material' },
		{ id: 'half-media', kind: 'builtin', action: 'media', label: 'Pause', icon: 'pause', iconKind: 'material' }
	];
}

interface PersistedRadialActions {
	full: RadialActionItem[];
	half: RadialActionItem[];
}

function sanitizeItems(raw: unknown, fallback: RadialActionItem[]): RadialActionItem[] {
	if (!Array.isArray(raw) || raw.length === 0) return fallback;
	const out: RadialActionItem[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < raw.length; i++) {
		const item = raw[i] as Partial<RadialActionItem> | null;
		if (!item || typeof item !== 'object') continue;
		const kind: RadialActionKind =
			item.kind === 'app' || item.kind === 'command' || item.kind === 'builtin'
				? item.kind
				: 'builtin';
		const action = String(item.action ?? '').trim();
		if (!action) continue;
		const baseId = String(item.id ?? `${kind}-${i}`).trim() || `${kind}-${i}`;
		let id = baseId;
		while (seen.has(id)) id = `${baseId}-${out.length}`;
		seen.add(id);
		const iconKind: RadialIconKind = item.iconKind === 'desktop' ? 'desktop' : 'material';
		const icon =
			String(item.icon ?? '').trim() ||
			(iconKind === 'desktop' ? 'application-x-executable' : 'apps');
		const label = String(item.label ?? '').trim() || action;
		out.push({ id, kind, action, label, icon, iconKind });
	}
	return out.length > 0 ? out : fallback;
}

const persistedStore = new JsonStore<PersistedRadialActions>({
	path: `${getStateDir('shell')}/radial_menu_actions.json`,
	defaults: {
		full: createDefaultFullActions(),
		half: createDefaultHalfActions()
	},
	debounceMs: 120
});

let fullItems = $state<RadialActionItem[]>(createDefaultFullActions());
let halfItems = $state<RadialActionItem[]>(createDefaultHalfActions());
let loaded = false;

function ensureLoaded(): void {
	if (loaded) return;
	loaded = true;
	const data = persistedStore.current;
	fullItems = sanitizeItems(data?.full, createDefaultFullActions());
	halfItems = sanitizeItems(data?.half, createDefaultHalfActions());
}

function persistNow(): void {
	persistedStore.set({
		full: fullItems.map((it) => ({ ...it })),
		half: halfItems.map((it) => ({ ...it }))
	});
}

export const radialActionsStore = {
	init(): void {
		ensureLoaded();
	},

	getItems(mode: RadialWheelMode): RadialActionItem[] {
		ensureLoaded();
		return mode === 'half' ? halfItems : fullItems;
	},

	setItems(mode: RadialWheelMode, next: RadialActionItem[]): void {
		ensureLoaded();
		const sanitized = sanitizeItems(
			next,
			mode === 'half' ? createDefaultHalfActions() : createDefaultFullActions()
		);
		if (mode === 'half') halfItems = sanitized;
		else fullItems = sanitized;
		persistNow();
	},

	addItem(mode: RadialWheelMode, item: Omit<RadialActionItem, 'id'>): RadialActionItem {
		ensureLoaded();
		const id = `${mode}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
		const created: RadialActionItem = { ...item, id };
		if (mode === 'half') halfItems = [...halfItems, created];
		else fullItems = [...fullItems, created];
		persistNow();
		return created;
	},

	updateItem(mode: RadialWheelMode, id: string, patch: Partial<Omit<RadialActionItem, 'id'>>): void {
		ensureLoaded();
		const list = mode === 'half' ? halfItems : fullItems;
		const next = list.map((it) => (it.id === id ? { ...it, ...patch } : it));
		if (mode === 'half') halfItems = next;
		else fullItems = next;
		persistNow();
	},

	removeItem(mode: RadialWheelMode, id: string): void {
		ensureLoaded();
		const list = mode === 'half' ? halfItems : fullItems;
		if (list.length <= 2) return;
		const next = list.filter((it) => it.id !== id);
		if (mode === 'half') halfItems = next;
		else fullItems = next;
		persistNow();
	},

	moveItem(mode: RadialWheelMode, index: number, delta: -1 | 1): void {
		ensureLoaded();
		const list = [...(mode === 'half' ? halfItems : fullItems)];
		const target = index + delta;
		if (index < 0 || index >= list.length || target < 0 || target >= list.length) return;
		const [moved] = list.splice(index, 1);
		list.splice(target, 0, moved);
		if (mode === 'half') halfItems = list;
		else fullItems = list;
		persistNow();
	},

	reset(mode?: RadialWheelMode): void {
		ensureLoaded();
		if (!mode || mode === 'full') fullItems = createDefaultFullActions();
		if (!mode || mode === 'half') halfItems = createDefaultHalfActions();
		persistNow();
	}
};
