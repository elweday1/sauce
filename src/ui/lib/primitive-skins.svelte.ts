/**
 * Global `{#snippet}` Primitive Skin Registry (`src/ui/lib/primitive-skins.svelte.ts`).
 *
 * Lets `style` modules override visual rendering for any of the 10 canonical
 * UI primitives shell-wide while primitives keep owning behavior, keyboard/pointer
 * math, and accessibility. Anything not overridden falls back to the default skin.
 */

import type { Snippet } from 'svelte';

export const UI_PRIMITIVE_NAMES = [
	'surface',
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

const layers: Array<{ id: string; priority: number; snippets: UiPrimitiveSnippetMap }> = [];
let skinRevision = $state(0);

function bump(): void {
	skinRevision += 1;
}

/**
 * Registers a `style` module's `{#snippet}` overrides.
 * Returns a disposer for clean hot-reload teardown (`ctx.scope`).
 */
export function registerPrimitiveSkins(
	id: string,
	snippets: UiPrimitiveSnippetMap,
	priority = 0
): () => void {
	const existing = layers.findIndex((l) => l.id === id);
	if (existing >= 0) layers.splice(existing, 1);
	const entry = { id, priority, snippets };
	layers.push(entry);
	layers.sort((a, b) => b.priority - a.priority);
	bump();

	return () => {
		const idx = layers.indexOf(entry);
		if (idx >= 0) {
			layers.splice(idx, 1);
			bump();
		}
	};
}

/** Resolves the highest-priority `{#snippet}` override for `name` (reactive). */
export function resolvePrimitiveSkin(name: UiPrimitiveName): Snippet<[any]> | undefined {
	void skinRevision;
	for (const layer of layers) {
		const s = layer.snippets[name];
		if (s) return s;
	}
	return undefined;
}

export function getPrimitiveSkinRevision(): number {
	return skinRevision;
}

export function listActivePrimitiveSkinLayers(): readonly string[] {
	void skinRevision;
	return layers.map((l) => l.id);
}
