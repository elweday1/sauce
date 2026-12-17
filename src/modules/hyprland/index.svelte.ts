/**
 * Hyprland Wayland Compositor Module (`src/modules/hyprland/index.svelte.ts`).
 *
 * Self-contained Wayland compositor backend implementing {@link CompositorContract}:
 * - Event-driven live updates over Hyprland's `.socket2.sock` Unix domain socket (0 Hz when idle)
 *   with 16 ms event coalescing, single-flight async state refresh, and exponential backoff reconnect.
 * - Full `wm:workspaces`, `wm:windows`, `wm:outputs`, `wm:state`, and `host:active-monitor` bus
 *   publishing plus `wm:*` intent handlers for bar, dock, displays, lock, and workspace surfaces.
 * - Output configuration (`outputConfig`), keyboard layouts (`keyboardLayouts`), keybinds (`keybinds`),
 *   session exit (`session`), and optional `hyprpicker` color picking (`colorPicker`).
 * - Compositor-agnostic `compositor:input`, `compositor:cursor`, and `compositor:keybinds` bus bridges
 *   applied live via `hyprctl` and persisted asynchronously to `~/.config/hypr/shell/*.conf`.
 * - Activates ONLY when `$HYPRLAND_INSTANCE_SIGNATURE` is set (`probe()`).
 */

import type { DoctorCheck, EventHandle, ModuleBehavior, ModuleContext } from '#host';
import {
	fileExistsSync,
	findProgramInPathSync,
	getEnv,
	getUserConfigDir,
	getUserRuntimeDir,
	readTextFileSync
} from '#host/env';
import { computeBackoffMs } from '#host/native';
import { monitors } from '#sys/desktop';
import { writeText } from '#sys/fs';
import { exec } from '#sys/process';
import { connectUnix, type UnixSocket } from '#sys/socket';

class DisposerBag {
	readonly #items = new Set<() => void>();

	add(fn: (() => void) | null | undefined): () => void {
		if (!fn) return () => {};
		this.#items.add(fn);
		return () => {
			this.#items.delete(fn);
			try {
				fn();
			} catch {
				// ignore
			}
		};
	}

	timeout(delayMs: number, fn: () => unknown): () => void {
		const cancel = () => {
			this.#items.delete(cancel);
			clearTimeout(id);
		};
		const id = setTimeout(() => {
			this.#items.delete(cancel);
			fn();
		}, Math.max(0, Math.round(delayMs)));
		this.#items.add(cancel);
		return cancel;
	}

	dispose(): void {
		for (const fn of [...this.#items]) {
			this.#items.delete(fn);
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}
}

async function execAsync(argv: readonly string[]): Promise<string> {
	const res = await exec(argv);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}
import type {
	CompositorColorPickerFacet,
	CompositorContract,
	CompositorKeybindsFacet,
	CompositorKeyboardLayoutsFacet,
	CompositorOutputConfigFacet,
	CompositorSessionFacet,
	KeybindEntry,
	OutputInfo,
	OutputMode,
	OutputTransform,
	WindowId,
	WindowInfo,
	WorkspaceId,
	WorkspaceInfo
} from './types.ts';

interface RawHyprMonitor {
	id?: number;
	name?: string;
	make?: string;
	model?: string;
	serial?: string;
	width?: number;
	height?: number;
	refreshRate?: number;
	x?: number;
	y?: number;
	scale?: number;
	transform?: number;
	focused?: boolean;
	disabled?: boolean;
	vrr?: boolean;
	activeWorkspace?: { id?: number; name?: string } | null;
	availableModes?: string[];
}

interface RawHyprWorkspace {
	id?: number;
	name?: string;
	monitor?: string;
	windows?: number;
}

interface RawHyprClient {
	address?: string;
	title?: string;
	class?: string;
	initialClass?: string;
	workspace?: { id?: number; name?: string } | null;
	monitor?: number;
	floating?: boolean;
	fullscreen?: boolean | number;
	pid?: number;
	focusHistoryID?: number;
}

interface RawHyprActiveWindow {
	address?: string;
}

interface RawHyprBind {
	locked?: boolean;
	repeat?: boolean;
	modmask?: number;
	key?: string;
	description?: string;
	dispatcher?: string;
	arg?: string;
}

interface RawHyprKeyboard {
	name?: string;
	layout?: string;
	active_keymap?: string;
	main?: boolean;
}

interface RawHyprDevices {
	keyboards?: RawHyprKeyboard[];
}

interface BusKeybindEntry {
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

interface CompositorInputState extends Record<string, unknown> {
	backend: string;
	writable: boolean;
	tapToClick: boolean;
	touchpadNaturalScroll: boolean;
	disableWhileTyping: boolean;
	touchpadLeftHanded: boolean;
	touchpadSpeed: number;
	touchpadAccelProfile: 'adaptive' | 'flat';
	mouseNaturalScroll: boolean;
	mouseLeftHanded: boolean;
	mouseSpeed: number;
	mouseAccelProfile: 'adaptive' | 'flat';
	repeatDelay: number;
	repeatRate: number;
	numlock: boolean;
	xkbLayout: string;
	xkbVariant: string;
	xkbOptions: string;
}

interface CompositorCursorState extends Record<string, unknown> {
	backend: string;
	writable: boolean;
	theme: string;
	size: number;
	hideWhenTyping: boolean;
}

const DEFAULT_INPUT_STATE: CompositorInputState = {
	backend: 'hyprland',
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

const DEFAULT_CURSOR_STATE: CompositorCursorState = {
	backend: 'hyprland',
	writable: true,
	theme: '',
	size: 24,
	hideWhenTyping: false
};

const REFRESH_TRIGGER_EVENTS = new Set([
	'workspace',
	'workspacev2',
	'focusedmon',
	'focusedmonv2',
	'activewindow',
	'activewindowv2',
	'openwindow',
	'closewindow',
	'movewindow',
	'movewindowv2',
	'windowtitle',
	'windowtitlev2',
	'fullscreen',
	'changefloatingmode',
	'urgent',
	'monitoradded',
	'monitoraddedv2',
	'monitorremoved',
	'monitorremovedv2',
	'createworkspace',
	'createworkspacev2',
	'destroyworkspace',
	'destroyworkspacev2',
	'moveworkspace',
	'moveworkspacev2',
	'renameworkspace',
	'minimized',
	'pin'
]);

const HYPR_TRANSFORM_NAMES: readonly OutputTransform[] = [
	'normal',
	'90',
	'180',
	'270',
	'flipped',
	'flipped-90',
	'flipped-180',
	'flipped-270'
];

function getHyprSig(): string {
	return (getEnv('HYPRLAND_INSTANCE_SIGNATURE') ?? '').trim();
}

function getHyprShellDir(): string | null {
	const cfg = getUserConfigDir();
	return cfg ? `${cfg}/hypr/shell` : null;
}

function resolveHyprSocket2Path(sig: string): string | null {
	if (!sig) return null;
	const runtimeDir = getUserRuntimeDir();
	const candidates = [
		...(runtimeDir ? [`${runtimeDir}/hypr/${sig}/.socket2.sock`] : []),
		`/tmp/hypr/${sig}/.socket2.sock`
	];
	for (const candidate of candidates) {
		if (fileExistsSync(candidate)) return candidate;
	}
	return null;
}

function sanitizeConfValue(value: unknown): string {
	return String(value ?? '').replace(/[\r\n\0]+/g, ' ').trim();
}

async function writeConfigFileAsync(filePath: string, content: string): Promise<boolean> {
	try {
		await writeText(filePath, content, { mkdir: true });
		return true;
	} catch {
		return false;
	}
}

async function hyprctlJson<T>(cmd: string): Promise<T | null> {
	try {
		const out = await execAsync(['hyprctl', cmd, '-j']);
		if (!out || !out.trim()) return null;
		return JSON.parse(out) as T;
	} catch {
		return null;
	}
}

function parseHyprTransform(raw: unknown): OutputTransform {
	if (typeof raw === 'string') {
		const normalized = raw.trim().toLowerCase() as OutputTransform;
		if (HYPR_TRANSFORM_NAMES.includes(normalized)) return normalized;
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed >= 0 && parsed < HYPR_TRANSFORM_NAMES.length) {
			return HYPR_TRANSFORM_NAMES[parsed]!;
		}
		return 'normal';
	}
	const idx = Number(raw);
	if (Number.isInteger(idx) && idx >= 0 && idx < HYPR_TRANSFORM_NAMES.length) {
		return HYPR_TRANSFORM_NAMES[idx]!;
	}
	return 'normal';
}

function toHyprTransformCode(transform: OutputTransform): number {
	const idx = HYPR_TRANSFORM_NAMES.indexOf(transform);
	return idx >= 0 ? idx : 0;
}

function isRotatedTransform(transform: OutputTransform): boolean {
	return (
		transform === '90' ||
		transform === '270' ||
		transform === 'flipped-90' ||
		transform === 'flipped-270'
	);
}

function parseHyprModes(
	availableModes: unknown,
	curWidth: number,
	curHeight: number,
	curRefreshHz: number
): OutputMode[] {
	if (!Array.isArray(availableModes)) return [];
	const out: OutputMode[] = [];
	const seen = new Set<string>();
	for (let i = 0; i < availableModes.length; i++) {
		const raw = String(availableModes[i] ?? '').trim();
		const m = raw.match(/^(\d+)x(\d+)@([\d.]+)Hz$/i);
		if (!m) continue;
		const width = Number.parseInt(m[1]!, 10);
		const height = Number.parseInt(m[2]!, 10);
		const refreshHz = +Number.parseFloat(m[3]!).toFixed(2);
		if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(refreshHz)) continue;
		const dedupKey = `${width}x${height}@${refreshHz.toFixed(2)}`;
		if (seen.has(dedupKey)) continue;
		seen.add(dedupKey);
		const current =
			width === curWidth && height === curHeight && Math.abs(refreshHz - curRefreshHz) < 0.6;
		out.push({
			width,
			height,
			refreshHz,
			preferred: out.length === 0,
			current
		});
	}
	return out;
}

function modmaskToPrefix(modmask: number): string[] {
	const mods: string[] = [];
	if ((modmask & 64) !== 0) mods.push('Mod');
	if ((modmask & 4) !== 0) mods.push('Ctrl');
	if ((modmask & 8) !== 0) mods.push('Alt');
	if ((modmask & 1) !== 0) mods.push('Shift');
	return mods;
}

function normalizeComboForConflict(combo: string): string {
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

function classifyHyprBindCategory(key: string, action: string): string {
	const lowerAct = action.toLowerCase();
	if (lowerAct.includes('sauce ') || lowerAct.includes('shell')) return 'Shell';
	if (
		key.includes('XF86') ||
		/\b(wpctl|pactl|pamixer|playerctl|brightnessctl)\b/.test(lowerAct)
	) {
		return 'Media & Hardware';
	}
	if (lowerAct.includes('workspace') || lowerAct.includes('movetoworkspace')) {
		return 'Workspaces';
	}
	if (lowerAct.startsWith('exec ')) return 'Apps & Commands';
	return 'Windows';
}

function parseComboToHyprModsAndKey(combo: string): { mods: string; key: string } | null {
	const parts = combo
		.split('+')
		.map((p) => p.trim())
		.filter(Boolean);
	const mainKey = parts.pop() ?? '';
	if (!mainKey) return null;
	const mods = parts
		.map((m) => {
			const lower = m.toLowerCase();
			if (lower === 'mod' || lower === 'super' || lower === 'meta') return 'SUPER';
			if (lower === 'ctrl' || lower === 'control') return 'CTRL';
			if (lower === 'alt') return 'ALT';
			if (lower === 'shift') return 'SHIFT';
			return m.toUpperCase();
		})
		.join(' ');
	return { mods, key: mainKey };
}

function formatHyprBindSpec(spec: { key: string; action: string }): {
	mods: string;
	key: string;
	dispatcher: string;
	arg: string;
} | null {
	const parsedKey = parseComboToHyprModsAndKey(spec.key);
	if (!parsedKey) return null;
	const { mods, key: mainKey } = parsedKey;

	const rawAction = sanitizeConfValue(spec.action);
	if (!rawAction) return null;

	const presetMap: Record<string, [string, string]> = {
		'close-window': ['killactive', ''],
		'fullscreen-window': ['fullscreen', '0'],
		'toggle-window-floating': ['togglefloating', ''],
		'focus-workspace-up': ['workspace', 'e-1'],
		'focus-workspace-down': ['workspace', 'e+1']
	};
	if (presetMap[rawAction]) {
		const [dispatcher, arg] = presetMap[rawAction]!;
		return { mods, key: mainKey, dispatcher, arg };
	}

	if (/^spawn(?:-sh)?\s+/.test(rawAction)) {
		const cmd = rawAction.replace(/^spawn(?:-sh)?\s+/, '').replace(/^"|"$/g, '').trim();
		return { mods, key: mainKey, dispatcher: 'exec', arg: cmd };
	}

	if (rawAction.includes(',')) {
		const comma = rawAction.indexOf(',');
		return {
			mods,
			key: mainKey,
			dispatcher: rawAction.slice(0, comma).trim(),
			arg: rawAction.slice(comma + 1).trim()
		};
	}

	const firstSpace = rawAction.indexOf(' ');
	const firstToken = (firstSpace >= 0 ? rawAction.slice(0, firstSpace) : rawAction).toLowerCase();
	const knownDispatchers = new Set([
		'exec',
		'execr',
		'killactive',
		'closewindow',
		'workspace',
		'movetoworkspace',
		'movetoworkspacesilent',
		'togglefloating',
		'fullscreen',
		'dpms',
		'exit',
		'movefocus',
		'movewindow',
		'resizeactive',
		'cyclewindow',
		'swapnext',
		'togglesplit',
		'pseudo',
		'pin',
		'togglespecialworkspace',
		'submap'
	]);
	if (knownDispatchers.has(firstToken)) {
		return {
			mods,
			key: mainKey,
			dispatcher: firstToken,
			arg: firstSpace >= 0 ? rawAction.slice(firstSpace + 1).trim() : ''
		};
	}

	return { mods, key: mainKey, dispatcher: 'exec', arg: rawAction };
}

function loadPersistedInputConf(base: CompositorInputState): CompositorInputState {
	const dir = getHyprShellDir();
	if (!dir) return base;
	const raw = readTextFileSync(`${dir}/input.conf`);
	if (!raw) return base;

	const next: CompositorInputState = { ...base };
	const readBool = (val: string) => val.trim().toLowerCase() === 'true' || val.trim() === '1';

	for (const line of raw.split('\n')) {
		const m = line.match(/^\s*([a-z0-9_-]+)\s*=\s*(.*)$/i);
		if (!m) continue;
		const k = m[1]!.toLowerCase();
		const v = m[2]!.trim();
		switch (k) {
			case 'kb_layout':
				next.xkbLayout = v || 'us';
				break;
			case 'kb_variant':
				next.xkbVariant = v;
				break;
			case 'kb_options':
				next.xkbOptions = v;
				break;
			case 'repeat_delay': {
				const n = Number.parseInt(v, 10);
				if (Number.isFinite(n) && n > 0) next.repeatDelay = n;
				break;
			}
			case 'repeat_rate': {
				const n = Number.parseInt(v, 10);
				if (Number.isFinite(n) && n > 0) next.repeatRate = n;
				break;
			}
			case 'numlock_by_default':
				next.numlock = readBool(v);
				break;
			case 'sensitivity': {
				const n = Number.parseFloat(v);
				if (Number.isFinite(n)) next.mouseSpeed = n;
				break;
			}
			case 'accel_profile':
				next.mouseAccelProfile = v === 'flat' ? 'flat' : 'adaptive';
				break;
			case 'left_handed':
				next.mouseLeftHanded = readBool(v);
				break;
			case 'tap-to-click':
				next.tapToClick = readBool(v);
				break;
			case 'natural_scroll':
				next.touchpadNaturalScroll = readBool(v);
				break;
			case 'disable_while_typing':
				next.disableWhileTyping = readBool(v);
				break;
		}
	}
	return next;
}

function loadPersistedCursorConf(base: CompositorCursorState): CompositorCursorState {
	const dir = getHyprShellDir();
	if (!dir) return base;
	const raw = readTextFileSync(`${dir}/cursor.conf`);
	if (!raw) return base;
	const next: CompositorCursorState = { ...base };
	for (const line of raw.split('\n')) {
		const themeMatch = line.match(/HYPRCURSOR_THEME\s*,\s*(.+)$/);
		if (themeMatch) next.theme = themeMatch[1]!.trim();
		const sizeMatch = line.match(/HYPRCURSOR_SIZE\s*,\s*(\d+)/);
		if (sizeMatch) {
			const sz = Number.parseInt(sizeMatch[1]!, 10);
			if (Number.isFinite(sz) && sz > 0) next.size = sz;
		}
	}
	return next;
}

function boolMapsEqual(a: Record<string, boolean>, b: Record<string, boolean>): boolean {
	const keysA = Object.keys(a);
	const keysB = Object.keys(b);
	if (keysA.length !== keysB.length) return false;
	for (const k of keysA) {
		if (a[k] !== b[k]) return false;
	}
	return true;
}

class HyprlandCompositorProvider implements CompositorContract {
	readonly id = 'hyprland';
	readonly name = 'hyprland';

	#ctx: ModuleContext;
	#scope = new DisposerBag();
	#started = false;
	#generation = 0;

	#workspaces = $state.raw<WorkspaceInfo[]>([]);
	#windows = $state.raw<WindowInfo[]>([]);
	#outputs = $state.raw<OutputInfo[]>([]);
	#focusedOutputName = $state<string | null>(null);
	#focusedWindowId = $state<WindowId | null>(null);
	#activeWorkspaceId = $state<WorkspaceId | null>(null);
	#activeWorkspaceByOutput = new Map<string, WorkspaceId>();
	#maximizedByOutput: Record<string, boolean> = {};
	#maxOrTiledByOutput: Record<string, boolean> = {};

	// Keyboard layouts
	#keyboardNames = $state.raw<string[]>([]);
	#keyboardIdx = $state<number>(0);
	#primaryKeyboardName: string | null = null;

	// Socket2 event stream state
	#streamSock: UnixSocket | null = null;
	#streamAbort: AbortController | null = null;
	#cancelReconnectTimer: (() => void) | null = null;
	#cancelRefreshTimer: (() => void) | null = null;
	#reconnectAttempt = 0;
	#refreshInFlight = false;
	#refreshQueued = false;
	#lastEmittedActiveMonitor: string | null = null;

	// Bus emitters for wm:* topics
	#wsHandle: EventHandle<Record<string, unknown>> | null = null;
	#winHandle: EventHandle<Record<string, unknown>> | null = null;
	#outHandle: EventHandle<Record<string, unknown>> | null = null;
	#stateHandle: EventHandle<Record<string, unknown>> | null = null;
	#persistedMonitors = new Map<string, string>();

	readonly keyboardLayouts: CompositorKeyboardLayoutsFacet;
	readonly outputConfig: CompositorOutputConfigFacet;
	readonly keybinds: CompositorKeybindsFacet;
	readonly session: CompositorSessionFacet;
	readonly colorPicker?: CompositorColorPickerFacet;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		const self = this;

		this.keyboardLayouts = {
			get names(): string[] {
				return self.#keyboardNames;
			},
			get currentIdx(): number {
				return self.#keyboardIdx;
			},
			get currentName(): string {
				return self.#keyboardNames[self.#keyboardIdx] ?? self.#keyboardNames[0] ?? '';
			},
			async switchNext(): Promise<void> {
				const kb = self.#primaryKeyboardName ?? 'current';
				await execAsync(['hyprctl', 'switchxkblayout', kb, 'next']);
				self.#scheduleRefresh(40);
			},
			async switchTo(idx: number): Promise<void> {
				const kb = self.#primaryKeyboardName ?? 'current';
				const clamped = Math.max(0, Math.round(idx));
				await execAsync(['hyprctl', 'switchxkblayout', kb, String(clamped)]);
				self.#scheduleRefresh(40);
			}
		};

		this.outputConfig = {
			async setMode(output: string, width: number, height: number, refreshHz?: number): Promise<void> {
				const cur = self.#outputs.find((o) => o.name === output);
				const w = Math.max(1, Math.round(width));
				const h = Math.max(1, Math.round(height));
				const hz =
					typeof refreshHz === 'number' && Number.isFinite(refreshHz) && refreshHz > 0
						? refreshHz
						: cur?.refreshHz ?? 60;
				const pos = cur ? `${Math.round(cur.x)}x${Math.round(cur.y)}` : 'auto';
				const scale = cur && cur.scale > 0 ? String(cur.scale) : 'auto';
				const tCode = cur ? toHyprTransformCode(cur.transform) : 0;
				const rule = `${output},${w}x${h}@${hz.toFixed(2)},${pos},${scale}${tCode ? `,transform,${tCode}` : ''}`;
				await execAsync(['hyprctl', 'keyword', 'monitor', rule]);
				self.#scheduleRefresh(50);
			},
			async setScale(output: string, scale: number): Promise<void> {
				const clamped = Math.max(0.25, Math.min(4.0, Number(scale)));
				const cur = self.#outputs.find((o) => o.name === output);
				const modePart = cur ? self.#formatCurrentModeSpec(cur) : 'preferred';
				const pos = cur ? `${Math.round(cur.x)}x${Math.round(cur.y)}` : 'auto';
				const tCode = cur ? toHyprTransformCode(cur.transform) : 0;
				const rule = `${output},${modePart},${pos},${clamped}${tCode ? `,transform,${tCode}` : ''}`;
				await execAsync(['hyprctl', 'keyword', 'monitor', rule]);
				self.#scheduleRefresh(50);
			},
			async setTransform(output: string, transform: OutputTransform): Promise<void> {
				const cur = self.#outputs.find((o) => o.name === output);
				const modePart = cur ? self.#formatCurrentModeSpec(cur) : 'preferred';
				const pos = cur ? `${Math.round(cur.x)}x${Math.round(cur.y)}` : 'auto';
				const scale = cur && cur.scale > 0 ? String(cur.scale) : 'auto';
				const tCode = toHyprTransformCode(transform);
				const rule = `${output},${modePart},${pos},${scale},transform,${tCode}`;
				await execAsync(['hyprctl', 'keyword', 'monitor', rule]);
				self.#scheduleRefresh(50);
			},
			async setVrr(_output: string, enabled: boolean, onDemand = false): Promise<void> {
				const mode = !enabled ? '0' : onDemand ? '2' : '1';
				await execAsync(['hyprctl', 'keyword', 'misc:vrr', mode]);
				self.#scheduleRefresh(50);
			},
			async setPosition(output: string, x: number, y: number): Promise<void> {
				const cur = self.#outputs.find((o) => o.name === output);
				const modePart = cur ? self.#formatCurrentModeSpec(cur) : 'preferred';
				const scale = cur && cur.scale > 0 ? String(cur.scale) : 'auto';
				const tCode = cur ? toHyprTransformCode(cur.transform) : 0;
				const rule = `${output},${modePart},${Math.round(x)}x${Math.round(y)},${scale}${tCode ? `,transform,${tCode}` : ''}`;
				await execAsync(['hyprctl', 'keyword', 'monitor', rule]);
				self.#scheduleRefresh(50);
			},
			async setEnabled(output: string, enabled: boolean): Promise<void> {
				if (!enabled) {
					await execAsync(['hyprctl', 'keyword', 'monitor', `${output},disable`]);
				} else {
					const cur = self.#outputs.find((o) => o.name === output);
					const modePart = cur ? self.#formatCurrentModeSpec(cur) : 'preferred';
					const pos = cur ? `${Math.round(cur.x)}x${Math.round(cur.y)}` : 'auto';
					const scale = cur && cur.scale > 0 ? String(cur.scale) : 'auto';
					await execAsync(['hyprctl', 'keyword', 'monitor', `${output},${modePart},${pos},${scale}`]);
				}
				self.#scheduleRefresh(50);
			}
		};

		this.keybinds = {
			async listKeybinds(): Promise<KeybindEntry[]> {
				const binds = await self.#fetchFormattedBinds();
				return binds.map((b) => ({
					combo: b.key,
					action: b.action,
					description: b.title || undefined,
					category: b.category,
					allowWhenLocked: b.allowWhenLocked || undefined
				}));
			}
		};

		this.session = {
			async quit(): Promise<void> {
				await execAsync(['hyprctl', 'dispatch', 'exit']);
			}
		};

		if (findProgramInPathSync('hyprpicker')) {
			this.colorPicker = {
				async pickColor(): Promise<string | null> {
					try {
						const out = await execAsync(['hyprpicker', '-n']);
						const trimmed = out.trim();
						return /^#[0-9a-f]{3,8}$/i.test(trimmed) ? trimmed : null;
					} catch {
						return null;
					}
				}
			};
		}
	}

	#formatCurrentModeSpec(out: OutputInfo): string {
		const curMode = out.modes.find((m) => m.current) ?? out.modes.find((m) => m.preferred);
		if (curMode) {
			return `${curMode.width}x${curMode.height}@${curMode.refreshHz.toFixed(2)}`;
		}
		const scale = out.scale > 0 ? out.scale : 1;
		const rotated = isRotatedTransform(out.transform);
		const w = Math.round((rotated ? out.height : out.width) * scale);
		const h = Math.round((rotated ? out.width : out.height) * scale);
		if (w > 0 && h > 0) {
			return `${w}x${h}@${(out.refreshHz || 60).toFixed(2)}`;
		}
		return 'preferred';
	}

	get workspaces(): WorkspaceInfo[] {
		return this.#workspaces;
	}
	get windows(): WindowInfo[] {
		return this.#windows;
	}
	get outputs(): OutputInfo[] {
		return this.#outputs;
	}
	get focusedOutput(): OutputInfo | null {
		return this.#outputs.find((o) => o.name === this.#focusedOutputName) ?? this.#outputs[0] ?? null;
	}
	get focusedWindow(): WindowInfo | null {
		return this.#windows.find((w) => w.id === this.#focusedWindowId) ?? null;
	}
	get activeWorkspace(): WorkspaceInfo | null {
		return this.#workspaces.find((w) => w.id === this.#activeWorkspaceId) ?? null;
	}
	get isFullscreen(): boolean {
		return Boolean(this.focusedWindow?.fullscreen);
	}
	hasMaximizedOn(outputName?: string | null): boolean {
		const target = outputName ?? this.#focusedOutputName;
		if (!target) return false;
		return Boolean(this.#maximizedByOutput[target]);
	}
	hasMaximizedOrTiledOn(outputName?: string | null): boolean {
		const target = outputName ?? this.#focusedOutputName;
		if (!target) return false;
		return Boolean(this.#maxOrTiledByOutput[target]);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		this.#generation += 1;

		this.#ctx.scope.add(() => this.stop());

		// Watch monitor hotplug/unplug via #sys/desktop
		this.#scope.add(
			monitors.subscribe(() => {
				if (!this.#started) return;
				this.#scheduleRefresh(60);
			})
		);

		this.#installWmBusBridge();
		this.#attachConfigBridges();
		await this.#refreshState();
		void this.#connectEventStream();
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#generation += 1;
		this.#refreshInFlight = false;
		this.#refreshQueued = false;
		this.#lastEmittedActiveMonitor = null;
		this.#activeWorkspaceByOutput.clear();
		this.#persistedMonitors.clear();
		this.#maximizedByOutput = {};
		this.#maxOrTiledByOutput = {};
		this.#closeEventStream();
		this.#scope.dispose();
		this.#wsHandle = null;
		this.#winHandle = null;
		this.#outHandle = null;
		this.#stateHandle = null;
	}

	#installWmBusBridge(): void {
		const ctx = this.#ctx;
		if (!ctx.register || !ctx.on) return;

		const emitWorkspaces = ctx.register('wm:workspaces', {
			id: 'hyprland-workspaces',
			retain: true,
			singleton: true
		});
		const emitWindows = ctx.register('wm:windows', {
			id: 'hyprland-windows',
			retain: true,
			singleton: true
		});
		const emitOutputs = ctx.register('wm:outputs', {
			id: 'hyprland-outputs',
			retain: true,
			singleton: true
		});
		const emitState = ctx.register('wm:state', {
			id: 'hyprland-state',
			retain: true,
			singleton: true
		});

		this.#wsHandle = emitWorkspaces({ workspaces: this.#workspaces, activeWorkspaceId: this.#activeWorkspaceId });
		this.#winHandle = emitWindows({ windows: this.#windows, focusedWindow: this.focusedWindow });
		this.#outHandle = emitOutputs({ outputs: this.#outputs, focusedOutput: this.focusedOutput });
		this.#stateHandle = emitState(this.#buildWmStatePayload());

		this.#scope.add(() => {
			this.#wsHandle?.dispose?.('stopped');
			this.#winHandle?.dispose?.('stopped');
			this.#outHandle?.dispose?.('stopped');
			this.#stateHandle?.dispose?.('stopped');
			emitWorkspaces.dispose();
			emitWindows.dispose();
			emitOutputs.dispose();
			emitState.dispose();
		});

		this.#scope.add(
			ctx.on<{ id?: WorkspaceId }>('wm:focus-workspace', (p) => {
				if (p?.id !== undefined) void this.focusWorkspace(p.id).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:focus-window', (p) => {
				if (p?.id !== undefined) void this.focusWindow(p.id).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:close-window', (p) => {
				if (p?.id !== undefined) void this.closeWindow(p.id).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{ windowId?: WindowId; workspaceId?: WorkspaceId }>(
				'wm:move-window-to-workspace',
				(p) => {
					if (p?.windowId !== undefined && p?.workspaceId !== undefined) {
						void this.moveWindowToWorkspace(p.windowId, p.workspaceId).catch(() => {});
					}
				}
			)
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:toggle-floating', (p) => {
				void this.toggleWindowFloating(p?.id).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{ id?: WindowId }>('wm:toggle-fullscreen', (p) => {
				void this.toggleWindowFullscreen(p?.id).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{ on?: boolean }>('wm:outputs-power', (p) => {
				if (typeof p?.on === 'boolean') void this.setOutputsPower(p.on).catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{ index?: number }>('wm:switch-keyboard', (p) => {
				if (typeof p?.index === 'number') {
					void this.keyboardLayouts.switchTo(p.index).catch(() => {});
				} else {
					void this.keyboardLayouts.switchNext().catch(() => {});
				}
			})
		);
		this.#scope.add(
			ctx.on('wm:quit', () => {
				void this.session.quit().catch(() => {});
			})
		);
		this.#scope.add(
			ctx.on<{
				output?: string;
				scale?: number;
				mode?: { width: number; height: number; refreshHz?: number };
				position?: { x: number; y: number };
				transform?: OutputTransform;
				vrr?: boolean;
				vrrOnDemand?: boolean;
				enabled?: boolean;
			}>('wm:configure-output', (p) => {
				if (!p?.output) return;
				if (typeof p.scale === 'number') {
					void this.outputConfig.setScale(p.output, p.scale).catch(() => {});
				}
				if (p.mode) {
					void this.outputConfig
						.setMode(p.output, p.mode.width, p.mode.height, p.mode.refreshHz)
						.catch(() => {});
				}
				if (
					p.position &&
					typeof p.position.x === 'number' &&
					typeof p.position.y === 'number'
				) {
					void this.outputConfig
						.setPosition(p.output, Math.round(p.position.x), Math.round(p.position.y))
						.catch(() => {});
				}
				if (p.transform) {
					void this.outputConfig.setTransform(p.output, p.transform).catch(() => {});
				}
				if (typeof p.vrr === 'boolean') {
					void this.outputConfig
						.setVrr(p.output, p.vrr, Boolean(p.vrrOnDemand))
						.catch(() => {});
				}
				if (typeof p.enabled === 'boolean') {
					void this.outputConfig.setEnabled(p.output, p.enabled).catch(() => {});
				}
			})
		);
	}

	#buildWmStatePayload(): Record<string, unknown> {
		return {
			backend: 'hyprland',
			isFullscreen: this.isFullscreen,
			overviewOpen: false,
			overviewSupported: false,
			keyboardLayouts: this.#keyboardNames,
			keyboardLayoutIdx: this.#keyboardIdx,
			screencasting: false,
			screencastCasts: [],
			maximizedByOutput: this.#maximizedByOutput,
			maxOrTiledByOutput: this.#maxOrTiledByOutput
		};
	}

	#publishWmBus(): void {
		this.#wsHandle?.emit?.({
			workspaces: this.#workspaces,
			activeWorkspaceId: this.#activeWorkspaceId
		});
		this.#winHandle?.emit?.({
			windows: this.#windows,
			focusedWindow: this.focusedWindow
		});
		this.#outHandle?.emit?.({
			outputs: this.#outputs,
			focusedOutput: this.focusedOutput
		});
		this.#stateHandle?.emit?.(this.#buildWmStatePayload());

		const nextConnector = this.focusedOutput?.name ?? null;
		if (nextConnector !== this.#lastEmittedActiveMonitor) {
			this.#lastEmittedActiveMonitor = nextConnector;
			this.#ctx.emit('host:active-monitor', { connector: nextConnector });
		}
	}

	/* ---------- Event-Driven Socket2 Listener (0 Hz when idle) ---------- */

	#closeEventStream(): void {
		if (this.#cancelReconnectTimer) {
			this.#cancelReconnectTimer();
			this.#cancelReconnectTimer = null;
		}
		if (this.#cancelRefreshTimer) {
			this.#cancelRefreshTimer();
			this.#cancelRefreshTimer = null;
		}
		try {
			this.#streamAbort?.abort();
		} catch {
			// ignore
		}
		this.#streamAbort = null;
		try {
			this.#streamSock?.close();
		} catch {
			// ignore
		}
		this.#streamSock = null;
	}

	#scheduleReconnect(): void {
		if (!this.#started || this.#cancelReconnectTimer) return;
		this.#closeEventStream();
		const delay = computeBackoffMs(this.#reconnectAttempt, 500, 8000);
		this.#reconnectAttempt += 1;
		this.#cancelReconnectTimer = this.#scope.timeout(delay, () => {
			this.#cancelReconnectTimer = null;
			if (this.#started) {
				void this.#connectEventStream();
			}
		});
	}

	#scheduleRefresh(delayMs = 16): void {
		if (!this.#started || this.#cancelRefreshTimer) return;
		this.#cancelRefreshTimer = this.#scope.timeout(delayMs, () => {
			this.#cancelRefreshTimer = null;
			if (this.#started) {
				void this.#refreshState();
			}
		});
	}

	async #connectEventStream(): Promise<void> {
		if (!this.#started) return;
		const sig = getHyprSig();
		const sockPath = resolveHyprSocket2Path(sig);
		if (!sockPath) return;

		this.#closeEventStream();
		const ac = new AbortController();
		this.#streamAbort = ac;

		try {
			const sock = await connectUnix(sockPath, { signal: ac.signal });
			if (!this.#started || ac.signal.aborted) {
				sock.close();
				return;
			}
			this.#streamSock = sock;
			this.#reconnectAttempt = 0;

			for await (const line of sock.lines(ac.signal)) {
				if (!this.#started || ac.signal.aborted) break;
				this.#handleSocket2Line(line);
			}
			if (this.#started && !ac.signal.aborted) {
				this.#scheduleReconnect();
			}
		} catch {
			if (this.#started && !ac.signal.aborted) {
				this.#scheduleReconnect();
			}
		}
	}

	#handleSocket2Line(line: string): void {
		const sep = line.indexOf('>>');
		if (sep <= 0) return;
		const eventName = line.slice(0, sep);
		const payload = line.slice(sep + 2);

		if (eventName === 'activelayout') {
			const comma = payload.indexOf(',');
			if (comma >= 0) {
				const layoutName = payload.slice(comma + 1).trim();
				const idx = this.#keyboardNames.findIndex((n) => n === layoutName);
				if (idx >= 0) {
					this.#keyboardIdx = idx;
				} else if (layoutName) {
					this.#keyboardNames = [layoutName];
					this.#keyboardIdx = 0;
				}
				this.#stateHandle?.emit?.(this.#buildWmStatePayload());
				this.#ctx.emit('compositor:keyboard-layout-switched', {
					idx: this.#keyboardIdx,
					name: layoutName
				});
			}
			this.#scheduleRefresh(40);
			return;
		}

		if (eventName === 'configreloaded') {
			this.#ctx.emit('compositor:refresh-config', {});
			this.#scheduleRefresh(40);
			return;
		}

		if (REFRESH_TRIGGER_EVENTS.has(eventName)) {
			this.#scheduleRefresh(16);
		}
	}

	/* ---------- Single-Flight State Refresh ---------- */

	async #refreshState(): Promise<void> {
		if (!this.#started) return;
		if (this.#refreshInFlight) {
			this.#refreshQueued = true;
			return;
		}
		this.#refreshInFlight = true;
		const gen = this.#generation;

		try {
			const [mons, wss, clients, activeWin, devices] = await Promise.all([
				hyprctlJson<RawHyprMonitor[]>('monitors'),
				hyprctlJson<RawHyprWorkspace[]>('workspaces'),
				hyprctlJson<RawHyprClient[]>('clients'),
				hyprctlJson<RawHyprActiveWindow>('activewindow'),
				hyprctlJson<RawHyprDevices>('devices')
			]);

			if (!this.#started || gen !== this.#generation) return;

			if (Array.isArray(mons)) {
				this.#activeWorkspaceByOutput.clear();
				const focusedMon = mons.find((m) => Boolean(m.focused));
				if (focusedMon?.name) {
					this.#focusedOutputName = String(focusedMon.name);
				} else if (mons.length > 0 && mons[0]?.name) {
					this.#focusedOutputName = String(mons[0].name);
				} else {
					this.#focusedOutputName = null;
				}

				if (focusedMon?.activeWorkspace?.id !== undefined) {
					this.#activeWorkspaceId = Number(focusedMon.activeWorkspace.id);
				}

				this.#outputs = mons.map((m) => {
					const name = String(m.name ?? '');
					const make = String(m.make ?? '');
					const model = String(m.model ?? '');
					const serial = String(m.serial ?? '');
					const scale = Number(m.scale ?? 1) > 0 ? Number(m.scale) : 1;
					const transform = parseHyprTransform(m.transform);
					const rawWidth = Number(m.width ?? 1920);
					const rawHeight = Number(m.height ?? 1080);
					const refreshHz = +Number(m.refreshRate ?? 60).toFixed(2);
					const rotated = isRotatedTransform(transform);
					const logicalW = Math.round((rotated ? rawHeight : rawWidth) / scale);
					const logicalH = Math.round((rotated ? rawWidth : rawHeight) / scale);
					const activeWsId = m.activeWorkspace?.id;
					if (name && typeof activeWsId === 'number' && Number.isFinite(activeWsId)) {
						this.#activeWorkspaceByOutput.set(name, activeWsId);
					}

					return {
						name,
						make,
						model,
						serial,
						edidKey: `${make}:${model}:${serial || name}`,
						width: logicalW,
						height: logicalH,
						refreshHz,
						scale,
						x: Number(m.x ?? 0),
						y: Number(m.y ?? 0),
						focused: Boolean(m.focused),
						enabled: !m.disabled,
						vrrSupported: !m.disabled,
						vrrEnabled: Boolean(m.vrr),
						transform,
						modes: parseHyprModes(m.availableModes, rawWidth, rawHeight, refreshHz)
					};
				});
			}

			if (Array.isArray(wss)) {
				this.#workspaces = wss
					.filter((w) => Number(w.id) > 0)
					.map((w) => {
						const id = Number(w.id);
						const output = String(w.monitor ?? '');
						const activeOnOutput = output
							? this.#activeWorkspaceByOutput.get(output) === id
							: id === this.#activeWorkspaceId;
						return {
							id,
							idx: id,
							name: String(w.name ?? id),
							output,
							active: Boolean(activeOnOutput || id === this.#activeWorkspaceId),
							focused: id === this.#activeWorkspaceId,
							urgent: false,
							windowCount: Number(w.windows ?? 0)
						};
					})
					.sort((a, b) => a.idx - b.idx);
			}

			if (Array.isArray(clients)) {
				const focusedAddr = String(activeWin?.address ?? '');
				this.#focusedWindowId = focusedAddr || null;
				const monByIdx = new Map<number, string>();
				if (Array.isArray(mons)) {
					for (const m of mons) {
						monByIdx.set(Number(m.id ?? -1), String(m.name ?? ''));
					}
				}
				this.#windows = clients.map((c) => {
					const address = String(c.address ?? '');
					return {
						id: address,
						title: String(c.title ?? ''),
						appId: String(c.class ?? c.initialClass ?? ''),
						workspaceId: Number(c.workspace?.id ?? 1),
						output: monByIdx.get(Number(c.monitor ?? -1)) ?? this.#focusedOutputName ?? '',
						focused: focusedAddr ? address === focusedAddr : c.focusHistoryID === 0,
						floating: Boolean(c.floating),
						fullscreen: Boolean(c.fullscreen),
						urgent: false,
						pid: typeof c.pid === 'number' && c.pid > 0 ? c.pid : undefined
					};
				});
			}

			if (devices && Array.isArray(devices.keyboards) && devices.keyboards.length > 0) {
				const kb = devices.keyboards.find((k) => k.main) ?? devices.keyboards[0]!;
				this.#primaryKeyboardName = kb.name ?? null;
				const layouts = String(kb.layout ?? '')
					.split(',')
					.map((s) => s.trim())
					.filter(Boolean);
				const activeName = String(kb.active_keymap ?? '').trim();
				if (layouts.length > 0) {
					this.#keyboardNames = layouts;
					const matchedIdx = layouts.findIndex(
						(l) => activeName.toLowerCase().includes(l.toLowerCase()) || l.toLowerCase() === activeName.toLowerCase()
					);
					this.#keyboardIdx = matchedIdx >= 0 ? matchedIdx : 0;
				} else if (activeName) {
					this.#keyboardNames = [activeName];
					this.#keyboardIdx = 0;
				}
			}

			this.#recomputeOutputLayoutFlags();
			this.#publishWmBus();
		} finally {
			this.#refreshInFlight = false;
			if (this.#refreshQueued && this.#started) {
				this.#refreshQueued = false;
				this.#scheduleRefresh(16);
			}
		}
	}

	#recomputeOutputLayoutFlags(): void {
		const nextMax: Record<string, boolean> = {};
		const nextMaxOrTiled: Record<string, boolean> = {};

		for (const out of this.#outputs) {
			if (!out.name) continue;
			const activeWsId = this.#activeWorkspaceByOutput.get(out.name) ?? this.#activeWorkspaceId;
			if (activeWsId === null) continue;
			for (const w of this.#windows) {
				if (w.output !== out.name || w.workspaceId !== activeWsId) continue;
				if (w.fullscreen) {
					nextMax[out.name] = true;
					nextMaxOrTiled[out.name] = true;
					break;
				}
				if (!w.floating) {
					nextMaxOrTiled[out.name] = true;
				}
			}
		}

		if (!boolMapsEqual(this.#maximizedByOutput, nextMax)) {
			this.#maximizedByOutput = nextMax;
		}
		if (!boolMapsEqual(this.#maxOrTiledByOutput, nextMaxOrTiled)) {
			this.#maxOrTiledByOutput = nextMaxOrTiled;
		}
	}

	/* ---------- Keybind & Config Bus Bridges ---------- */

	async #fetchFormattedBinds(): Promise<BusKeybindEntry[]> {
		const raw = (await hyprctlJson<RawHyprBind[]>('binds')) ?? [];
		const formatted = raw
			.filter((b) => Boolean(b?.key))
			.map((b) => {
				const key = [...modmaskToPrefix(Number(b.modmask ?? 0)), String(b.key)].join('+');
				const action = `${b.dispatcher ?? ''} ${b.arg ?? ''}`.trim();
				return {
					key,
					action,
					title: String(b.description ?? ''),
					category: classifyHyprBindCategory(key, action),
					allowWhenLocked: Boolean(b.locked),
					repeat: Boolean(b.repeat),
					sourceFile: 'hyprland.conf',
					isOverride: false,
					hasConflict: false
				};
			});

		const counts = new Map<string, number>();
		for (const b of formatted) {
			const norm = normalizeComboForConflict(b.key);
			if (norm) counts.set(norm, (counts.get(norm) ?? 0) + 1);
		}
		return formatted.map((b) => ({
			...b,
			hasConflict: (counts.get(normalizeComboForConflict(b.key)) ?? 0) > 1
		}));
	}

	#attachConfigBridges(): void {
		const emitInput = this.#ctx.register?.<Record<string, unknown>>('compositor:input', {
			retain: true,
			singleton: true
		});
		const emitCursor = this.#ctx.register?.<Record<string, unknown>>('compositor:cursor', {
			retain: true,
			singleton: true
		});
		const emitKeybinds = this.#ctx.register?.<Record<string, unknown>>('compositor:keybinds', {
			retain: true,
			singleton: true
		});

		let inputState: CompositorInputState = loadPersistedInputConf(DEFAULT_INPUT_STATE);
		let cursorState: CompositorCursorState = loadPersistedCursorConf(DEFAULT_CURSOR_STATE);

		let inputHandle = emitInput?.(inputState);
		let cursorHandle = emitCursor?.(cursorState);
		let keybindsHandle: EventHandle<Record<string, unknown>> | undefined;

		const publishBinds = async () => {
			const gen = this.#generation;
			const binds = await this.#fetchFormattedBinds();
			if (!this.#started || gen !== this.#generation) return;
			if (keybindsHandle && !keybindsHandle.disposed) {
				keybindsHandle.emit({ backend: 'hyprland', writable: true, binds });
			} else {
				keybindsHandle = emitKeybinds?.({ backend: 'hyprland', writable: true, binds });
			}
		};

		const persistInput = () => {
			const dir = getHyprShellDir();
			if (!dir) return;
			const lines = [
				'# Auto-managed by Sauce (modules/hyprland)',
				'input {',
				`  kb_layout = ${sanitizeConfValue(inputState.xkbLayout)}`,
				`  kb_variant = ${sanitizeConfValue(inputState.xkbVariant)}`,
				`  kb_options = ${sanitizeConfValue(inputState.xkbOptions)}`,
				`  repeat_delay = ${Math.round(Number(inputState.repeatDelay))}`,
				`  repeat_rate = ${Math.round(Number(inputState.repeatRate))}`,
				`  numlock_by_default = ${Boolean(inputState.numlock)}`,
				`  sensitivity = ${Number(inputState.mouseSpeed).toFixed(2)}`,
				`  accel_profile = ${inputState.mouseAccelProfile === 'flat' ? 'flat' : 'adaptive'}`,
				`  left_handed = ${Boolean(inputState.mouseLeftHanded)}`,
				`  natural_scroll = ${Boolean(inputState.mouseNaturalScroll)}`,
				'  touchpad {',
				`    tap-to-click = ${Boolean(inputState.tapToClick)}`,
				`    natural_scroll = ${Boolean(inputState.touchpadNaturalScroll)}`,
				`    disable_while_typing = ${Boolean(inputState.disableWhileTyping)}`,
				'  }',
				'}'
			];
			void writeConfigFileAsync(`${dir}/input.conf`, `${lines.join('\n')}\n`);
		};

		const persistCursor = () => {
			const dir = getHyprShellDir();
			if (!dir) return;
			const theme = sanitizeConfValue(cursorState.theme);
			const size = Math.max(12, Math.min(96, Math.round(Number(cursorState.size) || 24)));
			const lines = [
				'# Auto-managed by Sauce (modules/hyprland)',
				...(theme ? [`env = HYPRCURSOR_THEME,${theme}`, `env = XCURSOR_THEME,${theme}`] : []),
				`env = HYPRCURSOR_SIZE,${size}`,
				`env = XCURSOR_SIZE,${size}`
			];
			void writeConfigFileAsync(`${dir}/cursor.conf`, `${lines.join('\n')}\n`);
		};

		const unsubs = [
			this.#ctx.on<Partial<CompositorInputState>>('compositor:set-input', (patch) => {
				if (!patch || typeof patch !== 'object') return;
				inputState = { ...inputState, ...patch };
				if (inputHandle && !inputHandle.disposed) {
					inputHandle.emit(inputState);
				} else {
					inputHandle = emitInput?.(inputState);
				}
				persistInput();
				const kw = (k: string, v: unknown) =>
					void execAsync(['hyprctl', 'keyword', k, sanitizeConfValue(v)]).catch(() => {});
				if (patch.tapToClick !== undefined) kw('input:touchpad:tap-to-click', patch.tapToClick);
				if (patch.touchpadNaturalScroll !== undefined) {
					kw('input:touchpad:natural_scroll', patch.touchpadNaturalScroll);
				}
				if (patch.disableWhileTyping !== undefined) {
					kw('input:touchpad:disable_while_typing', patch.disableWhileTyping);
				}
				if (patch.mouseNaturalScroll !== undefined) {
					kw('input:natural_scroll', patch.mouseNaturalScroll);
				}
				if (patch.mouseLeftHanded !== undefined) {
					kw('input:left_handed', patch.mouseLeftHanded);
				}
				if (patch.mouseSpeed !== undefined) {
					kw('input:sensitivity', Number(patch.mouseSpeed).toFixed(2));
				}
				if (patch.mouseAccelProfile !== undefined) {
					kw('input:accel_profile', patch.mouseAccelProfile);
				}
				if (patch.repeatDelay !== undefined) {
					kw('input:repeat_delay', Math.round(Number(patch.repeatDelay)));
				}
				if (patch.repeatRate !== undefined) {
					kw('input:repeat_rate', Math.round(Number(patch.repeatRate)));
				}
				if (patch.numlock !== undefined) {
					kw('input:numlock_by_default', Boolean(patch.numlock));
				}
				if (patch.xkbLayout !== undefined) kw('input:kb_layout', patch.xkbLayout);
				if (patch.xkbVariant !== undefined) kw('input:kb_variant', patch.xkbVariant);
				if (patch.xkbOptions !== undefined) kw('input:kb_options', patch.xkbOptions);
			}),

			this.#ctx.on<Partial<CompositorCursorState>>('compositor:set-cursor', (patch) => {
				if (!patch || typeof patch !== 'object') return;
				cursorState = { ...cursorState, ...patch };
				if (cursorHandle && !cursorHandle.disposed) {
					cursorHandle.emit(cursorState);
				} else {
					cursorHandle = emitCursor?.(cursorState);
				}
				persistCursor();
				if (cursorState.theme && cursorState.size) {
					void execAsync([
						'hyprctl',
						'setcursor',
						sanitizeConfValue(cursorState.theme),
						String(Math.round(Number(cursorState.size)))
					]).catch(() => {});
				}
			}),

			this.#ctx.on<{
				key?: string;
				action?: string;
				replaceKey?: string;
				allowWhenLocked?: boolean;
				repeat?: boolean;
			}>('compositor:set-keybind', (spec) => {
				if (!spec?.key || !spec?.action) return;
				const parsed = formatHyprBindSpec({ key: spec.key, action: spec.action });
				if (!parsed) return;

				const bindKeyword =
					spec.allowWhenLocked && spec.repeat
						? 'bindle'
						: spec.allowWhenLocked
							? 'bindl'
							: spec.repeat
								? 'binde'
								: 'bind';

				const apply = async () => {
					if (spec.replaceKey) {
						const oldParsed = parseComboToHyprModsAndKey(spec.replaceKey);
						if (oldParsed) {
							await execAsync([
								'hyprctl',
								'keyword',
								'unbind',
								`${oldParsed.mods}, ${oldParsed.key}`
							]).catch(() => {});
						}
					}
					const bindLine = parsed.arg
						? `${parsed.mods}, ${parsed.key}, ${parsed.dispatcher}, ${parsed.arg}`
						: `${parsed.mods}, ${parsed.key}, ${parsed.dispatcher}`;
					await execAsync(['hyprctl', 'keyword', bindKeyword, bindLine]);
					await publishBinds();
				};
				void apply().catch(() => {});
			}),

			this.#ctx.on<{ key?: string }>('compositor:delete-keybind', (payload) => {
				const rawKey = String(payload?.key ?? '').trim();
				if (!rawKey) return;
				const parsed = parseComboToHyprModsAndKey(rawKey);
				if (!parsed) return;
				void execAsync(['hyprctl', 'keyword', 'unbind', `${parsed.mods}, ${parsed.key}`])
					.then(() => publishBinds())
					.catch(() => {});
			}),

			this.#ctx.on<{
				name?: string;
				enabled?: boolean;
				mode?: string;
				scale?: number;
				x?: number;
				y?: number;
				transform?: OutputTransform;
				vrr?: 'off' | 'on' | 'on-demand';
			}>('compositor:save-output', (patch) => {
					const name = sanitizeConfValue(patch?.name);
					if (!name) return;
					const dir = getHyprShellDir();
					if (!dir) return;
					const live = this.#outputs.find((o) => o.name === name);
					let rule: string;
					if (patch.enabled === false) {
						rule = `monitor = ${name},disable`;
					} else {
						const mode = sanitizeConfValue(patch.mode) || (live ? this.#formatCurrentModeSpec(live) : 'preferred');
						const x = typeof patch.x === 'number' ? Math.round(patch.x) : Math.round(live?.x ?? 0);
						const y = typeof patch.y === 'number' ? Math.round(patch.y) : Math.round(live?.y ?? 0);
						const scale = typeof patch.scale === 'number' ? patch.scale : (live?.scale ?? 1);
						const tCode = patch.transform
							? toHyprTransformCode(patch.transform)
							: live
								? toHyprTransformCode(live.transform)
								: 0;
						rule = `monitor = ${name},${mode},${x}x${y},${scale}${tCode ? `,transform,${tCode}` : ''}`;
					}
					this.#persistedMonitors.set(name, rule);
					const lines = ['# Auto-managed by Sauce (modules/hyprland)', ...this.#persistedMonitors.values()];
					void writeConfigFileAsync(`${dir}/monitors.conf`, `${lines.join('\n')}\n`);
				}
			),

			this.#ctx.on<{ off?: boolean; slowdown?: number }>('compositor:set-animations', (patch) => {
				if (!patch || typeof patch !== 'object') return;
				if (typeof patch.off === 'boolean') {
					void execAsync([
						'hyprctl',
						'keyword',
						'animations:enabled',
						patch.off ? '0' : '1'
					]).catch(() => {});
				}
			}),

			this.#ctx.on('compositor:refresh-config', () => {
				inputState = loadPersistedInputConf(DEFAULT_INPUT_STATE);
				cursorState = loadPersistedCursorConf(DEFAULT_CURSOR_STATE);
				inputHandle?.emit?.(inputState);
				cursorHandle?.emit?.(cursorState);
				void publishBinds().catch(() => {});
			})
		];

		this.#scope.add(() => {
			for (const off of unsubs) off();
			inputHandle?.dispose?.('stopped');
			cursorHandle?.dispose?.('stopped');
			keybindsHandle?.dispose?.('stopped');
			emitInput?.dispose();
			emitCursor?.dispose();
			emitKeybinds?.dispose();
		});

		void publishBinds().catch(() => {});
	}

	/* ---------- Core Compositor Actions ---------- */

	async focusWorkspace(idOrIdx: WorkspaceId): Promise<void> {
		const target = String(idOrIdx ?? '').trim();
		if (!target) return;
		await execAsync(['hyprctl', 'dispatch', 'workspace', target]);
	}

	async focusWindow(id: WindowId): Promise<void> {
		const target = String(id ?? '').trim();
		if (!target) return;
		await execAsync(['hyprctl', 'dispatch', 'focuswindow', `address:${target}`]);
	}

	async closeWindow(id?: WindowId): Promise<void> {
		const target = id !== undefined && id !== null ? String(id).trim() : '';
		await execAsync([
			'hyprctl',
			'dispatch',
			target ? 'closewindow' : 'killactive',
			...(target ? [`address:${target}`] : [])
		]);
	}

	async moveWindowToWorkspace(windowId: WindowId, wsId: WorkspaceId): Promise<void> {
		const win = String(windowId ?? '').trim();
		const ws = String(wsId ?? '').trim();
		if (!win || !ws) return;
		await execAsync(['hyprctl', 'dispatch', 'movetoworkspacesilent', `${ws},address:${win}`]);
	}

	async toggleWindowFloating(id?: WindowId): Promise<void> {
		const target = id !== undefined && id !== null ? String(id).trim() : '';
		await execAsync([
			'hyprctl',
			'dispatch',
			'togglefloating',
			...(target ? [`address:${target}`] : [])
		]);
	}

	async toggleWindowFullscreen(id?: WindowId): Promise<void> {
		const target = id !== undefined && id !== null ? String(id).trim() : '';
		if (target && target !== String(this.#focusedWindowId ?? '')) {
			await this.focusWindow(target);
		}
		await execAsync(['hyprctl', 'dispatch', 'fullscreen', '0']);
	}

	async setOutputsPower(on: boolean): Promise<void> {
		await execAsync(['hyprctl', 'dispatch', 'dpms', on ? 'on' : 'off']);
	}
}

export const hyprlandModule: ModuleBehavior = {
	probe(): boolean {
		return getHyprSig().length > 0;
	},

	check(): readonly DoctorCheck[] {
		const sig = getHyprSig();
		const hasHyprctl = Boolean(findProgramInPathSync('hyprctl'));
		const sock2 = sig ? resolveHyprSocket2Path(sig) : null;

		const checks: DoctorCheck[] = [
			{
				id: 'module.compositor.hyprland',
				category: 'modules',
				name: 'Compositor (Hyprland)',
				status: sig ? (hasHyprctl ? 'ok' : 'warn') : 'info',
				message: !sig
					? 'HYPRLAND_INSTANCE_SIGNATURE not set'
					: hasHyprctl
						? `Hyprland instance active (${sig})${sock2 ? ', event socket ready' : ''}`
						: `Hyprland instance active (${sig}), but hyprctl not found in PATH`
			}
		];
		return checks;
	},

	async start(ctx: ModuleContext) {
		const instance = new HyprlandCompositorProvider(ctx);
		await instance.start();
		ctx.provide<CompositorContract>('compositor', instance);
		return () => instance.stop();
	}
};

export default hyprlandModule;
