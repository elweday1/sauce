<script lang="ts">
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
	import { downloadToFileAsync, getGI } from '#gtk';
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

	const effectiveRadius = $derived(
		resolved.mask === 'circle' ? Math.round(size / 2) : resolved.mask === 'roundedRectangle' ? radius : radius
	);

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
		const Gtk = getGI('Gtk', '4.0');
		const Gdk = getGI('Gdk', '4.0');
		if (!Gtk || !Gdk) return false;
		try {
			const display = Gdk.Display.get_default();
			const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
			return Boolean(theme?.has_icon?.(iconName));
		} catch {
			return false;
		}
	}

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
		const GLib = getGI('GLib', '2.0');
		const Gio = getGI('Gio', '2.0');
		if (!GLib || !Gio) return;

		const cacheDir = `${GLib.get_user_cache_dir()}/shell/launcher-img`;
		try {
			GLib.mkdir_with_parents(cacheDir, 0o700);
		} catch {
			return;
		}
		const target = `${cacheDir}/${hashUrl(url)}.img`;
		const file = Gio.File.new_for_path(target);
		if (file.query_exists(null)) {
			cachedUrlPath = target;
			return;
		}
		cachedUrlPath = null;
		let cancelled = false;
		const cancellable = Gio.Cancellable ? new Gio.Cancellable() : null;
		void downloadToFileAsync(url, target, { timeoutSec: 4, maxBytes: 4 * 1024 * 1024, cancellable })
			.then((ok) => {
				if (ok && !cancelled && file.query_exists(null)) {
					cachedUrlPath = target;
				}
			})
			.catch(() => {
				// leave fallback icon
			});
		return () => {
			cancelled = true;
			try {
				cancellable?.cancel?.();
			} catch {
				// ignore
			}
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
