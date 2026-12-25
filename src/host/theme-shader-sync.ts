/**
 * Generic Theme → Compositor Shader Sync Builder (`src/host/theme-shader-sync.ts`).
 *
 * Pure TypeScript (zero hardcoded theme names or shader assumptions).
 * Reads a theme's optional `materialProgram` block + semantic palette and produces
 * a compositor-ready backdrop shader payload for `sauce-compositor`.
 */

import type { ThemeManifest, ThemePaletteColors } from './theme-compiler.ts';

export interface ThemeShaderUniformValue {
	Float?: number;
	Vec4?: [number, number, number, number];
}

export interface ThemeShaderSyncPayload {
	readonly program: string;
	readonly overlay?: string;
	readonly uniforms: Record<string, ThemeShaderUniformValue>;
	readonly isLight: boolean;
	readonly layout?: {
		readonly border_active_color?: string;
		readonly border_inactive_color?: string;
		readonly focus_ring_active_color?: string;
		readonly focus_ring_inactive_color?: string;
		readonly background_color?: string;
	};
}

function hexToRgba(hex: string | undefined, alpha = 1): [number, number, number, number] {
	if (!hex || typeof hex !== 'string') return [0.12, 0.16, 0.22, alpha];
	const clean = hex.trim().replace(/^#/, '');
	const full =
		clean.length === 3
			? `${clean[0]}${clean[0]}${clean[1]}${clean[1]}${clean[2]}${clean[2]}`
			: clean.slice(0, 6);
	if (full.length !== 6) return [0.12, 0.16, 0.22, alpha];
	const r = Number.parseInt(full.slice(0, 2), 16) / 255;
	const g = Number.parseInt(full.slice(2, 4), 16) / 255;
	const b = Number.parseInt(full.slice(4, 6), 16) / 255;
	if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b)) {
		return [0.12, 0.16, 0.22, alpha];
	}
	return [Number(r.toFixed(4)), Number(g.toFixed(4)), Number(b.toFixed(4)), alpha];
}

function resolveShaderPath(rawPath: string, themeDir?: string): string {
	const trimmed = rawPath.trim();
	if (!trimmed) return '';
	if (trimmed.startsWith('/') || trimmed.startsWith('~/')) return trimmed;
	if (themeDir) {
		const base = themeDir.replace(/\/+$/, '');
		return `${base}/${trimmed.replace(/^\.\//, '')}`;
	}
	return trimmed;
}

/**
 * Builds a generic compositor shader sync payload from any `ThemeManifest` that declares
 * `materialProgram.program`. Returns `null` when the theme uses no custom shader program.
 */
export function buildThemeShaderSyncPayload(
	manifest: ThemeManifest | null | undefined,
	themeDir: string | undefined,
	palette: Partial<ThemePaletteColors> | null | undefined,
	isLight: boolean
): ThemeShaderSyncPayload | null {
	const mp = manifest?.materialProgram;
	if (!mp?.program || typeof mp.program !== 'string') return null;
	const program = resolveShaderPath(mp.program, themeDir);
	if (!program) return null;

	const overlay =
		typeof mp.overlay === 'string' && mp.overlay.trim()
			? resolveShaderPath(mp.overlay, themeDir)
			: undefined;

	const tintHex = palette?.primaryContainer ?? palette?.surface ?? palette?.bg;
	const accentHex = palette?.primary ?? palette?.secondary;
	const uniforms: Record<string, ThemeShaderUniformValue> = {
		light_mode: { Float: isLight ? 1.0 : 0.0 },
		tint: { Vec4: hexToRgba(tintHex, 1.0) },
		accent: { Vec4: hexToRgba(accentHex, 1.0) }
	};

	const rawParams = mp.params ?? {};
	for (const [k, v] of Object.entries(rawParams)) {
		if (typeof v === 'number' && Number.isFinite(v)) {
			uniforms[k] = { Float: v };
		} else if (Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === 'number' && Number.isFinite(n))) {
			uniforms[k] = { Vec4: [v[0], v[1], v[2], v[3]] };
		}
	}

	const layout = {
		...(accentHex ? { border_active_color: accentHex, focus_ring_active_color: accentHex } : {}),
		...(palette?.border
			? { border_inactive_color: palette.border, focus_ring_inactive_color: palette.border }
			: {}),
		...(palette?.bg ? { background_color: palette.bg } : {})
	};

	return {
		program,
		...(overlay ? { overlay } : {}),
		uniforms,
		isLight,
		...(Object.keys(layout).length > 0 ? { layout } : {})
	};
}
