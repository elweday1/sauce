import { getEnv } from '#host/env';
import { existsSync, listDir, mkdir, move, remove, stat, touch, writeBytes } from '#sys/fs';
import { exec, which } from '#sys/process';
import { extractHostname } from './match.ts';

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'svg' | 'ico' | 'webp' | 'avif' | 'unknown';

export interface BrowserAssetCacheOptions {
	readonly cacheDir?: string;
	readonly fetchEnabled?: boolean;
	readonly onAssetReady?: () => void;
}

const FAVICON_SIZE = 128;
const HIGH_RES_MIN_EDGE = 96;
const ART_MAX_EDGE = 512;
const MANIFEST_ICON_SIZE = 192;
const MANIFEST_ICON_MIN_DIRECT = 128;
const MANIFEST_ICON_MAX_DIRECT = 512;
const FAVICON_LRU_LIMIT = 200;
const ART_LRU_LIMIT = 80;
const MANIFEST_ICON_LRU_LIMIT = 240;
const FAVICON_MAX_BYTES = 2 * 1024 * 1024;
const ART_MAX_BYTES = 4 * 1024 * 1024;
const MANIFEST_ICON_MAX_BYTES = 4 * 1024 * 1024;
const FAILED_TTL_MS = 60_000;
const HOST_ICON_LIMIT = 256;
const TITLE_ICON_LIMIT = 256;
const FAILED_LIMIT = 512;
const FETCH_TIMEOUT_MS = 4000;
const MAX_CONCURRENT_FETCHES = 3;
const BROWSER_USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/155.0 Safari/537.36';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export function hashCacheKey(input: string): string {
	const bytes = textEncoder.encode(input);
	let h1 = 0x811c9dc5;
	let h2 = 0x811c9dc5 ^ 0x9e3779b9;
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i];
		h1 ^= b;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= (b + (i & 0xff)) & 0xff;
		h2 = Math.imul(h2, 0x9e3779b1);
	}
	return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function readU16BE(bytes: Uint8Array, off: number): number {
	return ((bytes[off] << 8) | bytes[off + 1]) >>> 0;
}

function readU16LE(bytes: Uint8Array, off: number): number {
	return (bytes[off] | (bytes[off + 1] << 8)) >>> 0;
}

function readU32BE(bytes: Uint8Array, off: number): number {
	return (
		((bytes[off] << 24) | (bytes[off + 1] << 16) | (bytes[off + 2] << 8) | bytes[off + 3]) >>>
		0
	);
}

function matchAscii(bytes: Uint8Array, off: number, str: string): boolean {
	if (off < 0 || off + str.length > bytes.length) return false;
	for (let i = 0; i < str.length; i++) {
		if (bytes[off + i] !== str.charCodeAt(i)) return false;
	}
	return true;
}

export function detectImageFormat(bytes: Uint8Array, mime = ''): ImageFormat {
	if (bytes.length >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return 'png';
	}
	if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return 'jpeg';
	}
	if (matchAscii(bytes, 0, 'GIF87a') || matchAscii(bytes, 0, 'GIF89a')) {
		return 'gif';
	}
	if (bytes.length >= 12 && matchAscii(bytes, 0, 'RIFF') && matchAscii(bytes, 8, 'WEBP')) {
		return 'webp';
	}
	if (
		bytes.length >= 12 &&
		matchAscii(bytes, 4, 'ftyp') &&
		(matchAscii(bytes, 8, 'avif') ||
			matchAscii(bytes, 8, 'avis') ||
			matchAscii(bytes, 8, 'mif1') ||
			matchAscii(bytes, 8, 'heic'))
	) {
		return 'avif';
	}
	if (
		bytes.length >= 6 &&
		bytes[0] === 0x00 &&
		bytes[1] === 0x00 &&
		(bytes[2] === 0x01 || bytes[2] === 0x02) &&
		bytes[3] === 0x00
	) {
		return 'ico';
	}
	const head = textDecoder.decode(bytes.subarray(0, Math.min(256, bytes.length))).trimStart().toLowerCase();
	if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
		return 'svg';
	}
	if (mime.toLowerCase().includes('svg')) {
		return 'svg';
	}
	return 'unknown';
}

export function probeImageMaxEdge(bytes: Uint8Array, fmt: ImageFormat): number {
	switch (fmt) {
		case 'png': {
			if (bytes.length < 24 || !matchAscii(bytes, 12, 'IHDR')) return 0;
			const w = readU32BE(bytes, 16);
			const h = readU32BE(bytes, 20);
			return Math.max(w, h);
		}
		case 'gif': {
			if (bytes.length < 10) return 0;
			return Math.max(readU16LE(bytes, 6), readU16LE(bytes, 8));
		}
		case 'ico': {
			if (bytes.length < 6) return 0;
			const count = Math.min(readU16LE(bytes, 4), 16);
			let best = 0;
			for (let i = 0; i < count; i++) {
				const off = 6 + i * 16;
				if (off + 2 > bytes.length) break;
				const w = bytes[off] === 0 ? 256 : bytes[off];
				const h = bytes[off + 1] === 0 ? 256 : bytes[off + 1];
				best = Math.max(best, w, h);
			}
			return best;
		}
		case 'jpeg': {
			let i = 2;
			while (i + 3 < bytes.length) {
				if (bytes[i] !== 0xff) {
					i++;
					continue;
				}
				while (i < bytes.length && bytes[i] === 0xff) i++;
				if (i >= bytes.length) break;
				const marker = bytes[i++];
				if (marker === 0x00 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) {
					continue;
				}
				if (i + 2 > bytes.length) break;
				const segLen = readU16BE(bytes, i);
				if (segLen < 2 || i + segLen > bytes.length) break;
				const isSof =
					marker >= 0xc0 &&
					marker <= 0xcf &&
					marker !== 0xc4 &&
					marker !== 0xc8 &&
					marker !== 0xcc;
				if (isSof && segLen >= 7) {
					const h = readU16BE(bytes, i + 3);
					const w = readU16BE(bytes, i + 5);
					return Math.max(w, h);
				}
				i += segLen;
			}
			return 0;
		}
		case 'webp': {
			if (bytes.length < 30) return 0;
			if (matchAscii(bytes, 12, 'VP8X')) {
				const w = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
				const h = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
				return Math.max(w, h);
			}
			if (matchAscii(bytes, 12, 'VP8 ') && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
				const w = readU16LE(bytes, 26) & 0x3fff;
				const h = readU16LE(bytes, 28) & 0x3fff;
				return Math.max(w, h);
			}
			if (matchAscii(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
				const b0 = bytes[21];
				const b1 = bytes[22];
				const b2 = bytes[23];
				const b3 = bytes[24];
				const w = 1 + (((b1 & 0x3f) << 8) | b0);
				const h = 1 + (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6));
				return Math.max(w, h);
			}
			return 0;
		}
		default:
			return 0;
	}
}

export function decodeDataUri(url: string): { bytes: Uint8Array; mime: string } | null {
	if (!url.startsWith('data:')) return null;
	const hashIdx = url.indexOf('#');
	const withoutFragment = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
	const comma = withoutFragment.indexOf(',');
	if (comma < 0) return null;
	const header = withoutFragment.slice(5, comma);
	const payload = withoutFragment.slice(comma + 1);
	const mime = header.split(';')[0].trim().toLowerCase();
	if (/;base64\b/i.test(header)) {
		try {
			const clean = payload.replace(/\s+/g, '');
			const bin = globalThis.atob(clean);
			const bytes = new Uint8Array(bin.length);
			for (let i = 0; i < bin.length; i++) {
				bytes[i] = bin.charCodeAt(i);
			}
			return { bytes, mime };
		} catch {
			return null;
		}
	}
	try {
		return { bytes: textEncoder.encode(decodeURIComponent(payload)), mime };
	} catch {
		return null;
	}
}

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

	constructor(opts?: BrowserAssetCacheOptions) {
		const base = (opts?.cacheDir?.trim() || defaultBrowserCacheDir()).replace(/\/+$/, '');
		this.#faviconsDir = `${base}/favicons`;
		this.#artDir = `${base}/art`;
		this.#manifestsDir = `${base}/manifests`;
		this.#fetchEnabled = opts?.fetchEnabled ?? true;
		this.#onAssetReady = opts?.onAssetReady ?? null;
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
		if (!artUrl || (!artUrl.startsWith('http://') && !artUrl.startsWith('https://') && !artUrl.startsWith('data:'))) {
			return null;
		}
		const path = this.artworkCachePath(artUrl);
		return existsSync(path) ? path : null;
	}

	getCachedManifestIconPath(iconUrl: string): string | null {
		if (
			!iconUrl ||
			(!iconUrl.startsWith('http://') && !iconUrl.startsWith('https://') && !iconUrl.startsWith('data:'))
		) {
			return null;
		}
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
		if (this.#disposed || !favUrl || favUrl.startsWith('chrome://')) return;
		if (!favUrl.startsWith('http://') && !favUrl.startsWith('https://') && !favUrl.startsWith('data:')) {
			return;
		}
		if (!this.#fetchEnabled && !favUrl.startsWith('data:')) return;
		const host = extractHostname(pageUrl);
		const key = `${favUrl}|${host}`;
		const failKey = `fav:${key}`;
		if (this.#inflightFavicons.has(key) || this.#isRecentlyFailed(failKey)) return;

		this.#inflightFavicons.add(key);
		this.#enqueue(async () => {
			try {
				const outPath = await this.#ensureFaviconPng(favUrl, pageUrl);
				if (this.#disposed) return;
				if (!outPath) {
					this.#markFailed(failKey);
					return;
				}
				if (host) this.#setCapped(this.#hostIcons, host, outPath, HOST_ICON_LIMIT);
				const cleanTitle = title.trim();
				if (cleanTitle) this.#setCapped(this.#titleIcons, cleanTitle, outPath, TITLE_ICON_LIMIT);
				this.#onAssetReady?.();
			} catch {
				this.#markFailed(failKey);
			} finally {
				this.#inflightFavicons.delete(key);
			}
		});
	}

	scheduleArtworkFetch(artUrl: string): void {
		if (this.#disposed || !artUrl) return;
		if (!artUrl.startsWith('http://') && !artUrl.startsWith('https://') && !artUrl.startsWith('data:')) {
			return;
		}
		if (!this.#fetchEnabled && !artUrl.startsWith('data:')) return;
		const failKey = `art:${artUrl}`;
		if (this.#inflightArt.has(artUrl) || this.#isRecentlyFailed(failKey)) return;

		this.#inflightArt.add(artUrl);
		this.#enqueue(async () => {
			try {
				const outPath = await this.#ensureArtworkPng(artUrl);
				if (this.#disposed) return;
				if (!outPath) {
					this.#markFailed(failKey);
					return;
				}
				this.#onAssetReady?.();
			} catch {
				this.#markFailed(failKey);
			} finally {
				this.#inflightArt.delete(artUrl);
			}
		});
	}

	scheduleManifestIconFetch(iconUrl: string): void {
		if (this.#disposed || !iconUrl) return;
		if (
			!iconUrl.startsWith('http://') &&
			!iconUrl.startsWith('https://') &&
			!iconUrl.startsWith('data:')
		) {
			return;
		}
		if (!this.#fetchEnabled && !iconUrl.startsWith('data:')) return;
		const failKey = `manifest:${iconUrl}`;
		if (this.#inflightManifestIcons.has(iconUrl) || this.#isRecentlyFailed(failKey)) return;

		this.#inflightManifestIcons.add(iconUrl);
		this.#enqueue(async () => {
			try {
				const outPath = await this.#ensureManifestIconPng(iconUrl);
				if (this.#disposed) return;
				if (!outPath) {
					this.#markFailed(failKey);
					return;
				}
				this.#onAssetReady?.();
			} catch {
				this.#markFailed(failKey);
			} finally {
				this.#inflightManifestIcons.delete(iconUrl);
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

	#markFailed(key: string): void {
		const now = Date.now();
		// Sweep expired entries on write (insertion order == age order) so the map can't grow unbounded
		for (const [k, ts] of this.#failedAt) {
			if (now - ts < FAILED_TTL_MS) break;
			this.#failedAt.delete(k);
		}
		this.#failedAt.delete(key);
		this.#failedAt.set(key, now);
		while (this.#failedAt.size > FAILED_LIMIT) {
			const oldest = this.#failedAt.keys().next();
			if (oldest.done) break;
			this.#failedAt.delete(oldest.value);
		}
	}

	#isRecentlyFailed(key: string): boolean {
		const ts = this.#failedAt.get(key);
		if (ts === undefined) return false;
		if (Date.now() - ts < FAILED_TTL_MS) return true;
		this.#failedAt.delete(key);
		return false;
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

	async #fetchAssetBytes(url: string, maxBytes: number): Promise<{ bytes: Uint8Array; mime: string } | null> {
		if (this.#disposed) return null;
		const decoded = decodeDataUri(url);
		if (decoded) {
			return decoded.bytes.byteLength > 0 && decoded.bytes.byteLength <= maxBytes ? decoded : null;
		}
		if (!this.#fetchEnabled || (!url.startsWith('http://') && !url.startsWith('https://'))) {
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

	async #writeSvgPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		size: number,
		keepAspect: boolean
	): Promise<boolean> {
		if (!which('rsvg-convert')) return false;
		const seq = ++this.#tempSeq;
		const tmpPath = `${dirPath}/.svg-${seq}.tmp.png`;
		const args = ['rsvg-convert', '-w', String(size), '-h', String(size)];
		if (keepAspect) args.push('-a');
		args.push('-f', 'png', '-o', tmpPath);
		try {
			const res = await exec(args, {
				stdin: bytes,
				timeoutMs: 4000,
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

	async #writeFfmpegPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		maxEdge: number,
		square: boolean
	): Promise<boolean> {
		if (!which('ffmpeg')) return false;
		const seq = ++this.#tempSeq;
		const tmpPath = `${dirPath}/.ff-${seq}.tmp.png`;
		const vf = square
			? `format=rgba,scale=${maxEdge}:${maxEdge}:force_original_aspect_ratio=decrease,pad=${maxEdge}:${maxEdge}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
			: `scale=min(${maxEdge}\\,iw):min(${maxEdge}\\,ih):force_original_aspect_ratio=decrease`;
		try {
			const res = await exec(
				[
					'ffmpeg',
					'-v',
					'error',
					'-y',
					'-i',
					'pipe:0',
					'-vf',
					vf,
					'-frames:v',
					'1',
					'-f',
					'image2',
					'-c:v',
					'png',
					tmpPath
				],
				{
					stdin: bytes,
					timeoutMs: 5000,
					signal: this.#stopController?.signal
				}
			);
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

	async #ensureFaviconPng(favUrl: string, pageUrl: string): Promise<string | null> {
		await mkdir(this.#faviconsDir, { recursive: true });
		const outPath = this.faviconCachePath(favUrl, pageUrl);
		if (existsSync(outPath)) {
			const st = await stat(outPath).catch(() => null);
			if (st && st.size > 0) {
				await touch(outPath).catch(() => {});
				return outPath;
			}
		}

		type RasterCandidate = { bytes: Uint8Array; fmt: ImageFormat; edge: number };
		type FallbackCandidate = { bytes: Uint8Array; fmt: ImageFormat };

		let bestRaster: RasterCandidate | null = null;
		let fallbackRaster: FallbackCandidate | null = null;

		const inspectCandidate = async (
			bytes: Uint8Array,
			mime: string
		): Promise<'svg-written' | RasterCandidate | FallbackCandidate | null> => {
			const fmt = detectImageFormat(bytes, mime);
			if (fmt === 'svg') {
				if (await this.#writeSvgPng(bytes, outPath, this.#faviconsDir, FAVICON_SIZE, false)) {
					return 'svg-written';
				}
				return null;
			}
			const edge = probeImageMaxEdge(bytes, fmt);
			return edge > 0 ? { bytes, fmt, edge } : { bytes, fmt };
		};

		try {
			const fetched = await this.#fetchAssetBytes(favUrl, FAVICON_MAX_BYTES);
			if (fetched) {
				const res = await inspectCandidate(fetched.bytes, fetched.mime);
				if (res === 'svg-written') {
					await this.#pruneLru(this.#faviconsDir, FAVICON_LRU_LIMIT);
					return outPath;
				}
				if (res && 'edge' in res) {
					bestRaster = res;
				} else if (res) {
					fallbackRaster = res;
				}
			}
		} catch {
			// Fall through to origin candidates
		}

		if (
			this.#fetchEnabled &&
			(!bestRaster || bestRaster.edge < HIGH_RES_MIN_EDGE) &&
			(pageUrl.startsWith('http://') || pageUrl.startsWith('https://'))
		) {
			try {
				const parsed = new URL(pageUrl);
				const origin = parsed.origin;
				const candidates = [
					`${origin}/apple-touch-icon.png`,
					`https://www.google.com/s2/favicons?sz=${FAVICON_SIZE}&domain_url=${encodeURIComponent(origin)}`
				];
				for (const candUrl of candidates) {
					if (this.#disposed || candUrl === favUrl) continue;
					try {
						const cand = await this.#fetchAssetBytes(candUrl, FAVICON_MAX_BYTES);
						if (!cand) continue;
						const res = await inspectCandidate(cand.bytes, cand.mime);
						if (res === 'svg-written') {
							await this.#pruneLru(this.#faviconsDir, FAVICON_LRU_LIMIT);
							return outPath;
						}
						// Reject Google S2's tiny 16x16 generic blurry globe returned when a site has no favicon.
						if (
							candUrl.includes('google.com/s2/favicons') &&
							res &&
							'edge' in res &&
							res.edge <= 16
						) {
							continue;
						}
						if (res && 'edge' in res) {
							if (!bestRaster || res.edge > bestRaster.edge) {
								bestRaster = res;
							}
						} else if (res && !fallbackRaster) {
							fallbackRaster = res;
						}
						if (bestRaster && bestRaster.edge >= FAVICON_SIZE) {
							break;
						}
					} catch {
						// Try next candidate
					}
				}
			} catch {
				// Invalid page URL
			}
		}

		if (bestRaster) {
			if (
				(bestRaster.fmt === 'png' || bestRaster.fmt === 'jpeg') &&
				bestRaster.edge >= HIGH_RES_MIN_EDGE &&
				bestRaster.edge <= 256
			) {
				await writeBytes(outPath, bestRaster.bytes, { atomic: true, mkdir: true });
				await this.#pruneLru(this.#faviconsDir, FAVICON_LRU_LIMIT);
				return outPath;
			}
			if (
				await this.#writeFfmpegPng(bestRaster.bytes, outPath, this.#faviconsDir, FAVICON_SIZE, true)
			) {
				await this.#pruneLru(this.#faviconsDir, FAVICON_LRU_LIMIT);
				return outPath;
			}
			if (bestRaster.fmt === 'png' || bestRaster.fmt === 'jpeg' || bestRaster.fmt === 'ico') {
				await writeBytes(outPath, bestRaster.bytes, { atomic: true, mkdir: true });
				await this.#pruneLru(this.#faviconsDir, FAVICON_LRU_LIMIT);
				return outPath;
			}
		}

		if (fallbackRaster) {
			if (
				await this.#writeFfmpegPng(
					fallbackRaster.bytes,
					outPath,
					this.#faviconsDir,
					FAVICON_SIZE,
					true
				)
			) {
				await this.#pruneLru(this.#faviconsDir, FAVICON_LRU_LIMIT);
				return outPath;
			}
		}

		return null;
	}

	async #ensureArtworkPng(artUrl: string): Promise<string | null> {
		await mkdir(this.#artDir, { recursive: true });
		const outPath = this.artworkCachePath(artUrl);
		if (existsSync(outPath)) {
			const st = await stat(outPath).catch(() => null);
			if (st && st.size > 0) {
				await touch(outPath).catch(() => {});
				return outPath;
			}
		}

		const fetched = await this.#fetchAssetBytes(artUrl, ART_MAX_BYTES);
		if (!fetched) return null;

		const fmt = detectImageFormat(fetched.bytes, fetched.mime);
		if (fmt === 'svg') {
			if (await this.#writeSvgPng(fetched.bytes, outPath, this.#artDir, ART_MAX_EDGE, true)) {
				await this.#pruneLru(this.#artDir, ART_LRU_LIMIT);
				return outPath;
			}
			return null;
		}

		const maxEdge = probeImageMaxEdge(fetched.bytes, fmt);
		if ((fmt === 'png' || fmt === 'jpeg') && maxEdge > 0 && maxEdge <= ART_MAX_EDGE) {
			await writeBytes(outPath, fetched.bytes, { atomic: true, mkdir: true });
			await this.#pruneLru(this.#artDir, ART_LRU_LIMIT);
			return outPath;
		}

		if (await this.#writeFfmpegPng(fetched.bytes, outPath, this.#artDir, ART_MAX_EDGE, false)) {
			await this.#pruneLru(this.#artDir, ART_LRU_LIMIT);
			return outPath;
		}

		if (fmt === 'png' || fmt === 'jpeg' || fmt === 'gif' || fmt === 'webp') {
			await writeBytes(outPath, fetched.bytes, { atomic: true, mkdir: true });
			await this.#pruneLru(this.#artDir, ART_LRU_LIMIT);
			return outPath;
		}

		return null;
	}

	async #ensureManifestIconPng(iconUrl: string): Promise<string | null> {
		await mkdir(this.#manifestsDir, { recursive: true });
		const outPath = this.manifestIconCachePath(iconUrl);
		if (existsSync(outPath)) {
			const st = await stat(outPath).catch(() => null);
			if (st && st.size > 0) {
				await touch(outPath).catch(() => {});
				return outPath;
			}
		}

		const fetched = await this.#fetchAssetBytes(iconUrl, MANIFEST_ICON_MAX_BYTES);
		if (!fetched) return null;

		const fmt = detectImageFormat(fetched.bytes, fetched.mime);
		if (fmt === 'svg') {
			if (
				await this.#writeSvgPng(
					fetched.bytes,
					outPath,
					this.#manifestsDir,
					MANIFEST_ICON_SIZE,
					false
				)
			) {
				await this.#pruneLru(this.#manifestsDir, MANIFEST_ICON_LRU_LIMIT);
				return outPath;
			}
			return null;
		}

		const maxEdge = probeImageMaxEdge(fetched.bytes, fmt);
		if (
			(fmt === 'png' || fmt === 'jpeg') &&
			maxEdge >= MANIFEST_ICON_MIN_DIRECT &&
			maxEdge <= MANIFEST_ICON_MAX_DIRECT
		) {
			await writeBytes(outPath, fetched.bytes, { atomic: true, mkdir: true });
			await this.#pruneLru(this.#manifestsDir, MANIFEST_ICON_LRU_LIMIT);
			return outPath;
		}

		if (
			await this.#writeFfmpegPng(
				fetched.bytes,
				outPath,
				this.#manifestsDir,
				MANIFEST_ICON_SIZE,
				true
			)
		) {
			await this.#pruneLru(this.#manifestsDir, MANIFEST_ICON_LRU_LIMIT);
			return outPath;
		}

		if (fmt === 'png' || fmt === 'jpeg' || fmt === 'webp' || fmt === 'ico') {
			await writeBytes(outPath, fetched.bytes, { atomic: true, mkdir: true });
			await this.#pruneLru(this.#manifestsDir, MANIFEST_ICON_LRU_LIMIT);
			return outPath;
		}

		return null;
	}
}
