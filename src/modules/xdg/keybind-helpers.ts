/**
 * Pure formatting, key-normalization & preset helpers for Keyboard Shortcuts (`src/modules/xdg/keybind-helpers.ts`).
 */

import { apps } from '#sys/desktop';
import {
	captureKeyController,
	inhibitCompositorShortcuts
} from '#ui/surface';

export { inhibitCompositorShortcuts };

export interface CompositorKeybind {
	readonly key: string;
	readonly action: string;
	readonly title: string;
	readonly category: string;
	readonly allowWhenLocked: boolean;
	readonly repeat: boolean;
	readonly sourceFile: string;
	readonly isOverride: boolean;
	readonly hasConflict: boolean;
}

export interface CompositorKeybindsPayload {
	readonly backend: string;
	readonly writable: boolean;
	readonly binds: readonly CompositorKeybind[];
}

export interface CompositorActionPreset {
	readonly label: string;
	readonly action: string;
	readonly group: string;
}

export interface InstalledAppOption {
	readonly id: string;
	readonly name: string;
	readonly exec: string;
}

export type ModKey = 'Mod' | 'Ctrl' | 'Alt' | 'Shift';
export type ModState = Record<ModKey, boolean>;

export const COMPOSITOR_PRESETS: readonly CompositorActionPreset[] = [
	{ label: 'Close Window', action: 'close-window', group: 'Windows' },
	{ label: 'Toggle Fullscreen', action: 'fullscreen-window', group: 'Windows' },
	{ label: 'Toggle Floating', action: 'toggle-window-floating', group: 'Windows' },
	{ label: 'Maximize Column', action: 'maximize-column', group: 'Windows' },
	{ label: 'Center Column', action: 'center-column', group: 'Windows' },
	{ label: 'Focus Column Left', action: 'focus-column-left', group: 'Windows' },
	{ label: 'Focus Column Right', action: 'focus-column-right', group: 'Windows' },
	{ label: 'Toggle Overview', action: 'toggle-overview', group: 'Workspaces' },
	{ label: 'Focus Workspace Up', action: 'focus-workspace-up', group: 'Workspaces' },
	{ label: 'Focus Workspace Down', action: 'focus-workspace-down', group: 'Workspaces' },
	{ label: 'Move Column to Workspace Up', action: 'move-column-to-workspace-up', group: 'Workspaces' },
	{ label: 'Move Column to Workspace Down', action: 'move-column-to-workspace-down', group: 'Workspaces' }
];

const KEY_DISPLAY_MAP: Record<string, string> = {
	Mod: 'Super',
	Super: 'Super',
	Control: 'Ctrl',
	Ctrl: 'Ctrl',
	Return: 'Enter',
	space: 'Space',
	Space: 'Space',
	Delete: 'Del',
	Tab: 'Tab',
	Prior: 'PgUp',
	Next: 'PgDn',
	XF86AudioRaiseVolume: 'Vol +',
	XF86AudioLowerVolume: 'Vol −',
	XF86AudioMute: 'Mute',
	XF86AudioMicMute: 'Mic Mute',
	XF86MonBrightnessUp: 'Bright +',
	XF86MonBrightnessDown: 'Bright −',
	XF86AudioPlay: 'Play/Pause',
	XF86AudioNext: 'Next',
	XF86AudioPrev: 'Prev',
	XF86TouchpadToggle: 'Touchpad',
	Print: 'PrtSc',
	Escape: 'Esc',
	Backspace: 'Bksp',
	BackSpace: 'Bksp'
};

export const MODIFIER_KEYVALS = new Set([
	0xffe1, 0xffe2,
	0xffe3, 0xffe4,
	0xffe7, 0xffe8,
	0xffe9, 0xffea,
	0xffeb, 0xffec,
	0xffed, 0xffee
]);

export function splitKeycaps(combo: string): string[] {
	return combo
		.split('+')
		.map((p) => p.trim())
		.filter(Boolean)
		.map((part) => KEY_DISPLAY_MAP[part] ?? part);
}

export function humanizeAction(action: string, title: string): string {
	if (title) return title.replace(/^Shell:\s*/i, '');
	const trimmed = action.trim();
	if (trimmed.startsWith('spawn-sh ')) {
		return `Run ${trimmed.slice(9).replace(/^"|"$/g, '')}`;
	}
	if (trimmed.startsWith('spawn ')) {
		const rest = trimmed.slice(6).replace(/"/g, '').trim();
		if (rest.startsWith('sauce call ')) {
			const parts = rest.slice(11).split(/\s+/);
			const pretty = `${parts[1] ?? ''} ${parts[0] ?? ''}`.replace(/[-_]/g, ' ').trim();
			return pretty.replace(/\b\w/g, (c) => c.toUpperCase());
		}
		return `Launch ${rest}`;
	}
	return trimmed.replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export function normalizeCombo(combo: string): string {
	const parts = combo
		.split('+')
		.map((p) => p.trim().toLowerCase())
		.filter(Boolean);
	if (parts.length === 0) return '';
	const key = parts[parts.length - 1]!;
	const mods = parts
		.slice(0, -1)
		.map((m) => (m === 'super' || m === 'meta' ? 'mod' : m === 'control' ? 'ctrl' : m))
		.sort();
	return [...mods, key].join('+');
}

export function parseModsFromCombo(combo: string): ModState {
	const parts = new Set(combo.split('+').map((s) => s.trim()));
	return {
		Mod: parts.has('Mod') || parts.has('Super'),
		Ctrl: parts.has('Ctrl') || parts.has('Control'),
		Alt: parts.has('Alt'),
		Shift: parts.has('Shift')
	};
}

export function rebuildComboWithMods(mods: ModState, baseKey: string): string {
	const parts: string[] = [];
	if (mods.Mod) parts.push('Mod');
	if (mods.Ctrl) parts.push('Ctrl');
	if (mods.Alt) parts.push('Alt');
	if (mods.Shift) parts.push('Shift');
	if (baseKey) parts.push(baseKey);
	return parts.join('+');
}

export function extractBaseKey(combo: string): string {
	const parts = combo
		.split('+')
		.map((s) => s.trim())
		.filter(Boolean);
	const last = parts[parts.length - 1] ?? '';
	if (['Mod', 'Super', 'Ctrl', 'Control', 'Alt', 'Shift'].includes(last)) return '';
	return last;
}

const SHIFTED_SYMBOL_MAP: Record<string, string> = {
	exclam: '1',
	at: '2',
	numbersign: '3',
	dollar: '4',
	percent: '5',
	asciicircum: '6',
	ampersand: '7',
	asterisk: '8',
	parenleft: '9',
	parenright: '0',
	underscore: 'minus',
	plus: 'equal',
	braceleft: 'bracketleft',
	braceright: 'bracketright',
	colon: 'semicolon',
	quotedbl: 'apostrophe',
	less: 'comma',
	greater: 'period',
	question: 'slash',
	asciitilde: 'grave',
	bar: 'backslash'
};

function formatCapturedKeyName(rawKeyName: string, keyval: number, shiftHeld = false): string | null {
	if (MODIFIER_KEYVALS.has(keyval)) return null;
	let keyName = String(rawKeyName ?? '').trim();
	if (!keyName) return null;
	if (keyName === 'ISO_Left_Tab') return 'Tab';
	if (shiftHeld && SHIFTED_SYMBOL_MAP[keyName]) return SHIFTED_SYMBOL_MAP[keyName]!;
	if (keyName.length === 1 && /[a-z]/.test(keyName)) keyName = keyName.toUpperCase();
	return keyName;
}

/**
 * Attaches a full-capture Wayland key recorder (with `inhibit_system_shortcuts`,
 * modifier state + held-key tracking, and shifted-symbol normalization).
 */
export function attachGlobalShortcutCapture(
	widget: any,
	opts: {
		onCapture: (combo: string, mods: ModState) => void;
		onCancel: () => void;
		onModsChange?: (mods: ModState) => void;
	}
): () => void {
	const restoreShortcuts = inhibitCompositorShortcuts(widget);
	const held: ModState = { Mod: false, Ctrl: false, Alt: false, Shift: false };

	const isSuperKey = (kv: number) => kv === 0xffeb || kv === 0xffec || kv === 0xffe7 || kv === 0xffe8;
	const isCtrlKey = (kv: number) => kv === 0xffe3 || kv === 0xffe4;
	const isAltKey = (kv: number) => kv === 0xffe9 || kv === 0xffea;
	const isShiftKey = (kv: number) => kv === 0xffe1 || kv === 0xffe2;

	const detachController = captureKeyController(widget, {
		onKeyPressed(ev) {
			if (ev.isEscape) {
				opts.onCancel();
				return true;
			}
			if (isSuperKey(ev.keyval)) {
				held.Mod = true;
				opts.onModsChange?.({ ...held });
				return true;
			}
			if (isCtrlKey(ev.keyval)) {
				held.Ctrl = true;
				opts.onModsChange?.({ ...held });
				return true;
			}
			if (isAltKey(ev.keyval)) {
				held.Alt = true;
				opts.onModsChange?.({ ...held });
				return true;
			}
			if (isShiftKey(ev.keyval)) {
				held.Shift = true;
				opts.onModsChange?.({ ...held });
				return true;
			}

			const mods: ModState = {
				Mod: held.Mod || ev.mods.super || ev.mods.meta || ev.mods.mod4,
				Ctrl: held.Ctrl || ev.mods.ctrl,
				Alt: held.Alt || ev.mods.alt,
				Shift: held.Shift || ev.mods.shift
			};
			const keyName = formatCapturedKeyName(ev.keyName, ev.keyval, mods.Shift);
			if (!keyName) return true;

			const combo = rebuildComboWithMods(mods, keyName);
			opts.onCapture(combo, mods);
			return true;
		},
		onKeyReleased(ev) {
			if (isSuperKey(ev.keyval)) held.Mod = false;
			if (isCtrlKey(ev.keyval)) held.Ctrl = false;
			if (isAltKey(ev.keyval)) held.Alt = false;
			if (isShiftKey(ev.keyval)) held.Shift = false;
			opts.onModsChange?.({ ...held });
		}
	});

	return () => {
		restoreShortcuts();
		detachController();
	};
}

export function loadInstalledApps(): InstalledAppOption[] {
	try {
		const seen = new Set<string>();
		const out: InstalledAppOption[] = [];
		for (const info of apps.list()) {
			const name = info.name.trim();
			const exec = String(info.executable ?? '').replace(/\s+%[a-zA-Z]/g, '').trim();
			if (!name || !exec || seen.has(name.toLowerCase())) continue;
			seen.add(name.toLowerCase());
			out.push({ id: info.id || name, name, exec });
		}
		out.sort((a, b) => a.name.localeCompare(b.name));
		return out;
	} catch {
		return [];
	}
}
