/**
 * Unified Recents stack helper (`src/modules/dock/recents-helper.ts`).
 *
 * Normalizes watched folders (with smart auto-discovery defaults), skips hidden/temp
 * download files, merges newest entries across folders, and tracks a clean 24h/unseen
 * count for the dock badge.
 */
import { listDir, stat } from '#sys/fs';

export interface RecentsFolderSource {
	readonly path: string;
	readonly label: string;
}

export interface RecentItem {
	readonly name: string;
	readonly path: string;
	readonly sourcePath: string;
	readonly sourceLabel: string;
	readonly isDir: boolean;
	readonly isImage: boolean;
	readonly mtimeMs: number;
	readonly size: number;
}

export const RECENTS_WINDOW_MS = 24 * 60 * 60 * 1000;
const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|bmp|avif)$/i;
const TEMP_EXT_RE = /\.(part|crdownload|opdownload|download|tmp|swp|swx|partial)$/i;

export function isTempFileName(name: string): boolean {
	if (!name || name.startsWith('.')) return true;
	return TEMP_EXT_RE.test(name);
}

export function folderDisplayLabel(folderPath: string): string {
	const clean = folderPath.replace(/\/+$/, '');
	const base = clean.slice(clean.lastIndexOf('/') + 1);
	return base || 'Folder';
}

export function resolveWatchedFolders(configuredPaths: readonly string[]): RecentsFolderSource[] {
	const seen = new Set<string>();
	const out: RecentsFolderSource[] = [];
	for (const raw of configuredPaths) {
		const path = raw.trim().replace(/\/+$/, '');
		if (!path || seen.has(path)) continue;
		seen.add(path);
		out.push({ path, label: folderDisplayLabel(path) });
	}
	return out;
}

export function resolveRecentsIconName(folders: readonly RecentsFolderSource[]): string {
	if (folders.length === 1) {
		const base = folders[0].label.toLowerCase();
		if (base === 'downloads') return 'folder-download';
		if (base === 'screenshots' || base === 'pictures' || base === 'photos' || base === 'images') {
			return 'folder-pictures';
		}
		if (base === 'documents' || base === 'docs') return 'folder-documents';
		if (base === 'music' || base === 'audio') return 'folder-music';
		if (base === 'videos' || base === 'movies') return 'folder-videos';
	}
	return 'folder-recent';
}

export async function fetchRecentItems(
	folders: readonly RecentsFolderSource[],
	opts?: {
		perFolderStatLimit?: number;
		totalLimit?: number;
		isStale?: () => boolean;
	}
): Promise<{
	items: RecentItem[];
	existingFolders: RecentsFolderSource[];
	totalVisibleCount: number;
}> {
	const perFolderStatLimit = opts?.perFolderStatLimit ?? 64;
	const totalLimit = opts?.totalLimit ?? 36;
	const isStale = opts?.isStale;

	const existingFolders: RecentsFolderSource[] = [];
	const merged: RecentItem[] = [];
	let totalVisibleCount = 0;

	await Promise.all(
		folders.map(async (source) => {
			try {
				const entries = await listDir(source.path);
				if (isStale?.()) return;
				existingFolders.push(source);
				const visible = entries.filter((e) => !isTempFileName(e.name));
				totalVisibleCount += visible.length;

				const sample = visible.slice(0, perFolderStatLimit);
				const enriched = await Promise.all(
					sample.map(async (e): Promise<RecentItem> => {
						const fullPath = `${source.path}/${e.name}`;
						const st = await stat(fullPath).catch(() => null);
						const isDir = e.kind === 'directory' || st?.kind === 'directory';
						return {
							name: e.name,
							path: fullPath,
							sourcePath: source.path,
							sourceLabel: source.label,
							isDir,
							isImage: !isDir && IMAGE_EXT_RE.test(e.name),
							mtimeMs: st?.mtimeMs ?? 0,
							size: st?.size ?? 0
						};
					})
				);
				if (isStale?.()) return;
				merged.push(...enriched);
			} catch {
				// Folder missing or unreadable — skip silently for auto-discovery.
			}
		})
	);

	// Preserve configured order for filter chips.
	const order = new Map(folders.map((f, i) => [f.path, i]));
	existingFolders.sort((a, b) => (order.get(a.path) ?? 0) - (order.get(b.path) ?? 0));

	merged.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
	return {
		items: merged.slice(0, totalLimit),
		existingFolders,
		totalVisibleCount
	};
}

export function countRecentWithinWindow(
	items: readonly RecentItem[],
	sinceMs: number = Date.now() - RECENTS_WINDOW_MS
): number {
	let count = 0;
	for (const item of items) {
		if (item.mtimeMs >= sinceMs) count += 1;
	}
	return count;
}

export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return '';
	if (bytes < 1024) return `${bytes} B`;
	if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function formatRelTime(mtimeMs: number): string {
	if (!mtimeMs) return '';
	const diffSec = Math.max(0, Math.floor((Date.now() - mtimeMs) / 1000));
	if (diffSec < 60) return 'now';
	const mins = Math.floor(diffSec / 60);
	if (mins < 60) return `${mins}m`;
	const hrs = Math.floor(mins / 60);
	if (hrs < 24) return `${hrs}h`;
	return `${Math.floor(hrs / 24)}d`;
}
