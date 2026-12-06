import type { KeybindEntry } from './deps.types.ts';
import type { ModuleBehavior, ModuleContext } from '#host';

export interface KeybindsHudModuleConfig {
	extraKeybinds?: KeybindEntry[];
}

export interface KeybindsHudState {
	open: boolean;
	openSeq: number;
}

export interface MergedKeybindEntry extends KeybindEntry {
	readonly id: string;
	readonly source: 'compositor' | 'shell';
	readonly category: string;
}

const DEFAULT_SHELL_KEYBINDS: ReadonlyArray<{
	moduleId?: string;
	combo: string;
	action: string;
	description: string;
	category: string;
	allowWhenLocked?: boolean;
}> = [
	{
		moduleId: 'launcher',
		combo: 'Mod+Space',
		action: 'shell call launcher toggle',
		description: 'Open Universal Launcher (Ctrl+1–5 tabs)',
		category: 'Shell'
	},
	{
		moduleId: 'window-switcher',
		combo: 'Alt+Tab',
		action: 'shell call window-switcher next',
		description: 'Cycle open windows across workspaces',
		category: 'Shell'
	},
	{
		moduleId: 'keybinds-hud',
		combo: 'Mod+/',
		action: 'shell call keybinds-hud toggle',
		description: 'Toggle Keybind Cheat Sheet',
		category: 'Shell'
	},
	{
		moduleId: 'control-center',
		combo: 'Mod+C',
		action: 'shell call control-center toggle',
		description: 'Toggle Control Center quick settings',
		category: 'Shell'
	},
	{
		moduleId: 'dash',
		combo: 'Mod+D',
		action: 'shell call dash toggle',
		description: 'Toggle Overview Dash & Calendar',
		category: 'Shell'
	},
	{
		moduleId: 'clipboard',
		combo: 'Mod+V',
		action: 'shell call launcher open clipboard',
		description: 'Open Clipboard History search',
		category: 'Shell'
	},
	{
		moduleId: 'emoji',
		combo: 'Mod+.',
		action: 'shell call emoji toggle',
		description: 'Open Emoji & Symbols picker',
		category: 'Shell'
	},
	{
		moduleId: 'capture',
		combo: 'Print',
		action: 'shell call capture open',
		description: 'Open Screenshot, Recording & OCR toolbar',
		category: 'Capture'
	},
	{
		moduleId: 'color-picker',
		combo: 'Mod+Shift+C',
		action: 'shell call color-picker pick',
		description: 'Pick pixel color from screen',
		category: 'Capture'
	},
	{
		moduleId: 'focus-mode',
		combo: 'Mod+Shift+D',
		action: 'shell call focus-mode toggle',
		description: 'Toggle Focus Mode / Do Not Disturb',
		category: 'Shell'
	},
	{
		moduleId: 'lock',
		combo: 'Mod+L',
		action: 'shell call lock lock',
		description: 'Lock Wayland session immediately',
		category: 'System',
		allowWhenLocked: true
	},
	{
		moduleId: 'powermenu',
		combo: 'Mod+Escape',
		action: 'shell call powermenu toggle',
		description: 'Open Power Menu (Lock, Sleep, Reboot, Shut Down)',
		category: 'System'
	}
];

let activeCtx: ModuleContext<KeybindsHudModuleConfig> | null = null;
let state: KeybindsHudState = { open: false, openSeq: 0 };
const listeners = new Set<(next: KeybindsHudState) => void>();

function notify(): void {
	const snap = { ...state };
	for (const cb of [...listeners]) {
		try {
			cb(snap);
		} catch {
			// isolate
		}
	}
	activeCtx?.emit('keybinds-hud:state', snap);
}

/** Returns the active module context while keybinds-hud is started. */
export function getKeybindsHudContext(): ModuleContext<KeybindsHudModuleConfig> | null {
	return activeCtx;
}

/** Returns the current overlay state snapshot. */
export function getKeybindsHudState(): KeybindsHudState {
	return { ...state };
}

/** Subscribes to keybinds-hud open/close transitions. */
export function subscribeKeybindsHudState(cb: (next: KeybindsHudState) => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function openKeybindsHud(): KeybindsHudState {
	state = { open: true, openSeq: state.openSeq + 1 };
	notify();
	return { ...state };
}

export function closeKeybindsHud(): KeybindsHudState {
	if (!state.open) return { ...state };
	state = { ...state, open: false };
	notify();
	return { ...state };
}

export function toggleKeybindsHud(): KeybindsHudState {
	return state.open ? closeKeybindsHud() : openKeybindsHud();
}

/** Merges live compositor keybinds with active shell module shortcuts cleanly (deduplicated by combo). */
export function mergeKeybinds(
	compositorBinds: readonly KeybindEntry[],
	ctx?: ModuleContext<KeybindsHudModuleConfig> | null
): MergedKeybindEntry[] {
	const out: MergedKeybindEntry[] = [];
	const seenCombos = new Set<string>();

	const pushEntry = (entry: KeybindEntry, source: 'compositor' | 'shell', idx: number) => {
		if (!entry || typeof entry.combo !== 'string') return;
		const normCombo = entry.combo.trim();
		if (!normCombo) return;
		const key = normCombo.replace(/\s*\+\s*/g, '+').toLowerCase();
		if (seenCombos.has(key)) return;
		seenCombos.add(key);
		const normAction = typeof entry.action === 'string' ? entry.action.trim() : '';
		const normDesc =
			typeof entry.description === 'string' ? entry.description.trim() || undefined : undefined;
		out.push({
			...entry,
			combo: normCombo,
			action: normAction,
			description: normDesc,
			category:
				(typeof entry.category === 'string' ? entry.category.trim() : '') ||
				(source === 'shell' ? 'Shell' : 'Compositor'),
			id: `${source}-${idx}-${key}`,
			source
		});
	};

	// Compositor live binds take precedence when a combo is explicitly customized in config.kdl
	compositorBinds.forEach((bind, i) => pushEntry(bind, 'compositor', i));

	const activeIds = new Set(ctx?.getActiveModules?.().map((m) => m.id) ?? []);
	DEFAULT_SHELL_KEYBINDS.forEach((bind, i) => {
		if (!bind.moduleId || activeIds.size === 0 || activeIds.has(bind.moduleId)) {
			pushEntry(bind, 'shell', i);
		}
	});

	const extra = Array.isArray(ctx?.config?.extraKeybinds) ? ctx.config.extraKeybinds : [];
	extra.forEach((bind, i) => pushEntry(bind, 'shell', 1000 + i));

	return out;
}

/** Splits a key combo like `Mod+Shift+Return` (or `Mod++`) into individual keycap tokens. */
export function splitKeycaps(combo: string): string[] {
	const trimmed = typeof combo === 'string' ? combo.trim() : '';
	if (!trimmed) return [];
	if (trimmed === '+') return ['+'];
	const tokens: string[] = [];
	let cur = '';
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === '+' && cur.trim().length > 0) {
			tokens.push(cur.trim());
			cur = '';
		} else {
			cur += ch;
		}
	}
	if (cur.trim().length > 0) tokens.push(cur.trim());
	return tokens;
}

export const keybindsHudModule: ModuleBehavior<KeybindsHudModuleConfig> = {
	start(ctx) {
		activeCtx = ctx;
		const offOpen = ctx.on('keybinds-hud:open', () => {
			openKeybindsHud();
		});
		const offClose = ctx.on('keybinds-hud:close', () => {
			closeKeybindsHud();
		});
		const offToggle = ctx.on('keybinds-hud:toggle', () => {
			toggleKeybindsHud();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			closeKeybindsHud();
		});
		return () => {
			offOpen();
			offClose();
			offToggle();
			offCloseAll();
			state = { open: false, openSeq: 0 };
			listeners.clear();
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	surfaces: {
		overlay: () => import('./KeybindsHudOverlay.svelte').then((m) => m.default)
	},
	style: () => import('./style.css').then((m) => m.default),
	ipc() {
		return {
			toggle: () => toggleKeybindsHud(),
			open: () => openKeybindsHud(),
			close: () => closeKeybindsHud()
		};
	}
};

export default keybindsHudModule;
