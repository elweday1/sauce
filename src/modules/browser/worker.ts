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
import {
	ART_ASSET_SPEC,
	BROWSER_USER_AGENT,
	buildFfmpegPngArgs,
	buildRsvgConvertArgs,
	canFetchAssetUrl,
	decodeDataUri,
	ensureFaviconAsset,
	ensureSingleImageAsset,
	FETCH_TIMEOUT_MS,
	hashCacheKey,
	isEntryRecentlyFailed,
	isHttpUrl,
	MANIFEST_ICON_ASSET_SPEC,
	markFailedEntry,
	MAX_CONCURRENT_FETCHES,
	type AssetIoAdapter,
	type EnsureAssetResult,
	type FetchedAssetBytes
} from './asset-core.ts';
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
	if (
		env.LD_PRELOAD &&
		(env.LD_PRELOAD.includes('libwayland_blur') || env.LD_PRELOAD.includes('libgtk4-layer-shell'))
	) {
		const filtered = env.LD_PRELOAD.split(/[:\s]+/).filter(
			(e) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell')
		);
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
	): Promise<FetchedAssetBytes | null> {
		if (disposed) return null;
		const decoded = decodeDataUri(url);
		if (decoded) {
			return decoded.bytes.byteLength > 0 && decoded.bytes.byteLength <= maxBytes ? decoded : null;
		}
		if (!fetchEnabled || !isHttpUrl(url)) {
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

	async function writeTranscodedPng(
		args: readonly string[],
		bytes: Uint8Array,
		tmpPath: string,
		outPath: string,
		timeoutMs: number
	): Promise<boolean> {
		try {
			const ok = await execWithStdin(args, bytes, timeoutMs);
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

	const assetIo: AssetIoAdapter = {
		ensureDir: async (dirPath) => {
			await fsp.mkdir(dirPath, { recursive: true });
		},
		checkCachedAndTouch: async (outPath) => {
			if (!fs.existsSync(outPath)) return false;
			const st = await fsp.stat(outPath).catch(() => null);
			if (!st || st.size <= 0) return false;
			const now = new Date();
			await fsp.utimes(outPath, now, now).catch(() => {});
			return true;
		},
		fetchAssetBytes,
		writeBytesAtomic,
		writeSvgPng: (bytes, outPath, dirPath, size, keepAspect) => {
			const tmpPath = path.join(dirPath, `.svg-${++tempSeq}-${process.pid}.tmp.png`);
			return writeTranscodedPng(buildRsvgConvertArgs(tmpPath, size, keepAspect), bytes, tmpPath, outPath, 4000);
		},
		writeFfmpegPng: (bytes, outPath, dirPath, maxEdge, square) => {
			const tmpPath = path.join(dirPath, `.ff-${++tempSeq}-${process.pid}.tmp.png`);
			return writeTranscodedPng(buildFfmpegPngArgs(tmpPath, maxEdge, square), bytes, tmpPath, outPath, 5000);
		},
		pruneLru,
		isDisposed: () => disposed
	};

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

	function ensureQueuedAsset(opts: {
		readonly url: string;
		readonly rejectChrome?: boolean;
		readonly fetchEnabled: boolean;
		readonly failKey: string;
		readonly extra?: Pick<BrowserAssetWorkerResult, 'host' | 'title'>;
		readonly eventMeta: Record<string, unknown>;
		readonly produce: () => Promise<EnsureAssetResult>;
	}): Promise<BrowserAssetWorkerResult> {
		const emptyResult = (): BrowserAssetWorkerResult => ({
			path: null,
			uri: null,
			cached: false,
			...(opts.extra ?? {})
		});

		if (disposed || !canFetchAssetUrl(opts.url, opts.fetchEnabled, opts.rejectChrome)) {
			return Promise.resolve(emptyResult());
		}
		if (isEntryRecentlyFailed(failedAt, opts.failKey)) {
			return Promise.resolve(emptyResult());
		}

		const existingPromise = inflight.get(opts.failKey);
		if (existingPromise) return existingPromise;

		const job = runQueued(async (): Promise<BrowserAssetWorkerResult> => {
			try {
				const res = await opts.produce();
				if (disposed) return emptyResult();
				if (!res.path) {
					markFailedEntry(failedAt, opts.failKey);
					return emptyResult();
				}
				const uri = toFileUri(res.path);
				ctx.emit('assets:ready', {
					...opts.eventMeta,
					path: res.path,
					uri,
					cached: res.cached
				});
				return { path: res.path, uri, cached: res.cached, ...(opts.extra ?? {}) };
			} catch {
				markFailedEntry(failedAt, opts.failKey);
				return emptyResult();
			} finally {
				inflight.delete(opts.failKey);
			}
		});

		inflight.set(opts.failKey, job);
		return job;
	}

	function ensureFavicon(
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
		const faviconsDir = path.join(cacheDir, 'favicons');
		const outPath = path.join(faviconsDir, `${hashCacheKey(`${favUrl}|${host}`)}.png`);

		return ensureQueuedAsset({
			url: favUrl,
			rejectChrome: true,
			fetchEnabled,
			failKey: `fav:${cacheDir}|${favUrl}|${host}`,
			extra: { host, title },
			eventMeta: { kind: 'favicon', favUrl, pageUrl, host, title },
			produce: () => ensureFaviconAsset(assetIo, { favUrl, pageUrl, faviconsDir, outPath, fetchEnabled })
		});
	}

	function ensureArt(paramsOrArtUrl: EnsureArtParams | string): Promise<BrowserAssetWorkerResult> {
		const params: EnsureArtParams =
			typeof paramsOrArtUrl === 'string'
				? { artUrl: paramsOrArtUrl }
				: (paramsOrArtUrl ?? { artUrl: '' });
		const artUrl = String(params.artUrl ?? '').trim();
		const cacheDir = resolveBaseDir(params.cacheDir);
		const fetchEnabled = params.fetchEnabled ?? defaultFetchEnabled;
		const artDir = path.join(cacheDir, 'art');
		const outPath = path.join(artDir, `${hashCacheKey(artUrl)}.png`);

		return ensureQueuedAsset({
			url: artUrl,
			fetchEnabled,
			failKey: `art:${cacheDir}|${artUrl}`,
			eventMeta: { kind: 'art', artUrl },
			produce: () =>
				ensureSingleImageAsset(assetIo, {
					url: artUrl,
					dirPath: artDir,
					outPath,
					fetchEnabled,
					spec: ART_ASSET_SPEC
				})
		});
	}

	function ensureManifestIcon(
		paramsOrIconUrl: EnsureManifestIconParams | string
	): Promise<BrowserAssetWorkerResult> {
		const params: EnsureManifestIconParams =
			typeof paramsOrIconUrl === 'string'
				? { iconUrl: paramsOrIconUrl }
				: (paramsOrIconUrl ?? { iconUrl: '' });
		const iconUrl = String(params.iconUrl ?? '').trim();
		const cacheDir = resolveBaseDir(params.cacheDir);
		const fetchEnabled = params.fetchEnabled ?? defaultFetchEnabled;
		const manifestsDir = path.join(cacheDir, 'manifests');
		const outPath = path.join(manifestsDir, `${hashCacheKey(iconUrl)}.png`);

		return ensureQueuedAsset({
			url: iconUrl,
			fetchEnabled,
			failKey: `manifest:${cacheDir}|${iconUrl}`,
			eventMeta: { kind: 'manifest', iconUrl },
			produce: () =>
				ensureSingleImageAsset(assetIo, {
					url: iconUrl,
					dirPath: manifestsDir,
					outPath,
					fetchEnabled,
					spec: MANIFEST_ICON_ASSET_SPEC
				})
		});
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
