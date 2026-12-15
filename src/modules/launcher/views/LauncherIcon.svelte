<script module lang="ts">
	/* global AbortController, AbortSignal, fetch */
	import { existsSync, listDir, remove, stat, touch, writeBytes } from '#sys/fs';
	import { requestThumbnailImage } from '#ui';
	import {
		imageToPaintable,
		releaseImage,
		releasePaintable,
		unwrapPaintableHandle,
		type PaintableHandle
	} from '#ui/image';
	import { SignalScope, type UiElementLike } from '#ui/surface';

	const MAX_REMOTE_ICON_BYTES = 4 * 1024 * 1024;
	const CACHE_MAX_FILES = 80;
	const CACHE_MAX_BYTES = 8 * 1024 * 1024;
	const PRUNE_THROTTLE_MS = 30_000;

	let lastPruneMs = 0;
	let writesSincePrune = 0;
	let pruneInFlight: Promise<void> | null = null;
	const inFlightDownloads = new Map<string, Promise<string | null>>();

	async function pruneLauncherImgCache(cacheDir: string): Promise<void> {
		try {
			const names = await listDir(cacheDir);
			if (names.length === 0) return;
			const stats = await Promise.all(
				names.map(async (name) => {
					const fullPath = `${cacheDir}/${name}`;
					const st = await stat(fullPath).catch(() => null);
					if (!st || st.kind !== 'file') return null;
					return { path: fullPath, size: st.size, mtimeMs: st.mtimeMs };
				})
			);
			const entries = stats.filter(
				(e): e is { path: string; size: number; mtimeMs: number } => e !== null
			);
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
		if (pruneInFlight) return;
		const now = Date.now();
		if (now - lastPruneMs < PRUNE_THROTTLE_MS && writesSincePrune < 16) return;
		writesSincePrune = 0;
		lastPruneMs = now;
		pruneInFlight = pruneLauncherImgCache(cacheDir).finally(() => {
			pruneInFlight = null;
		});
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

	function bindBoundImage(filePath: string, pxSize: number) {
		return (widget: UiElementLike): (() => void) => {
			let disposed = false;
			let activeTex: PaintableHandle | null = null;
			const ac = new AbortController();
			const scope = new SignalScope();

			const clearPaintable = (): void => {
				try {
					(widget as any)?.set_paintable?.(null);
					(widget as any)?.set_filename?.(null);
				} catch {
					// ignore widget teardown
				}
				if (activeTex) {
					releasePaintable(activeTex);
					activeTex = null;
				}
			};

			scope.connect(widget, 'unmap', () => {
				ac.abort();
				clearPaintable();
			});

			const decodePx = Math.max(24, Math.min(96, Math.round(pxSize * 2)));
			void requestThumbnailImage(filePath, decodePx, decodePx, {
				crop: false,
				signal: ac.signal
			})
				.then((img) => {
					if (!img) {
						if (!disposed && !ac.signal.aborted && filePath) {
							try {
								(widget as any)?.set_filename?.(filePath);
							} catch {
								// ignore headless / invalid image
							}
						}
						return;
					}
					if (disposed || ac.signal.aborted) {
						releaseImage(img);
						return;
					}
					try {
						const tex = imageToPaintable(img);
						releaseImage(img);
						if (!tex) return;
						if (disposed || ac.signal.aborted) {
							releasePaintable(tex);
							return;
						}
						if (activeTex) releasePaintable(activeTex);
						activeTex = tex;
						(widget as any)?.set_paintable?.(unwrapPaintableHandle(tex));
					} catch {
						// ignore headless / invalid image
					}
				})
				.catch(() => {});

			return () => {
				disposed = true;
				ac.abort();
				scope.dispose();
				clearPaintable();
			};
		};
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

	$effect(() => {
		if (resolved.kind !== 'url') {
			cachedUrlPath = null;
			return;
		}
		const url = resolved.value;
		if (!url.startsWith('http://') && !url.startsWith('https://')) {
			cachedUrlPath = null;
			return;
		}

		const cacheDir = paths.cache('shell', 'launcher-img');
		const target = `${cacheDir}/${hashUrl(url)}.img`;
		if (existsSync(target)) {
			cachedUrlPath = target;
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
				cachedUrlPath = readyPath;
			}
		});

		return () => {
			cancelled = true;
		};
	});
</script>

{#if imageFile}
	{#if renderW <= 28 && renderH <= 28}
		<picture
			width-request={renderW}
			height-request={renderH}
			content-fit="contain"
			can-shrink={true}
			{@attach bindBoundImage(imageFile, Math.max(renderW, renderH))}
		/>
	{:else}
		<CoverImage file={imageFile} width={renderW} height={renderH} radius={effectiveRadius} />
	{/if}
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
