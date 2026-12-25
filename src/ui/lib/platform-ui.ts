/**
 * Toolkit-Agnostic UI Helpers & Typed Style Rules (`src/ui/lib/platform-ui.ts`).
 *
 * Isolates the few remaining backend-specific UI operations behind small, explicit contracts
 * so modules never need `.css` files or direct GTK widget calls (`compute_bounds`,
 * `add_tick_callback`, `.popdown()`).
 *
 * - On GTK4, `compileStyleRules()` emits scoped CSS strictly at the host boundary.
 * - On `sauce-host`, the optional `globalThis.__sauceRegisterStyleRules` hook receives
 *   the typed `StyleRule[]` directly with zero CSS string parsing.
 */

export interface ElementBounds {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/**
 * Measures `node`'s bounds relative to `relativeTo` (or returns `null` if unavailable).
 */
export function measureBounds(node: any, relativeTo: any): ElementBounds | null {
	if (!node || !relativeTo || typeof node.compute_bounds !== 'function') return null;
	try {
		const res = node.compute_bounds(relativeTo);
		const ok = Array.isArray(res) ? Boolean(res[0]) : false;
		const rect = Array.isArray(res) ? res[1] : null;
		if (!ok || !rect) return null;
		const x = typeof rect.get_x === 'function' ? rect.get_x() : (rect.origin?.x ?? 0);
		const y = typeof rect.get_y === 'function' ? rect.get_y() : (rect.origin?.y ?? 0);
		const width =
			typeof rect.get_width === 'function' ? rect.get_width() : (rect.size?.width ?? 0);
		const height =
			typeof rect.get_height === 'function' ? rect.get_height() : (rect.size?.height ?? 0);
		return { x, y, width, height };
	} catch {
		return null;
	}
}

/**
 * Schedules a frame-synced tick callback on `node`. Returns a cancel function.
 * Returning `false` from `callback` stops the loop automatically.
 */
export function requestFrame(node: any, callback: () => boolean): () => void {
	if (node && typeof node.add_tick_callback === 'function') {
		let done = false;
		const id = node.add_tick_callback(() => {
			if (done || node.in_destruction?.()) {
				done = true;
				return false;
			}
			try {
				const keep = Boolean(callback());
				if (!keep) done = true;
				return keep;
			} catch {
				done = true;
				return false;
			}
		});
		return () => {
			if (done) return;
			done = true;
			if (!node.in_destruction?.() && typeof node.remove_tick_callback === 'function') {
				try {
					node.remove_tick_callback(id);
				} catch {
					// ignore
				}
			}
		};
	}
	let cancelled = false;
	let timer: ReturnType<typeof setTimeout> | null = null;
	const tick = () => {
		if (cancelled) return;
		timer = null;
		let keepGoing = false;
		try {
			keepGoing = Boolean(callback());
		} catch {
			keepGoing = false;
		}
		if (keepGoing && !cancelled) {
			timer = setTimeout(tick, 16);
		}
	};
	timer = setTimeout(tick, 16);
	return () => {
		cancelled = true;
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	};
}

/**
 * Dismisses a popover/overlay node via its native method when available,
 * otherwise invokes `fallback`.
 */
export function dismissPopover(popover: any, fallback?: () => void): void {
	if (popover && typeof popover.popdown === 'function') {
		popover.popdown();
		return;
	}
	fallback?.();
}

export type StyleLength = number | string;

/** Typed visual & layout declaration (zero CSS syntax required for values like px numbers). */
export interface StyleDecl {
	readonly minWidth?: StyleLength;
	readonly minHeight?: StyleLength;
	readonly padding?: StyleLength;
	readonly paddingTop?: StyleLength;
	readonly paddingRight?: StyleLength;
	readonly paddingBottom?: StyleLength;
	readonly margin?: StyleLength;
	readonly marginTop?: StyleLength;
	readonly marginRight?: StyleLength;
	readonly marginBottom?: StyleLength;
	readonly marginLeft?: StyleLength;
	readonly radius?: StyleLength;
	readonly bg?: string;
	readonly bgImage?: string;
	readonly fg?: string;
	readonly border?: string;
	readonly borderTop?: string;
	readonly borderBottom?: string;
	readonly borderBottomColor?: string;
	readonly borderColor?: string;
	readonly shadow?: string;
	readonly textShadow?: string;
	readonly outline?: string;
	readonly outlineWidth?: StyleLength;
	readonly outlineColor?: string;
	readonly outlineOffset?: StyleLength;
	readonly fontFamily?: string;
	readonly fontSize?: StyleLength;
	readonly fontWeight?: number | string;
	readonly lineHeight?: number | string;
	readonly letterSpacing?: StyleLength;
	readonly opacity?: number;
	readonly transform?: string;
	readonly transition?: string;
	readonly animation?: string;
}

export interface StyleRule {
	readonly selector: string;
	readonly style: StyleDecl;
	readonly media?: string;
}

export interface KeyframeRule {
	readonly name: string;
	readonly frames: Readonly<Record<string, StyleDecl>>;
}

const PROP_MAP: Readonly<Record<keyof StyleDecl, string>> = {
	minWidth: 'min-width',
	minHeight: 'min-height',
	padding: 'padding',
	paddingTop: 'padding-top',
	paddingRight: 'padding-right',
	paddingBottom: 'padding-bottom',
	margin: 'margin',
	marginTop: 'margin-top',
	marginRight: 'margin-right',
	marginBottom: 'margin-bottom',
	marginLeft: 'margin-left',
	radius: 'border-radius',
	bg: 'background-color',
	bgImage: 'background-image',
	fg: 'color',
	border: 'border',
	borderTop: 'border-top',
	borderBottom: 'border-bottom',
	borderBottomColor: 'border-bottom-color',
	borderColor: 'border-color',
	shadow: 'box-shadow',
	textShadow: 'text-shadow',
	outline: 'outline',
	outlineWidth: 'outline-width',
	outlineColor: 'outline-color',
	outlineOffset: 'outline-offset',
	fontFamily: 'font-family',
	fontSize: 'font-size',
	fontWeight: 'font-weight',
	lineHeight: 'line-height',
	letterSpacing: 'letter-spacing',
	opacity: 'opacity',
	transform: 'transform',
	transition: 'transition',
	animation: 'animation'
};

const UNITLESS_KEYS = new Set<keyof StyleDecl>(['opacity', 'fontWeight', 'lineHeight']);

function formatStyleValue(key: keyof StyleDecl, value: string | number): string {
	if (typeof value === 'number') {
		if (UNITLESS_KEYS.has(key) || value === 0) return String(value);
		return `${value}px`;
	}
	return value;
}

function formatDeclBlock(style: StyleDecl): string {
	const decls: string[] = [];
	for (const rawKey of Object.keys(style) as Array<keyof StyleDecl>) {
		const val = style[rawKey];
		if (val === undefined) continue;
		const cssProp = PROP_MAP[rawKey];
		if (!cssProp) continue;
		decls.push(`${cssProp}: ${formatStyleValue(rawKey, val)};`);
	}
	return decls.join(' ');
}

/**
 * Registers typed `StyleRule[]` with a native backend hook when present (`sauce-host`)
 * and compiles them (plus optional `@keyframes`) to scoped CSS text for GTK4's `CssProvider`.
 */
export function compileStyleRules(
	rules: readonly StyleRule[],
	keyframes?: readonly KeyframeRule[]
): string {
	const nativeHook = (globalThis as any).__sauceRegisterStyleRules;
	if (typeof nativeHook === 'function') {
		try {
			nativeHook(rules);
		} catch {
			// Fall through safely
		}
	}
	const chunks: string[] = [];
	if (keyframes && keyframes.length > 0) {
		for (const kf of keyframes) {
			const steps: string[] = [];
			for (const stop of Object.keys(kf.frames)) {
				const body = formatDeclBlock(kf.frames[stop]);
				if (body) steps.push(`${stop} { ${body} }`);
			}
			if (steps.length > 0) {
				chunks.push(`@keyframes ${kf.name} { ${steps.join(' ')} }`);
			}
		}
	}
	for (const rule of rules) {
		const body = formatDeclBlock(rule.style);
		if (!body) continue;
		const cssRule = `${rule.selector} { ${body} }`;
		chunks.push(rule.media ? `@media ${rule.media} { ${cssRule} }` : cssRule);
	}
	return chunks.join('\n');
}
