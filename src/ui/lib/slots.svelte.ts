/**
 * Unified Reactive Slot Registry (`src/ui/lib/slots.svelte.ts`).
 *
 * One single Svelte `{#snippet}` mechanism handles BOTH:
 * - **Layout composition (replaces `ui-host`):** `bar.start`, `bar.center`, `bar.end`,
 *   `control-center.tiles`, `dock.items`, etc. — rendered in ascending `order`.
 * - **Primitive & view skinning:** `ui.surface`, `ui.button`, `ui.toggle`, `ui.slider`,
 *   `ui.menuRow`, `ui.listItem`, `ui.progress`, `ui.input`, `ui.badge`, `ui.tooltip`,
 *   or named view overrides like `view:media.player` — highest `priority` wins.
 *
 * Every `registerSlot()` returns a disposer tied cleanly to `ctx.scope` for HMR.
 */

import type { Snippet } from 'svelte';

export const UI_PRIMITIVE_NAMES = [
	'surface',
	'surfaceUnderlay',
	'surfaceOverlay',
	'button',
	'toggle',
	'slider',
	'menuRow',
	'listItem',
	'progress',
	'input',
	'badge',
	'tooltip'
] as const;

export type UiPrimitiveName = (typeof UI_PRIMITIVE_NAMES)[number];
export type UiPrimitiveSnippetMap = Partial<Record<UiPrimitiveName, Snippet<[any]>>>;

export interface SlotRegistrationOptions {
	readonly id: string;
	readonly order?: number;
	readonly priority?: number;
}

export interface SlotEntry {
	readonly id: string;
	readonly slot: string;
	readonly snippet: Snippet<[any]>;
	readonly order: number;
	readonly priority: number;
}

const slotMap = new Map<string, SlotEntry[]>();
let slotRevision = $state(0);

function bump(): void {
	slotRevision += 1;
}

/** Registers a `{#snippet}` contribution into any layout or `ui.*` skin slot. */
export function registerSlot(
	slot: string,
	snippet: Snippet<[any]>,
	opts: SlotRegistrationOptions
): () => void {
	const key = slot.trim();
	const list = slotMap.get(key) ?? [];
	const existing = list.findIndex((e) => e.id === opts.id);
	if (existing >= 0) list.splice(existing, 1);
	const entry: SlotEntry = {
		id: opts.id,
		slot: key,
		snippet,
		order: opts.order ?? 0,
		priority: opts.priority ?? 0
	};
	list.push(entry);
	list.sort((a, b) => b.priority - a.priority || a.order - b.order);
	slotMap.set(key, list);
	bump();

	return () => {
		const cur = slotMap.get(key);
		if (!cur) return;
		const idx = cur.indexOf(entry);
		if (idx >= 0) {
			cur.splice(idx, 1);
			if (cur.length === 0) slotMap.delete(key);
			bump();
		}
	};
}

/** Returns all entries contributed to a layout slot, sorted by priority desc then order asc (reactive). */
export function resolveSlots(slot: string): readonly SlotEntry[] {
	void slotRevision;
	const list = slotMap.get(slot.trim());
	return list ? [...list] : [];
}

/**
 * Resolves a composable layer stack (e.g. `ui.surfaceOverlay`, `ui.surfaceUnderlay`):
 * - If any entry has `priority >= 0`, returns all entries with `priority >= 0` sorted by `order asc`
 *   (so one or more style-module layers cleanly replace host fallbacks at `priority < 0`).
 * - Otherwise returns the fallback entries sorted by `order asc`.
 */
export function resolveLayerStack(slot: string): readonly SlotEntry[] {
	void slotRevision;
	const all = slotMap.get(slot.trim());
	if (!all || all.length === 0) return [];
	const active = all.filter((e) => e.priority >= 0);
	const picked = active.length > 0 ? active : all;
	return [...picked].sort((a, b) => a.order - b.order || b.priority - a.priority);
}

/** Returns the single highest-priority `{#snippet}` for a slot (e.g. `ui.slider` or `view:media.player`) (reactive). */
export function resolveSlot(slot: string): Snippet<[any]> | undefined {
	void slotRevision;
	return slotMap.get(slot.trim())?.[0]?.snippet;
}

/** Lists all currently registered slot names (reactive). */
export function listRegisteredSlots(): string[] {
	void slotRevision;
	return [...slotMap.keys()].sort();
}

export function getSlotRevision(): number {
	return slotRevision;
}

// === Convenience wrappers for `style` modules overriding `ui.*` primitive slots ===

export function registerPrimitiveSkins(
	id: string,
	snippets: UiPrimitiveSnippetMap,
	priority = 0
): () => void {
	const disposers: Array<() => void> = [];
	for (const [name, snippet] of Object.entries(snippets)) {
		if (!snippet) continue;
		disposers.push(registerSlot(`ui.${name}`, snippet, { id, priority }));
	}
	return () => {
		while (disposers.length > 0) disposers.pop()!();
	};
}

export function resolvePrimitiveSkin(name: UiPrimitiveName): Snippet<[any]> | undefined {
	return resolveSlot(`ui.${name}`);
}

export function getPrimitiveSkinRevision(): number {
	return slotRevision;
}

export function listActivePrimitiveSkinLayers(): readonly string[] {
	void slotRevision;
	const ids = new Set<string>();
	for (const name of UI_PRIMITIVE_NAMES) {
		for (const entry of slotMap.get(`ui.${name}`) ?? []) ids.add(entry.id);
	}
	return [...ids];
}
