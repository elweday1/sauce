/**
 * Pure, zero-runtime pin/folder state & mutation helpers for the App Dock
 * (`src/modules/dock/dock-folder-ops.ts`).
 *
 * Keeps dock folder persistence backwards-compatible with legacy `string[]` pin lists
 * and directly unit-testable under Node with zero GTK/Svelte imports.
 */

export interface DockAppFolder {
	readonly type: 'folder';
	readonly id: string;
	readonly name: string;
	readonly apps: readonly string[];
}

export type DockPinSpec = string | DockAppFolder;

export const FOLDER_SLOT_PREFIX = '__folder__:';

export function makeFolderSlotKey(folderId: string): string {
	return `${FOLDER_SLOT_PREFIX}${folderId}`;
}

export function parseFolderSlotKey(slotKey: string): string | null {
	if (!slotKey.startsWith(FOLDER_SLOT_PREFIX)) return null;
	const id = slotKey.slice(FOLDER_SLOT_PREFIX.length);
	return id || null;
}

export function isDockAppFolder(spec: unknown): spec is DockAppFolder {
	if (!spec || typeof spec !== 'object') return false;
	const obj = spec as Record<string, unknown>;
	return (
		obj.type === 'folder' &&
		typeof obj.id === 'string' &&
		obj.id.trim().length > 0 &&
		Array.isArray(obj.apps)
	);
}

function sanitizeFolderName(raw: unknown): string {
	if (typeof raw !== 'string') return 'Folder';
	const trimmed = raw.trim().replace(/\s+/g, ' ');
	return trimmed ? trimmed.slice(0, 48) : 'Folder';
}

function cloneFolder(folder: DockAppFolder, apps: readonly string[], name = folder.name): DockAppFolder {
	return {
		type: 'folder',
		id: folder.id,
		name: sanitizeFolderName(name),
		apps: [...apps]
	};
}

export function getPinSpecKey(spec: DockPinSpec, keyOf: (appId: string) => string): string {
	return isDockAppFolder(spec) ? makeFolderSlotKey(spec.id) : keyOf(spec);
}

/**
 * Normalizes a persisted or configured `pinned` list (`string[]` or mixed `DockPinSpec[]`).
 * Deduplicates standalone apps, folder IDs, and apps within each folder.
 */
export function normalizePinSpecs(
	raw: unknown,
	keyOf: (appId: string) => string
): DockPinSpec[] {
	if (!Array.isArray(raw)) return [];
	const out: DockPinSpec[] = [];
	const seenStandalone = new Set<string>();
	const seenFolderIds = new Set<string>();

	for (const item of raw) {
		if (typeof item === 'string') {
			const clean = item.trim();
			if (!clean) continue;
			const key = keyOf(clean);
			if (!key || seenStandalone.has(key)) continue;
			seenStandalone.add(key);
			out.push(clean);
			continue;
		}
		if (isDockAppFolder(item)) {
			const id = item.id.trim();
			if (!id || seenFolderIds.has(id)) continue;
			seenFolderIds.add(id);
			const seenApps = new Set<string>();
			const cleanApps: string[] = [];
			for (const rawApp of item.apps) {
				if (typeof rawApp !== 'string') continue;
				const app = rawApp.trim();
				if (!app) continue;
				const appKey = keyOf(app);
				if (!appKey || seenApps.has(appKey)) continue;
				seenApps.add(appKey);
				cleanApps.push(app);
			}
			out.push({
				type: 'folder',
				id,
				name: sanitizeFolderName(item.name),
				apps: cleanApps
			});
		}
	}
	return out;
}

/**
 * Returns ONLY standalone pinned app IDs so apps inside stateless folders still appear
 * normally in the dock's running section when open.
 */
export function extractStandalonePinIds(specs: readonly DockPinSpec[]): string[] {
	const out: string[] = [];
	for (const spec of specs) {
		if (typeof spec === 'string') out.push(spec);
	}
	return out;
}

export function movePinSpec(
	specs: readonly DockPinSpec[],
	slotKey: string,
	targetIndex: number,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	if (specs.length < 2) return null;
	const folderId = parseFolderSlotKey(slotKey);
	const normTarget = folderId ? slotKey : keyOf(slotKey);
	const fromIdx = specs.findIndex((s) => getPinSpecKey(s, keyOf) === normTarget);
	if (fromIdx < 0) return null;
	const toIdx = Math.max(0, Math.min(specs.length - 1, Math.round(targetIndex)));
	if (fromIdx === toIdx) return null;
	const next = [...specs];
	const [moved] = next.splice(fromIdx, 1);
	next.splice(toIdx, 0, moved);
	return next;
}

export function insertStandalonePinAt(
	specs: readonly DockPinSpec[],
	appId: string,
	targetIndex: number,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const clean = appId.trim();
	if (!clean) return null;
	const targetKey = keyOf(clean);
	if (!targetKey) return null;
	if (specs.some((s) => typeof s === 'string' && keyOf(s) === targetKey)) {
		return null;
	}
	const idx = Math.max(0, Math.min(specs.length, Math.round(targetIndex)));
	const next = [...specs];
	next.splice(idx, 0, clean);
	return next;
}

export function removePinSpecByKey(
	specs: readonly DockPinSpec[],
	slotKey: string,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const folderId = parseFolderSlotKey(slotKey);
	const normTarget = folderId ? slotKey : keyOf(slotKey);
	const next = specs.filter((s) => getPinSpecKey(s, keyOf) !== normTarget);
	if (next.length === specs.length) return null;
	return next;
}

export function createFolderSpec(
	specs: readonly DockPinSpec[],
	id: string,
	name: string,
	initialApps: readonly string[],
	keyOf: (appId: string) => string,
	insertAtIndex?: number
): DockPinSpec[] {
	const cleanId = id.trim();
	const seen = new Set<string>();
	const cleanApps: string[] = [];
	for (const raw of initialApps) {
		const app = raw.trim();
		if (!app) continue;
		const k = keyOf(app);
		if (!k || seen.has(k)) continue;
		seen.add(k);
		cleanApps.push(app);
	}
	const folder: DockAppFolder = {
		type: 'folder',
		id: cleanId,
		name: sanitizeFolderName(name),
		apps: cleanApps
	};
	const next = [...specs];
	if (typeof insertAtIndex === 'number' && Number.isFinite(insertAtIndex)) {
		const idx = Math.max(0, Math.min(next.length, Math.round(insertAtIndex)));
		next.splice(idx, 0, folder);
	} else {
		next.push(folder);
	}
	return next;
}

/**
 * Creates a new folder containing `appId`. If `appId` is pinned standalone on the dock,
 * replaces its exact slot with the folder; otherwise appends the folder at the end.
 */
export function createFolderFromAppSpec(
	specs: readonly DockPinSpec[],
	id: string,
	appId: string,
	name: string,
	keyOf: (appId: string) => string
): { next: DockPinSpec[]; folder: DockAppFolder } {
	const clean = appId.trim();
	const targetKey = keyOf(clean);
	const folder: DockAppFolder = {
		type: 'folder',
		id: id.trim(),
		name: sanitizeFolderName(name),
		apps: clean ? [clean] : []
	};
	const existingIdx = targetKey
		? specs.findIndex((s) => typeof s === 'string' && keyOf(s) === targetKey)
		: -1;
	const next = [...specs];
	if (existingIdx >= 0) {
		next[existingIdx] = folder;
	} else {
		next.push(folder);
	}
	return { next, folder };
}

export function renameFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string,
	name: string
): DockPinSpec[] | null {
	const idx = specs.findIndex((s) => isDockAppFolder(s) && s.id === folderId);
	if (idx < 0) return null;
	const current = specs[idx] as DockAppFolder;
	const clean = sanitizeFolderName(name);
	if (current.name === clean) return null;
	const next = [...specs];
	next[idx] = cloneFolder(current, current.apps, clean);
	return next;
}

export function deleteFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string
): DockPinSpec[] | null {
	const next = specs.filter((s) => !(isDockAppFolder(s) && s.id === folderId));
	if (next.length === specs.length) return null;
	return next;
}

/**
 * Replaces a folder in place with its apps as standalone pins, skipping any app already
 * pinned standalone elsewhere on the dock.
 */
export function ungroupFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const idx = specs.findIndex((s) => isDockAppFolder(s) && s.id === folderId);
	if (idx < 0) return null;
	const folder = specs[idx] as DockAppFolder;
	const standaloneKeys = new Set<string>();
	for (const s of specs) {
		if (typeof s === 'string') standaloneKeys.add(keyOf(s));
	}
	const expanded: DockPinSpec[] = [];
	for (const app of folder.apps) {
		const k = keyOf(app);
		if (!k || standaloneKeys.has(k)) continue;
		standaloneKeys.add(k);
		expanded.push(app);
	}
	const next = [...specs];
	next.splice(idx, 1, ...expanded);
	return next;
}

export function addAppToFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string,
	appId: string,
	removeStandalone: boolean,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const clean = appId.trim();
	if (!clean) return null;
	const targetKey = keyOf(clean);
	if (!targetKey) return null;
	const folderIdx = specs.findIndex((s) => isDockAppFolder(s) && s.id === folderId);
	if (folderIdx < 0) return null;

	const folder = specs[folderIdx] as DockAppFolder;
	const alreadyInFolder = folder.apps.some((a) => keyOf(a) === targetKey);
	let changed = false;

	const nextApps = alreadyInFolder ? folder.apps : [...folder.apps, clean];
	if (!alreadyInFolder) changed = true;

	let next: DockPinSpec[] = specs.map((s, i) =>
		i === folderIdx ? cloneFolder(folder, nextApps) : s
	);

	if (removeStandalone) {
		const stripped = next.filter((s) => !(typeof s === 'string' && keyOf(s) === targetKey));
		if (stripped.length !== next.length) {
			next = stripped;
			changed = true;
		}
	}

	return changed ? next : null;
}

export function removeAppFromFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string,
	appIdOrKey: string,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const targetKey = keyOf(appIdOrKey);
	if (!targetKey) return null;
	const folderIdx = specs.findIndex((s) => isDockAppFolder(s) && s.id === folderId);
	if (folderIdx < 0) return null;
	const folder = specs[folderIdx] as DockAppFolder;
	const filtered = folder.apps.filter((a) => keyOf(a) !== targetKey);
	if (filtered.length === folder.apps.length) return null;
	const next = [...specs];
	next[folderIdx] = cloneFolder(folder, filtered);
	return next;
}

/**
 * Removes an app from a folder and inserts it as a standalone pin immediately after the folder
 * (unless it is already pinned standalone elsewhere on the dock).
 */
export function moveAppOutOfFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string,
	appIdOrKey: string,
	canonicalAppId: string,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const targetKey = keyOf(appIdOrKey);
	if (!targetKey) return null;
	const folderIdx = specs.findIndex((s) => isDockAppFolder(s) && s.id === folderId);
	if (folderIdx < 0) return null;
	const folder = specs[folderIdx] as DockAppFolder;
	const match = folder.apps.find((a) => keyOf(a) === targetKey);
	if (!match) return null;

	const filtered = folder.apps.filter((a) => keyOf(a) !== targetKey);
	const next = [...specs];
	next[folderIdx] = cloneFolder(folder, filtered);

	const alreadyStandalone = next.some((s) => typeof s === 'string' && keyOf(s) === targetKey);
	if (!alreadyStandalone) {
		const pinValue = canonicalAppId.trim() || match;
		next.splice(folderIdx + 1, 0, pinValue);
	}
	return next;
}

export function moveAppInsideFolderSpec(
	specs: readonly DockPinSpec[],
	folderId: string,
	appIdOrKey: string,
	targetIndex: number,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	const targetKey = keyOf(appIdOrKey);
	if (!targetKey) return null;
	const folderIdx = specs.findIndex((s) => isDockAppFolder(s) && s.id === folderId);
	if (folderIdx < 0) return null;
	const folder = specs[folderIdx] as DockAppFolder;
	if (folder.apps.length < 2) return null;
	const fromIdx = folder.apps.findIndex((a) => keyOf(a) === targetKey);
	if (fromIdx < 0) return null;
	const toIdx = Math.max(0, Math.min(folder.apps.length - 1, Math.round(targetIndex)));
	if (fromIdx === toIdx) return null;
	const nextApps = [...folder.apps];
	const [moved] = nextApps.splice(fromIdx, 1);
	nextApps.splice(toIdx, 0, moved);
	const next = [...specs];
	next[folderIdx] = cloneFolder(folder, nextApps);
	return next;
}

export function moveAppBetweenFoldersSpec(
	specs: readonly DockPinSpec[],
	fromFolderId: string,
	toFolderId: string,
	appIdOrKey: string,
	canonicalAppId: string,
	keyOf: (appId: string) => string
): DockPinSpec[] | null {
	if (!fromFolderId || !toFolderId || fromFolderId === toFolderId) return null;
	const targetKey = keyOf(appIdOrKey);
	if (!targetKey) return null;
	const fromIdx = specs.findIndex((s) => isDockAppFolder(s) && s.id === fromFolderId);
	const toIdx = specs.findIndex((s) => isDockAppFolder(s) && s.id === toFolderId);
	if (fromIdx < 0 || toIdx < 0) return null;

	const fromFolder = specs[fromIdx] as DockAppFolder;
	const match = fromFolder.apps.find((a) => keyOf(a) === targetKey);
	if (!match) return null;

	const toFolder = specs[toIdx] as DockAppFolder;
	const pinValue = canonicalAppId.trim() || match;
	const nextFromApps = fromFolder.apps.filter((a) => keyOf(a) !== targetKey);
	const nextToApps = toFolder.apps.some((a) => keyOf(a) === targetKey)
		? toFolder.apps
		: [...toFolder.apps, pinValue];

	const next = [...specs];
	next[fromIdx] = cloneFolder(fromFolder, nextFromApps);
	next[toIdx] = cloneFolder(toFolder, nextToApps);
	return next;
}

/**
 * Pure 2D grid keyboard navigation index computation for App Folder launcher popovers.
 * Returns `null` when the grid is empty or `key` is not a handled navigation key.
 */
export function computeFolderGridNextIndex(
	currentIdx: number,
	count: number,
	cols: number,
	key: string
): number | null {
	if (count <= 0 || cols <= 0) return null;
	if (
		key !== 'ArrowRight' &&
		key !== 'ArrowLeft' &&
		key !== 'ArrowDown' &&
		key !== 'ArrowUp' &&
		key !== 'Home' &&
		key !== 'End'
	) {
		return null;
	}
	if (currentIdx < 0 || currentIdx >= count) {
		return key === 'End' || key === 'ArrowLeft' || key === 'ArrowUp' ? count - 1 : 0;
	}
	switch (key) {
		case 'Home':
			return 0;
		case 'End':
			return count - 1;
		case 'ArrowRight':
			return (currentIdx + 1) % count;
		case 'ArrowLeft':
			return (currentIdx - 1 + count) % count;
		case 'ArrowDown':
			return currentIdx + cols < count ? currentIdx + cols : currentIdx % cols;
		case 'ArrowUp': {
			if (currentIdx - cols >= 0) return currentIdx - cols;
			const col = currentIdx % cols;
			let target = Math.floor((count - 1) / cols) * cols + col;
			if (target >= count) target -= cols;
			return Math.max(0, target);
		}
	}
}
