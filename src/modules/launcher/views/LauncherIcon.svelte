<script lang="ts">
	/* global AbortController, AbortSignal, fetch */
	/**
	 * Universal IR Icon Renderer (`src/modules/launcher/views/LauncherIcon.svelte`).
	 *
	 * Renders Raycast / Vicinae `IRIcon` values:
	 * - Local image files (`CoverImage` async HiDPI thumbnail)
	 * - Remote HTTP(S) images (cached locally into `$XDG_CACHE_HOME/shell/launcher-img/` asynchronously)
	 * - GTK icon theme icons (with graceful Material Symbol fallback)
	 * - Material Symbols Rounded (`MatIcon`)
	 * - Emoji glyphs
	 */
	import { icons, paths } from '#sys/desktop';
	import { existsSync, writeBytes } from '#sys/fs';
	import { CoverImage, MatIcon } from '#ui';
	import { resolveIRIcon } from '../icons.ts';
	import type { IRIcon } from '../ir.ts';

	let {
		icon,
		size = 20,
		assetDir,
		fallback = 'apps',
		radius = 6
	}: {
		icon?: IRIcon;
		size?: number;
		assetDir?: string;
		fallback?: string;
		radius?: number;
	} = $props();

	const resolved = $derived.by(() => {
		const snap = (globalThis as Record<string, any>).__SHELL_THEME_SNAPSHOT__;
		const isDark = !(snap && typeof snap === 'object' && snap.isLight === true);
		return resolveIRIcon(icon, {
			isDark,
			assetDir,
			fallbackMaterial: fallback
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

	const MAX_REMOTE_ICON_BYTES = 4 * 1024 * 1024;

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
			return;
		}
		cachedUrlPath = null;
		const controller = new AbortController();
		const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(4000)]);

		void (async () => {
			try {
				const resp = await fetch(url, { signal });
				if (!resp.ok) return;
				const contentLength = Number(resp.headers.get('content-length') ?? 0);
				if (Number.isFinite(contentLength) && contentLength > MAX_REMOTE_ICON_BYTES) return;
				const buf = await resp.arrayBuffer();
				if (buf.byteLength === 0 || buf.byteLength > MAX_REMOTE_ICON_BYTES) return;
				await writeBytes(target, new Uint8Array(buf), {
					mkdir: true,
					atomic: true,
					mode: 0o600
				});
				if (!controller.signal.aborted && existsSync(target)) {
					cachedUrlPath = target;
				}
			} catch {
				// leave fallback icon
			}
		})();

		return () => {
			controller.abort();
		};
	});
</script>

{#if resolved.kind === 'file'}
	<CoverImage file={resolved.value} width={size} height={size} radius={effectiveRadius} />
{:else if resolved.kind === 'url' && cachedUrlPath}
	<CoverImage file={cachedUrlPath} width={size} height={size} radius={effectiveRadius} />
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
