import { paths } from '#sys/desktop';
import { existsSync, listDirSync, readTextSync, writeTextSync } from '#sys/fs';

export type PopupAnimSelection = string;

export interface PopupAnimPresetMeta {
	readonly id: string;
	readonly label: string;
	readonly shortLabel: string;
	readonly description: string;
	readonly openShaderPath?: string;
	readonly closeShaderPath?: string;
}

export interface ThemePopupShaderContext {
	readonly openShaderPath?: string;
	readonly closeShaderPath?: string;
	readonly feel?: string;
	readonly reduceMotion?: boolean;
}

export interface BuildPopupAnimKdlSpec {
	readonly id: string;
	readonly openShaderPath?: string;
	readonly closeShaderPath?: string;
	readonly feel?: string;
	readonly off?: boolean;
}

const BUILTIN_THEME_META: PopupAnimPresetMeta = {
	id: 'theme',
	label: 'Follow Theme',
	shortLabel: 'Theme',
	description: 'Use shader assets and motion feel from the active theme'
};

const BUILTIN_OFF_META: PopupAnimPresetMeta = {
	id: 'off',
	label: '0ms (Off)',
	shortLabel: '0ms',
	description: 'Disable compositor popup animations'
};

function formatPackLabel(id: string): string {
	return id
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
}

function escapeKdlString(value: string): string {
	return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

export function getPopupAnimKdlPath(): string {
	return paths.config('niri', 'shell', 'popup-animations.kdl');
}

/**
 * Dynamically discovers installed popup shader packs (`<id>-popup-open.glsl` / `<id>-popup-close.glsl`)
 * in `shaderDir` without hardcoding any pack names or theme names.
 */
export function discoverPopupShaderPacks(shaderDir?: string): PopupAnimPresetMeta[] {
	const dir = shaderDir ?? paths.config('niri', 'shaders');
	if (!dir || !existsSync(dir)) return [];

	let entries;
	try {
		entries = listDirSync(dir);
	} catch {
		return [];
	}

	const filesByLower = new Map<string, string>();
	const openEntries: Array<{ id: string; fileName: string; path: string }> = [];

	for (const entry of entries) {
		if (!entry || (entry.kind !== 'file' && entry.kind !== 'symlink')) continue;
		filesByLower.set(entry.name.toLowerCase(), entry.path || paths.join(dir, entry.name));
		const m = entry.name.match(/^([a-z0-9_-]+)-popup-open\.glsl$/i);
		if (m?.[1]) {
			const id = m[1].toLowerCase();
			if (id === 'theme' || id === 'off' || id === 'instant') continue;
			openEntries.push({
				id,
				fileName: entry.name,
				path: entry.path || paths.join(dir, entry.name)
			});
		}
	}

	openEntries.sort((a, b) => a.id.localeCompare(b.id));

	const seen = new Set<string>();
	const packs: PopupAnimPresetMeta[] = [];
	for (const item of openEntries) {
		if (seen.has(item.id)) continue;
		seen.add(item.id);
		const closePath = filesByLower.get(`${item.id}-popup-close.glsl`);
		const label = formatPackLabel(item.id);
		packs.push({
			id: item.id,
			label,
			shortLabel: label,
			description: `Discovered shader pack (${item.fileName})`,
			openShaderPath: item.path,
			...(closePath ? { closeShaderPath: closePath } : {})
		});
	}
	return packs;
}

export function listPopupAnimPresets(shaderDir?: string): PopupAnimPresetMeta[] {
	return [BUILTIN_THEME_META, BUILTIN_OFF_META, ...discoverPopupShaderPacks(shaderDir)];
}

export function isValidPopupAnimSelection(val: string, shaderDir?: string): boolean {
	const norm = val.trim().toLowerCase();
	if (!norm) return false;
	if (norm === 'theme' || norm === 'off' || norm === 'instant') return true;
	return discoverPopupShaderPacks(shaderDir).some((p) => p.id === norm);
}

function springParamsForFeel(feel?: string): { openSpring: string; closeSpring: string } {
	switch (feel) {
		case 'bouncy':
			return {
				openSpring: 'spring damping-ratio=0.55 stiffness=360 epsilon=0.0005',
				closeSpring: 'spring damping-ratio=0.85 stiffness=620 epsilon=0.001'
			};
		case 'snappy':
			return {
				openSpring: 'spring damping-ratio=0.95 stiffness=720 epsilon=0.0005',
				closeSpring: 'spring damping-ratio=1.0 stiffness=820 epsilon=0.001'
			};
		case 'smooth':
		default:
			return {
				openSpring: 'spring damping-ratio=0.90 stiffness=580 epsilon=0.0005',
				closeSpring: 'spring damping-ratio=1.0 stiffness=760 epsilon=0.001'
			};
	}
}

export function buildPopupAnimKdl(spec: BuildPopupAnimKdlSpec): string {
	const id = spec.id.trim().toLowerCase() || 'theme';
	const disabled = spec.off || id === 'off' || id === 'instant' || spec.feel === 'instant';

	let body: string;
	if (disabled) {
		body = `    popup-open {
        off
    }

    popup-close {
        off
    }`;
	} else {
		const { openSpring, closeSpring } = springParamsForFeel(spec.feel);
		const openShader = spec.openShaderPath?.trim()
			? `\n        custom-shader path="${escapeKdlString(spec.openShaderPath.trim())}"`
			: '';
		const closeShader = spec.closeShaderPath?.trim()
			? `\n        custom-shader path="${escapeKdlString(spec.closeShaderPath.trim())}"`
			: '';
		body = `    popup-open {
        ${openSpring}${openShader}
    }

    popup-close {
        ${closeSpring}${closeShader}
    }`;
	}

	return `// Managed by Sauce Shell — compositor-level popup-open / popup-close animations.
// preset: ${id}
animations {
${body}
}
`;
}

function stripInlineCommentAndCountBraces(
	rawLine: string,
	depth: number
): { line: string; nextDepth: number } {
	const trimmed = rawLine.trim();
	if (!trimmed || trimmed.startsWith('//')) {
		return { line: '', nextDepth: depth };
	}
	let line = '';
	let inQuote = false;
	for (let i = 0; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (ch === '"' && trimmed[i - 1] !== '\\') {
			inQuote = !inQuote;
		}
		if (!inQuote && ch === '/' && trimmed[i + 1] === '/') {
			break;
		}
		line += ch;
	}
	line = line.trim();
	let nextDepth = depth;
	inQuote = false;
	for (let i = 0; i < line.length; i++) {
		const ch = line[i];
		if (ch === '"' && line[i - 1] !== '\\') {
			inQuote = !inQuote;
		} else if (!inQuote) {
			if (ch === '{') nextDepth++;
			else if (ch === '}') nextDepth = Math.max(0, nextDepth - 1);
		}
	}
	return { line, nextDepth };
}

/**
 * Returns `true` if `kdl` contains top-level `off` or `slowdown` directives directly
 * inside the `animations { ... }` block (depth 1, outside `popup-open`/`popup-close`).
 */
export function hasStrayTopLevelAnimDirectives(kdl: string): boolean {
	let depth = 0;
	for (const rawLine of kdl.split('\n')) {
		const { line, nextDepth } = stripInlineCommentAndCountBraces(rawLine, depth);
		if (depth === 1 && line && /^(?:off|slowdown)(?:\s|;|$)/.test(line)) {
			return true;
		}
		depth = nextDepth;
	}
	return false;
}

function parseSelectionFromKdl(text: string, shaderDir?: string): string {
	const match = text.match(/\/\/\s*preset:\s*([a-z0-9_-]+)/i);
	const raw = match?.[1]?.toLowerCase() ?? '';
	if (raw === 'instant') return 'off';
	if (raw === 'theme' || raw === 'off') return raw;
	if (raw && discoverPopupShaderPacks(shaderDir).some((p) => p.id === raw)) return raw;
	return 'theme';
}

export function readCurrentPopupAnimPreset(shaderDir?: string): string {
	try {
		const path = getPopupAnimKdlPath();
		if (!path || !existsSync(path)) return 'theme';
		return parseSelectionFromKdl(readTextSync(path), shaderDir);
	} catch {
		return 'theme';
	}
}

export function applyPopupAnimSelection(
	selection: string,
	themeCtx?: ThemePopupShaderContext,
	shaderDir?: string
): boolean {
	try {
		const path = getPopupAnimKdlPath();
		if (!path) return false;

		const norm = selection.trim().toLowerCase();
		let spec: BuildPopupAnimKdlSpec;

		if (norm === 'off' || norm === 'instant') {
			spec = { id: 'off', off: true };
		} else if (norm === 'theme') {
			spec = {
				id: 'theme',
				openShaderPath: themeCtx?.openShaderPath,
				closeShaderPath: themeCtx?.closeShaderPath,
				feel: themeCtx?.feel,
				off: Boolean(themeCtx?.reduceMotion || themeCtx?.feel === 'instant')
			};
		} else {
			const pack = discoverPopupShaderPacks(shaderDir).find((p) => p.id === norm);
			if (!pack) return false;
			spec = {
				id: pack.id,
				openShaderPath: pack.openShaderPath,
				closeShaderPath: pack.closeShaderPath,
				feel: themeCtx?.feel
			};
		}

		writeTextSync(path, buildPopupAnimKdl(spec), { mkdir: true, atomic: true });
		return true;
	} catch {
		return false;
	}
}

/**
 * Rewrites `popup-animations.kdl` cleanly if an external patch injected top-level
 * `off` or `slowdown` directives into its `animations` block.
 */
export function sanitizePopupAnimKdl(
	themeCtx?: ThemePopupShaderContext,
	shaderDir?: string
): boolean {
	try {
		const path = getPopupAnimKdlPath();
		if (!path || !existsSync(path)) return false;
		const text = readTextSync(path);
		if (!hasStrayTopLevelAnimDirectives(text)) return false;
		return applyPopupAnimSelection(parseSelectionFromKdl(text, shaderDir), themeCtx, shaderDir);
	} catch {
		return false;
	}
}
