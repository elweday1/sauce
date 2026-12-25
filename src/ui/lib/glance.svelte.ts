/**
 * Glance Registry (`src/ui/lib/glance.svelte.ts`).
 *
 * A module describes itself to hosts with plain reactive data instead of host-specific
 * components:
 *
 * - `glance()`  — what the module is right now (Battery 80%, 17:46, DND on).
 * - `actions()` — what you can do with it (Scan, Refresh, DND presets, Clear all).
 *
 * Hosts (panels, bar, control center, lock, radial menu…) render that data in their own
 * geometry. Richer bodies (`strip`, `card`, `view`) stay optional module surfaces; the
 * host owns every container, header, popover, scroll and width decision.
 *
 * Toolkit-agnostic: no GTK imports. Reactivity comes from the getters reading module
 * `$state`, so call `resolveGlance()` / `resolveActions()` inside `$derived` / markup.
 */

export type GlanceTone = 'info' | 'secondary' | 'success' | 'warning' | 'danger';

/** Fields shared by every glance and action. */
export interface Face {
	readonly icon?: string;
	readonly label?: string;
	readonly sublabel?: string;
	readonly badge?: string | number;
	readonly tone?: GlanceTone;
	readonly active?: boolean;
	readonly tooltip?: string;
}

/** What a module is right now. */
export interface Glance extends Face {
	/** `0..1` for meters/rings (battery, volume). */
	readonly progress?: number;
	/** `false` hides the item entirely (nothing to show right now). Defaults to `true`. */
	readonly available?: boolean;
	/** `true` asks hosts with strip support to mount this module's `strip`/`pill` surface over `GlanceView`. */
	readonly preferStrip?: boolean;
	/** Optional visual arrangement for label + sublabel (defaults to `'inline'`). */
	readonly layout?: 'inline' | 'stacked';
	/** Primary activation. Hosts fall back to opening the module's `view` when omitted. */
	readonly primary?: () => void;
	/** Secondary (middle-click / long-press) activation. */
	readonly secondary?: () => void;
	/** Scroll adjustment (`dy < 0` = up). Return `true` when handled. */
	readonly scroll?: (dy: number) => boolean | void;
}

/** Something you can do with a module. */
export interface Action extends Face {
	readonly id: string;
	readonly disabled?: boolean;
	/** Work in progress (e.g. scanning) — hosts may spin the icon. */
	readonly busy?: boolean;
	/** Starts a visual group (hosts may render a separator / section). */
	readonly group?: string;
	readonly run: () => void;
}

/** A master on/off switch (Wi-Fi radio, Bluetooth power…). */
export interface Toggle {
	readonly on: boolean;
	readonly disabled?: boolean;
	readonly label?: string;
	set(on: boolean): void;
}

/**
 * Header of a `view`, published as data by the view itself so it can reference the view's
 * own state. Hosts render it (popover header, CC drawer header, settings bar…) — views never
 * draw their own header chrome when embedded.
 */
export interface ViewHeader {
	readonly title: string;
	readonly subtitle?: string;
	readonly icon?: string;
	readonly toggle?: Toggle;
	readonly actions?: readonly Action[];
}

export interface GlanceSource {
	readonly glance: () => Glance | null;
	readonly actions?: () => readonly Action[];
}

const sources = new Map<string, GlanceSource>();
let revision = $state(0);

/** Publishes a module's glance (and optional actions) under `id`. Returns a disposer. */
export function registerGlance(id: string, source: GlanceSource): () => void {
	const key = id.trim();
	sources.set(key, source);
	revision += 1;
	return () => {
		if (sources.get(key) !== source) return;
		sources.delete(key);
		revision += 1;
	};
}

/** Current glance for `id` (`null` when unregistered or unavailable). Reactive. */
export function resolveGlance(id: string): Glance | null {
	void revision;
	const glance = sources.get(id.trim())?.glance() ?? null;
	return glance && glance.available !== false ? glance : null;
}

/** Current actions for `id`. Reactive. */
export function resolveActions(id: string): readonly Action[] {
	void revision;
	return sources.get(id.trim())?.actions?.() ?? [];
}

/** `true` when a glance source is registered for `id`. Reactive. */
export function hasGlance(id: string): boolean {
	void revision;
	return sources.has(id.trim());
}

/** Ids of every registered glance source. Reactive. */
export function listGlances(): string[] {
	void revision;
	return [...sources.keys()].sort();
}
