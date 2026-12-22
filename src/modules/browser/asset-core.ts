/**
 * Pure zero-dependency image sniffing, binary dimension probing, data-URI decoding,
 * cache hashing, candidate ranking, and asset pipeline core shared by both
 * `src/modules/browser/asset-cache.ts` (GJS) and `src/modules/browser/worker.ts` (`sauce-core`).
 */

export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'svg' | 'ico' | 'webp' | 'avif' | 'unknown';

export interface FetchedAssetBytes {
	readonly bytes: Uint8Array;
	readonly mime: string;
}

export interface RasterCandidate {
	readonly bytes: Uint8Array;
	readonly fmt: ImageFormat;
	readonly edge: number;
}

export interface FallbackCandidate {
	readonly bytes: Uint8Array;
	readonly fmt: ImageFormat;
}

export interface EnsureAssetResult {
	readonly path: string | null;
	readonly cached: boolean;
}

export interface SingleImageAssetSpec {
	readonly maxBytes: number;
	readonly lruLimit: number;
	readonly svgSize: number;
	readonly svgKeepAspect: boolean;
	readonly ffmpegMaxEdge: number;
	readonly ffmpegSquare: boolean;
	readonly directMinEdge: number;
	readonly directMaxEdge: number;
	readonly fallbackFormats: readonly ImageFormat[];
}

export interface AssetIoAdapter {
	ensureDir(dirPath: string): Promise<void>;
	checkCachedAndTouch(outPath: string): Promise<boolean>;
	fetchAssetBytes(
		url: string,
		maxBytes: number,
		fetchEnabled: boolean
	): Promise<FetchedAssetBytes | null>;
	writeBytesAtomic(outPath: string, bytes: Uint8Array): Promise<void>;
	writeSvgPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		size: number,
		keepAspect: boolean
	): Promise<boolean>;
	writeFfmpegPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		maxEdge: number,
		square: boolean
	): Promise<boolean>;
	pruneLru(dirPath: string, maxFiles: number): Promise<void>;
	isDisposed(): boolean;
}

export const FAVICON_SIZE = 128;
export const HIGH_RES_MIN_EDGE = 96;
export const ART_MAX_EDGE = 512;
export const MANIFEST_ICON_SIZE = 192;
export const MANIFEST_ICON_MIN_DIRECT = 128;
export const MANIFEST_ICON_MAX_DIRECT = 512;
export const FAVICON_LRU_LIMIT = 200;
export const ART_LRU_LIMIT = 80;
export const MANIFEST_ICON_LRU_LIMIT = 240;
export const FAVICON_MAX_BYTES = 2 * 1024 * 1024;
export const ART_MAX_BYTES = 4 * 1024 * 1024;
export const MANIFEST_ICON_MAX_BYTES = 4 * 1024 * 1024;
export const FAILED_TTL_MS = 60_000;
export const FAILED_LIMIT = 512;
export const FETCH_TIMEOUT_MS = 4000;
export const MAX_CONCURRENT_FETCHES = 3;
export const BROWSER_USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/155.0 Safari/537.36';

export const ART_ASSET_SPEC: SingleImageAssetSpec = {
	maxBytes: ART_MAX_BYTES,
	lruLimit: ART_LRU_LIMIT,
	svgSize: ART_MAX_EDGE,
	svgKeepAspect: true,
	ffmpegMaxEdge: ART_MAX_EDGE,
	ffmpegSquare: false,
	directMinEdge: 1,
	directMaxEdge: ART_MAX_EDGE,
	fallbackFormats: ['png', 'jpeg', 'gif', 'webp']
};

export const MANIFEST_ICON_ASSET_SPEC: SingleImageAssetSpec = {
	maxBytes: MANIFEST_ICON_MAX_BYTES,
	lruLimit: MANIFEST_ICON_LRU_LIMIT,
	svgSize: MANIFEST_ICON_SIZE,
	svgKeepAspect: false,
	ffmpegMaxEdge: MANIFEST_ICON_SIZE,
	ffmpegSquare: true,
	directMinEdge: MANIFEST_ICON_MIN_DIRECT,
	directMaxEdge: MANIFEST_ICON_MAX_DIRECT,
	fallbackFormats: ['png', 'jpeg', 'webp', 'ico']
};

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

export function hashCacheKey(input: string): string {
	const bytes = textEncoder.encode(input);
	let h1 = 0x811c9dc5;
	let h2 = 0x811c9dc5 ^ 0x9e3779b9;
	for (let i = 0; i < bytes.length; i++) {
		const b = bytes[i]!;
		h1 ^= b;
		h1 = Math.imul(h1, 0x01000193);
		h2 ^= (b + (i & 0xff)) & 0xff;
		h2 = Math.imul(h2, 0x9e3779b1);
	}
	return `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0).toString(16).padStart(8, '0')}`;
}

function readU16BE(bytes: Uint8Array, off: number): number {
	return ((bytes[off]! << 8) | bytes[off + 1]!) >>> 0;
}

function readU16LE(bytes: Uint8Array, off: number): number {
	return (bytes[off]! | (bytes[off + 1]! << 8)) >>> 0;
}

function readU32BE(bytes: Uint8Array, off: number): number {
	return (
		((bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!) >>>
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
	if (
		bytes.length >= 8 &&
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
	const head = textDecoder
		.decode(bytes.subarray(0, Math.min(256, bytes.length)))
		.trimStart()
		.toLowerCase();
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
				const w = bytes[off] === 0 ? 256 : bytes[off]!;
				const h = bytes[off + 1] === 0 ? 256 : bytes[off + 1]!;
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
				const marker = bytes[i++]!;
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
				const w = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
				const h = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
				return Math.max(w, h);
			}
			if (
				matchAscii(bytes, 12, 'VP8 ') &&
				bytes[23] === 0x9d &&
				bytes[24] === 0x01 &&
				bytes[25] === 0x2a
			) {
				const w = readU16LE(bytes, 26) & 0x3fff;
				const h = readU16LE(bytes, 28) & 0x3fff;
				return Math.max(w, h);
			}
			if (matchAscii(bytes, 12, 'VP8L') && bytes[20] === 0x2f) {
				const b0 = bytes[21]!;
				const b1 = bytes[22]!;
				const b2 = bytes[23]!;
				const b3 = bytes[24]!;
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

export function decodeDataUri(url: string): FetchedAssetBytes | null {
	if (!url.startsWith('data:')) return null;
	const hashIdx = url.indexOf('#');
	const withoutFragment = hashIdx >= 0 ? url.slice(0, hashIdx) : url;
	const comma = withoutFragment.indexOf(',');
	if (comma < 0) return null;
	const header = withoutFragment.slice(5, comma);
	const payload = withoutFragment.slice(comma + 1);
	const mime = header.split(';')[0]!.trim().toLowerCase();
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

export function isHttpUrl(url: string): boolean {
	return url.startsWith('http://') || url.startsWith('https://');
}

export function isAssetSourceUrl(url: string): boolean {
	return isHttpUrl(url) || url.startsWith('data:');
}

export function canFetchAssetUrl(url: string, fetchEnabled: boolean, rejectChrome = false): boolean {
	if (!url) return false;
	if (rejectChrome && url.startsWith('chrome://')) return false;
	if (!isAssetSourceUrl(url)) return false;
	if (!fetchEnabled && !url.startsWith('data:')) return false;
	return true;
}

export function buildRsvgConvertArgs(outPath: string, size: number, keepAspect: boolean): string[] {
	const args = ['rsvg-convert', '-w', String(size), '-h', String(size)];
	if (keepAspect) args.push('-a');
	args.push('-f', 'png', '-o', outPath);
	return args;
}

export function buildFfmpegPngArgs(outPath: string, maxEdge: number, square: boolean): string[] {
	const vf = square
		? `format=rgba,scale=${maxEdge}:${maxEdge}:force_original_aspect_ratio=decrease,pad=${maxEdge}:${maxEdge}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
		: `scale=min(${maxEdge}\\,iw):min(${maxEdge}\\,ih):force_original_aspect_ratio=decrease`;
	return [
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
		outPath
	];
}

export function markFailedEntry(
	failedAt: Map<string, number>,
	key: string,
	ttlMs = FAILED_TTL_MS,
	limit = FAILED_LIMIT
): void {
	const now = Date.now();
	// Sweep expired entries on write (insertion order == age order) so the map can't grow unbounded
	for (const [k, ts] of failedAt) {
		if (now - ts < ttlMs) break;
		failedAt.delete(k);
	}
	failedAt.delete(key);
	failedAt.set(key, now);
	while (failedAt.size > limit) {
		const oldest = failedAt.keys().next();
		if (oldest.done) break;
		failedAt.delete(oldest.value);
	}
}

export function isEntryRecentlyFailed(
	failedAt: Map<string, number>,
	key: string,
	ttlMs = FAILED_TTL_MS
): boolean {
	const ts = failedAt.get(key);
	if (ts === undefined) return false;
	if (Date.now() - ts < ttlMs) return true;
	failedAt.delete(key);
	return false;
}

export function getFaviconFallbackCandidates(pageUrl: string, primaryFavUrl: string): string[] {
	if (!isHttpUrl(pageUrl)) return [];
	try {
		const origin = new URL(pageUrl).origin;
		return [
			`${origin}/apple-touch-icon.png`,
			`https://www.google.com/s2/favicons?sz=${FAVICON_SIZE}&domain_url=${encodeURIComponent(origin)}`
		].filter((candUrl) => candUrl !== primaryFavUrl);
	} catch {
		return [];
	}
}

export function isRejectedFaviconCandidate(candUrl: string, edge: number): boolean {
	// Reject Google S2's tiny 16x16 generic blurry globe returned when a site has no favicon.
	return candUrl.includes('google.com/s2/favicons') && edge <= 16;
}

export function pickBetterRasterCandidate(
	current: RasterCandidate | null,
	next: RasterCandidate
): RasterCandidate {
	return !current || next.edge > current.edge ? next : current;
}

export async function ensureFaviconAsset(
	io: AssetIoAdapter,
	opts: {
		readonly favUrl: string;
		readonly pageUrl: string;
		readonly faviconsDir: string;
		readonly outPath: string;
		readonly fetchEnabled: boolean;
	}
): Promise<EnsureAssetResult> {
	const { favUrl, pageUrl, faviconsDir, outPath, fetchEnabled } = opts;
	await io.ensureDir(faviconsDir);
	if (await io.checkCachedAndTouch(outPath)) {
		return { path: outPath, cached: true };
	}

	let bestRaster: RasterCandidate | null = null;
	let fallbackRaster: FallbackCandidate | null = null;

	const inspectCandidate = async (
		bytes: Uint8Array,
		mime: string
	): Promise<'svg-written' | RasterCandidate | FallbackCandidate | null> => {
		const fmt = detectImageFormat(bytes, mime);
		if (fmt === 'svg') {
			if (await io.writeSvgPng(bytes, outPath, faviconsDir, FAVICON_SIZE, false)) {
				return 'svg-written';
			}
			return null;
		}
		const edge = probeImageMaxEdge(bytes, fmt);
		return edge > 0 ? { bytes, fmt, edge } : { bytes, fmt };
	};

	try {
		const fetched = await io.fetchAssetBytes(favUrl, FAVICON_MAX_BYTES, fetchEnabled);
		if (fetched) {
			const res = await inspectCandidate(fetched.bytes, fetched.mime);
			if (res === 'svg-written') {
				await io.pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
				return { path: outPath, cached: false };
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

	if (fetchEnabled && (!bestRaster || bestRaster.edge < HIGH_RES_MIN_EDGE)) {
		for (const candUrl of getFaviconFallbackCandidates(pageUrl, favUrl)) {
			if (io.isDisposed()) continue;
			try {
				const cand = await io.fetchAssetBytes(candUrl, FAVICON_MAX_BYTES, fetchEnabled);
				if (!cand) continue;
				const res = await inspectCandidate(cand.bytes, cand.mime);
				if (res === 'svg-written') {
					await io.pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
					return { path: outPath, cached: false };
				}
				if (res && 'edge' in res) {
					if (isRejectedFaviconCandidate(candUrl, res.edge)) continue;
					bestRaster = pickBetterRasterCandidate(bestRaster, res);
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
	}

	if (bestRaster) {
		if (
			(bestRaster.fmt === 'png' || bestRaster.fmt === 'jpeg') &&
			bestRaster.edge >= HIGH_RES_MIN_EDGE &&
			bestRaster.edge <= 256
		) {
			await io.writeBytesAtomic(outPath, bestRaster.bytes);
			await io.pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}
		if (await io.writeFfmpegPng(bestRaster.bytes, outPath, faviconsDir, FAVICON_SIZE, true)) {
			await io.pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}
		if (bestRaster.fmt === 'png' || bestRaster.fmt === 'jpeg' || bestRaster.fmt === 'ico') {
			await io.writeBytesAtomic(outPath, bestRaster.bytes);
			await io.pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}
	}

	if (fallbackRaster) {
		if (await io.writeFfmpegPng(fallbackRaster.bytes, outPath, faviconsDir, FAVICON_SIZE, true)) {
			await io.pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}
	}

	return { path: null, cached: false };
}

export async function ensureSingleImageAsset(
	io: AssetIoAdapter,
	opts: {
		readonly url: string;
		readonly dirPath: string;
		readonly outPath: string;
		readonly fetchEnabled: boolean;
		readonly spec: SingleImageAssetSpec;
	}
): Promise<EnsureAssetResult> {
	const { url, dirPath, outPath, fetchEnabled, spec } = opts;
	await io.ensureDir(dirPath);
	if (await io.checkCachedAndTouch(outPath)) {
		return { path: outPath, cached: true };
	}

	const fetched = await io.fetchAssetBytes(url, spec.maxBytes, fetchEnabled);
	if (!fetched) return { path: null, cached: false };

	const fmt = detectImageFormat(fetched.bytes, fetched.mime);
	if (fmt === 'svg') {
		if (await io.writeSvgPng(fetched.bytes, outPath, dirPath, spec.svgSize, spec.svgKeepAspect)) {
			await io.pruneLru(dirPath, spec.lruLimit);
			return { path: outPath, cached: false };
		}
		return { path: null, cached: false };
	}

	const maxEdge = probeImageMaxEdge(fetched.bytes, fmt);
	if (
		(fmt === 'png' || fmt === 'jpeg') &&
		maxEdge >= spec.directMinEdge &&
		maxEdge <= spec.directMaxEdge
	) {
		await io.writeBytesAtomic(outPath, fetched.bytes);
		await io.pruneLru(dirPath, spec.lruLimit);
		return { path: outPath, cached: false };
	}

	if (await io.writeFfmpegPng(fetched.bytes, outPath, dirPath, spec.ffmpegMaxEdge, spec.ffmpegSquare)) {
		await io.pruneLru(dirPath, spec.lruLimit);
		return { path: outPath, cached: false };
	}

	if (spec.fallbackFormats.includes(fmt)) {
		await io.writeBytesAtomic(outPath, fetched.bytes);
		await io.pruneLru(dirPath, spec.lruLimit);
		return { path: outPath, cached: false };
	}

	return { path: null, cached: false };
}
