/**
 * Layer-1 Layered CSS Stylesheet Manager (`HostCssLoader`).
 *
 * Manages clean, independently updatable stylesheet layers in strict cascade order:
 * 1. Base layer (`tokens.css`, `primitives.css`) — priority 500
 * 2. Dynamic wallpaper palette layer (`theme:dynamic-palette`) — priority 520
 * 3. Per-module layout layer (`module:<moduleId>[:<subId>]`) — priority 550,
 *    registered ONLY when a module starts and cleanly removed when stopped or reloaded
 * 4. Theme skin layer (`glass` / `glass-light` / `high-contrast`
 *    or custom `~/.config/shell/themes/<name>.css`) — priority 620 (ALWAYS wins over BASE + MODULE)
 * 5. Theme token override layer (`theme:tokens` from KDL `theme { ... }`) — priority 640
 * 6. Accessibility & adaptive runtime layer (`base:a11y`) — priority 660
 * 7. User override layer (`~/.config/shell/style.css` / `theme.css`) — priority 800
 *
 * Supports an injectable `CssBackend` (`applyCss` / `removeCss`) so it uses `Gtk.CssProvider`
 * in GJS and an inspectable in-memory stub in Node.js unit tests.
 */

import type { HostThemeConfig } from './config.ts';
import { getHostGI, getUserConfigDir, readTextFileSync } from './env.ts';

/** GTK4-compatible CSS cascade priorities for each host layer. */
export const HOST_CSS_PRIORITY = Object.freeze({
	BASE: 500,
	DYNAMIC_TOKENS: 520,
	MODULE: 550,
	THEME: 620,
	THEME_TOKENS: 640,
	A11Y: 660,
	USER: 800
});

/** Built-in theme identifiers supported out of the box (single unified Glass stylesheet with dark, light & high-contrast variants). */
export const BUILTIN_THEME_NAMES = ['glass'] as const;

export type BuiltinThemeName = (typeof BUILTIN_THEME_NAMES)[number];

/** Polarity / contrast variant sliced from a unified single-file theme stylesheet. */
export type ThemeVariant = 'dark' | 'light' | 'high-contrast';

/**
 * Extracts the active CSS for `variant` from a unified single-file theme stylesheet that
 * optionally separates variants with `/* @variant light *\/` and `/* @variant high-contrast *\/` markers.
 * - `'dark'` returns the base section before the first `@variant` marker.
 * - `'light'` / `'high-contrast'` returns base + the matching `@variant <name>` section.
 * Stylesheets without `@variant` markers are returned verbatim.
 */
export function extractThemeVariantCss(rawCss: string, variant: ThemeVariant): string {
	const markerRe = /\/\*\s*@variant\s+([a-z0-9_-]+)\s*\*\//gi;
	const sections: Array<{ name: string; start: number; bodyStart: number }> = [];
	let match: RegExpExecArray | null;
	while ((match = markerRe.exec(rawCss)) !== null) {
		sections.push({
			name: match[1].toLowerCase(),
			start: match.index,
			bodyStart: match.index + match[0].length
		});
	}
	if (sections.length === 0) return rawCss;

	const basePart = rawCss.slice(0, sections[0].start).trim();
	if (variant === 'dark') return basePart;

	const parts: string[] = basePart ? [basePart] : [];
	for (let i = 0; i < sections.length; i++) {
		if (sections[i].name !== variant) continue;
		const end = i + 1 < sections.length ? sections[i + 1].start : rawCss.length;
		const body = rawCss.slice(sections[i].bodyStart, end).trim();
		if (body) parts.push(body);
	}
	return parts.join('\n\n');
}

/** Snapshot of a currently applied stylesheet layer. */
export interface ActiveCssLayer {
	readonly id: string;
	readonly css: string;
	readonly priority: number;
}

/** Injectable CSS application backend (defaults to `Gtk.CssProvider` in GJS or memory in Node). */
export interface HostCssBackend {
	applyCss(layerId: string, css: string, priority: number): void;
	removeCss?(layerId: string): void;
	dispose?(): void;
}

/** Options for {@link HostCssLoader}. */
export interface HostCssLoaderOptions {
	/** Custom CSS application backend (or function shorthand `(layerId, css, priority) => void`). */
	backend?: HostCssBackend | ((layerId: string, css: string, priority: number) => void);
	/** Directory checked for custom user themes (`~/.config/shell/themes`). */
	userThemesDir?: string;
	/** Directory checked for full userland base stylesheet replacements (`~/.config/shell/styles`). */
	userStylesDir?: string;
	/** User-configured styles directory from `config.kdl` (`theme { styles-dir "..." }`). */
	configuredStylesDir?: string;
	/** Optional fallback styles directory on disk (e.g. repo `src/styles`). */
	shippedStylesDir?: string;
	/** Built-in theme stylesheet fallback sources keyed by theme name. */
	builtinThemes?: Record<string, string | (() => Promise<string>)>;
	/** File reader adapter (defaults to dual-runtime `readTextFileSync`). */
	readFile?: (filePath: string) => string | null;
}

/** Rewrites Svelte 5 `:where(.svelte-...)` selectors into GTK4-compatible `.svelte-...`. */
export function normalizeGtkCss(css: string): string {
	return css.replace(/:where\((\.svelte-[a-z0-9_-]+)\)/gi, '$1');
}

function pickReadableHexForeground(hex: string): string {
	const clean = hex.trim().replace(/^#/, '');
	const full =
		clean.length === 3
			? clean[0] + clean[0] + clean[1] + clean[1] + clean[2] + clean[2]
			: clean;
	if (!/^[0-9a-fA-F]{6}$/.test(full)) return '#ffffff';
	const r = parseInt(full.slice(0, 2), 16) / 255;
	const g = parseInt(full.slice(2, 4), 16) / 255;
	const b = parseInt(full.slice(4, 6), 16) / 255;
	const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
	const lum = 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
	return lum > 0.42 ? '#0b1018' : '#ffffff';
}

/**
 * Generates dynamic `:root` CSS custom property overrides from {@link HostThemeConfig}.
 */
export function buildThemeOverrideCss(theme: Partial<HostThemeConfig>): string {
	const defines: string[] = [];
	const vars: string[] = [];

	if (theme.accent) {
		const onPrimary = pickReadableHexForeground(theme.accent);
		defines.push(`@define-color accent_bg_color ${theme.accent};`);
		defines.push(`@define-color accent_fg_color ${onPrimary};`);
		defines.push(`@define-color shell_primary ${theme.accent};`);
		if (!theme.secondary) {
			defines.push(`@define-color accent_color ${theme.accent};`);
			defines.push(`@define-color shell_secondary ${theme.accent};`);
		}
		vars.push(`\t--shell-accent: ${theme.accent};`);
		vars.push(`\t--shell-primary: ${theme.accent};`);
		vars.push(`\t--shell-on-primary: ${onPrimary};`);
		vars.push(`\t--accent-bg-color: ${theme.accent};`);
		vars.push(`\t--accent-fg-color: ${onPrimary};`);
		vars.push(`\t--shell-pill-active-bg: color-mix(in srgb, ${theme.accent} 42%, rgba(255, 255, 255, 0.08));`);
		if (!theme.secondary) {
			vars.push(`\t--shell-secondary: ${theme.accent};`);
			vars.push(`\t--shell-on-secondary: ${onPrimary};`);
			vars.push(`\t--accent-color: ${theme.accent};`);
			vars.push(`\t--shell-focus-ring: ${theme.accent};`);
		}
	}
	if (theme.secondary) {
		const onSecondary = pickReadableHexForeground(theme.secondary);
		defines.push(`@define-color accent_color ${theme.secondary};`);
		defines.push(`@define-color shell_secondary ${theme.secondary};`);
		vars.push(`\t--shell-secondary: ${theme.secondary};`);
		vars.push(`\t--shell-on-secondary: ${onSecondary};`);
		vars.push(`\t--accent-color: ${theme.secondary};`);
		vars.push(`\t--shell-focus-ring: ${theme.secondary};`);
	}
	if (theme.font) {
		const escaped = theme.font.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
		vars.push(`\t--shell-font: "${escaped}", "Adwaita Sans", sans-serif;`);
		vars.push(`\t--shell-font-family: "${escaped}";`);
	}
	if (typeof theme.fontSize === 'number' && Number.isFinite(theme.fontSize)) {
		vars.push(`\t--shell-font-size: ${theme.fontSize}px;`);
	}
	if (typeof theme.radius === 'number' && Number.isFinite(theme.radius)) {
		const r = Math.max(0, Math.round(theme.radius));
		const inner = Math.max(0, r - 6);
		const pill = Math.max(0, r - 5);
		const xs = Math.max(0, Math.min(6, Math.round(r * 0.45)));
		const control = Math.max(0, r - 2);
		const bar = r === 0 ? 0 : Math.max(2, r - 1);
		const popover = r === 0 ? 0 : r + 2;
		const modal = r === 0 ? 0 : r + 6;
		vars.push(`\t--shell-radius: ${r}px;`);
		vars.push(`\t--shell-radius-inner: ${inner}px;`);
		vars.push(`\t--shell-radius-card: ${r}px;`);
		vars.push(`\t--shell-radius-control: ${control}px;`);
		vars.push(`\t--shell-radius-bar: ${bar}px;`);
		vars.push(`\t--shell-radius-popover: ${popover}px;`);
		vars.push(`\t--shell-radius-modal: ${modal}px;`);
		vars.push(`\t--shell-radius-pill: ${pill}px;`);
		vars.push(`\t--shell-radius-xs: ${xs}px;`);
		if (r === 0) {
			vars.push('\t--shell-radius-chip: 0px;');
			vars.push('\t--shell-radius-icon: 0px;');
			vars.push('\t--shell-radius-track: 0px;');
		}
	}

	const effectiveAnimScale = theme.reduceMotion
		? 0
		: typeof theme.animationScale === 'number' && Number.isFinite(theme.animationScale)
			? theme.animationScale
			: 1;
	if (theme.reduceMotion || effectiveAnimScale !== 1) {
		vars.push(`\t--shell-anim-scale: ${effectiveAnimScale};`);
		vars.push(`\t--shell-animation-scale: ${effectiveAnimScale};`);
	}
	if (theme.reduceMotion) {
		vars.push('\t--shell-dur-micro: 0ms;');
		vars.push('\t--shell-dur-fast: 0ms;');
		vars.push('\t--shell-dur-med: 0ms;');
		vars.push('\t--shell-dur-slow: 0ms;');
		vars.push('\t--shell-dur-exit: 0ms;');
	}

	if (theme.reduceTransparency) {
		vars.push('\t--shell-surface-alpha: 1;');
		vars.push('\t--shell-blur-radius: 0px;');
		vars.push('\t--shell-surface: var(--shell-surface-solid);');
		vars.push('\t--shell-surface-popover: var(--shell-surface-solid);');
		vars.push('\t--shell-glass-bar: var(--shell-surface-solid);');
		vars.push('\t--shell-glass-popover: var(--shell-surface-solid);');
		vars.push('\t--shell-glass-modal: var(--shell-surface-solid);');
		vars.push('\t--shell-glass-sheen: none;');
		vars.push('\t--shell-modal-sheen: none;');
	}

	if (theme.highContrast) {
		vars.push('\t--shell-high-contrast: 1;');
		vars.push('\t--shell-border-width: 2px;');
	}

	const blocks: string[] = [];
	if (defines.length > 0) {
		blocks.push(defines.join('\n'));
	}
	if (vars.length > 0) {
		blocks.push(`:root {\n${vars.join('\n')}\n}`);
	}
	if (theme.reduceTransparency) {
		blocks.push(
			[
				'popover.shell-popover > contents,',
				'popover.shell-popover > arrow,',
				'button.toast-pill,',
				'.shell-toast {',
				'\tbackground-color: var(--shell-surface-solid);',
				'\tbackground-image: none;',
				'}'
			].join('\n')
		);
	}
	if (theme.reduceMotion) {
		blocks.push(
			'* {\n\tanimation: none;\n\tanimation-duration: 0ms;\n\ttransition-duration: 0ms;\n}'
		);
	}
	return blocks.join('\n\n');
}

/**
 * Creates the default GTK4 `Gtk.CssProvider` backend when running in GJS, or a
 * lightweight no-op/in-memory backend when running in headless Node unit tests.
 */
function createDefaultCssBackend(): HostCssBackend {
	const providers = new Map<string, { provider: any; display: any; priority: number }>();

	function getDisplay(): any | null {
		const Gdk = getHostGI('Gdk', '4.0');
		if (!Gdk?.Display) return null;
		try {
			return Gdk.Display.get_default();
		} catch {
			return null;
		}
	}

	function loadIntoProvider(provider: any, css: string): void {
		if (typeof provider.load_from_string === 'function') {
			provider.load_from_string(css);
		} else if (typeof provider.load_from_data === 'function') {
			provider.load_from_data(css, -1);
		}
	}

	const MODULE_BUNDLE_KEY = '__module_bundle__';
	const EPHEMERAL_MODULE_PREFIXES = ['module:host-settings'];
	const moduleLayerTexts = new Map<string, string>();
	let moduleBundlePriority: number = HOST_CSS_PRIORITY.MODULE;
	let moduleFlushScheduled = false;
	let lastBundleCss: string | null = null;
	let lastBundlePriority: number = HOST_CSS_PRIORITY.MODULE;

	function isBundledModuleLayer(layerId: string): boolean {
		if (!layerId.startsWith('module:')) return false;
		for (const prefix of EPHEMERAL_MODULE_PREFIXES) {
			if (layerId === prefix || layerId.startsWith(`${prefix}:`)) return false;
		}
		return true;
	}

	function applySingleProvider(layerId: string, css: string, priority: number): void {
		const Gtk = getHostGI('Gtk', '4.0');
		const display = Gtk ? getDisplay() : null;
		if (!Gtk || !display) {
			return;
		}

		const existing = providers.get(layerId);
		if (existing && existing.display === display && existing.priority === priority) {
			loadIntoProvider(existing.provider, css);
			return;
		}

		if (existing) {
			try {
				Gtk.StyleContext.remove_provider_for_display(existing.display, existing.provider);
			} catch {
				// Display may have closed
			}
		}

		const provider = new Gtk.CssProvider();
		loadIntoProvider(provider, css);
		Gtk.StyleContext.add_provider_for_display(display, provider, priority);
		providers.set(layerId, { provider, display, priority });
	}

	function flushModuleBundle(): void {
		moduleFlushScheduled = false;
		if (moduleLayerTexts.size === 0) {
			lastBundleCss = null;
			const existing = providers.get(MODULE_BUNDLE_KEY);
			if (existing) {
				providers.delete(MODULE_BUNDLE_KEY);
				const Gtk = getHostGI('Gtk', '4.0');
				if (Gtk) {
					try {
						Gtk.StyleContext.remove_provider_for_display(existing.display, existing.provider);
					} catch {
						// Ignore closed display
					}
				}
			}
			return;
		}
		const combined = [...moduleLayerTexts.values()].join('\n');
		if (
			combined === lastBundleCss &&
			moduleBundlePriority === lastBundlePriority &&
			providers.has(MODULE_BUNDLE_KEY)
		) {
			return;
		}
		applySingleProvider(MODULE_BUNDLE_KEY, combined, moduleBundlePriority);
		lastBundleCss = combined;
		lastBundlePriority = moduleBundlePriority;
	}

	function scheduleModuleFlush(): void {
		if (moduleFlushScheduled) return;
		moduleFlushScheduled = true;
		queueMicrotask(flushModuleBundle);
	}

	return {
		applyCss(layerId: string, css: string, priority: number): void {
			if (isBundledModuleLayer(layerId)) {
				moduleBundlePriority = priority;
				moduleLayerTexts.set(layerId, css);
				scheduleModuleFlush();
				return;
			}
			applySingleProvider(layerId, css, priority);
		},

		removeCss(layerId: string): void {
			if (isBundledModuleLayer(layerId)) {
				if (moduleLayerTexts.delete(layerId)) {
					scheduleModuleFlush();
				}
				return;
			}
			const existing = providers.get(layerId);
			if (!existing) return;
			providers.delete(layerId);
			const Gtk = getHostGI('Gtk', '4.0');
			if (!Gtk) return;
			try {
				Gtk.StyleContext.remove_provider_for_display(existing.display, existing.provider);
			} catch {
				// Ignore closed display
			}
		},

		dispose(): void {
			moduleLayerTexts.clear();
			moduleFlushScheduled = false;
			lastBundleCss = null;
			for (const layerId of [...providers.keys()]) {
				const existing = providers.get(layerId);
				if (!existing) continue;
				providers.delete(layerId);
				const Gtk = getHostGI('Gtk', '4.0');
				if (Gtk) {
					try {
						Gtk.StyleContext.remove_provider_for_display(existing.display, existing.provider);
					} catch {
						// Ignore closed display
					}
				}
			}
			providers.clear();
		}
	};
}

/**
 * Layered CSS manager for the Layer-1 Host Runtime.
 */
export class HostCssLoader {
	private readonly backend: HostCssBackend;
	private readonly userThemesDir: string;
	private readonly userStylesDir: string;
	private configuredStylesDir: string | null;
	private readonly shippedStylesDir: string | null;
	private readonly builtinThemes = new Map<string, string | (() => Promise<string>)>();
	private readonly baseFallbacks = new Map<string, string>();
	private readonly readFile: (filePath: string) => string | null;

	private readonly layers = new Map<string, ActiveCssLayer>();
	private readonly moduleLayerKeys = new Map<string, Set<string>>();

	constructor(options: HostCssLoaderOptions = {}) {
		if (typeof options.backend === 'function') {
			const fn = options.backend;
			this.backend = {
				applyCss: fn,
				removeCss: (layerId) => fn(layerId, '', 0)
			};
		} else {
			this.backend = options.backend ?? createDefaultCssBackend();
		}

		const cfgRoot = `${getUserConfigDir().replace(/\/+$/, '')}/sauce/style`;
		this.userThemesDir = (options.userThemesDir ?? `${cfgRoot}/themes`).replace(/\/+$/, '');
		this.userStylesDir = (options.userStylesDir ?? cfgRoot).replace(/\/+$/, '');
		this.configuredStylesDir = options.configuredStylesDir
			? options.configuredStylesDir.replace(/\/+$/, '')
			: null;
		this.shippedStylesDir = options.shippedStylesDir
			? options.shippedStylesDir.replace(/\/+$/, '')
			: null;
		this.readFile = options.readFile ?? readTextFileSync;

		if (options.builtinThemes) {
			for (const [name, source] of Object.entries(options.builtinThemes)) {
				this.builtinThemes.set(name, source);
			}
		}
	}

	/** Registers or replaces a built-in theme stylesheet source. */
	registerBuiltinTheme(name: string, source: string | (() => Promise<string>)): void {
		this.builtinThemes.set(name, source);
	}

	/** Returns the user custom themes directory (`~/.config/shell/themes`). */
	getUserThemesDir(): string {
		return this.userThemesDir;
	}

	/** Returns the user base stylesheets directory (`~/.config/shell/styles`). */
	getUserStylesDir(): string {
		return this.userStylesDir;
	}

	/** Returns the configured styles directory from `config.kdl` (`theme { styles-dir "..." }`), if set. */
	getConfiguredStylesDir(): string | null {
		return this.configuredStylesDir;
	}

	/** Updates the config-driven styles directory (`theme { styles-dir "..." }`) and reloads base CSS layers. */
	setConfiguredStylesDir(dir: string | null | undefined): boolean {
		const normalized = dir?.trim() ? dir.trim().replace(/\/+$/, '') : null;
		if (normalized === this.configuredStylesDir) return false;
		this.configuredStylesDir = normalized;
		this.reloadBaseLayers();
		return true;
	}

	/** Returns the optional on-disk fallback stylesheets directory, if configured. */
	getShippedStylesDir(): string | null {
		return this.shippedStylesDir;
	}

	/**
	 * Resolves a base stylesheet (`tokens`, `primitives`, `a11y`) from userland first:
	 * 1. `config.kdl` `theme { styles-dir "..." }/<name>.css`
	 * 2. `~/.config/shell/styles/<name>.css` (default userland override)
	 * 3. `<shippedStylesDir>/<name>.css` (optional on-disk fallback)
	 * 4. `fallbackCss` (unit tests / embedded fallback)
	 */
	resolveBaseCss(
		name: string,
		fallbackCss = ''
	): { css: string; source: 'config' | 'user' | 'shipped' | 'fallback'; path: string | null } {
		if (this.configuredStylesDir) {
			const cfgPath = `${this.configuredStylesDir}/${name}.css`;
			const cfgCss = this.readFile(cfgPath);
			if (cfgCss !== null) {
				return { css: cfgCss, source: 'config', path: cfgPath };
			}
		}
		const userPath = `${this.userStylesDir}/${name}.css`;
		const userCss = this.readFile(userPath);
		if (userCss !== null) {
			return { css: userCss, source: 'user', path: userPath };
		}
		if (this.shippedStylesDir) {
			const shippedPath = `${this.shippedStylesDir}/${name}.css`;
			const shippedCss = this.readFile(shippedPath);
			if (shippedCss !== null) {
				return { css: shippedCss, source: 'shipped', path: shippedPath };
			}
		}
		return { css: fallbackCss, source: 'fallback', path: null };
	}

	/** Returns the built-in theme identifiers available to this loader. */
	getBuiltinThemeNames(): readonly string[] {
		if (this.builtinThemes.size === 0) {
			return [...BUILTIN_THEME_NAMES];
		}
		const names = new Set<string>(BUILTIN_THEME_NAMES);
		for (const key of this.builtinThemes.keys()) {
			names.add(key);
		}
		return [...names];
	}

	private applyLayer(layerId: string, rawCss: string, priority: number): void {
		const css = normalizeGtkCss(rawCss).trim();
		if (!css) {
			this.removeLayer(layerId);
			return;
		}
		const prev = this.layers.get(layerId);
		if (prev && prev.css === css && prev.priority === priority) {
			return;
		}
		const layer: ActiveCssLayer = { id: layerId, css, priority };
		this.layers.set(layerId, layer);
		this.backend.applyCss(layerId, css, priority);
	}

	private removeLayer(layerId: string): void {
		if (!this.layers.has(layerId)) return;
		this.layers.delete(layerId);
		this.backend.removeCss?.(layerId);
	}

	/** Registers a base stylesheet layer (`tokens`, `primitives`, `a11y`), preferring userland CSS files on disk. */
	setBaseLayer(name: 'tokens' | 'primitives' | 'a11y' | string, fallbackCss: string): void {
		this.baseFallbacks.set(name, fallbackCss);
		const priority = name === 'a11y' ? HOST_CSS_PRIORITY.A11Y : HOST_CSS_PRIORITY.BASE;
		const resolved = this.resolveBaseCss(name, fallbackCss);
		this.applyLayer(`base:${name}`, resolved.css, priority);
	}

	/** Reloads all registered base stylesheet layers from configured `styles-dir`, `~/.config/shell/styles/`, or fallback. */
	reloadBaseLayers(): readonly { name: string; source: 'config' | 'user' | 'shipped' | 'fallback'; path: string | null }[] {
		const report: Array<{ name: string; source: 'config' | 'user' | 'shipped' | 'fallback'; path: string | null }> = [];
		for (const [name, fallback] of this.baseFallbacks.entries()) {
			const priority = name === 'a11y' ? HOST_CSS_PRIORITY.A11Y : HOST_CSS_PRIORITY.BASE;
			const resolved = this.resolveBaseCss(name, fallback);
			this.applyLayer(`base:${name}`, resolved.css, priority);
			report.push({ name, source: resolved.source, path: resolved.path });
		}
		return report;
	}

	/** Convenience loader for the standard base layers (`tokens`, `primitives`, `a11y`). */
	loadBaseLayers(base: { tokens?: string; primitives?: string; a11y?: string }): void {
		if (base.tokens !== undefined) this.setBaseLayer('tokens', base.tokens);
		if (base.primitives !== undefined) this.setBaseLayer('primitives', base.primitives);
		if (base.a11y !== undefined) this.setBaseLayer('a11y', base.a11y);
	}

	/**
	 * Applies or removes the dynamic wallpaper palette token layer (`theme:dynamic-palette`).
	 * Runs at `HOST_CSS_PRIORITY.DYNAMIC_TOKENS` (520), above `tokens.css` (500) so `glass`
	 * inherits wallpaper-extracted accents and glass tints, while explicit override skins
	 * (`glass-light`, `high-contrast`, or custom `~/.config/shell/themes/*.css`) at `THEME` (620) override it.
	 */
	setDynamicPaletteCss(css: string | null): void {
		if (!css || !css.trim()) {
			this.removeLayer('theme:dynamic-palette');
			return;
		}
		this.applyLayer('theme:dynamic-palette', css, HOST_CSS_PRIORITY.DYNAMIC_TOKENS);
	}

	/**
	 * Applies or removes the auto-compiled JSON theme manifest CSS layer (`theme:manifest`).
	 * Runs just below optional `theme.css` (`HOST_CSS_PRIORITY.THEME - 5`) so `theme.json`
	 * themes work 100% standalone while optional `theme.css` overrides cleanly.
	 */
	setManifestThemeCss(css: string | null): void {
		this.removeLayer('theme:manifest:structure');
		this.removeLayer('theme:manifest:vars');
		if (!css || !css.trim()) {
			this.removeLayer('theme:manifest');
			return;
		}
		this.applyLayer('theme:manifest', css, HOST_CSS_PRIORITY.THEME - 5);
	}

	/**
	 * Applies split manifest CSS layers so structural rules (`theme:manifest:structure`) remain
	 * untouched across pure color/wallpaper/polarity switches and only the small ~2KB `:root`
	 * token layer (`theme:manifest:vars`) triggers a GTK CSS update.
	 */
	setManifestThemeLayers(structureCss: string | null, varsCss: string | null): void {
		this.removeLayer('theme:manifest');
		if (!structureCss || !structureCss.trim()) {
			this.removeLayer('theme:manifest:structure');
		} else {
			this.applyLayer('theme:manifest:structure', structureCss, HOST_CSS_PRIORITY.THEME - 6);
		}
		if (!varsCss || !varsCss.trim()) {
			this.removeLayer('theme:manifest:vars');
		} else {
			this.applyLayer('theme:manifest:vars', varsCss, HOST_CSS_PRIORITY.THEME - 5);
		}
	}

	/**
	 * Applies the active theme stylesheet (checking `theme.stylesDir`, `~/.config/shell/themes/<style>.css`,
	 * optional on-disk fallback, then built-in unified `glass`), slicing the requested polarity/contrast
	 * variant (`dark` | `light` | `high-contrast`), plus dynamic `:root` token overrides & user `theme.css`.
	 */
	async applyTheme(theme: HostThemeConfig): Promise<void> {
		if (theme.stylesDir !== undefined) {
			this.setConfiguredStylesDir(theme.stylesDir);
		}

		// Map legacy split style aliases (`glass-light`, `high-contrast`) onto unified `glass` + variant
		let baseStyle = theme.style || 'glass';
		let variant: ThemeVariant = theme.mode === 'light' ? 'light' : 'dark';
		if (baseStyle === 'glass-light') {
			baseStyle = 'glass';
			variant = 'light';
		} else if (baseStyle === 'high-contrast') {
			baseStyle = 'glass';
			variant = 'high-contrast';
		}
		if (theme.highContrast) {
			variant = 'high-contrast';
		}

		let rawThemeCss = '';

		if (baseStyle) {
			// 1. Configured `styles-dir` (`<stylesDir>/themes/<style>.css` or `<stylesDir>/<style>.css`)
			if (this.configuredStylesDir) {
				const cfgThemeA = this.readFile(`${this.configuredStylesDir}/themes/${baseStyle}.css`);
				const cfgThemeB = cfgThemeA === null ? this.readFile(`${this.configuredStylesDir}/${baseStyle}.css`) : null;
				if (cfgThemeA !== null) rawThemeCss = cfgThemeA;
				else if (cfgThemeB !== null) rawThemeCss = cfgThemeB;
			}
			// 2. Default userland `~/.config/sauce/style/themes/<style>.css` or `<style>/theme.css`
			if (!rawThemeCss) {
				const userCss =
					this.readFile(`${this.userThemesDir}/${baseStyle}.css`) ??
					this.readFile(`${this.userThemesDir}/${baseStyle}/theme.css`);
				if (userCss !== null) rawThemeCss = userCss;
			}
			// 3. Optional on-disk fallback
			if (!rawThemeCss && this.shippedStylesDir) {
				const shippedCss = this.readFile(`${this.shippedStylesDir}/themes/${baseStyle}.css`);
				if (shippedCss !== null) rawThemeCss = shippedCss;
			}
			// 4. Built-in registered source
			if (!rawThemeCss) {
				const builtin = this.builtinThemes.get(baseStyle) ?? this.builtinThemes.get(theme.style);
				if (typeof builtin === 'string') {
					rawThemeCss = builtin;
				} else if (typeof builtin === 'function') {
					rawThemeCss = await builtin();
				}
			}
		}

		const themeCss = rawThemeCss ? extractThemeVariantCss(rawThemeCss, variant) : '';

		if (themeCss.trim()) {
			this.applyLayer('theme:skin', themeCss, HOST_CSS_PRIORITY.THEME);
		} else {
			this.removeLayer('theme:skin');
		}

		const tokenOverrides = buildThemeOverrideCss(theme);
		if (tokenOverrides) {
			this.applyLayer('theme:tokens', tokenOverrides, HOST_CSS_PRIORITY.THEME_TOKENS);
		} else {
			this.removeLayer('theme:tokens');
		}

		if (theme.css) {
			this.loadUserCssFile(theme.css);
		} else {
			this.removeLayer('user:override');
		}
	}

	/**
	 * Registers CSS owned by `moduleId` (optionally partitioned by `subId`).
	 * Returns a disposer that removes only this specific registration.
	 */
	registerModuleCss(moduleId: string, css: string, subId?: string): () => void {
		const layerId = subId ? `module:${moduleId}:${subId}` : `module:${moduleId}`;
		let keys = this.moduleLayerKeys.get(moduleId);
		if (!keys) {
			keys = new Set();
			this.moduleLayerKeys.set(moduleId, keys);
		}
		keys.add(layerId);
		this.applyLayer(layerId, css, HOST_CSS_PRIORITY.MODULE);

		return () => {
			this.removeLayer(layerId);
			const set = this.moduleLayerKeys.get(moduleId);
			if (set) {
				set.delete(layerId);
				if (set.size === 0) this.moduleLayerKeys.delete(moduleId);
			}
		};
	}

	/**
	 * Unregisters either a specific `subId` or ALL CSS layers owned by `moduleId`.
	 */
	unregisterModuleCss(moduleId: string, subId?: string): void {
		if (subId) {
			const layerId = `module:${moduleId}:${subId}`;
			this.removeLayer(layerId);
			const set = this.moduleLayerKeys.get(moduleId);
			if (set) {
				set.delete(layerId);
				if (set.size === 0) this.moduleLayerKeys.delete(moduleId);
			}
			return;
		}

		const set = this.moduleLayerKeys.get(moduleId);
		if (!set) return;
		for (const layerId of [...set]) {
			this.removeLayer(layerId);
		}
		this.moduleLayerKeys.delete(moduleId);
	}

	/** Returns the primary CSS text registered for `moduleId`, if any. */
	getModuleCss(moduleId: string): string | undefined {
		const set = this.moduleLayerKeys.get(moduleId);
		if (!set || set.size === 0) return undefined;
		const chunks: string[] = [];
		for (const layerId of set) {
			const layer = this.layers.get(layerId);
			if (layer) chunks.push(layer.css);
		}
		return chunks.length > 0 ? chunks.join('\n') : undefined;
	}

	/** Sets or clears the highest-priority user override CSS layer. */
	setUserOverrideCss(css: string | null): void {
		if (!css || !css.trim()) {
			this.removeLayer('user:override');
			return;
		}
		this.applyLayer('user:override', css, HOST_CSS_PRIORITY.USER);
	}

	/** Loads a user override CSS file from disk into the user layer. Returns `true` if loaded. */
	loadUserCssFile(filePath: string): boolean {
		const text = this.readFile(filePath);
		if (text === null) {
			this.removeLayer('user:override');
			return false;
		}
		this.setUserOverrideCss(text);
		return true;
	}

	/** Retrieves a single active layer by ID. */
	getLayer(layerId: string): ActiveCssLayer | undefined {
		return this.layers.get(layerId);
	}

	/** Returns all currently active CSS layers sorted by cascade priority ascending. */
	getActiveLayers(): readonly ActiveCssLayer[] {
		return [...this.layers.values()].sort(
			(a, b) => a.priority - b.priority || a.id.localeCompare(b.id)
		);
	}

	/** Removes all active CSS layers and disposes the underlying backend. */
	dispose(): void {
		for (const layerId of [...this.layers.keys()]) {
			this.removeLayer(layerId);
		}
		this.layers.clear();
		this.moduleLayerKeys.clear();
		this.backend.dispose?.();
	}
}
