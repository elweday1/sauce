import type { KeybindEntry } from './deps.types.ts';
import type { IpcActionDescriptor, ModuleBehavior, ModuleContext } from '#host';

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

const IPC_CALL_RE = /(?:sauce|shell)['"\s]+call['"\s]+([a-z0-9_-]+)['"\s]+([a-z0-9_-]+)/i;

function extractIpcCommandKey(action: string): string | null {
	const m = IPC_CALL_RE.exec(action);
	if (!m) return null;
	return `${m[1]}:${m[2]}`.toLowerCase();
}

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
	activeCtx?.setSurfaceActive?.(snap.open);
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

/** Merges live compositor keybinds with dynamically discovered bindable shell IPC actions cleanly. */
export function mergeKeybinds(
	compositorBinds: readonly KeybindEntry[],
	ctx?: ModuleContext<KeybindsHudModuleConfig> | null
): MergedKeybindEntry[] {
	const out: MergedKeybindEntry[] = [];
	const seenCombos = new Set<string>();
	const boundIpcKeys = new Set<string>();

	const bindableActions: readonly IpcActionDescriptor[] = (ctx?.listIpcActions?.() ?? []).filter(
		(a) => a && a.bindable !== false
	);
	const ipcByCommandKey = new Map<string, IpcActionDescriptor>();
	for (const act of bindableActions) {
		ipcByCommandKey.set(`${act.target}:${act.method}`.toLowerCase(), act);
	}

	const pushEntry = (
		entry: KeybindEntry,
		source: 'compositor' | 'shell',
		idx: number,
		explicitId?: string
	) => {
		if (!entry || typeof entry.combo !== 'string') return;
		const normCombo = entry.combo.trim();
		if (!normCombo) return;
		const key = normCombo.replace(/\s*\+\s*/g, '+').toLowerCase();
		if (key !== 'unbound') {
			if (seenCombos.has(key)) return;
			seenCombos.add(key);
		}
		const normAction = typeof entry.action === 'string' ? entry.action.trim() : '';
		const ipcKey = normAction ? extractIpcCommandKey(normAction) : null;
		const matchedIpc = ipcKey ? ipcByCommandKey.get(ipcKey) : undefined;
		if (ipcKey) boundIpcKeys.add(ipcKey);

		const rawDesc =
			typeof entry.description === 'string' ? entry.description.trim() || undefined : undefined;
		const normDesc = rawDesc ?? (matchedIpc?.description?.trim() || matchedIpc?.label || undefined);
		const rawCat = typeof entry.category === 'string' ? entry.category.trim() : '';
		const normCat = rawCat || (source === 'shell' || matchedIpc ? 'Shell' : 'Compositor');
		out.push({
			...entry,
			combo: normCombo,
			action: normAction,
			description: normDesc,
			category: normCat,
			id: explicitId ?? `${source}-${idx}-${key}`,
			source: matchedIpc ? 'shell' : source
		});
	};

	// Compositor live binds take precedence when a combo is configured in the compositor
	compositorBinds.forEach((bind, i) => pushEntry(bind, 'compositor', i));

	const extra = Array.isArray(ctx?.config?.extraKeybinds) ? ctx.config.extraKeybinds : [];
	extra.forEach((bind, i) => pushEntry(bind, 'shell', 1000 + i));

	// Remaining bindable shell IPC actions discovered dynamically from active modules
	bindableActions.forEach((act, i) => {
		const ipcKey = `${act.target}:${act.method}`.toLowerCase();
		if (boundIpcKeys.has(ipcKey)) return;
		pushEntry(
			{
				combo: 'Unbound',
				action: act.command,
				description: act.description || act.label,
				category: 'Shell Actions'
			},
			'shell',
			2000 + i,
			`shell-ipc-${i}-${act.target}-${act.method}`
		);
	});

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
		ctx.setSurfaceActive?.(state.open);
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
			close: () => closeKeybindsHud(),
			status: () => getKeybindsHudState()
		};
	}
};

export default keybindsHudModule;
