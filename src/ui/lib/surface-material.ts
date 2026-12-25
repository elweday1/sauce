/**
 * Pure Surface Material Token Resolver (`src/ui/lib/surface-material.ts`).
 *
 * Toolkit-agnostic contract (no GTK/GJS imports, no theme names) that resolves
 * generic `theme.json` tokens into a typed `SurfaceMaterialDescriptor` shared
 * by GPU overlay renderers (`GlassRimOverlay`), surface primitives, and future
 * compositor token sync (MASTER_PLAN Stage 5.1 / 5.2).
 */

export interface SurfaceRimSpec {
	readonly strokeWidth: number;
	readonly topAlpha: number;
	readonly midAlpha: number;
	readonly bottomAlpha: number;
	/** Studio light angle in degrees (`0` = straight top-to-bottom). */
	readonly lightAngleDeg: number;
}

export interface SurfaceInnerGlowSpec {
	readonly ambientAlpha: number;
	readonly ambientBlur: number;
	readonly lipAlpha: number;
	readonly lipOffsetY: number;
	readonly lipBlur: number;
	/** Tint polarity for the inset cushion (`'light'` = white highlight, `'dark'` = subtle shadow). */
	readonly mode: 'light' | 'dark';
}

export interface SurfaceMaterialDescriptor {
	readonly finish: string;
	readonly corner: string;
	readonly radius: number;
	readonly strokeWidth: number;
	readonly rim: SurfaceRimSpec | null;
	readonly innerGlow: SurfaceInnerGlowSpec | null;
}

export type TokenReader = <T>(path: string, fallback: T) => T;

export interface ResolveSurfaceMaterialOptions {
	readonly width: number;
	readonly height: number;
	readonly active?: boolean;
	readonly radiusOverride?: number;
}

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

/**
 * Resolves `material.*`, `stroke.*`, and `shape.*` tokens into a complete
 * `SurfaceMaterialDescriptor`. Returns `rim: null` and `innerGlow: null`
 * for non-glass finishes unless explicit `material.rimAlpha` or
 * `material.innerRimAlpha` tokens are provided.
 */
export function resolveSurfaceMaterial(
	readToken: TokenReader,
	opts: ResolveSurfaceMaterialOptions
): SurfaceMaterialDescriptor {
	const finish = readToken<string>('material.finish', 'matte');
	const corner = readToken<string>('shape.corner', 'rounded');
	const themeRadius = readToken<number>('shape.radius', 12);
	const rawStrokeW = readToken<number>('stroke.width', 1) || 1;
	const strokeWidth = Math.max(0.75, Math.min(1.5, rawStrokeW));

	const sheen = clamp01(readToken<number>('material.sheen', 0) || 0);
	const glow = clamp01(readToken<number>('material.glow', 0) || 0);
	const rawAngle = readToken<number>('material.lightAngle', 0);
	const lightAngleDeg = typeof rawAngle === 'number' && Number.isFinite(rawAngle) ? rawAngle : 0;
	const innerGlowMode: 'light' | 'dark' =
		readToken<string>('material.innerGlowMode', 'light') === 'dark' ? 'dark' : 'light';
	const rimAlphaTok = readToken<number>('material.rimAlpha', -1);
	const innerRimAlphaTok = readToken<number>('material.innerRimAlpha', -1);
	const hasExplicitRim = typeof rimAlphaTok === 'number' && rimAlphaTok >= 0;
	const hasExplicitInner = typeof innerRimAlphaTok === 'number' && innerRimAlphaTok >= 0;

	const inset = strokeWidth * 0.5;
	const rw = Math.max(2, opts.width - inset * 2);
	const rh = Math.max(2, opts.height - inset * 2);
	const maxR = Math.min(rw, rh) * 0.5;
	const radius =
		corner === 'sharp'
			? 0
			: opts.radiusOverride !== undefined
				? Math.min(opts.radiusOverride, maxR)
				: corner === 'stadium'
					? maxR
					: Math.min(themeRadius, maxR);

	const active = Boolean(opts.active);
	const isGlassLike = finish === 'glass' || hasExplicitRim || hasExplicitInner;

	let innerGlow: SurfaceInnerGlowSpec | null = null;
	if (isGlassLike) {
		const ambientAlpha = hasExplicitInner
			? clamp01(innerRimAlphaTok)
			: Math.min(0.24, glow * (active ? 0.42 : 0.34));
		if (ambientAlpha > 0.005) {
			innerGlow = {
				ambientAlpha,
				ambientBlur: 10,
				lipAlpha: ambientAlpha * 0.78,
				lipOffsetY: 1.5,
				lipBlur: 5,
				mode: innerGlowMode
			};
		}
	}

	let rim: SurfaceRimSpec | null = null;
	if (isGlassLike) {
		const peak = hasExplicitRim
			? clamp01(rimAlphaTok)
			: sheen > 0.01
				? Math.min(0.55, (active ? 0.22 : 0.16) + sheen * (active ? 0.24 : 0.22))
				: 0;
		if (peak > 0.005) {
			rim = {
				strokeWidth,
				topAlpha: peak,
				midAlpha: Math.min(0.10, peak * 0.18),
				bottomAlpha: peak * 0.68,
				lightAngleDeg
			};
		}
	}

	return {
		finish,
		corner,
		radius,
		strokeWidth,
		rim,
		innerGlow
	};
}
