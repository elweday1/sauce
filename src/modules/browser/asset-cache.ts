import { getEnv } from '#host/env';
import { existsSync, listDir, mkdir, move, remove, stat, touch, writeBytes } from '#sys/fs';
import { exec, which } from '#sys/process';
import {
	ART_ASSET_SPEC,
	BROWSER_USER_AGENT,
	buildFfmpegPngArgs,
	buildRsvgConvertArgs,
	canFetchAssetUrl,
	decodeDataUri,
	detectImageFormat,
	ensureFaviconAsset,
	ensureSingleImageAsset,
	FETCH_TIMEOUT_MS,
	hashCacheKey,
	isAssetSourceUrl,
	isEntryRecentlyFailed,
	isHttpUrl,
	MANIFEST_ICON_ASSET_SPEC,
	markFailedEntry,
	MAX_CONCURRENT_FETCHES,
	probeImageMaxEdge,
	type AssetIoAdapter,
	type FetchedAssetBytes,
	type ImageFormat
} from './asset-core.ts';
import { extractHostname } from './match.ts';

export { decodeDataUri, detectImageFormat, hashCacheKey, probeImageMaxEdge, type ImageFormat };

export interface BrowserAssetCacheOptions {
	readonly cacheDir?: string;
	readonly fetchEnabled?: boolean;
	readonly onAssetReady?: () => void;
}

const HOST_ICON_LIMIT = 256;
const TITLE_ICON_LIMIT = 256;

export function defaultBrowserCacheDir(): string {
	const cacheHome = (getEnv('XDG_CACHE_HOME') || '').replace(/\/+$/, '');
	if (cacheHome) return `${cacheHome}/sauce/browser-cache`;
	const home = (getEnv('HOME') || '/tmp').replace(/\/+$/, '');
	return `${home}/.cache/sauce/browser-cache`;
}

export class BrowserAssetCache {
	#faviconsDir: string;
	#artDir: string;
	#manifestsDir: string;
	#fetchEnabled: boolean;
	#onAssetReady: (() => void) | null;

	#hostIcons = new Map<string, string>();
	#titleIcons = new Map<string, string>();
	#failedAt = new Map<string, number>();
	#inflightFavicons = new Set<string>();
	#inflightArt = new Set<string>();
	#inflightManifestIcons = new Set<string>();
	#activeJobs = 0;
	#jobQueue: Array<() => Promise<void>> = [];
	#stopController: AbortController | null = new AbortController();
	#tempSeq = 0;
	#disposed = false;
	#io: AssetIoAdapter;

	constructor(opts?: BrowserAssetCacheOptions) {
		const base = (opts?.cacheDir?.trim() || defaultBrowserCacheDir()).replace(/\/+$/, '');
		this.#faviconsDir = `${base}/favicons`;
		this.#artDir = `${base}/art`;
		this.#manifestsDir = `${base}/manifests`;
		this.#fetchEnabled = opts?.fetchEnabled ?? true;
		this.#onAssetReady = opts?.onAssetReady ?? null;
		this.#io = {
			ensureDir: async (dirPath) => {
				await mkdir(dirPath, { recursive: true });
			},
			checkCachedAndTouch: async (outPath) => {
				if (!existsSync(outPath)) return false;
				const st = await stat(outPath).catch(() => null);
				if (!st || st.size <= 0) return false;
				await touch(outPath).catch(() => {});
				return true;
			},
			fetchAssetBytes: (url, maxBytes, fetchEnabled) =>
				this.#fetchAssetBytes(url, maxBytes, fetchEnabled),
			writeBytesAtomic: async (outPath, bytes) => {
				await writeBytes(outPath, bytes, { atomic: true, mkdir: true });
			},
			writeSvgPng: (bytes, outPath, dirPath, size, keepAspect) =>
				this.#writeSvgPng(bytes, outPath, dirPath, size, keepAspect),
			writeFfmpegPng: (bytes, outPath, dirPath, maxEdge, square) =>
				this.#writeFfmpegPng(bytes, outPath, dirPath, maxEdge, square),
			pruneLru: (dirPath, maxFiles) => this.#pruneLru(dirPath, maxFiles),
			isDisposed: () => this.#disposed
		};
	}

	dispose(): void {
		if (this.#disposed) return;
		this.#disposed = true;
		this.#stopController?.abort();
		this.#stopController = null;
		this.#jobQueue = [];
		this.#inflightFavicons.clear();
		this.#inflightArt.clear();
		this.#inflightManifestIcons.clear();
		this.#failedAt.clear();
		this.#hostIcons.clear();
		this.#titleIcons.clear();
	}

	faviconCachePath(favUrl: string, pageUrl = ''): string {
		const host = extractHostname(pageUrl);
		return `${this.#faviconsDir}/${hashCacheKey(`${favUrl}|${host}`)}.png`;
	}

	artworkCachePath(artUrl: string): string {
		return `${this.#artDir}/${hashCacheKey(artUrl)}.png`;
	}

	manifestIconCachePath(iconUrl: string): string {
		return `${this.#manifestsDir}/${hashCacheKey(iconUrl)}.png`;
	}

	getCachedFaviconPath(favUrl: string, pageUrl = ''): string | null {
		if (!favUrl || favUrl.startsWith('chrome://')) return null;
		const path = this.faviconCachePath(favUrl, pageUrl);
		return existsSync(path) ? path : null;
	}

	getCachedArtworkPath(artUrl: string): string | null {
		if (!artUrl || !isAssetSourceUrl(artUrl)) return null;
		const path = this.artworkCachePath(artUrl);
		return existsSync(path) ? path : null;
	}

	getCachedManifestIconPath(iconUrl: string): string | null {
		if (!iconUrl || !isAssetSourceUrl(iconUrl)) return null;
		const path = this.manifestIconCachePath(iconUrl);
		return existsSync(path) ? path : null;
	}

	resolveIconFast(favUrl: string, pageUrl: string, title = ''): string | null {
		const cached = this.getCachedFaviconPath(favUrl, pageUrl);
		if (cached) return cached;
		const host = extractHostname(pageUrl);
		if (host) {
			const byHost = this.#hostIcons.get(host);
			if (byHost && existsSync(byHost)) return byHost;
		}
		const cleanTitle = title.trim();
		if (cleanTitle) {
			const byTitle = this.#titleIcons.get(cleanTitle);
			if (byTitle && existsSync(byTitle)) return byTitle;
		}
		return null;
	}

	scheduleFaviconFetch(favUrl: string, pageUrl: string, title = ''): void {
		const host = extractHostname(pageUrl);
		const key = `${favUrl}|${host}`;
		this.#scheduleAsset({
			url: favUrl,
			rejectChrome: true,
			key,
			failKey: `fav:${key}`,
			inflightSet: this.#inflightFavicons,
			produce: async () =>
				(
					await ensureFaviconAsset(this.#io, {
						favUrl,
						pageUrl,
						faviconsDir: this.#faviconsDir,
						outPath: this.faviconCachePath(favUrl, pageUrl),
						fetchEnabled: this.#fetchEnabled
					})
				).path,
			onReady: (outPath) => {
				if (host) this.#setCapped(this.#hostIcons, host, outPath, HOST_ICON_LIMIT);
				const cleanTitle = title.trim();
				if (cleanTitle) this.#setCapped(this.#titleIcons, cleanTitle, outPath, TITLE_ICON_LIMIT);
			}
		});
	}

	scheduleArtworkFetch(artUrl: string): void {
		this.#scheduleAsset({
			url: artUrl,
			key: artUrl,
			failKey: `art:${artUrl}`,
			inflightSet: this.#inflightArt,
			produce: async () =>
				(
					await ensureSingleImageAsset(this.#io, {
						url: artUrl,
						dirPath: this.#artDir,
						outPath: this.artworkCachePath(artUrl),
						fetchEnabled: this.#fetchEnabled,
						spec: ART_ASSET_SPEC
					})
				).path
		});
	}

	scheduleManifestIconFetch(iconUrl: string): void {
		this.#scheduleAsset({
			url: iconUrl,
			key: iconUrl,
			failKey: `manifest:${iconUrl}`,
			inflightSet: this.#inflightManifestIcons,
			produce: async () =>
				(
					await ensureSingleImageAsset(this.#io, {
						url: iconUrl,
						dirPath: this.#manifestsDir,
						outPath: this.manifestIconCachePath(iconUrl),
						fetchEnabled: this.#fetchEnabled,
						spec: MANIFEST_ICON_ASSET_SPEC
					})
				).path
		});
	}

	#scheduleAsset(opts: {
		readonly url: string;
		readonly rejectChrome?: boolean;
		readonly key: string;
		readonly failKey: string;
		readonly inflightSet: Set<string>;
		readonly produce: () => Promise<string | null>;
		readonly onReady?: (outPath: string) => void;
	}): void {
		if (this.#disposed || !canFetchAssetUrl(opts.url, this.#fetchEnabled, opts.rejectChrome)) {
			return;
		}
		if (opts.inflightSet.has(opts.key) || isEntryRecentlyFailed(this.#failedAt, opts.failKey)) {
			return;
		}

		opts.inflightSet.add(opts.key);
		this.#enqueue(async () => {
			try {
				const outPath = await opts.produce();
				if (this.#disposed) return;
				if (!outPath) {
					markFailedEntry(this.#failedAt, opts.failKey);
					return;
				}
				opts.onReady?.(outPath);
				this.#onAssetReady?.();
			} catch {
				markFailedEntry(this.#failedAt, opts.failKey);
			} finally {
				opts.inflightSet.delete(opts.key);
			}
		});
	}

	/** Inserts `key` as most-recent and evicts the oldest entries beyond `limit` (Map insertion-order LRU). */
	#setCapped(map: Map<string, string>, key: string, value: string, limit: number): void {
		map.delete(key);
		map.set(key, value);
		while (map.size > limit) {
			const oldest = map.keys().next();
			if (oldest.done) break;
			map.delete(oldest.value);
		}
	}

	#enqueue(job: () => Promise<void>): void {
		if (this.#disposed) return;
		this.#jobQueue.push(job);
		this.#pumpQueue();
	}

	#pumpQueue(): void {
		while (!this.#disposed && this.#activeJobs < MAX_CONCURRENT_FETCHES && this.#jobQueue.length > 0) {
			const next = this.#jobQueue.shift();
			if (!next) continue;
			this.#activeJobs += 1;
			void next().finally(() => {
				this.#activeJobs -= 1;
				this.#pumpQueue();
			});
		}
	}

	async #fetchAssetBytes(
		url: string,
		maxBytes: number,
		fetchEnabled: boolean
	): Promise<FetchedAssetBytes | null> {
		if (this.#disposed) return null;
		const decoded = decodeDataUri(url);
		if (decoded) {
			return decoded.bytes.byteLength > 0 && decoded.bytes.byteLength <= maxBytes ? decoded : null;
		}
		if (!fetchEnabled || !isHttpUrl(url)) {
			return null;
		}
		const stopSignal = this.#stopController?.signal;
		if (!stopSignal || stopSignal.aborted) return null;
		const signal = AbortSignal.any([stopSignal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
		const resp = await fetch(url, {
			signal,
			headers: { 'User-Agent': BROWSER_USER_AGENT }
		});
		if (!resp.ok) return null;
		const cl = Number(resp.headers.get('content-length') ?? 0);
		if (Number.isFinite(cl) && cl > maxBytes) return null;
		const ab = await resp.arrayBuffer();
		if (ab.byteLength <= 0 || ab.byteLength > maxBytes) return null;
		const mime = (resp.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
		return { bytes: new Uint8Array(ab), mime };
	}

	async #writeTranscodedPng(
		bin: string,
		args: string[],
		bytes: Uint8Array,
		tmpPath: string,
		outPath: string,
		timeoutMs: number
	): Promise<boolean> {
		if (!which(bin)) return false;
		try {
			const res = await exec(args, {
				stdin: bytes,
				timeoutMs,
				signal: this.#stopController?.signal
			});
			if (res.ok && existsSync(tmpPath)) {
				const st = await stat(tmpPath);
				if (st && st.size > 0) {
					await move(tmpPath, outPath, { overwrite: true });
					return true;
				}
			}
		} catch {
			// Clean up below
		}
		await remove(tmpPath).catch(() => {});
		return false;
	}

	#writeSvgPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		size: number,
		keepAspect: boolean
	): Promise<boolean> {
		const tmpPath = `${dirPath}/.svg-${++this.#tempSeq}.tmp.png`;
		return this.#writeTranscodedPng(
			'rsvg-convert',
			buildRsvgConvertArgs(tmpPath, size, keepAspect),
			bytes,
			tmpPath,
			outPath,
			4000
		);
	}

	#writeFfmpegPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		maxEdge: number,
		square: boolean
	): Promise<boolean> {
		const tmpPath = `${dirPath}/.ff-${++this.#tempSeq}.tmp.png`;
		return this.#writeTranscodedPng(
			'ffmpeg',
			buildFfmpegPngArgs(tmpPath, maxEdge, square),
			bytes,
			tmpPath,
			outPath,
			5000
		);
	}

	async #pruneLru(dirPath: string, maxFiles: number): Promise<void> {
		try {
			const entries = await listDir(dirPath);
			const files = entries.filter((e) => e.kind === 'file' && !e.name.startsWith('.'));
			if (files.length <= maxFiles) return;
			const stats = await Promise.all(
				files.map(async (f) => ({ path: f.path, st: await stat(f.path).catch(() => null) }))
			);
			const valid = stats.filter((item): item is { path: string; st: NonNullable<typeof item.st> } =>
				Boolean(item.st)
			);
			if (valid.length <= maxFiles) return;
			valid.sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
			const excess = valid.slice(0, valid.length - maxFiles);
			await Promise.all(excess.map((item) => remove(item.path).catch(() => {})));
		} catch {
			// Ignore LRU pruning failures
		}
	}
}
