<script module lang="ts">
	/* global AbortSignal, fetch */
	import { existsSync, listDir, remove, stat, touch, writeBytes, writeText } from '#sys/fs';

	const MAX_REMOTE_ICON_BYTES = 4 * 1024 * 1024;
	const CACHE_MAX_FILES = 1200;
	const CACHE_MAX_BYTES = 16 * 1024 * 1024;
	const PRUNE_THROTTLE_MS = 30_000;

	let lastPruneMs = 0;
	let writesSincePrune = 0;
	let pruneInFlight: Promise<void> | null = null;
	let pruneQueued = false;
	const inFlightDownloads = new Map<string, Promise<string | null>>();
	const inFlightDataUris = new Map<string, Promise<string | null>>();
	const resolvedRemoteCache = new Map<string, string>();

	async function pruneLauncherImgCache(cacheDir: string): Promise<void> {
		try {
			const dirEntries = await listDir(cacheDir);
			const files = dirEntries.filter((entry) => entry.kind === 'file');
			if (files.length === 0) return;
			const entries: Array<{ path: string; size: number; mtimeMs: number }> = [];
			for (let i = 0; i < files.length; i += 64) {
				const chunk = files.slice(i, i + 64);
				const stats = await Promise.all(
					chunk.map(async (entry) => {
						const st = await stat(entry.path).catch(() => null);
						if (!st || st.kind !== 'file') return null;
						return { path: entry.path, size: st.size, mtimeMs: st.mtimeMs };
					})
				);
				for (const item of stats) if (item) entries.push(item);
			}
			let totalBytes = 0;
			for (const entry of entries) totalBytes += entry.size;
			if (entries.length <= CACHE_MAX_FILES && totalBytes <= CACHE_MAX_BYTES) return;
			entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
			let remaining = entries.length;
			for (const victim of entries) {
				if (remaining <= CACHE_MAX_FILES && totalBytes <= CACHE_MAX_BYTES) break;
				await remove(victim.path).catch(() => {});
				remaining -= 1;
				totalBytes = Math.max(0, totalBytes - victim.size);
			}
		} catch {
			// best-effort lazy cache cleanup
		}
	}

	function scheduleLauncherImgPrune(cacheDir: string, fromWrite = false): void {
		if (fromWrite) writesSincePrune += 1;
		if (pruneInFlight) {
			if (fromWrite) pruneQueued = true;
			return;
		}
		const now = Date.now();
		if (now - lastPruneMs < PRUNE_THROTTLE_MS && writesSincePrune < 16) return;
		writesSincePrune = 0;
		lastPruneMs = now;
		pruneInFlight = pruneLauncherImgCache(cacheDir).finally(() => {
			pruneInFlight = null;
			if (pruneQueued) {
				pruneQueued = false;
				scheduleLauncherImgPrune(cacheDir);
			}
		});
	}

	function hashIconUrl(url: string): string {
		let h = 2166136261;
		for (let i = 0; i < url.length; i++) {
			h ^= url.charCodeAt(i);
			h = Math.imul(h, 16777619);
		}
		return (h >>> 0).toString(16);
	}

	function decodeBase64Bytes(payload: string): Uint8Array {
		const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
		const clean = payload.replace(/[^A-Za-z0-9+/=]/g, '');
		const out: number[] = [];
		for (let i = 0; i < clean.length; i += 4) {
			const a = alphabet.indexOf(clean[i] ?? 'A');
			const b = alphabet.indexOf(clean[i + 1] ?? 'A');
			const c = clean[i + 2] === '=' ? 0 : alphabet.indexOf(clean[i + 2] ?? 'A');
			const d = clean[i + 3] === '=' ? 0 : alphabet.indexOf(clean[i + 3] ?? 'A');
			if (a < 0 || b < 0 || c < 0 || d < 0) continue;
			const n = (a << 18) | (b << 12) | (c << 6) | d;
			out.push((n >> 16) & 255);
			if (clean[i + 2] !== '=') out.push((n >> 8) & 255);
			if (clean[i + 3] !== '=') out.push(n & 255);
		}
		return new Uint8Array(out);
	}

	function decodeDataUriText(uri: string): string | null {
		const comma = uri.indexOf(',');
		if (comma < 0) return null;
		const meta = uri.slice(5, comma);
		const payload = uri.slice(comma + 1);
		try {
			if (/;base64/i.test(meta)) {
				return new TextDecoder('utf-8').decode(decodeBase64Bytes(payload));
			}
			return decodeURIComponent(payload);
		} catch {
			return null;
		}
	}

	function decodeDataUriBytes(uri: string): Uint8Array | null {
		const comma = uri.indexOf(',');
		if (comma < 0) return null;
		const meta = uri.slice(5, comma);
		const payload = uri.slice(comma + 1);
		try {
			if (/;base64/i.test(meta)) {
				return decodeBase64Bytes(payload);
			}
			return new TextEncoder().encode(decodeURIComponent(payload));
		} catch {
			return null;
		}
	}

	function sanitizeSvgText(source: string): string {
		let out = source;
		if (!/<svg[\s>]/i.test(out)) return out;
		const validPositive = (raw: string | undefined): number | null => {
			const match = String(raw ?? '').trim().match(/^(\d+(?:\.\d+)?)(?:px)?$/i);
			if (!match) return null;
			const n = Number.parseFloat(match[1]);
			return Number.isFinite(n) && n > 0 ? n : null;
		};
		const widthAttr = out.match(/\bwidth\s*=\s*["']([^"']*)["']/i)?.[1];
		const heightAttr = out.match(/\bheight\s*=\s*["']([^"']*)["']/i)?.[1];
		const viewBoxRaw = out.match(/\bviewBox\s*=\s*["']([^"']*)["']/i)?.[1];
		let vbW: number | null = null;
		let vbH: number | null = null;
		if (viewBoxRaw) {
			const parts = viewBoxRaw.trim().split(/[\s,]+/).map(Number);
			if (parts.length === 4 && parts.every((n) => Number.isFinite(n)) && parts[2] > 0 && parts[3] > 0) {
				vbW = parts[2];
				vbH = parts[3];
			}
		}
		const fbW = validPositive(widthAttr) ?? vbW ?? validPositive(heightAttr) ?? 24;
		const fbH = validPositive(heightAttr) ?? vbH ?? validPositive(widthAttr) ?? fbW;
		if (/undefined|NaN/i.test(out)) {
			out = out.replace(/(\bwidth\s*=\s*["'])undefined(["'])/gi, `$1${fbW}$2`);
			out = out.replace(/(\bheight\s*=\s*["'])undefined(["'])/gi, `$1${fbH}$2`);
			out = out.replace(/(\bviewBox\s*=\s*["'])([^"']*(?:undefined|NaN)[^"']*)(["'])/gi, `$10 0 ${fbW} ${fbH}$3`);
		}
		return out;
	}

	function dataUriCacheTarget(uri: string, cacheDir: string): { ext: string; target: string } {
		const metaEnd = uri.indexOf(',');
		const meta = metaEnd > 0 ? uri.slice(5, metaEnd).toLowerCase() : '';
		const ext = meta.includes('svg')
			? 'svg'
			: meta.includes('png')
				? 'png'
				: meta.includes('webp')
					? 'webp'
					: meta.includes('jpeg') || meta.includes('jpg')
						? 'jpg'
						: meta.includes('gif')
							? 'gif'
							: 'img';
		return { ext, target: `${cacheDir}/data-v2-${hashIconUrl(uri)}.${ext}` };
	}

	function ensureDataUriCached(uri: string, cacheDir: string): Promise<string | null> {
		const { ext, target } = dataUriCacheTarget(uri, cacheDir);
		const memo = resolvedRemoteCache.get(target);
		if (memo && existsSync(memo)) return Promise.resolve(memo);
		if (existsSync(target)) {
			resolvedRemoteCache.set(target, target);
			return Promise.resolve(target);
		}
		const existing = inFlightDataUris.get(target);
		if (existing) return existing;

		const task = (async (): Promise<string | null> => {
			try {
				if (ext === 'svg') {
					const decoded = decodeDataUriText(uri);
					if (decoded === null) return null;
					await writeText(target, sanitizeSvgText(decoded), {
						mkdir: true,
						atomic: true,
						mode: 0o600
					});
				} else {
					const bytes = decodeDataUriBytes(uri);
					if (bytes === null || bytes.byteLength === 0) return null;
					await writeBytes(target, bytes, { mkdir: true, atomic: true, mode: 0o600 });
				}
				scheduleLauncherImgPrune(cacheDir, true);
				if (existsSync(target)) {
					resolvedRemoteCache.set(target, target);
					return target;
				}
				return null;
			} catch {
				return null;
			} finally {
				inFlightDataUris.delete(target);
			}
		})();
		inFlightDataUris.set(target, task);
		return task;
	}

	function ensureRemoteIconCached(
		url: string,
		cacheDir: string,
		target: string
	): Promise<string | null> {
		const existing = inFlightDownloads.get(target);
		if (existing) return existing;

		const task = (async (): Promise<string | null> => {
			try {
				const signal = AbortSignal.timeout(4000);
				const resp = await fetch(url, { signal });
				if (!resp.ok) return null;
				const contentLength = Number(resp.headers.get('content-length') ?? 0);
				if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_ICON_BYTES) {
					return null;
				}
				const buf = await resp.arrayBuffer();
				if (buf.byteLength === 0 || buf.byteLength > MAX_REMOTE_ICON_BYTES) return null;
				await writeBytes(target, new Uint8Array(buf), {
					mkdir: true,
					atomic: true,
					mode: 0o600
				});
				scheduleLauncherImgPrune(cacheDir, true);
				return existsSync(target) ? target : null;
			} catch {
				return null;
			} finally {
				inFlightDownloads.delete(target);
			}
		})();

		inFlightDownloads.set(target, task);
		return task;
	}
</script>

<script lang="ts">
	/**
	 * Universal IR Icon Renderer (`src/modules/launcher/views/LauncherIcon.svelte`).
	 *
	 * Renders Raycast / Vicinae `IRIcon` values:
	 * - Local image files (`CoverImage` async HiDPI thumbnail / bounded paintable)
	 * - Remote HTTP(S) images (cached locally into `$XDG_CACHE_HOME/shell/launcher-img/` asynchronously)
	 * - GTK icon theme icons (with graceful Material Symbol fallback)
	 * - Material Symbols Rounded (`MatIcon`)
	 * - Emoji glyphs
	 */
	import { icons, paths } from '#sys/desktop';
	import { CoverImage, MatIcon } from '#ui';
	import { resolveIRIcon } from '../icons.ts';
	import type { IRIcon } from '../ir.ts';

	let {
		icon,
		size = 20,
		width = undefined,
		height = undefined,
		assetDir,
		fallback = 'apps',
		radius = 6
	}: {
		icon?: IRIcon;
		size?: number;
		width?: number;
		height?: number;
		assetDir?: string;
		fallback?: string;
		radius?: number;
	} = $props();

	const renderW = $derived(width ?? size);
	const renderH = $derived(height ?? size);

	const resolved = $derived.by(() => {
		const snap = (globalThis as Record<string, any>).__SHELL_THEME_SNAPSHOT__;
		const isDark = !(snap && typeof snap === 'object' && snap.isLight === true);
		return resolveIRIcon(icon, {
			isDark,
			assetDir,
			fallbackMaterial: fallback,
			hasThemeIcon
		});
	});

	const effectiveRadius = $derived(resolved.mask === 'circle' ? Math.round(size / 2) : radius);

	let cachedUrlPath = $state<string | null>(null);

	function hashUrl(url: string): string {
		let h = 2166136261;
		for (let i = 0; i < url.length; i++) {
			h ^= url.charCodeAt(i);
			h = Math.imul(h, 16777619);
		}
		return (h >>> 0).toString(16);
	}

	function hasThemeIcon(iconName: string): boolean {
		if (!iconName || iconName.startsWith('/')) return false;
		return icons.exists(iconName);
	}

	const imageFile = $derived(
		resolved.kind === 'file' ? resolved.value : resolved.kind === 'url' ? cachedUrlPath : null
	);
	const imageTint = $derived(imageFile ? resolved.tintColor : undefined);

	$effect(() => {
		if (resolved.kind !== 'url') {
			cachedUrlPath = null;
			return;
		}
		const url = resolved.value;
		const cacheDir = paths.cache('shell', 'launcher-img');
		if (url.startsWith('data:')) {
			const { target } = dataUriCacheTarget(url, cacheDir);
			if (existsSync(target)) {
				resolvedRemoteCache.set(target, target);
				cachedUrlPath = target;
				return;
			}
			cachedUrlPath = null;
			let cancelled = false;
			void ensureDataUriCached(url, cacheDir).then((readyPath) => {
				if (!cancelled && readyPath && existsSync(readyPath)) {
					cachedUrlPath = readyPath;
				}
			});
			return () => {
				cancelled = true;
			};
		}
		if (!url.startsWith('http://') && !url.startsWith('https://')) {
			cachedUrlPath = null;
			return;
		}

		const target = `${cacheDir}/${hashUrl(url)}.img`;
		const memoPath = resolvedRemoteCache.get(target);
		if (memoPath && existsSync(memoPath)) {
			cachedUrlPath = memoPath;
			if (!pruneInFlight) void touch(memoPath).catch(() => {});
			return;
		}
		if (memoPath) resolvedRemoteCache.delete(target);
		if (existsSync(target)) {
			cachedUrlPath = target;
			resolvedRemoteCache.set(target, target);
			if (!pruneInFlight) {
				void touch(target).catch(() => {});
			}
			scheduleLauncherImgPrune(cacheDir);
			return;
		}
		cachedUrlPath = null;
		let cancelled = false;

		void ensureRemoteIconCached(url, cacheDir, target).then((readyPath) => {
			if (!cancelled && readyPath && existsSync(readyPath)) {
				resolvedRemoteCache.set(target, readyPath);
				cachedUrlPath = readyPath;
			}
		});

		return () => {
			cancelled = true;
		};
	});
</script>

{#if imageFile}
	<CoverImage
		file={imageFile}
		width={renderW}
		height={renderH}
		radius={effectiveRadius}
		tint={imageTint}
	/>
{:else if resolved.kind === 'emoji'}
	<label class="lnch-emoji-glyph" label={resolved.value} halign="center" valign="center" />
{:else if resolved.kind === 'theme' && hasThemeIcon(resolved.value)}
	<image icon-name={resolved.value} pixel-size={size} />
{:else}
	<MatIcon
		name={resolved.kind === 'material' ? resolved.value : fallback}
		{size}
		style={resolved.tintColor ? `color: ${resolved.tintColor};` : undefined}
	/>
{/if}
