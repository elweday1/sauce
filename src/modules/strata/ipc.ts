/**
 * Pure NDJSON socket & state-formatting helpers for the Strata compositor module.
 */

import { getEnv, getUserRuntimeDir } from '#host/env';
import { existsSync } from '#sys/fs';
import { connectUnix, type UnixSocket } from '#sys/socket';
import type {
	BusKeybindEntry,
	OutputTransform,
	StrataActionWire,
	StrataIpcResponse
} from './types.ts';

const VALID_TRANSFORMS: readonly OutputTransform[] = [
	'normal',
	'90',
	'180',
	'270',
	'flipped',
	'flipped-90',
	'flipped-180',
	'flipped-270'
];

export function resolveStrataSocketPath(): string | null {
	const explicit = (getEnv('STRATA_SOCKET') ?? '').trim();
	if (explicit) return explicit;
	const desktop = (getEnv('XDG_CURRENT_DESKTOP') ?? '').trim().toLowerCase();
	if (desktop !== 'strata') return null;
	const runtimeDir = getUserRuntimeDir();
	if (!runtimeDir) return null;
	const waylandDisplay = (getEnv('WAYLAND_DISPLAY') ?? '').trim() || 'wayland-0';
	const candidate = `${runtimeDir}/strata.${waylandDisplay}.sock`;
	return existsSync(candidate) ? candidate : null;
}

export async function sendStrataRequest<T = unknown>(
	sockPath: string,
	payload: Record<string, unknown>,
	activeRequests?: Set<AbortController>,
	timeoutMs = 2500
): Promise<T> {
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), timeoutMs);
	activeRequests?.add(ac);
	let sock: UnixSocket | null = null;
	try {
		sock = await connectUnix(sockPath, { signal: ac.signal, timeoutMs });
		await sock.writeLine(JSON.stringify(payload));
		for await (const line of sock.lines(ac.signal)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const parsed = JSON.parse(trimmed) as StrataIpcResponse<T>;
			if (parsed.status === 'error') {
				throw new Error(parsed.error ?? 'Strata IPC error');
			}
			return parsed.data as T;
		}
		throw new Error('Empty Strata IPC reply');
	} finally {
		clearTimeout(timer);
		activeRequests?.delete(ac);
		try {
			sock?.close();
		} catch {
			// ignore close failures
		}
	}
}

export function normalizeStrataTransform(raw: unknown): OutputTransform {
	if (typeof raw !== 'string') return 'normal';
	const normalized = raw.trim().toLowerCase() as OutputTransform;
	return VALID_TRANSFORMS.includes(normalized) ? normalized : 'normal';
}

export function parseKeyboardLayouts(layoutCsv: unknown): string[] {
	if (typeof layoutCsv !== 'string') return ['us'];
	const parsed = layoutCsv
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
	return parsed.length > 0 ? parsed : ['us'];
}

export function formatStrataAction(action: StrataActionWire | undefined): string {
	if (!action || typeof action !== 'object') return '';
	switch (action.type) {
		case 'spawn':
			return Array.isArray(action.argv) ? action.argv.map(String).join(' ') : 'spawn';
		case 'spawn-sh':
			return typeof action.command === 'string' ? action.command : 'spawn-sh';
		case 'focus-workspace':
			return `focus-workspace ${Number(action.index ?? 1)}`;
		case 'move-to-workspace':
			return `move-to-workspace ${Number(action.index ?? 1)}`;
		case 'set-state':
			return `set-state ${String(action.path ?? '')} ${JSON.stringify(action.value ?? null)}`;
		default:
			return String(action.type ?? '');
	}
}

function splitShellWords(input: string): string[] {
	const words: string[] = [];
	let cur = '';
	let quote: '"' | "'" | null = null;
	for (let i = 0; i < input.length; i++) {
		const ch = input[i]!;
		if (quote) {
			if (ch === quote) quote = null;
			else if (ch === '\\' && quote === '"' && i + 1 < input.length) cur += input[++i]!;
			else cur += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (/\s/.test(ch)) {
			if (cur) {
				words.push(cur);
				cur = '';
			}
		} else {
			cur += ch;
		}
	}
	if (cur) words.push(cur);
	return words;
}

export function parseStrataActionText(rawText: string): StrataActionWire {
	const trimmed = rawText.trim();
	if (trimmed.startsWith('{')) {
		const parsed = JSON.parse(trimmed) as StrataActionWire;
		if (parsed && typeof parsed.type === 'string') return parsed;
	}
	const parts = splitShellWords(trimmed);
	const head = (parts[0] ?? '').toLowerCase();
	switch (head) {
		case 'quit':
		case 'close-window':
		case 'focus-left':
		case 'focus-right':
		case 'focus-up':
		case 'focus-down':
		case 'move-left':
		case 'move-right':
		case 'focus-workspace-up':
		case 'focus-workspace-down':
		case 'move-to-workspace-up':
		case 'move-to-workspace-down':
		case 'maximize':
		case 'switch-preset-column-width':
		case 'center-column':
		case 'toggle-fullscreen':
		case 'toggle-floating':
		case 'toggle-overview':
			return { type: head };
		case 'set-column-width-delta':
			return { type: 'set-column-width-delta', delta: Number.parseFloat(parts[1] ?? '0') || 0 };
		case 'scroll-strip':
			return { type: 'scroll-strip', delta: Number.parseFloat(parts[1] ?? '0') || 0 };
		case 'fullscreen-window':
			return { type: 'toggle-fullscreen' };
		case 'toggle-window-floating':
			return { type: 'toggle-floating' };
		case 'switch-keyboard-layout': {
			const idx = parts[1] !== undefined ? Number.parseInt(parts[1], 10) : undefined;
			return Number.isFinite(idx) ? { type: 'switch-keyboard-layout', index: idx } : { type: 'switch-keyboard-layout' };
		}
		case 'focus-workspace':
			return { type: 'focus-workspace', index: Math.max(1, Number.parseInt(parts[1] ?? '1', 10) || 1) };
		case 'move-to-workspace':
			return { type: 'move-to-workspace', index: Math.max(1, Number.parseInt(parts[1] ?? '1', 10) || 1) };
		case 'spawn':
			return parts.length > 1
				? { type: 'spawn', argv: parts.slice(1) }
				: { type: 'spawn-sh', command: trimmed };
		default:
			if (trimmed.includes('|') || trimmed.includes('&&') || trimmed.includes(';') || trimmed.includes('$')) {
				return { type: 'spawn-sh', command: trimmed };
			}
			return parts.length > 0 ? { type: 'spawn', argv: parts } : { type: 'spawn-sh', command: trimmed };
	}
}

export function classifyStrataBindCategory(combo: string, actionStr: string): string {
	const low = actionStr.toLowerCase();
	if (low.includes('workspace')) return 'Workspaces';
	if (
		low.includes('window') ||
		low.includes('fullscreen') ||
		low.includes('floating') ||
		low.includes('focus-') ||
		low.includes('move-') ||
		low.includes('maximize')
	) {
		return 'Windows & Layout';
	}
	if (low.includes('sauce') || low.includes('overview') || low.includes('launcher')) {
		return 'Shell & Desktop';
	}
	if (/xf86|brightness|volume|audio|mute|media|print/i.test(combo) || low.includes('capture')) {
		return 'Media & Hardware';
	}
	return 'Apps & Commands';
}

export function formatStrataBinds(binds: Record<string, StrataActionWire> | undefined): BusKeybindEntry[] {
	if (!binds || typeof binds !== 'object') return [];
	const entries = Object.entries(binds).map(([key, actionObj]) => {
		const action = formatStrataAction(actionObj);
		return {
			key,
			action,
			title: '',
			category: classifyStrataBindCategory(key, action),
			allowWhenLocked: false,
			repeat: true,
			sourceFile: 'strata/state.json',
			isOverride: true,
			hasConflict: false
		};
	});
	const counts = new Map<string, number>();
	for (const e of entries) {
		const norm = e.key.trim().toLowerCase();
		counts.set(norm, (counts.get(norm) ?? 0) + 1);
	}
	return entries.map((e) => ({
		...e,
		hasConflict: (counts.get(e.key.trim().toLowerCase()) ?? 0) > 1
	}));
}
