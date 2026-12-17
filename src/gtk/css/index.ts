/**
 * GTK4 CSS management: global stylesheets, hot-reloading CSS files (debounced & tracked),
 * single shared persistent provider for Svelte `<style>` component CSS with hot-swap support,
 * and batched inline `style="..."` rules with a direct `widget.set_opacity()` fast-path.
 */

import { getGI } from '../runtime/gi.js';
import { SignalScope } from '../runtime/signal-scope.js';

export const CSS_PRIORITY_FALLBACK = 1;
export const CSS_PRIORITY_THEME = 200;
export const CSS_PRIORITY_SETTINGS = 400;
export const CSS_PRIORITY_APPLICATION = 600;
export const CSS_PRIORITY_USER = 800;

interface CssRegistration {
	provider: any;
	display: any;
	dispose: () => void;
}

const activeProviders = new Set<CssRegistration>();
const pendingCssQueue: Array<{ css: string; priority: number; resolve: (dispose: () => void) => void }> = [];

// Single shared persistent provider backing all `registerComponentCss` sheets
const componentCssSheets = new Map<string, string>();
let componentCssProvider: any = null;
let componentCssDisplay: any = null;
let componentCssFlushScheduled = false;
let componentCssDirty = false;

function getDisplay(): any | null {
	const Gdk = getGI('Gdk', '4.0');
	if (!Gdk) return null;
	try {
		return Gdk.Display.get_default();
	} catch {
		return null;
	}
}

function loadProviderString(provider: any, css: string): void {
	if (typeof provider.load_from_string === 'function') {
		provider.load_from_string(css);
	} else if (typeof provider.load_from_data === 'function') {
		provider.load_from_data(css, -1);
	}
}

function flushComponentCssNow(): void {
	componentCssFlushScheduled = false;
	const Gtk = getGI('Gtk', '4.0');
	const display = Gtk ? getDisplay() : null;
	if (!Gtk || !display) return;

	if (componentCssSheets.size === 0) {
		if (componentCssProvider && componentCssDisplay) {
			try {
				Gtk.StyleContext.remove_provider_for_display(componentCssDisplay, componentCssProvider);
			} catch {
				// ignore
			}
			componentCssDisplay = null;
		}
		componentCssDirty = false;
		return;
	}

	if (!componentCssProvider) {
		componentCssProvider = new Gtk.CssProvider();
	}
	if (componentCssDisplay !== display) {
		if (componentCssDisplay) {
			try {
				Gtk.StyleContext.remove_provider_for_display(componentCssDisplay, componentCssProvider);
			} catch {
				// ignore
			}
		}
		Gtk.StyleContext.add_provider_for_display(
			display,
			componentCssProvider,
			CSS_PRIORITY_APPLICATION
		);
		componentCssDisplay = display;
	}

	const combined = Array.from(componentCssSheets.values()).join('\n\n');
	try {
		loadProviderString(componentCssProvider, combined);
	} catch (err) {
		console.error('[svelte-gjs] Failed to load combined component CSS:', err);
	}
	componentCssDirty = false;
}

function scheduleComponentCssFlush(): void {
	componentCssDirty = true;
	if (componentCssFlushScheduled) return;
	componentCssFlushScheduled = true;
	queueMicrotask(() => {
		if (componentCssDirty) {
			flushComponentCssNow();
		} else {
			componentCssFlushScheduled = false;
		}
	});
}

/**
 * Loads a CSS string onto the default GTK4 display.
 * If called before `Gtk.init()` / `Display.get_default()` is ready, queues it and
 * flushes automatically once `flushPendingCss()` is called on app startup.
 *
 * Returns a disposer function that removes the CSS provider from the display.
 */
export function loadCss(css: string, priority = CSS_PRIORITY_APPLICATION): () => void {
	const Gtk = getGI('Gtk', '4.0');
	const display = Gtk ? getDisplay() : null;

	if (!Gtk || !display) {
		let innerDispose: (() => void) | null = null;
		let cancelled = false;
		pendingCssQueue.push({
			css,
			priority,
			resolve: (d) => {
				if (cancelled) {
					d();
				} else {
					innerDispose = d;
				}
			}
		});
		return () => {
			cancelled = true;
			innerDispose?.();
		};
	}

	const provider = new Gtk.CssProvider();
	loadProviderString(provider, css);
	Gtk.StyleContext.add_provider_for_display(display, provider, priority);

	let disposed = false;
	const reg: CssRegistration = {
		provider,
		display,
		dispose: () => {
			if (disposed) return;
			disposed = true;
			activeProviders.delete(reg);
			try {
				Gtk.StyleContext.remove_provider_for_display(display, provider);
			} catch {
				// Display may already be closed
			}
		}
	};
	activeProviders.add(reg);
	return reg.dispose;
}

/**
 * Flushes any CSS registered before GTK display initialization (e.g. top-level module imports).
 * Called automatically when `runApp` / `createApp` activates.
 */
export function flushPendingCss(): void {
	const display = getDisplay();
	if (!display) return;

	if (pendingCssQueue.length > 0) {
		const items = pendingCssQueue.splice(0, pendingCssQueue.length);
		for (const item of items) {
			const dispose = loadCss(item.css, item.priority);
			item.resolve(dispose);
		}
	}

	if (componentCssSheets.size > 0 && (componentCssDirty || componentCssDisplay !== display)) {
		flushComponentCssNow();
	}

	if (inlineStyleManager.getRules().size > 0) {
		inlineStyleManager.flush();
	}
}

/**
 * Loads a CSS file from disk, tracked in `activeProviders` for `disposeAllCss()`,
 * with optional debounced (40 ms) live hot-reloading via `Gio.FileMonitor`.
 */
export function loadCssFile(
	path: string,
	options?: { priority?: number; watch?: boolean; debounceMs?: number; onError?: (err: unknown) => void }
): () => void {
	const Gtk = getGI('Gtk', '4.0');
	const Gio = getGI('Gio', '2.0');
	const priority = options?.priority ?? CSS_PRIORITY_APPLICATION;
	const debounceMs = Math.max(0, options?.debounceMs ?? 40);

	if (!Gtk || !Gio) {
		return () => {};
	}

	const display = getDisplay();
	const provider = new Gtk.CssProvider();
	const file = Gio.File.new_for_path(path);
	const scope = new SignalScope();

	const reload = () => {
		try {
			provider.load_from_file(file);
		} catch (err) {
			if (options?.onError) {
				options.onError(err);
			} else {
				console.error(`[svelte-gjs] Failed to load CSS file "${path}":`, err);
			}
		}
	};

	reload();
	if (display) {
		Gtk.StyleContext.add_provider_for_display(display, provider, priority);
	}

	let cancelPendingReload: (() => void) | null = null;
	const scheduleReload = () => {
		cancelPendingReload?.();
		cancelPendingReload = null;
		if (debounceMs === 0) {
			reload();
			return;
		}
		cancelPendingReload = scope.timeout(debounceMs, () => {
			cancelPendingReload = null;
			reload();
		});
	};

	if (options?.watch) {
		try {
			const monitor = file.monitor_file(Gio.FileMonitorFlags?.NONE ?? 0, null);
			const FME = Gio.FileMonitorEvent ?? {};
			scope.connect(monitor, 'changed', (_m: any, _f: any, _o: any, eventType: number) => {
				if (
					eventType === FME.CHANGES_DONE_HINT ||
					eventType === FME.RENAMED ||
					eventType === FME.MOVED_IN ||
					eventType === FME.CHANGED ||
					eventType === FME.CREATED
				) {
					scheduleReload();
				}
			});
			scope.add(() => monitor.cancel?.());
		} catch (err) {
			options.onError?.(err);
		}
	}

	let disposed = false;
	const reg: CssRegistration = {
		provider,
		display,
		dispose: () => {
			if (disposed) return;
			disposed = true;
			activeProviders.delete(reg);
			cancelPendingReload = null;
			scope.dispose();
			if (display) {
				try {
					Gtk.StyleContext.remove_provider_for_display(display, provider);
				} catch {
					// ignore
				}
			}
		}
	};
	activeProviders.add(reg);
	return reg.dispose;
}

/**
 * Rewrites Svelte 5's `:where(.svelte-...)` scoping modifiers into plain `.svelte-...`
 * class selectors, since GTK4's CSS parser does not support the `:where()` pseudo-class.
 */
export function normalizeSvelteScopedCss(css: string): string {
	return css.replace(/:where\((\.svelte-[a-z0-9_-]+)\)/gi, '$1');
}

/**
 * Deduplicated CSS registration used by Svelte `<style>` blocks compiled via `svelteGjsPlugin`.
 * Combines all component sheets into ONE shared persistent `Gtk.CssProvider` on the display
 * instead of registering N separate providers, and supports hot-swapping via `unregisterComponentCss`.
 */
export function registerComponentCss(id: string, css: string): () => void {
	const trimmed = normalizeSvelteScopedCss(css).trim();
	if (!trimmed) {
		unregisterComponentCss(id);
		return () => {};
	}

	const existing = componentCssSheets.get(id);
	if (existing !== trimmed) {
		componentCssSheets.set(id, trimmed);
		scheduleComponentCssFlush();
	}

	return () => {
		if (componentCssSheets.get(id) === trimmed) {
			unregisterComponentCss(id);
		}
	};
}

/**
 * Unregisters a component stylesheet by `id` (used for hot-swapping modules or unmounting
 * dynamically loaded plugins) and updates the shared persistent component `Gtk.CssProvider`.
 */
export function unregisterComponentCss(id: string): boolean {
	if (!componentCssSheets.delete(id)) return false;
	scheduleComponentCssFlush();
	return true;
}

const OPACITY_LITERAL_RE = /^([+-]?(?:\d+\.?\d*|\.\d+))(%?)(?:\s*!important)?$/i;

function extractFastOpacity(declarations: string | null): {
	opacity: number | null;
	remaining: string;
} {
	const trimmed = declarations?.trim() ?? '';
	if (!trimmed) return { opacity: null, remaining: '' };

	// Fast check: skip parsing if "opacity" does not appear at all
	if (!/opacity/i.test(trimmed)) {
		return { opacity: null, remaining: trimmed };
	}

	let opacity: number | null = null;
	const kept: string[] = [];

	// Split declarations on `;` outside parentheses/quotes
	let depth = 0;
	let quote: string | null = null;
	let start = 0;
	const parts: string[] = [];
	for (let i = 0; i <= trimmed.length; i++) {
		const ch = trimmed[i];
		if (quote) {
			if (ch === quote && trimmed[i - 1] !== '\\') quote = null;
			continue;
		}
		if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === '(') {
			depth++;
		} else if (ch === ')') {
			if (depth > 0) depth--;
		} else if ((ch === ';' && depth === 0) || i === trimmed.length) {
			const seg = trimmed.slice(start, i).trim();
			if (seg) parts.push(seg);
			start = i + 1;
		}
	}

	for (const part of parts) {
		const colonIdx = part.indexOf(':');
		if (colonIdx !== -1) {
			const prop = part.slice(0, colonIdx).trim().toLowerCase();
			if (prop === 'opacity') {
				const rawVal = part.slice(colonIdx + 1).trim();
				const match = OPACITY_LITERAL_RE.exec(rawVal);
				if (match) {
					let num = Number(match[1]);
					if (match[2] === '%') num /= 100;
					if (Number.isFinite(num)) {
						opacity = Math.max(0, Math.min(1, num));
						continue;
					}
				}
			}
		}
		kept.push(part);
	}

	return {
		opacity,
		remaining: kept.length > 0 ? `${kept.join('; ')};` : ''
	};
}

function normalizeInlineDeclarations(declarations: string | null): string {
	const trimmed = declarations?.trim() ?? '';
	if (!trimmed) return '';
	const body = trimmed.replace(/;+\s*$/, '').trim();
	return body ? `${body};` : '';
}

/**
 * Batched manager for per-element inline CSS (`style="..."` and `style:prop={val}`).
 *
 * - Fast-paths literal `opacity` directly onto `widget.set_opacity()` so animated opacity
 *   changes NEVER trigger display-wide `Gtk.CssProvider.load_from_string()` restyles!
 * - Interns and reference-counts CSS classes by normalized declaration string so identical
 *   inline styles share a single `.svelte-gjs-inline-<N>` rule instead of generating N rules.
 * - Compiles all active inline rules into a single `Gtk.CssProvider` at USER priority
 *   and coalesces display-wide `load_from_string()` reloads once per microtask.
 */
export class InlineStyleManager {
	private rules = new Map<string, string>();
	private declToClass = new Map<string, string>();
	private classToDecl = new Map<string, string>();
	private refCounts = new Map<string, number>();
	private pendingCleanup = new Set<string>();
	private nextInlineId = 1;
	private opacityWidgets = new WeakSet<object>();
	private provider: any = null;
	private attachedDisplay: any = null;
	private flushScheduled = false;
	private lastFlushedCss = '';

	/**
	 * Applies supported direct widget properties (currently numeric/percentage `opacity`)
	 * directly on `widget` without touching `Gtk.CssProvider`, returning only the remaining
	 * CSS declarations that still require stylesheet application.
	 */
	applyFastProperties(declarations: string | null, widget?: any): string {
		if (!widget || typeof widget.set_opacity !== 'function') {
			return declarations?.trim() ?? '';
		}
		const { opacity, remaining } = extractFastOpacity(declarations);
		if (opacity !== null) {
			try {
				widget.set_opacity(opacity);
				this.opacityWidgets.add(widget);
			} catch {
				// ignore
			}
		} else if (this.opacityWidgets.has(widget)) {
			this.opacityWidgets.delete(widget);
			if (!widget.in_destruction?.()) {
				try {
					widget.set_opacity(1);
				} catch {
					// ignore
				}
			}
		}
		return remaining;
	}

	/**
	 * Interns and reference-counts an inline CSS class for `declarations` (reusing the same
	 * `.svelte-gjs-inline-<N>` class across identical declarations), releasing `prevClassId` if
	 * it differs. Returns the active class ID or `null` if no non-fast declarations remain.
	 */
	acquire(
		declarations: string | null,
		prevClassId?: string | null,
		widget?: any
	): string | null {
		const remaining = widget
			? this.applyFastProperties(declarations, widget)
			: (declarations?.trim() ?? '');
		const norm = normalizeInlineDeclarations(remaining);

		if (!norm) {
			if (prevClassId) this.release(prevClassId);
			return null;
		}

		if (prevClassId && this.classToDecl.get(prevClassId) === norm) {
			this.pendingCleanup.delete(prevClassId);
			if ((this.refCounts.get(prevClassId) ?? 0) <= 0) {
				this.refCounts.set(prevClassId, 1);
			}
			return prevClassId;
		}

		if (prevClassId) {
			this.release(prevClassId);
		}

		let classId = this.declToClass.get(norm);
		if (classId) {
			this.pendingCleanup.delete(classId);
			this.refCounts.set(classId, (this.refCounts.get(classId) ?? 0) + 1);
			if (!this.rules.has(classId)) {
				this.rules.set(classId, norm);
				this.scheduleFlush();
			}
			return classId;
		}

		classId = `svelte-gjs-inline-${this.nextInlineId++}`;
		this.declToClass.set(norm, classId);
		this.classToDecl.set(classId, norm);
		this.refCounts.set(classId, 1);
		this.rules.set(classId, norm);
		this.scheduleFlush();
		return classId;
	}

	/**
	 * Decrements the reference count for an interned inline style class (or removes a
	 * manually registered rule), deferring rule removal to the microtask flush so
	 * unmount+remount churn in the same batch reuses the rule with zero CSS reload.
	 */
	release(classId: string | null | undefined): void {
		if (!classId) return;
		if (this.refCounts.has(classId)) {
			const next = (this.refCounts.get(classId) ?? 0) - 1;
			if (next > 0) {
				this.refCounts.set(classId, next);
				return;
			}
			this.refCounts.set(classId, 0);
			this.pendingCleanup.add(classId);
			this.scheduleFlush();
			return;
		}
		if (this.rules.delete(classId)) {
			this.scheduleFlush();
		}
	}

	/**
	 * Updates inline CSS for `classId`. When `widget` is supplied, literal `opacity`
	 * declarations are applied directly via `widget.set_opacity()` without scheduling a
	 * `Gtk.CssProvider` reload. Returns `true` if a CSS provider rule remains active.
	 */
	set(classId: string, declarations: string | null, widget?: any): boolean {
		const trimmed = widget
			? this.applyFastProperties(declarations, widget)
			: (declarations?.trim() ?? '');

		if (!trimmed) {
			this.release(classId);
			return false;
		}
		if (classId) {
			if (this.rules.get(classId) !== trimmed) {
				this.rules.set(classId, trimmed);
				this.scheduleFlush();
			}
			return true;
		}
		return false;
	}

	getRules(): ReadonlyMap<string, string> {
		return this.rules;
	}

	buildCssText(): string {
		if (this.rules.size === 0) return '';
		let css = '';
		for (const [classId, decl] of this.rules.entries()) {
			const normalized = decl.endsWith(';') ? decl : `${decl};`;
			css += `.${classId} { ${normalized} }\n`;
		}
		return css;
	}

	private sweepZeroRefRules(): void {
		if (this.pendingCleanup.size === 0) return;
		for (const classId of this.pendingCleanup) {
			if ((this.refCounts.get(classId) ?? 0) > 0) continue;
			this.refCounts.delete(classId);
			const decl = this.classToDecl.get(classId);
			if (decl !== undefined && this.declToClass.get(decl) === classId) {
				this.declToClass.delete(decl);
			}
			this.classToDecl.delete(classId);
			this.rules.delete(classId);
		}
		this.pendingCleanup.clear();
	}

	private scheduleFlush(): void {
		if (this.flushScheduled) return;
		this.flushScheduled = true;
		queueMicrotask(() => {
			this.flushScheduled = false;
			this.flush();
		});
	}

	flush(): void {
		this.sweepZeroRefRules();
		const css = this.buildCssText();
		if (this.rules.size === 0 && this.lastFlushedCss === '') return;

		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk) return;
		const display = getDisplay();
		if (!display) return;

		if (css === this.lastFlushedCss && this.attachedDisplay === display) return;

		if (!this.provider) {
			this.provider = new Gtk.CssProvider();
		}
		if (this.attachedDisplay !== display) {
			if (this.attachedDisplay) {
				try {
					Gtk.StyleContext.remove_provider_for_display(this.attachedDisplay, this.provider);
				} catch {
					// ignore
				}
			}
			Gtk.StyleContext.add_provider_for_display(display, this.provider, CSS_PRIORITY_USER);
			this.attachedDisplay = display;
		}

		try {
			loadProviderString(this.provider, css);
			this.lastFlushedCss = css;
		} catch (err) {
			console.error('[svelte-gjs] Failed to apply inline GTK CSS:', err);
		}
	}

	dispose(): void {
		this.rules.clear();
		this.declToClass.clear();
		this.classToDecl.clear();
		this.refCounts.clear();
		this.pendingCleanup.clear();
		this.lastFlushedCss = '';
		const Gtk = getGI('Gtk', '4.0');
		if (Gtk && this.provider && this.attachedDisplay) {
			try {
				Gtk.StyleContext.remove_provider_for_display(this.attachedDisplay, this.provider);
			} catch {
				// ignore
			}
		}
		this.provider = null;
		this.attachedDisplay = null;
	}
}

export const inlineStyleManager = new InlineStyleManager();

/**
 * Removes all CSS providers registered through `svelte-gjs` (including file-loaded providers,
 * the shared component CSS provider, and inline styles).
 */
export function disposeAllCss(): void {
	for (const reg of [...activeProviders]) {
		reg.dispose();
	}
	componentCssSheets.clear();
	componentCssDirty = false;
	const Gtk = getGI('Gtk', '4.0');
	if (Gtk && componentCssProvider && componentCssDisplay) {
		try {
			Gtk.StyleContext.remove_provider_for_display(componentCssDisplay, componentCssProvider);
		} catch {
			// ignore
		}
	}
	componentCssProvider = null;
	componentCssDisplay = null;
	inlineStyleManager.dispose();
}
