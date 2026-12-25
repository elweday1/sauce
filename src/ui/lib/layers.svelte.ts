/**
 * Generic Wayland Layer Surface Registry & Overrides Store (`src/ui/lib/layers.svelte.ts`).
 *
 * Pure, decoupled contract: zero knowledge of modules (bars, panels, dock, notifications, OSDs)
 * or themes. Any module registers the layer surface(s) it contributes along with default
 * placement/interaction/motion specs, and `LayerSurface.svelte` reactively merges user overrides
 * persisted in `layers.json`.
 */
import type { Component } from 'svelte';
import { createSubscriber } from 'svelte/reactivity';
import { getStateDir, JsonStore } from '#sys/storage';

export type LayerPlane = 'background' | 'bottom' | 'top' | 'overlay';
export type LayerEdge = 'top' | 'bottom' | 'left' | 'right';
export type LayerExclusivity = 'ignore' | 'normal' | 'auto' | number;
export type LayerKeymode = 'none' | 'on-demand' | 'exclusive';
export type LayerInputMode = 'full' | 'children' | 'passthrough';
export type LayerTransitionPreset = 'auto' | 'fade' | 'slide' | 'scale' | 'none';

export interface LayerMargins {
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
	readonly left: number;
}

export interface LayerSpec {
	readonly layer: LayerPlane;
	readonly anchor: readonly LayerEdge[];
	readonly margin: LayerMargins;
	readonly exclusivity: LayerExclusivity;
	readonly keymode: LayerKeymode;
	readonly inputMode: LayerInputMode;
	readonly monitor: string; // 'focused' | 'all' | output connector name
	readonly transition: LayerTransitionPreset;
	readonly durationMs: number;
	readonly timeoutMs?: number;
	readonly outerSize?: number;
	readonly width?: number;
	readonly height?: number;
}

export type LayerSpecPatch = {
	layer?: LayerPlane;
	anchor?: readonly LayerEdge[];
	margin?: Partial<LayerMargins>;
	exclusivity?: LayerExclusivity;
	keymode?: LayerKeymode;
	inputMode?: LayerInputMode;
	monitor?: string;
	transition?: LayerTransitionPreset;
	durationMs?: number;
	timeoutMs?: number;
	outerSize?: number;
	width?: number;
	height?: number;
};

export interface LayerDimensionRange {
	readonly min: number;
	readonly max: number;
	readonly step?: number;
}

export interface LayerRegistrationMeta {
	readonly label: string;
	readonly description?: string;
	readonly icon?: string;
	/** Optional display grouping label supplied by the contributor (e.g. "Panels", "Notifications"). */
	readonly group?: string;
	readonly ownerModuleId?: string;
	/** Optional related module settings page id (e.g. "workspace/notifications"). */
	readonly relatedPage?: string;
	readonly supportsTimeout?: boolean;
	readonly supportsSize?: boolean;
	readonly supportsWidth?: boolean;
	readonly supportsHeight?: boolean;
	readonly widthRange?: LayerDimensionRange;
	readonly heightRange?: LayerDimensionRange;
	readonly defaults: Partial<LayerSpec>;
	/** Optional owner-provided editor pane rendered inside Settings → Layers beneath Wayland controls. */
	readonly loadContentPane?: () => Promise<Component<any>>;
}

export interface RegisteredLayer {
	readonly id: string;
	readonly meta: LayerRegistrationMeta;
	readonly defaults: LayerSpec;
	readonly spec: LayerSpec;
	readonly hasOverride: boolean;
}

interface LayersFile {
	overrides: Record<string, LayerSpecPatch>;
}

const DEFAULT_LAYER_SPEC: LayerSpec = {
	layer: 'top',
	anchor: ['top', 'left', 'right'],
	margin: { top: 0, right: 0, bottom: 0, left: 0 },
	exclusivity: 'ignore',
	keymode: 'none',
	inputMode: 'full',
	monitor: 'focused',
	transition: 'auto',
	durationMs: 180
};

const VALID_PLANES = new Set<LayerPlane>(['background', 'bottom', 'top', 'overlay']);
const VALID_EDGES = new Set<LayerEdge>(['top', 'bottom', 'left', 'right']);
const VALID_KEYMODES = new Set<LayerKeymode>(['none', 'on-demand', 'exclusive']);
const VALID_INPUT_MODES = new Set<LayerInputMode>(['full', 'children', 'passthrough']);
const VALID_TRANSITIONS = new Set<LayerTransitionPreset>(['auto', 'fade', 'slide', 'scale', 'none']);

const layersStore = new JsonStore<LayersFile>({
	path: `${getStateDir('shell')}/layers.json`,
	version: 1,
	defaults: { overrides: {} },
	migrate: (raw) => {
		const o = raw && typeof raw === 'object' ? (raw as Partial<LayersFile>).overrides : null;
		return { overrides: o && typeof o === 'object' ? { ...o } : {} };
	},
	debounceMs: 120
});

const registry = new Map<string, LayerRegistrationMeta>();
let version = 0;
const listeners = new Set<() => void>();
const idListeners = new Map<string, Set<() => void>>();
const idSubscribers = new Map<string, () => void>();

const subscribe = createSubscriber((update) => {
	listeners.add(update);
	return () => {
		listeners.delete(update);
	};
});

function subscribeId(id: string): void {
	let sub = idSubscribers.get(id);
	if (!sub) {
		sub = createSubscriber((update) => {
			let set = idListeners.get(id);
			if (!set) {
				set = new Set();
				idListeners.set(id, set);
			}
			set.add(update);
			return () => {
				set?.delete(update);
				if (set?.size === 0) {
					idListeners.delete(id);
					idSubscribers.delete(id);
				}
			};
		});
		idSubscribers.set(id, sub);
	}
	sub();
}

function notify(id?: string): void {
	version += 1;
	for (const fn of listeners) fn();
	if (id) {
		const set = idListeners.get(id);
		if (set) for (const fn of set) fn();
	} else {
		for (const set of idListeners.values()) for (const fn of set) fn();
	}
}

function clampMargin(v: unknown, fallback: number): number {
	const n = Number(v);
	if (!Number.isFinite(n)) return fallback;
	return Math.max(0, Math.min(240, Math.round(n)));
}

function normalizeAnchor(raw: unknown, fallback: readonly LayerEdge[]): readonly LayerEdge[] {
	if (!Array.isArray(raw)) return fallback;
	const seen = new Set<LayerEdge>();
	for (const e of raw) {
		if (typeof e === 'string' && VALID_EDGES.has(e as LayerEdge)) seen.add(e as LayerEdge);
	}
	return [...seen];
}

function normalizeExclusivity(raw: unknown, fallback: LayerExclusivity): LayerExclusivity {
	if (raw === 'ignore' || raw === 'normal' || raw === 'auto') return raw;
	if (typeof raw === 'number' && Number.isFinite(raw)) return Math.max(0, Math.min(240, Math.round(raw)));
	return fallback;
}

export function mergeLayerSpec(base: LayerSpec, patch?: LayerSpecPatch | null): LayerSpec {
	if (!patch) return base;
	return {
		layer: patch.layer && VALID_PLANES.has(patch.layer) ? patch.layer : base.layer,
		anchor: patch.anchor !== undefined ? normalizeAnchor(patch.anchor, base.anchor) : base.anchor,
		margin: patch.margin
			? {
					top: clampMargin(patch.margin.top, base.margin.top),
					right: clampMargin(patch.margin.right, base.margin.right),
					bottom: clampMargin(patch.margin.bottom, base.margin.bottom),
					left: clampMargin(patch.margin.left, base.margin.left)
				}
			: base.margin,
		exclusivity: patch.exclusivity !== undefined ? normalizeExclusivity(patch.exclusivity, base.exclusivity) : base.exclusivity,
		keymode: patch.keymode && VALID_KEYMODES.has(patch.keymode) ? patch.keymode : base.keymode,
		inputMode: patch.inputMode && VALID_INPUT_MODES.has(patch.inputMode) ? patch.inputMode : base.inputMode,
		monitor: typeof patch.monitor === 'string' && patch.monitor.trim() ? patch.monitor.trim() : base.monitor,
		transition: patch.transition && VALID_TRANSITIONS.has(patch.transition) ? patch.transition : base.transition,
		durationMs:
			typeof patch.durationMs === 'number' && Number.isFinite(patch.durationMs)
				? Math.max(0, Math.min(800, Math.round(patch.durationMs)))
				: base.durationMs,
		timeoutMs:
			typeof patch.timeoutMs === 'number' && Number.isFinite(patch.timeoutMs)
				? Math.max(0, Math.min(30000, Math.round(patch.timeoutMs)))
				: base.timeoutMs,
		outerSize:
			typeof patch.outerSize === 'number' && Number.isFinite(patch.outerSize)
				? Math.max(16, Math.min(240, Math.round(patch.outerSize)))
				: base.outerSize,
		width:
			typeof patch.width === 'number' && Number.isFinite(patch.width)
				? Math.max(16, Math.min(3840, Math.round(patch.width)))
				: base.width,
		height:
			typeof patch.height === 'number' && Number.isFinite(patch.height)
				? Math.max(16, Math.min(2160, Math.round(patch.height)))
				: base.height
	};
}

/** Registers a layer surface descriptor so it appears in Settings → Layers. */
export function registerLayer(id: string, meta: LayerRegistrationMeta): () => void {
	registry.set(id, meta);
	notify(id);
	return () => {
		if (registry.get(id) === meta) {
			registry.delete(id);
			notify(id);
		}
	};
}

export function getLayerVersion(): number {
	subscribe();
	return version;
}

export function getLayerMeta(id: string): LayerRegistrationMeta | null {
	subscribeId(id);
	return registry.get(id) ?? null;
}

export function getLayerOverride(id: string): LayerSpecPatch | null {
	subscribeId(id);
	const overrides = layersStore.current?.overrides;
	return overrides && overrides[id] ? overrides[id]! : null;
}

export function resolveLayerDefaults(id: string, fallbackDefaults?: Partial<LayerSpec>): LayerSpec {
	const reg = registry.get(id)?.defaults;
	return mergeLayerSpec(mergeLayerSpec(DEFAULT_LAYER_SPEC, fallbackDefaults), reg);
}

/** Reactively resolves `defaults + registered defaults + user override`. */
export function resolveLayer(id: string, fallbackDefaults?: Partial<LayerSpec>): LayerSpec {
	subscribeId(id);
	const base = resolveLayerDefaults(id, fallbackDefaults);
	const ov = layersStore.current?.overrides?.[id];
	return mergeLayerSpec(base, ov);
}

export function hasLayerOverride(id: string): boolean {
	subscribeId(id);
	const ov = layersStore.current?.overrides?.[id];
	return Boolean(ov && Object.keys(ov).length > 0);
}

export function countLayerOverrides(): number {
	subscribe();
	const overrides = layersStore.current?.overrides ?? {};
	let n = 0;
	for (const id of Object.keys(overrides)) {
		if (overrides[id] && Object.keys(overrides[id]!).length > 0) n += 1;
	}
	return n;
}

export function setLayerOverride(id: string, patch: LayerSpecPatch): void {
	const current = layersStore.current?.overrides ?? {};
	const prev = current[id] ?? {};
	const next: LayerSpecPatch = {
		...prev,
		...patch,
		margin: patch.margin ? { ...(prev.margin ?? {}), ...patch.margin } : prev.margin
	};
	layersStore.set({ overrides: { ...current, [id]: next } });
	notify(id);
}

export function resetLayer(id: string): void {
	const current = layersStore.current?.overrides ?? {};
	if (!(id in current)) return;
	const copy = { ...current };
	delete copy[id];
	layersStore.set({ overrides: copy });
	notify(id);
}

export function resetAllLayers(): void {
	layersStore.set({ overrides: {} });
	notify();
}

/** Reactive snapshot of all registered layers sorted by group then label. */
export function listLayers(): RegisteredLayer[] {
	subscribe();
	const overrides = layersStore.current?.overrides ?? {};
	const out: RegisteredLayer[] = [];
	for (const [id, meta] of registry.entries()) {
		const defaults = mergeLayerSpec(DEFAULT_LAYER_SPEC, meta.defaults);
		const ov = overrides[id];
		out.push({
			id,
			meta,
			defaults,
			spec: mergeLayerSpec(defaults, ov),
			hasOverride: Boolean(ov && Object.keys(ov).length > 0)
		});
	}
	out.sort((a, b) => {
		const ga = (a.meta.group ?? 'Other').localeCompare(b.meta.group ?? 'Other');
		if (ga !== 0) return ga;
		return a.meta.label.localeCompare(b.meta.label);
	});
	return out;
}

/** Maps a `LayerSpec`'s `transition` + `durationMs` into shared modal-transition options. */
export function resolveLayerTransitionOptions(
	spec: Pick<LayerSpec, 'transition' | 'durationMs'>,
	fallbackEnterMs: number,
	fallbackExitMs: number,
	fallbackSpring: boolean | Record<string, unknown> = true
): { enterDurationMs: number; exitDurationMs: number; spring: boolean | Record<string, unknown> } {
	const dur = Math.max(0, spec.durationMs);
	if (spec.transition === 'none' || dur === 0) {
		return { enterDurationMs: 0, exitDurationMs: 0, spring: false };
	}
	if (spec.transition === 'fade') {
		return {
			enterDurationMs: dur || fallbackEnterMs,
			exitDurationMs: Math.round((dur || fallbackExitMs) * 0.9),
			spring: false
		};
	}
	if (spec.transition === 'scale') {
		const base = typeof fallbackSpring === 'object' && fallbackSpring ? fallbackSpring : {};
		return {
			enterDurationMs: dur || fallbackEnterMs,
			exitDurationMs: Math.round((dur || fallbackExitMs) * 0.9),
			spring: { ...base, fromY: 0, exitY: 0, fromScale: 0.92, exitScale: 0.94 }
		};
	}
	if (spec.transition === 'slide') {
		const base = typeof fallbackSpring === 'object' && fallbackSpring ? fallbackSpring : {};
		return {
			enterDurationMs: dur || fallbackEnterMs,
			exitDurationMs: Math.round((dur || fallbackExitMs) * 0.9),
			spring: { ...base, fromScale: 1, exitScale: 1 }
		};
	}
	return {
		enterDurationMs: dur || fallbackEnterMs,
		exitDurationMs: Math.round((dur || fallbackExitMs) * 0.9),
		spring: fallbackSpring
	};
}

/** Human-readable anchor label (e.g. "top bar", "bottom right", "fullscreen"). */
export function formatLayerAnchor(anchor: readonly LayerEdge[]): string {
	const set = new Set(anchor);
	const t = set.has('top');
	const b = set.has('bottom');
	const l = set.has('left');
	const r = set.has('right');
	if (t && b && l && r) return 'Fullscreen';
	if (t && l && r && !b) return 'Top Edge';
	if (b && l && r && !t) return 'Bottom Edge';
	if (l && t && b && !r) return 'Left Edge';
	if (r && t && b && !l) return 'Right Edge';
	const parts: string[] = [];
	if (t) parts.push('Top');
	else if (b) parts.push('Bottom');
	if (l) parts.push('Left');
	else if (r) parts.push('Right');
	return parts.length > 0 ? parts.join(' ') : 'Center';
}
