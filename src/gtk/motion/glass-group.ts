/**
 * Pure-GPU GTK4/GSK Smooth-Union SDF Glass Group & Theme-Driven Press/Expansion Springs
 * (`src/gtk/motion/glass-group.ts`).
 *
 * ZERO hardcoded theme names or MaterialGlass magic numbers:
 * Every spring, bevel anchor, corner anchor, merge radius, and tint alpha reads from the active
 * theme via `desktopStyle.getToken(...)` (compiled from `theme.json`). On themes with
 * `merge.mode === 'none'`, `press.scale === 1`, and `neighborShove === false` (e.g. `paper`,
 * `ink`, `slate`), all extra physics gracefully no-op with zero idle CPU.
 */

import { getGI } from '../runtime/gi.js';
import { safeRemoveController, SignalScope } from '../runtime/signal-scope.js';
import { desktopStyle } from '../reactivity/desktop.js';
import { getRefreshRateDt, isReducedMotion, scaleSpringDt, stepSpring, type SpringPhysics, type SpringState } from './index.js';

export const MAX_GLASS_GROUP_SHAPES = 8;

export interface GlassSpringSpec {
	stiffness: number;
	dampingRatio: number;
}

export interface GlassGroupThemeConfig {
	tintAlpha: number;
	refraction: number;
	dispersion: number;
	bevelAnchors: ReadonlyArray<readonly [number, number, number]>;
	mergeMode: 'none' | 'travel-bell';
	travelRadius: number;
	pressCornerAnchors: ReadonlyArray<readonly [number, number]>;
	pressScale: number;
	neighborShove: boolean;
	releaseThreshold: number;
	actorSpring: GlassSpringSpec;
	reactorSpring: GlassSpringSpec;
	cornerSpring: GlassSpringSpec;
	staggerMs: number;
	contentFadeFraction: number;
	shrinkStart: number;
	widenStart: number;
	outSpring: GlassSpringSpec;
	inSpring: GlassSpringSpec;
}

export interface GlassShapeState {
	/** Center X/Y in group-local fractional px. */
	cx: number;
	cy: number;
	/** Half width/height in fractional px. */
	hw: number;
	hh: number;
	/** `[topLeft, topRight, bottomRight, bottomLeft]` corner radii in px. */
	radii: [number, number, number, number];
	/** `[r, g, b, a]` linear/sRGB tint color (`a` = tint strength). */
	tint: [number, number, number, number];
	/** Per-shape smooth-union merge radius in px (0 at rest, >0 only in travel). */
	mergeRadius: number;
}

export interface ExpansionPhases {
	readonly collapse: number;
	readonly shrink: number;
	readonly widen: number;
	readonly contentAlpha: number;
	readonly travelBell: number;
}

/** Converts normalized `(stiffness, dampingRatio)` into `SpringPhysics` (mass = 1). */
export function springFromSpec(spec: GlassSpringSpec, posEps = 0.001, velEps = 0.005): SpringPhysics {
	const k = Math.max(1, spec.stiffness);
	const zeta = Math.max(0.1, spec.dampingRatio);
	return {
		stiffness: k,
		damping: 2 * zeta * Math.sqrt(k),
		posEps,
		velEps
	};
}

/** Reads the active theme's declarative optics & motion parameters from `desktopStyle`. */
export function readGlassGroupThemeConfig(): GlassGroupThemeConfig {
	const tok = <T>(path: string, fallback: T): T => {
		try {
			const v = desktopStyle.getToken(path, fallback);
			return (v === undefined || v === null ? fallback : v) as T;
		} catch {
			return fallback;
		}
	};
	const numTok = (path: string, fallback: number): number => {
		const n = Number(tok(path, fallback));
		return Number.isFinite(n) ? n : fallback;
	};
	return {
		tintAlpha: Number(tok('material.tintAlpha', 0.08)) || 0.08,
		refraction: Number(tok('material.optics.refraction', 0)) || 0,
		dispersion: Number(tok('material.optics.dispersion', 0)) || 0,
		bevelAnchors: tok<ReadonlyArray<readonly [number, number, number]>>('material.optics.bevelAnchors', []),
		mergeMode: tok<'none' | 'travel-bell'>('material.optics.merge.mode', 'none') === 'travel-bell'
			? 'travel-bell'
			: 'none',
		travelRadius: Math.max(0, Number(tok('material.optics.merge.travelRadius', 0)) || 0),
		pressCornerAnchors: tok<ReadonlyArray<readonly [number, number]>>('shape.pressCornerAnchors', []),
		pressScale: Math.max(0.8, Math.min(1.3, Number(tok('motion.press.scale', 1.0)) || 1.0)),
		neighborShove: Boolean(tok('motion.press.neighborShove', false)),
		releaseThreshold: Math.max(0, Math.min(1, numTok('motion.press.releaseThreshold', 0.75))),
		actorSpring: tok<GlassSpringSpec>('motion.press.actorSpring', { stiffness: 300, dampingRatio: 0.8 }),
		reactorSpring: tok<GlassSpringSpec>('motion.press.reactorSpring', { stiffness: 60, dampingRatio: 0.45 }),
		cornerSpring: tok<GlassSpringSpec>('motion.press.cornerSpring', { stiffness: 600, dampingRatio: 0.8 }),
		staggerMs: Math.max(0, Number(tok('motion.expand.staggerMs', 0)) || 0),
		contentFadeFraction: Math.max(0.01, Math.min(1, Number(tok('motion.expand.contentFadeFraction', 0.2)) || 0.2)),
		shrinkStart: Math.max(0, Math.min(0.99, numTok('motion.expand.shrinkStart', 0.35))),
		widenStart: Math.max(0, Math.min(0.99, numTok('motion.expand.widenStart', 0.6))),
		outSpring: tok<GlassSpringSpec>('motion.expand.outSpring', { stiffness: 220, dampingRatio: 0.7 }),
		inSpring: tok<GlassSpringSpec>('motion.expand.inSpring', { stiffness: 220, dampingRatio: 1.0 })
	};
}

/** Linearly interpolates `[height, val]` anchors (clamped below first, extrapolated past last). */
export function interpolateCornerAnchor(
	anchors: ReadonlyArray<readonly [number, number]>,
	height: number
): number | null {
	if (!anchors.length) return null;
	if (height <= anchors[0][0]) return anchors[0][1];
	for (let i = 1; i < anchors.length; i++) {
		const [h0, v0] = anchors[i - 1];
		const [h1, v1] = anchors[i];
		if (height <= h1 || i === anchors.length - 1) {
			const t = h1 > h0 ? (height - h0) / (h1 - h0) : 0;
			return Math.max(0, v0 + (v1 - v0) * t);
		}
	}
	return anchors[anchors.length - 1][1];
}

/** Linearly interpolates `[height, bevelWidth, extrusion]` anchors. */
export function interpolateBevelAnchor(
	anchors: ReadonlyArray<readonly [number, number, number]>,
	height: number
): [number, number] {
	if (!anchors.length) return [0, 0];
	if (height <= anchors[0][0]) return [anchors[0][1], anchors[0][2]];
	for (let i = 1; i < anchors.length; i++) {
		const [h0, b0, e0] = anchors[i - 1];
		const [h1, b1, e1] = anchors[i];
		if (height <= h1 || i === anchors.length - 1) {
			const t = h1 > h0 ? (height - h0) / (h1 - h0) : 0;
			return [Math.max(0, b0 + (b1 - b0) * t), Math.max(0, e0 + (e1 - e0) * t)];
		}
	}
	const last = anchors[anchors.length - 1];
	return [last[1], last[2]];
}

/** Travel-only smooth-union merge bell: `0` at rest (`t = 0` or `1`), peaks at `t = 0.5`. */
export function computeTravelMergeRadius(
	travelRadius: number,
	mode: 'none' | 'travel-bell',
	progress: number
): number {
	if (mode !== 'travel-bell' || travelRadius <= 0) return 0;
	const t = Math.max(0, Math.min(1, progress));
	return travelRadius * 4 * t * (1 - t);
}

/** Remaps a single `0..1` expansion spring driver into synchronized sub-phases. */
export function remapExpansionPhases(
	expansion: number,
	cfg: Pick<GlassGroupThemeConfig, 'contentFadeFraction' | 'shrinkStart' | 'widenStart'>
): ExpansionPhases {
	const e = Math.max(0, Math.min(1, expansion));
	const collapse = 1 - e;
	const shrinkSpan = Math.max(0.01, 1 - cfg.shrinkStart);
	const widenSpan = Math.max(0.01, 1 - cfg.widenStart);
	const fadeSpan = Math.max(0.01, cfg.contentFadeFraction);
	return {
		collapse,
		shrink: Math.max(0, Math.min(1, (collapse - cfg.shrinkStart) / shrinkSpan)),
		widen: Math.max(0, Math.min(1, (e - cfg.widenStart) / widenSpan)),
		contentAlpha: Math.max(0, Math.min(1, 1 - collapse / fadeSpan)),
		travelBell: Math.max(0, Math.min(1, 4 * e * collapse))
	};
}

/**
 * Pure-math actor/reactor layout solver for a horizontal row of sibling glass items:
 * - Pressed actor scales uniformly by `1 + (pressScale - 1) * actorValue`.
 * - Neighbors give way along the row axis on the softer reactor spring (`neighborShove`).
 * - Total row width stays constant; fractional edges are rounded only at the very end.
 */
export function solvePressRowLayout(
	baseWidths: readonly number[],
	gap: number,
	actorValues: readonly number[],
	reactorValues: readonly number[],
	pressScale: number,
	neighborShove: boolean
): Array<{ x0: number; x1: number; width: number }> {
	const n = baseWidths.length;
	if (n === 0) return [];
	const growths = baseWidths.map((w, i) => w * (pressScale - 1) * Math.max(0, actorValues[i] ?? 0));
	const totalWidth = baseWidths.reduce((a, b) => a + b, 0) + gap * Math.max(0, n - 1);

	const widths = baseWidths.slice();
	if (neighborShove && n > 1) {
		for (let i = 0; i < n; i++) {
			const g = growths[i];
			if (Math.abs(g) <= 0.001) continue;
			const r = reactorValues[i] ?? 0;
			widths[i] += g;
			const left = i > 0 ? i - 1 : -1;
			const right = i < n - 1 ? i + 1 : -1;
			if (left >= 0 && right >= 0) {
				widths[left] -= g * 0.5 * r;
				widths[right] -= g * 0.5 * r;
			} else if (left >= 0) {
				widths[left] -= g * r;
			} else if (right >= 0) {
				widths[right] -= g * r;
			}
		}
	}

	const used = widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, n - 1);
	const shift = (totalWidth - used) * 0.5;
	let cursor = shift;
	const out: Array<{ x0: number; x1: number; width: number }> = [];
	for (let i = 0; i < n; i++) {
		const w = Math.max(4, widths[i]);
		const x0 = Math.round(cursor);
		const x1 = Math.round(cursor + w);
		out.push({ x0, x1, width: x1 - x0 });
		cursor += w + gap;
	}
	return out;
}

/**
 * GTK4 `Gsk.GLShader` multi-shape smooth-union SDF glass shader (up to 8 shapes per pass).
 * Tracks `tint` seamlessly across the union boundary using the exact `smoothUnion` weight.
 */
export const GSK_GLASS_GROUP_GLSL = /* glsl */ `
uniform int u_count;
uniform vec2 u_size;
uniform vec2 u_centers[8];
uniform vec2 u_half_sizes[8];
uniform vec4 u_radii[8];
uniform vec4 u_tints[8];
uniform float u_merges[8];
uniform float u_bevel;
uniform float u_extrusion;
uniform float u_strength;
uniform float u_aberration;
uniform float u_tint_alpha;

float mg_sd_rrect(vec2 p, vec2 hs, vec4 r) {
    vec2 side = p.x > 0.0 ? r.yz : r.xw;
    float cr = clamp(p.y > 0.0 ? side.y : side.x, 0.0, min(hs.x, hs.y));
    vec2 q = abs(p) - hs + cr;
    return -(length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - cr);
}

float mg_sunion(float a, float b, float k) {
    if (k <= 0.0) return max(a, b);
    float h = clamp(0.5 + 0.5 * (a - b) / k, 0.0, 1.0);
    return mix(b, a, h) + k * h * (1.0 - h);
}

float mg_scene(vec2 pt, out vec4 out_tint) {
    float d = -1.0e5;
    float nearest = -1.0e5;
    float nearest_k = 0.0;
    out_tint = vec4(0.0);
    for (int i = 0; i < 8; i++) {
        if (i >= u_count) break;
        float di = mg_sd_rrect(pt - u_centers[i], u_half_sizes[i], u_radii[i]);
        float k = max(u_merges[i], nearest_k);
        float h = k <= 0.0 ? (d > di ? 1.0 : 0.0) : clamp(0.5 + 0.5 * (d - di) / k, 0.0, 1.0);
        out_tint = mix(u_tints[i], out_tint, h);
        d = mg_sunion(d, di, k);
        if (di > nearest) {
            nearest = di;
            nearest_k = u_merges[i];
        }
    }
    return d;
}

float mg_height(vec2 pt) {
    vec4 unused;
    float d = mg_scene(pt, unused);
    float t = clamp(d / max(u_bevel, 1.0), 0.0, 1.0);
    return u_extrusion * sqrt(max(0.0, 1.0 - (1.0 - t) * (1.0 - t)));
}

void mainImage(out vec4 fragColor, in vec2 fragCoord, in vec2 resolution, in vec2 uv) {
    vec2 pt = uv * u_size;
    vec4 tint;
    float d = mg_scene(pt, tint);
    float mask = smoothstep(-1.0, 1.0, d);
    if (mask <= 0.001) {
        fragColor = vec4(0.0);
        return;
    }

    vec4 src = GskTexture(u_texture1, uv);
    if (d <= u_bevel + 2.0 && u_bevel > 0.5) {
        float eps = 2.0;
        float hL = mg_height(pt - vec2(eps, 0.0));
        float hR = mg_height(pt + vec2(eps, 0.0));
        float hD = mg_height(pt - vec2(0.0, eps));
        float hU = mg_height(pt + vec2(0.0, eps));
        vec3 n = normalize(vec3(hL - hR, hD - hU, 2.0 * eps));
        vec3 viewDir = vec3(0.0, 0.0, 1.0);
        vec3 refr = refract(viewDir, n, 1.0 / 1.5);
        vec2 off = (refr.xy * u_strength) / max(u_size, vec2(1.0));
        vec2 ab = (refr.xy * u_aberration) / max(u_size, vec2(1.0));
        vec3 rcol = vec3(
            GskTexture(u_texture1, uv + off + ab).r,
            GskTexture(u_texture1, uv + off).g,
            GskTexture(u_texture1, uv + off - ab).b
        );
        vec3 col = mix(rcol, tint.rgb, clamp(tint.a > 0.0 ? tint.a : u_tint_alpha, 0.0, 0.95));
        float fresnel = 1.0 - max(dot(n, viewDir), 0.0);
        vec2 ldir = vec2(0.70710678, 0.70710678);
        vec2 rdir = normalize(n.xy + vec2(1e-5, 0.0));
        float directional = pow(abs(dot(rdir, ldir)), 4.0);
        float rim = fresnel * (0.15 + 0.85 * directional);
        fragColor = vec4(clamp(col + vec3(rim), 0.0, 1.0) * mask, mask);
        return;
    }

    vec3 col = mix(src.rgb, tint.rgb, clamp(tint.a > 0.0 ? tint.a : u_tint_alpha, 0.0, 0.95));
    fragColor = vec4(clamp(col, 0.0, 1.0) * mask, mask);
}
`;

let cachedGlassShader: any = null;
let glassShaderFailed = false;

/** Compiles (once) and caches the GTK4 `Gsk.GLShader` for smooth-union SDF glass groups. */
export function getGlassGroupGLShader(): any {
	if (cachedGlassShader) return cachedGlassShader;
	if (glassShaderFailed) return null;
	const Gsk = getGI('Gsk', '4.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gsk?.GLShader?.new_from_bytes || !GLib?.Bytes?.new) {
		glassShaderFailed = true;
		return null;
	}
	try {
		const bytes = GLib.Bytes.new(new TextEncoder().encode(GSK_GLASS_GROUP_GLSL));
		cachedGlassShader = Gsk.GLShader.new_from_bytes(bytes);
		return cachedGlassShader;
	} catch {
		glassShaderFailed = true;
		return null;
	}
}

export interface GlassGroupController {
	/** Trigger press down on sibling index `idx` (starts actor + reactor springs). */
	press(idx: number): void;
	/** Release active press (honors theme `releaseThreshold` before springing back). */
	release(): void;
	/** Move active press across siblings (sticky hit-testing + optional haptic callback). */
	sweep(idx: number): void;
	/** Read current animated layout positions for the row. */
	layout(): Array<{ x0: number; x1: number; width: number; actor: number; reactor: number; corner: number }>;
	/** Attach to a GTK widget's `add_tick_callback` so springs run at VSync and sleep at idle. */
	attachWidget(widget: any, onFrame: () => void): () => void;
	dispose(): void;
}

/**
 * Creates a theme-driven actor/reactor press & corner-morph spring controller for a row of
 * sibling glass items. Works identically in GTK4 (`attachWidget`) and headless Node tests.
 */
export function createGlassGroupController(
	baseWidths: readonly number[],
	height: number,
	gap: number,
	restRadius = height * 0.5,
	onSiblingChange?: (idx: number) => void
): GlassGroupController {
	const count = Math.min(MAX_GLASS_GROUP_SHAPES, baseWidths.length);
	const actors: SpringState[] = Array.from({ length: count }, () => ({ value: 0, velocity: 0 }));
	const reactors: SpringState[] = Array.from({ length: count }, () => ({ value: 0, velocity: 0 }));
	const corners: SpringState[] = Array.from({ length: count }, () => ({ value: restRadius, velocity: 0 }));

	let activeIdx = -1;
	let releasePending = false;
	let tickWidget: any = null;
	let tickId = 0;
	let lastUs = 0;
	let onFrameCb: (() => void) | null = null;

	const stopTick = () => {
		if (tickId !== 0 && tickWidget) {
			const id = tickId;
			tickId = 0;
			try {
				tickWidget.remove_tick_callback(id);
			} catch {
				// ignore
			}
		}
		lastUs = 0;
	};

	const stepAll = (dtRaw: number): boolean => {
		const cfg = readGlassGroupThemeConfig();
		const actorPhys = springFromSpec(cfg.actorSpring, 0.002, 0.01);
		const reactorPhys = springFromSpec(cfg.reactorSpring, 0.002, 0.01);
		const cornerPhys = springFromSpec(cfg.cornerSpring, 0.05, 0.1);
		const pressedCorner = interpolateCornerAnchor(cfg.pressCornerAnchors, height) ?? restRadius;

		if (releasePending && activeIdx >= 0 && actors[activeIdx].value >= cfg.releaseThreshold) {
			activeIdx = -1;
			releasePending = false;
		}

		const dt = isReducedMotion() ? 1 : scaleSpringDt(dtRaw);
		let moving = false;
		for (let i = 0; i < count; i++) {
			const isPressed = i === activeIdx;
			const targetA = isPressed ? 1 : 0;
			const targetR = isPressed ? 1 : 0;
			const targetC = isPressed ? pressedCorner : restRadius;
			if (!stepSpring(actors[i], targetA, dt, actorPhys)) moving = true;
			if (!stepSpring(reactors[i], targetR, dt, reactorPhys)) moving = true;
			if (!stepSpring(corners[i], targetC, dt, cornerPhys)) moving = true;
			actors[i].value = Math.max(0, actors[i].value);
		}
		return moving;
	};

	const ensureTick = () => {
		if (tickId !== 0 || !tickWidget || typeof tickWidget.add_tick_callback !== 'function') return;
		tickId = tickWidget.add_tick_callback((_w: any, clock: any) => {
			if (!tickWidget || tickWidget.in_destruction?.() || tickWidget.get_mapped?.() === false) {
				tickId = 0;
				lastUs = 0;
				return false;
			}
			const nowUs = clock?.get_frame_time?.() ?? 0;
			const dt =
				lastUs > 0 && nowUs > lastUs
					? Math.min(0.05, (nowUs - lastUs) / 1e6)
					: getRefreshRateDt(clock, nowUs, 0.016);
			lastUs = nowUs;
			const moving = stepAll(dt);
			onFrameCb?.();
			if (!moving) {
				tickId = 0;
				lastUs = 0;
				return false;
			}
			return true;
		});
	};

	return {
		press(idx: number) {
			if (idx < 0 || idx >= count) return;
			releasePending = false;
			if (activeIdx !== idx) {
				activeIdx = idx;
				onSiblingChange?.(idx);
			}
			ensureTick();
		},
		release() {
			const cfg = readGlassGroupThemeConfig();
			if (activeIdx < 0) return;
			if (actors[activeIdx].value >= cfg.releaseThreshold || isReducedMotion()) {
				activeIdx = -1;
				releasePending = false;
			} else {
				releasePending = true;
			}
			ensureTick();
		},
		sweep(idx: number) {
			if (idx === activeIdx) return;
			if (idx < 0 || idx >= count) {
				activeIdx = -1;
				releasePending = false;
			} else {
				activeIdx = idx;
				releasePending = false;
				onSiblingChange?.(idx);
			}
			ensureTick();
		},
		layout() {
			const cfg = readGlassGroupThemeConfig();
			const solved = solvePressRowLayout(
				baseWidths,
				gap,
				actors.map((a) => a.value),
				reactors.map((r) => r.value),
				cfg.pressScale,
				cfg.neighborShove
			);
			return solved.map((s, i) => ({
				...s,
				actor: actors[i].value,
				reactor: reactors[i].value,
				corner: Math.max(0, corners[i].value)
			}));
		},
		attachWidget(widget: any, onFrame: () => void) {
			tickWidget = widget;
			onFrameCb = onFrame;
			return () => {
				stopTick();
				if (tickWidget === widget) tickWidget = null;
				if (onFrameCb === onFrame) onFrameCb = null;
			};
		},
		dispose() {
			stopTick();
			tickWidget = null;
			onFrameCb = null;
		}
	};
}

/**
 * Attaches theme-driven actor/reactor press & neighbor-shove springs directly to a GTK4
 * horizontal container's visible sibling children (`bar-zone`, toolbar rows, pill groups).
 * Complete no-op on themes where `pressScale === 1 && !neighborShove && mergeMode === 'none'`.
 */
export function attachGlassGroupPressRow(container: any): () => void {
	if (!container || typeof container.get_first_child !== 'function') return () => {};
	const Gtk = getGI('Gtk', '4.0');
	if (!Gtk?.GestureClick) return () => {};

	const cfg = readGlassGroupThemeConfig();
	if (Math.abs(cfg.pressScale - 1) <= 0.001 && !cfg.neighborShove && cfg.mergeMode === 'none') {
		return () => {};
	}

	const children: any[] = [];
	let cur = container.get_first_child();
	while (cur && children.length < MAX_GLASS_GROUP_SHAPES) {
		children.push(cur);
		cur = cur.get_next_sibling?.() ?? null;
	}
	if (children.length < 2) return () => {};

	const baseWidths = children.map((c) => {
		try {
			return Math.max(24, Number(c.get_width?.() ?? 0) || 40);
		} catch {
			return 40;
		}
	});
	const height = Math.max(24, Number(container.get_height?.() ?? 0) || 36);
	const gap = Math.max(0, Number(container.get_spacing?.() ?? 0) || 6);
	const ctrl = createGlassGroupController(baseWidths, height, gap, height * 0.5);

	const savedMargins = children.map((c) => ({
		start: Number(c.get_margin_start?.() ?? 0) || 0,
		end: Number(c.get_margin_end?.() ?? 0) || 0
	}));
	const scope = new SignalScope();
	const gestures: Array<{ widget: any; gesture: any }> = [];

	const applyFrame = () => {
		const solved = ctrl.layout();
		let restCursor = 0;
		for (let i = 0; i < children.length; i++) {
			const c = children[i];
			const restX0 = restCursor;
			const restX1 = restCursor + baseWidths[i];
			restCursor += baseWidths[i] + gap;
			const s = solved[i];
			if (!s) continue;
			const dStart = Math.round(s.x0 - restX0);
			const dEnd = Math.round(restX1 - s.x1);
			if (Math.abs(dStart) > 0 || Math.abs(dEnd) > 0) {
				c.set_margin_start?.(Math.max(0, savedMargins[i].start + dStart));
				c.set_margin_end?.(Math.max(0, savedMargins[i].end + dEnd));
			} else {
				c.set_margin_start?.(savedMargins[i].start);
				c.set_margin_end?.(savedMargins[i].end);
			}
		}
	};

	const detachTick = ctrl.attachWidget(container, applyFrame);

	for (let i = 0; i < children.length; i++) {
		const c = children[i];
		try {
			const g = new Gtk.GestureClick();
			g.set_propagation_phase?.(Gtk.PropagationPhase?.CAPTURE ?? 1);
			scope.connect(g, 'pressed', () => ctrl.press(i));
			scope.connect(g, 'released', () => ctrl.release());
			scope.connect(g, 'stopped', () => ctrl.release());
			c.add_controller?.(g);
			gestures.push({ widget: c, gesture: g });
		} catch {
			// skip widgets that reject controllers
		}
	}

	return () => {
		detachTick();
		ctrl.dispose();
		scope.dispose();
		for (const { widget, gesture } of gestures) {
			safeRemoveController(widget, gesture);
		}
		for (let i = 0; i < children.length; i++) {
			try {
				if (!children[i].in_destruction?.()) {
					children[i].set_margin_start?.(savedMargins[i].start);
					children[i].set_margin_end?.(savedMargins[i].end);
				}
			} catch {
				// ignore
			}
		}
	};
}
