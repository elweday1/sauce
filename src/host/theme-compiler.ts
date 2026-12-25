/**
 * Universal 10-Axis Design Grammar & Perceptual OKLCH Compiler (`src/host/theme-compiler.ts`).
 *
 * Pure TypeScript (zero GTK / Node static imports, zero module-specific coupling).
 * Compiles a theme's `theme.json` (`ThemeManifest`) into:
 * 1. Perceptually uniform OKLCH tonal surfaces & WCAG AA contrast-verified foreground tokens.
 * 2. Cross-preset axis composition (`inherit`: mix any axis from any installed preset).
 * 3. A complete GTK4/Libadwaita CSS layer (`--shell-*`, `--sauce-*`, `@define-color`,
 *    icon font axes, easing curves, elevation model, chromatic badge rules).
 * 4. A normalized reactive design token map for `desktopStyle.getToken(path, fallback)`.
 */

import {
	clamp,
	contrastRatio as wcagContrast,
	hexToOklch,
	oklchToHex,
	pickReadableOnColor,
	relativeLuminance
} from '../sys/color.ts';

export type ThemeMode = 'dark' | 'light';

/**
 * Generic cross-module surface & control contracts (keeps themes decoupled from module class names).
 *
 * These rules are ALSO appended to the `theme:skin` CSS layer by `HostCssLoader.applyTheme()`
 * so explicit opt-out contracts (e.g. `entry.shell-input-bare`) always beat a skin's own generic
 * element rules (`entry { ... }`). GTK resolves providers by priority first, so a contract that
 * only lived in a lower layer could never win over `theme.css` — inside the skin layer it wins by
 * selector specificity instead, while a skin can still restyle a bare input deliberately by
 * targeting `.shell-input-bare` itself.
 */
export const SHELL_CONTRACT_CSS = `/* Generic cross-module surface & control contracts */
.shell-surface-compositor {
	background-color: transparent;
	background-image: none;
	border: none;
	box-shadow: none;
	color: var(--shell-fg);
}
entry.shell-input-bare,
entry.shell-input-bare:focus-within {
	background-color: transparent;
	background-image: none;
	border: none;
	border-radius: 0;
	box-shadow: none;
	padding: 0 4px;
}
button.shell-btn-primary,
.shell-btn-primary {
	background-color: var(--shell-primary);
	background-image: none;
	color: var(--shell-on-primary);
	border: none;
	border-radius: var(--shell-radius-pill);
}
button.shell-btn-primary .mat-icon,
button.shell-btn-primary label,
button.shell-btn-primary image,
.shell-btn-primary .mat-icon,
.shell-btn-primary label,
.shell-btn-primary image {
	color: var(--shell-on-primary);
	opacity: 1;
}
`;

export type ThemeAxisKey =
	| 'material'
	| 'shape'
	| 'stroke'
	| 'indicator'
	| 'emphasis'
	| 'density'
	| 'typography'
	| 'motion'
	| 'icons'
	| 'chrome'
	| 'palette'
	| 'wallpaper'
	| 'field'
	| 'materialProgram'
	| 'drivers'
	| 'anchors';

export interface ThemeFieldConfig {
	compose?: 'separate' | 'union' | 'smooth-union' | 'subtract';
	maxNodes?: number;
	merge?: { mode?: 'none' | 'travel-bell'; radius?: number };
}

export interface ThemeMaterialProgramConfig {
	/** Relative to theme directory, `~/`, or absolute path to a GLSL backdrop shader. */
	program?: string;
	/** Optional foreground/overlay GLSL shader path. */
	overlay?: string;
	/** Arbitrary numeric or Vec4 shader parameters passed straight to the compositor. */
	params?: Record<string, number | readonly [number, number, number, number]>;
}

export interface ThemeDriverSpec {
	kind?: 'spring' | 'linear' | 'instant';
	stiffness?: number;
	dampingRatio?: number;
	durationMs?: number;
	releaseThreshold?: number;
}

export interface ThemeAnchorsConfig {
	emergeFrom?: 'source-center' | 'edge' | 'center' | 'stack';
	contentFadeFraction?: number;
	shrinkStart?: number;
	widenStart?: number;
}

export interface ThemeBlurConfig {
	enabled?: boolean;
	radius?: number;
	noise?: number;
	saturation?: number;
}

export interface ThemeSurfaceTextureConfig {
	kind?: 'none' | 'micro-grid';
	size?: number;
	opacity?: number;
}

export interface ThemeSpringSpec {
	stiffness?: number;
	dampingRatio?: number;
}

export interface ThemeMergeConfig {
	mode?: 'none' | 'travel-bell';
	travelRadius?: number;
}

export interface ThemeOpticsConfig {
	refraction?: number;
	dispersion?: number;
	/** `[height, bevelWidth, extrusion]` anchor tuples for height-scaled glass edges. */
	bevelAnchors?: ReadonlyArray<readonly [number, number, number]>;
	merge?: ThemeMergeConfig;
}

export interface ThemeMaterialAxis {
	finish?: 'glass' | 'matte' | 'tonal' | 'flat';
	opacity?: number;
	tintAlpha?: number;
	blur?: ThemeBlurConfig;
	texture?: ThemeSurfaceTextureConfig;
	optics?: ThemeOpticsConfig;
	sheen?: number;
	glow?: number;
}

export interface ThemeShapeAxis {
	corner?: 'sharp' | 'crisp' | 'rounded' | 'stadium' | 'pill';
	radius?: number;
	cap?: 'butt' | 'square' | 'round';
	morph?: boolean;
	/** `[height, pressedCornerRadius]` anchor tuples for press shape morphing. */
	pressCornerAnchors?: ReadonlyArray<readonly [number, number]>;
}

export interface ThemeStrokeAxis {
	width?: number;
	emphasis?: 'none' | 'hairline' | 'crisp' | 'bold';
}

export interface ThemeIndicatorAxis {
	form?: 'continuous' | 'segmented' | 'expressive' | 'hairline' | 'wavy' | 'capsule';
	thickness?: number;
	handle?: 'knob' | 'bar' | 'fader' | 'tick' | 'none';
	segments?: number;
	stops?: boolean;
}

export interface ThemeEmphasisAxis {
	active?: 'fill' | 'tonal' | 'underline' | 'left-bar' | 'border' | 'invert';
	contentTint?: boolean;
	chromaticBadges?: boolean;
	singleColorFamily?: boolean;
	semanticIcons?: 'always' | 'active';
}

export interface ThemeDensityAxis {
	scale?: 'compact' | 'comfortable' | 'spacious';
	gap?: number;
	pad?: number;
}

export interface ThemeTypographyAxis {
	sans?: string;
	mono?: string;
	size?: number;
	scaleRatio?: number;
	headers?: 'normal' | 'upper';
}

export interface ThemePressMotionConfig {
	scale?: number;
	neighborShove?: boolean;
	releaseThreshold?: number;
	actorSpring?: ThemeSpringSpec;
	reactorSpring?: ThemeSpringSpec;
	cornerSpring?: ThemeSpringSpec;
}

export interface ThemeExpandMotionConfig {
	staggerMs?: number;
	contentFadeFraction?: number;
	shrinkStart?: number;
	widenStart?: number;
	outSpring?: ThemeSpringSpec;
	inSpring?: ThemeSpringSpec;
}

export interface ThemeMotionAxis {
	scale?: number;
	feel?: 'instant' | 'snappy' | 'smooth' | 'bouncy';
	reduceMotion?: boolean;
	colorSpring?: ThemeSpringSpec;
	press?: ThemePressMotionConfig;
	expand?: ThemeExpandMotionConfig;
}

export interface ThemeIconsAxis {
	family?: 'rounded' | 'outlined' | 'sharp';
	weight?: 300 | 400 | 500 | 600;
	fill?: 'auto' | 'filled' | 'outlined';
	gtkTheme?: string;
	cursorTheme?: string;
	cursorSize?: number;
}

export interface ThemeChromeAxis {
	elevation?: 'glass-rim' | 'shadow' | 'tonal' | 'bordered' | 'offset' | 'hairline';
	topology?: 'floating' | 'attached' | 'split';
}

export interface ThemeWallpaperConfig {
	path?: string;
	lightPath?: string;
	dynamic?: boolean;
	scheme?: string;
}

export interface ThemePaletteColors {
	bg?: string;
	surface?: string;
	card?: string;
	fg?: string;
	muted?: string;
	primary?: string;
	onPrimary?: string;
	primaryContainer?: string;
	secondary?: string;
	border?: string;
	error?: string;
	warning?: string;
	success?: string;
	info?: string;
}

export interface ThemeManifest {
	label?: string;
	description?: string;
	/** Supported polarities: `["dark", "light"]`, `["dark"]`, or `["light"]`. */
	modes?: ThemeMode[];
	/** Cross-preset composition: inherit any axis from another installed theme ID. */
	inherit?: Partial<Record<ThemeAxisKey, string>>;
	material?: ThemeMaterialAxis;
	shape?: ThemeShapeAxis;
	stroke?: ThemeStrokeAxis;
	indicator?: ThemeIndicatorAxis;
	emphasis?: ThemeEmphasisAxis;
	density?: ThemeDensityAxis;
	typography?: ThemeTypographyAxis;
	motion?: ThemeMotionAxis;
	icons?: ThemeIconsAxis;
	chrome?: ThemeChromeAxis;
	wallpaper?: ThemeWallpaperConfig;
	/** Generic shape-field composition rules (`separate`, `union`, `smooth-union`, `subtract`). */
	field?: ThemeFieldConfig;
	/** Generic compositor shader program + arbitrary uniforms (zero material hardcoding). */
	materialProgram?: ThemeMaterialProgramConfig;
	/** Named generic animation drivers (`spring`, `linear`, `instant`). */
	drivers?: Record<string, ThemeDriverSpec>;
	/** Generic emergence & sub-phase choreography anchor defaults. */
	anchors?: ThemeAnchorsConfig;
	palette?: {
		dark?: ThemePaletteColors;
		light?: ThemePaletteColors;
	};
	assets?: Record<string, string>;
	/** Optional Tier-3 scoped overrides */
	overrides?: Record<string, unknown>;
}

export interface ResolvedThemeAxes {
	material: {
		finish: 'glass' | 'matte' | 'tonal' | 'flat';
		opacity: number;
		tintAlpha: number;
		opaque: boolean;
		blur: { enabled: boolean; radius: number; noise: number; saturation: number };
		texture: { kind: 'none' | 'micro-grid'; size: number; opacity: number };
		optics: {
			refraction: number;
			dispersion: number;
			bevelAnchors: ReadonlyArray<readonly [number, number, number]>;
			merge: { mode: 'none' | 'travel-bell'; travelRadius: number };
		};
		sheen: number;
		glow: number;
	};
	shape: {
		corner: 'sharp' | 'crisp' | 'rounded' | 'stadium' | 'pill';
		radius: number;
		cap: 'butt' | 'square' | 'round';
		morph: boolean;
		pressCornerAnchors: ReadonlyArray<readonly [number, number]>;
	};
	stroke: {
		width: number;
		emphasis: 'none' | 'hairline' | 'crisp' | 'bold';
	};
	indicator: {
		form: 'continuous' | 'segmented' | 'expressive' | 'hairline' | 'wavy' | 'capsule';
		thickness: number;
		handle: 'knob' | 'bar' | 'fader' | 'tick' | 'none';
		segments: number;
		stops: boolean;
	};
	emphasis: {
		active: 'fill' | 'tonal' | 'underline' | 'left-bar' | 'border' | 'invert';
		contentTint: boolean;
		chromaticBadges: boolean;
		singleColorFamily: boolean;
		semanticIcons: 'always' | 'active';
	};
	density: {
		scale: 'compact' | 'comfortable' | 'spacious';
		gap: number;
		pad: number;
	};
	typography: {
		sans: string;
		mono: string;
		size: number;
		scaleRatio: number;
		headers: 'normal' | 'upper';
	};
	motion: {
		scale: number;
		feel: 'instant' | 'snappy' | 'smooth' | 'bouncy';
		reduceMotion: boolean;
		colorSpring: { stiffness: number; dampingRatio: number };
		press: {
			scale: number;
			neighborShove: boolean;
			releaseThreshold: number;
			actorSpring: { stiffness: number; dampingRatio: number };
			reactorSpring: { stiffness: number; dampingRatio: number };
			cornerSpring: { stiffness: number; dampingRatio: number };
		};
		expand: {
			staggerMs: number;
			contentFadeFraction: number;
			shrinkStart: number;
			widenStart: number;
			outSpring: { stiffness: number; dampingRatio: number };
			inSpring: { stiffness: number; dampingRatio: number };
		};
	};
	icons: {
		family: 'rounded' | 'outlined' | 'sharp';
		weight: 300 | 400 | 500 | 600;
		fill: 'auto' | 'filled' | 'outlined';
		gtkTheme: string;
		cursorTheme: string;
		cursorSize: number;
	};
	chrome: {
		elevation: 'glass-rim' | 'shadow' | 'tonal' | 'bordered' | 'offset' | 'hairline';
		topology: 'floating' | 'attached' | 'split';
	};
}

export { hexToOklch, oklchToHex, wcagContrast };

/** Picks a guaranteed WCAG AA readable foreground (`#0b1018` or `#ffffff`) for any background hex. */
export function solveReadableOnColor(bgHex: string): string {
	return pickReadableOnColor(bgHex, '#0b1018', '#ffffff');
}

/** Shifts an OKLCH surface step along luminance while preserving neutral/tinted hue. */
function stepSurface(baseHex: string, deltaL: number): string {
	const { l, c, h } = hexToOklch(baseHex);
	return oklchToHex(clamp(l + deltaL, 0.04, 0.99), c, h);
}

// =============================================================================
// Cross-Preset Composition (`inherit`)
// =============================================================================

const INHERITABLE_AXES: readonly ThemeAxisKey[] = [
	'material',
	'shape',
	'stroke',
	'indicator',
	'emphasis',
	'density',
	'typography',
	'motion',
	'icons',
	'chrome',
	'palette',
	'wallpaper'
];

/**
 * Resolves `manifest.inherit` references across installed themes (with cycle protection)
 * so any theme can compose individual axes from other presets and still override locally.
 */
export function resolveInheritedManifest(
	manifest: ThemeManifest,
	lookup: (id: string) => ThemeManifest | null | undefined,
	visited: Set<string> = new Set()
): ThemeManifest {
	if (!manifest.inherit || Object.keys(manifest.inherit).length === 0) {
		return manifest;
	}
	let resolved: ThemeManifest = { ...manifest };
	for (const axis of INHERITABLE_AXES) {
		const sourceId = manifest.inherit[axis];
		if (!sourceId || visited.has(`${sourceId}:${axis}`)) continue;
		const srcRaw = lookup(sourceId);
		if (!srcRaw) continue;
		const nextVisited = new Set(visited);
		nextVisited.add(`${sourceId}:${axis}`);
		const src = resolveInheritedManifest(srcRaw, lookup, nextVisited);
		const srcAxisVal = src[axis];
		if (srcAxisVal === undefined) continue;
		const localAxisVal = manifest[axis];
		if (localAxisVal && typeof localAxisVal === 'object' && typeof srcAxisVal === 'object') {
			resolved = deepMergeManifest(
				{ ...resolved, [axis]: srcAxisVal } as ThemeManifest,
				{ [axis]: localAxisVal } as Partial<ThemeManifest>
			);
		} else if (localAxisVal === undefined) {
			resolved = { ...resolved, [axis]: srcAxisVal };
		}
	}
	return resolved;
}

// =============================================================================
// Axis Resolution
// =============================================================================

export function resolveThemeAxes(manifest: ThemeManifest | null | undefined): ResolvedThemeAxes {
	const m = manifest ?? {};
	const finish = m.material?.finish ?? 'glass';
	const opaque = finish !== 'glass';
	const opacity =
		typeof m.material?.opacity === 'number'
			? clamp(m.material.opacity, 0.1, 1)
			: opaque
				? 1
				: 0.65;
	const blurEnabled =
		typeof m.material?.blur?.enabled === 'boolean' ? m.material.blur.enabled : !opaque;
	const textureKind: 'none' | 'micro-grid' =
		m.material?.texture?.kind === 'micro-grid' ? 'micro-grid' : 'none';
	const textureSize =
		typeof m.material?.texture?.size === 'number' && Number.isFinite(m.material.texture.size)
			? Math.max(6, Math.round(m.material.texture.size))
			: 14;
	const textureOpacity =
		typeof m.material?.texture?.opacity === 'number' && Number.isFinite(m.material.texture.opacity)
			? clamp(m.material.texture.opacity, 0.01, 0.3)
			: 0.06;

	const corner = m.shape?.corner ?? 'rounded';
	const defaultRadius =
		corner === 'sharp' ? 0 : corner === 'crisp' ? 4 : corner === 'stadium' ? 24 : corner === 'pill' ? 20 : 14;
	const radius = typeof m.shape?.radius === 'number' ? Math.max(0, Math.round(m.shape.radius)) : defaultRadius;
	const cap = m.shape?.cap ?? (corner === 'sharp' ? 'butt' : corner === 'crisp' ? 'square' : 'round');
	const morph = typeof m.shape?.morph === 'boolean' ? m.shape.morph : corner === 'stadium';

	const strokeWidth = typeof m.stroke?.width === 'number' ? clamp(m.stroke.width, 0, 4) : 1;
	const strokeEmphasis = m.stroke?.emphasis ?? (strokeWidth === 0 ? 'none' : strokeWidth >= 1.5 ? 'crisp' : 'hairline');

	const form = m.indicator?.form ?? 'capsule';
	const thickness =
		typeof m.indicator?.thickness === 'number'
			? clamp(m.indicator.thickness, 2, 20)
			: form === 'hairline'
				? 2
				: form === 'expressive' || form === 'capsule'
					? 14
					: form === 'segmented'
						? 10
						: 6;
	const handle =
		m.indicator?.handle ??
		(form === 'capsule'
			? 'none'
			: form === 'expressive'
				? 'bar'
				: form === 'segmented'
					? 'fader'
					: form === 'hairline'
						? 'tick'
						: 'knob');
	const segments = typeof m.indicator?.segments === 'number' ? clamp(Math.round(m.indicator.segments), 6, 32) : 16;
	const stops = typeof m.indicator?.stops === 'boolean' ? m.indicator.stops : form === 'expressive';

	const activeEmphasis = m.emphasis?.active ?? (finish === 'tonal' ? 'tonal' : 'fill');
	const contentTint = typeof m.emphasis?.contentTint === 'boolean' ? m.emphasis.contentTint : finish === 'glass' || finish === 'tonal';
	const chromaticBadges = typeof m.emphasis?.chromaticBadges === 'boolean' ? m.emphasis.chromaticBadges : finish === 'glass' || finish === 'tonal';

	const densityScale = m.density?.scale ?? 'comfortable';
	const gap = typeof m.density?.gap === 'number' ? clamp(m.density.gap, 2, 24) : densityScale === 'compact' ? 6 : densityScale === 'spacious' ? 12 : 8;
	const pad = typeof m.density?.pad === 'number' ? clamp(m.density.pad, 4, 28) : densityScale === 'compact' ? 10 : densityScale === 'spacious' ? 16 : 14;

	const sans = m.typography?.sans?.trim() || 'Adwaita Sans';
	const mono = m.typography?.mono?.trim() || 'Adwaita Mono';
	const size = typeof m.typography?.size === 'number' ? clamp(m.typography.size, 10, 20) : 13;
	const scaleRatio = typeof m.typography?.scaleRatio === 'number' ? clamp(m.typography.scaleRatio, 1.06, 1.35) : 1.15;
	const headers = m.typography?.headers ?? 'normal';

	const feel = m.motion?.feel ?? (finish === 'tonal' ? 'bouncy' : finish === 'flat' ? 'instant' : 'smooth');
	const motionScale = typeof m.motion?.scale === 'number' ? clamp(m.motion.scale, 0, 2) : feel === 'instant' ? 0 : 1;
	const reduceMotion = typeof m.motion?.reduceMotion === 'boolean' ? m.motion.reduceMotion : false;

	const iconFamily =
		m.icons?.family ?? (corner === 'sharp' || corner === 'crisp' ? 'sharp' : finish === 'matte' ? 'outlined' : 'rounded');
	const rawWeight = m.icons?.weight ?? (corner === 'sharp' ? 300 : strokeWidth >= 1.5 ? 500 : 400);
	const iconWeight: 300 | 400 | 500 | 600 =
		rawWeight <= 300 ? 300 : rawWeight <= 400 ? 400 : rawWeight <= 500 ? 500 : 600;
	const iconFill = m.icons?.fill ?? (finish === 'tonal' ? 'filled' : 'auto');
	const gtkTheme = m.icons?.gtkTheme?.trim() || '';
	const cursorTheme = m.icons?.cursorTheme?.trim() || '';
	const cursorSize =
		typeof m.icons?.cursorSize === 'number' && Number.isFinite(m.icons.cursorSize)
			? clamp(Math.round(m.icons.cursorSize), 16, 64)
			: 24;

	const elevation =
		m.chrome?.elevation ??
		(finish === 'glass'
			? 'glass-rim'
			: finish === 'tonal'
				? 'tonal'
				: strokeWidth >= 1.5
					? 'bordered'
					: 'shadow');
	const topology = m.chrome?.topology ?? 'floating';

	const resolveSpring = (
		spec: ThemeSpringSpec | undefined,
		fallbackStiffness: number,
		fallbackDamping: number
	): { stiffness: number; dampingRatio: number } => ({
		stiffness:
			typeof spec?.stiffness === 'number' && Number.isFinite(spec.stiffness) && spec.stiffness > 0
				? spec.stiffness
				: fallbackStiffness,
		dampingRatio:
			typeof spec?.dampingRatio === 'number' && Number.isFinite(spec.dampingRatio) && spec.dampingRatio > 0
				? clamp(spec.dampingRatio, 0.1, 2.0)
				: fallbackDamping
	});

	const tintAlpha =
		typeof m.material?.tintAlpha === 'number' && Number.isFinite(m.material.tintAlpha)
			? clamp(m.material.tintAlpha, 0, 1)
			: opacity;
	const bevelAnchors: ReadonlyArray<readonly [number, number, number]> = Array.isArray(
		m.material?.optics?.bevelAnchors
	)
		? m.material!.optics!.bevelAnchors!.filter(
				(a): a is readonly [number, number, number] =>
					Array.isArray(a) && a.length === 3 && a.every((n) => typeof n === 'number' && Number.isFinite(n))
			)
		: [];
	const pressCornerAnchors: ReadonlyArray<readonly [number, number]> = Array.isArray(
		m.shape?.pressCornerAnchors
	)
		? m.shape!.pressCornerAnchors!.filter(
				(a): a is readonly [number, number] =>
					Array.isArray(a) && a.length === 2 && a.every((n) => typeof n === 'number' && Number.isFinite(n))
			)
		: [];
	const mergeMode: 'none' | 'travel-bell' =
		m.material?.optics?.merge?.mode === 'travel-bell' ? 'travel-bell' : 'none';
	const travelRadius =
		typeof m.material?.optics?.merge?.travelRadius === 'number' &&
		Number.isFinite(m.material.optics.merge.travelRadius)
			? Math.max(0, m.material.optics.merge.travelRadius)
			: 0;
	const singleColorFamily = Boolean(m.emphasis?.singleColorFamily);
	const semanticIcons: 'always' | 'active' = m.emphasis?.semanticIcons === 'always' ? 'always' : 'active';

	return {
		material: {
			finish,
			opacity,
			tintAlpha,
			opaque,
			blur: {
				enabled: blurEnabled,
				radius: typeof m.material?.blur?.radius === 'number' ? m.material.blur.radius : blurEnabled ? 6 : 0,
				noise: typeof m.material?.blur?.noise === 'number' ? m.material.blur.noise : blurEnabled ? 0.015 : 0,
				saturation: typeof m.material?.blur?.saturation === 'number' ? m.material.blur.saturation : blurEnabled ? 1.5 : 1.0
			},
			texture: {
				kind: textureKind,
				size: textureSize,
				opacity: textureOpacity
			},
			optics: {
				refraction:
					typeof m.material?.optics?.refraction === 'number' && Number.isFinite(m.material.optics.refraction)
						? Math.max(0, m.material.optics.refraction)
						: 0,
				dispersion:
					typeof m.material?.optics?.dispersion === 'number' && Number.isFinite(m.material.optics.dispersion)
						? Math.max(0, m.material.optics.dispersion)
						: 0,
				bevelAnchors,
				merge: {
					mode: mergeMode,
					travelRadius
				}
			},
			sheen: typeof m.material?.sheen === 'number' ? clamp(m.material.sheen, 0, 1) : finish === 'glass' ? 0.65 : 0,
			glow: typeof m.material?.glow === 'number' ? clamp(m.material.glow, 0, 1) : finish === 'glass' ? 0.55 : 0
		},
		shape: { corner, radius, cap, morph, pressCornerAnchors },
		stroke: { width: strokeWidth, emphasis: strokeEmphasis },
		indicator: { form, thickness, handle, segments, stops },
		emphasis: { active: activeEmphasis, contentTint, chromaticBadges, singleColorFamily, semanticIcons },
		density: { scale: densityScale, gap, pad },
		typography: { sans, mono, size, scaleRatio, headers },
		motion: {
			scale: motionScale,
			feel,
			reduceMotion,
			colorSpring: resolveSpring(m.motion?.colorSpring, 380, 0.9),
			press: {
				scale:
					typeof m.motion?.press?.scale === 'number' && Number.isFinite(m.motion.press.scale)
						? clamp(m.motion.press.scale, 0.8, 1.3)
						: 1.0,
				neighborShove: Boolean(m.motion?.press?.neighborShove),
				releaseThreshold:
					typeof m.motion?.press?.releaseThreshold === 'number' &&
					Number.isFinite(m.motion.press.releaseThreshold)
						? clamp(m.motion.press.releaseThreshold, 0, 1)
						: 0.75,
				actorSpring: resolveSpring(m.motion?.press?.actorSpring, 300, 0.8),
				reactorSpring: resolveSpring(m.motion?.press?.reactorSpring, 60, 0.45),
				cornerSpring: resolveSpring(m.motion?.press?.cornerSpring, 600, 0.8)
			},
			expand: {
				staggerMs:
					typeof m.motion?.expand?.staggerMs === 'number' && Number.isFinite(m.motion.expand.staggerMs)
						? Math.max(0, m.motion.expand.staggerMs)
						: 0,
				contentFadeFraction:
					typeof m.motion?.expand?.contentFadeFraction === 'number' &&
					Number.isFinite(m.motion.expand.contentFadeFraction)
						? clamp(m.motion.expand.contentFadeFraction, 0, 1)
						: 0.2,
				shrinkStart:
					typeof m.motion?.expand?.shrinkStart === 'number' && Number.isFinite(m.motion.expand.shrinkStart)
						? clamp(m.motion.expand.shrinkStart, 0, 1)
						: 0.35,
				widenStart:
					typeof m.motion?.expand?.widenStart === 'number' && Number.isFinite(m.motion.expand.widenStart)
						? clamp(m.motion.expand.widenStart, 0, 1)
						: 0.6,
				outSpring: resolveSpring(m.motion?.expand?.outSpring, 220, 0.7),
				inSpring: resolveSpring(m.motion?.expand?.inSpring, 220, 1.0)
			}
		},
		icons: { family: iconFamily, weight: iconWeight, fill: iconFill, gtkTheme, cursorTheme, cursorSize },
		chrome: { elevation, topology }
	};
}

/** Projects all universal axes + optional overrides into the reactive token tree for `desktopStyle.getToken()`. */
export function buildDesignTokenMap(
	axes: ResolvedThemeAxes,
	overrides?: Record<string, unknown>
): Record<string, unknown> {
	return {
		material: axes.material,
		shape: axes.shape,
		stroke: axes.stroke,
		indicator: axes.indicator,
		emphasis: axes.emphasis,
		density: axes.density,
		typography: axes.typography,
		motion: axes.motion,
		icons: axes.icons,
		chrome: axes.chrome,
		...(overrides ?? {})
	};
}

const POPOVER_MODAL_SELECTORS = [
	'popover.shell-popover > contents',
	'popover.shell-popover.background > contents',
	'popover.kit-popover > contents',
	'.kit-popover-card',
	'.shell-surface-popover',
	'.ui-card',
	'.shell-toast',
	'button.shell-toast',
	'button.toast-pill'
] as const;

const CARD_SURFACE_SELECTORS = [
	'.shell-card',
	'.kit-surface',
	'.m3-pane-card',
	'window.shell-settings-window list.boxed-list'
] as const;

const RAISED_CONTROL_SELECTORS = [
	'.tile',
	'button.tile',
	'button.shell-btn',
	'button.shell-icon-btn',
	'button.kit-button'
] as const;

const EXTRA_GRID_SURFACE_SELECTORS = [
	'window.shell-settings-window',
	'window.shell-settings-window.background',
	'.kit-bar-surface',
	'.shell-surface-chrome'
] as const;

const KEYCAP_PRESS_SELECTORS = [
	'button.tile:active',
	'button.shell-btn:active',
	'button.shell-icon-btn:active',
	'button.shell-seg-btn:active',
	'button.shell-pill:active',
	'menubutton.shell-pill > button:active',
	'button.toast-pill:active',
	'button.shell-toast:active',
	'button.kit-button:active',
	'button.kit-seg-btn:active'
] as const;

const INVERT_ACTIVE_SELECTORS = [
	'button.tile.active',
	'button.tile.active:hover',
	'.tile-icon-circle.on',
	'button.tile-icon-circle.on',
	'.tile-icon-circle.tile-capsule-icon.active',
	'button.tile-icon-circle.tile-capsule-icon.active',
	'button.shell-seg-btn.on',
	'.shell-segmented-elastic button.shell-seg-btn.on',
	'.shell-pill-slot.active > button.shell-pill',
	'button.shell-pill.active',
	'button.shell-pill-compact.active',
	'button.kit-seg-btn.active',
	'button.kit-button.active',
	'button.m3-nav-item.active'
] as const;

const INVERT_CONTENT_SUFFIXES = [
	'label',
	'.mat-icon',
	'.tile-title',
	'.tile-subtitle',
	'.tile-value',
	'.tile-chevron',
	'.m3-nav-title',
	'.m3-nav-sub'
] as const;

const HOVER_INVERT_BASE_SELECTORS = [
	'button.tile',
	'button.shell-btn',
	'button.shell-icon-btn',
	'button.shell-chip',
	'button.shell-seg-btn',
	'button.shell-pill',
	'menubutton.shell-pill > button',
	'button.shell-pill-compact',
	'button.m3-nav-item',
	'button.kit-button',
	'button.kit-seg-btn'
] as const;

const MORPH_TRANSITION_SELECTORS = [
	'button.tile',
	'.tile-icon-circle',
	'button.tile-icon-circle',
	'.tile-icon-circle.tile-capsule-icon',
	'button.tile-icon-circle.tile-capsule-icon',
	'button.shell-btn',
	'button.shell-icon-btn',
	'button.shell-chip',
	'button.shell-seg-btn',
	'button.shell-pill',
	'menubutton.shell-pill > button',
	'button.m3-nav-item',
	'button.kit-button',
	'button.kit-seg-btn'
] as const;

const MORPH_REST_PILL_SELECTORS = [
	'button.tile',
	'button.shell-btn',
	'button.shell-chip',
	'button.m3-nav-item',
	'button.kit-button'
] as const;

const MORPH_REST_CIRCLE_SELECTORS = [
	'.tile-icon-circle',
	'button.tile-icon-circle',
	'button.shell-icon-btn'
] as const;

const MORPH_ACTIVE_SQUIRCLE_SELECTORS = [
	'button.tile.active',
	'button.tile.active-tint',
	'button.shell-chip.on',
	'button.shell-seg-btn.on',
	'button.m3-nav-item.active',
	'button.kit-button.active',
	'button.kit-seg-btn.active'
] as const;

const MORPH_ACTIVE_SMALL_SELECTORS = [
	'.tile-icon-circle.on',
	'button.tile-icon-circle.on',
	'.tile-icon-circle.tile-capsule-icon.active',
	'button.tile-icon-circle.tile-capsule-icon.active',
	'button.shell-icon-btn.on'
] as const;

const MORPH_PRESS_SELECTORS = [
	'button.tile:active',
	'button.tile.active:active',
	'button.tile.active-tint:active',
	'.tile-icon-circle:active',
	'button.tile-icon-circle:active',
	'.tile-icon-circle.on:active',
	'button.tile-icon-circle.on:active',
	'button.shell-btn:active',
	'button.shell-icon-btn:active',
	'button.shell-icon-btn.on:active',
	'button.shell-chip:active',
	'button.shell-chip.on:active',
	'button.shell-seg-btn:active',
	'button.shell-seg-btn.on:active',
	'button.shell-pill:active',
	'menubutton.shell-pill > button:active',
	'button.m3-nav-item:active',
	'button.m3-nav-item.active:active',
	'button.kit-button:active',
	'button.kit-button.active:active',
	'button.kit-seg-btn:active',
	'button.kit-seg-btn.active:active'
] as const;

const MORPH_PRESS_SMALL_SELECTORS = [
	'.tile-icon-circle:active',
	'button.tile-icon-circle:active',
	'.tile-icon-circle.on:active',
	'button.tile-icon-circle.on:active',
	'.tile-icon-circle.tile-capsule-icon:active',
	'button.tile-icon-circle.tile-capsule-icon:active',
	'.tile-icon-circle.tile-capsule-icon.active:active',
	'button.tile-icon-circle.tile-capsule-icon.active:active',
	'button.shell-icon-btn:active',
	'button.shell-icon-btn.on:active'
] as const;

function expandContentSelectors(selectors: readonly string[]): string[] {
	return selectors.flatMap((sel) => INVERT_CONTENT_SUFFIXES.map((suffix) => `${sel} ${suffix}`));
}

function pushInvertedStateRules(lines: string[], selectors: readonly string[], badgeSelector: string): void {
	const contentSelectors = expandContentSelectors(selectors);
	lines.push(
		`${selectors.join(',\n')} {`,
		`\tbackground-color: var(--shell-primary);`,
		`\tborder-color: var(--shell-primary);`,
		`\tcolor: var(--shell-on-primary);`,
		`}`,
		`${contentSelectors.join(',\n')} {`,
		`\tcolor: var(--shell-on-primary);`,
		`}`,
		`${badgeSelector} {`,
		`\tbackground-color: transparent;`,
		`\tborder-color: var(--shell-on-primary);`,
		`\tcolor: var(--shell-on-primary);`,
		`}`
	);
}

export interface CompiledThemeManifestLayers {
	readonly varsCss: string;
	readonly structureCss: string;
}

/**
 * Compiles `theme.json` axes + active polarity palette into two independent GTK4 CSS layers:
 * - `varsCss`: ~2KB `@define-color` + `:root` token block (fast-swapped on palette/accent/mode changes)
 * - `structureCss`: selector rules (elevation, morphing, micro-grid, icon axes), unchanged across colors
 */
export function compileThemeManifestLayers(
	axes: ResolvedThemeAxes,
	pal: Required<
		Pick<
			ThemePaletteColors,
			| 'bg'
			| 'surface'
			| 'card'
			| 'fg'
			| 'muted'
			| 'primary'
			| 'onPrimary'
			| 'primaryContainer'
			| 'secondary'
			| 'border'
			| 'error'
			| 'warning'
			| 'info'
		>
	> & { success?: string },
	hasCustomCss: boolean
): CompiledThemeManifestLayers {
	const r = axes.shape.radius;
	const sharp = axes.shape.corner === 'sharp';
	const rCard = sharp ? 0 : r;
	const rPop = sharp ? 0 : axes.shape.corner === 'crisp' ? Math.min(4, r) : Math.min(28, r + 4);
	const rPill = sharp ? 0 : axes.shape.corner === 'crisp' ? Math.min(6, r) : Math.max(8, r - 2);
	const rCtrl = sharp ? 0 : Math.max(2, r - 4);
	const rChip = sharp ? 0 : axes.shape.corner === 'crisp' ? Math.min(4, r) : 999;

	// Perceptual OKLCH surface elevation steps (auto-adapts direction for dark vs light bg)
	const bgIsLight = relativeLuminance(pal.bg) > 0.45;
	const successColor = pal.success || (bgIsLight ? '#15803d' : '#4ade80');
	const dir = bgIsLight ? -1 : 1;
	const surf1 = stepSurface(pal.surface, dir * 0.03);
	const surf2 = stepSurface(pal.surface, dir * 0.06);
	const surf3 = stepSurface(pal.surface, dir * 0.09);
	const onPrimarySolved = pal.onPrimary || solveReadableOnColor(pal.primary);
	const onContainerSolved = solveReadableOnColor(pal.primaryContainer);

	// Motion curves & durations from motion.feel + motion.scale
	const easeStandard =
		axes.motion.feel === 'instant'
			? 'linear'
			: axes.motion.feel === 'snappy'
				? 'cubic-bezier(0.2, 0, 0, 1)'
				: axes.motion.feel === 'bouncy'
					? 'cubic-bezier(0.34, 1.45, 0.64, 1)'
					: 'cubic-bezier(0.22, 1, 0.36, 1)';
	const durScale = axes.motion.feel === 'instant' || axes.motion.reduceMotion ? 0 : axes.motion.scale;

	// Modular typography scale
	const sz = axes.typography.size;
	const ratio = axes.typography.scaleRatio;
	const textXs = Math.max(10, Math.round(sz / ratio));
	const textSm = Math.max(11, Math.round(sz * 0.92));
	const textMd = Math.round(sz);
	const textLg = Math.round(sz * ratio);
	const textXl = Math.round(sz * ratio * ratio);

	// Icon font family + variation settings
	const iconFontName =
		axes.icons.family === 'sharp'
			? 'Material Symbols Sharp'
			: axes.icons.family === 'outlined'
				? 'Material Symbols Outlined'
				: 'Material Symbols Rounded';
	const baseFill = axes.icons.fill === 'filled' ? 1 : 0;
	const activeFill = axes.icons.fill === 'outlined' ? 0 : 1;

	// Elevation model & surface texture
	const isGlass = axes.material.finish === 'glass' && !axes.material.opaque;
	const isOffsetElevation = axes.chrome.elevation === 'offset';
	const isHairlineElevation = axes.chrome.elevation === 'hairline';
	const hardShadowColor = bgIsLight ? '#111114' : '#2a2a34';
	const shadowPop =
		isGlass
			? 'none'
			: isOffsetElevation
				? `4px 4px 0px ${hardShadowColor}`
				: axes.chrome.elevation === 'shadow'
					? '0 10px 28px rgba(0, 0, 0, 0.28)'
					: axes.chrome.elevation === 'glass-rim'
						? '0 12px 32px rgba(0, 0, 0, 0.32)'
						: 'none';
	const shadowBar =
		isGlass
			? 'none'
			: isOffsetElevation
				? `0px 2px 0px ${hardShadowColor}`
				: axes.chrome.elevation === 'shadow'
					? '0 4px 14px rgba(0, 0, 0, 0.2)'
					: 'none';
	const hasMicroGrid = axes.material.texture.kind === 'micro-grid';
	const gridSize = Math.max(6, Math.round(axes.material.texture.size));
	const gridAlpha = clamp(axes.material.texture.opacity, 0.01, 0.3);
	const effectiveGridAlpha = Number(clamp(bgIsLight ? gridAlpha : gridAlpha * 0.6, 0.01, 0.25).toFixed(3));
	const gridLine = bgIsLight
		? `rgba(17, 17, 20, ${effectiveGridAlpha})`
		: `rgba(244, 244, 240, ${effectiveGridAlpha})`;
	const microGridBg = `linear-gradient(to right, ${gridLine} 1px, transparent 1px), linear-gradient(to bottom, ${gridLine} 1px, transparent 1px)`;

	const lines: string[] = [
		`/* Compiled from theme.json (10-axis universal design grammar + OKLCH tonal ramp) */`,
		`@define-color accent_color ${pal.secondary};`,
		`@define-color accent_bg_color ${pal.primary};`,
		`@define-color accent_fg_color ${onPrimarySolved};`,
		`@define-color shell_primary ${pal.primary};`,
		`@define-color shell_secondary ${pal.secondary};`,
		`@define-color shell_primary_container ${pal.primaryContainer};`,
		`@define-color window_bg_color ${pal.bg};`,
		`@define-color window_fg_color ${pal.fg};`,
		`@define-color view_bg_color ${pal.bg};`,
		`@define-color view_fg_color ${pal.fg};`,
		`@define-color card_bg_color ${pal.card};`,
		`@define-color card_fg_color ${pal.fg};`,
		`@define-color popover_bg_color ${pal.surface};`,
		`@define-color popover_fg_color ${pal.fg};`,
		`@define-color warning_color ${pal.warning};`,
		`@define-color shell_warning ${pal.warning};`,
		`@define-color error_color ${pal.error};`,
		`@define-color shell_error ${pal.error};`,
		`@define-color success_color ${successColor};`,
		`@define-color shell_success ${successColor};`,
		`:root {`,
		`\t--sauce-material-opacity: ${axes.material.opacity};`,
		`\t--sauce-material-tint-alpha: ${axes.material.tintAlpha};`,
		`\t--sauce-optics-refraction: ${axes.material.optics.refraction};`,
		`\t--sauce-optics-dispersion: ${axes.material.optics.dispersion};`,
		`\t--sauce-merge-travel-radius: ${axes.material.optics.merge.travelRadius}px;`,
		`\t--sauce-press-scale: ${axes.motion.press.scale};`,
		`\t--sauce-press-neighbor-shove: ${axes.motion.press.neighborShove ? 1 : 0};`,
		`\t--sauce-press-release-threshold: ${axes.motion.press.releaseThreshold};`,
		`\t--sauce-expand-stagger-ms: ${axes.motion.expand.staggerMs}ms;`,
		`\t--sauce-expand-content-fade: ${axes.motion.expand.contentFadeFraction};`,
		`\t--sauce-expand-shrink-start: ${axes.motion.expand.shrinkStart};`,
		`\t--sauce-expand-widen-start: ${axes.motion.expand.widenStart};`,
		`\t--sauce-material-sheen: ${axes.material.sheen};`,
		`\t--sauce-material-glow: ${axes.material.glow};`,
		`\t--sauce-stroke-width: ${axes.stroke.width}px;`,
		`\t--sauce-indicator-thickness: ${axes.indicator.thickness}px;`,
		`\t--sauce-density-gap: ${axes.density.gap}px;`,
		`\t--sauce-density-pad: ${axes.density.pad}px;`,
		`\t--shell-surface-1: ${surf1};`,
		`\t--shell-surface-2: ${surf2};`,
		`\t--shell-surface-3: ${surf3};`,
		`\t--shell-on-primary-container: ${onContainerSolved};`,
		`\t--shell-ease-standard: ${easeStandard};`,
		`\t--shell-ease-enter: ${durScale <= 0 ? 'linear' : 'cubic-bezier(0.16, 1, 0.3, 1)'};`,
		`\t--shell-ease-exit: ${durScale <= 0 ? 'linear' : 'cubic-bezier(0.4, 0, 1, 1)'};`,
		`\t--shell-ease-spring: ${durScale <= 0 ? 'linear' : 'cubic-bezier(0.22, 1.35, 0.36, 1)'};`,
		`\t--shell-ease-soft: ${durScale <= 0 ? 'linear' : 'cubic-bezier(0.22, 1, 0.36, 1)'};`,
		`\t--shell-ease-corner: ${durScale <= 0 ? 'linear' : 'cubic-bezier(0.2, 0.9, 0.3, 1)'};`,
		`\t--shell-dur-fade-in: calc(185ms * var(--shell-anim-scale));`,
		`\t--shell-dur-fade-out: calc(175ms * var(--shell-anim-scale));`,
		`\t--shell-dur-loop: calc(850ms * var(--shell-anim-scale));`,
		`\t--shell-motion-micro: var(--shell-dur-micro) var(--shell-ease-standard);`,
		`\t--shell-motion-standard: var(--shell-dur-fast) var(--shell-ease-standard);`,
		`\t--shell-motion-emphasized: var(--shell-dur-med) var(--shell-ease-enter);`,
		`\t--shell-anim-scale: ${durScale};`,
		`\t--shell-dur-micro: calc(90ms * var(--shell-anim-scale));`,
		`\t--shell-dur-fast: calc(120ms * var(--shell-anim-scale));`,
		`\t--shell-dur-med: calc(200ms * var(--shell-anim-scale));`,
		`\t--shell-dur-slow: calc(320ms * var(--shell-anim-scale));`,
		`\t--shell-dur-exit: calc(150ms * var(--shell-anim-scale));`,
		`\t--shell-text-xs: ${textXs}px;`,
		`\t--shell-text-sm: ${textSm}px;`,
		`\t--shell-text-md: ${textMd}px;`,
		`\t--shell-text-lg: ${textLg}px;`,
		`\t--shell-text-xl: ${textXl}px;`,
		`\t--shell-pad-sm: ${Math.max(4, Math.round(axes.density.pad * 0.55))}px;`,
		`\t--shell-pad-md: ${axes.density.pad}px;`,
		`\t--shell-pad-lg: ${Math.round(axes.density.pad * 1.3)}px;`,
		`\t--shell-gap-sm: ${Math.max(2, Math.round(axes.density.gap * 0.65))}px;`,
		`\t--shell-gap-md: ${axes.density.gap}px;`,
		`\t--shell-gap-lg: ${Math.round(axes.density.gap * 1.5)}px;`
	];

	// Always emit shape/radius & font tokens from active axes so Mix & Match works even when theme.css exists
	lines.push(
		`\t--shell-font: "${axes.typography.sans}", "Adwaita Sans", sans-serif;`,
		`\t--shell-font-mono: "${axes.typography.mono}", monospace;`,
		`\t--shell-mono-font: "${axes.typography.mono}", monospace;`,
		`\t--shell-font-size: ${sz}px;`,
		`\t--shell-radius: ${rCard}px;`,
		`\t--shell-radius-xs: ${sharp ? 0 : Math.min(6, rCtrl)}px;`,
		`\t--shell-radius-sm: ${rCtrl}px;`,
		`\t--shell-radius-md: ${rCard}px;`,
		`\t--shell-radius-card: ${rCard}px;`,
		`\t--shell-radius-popover: ${rPop}px;`,
		`\t--shell-radius-modal: ${rPop}px;`,
		`\t--shell-radius-bar: ${axes.chrome.topology === 'attached' ? 0 : axes.shape.corner === 'stadium' ? rPill : Math.min(13, rPill)}px;`,
		`\t--shell-radius-pill: ${rPill}px;`,
		`\t--shell-radius-control: ${rCtrl}px;`,
		`\t--shell-radius-chip: ${rChip}px;`,
		`\t--shell-radius-icon: ${rChip}px;`,
		`\t--shell-radius-track: ${axes.shape.cap === 'butt' || sharp ? 0 : axes.shape.cap === 'square' || axes.shape.corner === 'crisp' ? Math.min(2, rCtrl) : 999}px;`,
		`\t--shell-shadow-bar: ${shadowBar};`,
		`\t--shell-shadow-popover: ${shadowPop};`,
		`\t--shell-shadow-modal: ${shadowPop};`
	);

	// When a theme has NO custom `theme.css`, emit the full `:root` surface/palette tokens directly!
	if (!hasCustomCss) {
		const surfBg = axes.material.opaque
			? pal.surface
			: isGlass
				? 'transparent'
				: `color-mix(in srgb, ${pal.surface} ${Math.round(axes.material.opacity * 100)}%, transparent)`;
		const popBg = axes.material.opaque
			? pal.surface
			: isGlass
				? 'transparent'
				: `color-mix(in srgb, ${pal.surface} ${Math.min(96, Math.round((axes.material.opacity + 0.14) * 100))}%, transparent)`;
		const modalBg = axes.material.opaque
			? pal.surface
			: isGlass
				? 'transparent'
				: popBg;
		const cardBg = axes.material.opaque
			? pal.card
			: isGlass
				? bgIsLight
					? 'rgba(255, 255, 255, 0.44)'
					: 'rgba(255, 255, 255, 0.055)'
				: `color-mix(in srgb, ${pal.card} ${Math.min(92, Math.round((axes.material.opacity + 0.08) * 100))}%, transparent)`;
		const cardHover =
			isGlass
				? bgIsLight
					? 'rgba(255, 255, 255, 0.68)'
					: 'rgba(255, 255, 255, 0.11)'
				: '';
		const tileSheen =
			isGlass
				? bgIsLight
					? 'linear-gradient(180deg, rgba(255, 255, 255, 0.72) 0%, rgba(255, 255, 255, 0.46) 55%, rgba(255, 255, 255, 0.58) 100%)'
					: 'linear-gradient(180deg, rgba(255, 255, 255, 0.07) 0%, rgba(255, 255, 255, 0.015) 55%, rgba(255, 255, 255, 0.035) 100%)'
				: 'none';
		const borderColor =
			isGlass
				? bgIsLight
					? 'rgba(0, 0, 0, 0.09)'
					: 'rgba(255, 255, 255, 0.11)'
				: axes.stroke.emphasis === 'bold'
					? pal.border
					: `color-mix(in srgb, ${pal.border} 55%, transparent)`;
		const borderStrong =
			isGlass
				? bgIsLight
					? 'rgba(255, 255, 255, 0.55)'
					: 'rgba(255, 255, 255, 0.14)'
				: pal.border;
		const winBg = axes.material.opaque
			? pal.bg
			: isGlass
				? `color-mix(in srgb, ${pal.bg} ${Math.min(60, Math.round((axes.material.opacity + 0.22) * 100))}%, transparent)`
				: `color-mix(in srgb, ${pal.bg} ${Math.min(90, Math.round((axes.material.opacity + 0.12) * 100))}%, transparent)`;
		const sidebarBg = axes.material.opaque
			? pal.surface
			: `color-mix(in srgb, ${pal.surface} ${Math.min(86, Math.round((axes.material.opacity + 0.04) * 100))}%, transparent)`;
		const wellBg = axes.material.opaque
			? pal.bg
			: `color-mix(in srgb, ${pal.bg} ${Math.min(72, Math.max(20, Math.round((axes.material.opacity - 0.08) * 100)))}%, transparent)`;

		const tintBase = bgIsLight ? '0, 0, 0' : '255, 255, 255';
		const rimAlpha = Number((axes.material.sheen * (bgIsLight ? 0.45 : 0.24)).toFixed(3));
		const rimStrongAlpha = Number((axes.material.sheen * (bgIsLight ? 0.65 : 0.36)).toFixed(3));
		const rimHighlight = isOffsetElevation
			? `2px 2px 0px ${hardShadowColor}`
			: axes.material.sheen <= 0.05
				? 'none'
				: isGlass
					? bgIsLight
						? 'inset 0 1px 0 rgba(255, 255, 255, 0.85), inset 0 -1px 0 rgba(0, 0, 0, 0.06)'
						: 'inset 0 1px 0 rgba(255, 255, 255, 0.30), inset 0 -1px 0 rgba(255, 255, 255, 0.07)'
					: `inset 0 1px 0 rgba(255, 255, 255, ${rimAlpha})`;
		const rimHighlightStrong = isOffsetElevation
			? `2px 2px 0px ${hardShadowColor}`
			: axes.material.sheen > 0.05
				? `inset 0 1px 0 rgba(255, 255, 255, ${rimStrongAlpha})`
				: 'none';

		lines.push(
			`\t--shell-bg: ${pal.bg};`,
			`\t--shell-surface: ${pal.surface};`,
			`\t--shell-surface-solid: ${pal.surface};`,
			`\t--shell-surface-elevated: ${surf2};`,
			`\t--shell-surface-container: ${surf1};`,
			`\t--shell-surface-high: ${surf2};`,
			`\t--shell-surface-variant: ${pal.card};`,
			`\t--shell-surface-card: ${cardBg};`,
			`\t--shell-surface-hover: ${surf1};`,
			`\t--shell-surface-popover: ${popBg};`,
			`\t--shell-glass-bar: ${surfBg};`,
			`\t--shell-glass-popover: ${popBg};`,
			`\t--shell-glass-modal: ${modalBg};`,
			`\t--shell-glass-border: ${isGlass ? 'transparent' : borderStrong};`,
			`\t--shell-window-bg: ${winBg};`,
			`\t--shell-sidebar-bg: ${sidebarBg};`,
			`\t--shell-card-bg: ${cardBg};`,
			...(cardHover ? [`\t--shell-card-hover: ${cardHover};`] : []),
			`\t--shell-tile-sheen: ${tileSheen};`,
			`\t--shell-well-bg: ${wellBg};`,
			`\t--shell-trough-bg: color-mix(in srgb, ${pal.fg} 14%, transparent);`,
			`\t--shell-pill-bg: color-mix(in srgb, ${pal.fg} 7%, transparent);`,
			`\t--shell-pill-hover-bg: color-mix(in srgb, ${pal.fg} 12%, transparent);`,
			`\t--shell-pill-active-bg: color-mix(in srgb, ${pal.primary} 24%, ${pal.surface});`,
			`\t--shell-tint-1: rgba(${tintBase}, 0.05);`,
			`\t--shell-tint-2: rgba(${tintBase}, 0.09);`,
			`\t--shell-tint-3: rgba(${tintBase}, 0.14);`,
			`\t--shell-tint-4: rgba(${tintBase}, 0.2);`,
			`\t--shell-tint-5: color-mix(in srgb, ${pal.fg} 72%, transparent);`,
			`\t--shell-rim-highlight: ${rimHighlight};`,
			`\t--shell-rim-highlight-strong: ${rimHighlightStrong};`,
			`\t--shell-fg: ${pal.fg};`,
			`\t--shell-fg-muted: ${pal.muted};`,
			`\t--shell-fg-subtle: color-mix(in srgb, ${pal.fg} 68%, transparent);`,
			`\t--shell-primary: ${pal.primary};`,
			`\t--shell-on-primary: ${onPrimarySolved};`,
			`\t--shell-primary-container: ${pal.primaryContainer};`,
			`\t--shell-secondary: ${pal.secondary};`,
			`\t--shell-border: ${borderColor};`,
			`\t--shell-border-strong: ${borderStrong};`,
			`\t--shell-outline: ${borderStrong};`,
			`\t--shell-focus-ring: ${pal.primary};`,
			hasMicroGrid
				? `\t--shell-glass-sheen: ${microGridBg};`
				: axes.material.sheen <= 0.01 || isGlass
					? `\t--shell-glass-sheen: none;`
					: '',
			hasMicroGrid
				? `\t--shell-modal-sheen: ${microGridBg};`
				: axes.material.sheen <= 0.01 || isGlass
					? `\t--shell-modal-sheen: none;`
					: '',
			axes.material.sheen <= 0.01 ? `\t--shell-control-sheen: none;` : ''
		);
	}

	// Always emit semantic status tokens from theme.json palette (even when theme has custom CSS)
	lines.push(
		`\t--shell-error: ${pal.error};`,
		`\t--shell-danger: ${pal.error};`,
		`\t--shell-danger-bg: color-mix(in srgb, ${pal.error} 18%, transparent);`,
		`\t--shell-warn: ${pal.warning};`,
		`\t--shell-warning: ${pal.warning};`,
		`\t--shell-warn-bg: color-mix(in srgb, ${pal.warning} 18%, transparent);`,
		`\t--shell-success: ${successColor};`,
		`\t--shell-good: ${successColor};`,
		`\t--shell-success-bg: color-mix(in srgb, ${successColor} 18%, transparent);`,
		`\t--shell-info: ${pal.info};`,
		`\t--shell-info-bg: color-mix(in srgb, ${pal.info} 18%, transparent);`
	);

	lines.push(`}`);

	const varsCss = lines.filter(Boolean).join('\n') + '\n';
	const ruleLines: string[] = [];

	// Iconography axis: drives MatIcon family, variable weight, and fill state globally across all modules
	ruleLines.push(
		`.mat-icon {`,
		`\tfont-family: "${iconFontName}", "Material Symbols Rounded", "Material Symbols Outlined", sans-serif;`,
		`\tfont-variation-settings: "FILL" ${baseFill}, "wght" ${axes.icons.weight}, "GRAD" 0, "opsz" 24;`,
		`}`,
		`.mat-icon.filled {`,
		`\tfont-variation-settings: "FILL" ${activeFill}, "wght" ${axes.icons.weight}, "GRAD" 0, "opsz" 24;`,
		`}`,
		// Generic cross-module surface & control contracts (see `SHELL_CONTRACT_CSS`)
		SHELL_CONTRACT_CSS
	);

	// Semantic palette tone classes on active badges & resting controls (zero theme hardcoding)
	const semanticTones: ReadonlyArray<readonly [string, string]> = [
		['info', 'var(--shell-info)'],
		['secondary', 'var(--shell-secondary)'],
		['success', 'var(--shell-success)'],
		['warning', 'var(--shell-warning)'],
		['danger', 'var(--shell-danger)']
	];
	for (const [toneName, cssVar] of semanticTones) {
		const selectors = [
			`.tile-icon-circle.on.tone-${toneName} .mat-icon`,
			`button.tile-icon-circle.on.tone-${toneName} .mat-icon`,
			`.tile-capsule-slider-host .tile-icon-circle.tone-${toneName} .mat-icon`,
			`.tile-capsule-slider-host button.tile-icon-circle.tone-${toneName} .mat-icon`,
			`button.tile.tone-${toneName}.active .mat-icon`
		];
		if (axes.emphasis.semanticIcons === 'always') {
			selectors.push(
				`button.tile.tone-${toneName} .mat-icon`,
				`button.tile.tone-${toneName}:not(.active-tint):not(.active) .mat-icon`
			);
		}
		ruleLines.push(
			`${selectors.join(',\n')} {`,
			`\tcolor: ${cssVar};`,
			`}`
		);
	}

	// SegmentedControl active tab text contrast when emphasis is underline / border / left-bar (not filled pill)
	if (axes.emphasis.active === 'underline' || axes.emphasis.active === 'border' || axes.emphasis.active === 'left-bar') {
		ruleLines.push(
			`.shell-segmented-elastic button.shell-seg-btn.on,`,
			`.shell-segmented-elastic button.shell-seg-btn.on label,`,
			`.shell-segmented-elastic button.shell-seg-btn.on .mat-icon {`,
			`\tcolor: var(--shell-fg);`,
			`}`
		);
	}
	if (axes.emphasis.active === 'underline') {
		ruleLines.push(
			`button.tile.active {`,
			`\tborder-bottom: 2px solid var(--shell-primary);`,
			`}`
		);
	}

	// 14px / configurable micro-grid drafting surface texture
	if (hasMicroGrid) {
		const gridSelectors = [
			...EXTRA_GRID_SURFACE_SELECTORS,
			...CARD_SURFACE_SELECTORS,
			...POPOVER_MODAL_SELECTORS
		];
		ruleLines.push(
			`${gridSelectors.join(',\n')} {`,
			`\tbackground-image: ${microGridBg};`,
			`\tbackground-size: ${gridSize}px ${gridSize}px;`,
			`\tbackground-repeat: repeat;`,
			`}`,
			`.shell-card.well {`,
			`\tbackground-image: none;`,
			`\tbox-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.25);`,
			`}`
		);
	}

	// Hard zero-blur offset shadows, bold borders, and mechanical keycap press
	if (isOffsetElevation) {
		const borderedSelectors = [
			...POPOVER_MODAL_SELECTORS,
			...CARD_SURFACE_SELECTORS,
			...RAISED_CONTROL_SELECTORS
		];
		const cardAndControlSelectors = [...CARD_SURFACE_SELECTORS, ...RAISED_CONTROL_SELECTORS];
		ruleLines.push(
			`${borderedSelectors.join(',\n')} {`,
			`\tborder-width: var(--sauce-stroke-width, 2px);`,
			`}`,
			`${POPOVER_MODAL_SELECTORS.join(',\n')} {`,
			`\tbox-shadow: var(--shell-shadow-popover);`,
			`}`,
			`${cardAndControlSelectors.join(',\n')} {`,
			`\tbox-shadow: var(--shell-rim-highlight);`,
			`}`,
			`.shell-surface-chrome {`,
			`\tbackground-color: var(--shell-surface-popover);`,
			`\tborder: var(--sauce-stroke-width, 2px) solid var(--shell-border-strong);`,
			`\tborder-radius: var(--shell-radius-popover);`,
			`\tbox-shadow: var(--shell-shadow-popover);`,
			`}`,
			`${KEYCAP_PRESS_SELECTORS.join(',\n')} {`,
			`\tbox-shadow: none;`,
			`}`
		);
	}

	// Architectural hairline monochrome surfaces + pure inverted hover states
	if (isHairlineElevation) {
		const hairlineCards = [...CARD_SURFACE_SELECTORS, '.tile', 'button.tile'];
		const hairlineFrames = [...POPOVER_MODAL_SELECTORS, '.shell-surface-chrome'];
		const hoverSelectors = HOVER_INVERT_BASE_SELECTORS.map((sel) => `${sel}:hover`);
		ruleLines.push(
			`${hairlineFrames.join(',\n')} {`,
			`\tbackground-color: var(--shell-surface-popover);`,
			`\tborder: 1px solid var(--shell-border-strong);`,
			`\tborder-radius: var(--shell-radius-popover);`,
			`\tbox-shadow: none;`,
			`}`,
			`${hairlineCards.join(',\n')} {`,
			`\tbackground-color: var(--shell-card-bg);`,
			`\tborder: 1px solid var(--shell-border);`,
			`\tborder-radius: 0px;`,
			`\tbox-shadow: none;`,
			`}`
		);
		pushInvertedStateRules(ruleLines, hoverSelectors, 'button.m3-nav-item:hover .m3-cat-badge');
	}

	// Hard-inverted Signal Orange active states
	if (axes.emphasis.active === 'invert') {
		pushInvertedStateRules(ruleLines, INVERT_ACTIVE_SELECTORS, 'button.m3-nav-item.active .m3-cat-badge');
	}

	// Material 3 Expressive shape-morphing using bounded pixel radii (smooth 4-corner animation, zero clipping)
	if (axes.shape.morph && !sharp) {
		const cornerDur = `var(--shell-dur-med) var(--shell-ease-corner)`;
		ruleLines.push(
			`${MORPH_TRANSITION_SELECTORS.join(',\n')} {`,
			`\ttransition: border-top-left-radius ${cornerDur}, border-top-right-radius ${cornerDur}, border-bottom-right-radius ${cornerDur}, border-bottom-left-radius ${cornerDur}, transform var(--shell-dur-fast) var(--shell-ease-standard), background-color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease;`,
			`}`,
			`${MORPH_REST_PILL_SELECTORS.join(',\n')} {`,
			`\tborder-radius: 28px;`,
			`}`,
			`${MORPH_REST_CIRCLE_SELECTORS.join(',\n')} {`,
			`\tborder-radius: 20px;`,
			`}`,
			`${MORPH_ACTIVE_SQUIRCLE_SELECTORS.join(',\n')} {`,
			`\tborder-radius: 15px;`,
			`}`,
			`${MORPH_ACTIVE_SMALL_SELECTORS.join(',\n')} {`,
			`\tborder-radius: 11px;`,
			`}`,
			`${MORPH_PRESS_SELECTORS.join(',\n')} {`,
			`\tborder-radius: 11px;`,
			`}`,
			`${MORPH_PRESS_SMALL_SELECTORS.join(',\n')} {`,
			`\tborder-radius: 9px;`,
			`}`
		);
	}

	// Square LED indicators & 0px corners on indicator dots/switches when shape.corner is 'sharp'
	if (sharp) {
		ruleLines.push(
			`.shell-indicator-dot,`,
			`.shell-badge,`,
			`popover.shell-popover switch,`,
			`.shell-card switch,`,
			`popover.shell-popover switch > slider,`,
			`.shell-card switch > slider,`,
			`window.shell-settings-window switch,`,
			`window.shell-settings-window switch slider {`,
			`\tborder-radius: 0px;`,
			`\tbox-shadow: none;`,
			`}`,
			`.shell-indicator-dot {`,
			`\tmin-width: 6px;`,
			`\tmin-height: 6px;`,
			`}`,
			`.shell-indicator-dot.focused {`,
			`\tbackground-color: var(--shell-primary);`,
			`\tbox-shadow: none;`,
			`}`
		);
	}

	// Instant-motion themes: kill all CSS transitions & animations cleanly
	if (axes.motion.feel === 'instant' || axes.motion.reduceMotion || axes.motion.scale <= 0) {
		ruleLines.push(
			`* {`,
			`\ttransition: none;`,
			`\tanimation-duration: 0ms;`,
			`}`
		);
	}

	// Settings chromatic category badges: only colorful on themes with `emphasis.chromaticBadges: true`!
	if (!axes.emphasis.chromaticBadges) {
		ruleLines.push(
			`.m3-cat-badge,`,
			`.m3-cat-badge-lg {`,
			`\tborder-radius: var(--shell-radius-control);`,
			`}`,
			`.m3-cat-blue,`,
			`.m3-cat-violet,`,
			`.m3-cat-teal,`,
			`.m3-cat-amber,`,
			`.m3-cat-green,`,
			`.m3-cat-indigo {`,
			`\tbackground-color: var(--shell-surface-card);`,
			`\tborder-color: var(--shell-border);`,
			`\tcolor: var(--shell-fg-muted);`,
			`}`
		);
	}

	const filteredRules = ruleLines.filter(Boolean);
	const structureCss =
		filteredRules.length > 0
			? `/* Compiled structural rules from theme.json */\n${filteredRules.join('\n')}\n`
			: '';

	return { varsCss, structureCss };
}

/**
 * Compiles `theme.json` axes + active polarity palette into a single combined GTK4 CSS string.
 */
export function compileThemeManifestCss(
	axes: ResolvedThemeAxes,
	pal: Parameters<typeof compileThemeManifestLayers>[1],
	hasCustomCss: boolean
): string {
	const { varsCss, structureCss } = compileThemeManifestLayers(axes, pal, hasCustomCss);
	return structureCss ? `${varsCss}${structureCss}` : varsCss;
}

export function deepMergeManifest(base: ThemeManifest, patch: Partial<ThemeManifest>): ThemeManifest {
	const mergeObj = <T extends Record<string, any>>(a?: T, b?: T): T | undefined => {
		if (!a && !b) return undefined;
		return { ...(a ?? {}), ...(b ?? {}) } as T;
	};
	return {
		...base,
		...patch,
		inherit: mergeObj(base.inherit, patch.inherit),
		material: mergeObj(base.material, patch.material)
			? {
					...mergeObj(base.material, patch.material),
					blur: mergeObj(base.material?.blur, patch.material?.blur),
					texture: mergeObj(base.material?.texture, patch.material?.texture),
					optics: mergeObj(base.material?.optics, patch.material?.optics)
						? {
								...mergeObj(base.material?.optics, patch.material?.optics),
								merge: mergeObj(base.material?.optics?.merge, patch.material?.optics?.merge)
							}
						: undefined
				}
			: undefined,
		shape: mergeObj(base.shape, patch.shape),
		stroke: mergeObj(base.stroke, patch.stroke),
		indicator: mergeObj(base.indicator, patch.indicator),
		emphasis: mergeObj(base.emphasis, patch.emphasis),
		density: mergeObj(base.density, patch.density),
		typography: mergeObj(base.typography, patch.typography),
		motion: mergeObj(base.motion, patch.motion)
			? {
					...mergeObj(base.motion, patch.motion),
					press: mergeObj(base.motion?.press, patch.motion?.press),
					expand: mergeObj(base.motion?.expand, patch.motion?.expand)
				}
			: undefined,
		icons: mergeObj(base.icons, patch.icons),
		chrome: mergeObj(base.chrome, patch.chrome),
		wallpaper: mergeObj(base.wallpaper, patch.wallpaper),
		palette: mergeObj(base.palette, patch.palette)
			? {
					dark: mergeObj(base.palette?.dark, patch.palette?.dark),
					light: mergeObj(base.palette?.light, patch.palette?.light)
				}
			: undefined,
		assets: mergeObj(base.assets, patch.assets),
		overrides: mergeObj(base.overrides, patch.overrides)
	};
}
