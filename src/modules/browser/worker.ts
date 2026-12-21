/**
 * Browser Asset Cache Supervised Worker (`src/modules/browser/worker.ts`).
 *
 * Offloads heavy HTTP favicon/artwork/manifest-icon fetching, image format probing,
 * `ffmpeg` / `rsvg-convert` transcoding, and LRU cache pruning from the GTK4/GJS main
 * thread into the `sauce-core` worker daemon (`platform: 'node'`, zero `#gtk`/`#sys` deps).
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ImageFormat } from './asset-cache.ts';
import { extractHostname } from './match.ts';

export interface BrowserAssetWorkerResult {
	readonly path: string | null;
	readonly uri: string | null;
	readonly cached: boolean;
	readonly host?: string;
	readonly title?: string;
}

export interface EnsureFaviconParams {
	readonly favUrl: string;
	readonly pageUrl?: string;
	readonly title?: string;
	readonly cacheDir?: string;
	readonly fetchEnabled?: boolean;
}

export interface EnsureArtParams {
	readonly artUrl: string;
	readonly cacheDir?: string;
	readonly fetchEnabled?: boolean;
}

export interface EnsureManifestIconParams {
	readonly iconUrl: string;
	readonly cacheDir?: string;
	readonly fetchEnabled?: boolean;
}

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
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
const FAILED_LIMIT = 512;
const FETCH_TIMEOUT_MS = 4000;
const MAX_CONCURRENT_FETCHES = 3;
const BROWSER_USER_AGENT =
	'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/155.0 Safari/537.36';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder('utf-8');

function hashCacheKey(input: string): string {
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

function detectImageFormat(bytes: Uint8Array, mime = ''): ImageFormat {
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
	const head = textDecoder.decode(bytes.subarray(0, Math.min(256, bytes.length))).trimStart().toLowerCase();
	if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) {
		return 'svg';
	}
	if (mime.toLowerCase().includes('svg')) {
		return 'svg';
	}
	return 'unknown';
}

function probeImageMaxEdge(bytes: Uint8Array, fmt: ImageFormat): number {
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
			if (matchAscii(bytes, 12, 'VP8 ') && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a) {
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

function decodeDataUri(url: string): { bytes: Uint8Array; mime: string } | null {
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
			const buf = Buffer.from(clean, 'base64');
			return { bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), mime };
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

function defaultBrowserCacheDir(): string {
	const cacheHome = (process.env.XDG_CACHE_HOME || '').replace(/\/+$/, '');
	if (cacheHome) return `${cacheHome}/sauce/browser-cache`;
	const home = (process.env.HOME || '/tmp').replace(/\/+$/, '');
	return `${home}/.cache/sauce/browser-cache`;
}

function findBinary(bin: string): string | null {
	const pathEnv = process.env.PATH ?? '';
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		const full = path.join(dir, bin);
		try {
			if (fs.statSync(full).isFile()) {
				fs.accessSync(full, fs.constants.X_OK);
				return full;
			}
		} catch {
			// continue
		}
	}
	return null;
}

function buildCleanSpawnEnv(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	if (env.LD_PRELOAD && (env.LD_PRELOAD.includes('libwayland_blur') || env.LD_PRELOAD.includes('libgtk4-layer-shell'))) {
		const filtered = env.LD_PRELOAD
			.split(/[:\s]+/)
			.filter((e) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell'));
		if (filtered.length === 0) delete env.LD_PRELOAD;
		else env.LD_PRELOAD = filtered.join(':');
	}
	return env;
}

function toFileUri(filePath: string | null): string | null {
	if (!filePath) return null;
	try {
		return pathToFileURL(filePath).href;
	} catch {
		return null;
	}
}

export function createWorkerService(ctx: WorkerServiceContext) {
	let defaultCacheDir = defaultBrowserCacheDir();
	let defaultFetchEnabled = true;

	const failedAt = new Map<string, number>();
	const inflight = new Map<string, Promise<BrowserAssetWorkerResult>>();
	const activeProcesses = new Set<ChildProcess>();
	const activeControllers = new Set<AbortController>();
	const jobQueue: Array<() => Promise<void>> = [];
	let activeJobs = 0;
	let tempSeq = 0;
	let disposed = false;

	function resolveBaseDir(override?: string): string {
		const raw = override?.trim() ? override.trim() : defaultCacheDir;
		return raw.replace(/\/+$/, '');
	}

	function markFailed(key: string): void {
		const now = Date.now();
		// Sweep expired entries on write (insertion order == age order) so the map can't grow unbounded
		for (const [k, ts] of failedAt) {
			if (now - ts < FAILED_TTL_MS) break;
			failedAt.delete(k);
		}
		failedAt.delete(key);
		failedAt.set(key, now);
		while (failedAt.size > FAILED_LIMIT) {
			const oldest = failedAt.keys().next();
			if (oldest.done) break;
			failedAt.delete(oldest.value);
		}
	}

	function isRecentlyFailed(key: string): boolean {
		const ts = failedAt.get(key);
		if (ts === undefined) return false;
		if (Date.now() - ts < FAILED_TTL_MS) return true;
		failedAt.delete(key);
		return false;
	}

	function pumpQueue(): void {
		while (!disposed && activeJobs < MAX_CONCURRENT_FETCHES && jobQueue.length > 0) {
			const next = jobQueue.shift();
			if (!next) continue;
			activeJobs += 1;
			void next().finally(() => {
				activeJobs -= 1;
				pumpQueue();
			});
		}
	}

	function runQueued<T>(task: () => Promise<T>): Promise<T> {
		if (disposed) {
			return Promise.reject(new Error('Browser worker disposed'));
		}
		return new Promise<T>((resolve, reject) => {
			jobQueue.push(async () => {
				if (disposed) {
					reject(new Error('Browser worker disposed'));
					return;
				}
				try {
					resolve(await task());
				} catch (err) {
					reject(err);
				}
			});
			pumpQueue();
		});
	}

	function execWithStdin(argv: readonly string[], stdin: Uint8Array, timeoutMs: number): Promise<boolean> {
		if (disposed) return Promise.resolve(false);
		const bin = findBinary(argv[0]!);
		if (!bin) return Promise.resolve(false);

		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				resolve(ok);
			};

			let child: ChildProcess;
			try {
				child = spawn(bin, argv.slice(1), {
					stdio: ['pipe', 'ignore', 'ignore'],
					env: buildCleanSpawnEnv()
				});
			} catch {
				finish(false);
				return;
			}

			activeProcesses.add(child);
			const timer = setTimeout(() => {
				try {
					child.kill('SIGKILL');
				} catch {
					// ignore
				}
				finish(false);
			}, timeoutMs);

			child.once('error', () => {
				clearTimeout(timer);
				activeProcesses.delete(child);
				finish(false);
			});

			child.once('close', (code) => {
				clearTimeout(timer);
				activeProcesses.delete(child);
				finish(code === 0 && !disposed);
			});

			try {
				if (child.stdin) {
					child.stdin.on('error', () => {});
					child.stdin.end(stdin);
				}
			} catch {
				// ignore broken pipe
			}
		});
	}

	async function fetchAssetBytes(
		url: string,
		maxBytes: number,
		fetchEnabled: boolean
	): Promise<{ bytes: Uint8Array; mime: string } | null> {
		if (disposed) return null;
		const decoded = decodeDataUri(url);
		if (decoded) {
			return decoded.bytes.byteLength > 0 && decoded.bytes.byteLength <= maxBytes ? decoded : null;
		}
		if (!fetchEnabled || (!url.startsWith('http://') && !url.startsWith('https://'))) {
			return null;
		}
		const ac = new AbortController();
		activeControllers.add(ac);
		const tid = setTimeout(() => ac.abort(), FETCH_TIMEOUT_MS);
		try {
			const resp = await fetch(url, {
				signal: ac.signal,
				headers: { 'User-Agent': BROWSER_USER_AGENT }
			});
			if (!resp.ok || disposed) return null;
			const cl = Number(resp.headers.get('content-length') ?? 0);
			if (Number.isFinite(cl) && cl > maxBytes) {
				ac.abort();
				return null;
			}
			const ab = await resp.arrayBuffer();
			if (ab.byteLength <= 0 || ab.byteLength > maxBytes) return null;
			const mime = (resp.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
			return { bytes: new Uint8Array(ab), mime };
		} catch {
			return null;
		} finally {
			clearTimeout(tid);
			activeControllers.delete(ac);
		}
	}

	async function writeBytesAtomic(outPath: string, bytes: Uint8Array): Promise<void> {
		const dir = path.dirname(outPath);
		await fsp.mkdir(dir, { recursive: true });
		const tmpPath = path.join(dir, `.asset-${++tempSeq}-${process.pid}.tmp`);
		try {
			await fsp.writeFile(tmpPath, bytes);
			await fsp.rename(tmpPath, outPath);
		} catch (err) {
			await fsp.rm(tmpPath, { force: true }).catch(() => {});
			throw err;
		}
	}

	async function touchFile(filePath: string): Promise<void> {
		const now = new Date();
		await fsp.utimes(filePath, now, now);
	}

	async function writeSvgPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		size: number,
		keepAspect: boolean
	): Promise<boolean> {
		const tmpPath = path.join(dirPath, `.svg-${++tempSeq}-${process.pid}.tmp.png`);
		const args = ['rsvg-convert', '-w', String(size), '-h', String(size)];
		if (keepAspect) args.push('-a');
		args.push('-f', 'png', '-o', tmpPath);
		try {
			const ok = await execWithStdin(args, bytes, 4000);
			if (ok && fs.existsSync(tmpPath)) {
				const st = await fsp.stat(tmpPath);
				if (st.size > 0) {
					await fsp.rename(tmpPath, outPath);
					return true;
				}
			}
		} catch {
			// clean up below
		}
		await fsp.rm(tmpPath, { force: true }).catch(() => {});
		return false;
	}

	async function writeFfmpegPng(
		bytes: Uint8Array,
		outPath: string,
		dirPath: string,
		maxEdge: number,
		square: boolean
	): Promise<boolean> {
		const tmpPath = path.join(dirPath, `.ff-${++tempSeq}-${process.pid}.tmp.png`);
		const vf = square
			? `format=rgba,scale=${maxEdge}:${maxEdge}:force_original_aspect_ratio=decrease,pad=${maxEdge}:${maxEdge}:(ow-iw)/2:(oh-ih)/2:color=0x00000000`
			: `scale=min(${maxEdge}\\,iw):min(${maxEdge}\\,ih):force_original_aspect_ratio=decrease`;
		try {
			const ok = await execWithStdin(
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
				bytes,
				5000
			);
			if (ok && fs.existsSync(tmpPath)) {
				const st = await fsp.stat(tmpPath);
				if (st.size > 0) {
					await fsp.rename(tmpPath, outPath);
					return true;
				}
			}
		} catch {
			// clean up below
		}
		await fsp.rm(tmpPath, { force: true }).catch(() => {});
		return false;
	}

	async function pruneLru(dirPath: string, maxFiles: number): Promise<void> {
		try {
			const entries = await fsp.readdir(dirPath, { withFileTypes: true });
			const files = entries.filter((e) => e.isFile() && !e.name.startsWith('.'));
			if (files.length <= maxFiles) return;
			const stats = await Promise.all(
				files.map(async (f) => {
					const full = path.join(dirPath, f.name);
					const st = await fsp.stat(full).catch(() => null);
					return st ? { path: full, mtimeMs: st.mtimeMs } : null;
				})
			);
			const valid = stats.filter((s): s is { path: string; mtimeMs: number } => s !== null);
			if (valid.length <= maxFiles) return;
			valid.sort((a, b) => a.mtimeMs - b.mtimeMs);
			const excess = valid.slice(0, valid.length - maxFiles);
			await Promise.all(excess.map((item) => fsp.rm(item.path, { force: true }).catch(() => {})));
		} catch {
			// Ignore LRU pruning failures
		}
	}

	async function ensureFaviconPng(
		favUrl: string,
		pageUrl: string,
		cacheDir: string,
		fetchEnabled: boolean
	): Promise<{ path: string | null; cached: boolean }> {
		const faviconsDir = path.join(cacheDir, 'favicons');
		await fsp.mkdir(faviconsDir, { recursive: true });
		const host = extractHostname(pageUrl);
		const outPath = path.join(faviconsDir, `${hashCacheKey(`${favUrl}|${host}`)}.png`);
		if (fs.existsSync(outPath)) {
			const st = await fsp.stat(outPath).catch(() => null);
			if (st && st.size > 0) {
				await touchFile(outPath).catch(() => {});
				return { path: outPath, cached: true };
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
				if (await writeSvgPng(bytes, outPath, faviconsDir, FAVICON_SIZE, false)) {
					return 'svg-written';
				}
				return null;
			}
			const edge = probeImageMaxEdge(bytes, fmt);
			return edge > 0 ? { bytes, fmt, edge } : { bytes, fmt };
		};

		try {
			const fetched = await fetchAssetBytes(favUrl, FAVICON_MAX_BYTES, fetchEnabled);
			if (fetched) {
				const res = await inspectCandidate(fetched.bytes, fetched.mime);
				if (res === 'svg-written') {
					await pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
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

		if (
			fetchEnabled &&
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
					if (disposed || candUrl === favUrl) continue;
					try {
						const cand = await fetchAssetBytes(candUrl, FAVICON_MAX_BYTES, fetchEnabled);
						if (!cand) continue;
						const res = await inspectCandidate(cand.bytes, cand.mime);
						if (res === 'svg-written') {
							await pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
							return { path: outPath, cached: false };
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
				await writeBytesAtomic(outPath, bestRaster.bytes);
				await pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
				return { path: outPath, cached: false };
			}
			if (await writeFfmpegPng(bestRaster.bytes, outPath, faviconsDir, FAVICON_SIZE, true)) {
				await pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
				return { path: outPath, cached: false };
			}
			if (bestRaster.fmt === 'png' || bestRaster.fmt === 'jpeg' || bestRaster.fmt === 'ico') {
				await writeBytesAtomic(outPath, bestRaster.bytes);
				await pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
				return { path: outPath, cached: false };
			}
		}

		if (fallbackRaster) {
			if (await writeFfmpegPng(fallbackRaster.bytes, outPath, faviconsDir, FAVICON_SIZE, true)) {
				await pruneLru(faviconsDir, FAVICON_LRU_LIMIT);
				return { path: outPath, cached: false };
			}
		}

		return { path: null, cached: false };
	}

	async function ensureArtworkPng(
		artUrl: string,
		cacheDir: string,
		fetchEnabled: boolean
	): Promise<{ path: string | null; cached: boolean }> {
		const artDir = path.join(cacheDir, 'art');
		await fsp.mkdir(artDir, { recursive: true });
		const outPath = path.join(artDir, `${hashCacheKey(artUrl)}.png`);
		if (fs.existsSync(outPath)) {
			const st = await fsp.stat(outPath).catch(() => null);
			if (st && st.size > 0) {
				await touchFile(outPath).catch(() => {});
				return { path: outPath, cached: true };
			}
		}

		const fetched = await fetchAssetBytes(artUrl, ART_MAX_BYTES, fetchEnabled);
		if (!fetched) return { path: null, cached: false };

		const fmt = detectImageFormat(fetched.bytes, fetched.mime);
		if (fmt === 'svg') {
			if (await writeSvgPng(fetched.bytes, outPath, artDir, ART_MAX_EDGE, true)) {
				await pruneLru(artDir, ART_LRU_LIMIT);
				return { path: outPath, cached: false };
			}
			return { path: null, cached: false };
		}

		const maxEdge = probeImageMaxEdge(fetched.bytes, fmt);
		if ((fmt === 'png' || fmt === 'jpeg') && maxEdge > 0 && maxEdge <= ART_MAX_EDGE) {
			await writeBytesAtomic(outPath, fetched.bytes);
			await pruneLru(artDir, ART_LRU_LIMIT);
			return { path: outPath, cached: false };
		}

		if (await writeFfmpegPng(fetched.bytes, outPath, artDir, ART_MAX_EDGE, false)) {
			await pruneLru(artDir, ART_LRU_LIMIT);
			return { path: outPath, cached: false };
		}

		if (fmt === 'png' || fmt === 'jpeg' || fmt === 'gif' || fmt === 'webp') {
			await writeBytesAtomic(outPath, fetched.bytes);
			await pruneLru(artDir, ART_LRU_LIMIT);
			return { path: outPath, cached: false };
		}

		return { path: null, cached: false };
	}

	async function ensureManifestIconPng(
		iconUrl: string,
		cacheDir: string,
		fetchEnabled: boolean
	): Promise<{ path: string | null; cached: boolean }> {
		const manifestsDir = path.join(cacheDir, 'manifests');
		await fsp.mkdir(manifestsDir, { recursive: true });
		const outPath = path.join(manifestsDir, `${hashCacheKey(iconUrl)}.png`);
		if (fs.existsSync(outPath)) {
			const st = await fsp.stat(outPath).catch(() => null);
			if (st && st.size > 0) {
				await touchFile(outPath).catch(() => {});
				return { path: outPath, cached: true };
			}
		}

		const fetched = await fetchAssetBytes(iconUrl, MANIFEST_ICON_MAX_BYTES, fetchEnabled);
		if (!fetched) return { path: null, cached: false };

		const fmt = detectImageFormat(fetched.bytes, fetched.mime);
		if (fmt === 'svg') {
			if (await writeSvgPng(fetched.bytes, outPath, manifestsDir, MANIFEST_ICON_SIZE, false)) {
				await pruneLru(manifestsDir, MANIFEST_ICON_LRU_LIMIT);
				return { path: outPath, cached: false };
			}
			return { path: null, cached: false };
		}

		const maxEdge = probeImageMaxEdge(fetched.bytes, fmt);
		if (
			(fmt === 'png' || fmt === 'jpeg') &&
			maxEdge >= MANIFEST_ICON_MIN_DIRECT &&
			maxEdge <= MANIFEST_ICON_MAX_DIRECT
		) {
			await writeBytesAtomic(outPath, fetched.bytes);
			await pruneLru(manifestsDir, MANIFEST_ICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}

		if (await writeFfmpegPng(fetched.bytes, outPath, manifestsDir, MANIFEST_ICON_SIZE, true)) {
			await pruneLru(manifestsDir, MANIFEST_ICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}

		if (fmt === 'png' || fmt === 'jpeg' || fmt === 'webp' || fmt === 'ico') {
			await writeBytesAtomic(outPath, fetched.bytes);
			await pruneLru(manifestsDir, MANIFEST_ICON_LRU_LIMIT);
			return { path: outPath, cached: false };
		}

		return { path: null, cached: false };
	}

	function configure(opts: { cacheDir?: string; fetchEnabled?: boolean } = {}): {
		cacheDir: string;
		fetchEnabled: boolean;
	} {
		if (typeof opts.cacheDir === 'string' && opts.cacheDir.trim()) {
			defaultCacheDir = opts.cacheDir.trim().replace(/\/+$/, '');
		}
		if (typeof opts.fetchEnabled === 'boolean') {
			defaultFetchEnabled = opts.fetchEnabled;
		}
		return { cacheDir: defaultCacheDir, fetchEnabled: defaultFetchEnabled };
	}

	async function ensureFavicon(
		paramsOrFavUrl: EnsureFaviconParams | string,
		pageUrlArg = '',
		titleArg = ''
	): Promise<BrowserAssetWorkerResult> {
		const params: EnsureFaviconParams =
			typeof paramsOrFavUrl === 'string'
				? { favUrl: paramsOrFavUrl, pageUrl: pageUrlArg, title: titleArg }
				: (paramsOrFavUrl ?? { favUrl: '' });
		const favUrl = String(params.favUrl ?? '').trim();
		const pageUrl = String(params.pageUrl ?? '').trim();
		const title = String(params.title ?? '').trim();
		const host = extractHostname(pageUrl);
		const cacheDir = resolveBaseDir(params.cacheDir);
		const fetchEnabled = params.fetchEnabled ?? defaultFetchEnabled;

		if (
			disposed ||
			!favUrl ||
			favUrl.startsWith('chrome://') ||
			(!favUrl.startsWith('http://') && !favUrl.startsWith('https://') && !favUrl.startsWith('data:')) ||
			(!fetchEnabled && !favUrl.startsWith('data:'))
		) {
			return { path: null, uri: null, cached: false, host, title };
		}

		const key = `${cacheDir}|${favUrl}|${host}`;
		const failKey = `fav:${key}`;
		if (isRecentlyFailed(failKey)) {
			return { path: null, uri: null, cached: false, host, title };
		}

		const existingPromise = inflight.get(failKey);
		if (existingPromise) return existingPromise;

		const job = runQueued(async (): Promise<BrowserAssetWorkerResult> => {
			try {
				const res = await ensureFaviconPng(favUrl, pageUrl, cacheDir, fetchEnabled);
				if (disposed) return { path: null, uri: null, cached: false, host, title };
				if (!res.path) {
					markFailed(failKey);
					return { path: null, uri: null, cached: false, host, title };
				}
				const uri = toFileUri(res.path);
				ctx.emit('assets:ready', {
					kind: 'favicon',
					favUrl,
					pageUrl,
					host,
					title,
					path: res.path,
					uri,
					cached: res.cached
				});
				return { path: res.path, uri, cached: res.cached, host, title };
			} catch {
				markFailed(failKey);
				return { path: null, uri: null, cached: false, host, title };
			} finally {
				inflight.delete(failKey);
			}
		});

		inflight.set(failKey, job);
		return job;
	}

	async function ensureArt(
		paramsOrArtUrl: EnsureArtParams | string
	): Promise<BrowserAssetWorkerResult> {
		const params: EnsureArtParams =
			typeof paramsOrArtUrl === 'string'
				? { artUrl: paramsOrArtUrl }
				: (paramsOrArtUrl ?? { artUrl: '' });
		const artUrl = String(params.artUrl ?? '').trim();
		const cacheDir = resolveBaseDir(params.cacheDir);
		const fetchEnabled = params.fetchEnabled ?? defaultFetchEnabled;

		if (
			disposed ||
			!artUrl ||
			(!artUrl.startsWith('http://') && !artUrl.startsWith('https://') && !artUrl.startsWith('data:')) ||
			(!fetchEnabled && !artUrl.startsWith('data:'))
		) {
			return { path: null, uri: null, cached: false };
		}

		const failKey = `art:${cacheDir}|${artUrl}`;
		if (isRecentlyFailed(failKey)) {
			return { path: null, uri: null, cached: false };
		}

		const existingPromise = inflight.get(failKey);
		if (existingPromise) return existingPromise;

		const job = runQueued(async (): Promise<BrowserAssetWorkerResult> => {
			try {
				const res = await ensureArtworkPng(artUrl, cacheDir, fetchEnabled);
				if (disposed) return { path: null, uri: null, cached: false };
				if (!res.path) {
					markFailed(failKey);
					return { path: null, uri: null, cached: false };
				}
				const uri = toFileUri(res.path);
				ctx.emit('assets:ready', {
					kind: 'art',
					artUrl,
					path: res.path,
					uri,
					cached: res.cached
				});
				return { path: res.path, uri, cached: res.cached };
			} catch {
				markFailed(failKey);
				return { path: null, uri: null, cached: false };
			} finally {
				inflight.delete(failKey);
			}
		});

		inflight.set(failKey, job);
		return job;
	}

	async function ensureManifestIcon(
		paramsOrIconUrl: EnsureManifestIconParams | string
	): Promise<BrowserAssetWorkerResult> {
		const params: EnsureManifestIconParams =
			typeof paramsOrIconUrl === 'string'
				? { iconUrl: paramsOrIconUrl }
				: (paramsOrIconUrl ?? { iconUrl: '' });
		const iconUrl = String(params.iconUrl ?? '').trim();
		const cacheDir = resolveBaseDir(params.cacheDir);
		const fetchEnabled = params.fetchEnabled ?? defaultFetchEnabled;

		if (
			disposed ||
			!iconUrl ||
			(!iconUrl.startsWith('http://') && !iconUrl.startsWith('https://') && !iconUrl.startsWith('data:')) ||
			(!fetchEnabled && !iconUrl.startsWith('data:'))
		) {
			return { path: null, uri: null, cached: false };
		}

		const failKey = `manifest:${cacheDir}|${iconUrl}`;
		if (isRecentlyFailed(failKey)) {
			return { path: null, uri: null, cached: false };
		}

		const existingPromise = inflight.get(failKey);
		if (existingPromise) return existingPromise;

		const job = runQueued(async (): Promise<BrowserAssetWorkerResult> => {
			try {
				const res = await ensureManifestIconPng(iconUrl, cacheDir, fetchEnabled);
				if (disposed) return { path: null, uri: null, cached: false };
				if (!res.path) {
					markFailed(failKey);
					return { path: null, uri: null, cached: false };
				}
				const uri = toFileUri(res.path);
				ctx.emit('assets:ready', {
					kind: 'manifest',
					iconUrl,
					path: res.path,
					uri,
					cached: res.cached
				});
				return { path: res.path, uri, cached: res.cached };
			} catch {
				markFailed(failKey);
				return { path: null, uri: null, cached: false };
			} finally {
				inflight.delete(failKey);
			}
		});

		inflight.set(failKey, job);
		return job;
	}

	function clearFailed(filter?: string): { cleared: number } {
		if (!filter) {
			const count = failedAt.size;
			failedAt.clear();
			return { cleared: count };
		}
		const clean = String(filter).trim();
		let cleared = 0;
		for (const key of [...failedAt.keys()]) {
			if (key.includes(clean)) {
				failedAt.delete(key);
				cleared += 1;
			}
		}
		return { cleared };
	}

	function dispose(): void {
		disposed = true;
		jobQueue.length = 0;
		inflight.clear();
		failedAt.clear();
		for (const ac of [...activeControllers]) {
			try {
				ac.abort();
			} catch {
				// ignore
			}
		}
		activeControllers.clear();
		for (const child of [...activeProcesses]) {
			try {
				child.kill('SIGKILL');
			} catch {
				// ignore
			}
		}
		activeProcesses.clear();
	}

	return {
		methods: {
			configure,
			ensureFavicon,
			ensureArt,
			ensureManifestIcon,
			clearFailed
		},
		dispose
	};
}
