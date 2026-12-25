/**
 * Pure layout operations for the panel row (`src/modules/panels/panels-layout-ops.ts`).
 *
 * An entry is an item id (`'launcher'`), the spacer (`'spacer'`), or a group: an array of two or
 * more item ids drawn as one glass pill. Groups never nest.
 */

export const PANEL_SPACER = 'spacer';

export type PanelEntry = string | string[];

/** Where a dragged entry lands. Indices are top-level unless stated. */
export type PanelTarget =
	| { kind: 'top'; index: number }
	| { kind: 'slot'; index: number }
	| { kind: 'member'; group: number; index: number }
	| { kind: 'remove' };

/** Source of a drag: `[i]` for a top-level entry, `[g, m]` for a group member. */
export type PanelPath = readonly number[];

/** Drops a group with one member back to a plain entry, and drops empty groups. */
export function normalizePanelEntries(entries: readonly PanelEntry[]): PanelEntry[] {
	const out: PanelEntry[] = [];
	for (const entry of entries) {
		if (typeof entry === 'string') {
			out.push(entry);
		} else if (entry.length === 1) {
			out.push(entry[0]);
		} else if (entry.length > 1) {
			out.push([...entry]);
		}
	}
	return out;
}

function cloneEntries(entries: readonly PanelEntry[]): PanelEntry[] {
	return entries.map((entry) => (typeof entry === 'string' ? entry : [...entry]));
}

/**
 * Moves the entry at `src` (or inserts `value` when `src` is null) to `target`.
 * Returns a new array; the input is never mutated.
 */
export function applyPanelDrop(
	entries: readonly PanelEntry[],
	src: PanelPath | null,
	value: PanelEntry | undefined,
	target: PanelTarget
): PanelEntry[] {
	const next = cloneEntries(entries);

	if (target.kind === 'remove') {
		if (src) removeAt(next, src);
		return normalizePanelEntries(next);
	}

	// Same-group reorder: no removal, so the group keeps its members.
	if (src && src.length === 2 && target.kind === 'member' && target.group === src[0]) {
		const group = next[src[0]];
		if (typeof group === 'string') return entries as PanelEntry[];
		const from = src[1];
		const to = target.index;
		if (to === from || to === from + 1) return entries as PanelEntry[];
		const [moved] = group.splice(from, 1);
		group.splice(to > from ? to - 1 : to, 0, moved as string);
		return normalizePanelEntries(next);
	}

	let moved: PanelEntry | undefined = value;
	let removedTop: number | null = null;
	if (src) {
		const taken = removeAt(next, src);
		moved = taken;
		if (src.length === 1) removedTop = src[0];
	}
	if (moved === undefined) return entries as PanelEntry[];

	const shift = (index: number) => (removedTop !== null && index > removedTop ? index - 1 : index);

	if (target.kind === 'top') {
		next.splice(shift(target.index), 0, moved);
		return normalizePanelEntries(next);
	}

	if (target.kind === 'slot') {
		const at = shift(target.index);
		const entry = next[at];
		if (entry === undefined || typeof moved !== 'string') {
			next.splice(at, 0, moved);
			return normalizePanelEntries(next);
		}
		if (typeof entry === 'string') {
			next[at] = [entry, moved];
		} else {
			entry.push(moved);
		}
		return normalizePanelEntries(next);
	}

	// Member insert: only single ids can join a group.
	if (typeof moved !== 'string') {
		next.splice(shift(target.group), 0, moved);
		return normalizePanelEntries(next);
	}
	const groupAt = shift(target.group);
	const group = next[groupAt];
	if (typeof group === 'string') {
		next[groupAt] = [group, moved];
	} else if (group) {
		group.splice(Math.min(target.index, group.length), 0, moved);
	}
	return normalizePanelEntries(next);
}

/** Removes the entry at `path` from `next` in place and returns what was taken. */
function removeAt(next: PanelEntry[], path: PanelPath): PanelEntry | undefined {
	if (path.length === 1) {
		const [taken] = next.splice(path[0], 1);
		return taken;
	}
	const group = next[path[0]];
	if (typeof group === 'string' || !group) return undefined;
	const [taken] = group.splice(path[1], 1);
	if (group.length === 1) next[path[0]] = group[0];
	return taken;
}

/** Ungroups the top-level group at `index` in place. */
export function ungroupPanelEntry(entries: readonly PanelEntry[], index: number): PanelEntry[] {
	const next = cloneEntries(entries);
	const entry = next[index];
	if (typeof entry === 'string') return next;
	next.splice(index, 1, ...entry);
	return normalizePanelEntries(next);
}
