/**
 * Pure Niri KDL Config Codec (`src/modules/niri/config-codec.ts`).
 *
 * ZERO GTK/GJS imports — 100% pure TypeScript so every extractor and serializer is
 * directly unit-testable in Node via `node --test`.
 */

import { serializeKdl, type KdlNode, type KdlValue } from './kdl.ts';

export interface CompositorInputConfig {
	readonly backend: string;
	readonly writable: boolean;
	// Touchpad
	readonly tapToClick: boolean;
	readonly touchpadNaturalScroll: boolean;
	readonly disableWhileTyping: boolean;
	readonly touchpadLeftHanded: boolean;
	readonly touchpadSpeed: number;
	readonly touchpadAccelProfile: 'adaptive' | 'flat';
	// Mouse
	readonly mouseNaturalScroll: boolean;
	readonly mouseLeftHanded: boolean;
	readonly mouseSpeed: number;
	readonly mouseAccelProfile: 'adaptive' | 'flat';
	// Keyboard
	readonly repeatDelay: number;
	readonly repeatRate: number;
	readonly numlock: boolean;
	readonly xkbLayout: string;
	readonly xkbVariant: string;
	readonly xkbOptions: string;
}

export interface CompositorCursorConfig {
	readonly backend: string;
	readonly writable: boolean;
	readonly theme: string;
	readonly size: number;
	readonly hideWhenTyping: boolean;
}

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

export interface KeybindOverrideSpec {
	readonly key: string;
	readonly action: string;
	readonly title?: string;
	readonly allowWhenLocked?: boolean;
	readonly repeat?: boolean;
}

export const DEFAULT_INPUT_CONFIG: CompositorInputConfig = {
	backend: 'niri',
	writable: true,
	tapToClick: true,
	touchpadNaturalScroll: true,
	disableWhileTyping: true,
	touchpadLeftHanded: false,
	touchpadSpeed: 0,
	touchpadAccelProfile: 'adaptive',
	mouseNaturalScroll: false,
	mouseLeftHanded: false,
	mouseSpeed: 0,
	mouseAccelProfile: 'adaptive',
	repeatDelay: 250,
	repeatRate: 50,
	numlock: false,
	xkbLayout: 'us',
	xkbVariant: '',
	xkbOptions: ''
};

export const DEFAULT_CURSOR_CONFIG: CompositorCursorConfig = {
	backend: 'niri',
	writable: true,
	theme: '',
	size: 24,
	hideWhenTyping: false
};

function findChild(nodes: readonly KdlNode[], name: string): KdlNode | undefined {
	for (let i = nodes.length - 1; i >= 0; i--) {
		if (nodes[i]!.name === name) return nodes[i];
	}
	return undefined;
}

function hasChild(nodes: readonly KdlNode[], name: string): boolean {
	return nodes.some((c) => c.name === name);
}

function numArg(nodes: readonly KdlNode[], name: string, fallback: number): number {
	const child = findChild(nodes, name);
	const val = child?.args[0];
	return typeof val === 'number' && Number.isFinite(val) ? val : fallback;
}

function strArg(nodes: readonly KdlNode[], name: string, fallback: string): string {
	const child = findChild(nodes, name);
	const val = child?.args[0];
	return typeof val === 'string' ? val : fallback;
}

/** Purely extracts merged `CompositorInputConfig` from a resolved KDL node list. */
export function extractInputConfig(nodes: readonly KdlNode[]): CompositorInputConfig {
	let cfg: CompositorInputConfig = { ...DEFAULT_INPUT_CONFIG };

	for (const node of nodes) {
		if (node.name !== 'input') continue;

		const tp = findChild(node.children, 'touchpad');
		if (tp) {
			const prof = strArg(tp.children, 'accel-profile', cfg.touchpadAccelProfile);
			cfg = {
				...cfg,
				tapToClick: hasChild(tp.children, 'tap'),
				touchpadNaturalScroll: hasChild(tp.children, 'natural-scroll'),
				disableWhileTyping: hasChild(tp.children, 'dwt'),
				touchpadLeftHanded: hasChild(tp.children, 'left-handed'),
				touchpadSpeed: numArg(tp.children, 'accel-speed', cfg.touchpadSpeed),
				touchpadAccelProfile: prof === 'flat' ? 'flat' : 'adaptive'
			};
		}

		const ms = findChild(node.children, 'mouse');
		if (ms) {
			const prof = strArg(ms.children, 'accel-profile', cfg.mouseAccelProfile);
			cfg = {
				...cfg,
				mouseNaturalScroll: hasChild(ms.children, 'natural-scroll'),
				mouseLeftHanded: hasChild(ms.children, 'left-handed'),
				mouseSpeed: numArg(ms.children, 'accel-speed', cfg.mouseSpeed),
				mouseAccelProfile: prof === 'flat' ? 'flat' : 'adaptive'
			};
		}

		const kb = findChild(node.children, 'keyboard');
		if (kb) {
			const xkb = findChild(kb.children, 'xkb');
			cfg = {
				...cfg,
				repeatDelay: Math.round(numArg(kb.children, 'repeat-delay', cfg.repeatDelay)),
				repeatRate: Math.round(numArg(kb.children, 'repeat-rate', cfg.repeatRate)),
				numlock: hasChild(kb.children, 'numlock') || cfg.numlock,
				xkbLayout: xkb ? strArg(xkb.children, 'layout', cfg.xkbLayout) : cfg.xkbLayout,
				xkbVariant: xkb ? strArg(xkb.children, 'variant', cfg.xkbVariant) : cfg.xkbVariant,
				xkbOptions: xkb ? strArg(xkb.children, 'options', cfg.xkbOptions) : cfg.xkbOptions
			};
		}
	}

	return cfg;
}

/** Purely extracts merged `CompositorCursorConfig` from a resolved KDL node list. */
export function extractCursorConfig(nodes: readonly KdlNode[]): CompositorCursorConfig {
	let cfg: CompositorCursorConfig = { ...DEFAULT_CURSOR_CONFIG };
	for (const node of nodes) {
		if (node.name !== 'cursor') continue;
		cfg = {
			...cfg,
			theme: strArg(node.children, 'xcursor-theme', cfg.theme),
			size: Math.round(numArg(node.children, 'xcursor-size', cfg.size)),
			hideWhenTyping: hasChild(node.children, 'hide-when-typing')
		};
	}
	return cfg;
}

function formatActionNode(actionNode: KdlNode): string {
	const parts: string[] = [actionNode.name];
	for (const arg of actionNode.args) {
		if (typeof arg === 'string') {
			parts.push(arg.includes(' ') || arg === '' ? JSON.stringify(arg) : arg);
		} else if (arg !== null) {
			parts.push(String(arg));
		}
	}
	for (const [k, v] of Object.entries(actionNode.props)) {
		parts.push(`${k}=${typeof v === 'string' ? JSON.stringify(v) : String(v)}`);
	}
	return parts.join(' ');
}

function inferBindCategory(action: string, title: string): string {
	const t = `${title} ${action}`.toLowerCase();
	if (t.includes('shell:') || t.includes('sauce ') || t.includes('dms ')) return 'Shell';
	if (t.includes('workspace') || t.includes('overview')) return 'Workspaces';
	if (
		t.includes('column') ||
		t.includes('window') ||
		t.includes('fullscreen') ||
		t.includes('floating') ||
		t.includes('maximize')
	) {
		return 'Windows';
	}
	if (
		t.includes('audio') ||
		t.includes('volume') ||
		t.includes('brightness') ||
		t.includes('media') ||
		t.includes('screenshot') ||
		t.includes('touchpad')
	) {
		return 'Media & Hardware';
	}
	if (t.includes('spawn')) return 'Apps & Commands';
	return 'System';
}

/** Normalizes a keybind combo (`Super`→`mod`, `Control`→`ctrl`, case-insensitive, sorted modifiers). */
export function normalizeKeyCombo(combo: string): string {
	const parts = combo
		.split('+')
		.map((p) => p.trim().toLowerCase())
		.filter(Boolean);
	if (parts.length === 0) return '';
	const key = parts[parts.length - 1]!;
	const mods = parts
		.slice(0, -1)
		.map((m) => {
			if (m === 'super' || m === 'mod' || m === 'meta') return 'mod';
			if (m === 'control' || m === 'ctrl') return 'ctrl';
			return m;
		})
		.sort();
	return [...mods, key].join('+');
}

/**
 * Purely extracts effective keybinds across all `binds {}` blocks in declaration order,
 * applying Niri's per-key override semantics and flagging overridden/conflicting keys.
 */
export function extractKeybinds(
	nodes: readonly KdlNode[],
	overrideFilePath?: string
): CompositorKeybind[] {
	const byKey = new Map<string, { bind: CompositorKeybind; seenCount: number }>();

	for (const node of nodes) {
		if (node.name !== 'binds') continue;
		const src = node.sourceFile ?? '';
		const isOverride = Boolean(overrideFilePath && src === overrideFilePath);

		for (const bindNode of node.children) {
			const key = bindNode.name;
			const actionNode = bindNode.children[0];
			if (!key || !actionNode) continue;

			const normKey = normalizeKeyCombo(key);
			const action = formatActionNode(actionNode);
			const title =
				typeof bindNode.props['hotkey-overlay-title'] === 'string'
					? bindNode.props['hotkey-overlay-title']
					: '';
			const allowWhenLocked = Boolean(bindNode.props['allow-when-locked'] ?? false);
			const repeat = bindNode.props['repeat'] !== false;
			const prev = byKey.get(normKey);
			const seenCount = (prev?.seenCount ?? 0) + 1;

			byKey.set(normKey, {
				seenCount,
				bind: {
					key,
					action,
					title,
					category: inferBindCategory(action, title),
					allowWhenLocked,
					repeat,
					sourceFile: src,
					isOverride,
					hasConflict: seenCount > 1 && !isOverride
				}
			});
		}
	}

	return [...byKey.values()].map((v) => v.bind);
}

/** Parses a human action string like `spawn "foot"` or `close-window` into a KdlNode. */
export function parseActionString(actionStr: string): KdlNode {
	const trimmed = actionStr.trim();
	const tokens: string[] = [];
	let cur = '';
	let inQuote = false;
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i]!;
		if (ch === '"' && trimmed[i - 1] !== '\\') {
			inQuote = !inQuote;
			continue;
		}
		if (!inQuote && (ch === ' ' || ch === '\t')) {
			if (cur) {
				tokens.push(cur);
				cur = '';
			}
		} else {
			cur += ch;
		}
	}
	if (cur) tokens.push(cur);

	const name = tokens[0] || 'spawn';
	const args: KdlValue[] = [];
	const props: Record<string, KdlValue> = {};

	for (let i = 1; i < tokens.length; i++) {
		const tok = tokens[i]!;
		const eq = tok.indexOf('=');
		if (eq > 0 && !tok.startsWith('-')) {
			const k = tok.slice(0, eq);
			const rawV = tok.slice(eq + 1);
			if (rawV === 'true') props[k] = true;
			else if (rawV === 'false') props[k] = false;
			else if (/^-?\d+(\.\d+)?$/.test(rawV)) props[k] = Number(rawV);
			else props[k] = rawV;
		} else if (/^-?\d+(\.\d+)?$/.test(tok)) {
			args.push(Number(tok));
		} else {
			args.push(tok);
		}
	}

	return { name, args, props, children: [] };
}

/** Purely builds the KDL text for `~/.config/niri/shell/input.kdl`. */
export function buildInputKdl(
	input: CompositorInputConfig,
	cursor?: CompositorCursorConfig
): string {
	const kbChildren: KdlNode[] = [];
	if (input.xkbLayout || input.xkbVariant || input.xkbOptions) {
		const xkbKids: KdlNode[] = [];
		if (input.xkbLayout) xkbKids.push({ name: 'layout', args: [input.xkbLayout], props: {}, children: [] });
		if (input.xkbVariant) xkbKids.push({ name: 'variant', args: [input.xkbVariant], props: {}, children: [] });
		if (input.xkbOptions) xkbKids.push({ name: 'options', args: [input.xkbOptions], props: {}, children: [] });
		kbChildren.push({ name: 'xkb', args: [], props: {}, children: xkbKids });
	}
	if (input.numlock) {
		kbChildren.push({ name: 'numlock', args: [], props: {}, children: [] });
	}
	kbChildren.push(
		{ name: 'repeat-delay', args: [Math.round(input.repeatDelay)], props: {}, children: [] },
		{ name: 'repeat-rate', args: [Math.round(input.repeatRate)], props: {}, children: [] }
	);

	const tpChildren: KdlNode[] = [];
	if (input.tapToClick) tpChildren.push({ name: 'tap', args: [], props: {}, children: [] });
	if (input.touchpadNaturalScroll) {
		tpChildren.push({ name: 'natural-scroll', args: [], props: {}, children: [] });
	}
	if (input.disableWhileTyping) tpChildren.push({ name: 'dwt', args: [], props: {}, children: [] });
	if (input.touchpadLeftHanded) {
		tpChildren.push({ name: 'left-handed', args: [], props: {}, children: [] });
	}
	tpChildren.push(
		{ name: 'accel-profile', args: [input.touchpadAccelProfile], props: {}, children: [] },
		{ name: 'accel-speed', args: [Number(input.touchpadSpeed.toFixed(2))], props: {}, children: [] }
	);

	const msChildren: KdlNode[] = [];
	if (input.mouseNaturalScroll) {
		msChildren.push({ name: 'natural-scroll', args: [], props: {}, children: [] });
	}
	if (input.mouseLeftHanded) {
		msChildren.push({ name: 'left-handed', args: [], props: {}, children: [] });
	}
	msChildren.push(
		{ name: 'accel-profile', args: [input.mouseAccelProfile], props: {}, children: [] },
		{ name: 'accel-speed', args: [Number(input.mouseSpeed.toFixed(2))], props: {}, children: [] }
	);

	const root: KdlNode[] = [
		{
			name: 'input',
			args: [],
			props: {},
			children: [
				{ name: 'keyboard', args: [], props: {}, children: kbChildren },
				{ name: 'touchpad', args: [], props: {}, children: tpChildren },
				{ name: 'mouse', args: [], props: {}, children: msChildren },
				{ name: 'mod-key', args: ['Super'], props: {}, children: [] },
				{ name: 'mod-key-nested', args: ['Alt'], props: {}, children: [] },
				{ name: 'workspace-auto-back-and-forth', args: [], props: {}, children: [] }
			]
		}
	];

	if (cursor && (cursor.theme || cursor.size > 0)) {
		const curKids: KdlNode[] = [];
		if (cursor.theme) {
			curKids.push({ name: 'xcursor-theme', args: [cursor.theme], props: {}, children: [] });
		}
		if (cursor.size > 0) {
			curKids.push({ name: 'xcursor-size', args: [Math.round(cursor.size)], props: {}, children: [] });
		}
		if (cursor.hideWhenTyping) {
			curKids.push({ name: 'hide-when-typing', args: [], props: {}, children: [] });
		}
		root.push({ name: 'cursor', args: [], props: {}, children: curKids });
	}

	return [
		'// Auto-managed by Sauce (modules/niri). Do not edit manually.',
		'// Niri hot-reloads this file automatically when saved.',
		'',
		serializeKdl(root),
		''
	].join('\n');
}

/** Purely formats a single keybind entry line for direct insertion into a `binds { ... }` block. */
export function formatBindLine(ov: KeybindOverrideSpec): string {
	const props: Record<string, KdlValue> = {};
	if (ov.title) props['hotkey-overlay-title'] = ov.title;
	if (ov.allowWhenLocked) props['allow-when-locked'] = true;
	if (ov.repeat === false) props['repeat'] = false;
	const node: KdlNode = {
		name: ov.key,
		args: [],
		props,
		children: [parseActionString(ov.action)]
	};
	return serializeKdl([node], 1);
}

/** Purely builds the KDL text for `~/.config/niri/shell/binds.kdl`. */
export function buildBindsKdl(overrides: readonly KeybindOverrideSpec[]): string {
	const bindNodes: KdlNode[] = overrides.map((ov) => {
		const props: Record<string, KdlValue> = {};
		if (ov.title) props['hotkey-overlay-title'] = ov.title;
		if (ov.allowWhenLocked) props['allow-when-locked'] = true;
		if (ov.repeat === false) props['repeat'] = false;
		return {
			name: ov.key,
			args: [],
			props,
			children: [parseActionString(ov.action)]
		};
	});

	const root: KdlNode[] = [{ name: 'binds', args: [], props: {}, children: bindNodes }];
	return [
		'// Auto-managed keybind overrides by Sauce (modules/niri).',
		'// Overrides matching keys from your base Niri config.',
		'',
		serializeKdl(root),
		''
	].join('\n');
}
