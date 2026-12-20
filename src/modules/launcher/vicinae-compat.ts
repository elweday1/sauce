/**
 * Vicinae & Raycast Configuration Compatibility Layer (`src/modules/launcher/vicinae-compat.ts`).
 *
 * Bakes in the user's Vicinae settings as built-in defaults (compact/mini mode,
 * opacity 0.5, single-click activation, wrap navigation, favorites, fallbacks,
 * disabled built-in providers) and merges live `~/.config/vicinae/settings.json`
 * + `~/.local/share/vicinae/{extensions,shortcuts,snippets}` + shell overrides.
 */

import { existsSync, listDirSync, writeTextSync } from '#sys/fs';
import { getHomeDir, readTextFileSync } from '#host/env';
import type {
	IRCommandManifest,
	IRExtensionManifest,
	IRPreferenceDef,
	IRQuicklink,
	IRSnippet
} from './ir.ts';

export interface VicinaeProviderSettings {
	enabled?: boolean;
	preferences?: Record<string, unknown>;
	entrypoints?: Record<string, { enabled?: boolean; alias?: string; preferences?: Record<string, unknown> }>;
}

export interface VicinaeSettings {
	close_on_focus_loss: boolean;
	consider_preedit: boolean;
	activate_on_single_click: boolean;
	wrap_navigation: boolean;
	escape_key_behavior: 'close_window' | 'navigate_back';
	favicon_service: string;
	launcher_window: {
		width: number;
		height: number;
		border_rounding: number;
		opacity: number;
		client_side_decorations: {
			enabled: boolean;
			border_width: number;
		};
		compact_mode: {
			enabled: boolean;
		};
		floating_status_bar: boolean;
		layer_shell: {
			enabled: boolean;
		};
	};
	favorites: string[];
	fallbacks: string[];
	providers: Record<string, VicinaeProviderSettings>;
}

/** Built-in defaults copied 1-to-1 from the user's Vicinae configuration. */
export const DEFAULT_VICINAE_SETTINGS: VicinaeSettings = {
	close_on_focus_loss: true,
	consider_preedit: true,
	activate_on_single_click: true,
	wrap_navigation: true,
	escape_key_behavior: 'close_window',
	favicon_service: 'google',
	launcher_window: {
		width: 770,
		height: 480,
		border_rounding: 10,
		opacity: 0.5,
		client_side_decorations: {
			enabled: true,
			border_width: 1
		},
		compact_mode: {
			enabled: true
		},
		floating_status_bar: false,
		layer_shell: {
			enabled: true
		}
	},
	favorites: ['clipboard:history'],
	fallbacks: ['files:search'],
	providers: {
		'browser-extension': { enabled: false },
		calculator: { enabled: false },
		developer: { enabled: false },
		font: { enabled: false },
		'manage-shortcuts': { enabled: false },
		media: { enabled: false },
		snippets: { enabled: false },
		system: { enabled: false },
		theme: { enabled: false },
		wm: { enabled: false }
	}
};

/** Strips `//` and `/* ... *\/` comments and trailing commas from JSONC text. */
export function parseJsonc<T = unknown>(raw: string): T | null {
	let out = '';
	let inStr = false;
	let escaped = false;
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i];
		const next = raw[i + 1];
		if (inStr) {
			out += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === '"') {
				inStr = false;
			}
			i++;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === '/' && next === '/') {
			i += 2;
			while (i < raw.length && raw[i] !== '\n') i++;
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	const cleaned = out.replace(/,\s*([}\]])/g, '$1');
	try {
		return JSON.parse(cleaned) as T;
	} catch {
		return null;
	}
}

export function getVicinaeConfigDir(): string {
	return `${getHomeDir()}/.config/vicinae`;
}

export function getVicinaeDataDir(): string {
	return `${getHomeDir()}/.local/share/vicinae`;
}

export function getShellLauncherConfigDir(): string {
	return `${getHomeDir()}/.config/shell/launcher`;
}

export function loadExtensionDisabledState(): Record<string, boolean> {
	const raw = readTextFileSync(`${getShellLauncherConfigDir()}/extensions-disabled.json`);
	if (!raw) return {};
	const parsed = parseJsonc<Record<string, unknown>>(raw);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
	const out: Record<string, boolean> = {};
	for (const [id, value] of Object.entries(parsed)) {
		if (id && typeof value === 'boolean') out[id] = value;
	}
	return out;
}

export function isExtensionDisabled(extId: string): boolean {
	return Boolean(loadExtensionDisabledState()[extId]);
}

export function setExtensionDisabled(extId: string, disabled: boolean): boolean {
	const id = String(extId ?? '').trim();
	if (!id) return false;
	try {
		const state = loadExtensionDisabledState();
		if (disabled) state[id] = true;
		else delete state[id];
		writeTextSync(
			`${getShellLauncherConfigDir()}/extensions-disabled.json`,
			JSON.stringify(state, null, 2),
			{ mkdir: true, atomic: true, mode: 0o600 }
		);
		return true;
	} catch {
		return false;
	}
}

export function loadVicinaeSettings(): VicinaeSettings {
	const raw = readTextFileSync(`${getVicinaeConfigDir()}/settings.json`);
	const parsed = raw ? parseJsonc<Partial<VicinaeSettings>>(raw) : null;
	if (!parsed) {
		return {
			...DEFAULT_VICINAE_SETTINGS,
			launcher_window: {
				...DEFAULT_VICINAE_SETTINGS.launcher_window,
				client_side_decorations: { ...DEFAULT_VICINAE_SETTINGS.launcher_window.client_side_decorations },
				compact_mode: { ...DEFAULT_VICINAE_SETTINGS.launcher_window.compact_mode },
				layer_shell: { ...DEFAULT_VICINAE_SETTINGS.launcher_window.layer_shell }
			},
			favorites: [...DEFAULT_VICINAE_SETTINGS.favorites],
			fallbacks: [...DEFAULT_VICINAE_SETTINGS.fallbacks],
			providers: { ...DEFAULT_VICINAE_SETTINGS.providers }
		};
	}

	const lw = parsed.launcher_window;
	return {
		close_on_focus_loss: parsed.close_on_focus_loss ?? DEFAULT_VICINAE_SETTINGS.close_on_focus_loss,
		consider_preedit: parsed.consider_preedit ?? DEFAULT_VICINAE_SETTINGS.consider_preedit,
		activate_on_single_click:
			parsed.activate_on_single_click ?? DEFAULT_VICINAE_SETTINGS.activate_on_single_click,
		wrap_navigation: parsed.wrap_navigation ?? DEFAULT_VICINAE_SETTINGS.wrap_navigation,
		escape_key_behavior: parsed.escape_key_behavior ?? DEFAULT_VICINAE_SETTINGS.escape_key_behavior,
		favicon_service: parsed.favicon_service ?? DEFAULT_VICINAE_SETTINGS.favicon_service,
		launcher_window: {
			width: lw?.width ?? DEFAULT_VICINAE_SETTINGS.launcher_window.width,
			height: lw?.height ?? DEFAULT_VICINAE_SETTINGS.launcher_window.height,
			border_rounding: lw?.border_rounding ?? DEFAULT_VICINAE_SETTINGS.launcher_window.border_rounding,
			opacity: lw?.opacity ?? DEFAULT_VICINAE_SETTINGS.launcher_window.opacity,
			client_side_decorations: {
				enabled:
					lw?.client_side_decorations?.enabled ??
					DEFAULT_VICINAE_SETTINGS.launcher_window.client_side_decorations.enabled,
				border_width:
					lw?.client_side_decorations?.border_width ??
					DEFAULT_VICINAE_SETTINGS.launcher_window.client_side_decorations.border_width
			},
			compact_mode: {
				enabled:
					lw?.compact_mode?.enabled ?? DEFAULT_VICINAE_SETTINGS.launcher_window.compact_mode.enabled
			},
			floating_status_bar:
				lw?.floating_status_bar ?? DEFAULT_VICINAE_SETTINGS.launcher_window.floating_status_bar,
			layer_shell: {
				enabled:
					lw?.layer_shell?.enabled ?? DEFAULT_VICINAE_SETTINGS.launcher_window.layer_shell.enabled
			}
		},
		favorites: Array.isArray(parsed.favorites) ? parsed.favorites : [...DEFAULT_VICINAE_SETTINGS.favorites],
		fallbacks: Array.isArray(parsed.fallbacks) ? parsed.fallbacks : [...DEFAULT_VICINAE_SETTINGS.fallbacks],
		providers: {
			...DEFAULT_VICINAE_SETTINGS.providers,
			...(parsed.providers ?? {})
		}
	};
}

export function isBuiltinProviderEnabled(
	providerId: string,
	settings?: VicinaeSettings
): boolean {
	const cfg = settings ?? loadVicinaeSettings();
	const p = cfg.providers[providerId];
	return p?.enabled !== false;
}

export function loadShellPreferenceOverrides(): Record<string, Record<string, unknown>> {
	const raw = readTextFileSync(`${getShellLauncherConfigDir()}/preferences.json`);
	if (!raw) return {};
	return parseJsonc<Record<string, Record<string, unknown>>>(raw) ?? {};
}

export function saveShellPreferenceOverrides(
	providerKey: string,
	values: Record<string, unknown>
): boolean {
	try {
		const dir = getShellLauncherConfigDir();
		const existing = loadShellPreferenceOverrides();
		existing[providerKey] = { ...(existing[providerKey] ?? {}), ...values };
		writeTextSync(`${dir}/preferences.json`, JSON.stringify(existing, null, 2), {
			mkdir: true,
			atomic: true,
			mode: 0o600
		});
		return true;
	} catch {
		return false;
	}
}

export function resolveExtensionPreferences(
	ext: IRExtensionManifest,
	cmd?: IRCommandManifest,
	settings?: VicinaeSettings
): Record<string, unknown> {
	const merged: Record<string, unknown> = {};
	const allDefs: IRPreferenceDef[] = [
		...(ext.preferences ?? []),
		...(cmd?.preferences ?? [])
	];
	for (const def of allDefs) {
		if (def.default !== undefined) {
			merged[def.name] = def.default;
		}
	}

	const cfg = settings ?? loadVicinaeSettings();
	const providers = cfg.providers ?? {};
	const dirName = ext.dirPath.split('/').pop() ?? ext.name;
	const candidateKeys = [
		ext.author ? `@${ext.author}/${dirName}` : '',
		ext.author ? `@${ext.author}/${ext.name}` : '',
		ext.id,
		dirName,
		ext.name
	].filter(Boolean);

	for (const key of candidateKeys) {
		const p = providers[key];
		if (!p) continue;
		if (p.preferences) Object.assign(merged, p.preferences);
		if (cmd && p.entrypoints?.[cmd.name]?.preferences) {
			Object.assign(merged, p.entrypoints[cmd.name].preferences);
		}
	}

	const overrides = loadShellPreferenceOverrides();
	for (const key of candidateKeys) {
		const entry = overrides[key];
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		for (const [name, value] of Object.entries(entry)) {
			if (name === '$entrypoints') continue;
			merged[name] = value;
		}
		if (cmd) {
			const entrypoints = (entry as Record<string, unknown>).$entrypoints;
			if (entrypoints && typeof entrypoints === 'object' && !Array.isArray(entrypoints)) {
				const commandOverrides = (entrypoints as Record<string, unknown>)[cmd.name];
				if (
					commandOverrides &&
					typeof commandOverrides === 'object' &&
					!Array.isArray(commandOverrides)
				) {
					Object.assign(merged, commandOverrides);
				}
			}
		}
	}

	return merged;
}

export function isExtensionEntrypointEnabled(
	ext: IRExtensionManifest,
	cmd: IRCommandManifest,
	settings?: VicinaeSettings
): boolean {
	const dirName = ext.dirPath.split('/').pop() ?? ext.name;
	if (isExtensionDisabled(ext.id) || isExtensionDisabled(dirName)) return false;
	const cfg = settings ?? loadVicinaeSettings();
	const providers = cfg.providers ?? {};
	const candidateKeys = [
		ext.author ? `@${ext.author}/${dirName}` : '',
		ext.author ? `@${ext.author}/${ext.name}` : '',
		ext.id,
		dirName,
		ext.name
	].filter(Boolean);

	for (const key of candidateKeys) {
		const p = providers[key];
		if (!p) continue;
		if (p.enabled === false) return false;
		const ep = p.entrypoints?.[cmd.name];
		if (ep && ep.enabled === false) return false;
		if (ep && ep.enabled === true) return true;
	}
	return !cmd.disabledByDefault;
}

export function getExtensionCommandKeys(ext: IRExtensionManifest, cmd: IRCommandManifest): string[] {
	const dirName = ext.dirPath.split('/').pop() ?? ext.name;
	return [
		ext.author ? `@${ext.author}/${dirName}:${cmd.name}` : '',
		ext.author ? `@${ext.author}/${ext.name}:${cmd.name}` : '',
		`${ext.id}:${cmd.name}`,
		`${dirName}:${cmd.name}`,
		`${ext.name}:${cmd.name}`
	].filter(Boolean);
}

function listSubdirs(dirPath: string): string[] {
	try {
		if (!existsSync(dirPath)) return [];
		return listDirSync(dirPath)
			.filter((entry) => entry.kind === 'directory' && entry.name && !entry.name.startsWith('.'))
			.map((entry) => entry.path);
	} catch {
		return [];
	}
}

const extensionManifestCache = new Map<
	string,
	{ raw: string; pkg: Record<string, unknown> | null }
>();

export function discoverInstalledExtensions(): IRExtensionManifest[] {
	const roots: Array<{ path: string; source: 'vicinae' | 'shell' }> = [
		{ path: `${getShellLauncherConfigDir()}/extensions`, source: 'shell' },
		{ path: `${getVicinaeDataDir()}/extensions`, source: 'vicinae' }
	];

	const byId = new Map<string, IRExtensionManifest>();
	const seenDirs = new Set<string>();

	for (const root of roots) {
		for (const dirPath of listSubdirs(root.path)) {
			seenDirs.add(dirPath);
			const pkgRaw = readTextFileSync(`${dirPath}/package.json`);
			if (!pkgRaw) continue;
			let cached = extensionManifestCache.get(dirPath);
			if (!cached || cached.raw !== pkgRaw) {
				cached = { raw: pkgRaw, pkg: parseJsonc<Record<string, unknown>>(pkgRaw) };
				extensionManifestCache.set(dirPath, cached);
			}
			const pkg = cached.pkg;
			if (!pkg || !Array.isArray(pkg.commands)) continue;

			const dirName = dirPath.split('/').pop() ?? String(pkg.name ?? 'ext');
			const name = String(pkg.name ?? dirName);
			const author = typeof pkg.author === 'string' ? pkg.author : undefined;
			const id = author ? `@${author}/${dirName}` : dirName;
			if (byId.has(id)) continue;

			const schema = String(pkg.$schema ?? '');
			const source: 'vicinae' | 'raycast' | 'shell' =
				root.source === 'shell'
					? 'shell'
					: schema.includes('raycast.com')
						? 'raycast'
						: 'vicinae';

			const commands: IRCommandManifest[] = [];
			for (const rawCmd of pkg.commands) {
				if (!rawCmd || typeof rawCmd !== 'object') continue;
				const c = rawCmd as Record<string, unknown>;
				const cmdName = String(c.name ?? '').trim();
				if (!cmdName) continue;
				const rawMode = String(c.mode ?? 'view');
				const mode: 'view' | 'no-view' | 'menu-bar' =
					rawMode === 'no-view' ? 'no-view' : rawMode === 'menu-bar' ? 'menu-bar' : 'view';
				commands.push({
					name: cmdName,
					title: String(c.title ?? cmdName),
					subtitle: typeof c.subtitle === 'string' ? c.subtitle : undefined,
					description: typeof c.description === 'string' ? c.description : undefined,
					icon: typeof c.icon === 'string' ? c.icon : undefined,
					mode,
					keywords: Array.isArray(c.keywords) ? c.keywords.map(String) : undefined,
					arguments: Array.isArray(c.arguments)
						? (c.arguments as IRCommandManifest['arguments'])
						: undefined,
					preferences: Array.isArray(c.preferences)
						? (c.preferences as IRPreferenceDef[])
						: undefined,
					disabledByDefault: Boolean(c.disabledByDefault)
				});
			}

			byId.set(id, {
				id,
				dirPath,
				name,
				title: String(pkg.title ?? name),
				description: typeof pkg.description === 'string' ? pkg.description : undefined,
				author,
				icon: typeof pkg.icon === 'string' ? pkg.icon : undefined,
				categories: Array.isArray(pkg.categories) ? pkg.categories.map(String) : undefined,
				keywords: Array.isArray(pkg.keywords) ? pkg.keywords.map(String) : undefined,
				platforms: Array.isArray(pkg.platforms) ? pkg.platforms.map(String) : undefined,
				preferences: Array.isArray(pkg.preferences)
					? (pkg.preferences as IRPreferenceDef[])
					: undefined,
				commands,
				source
			});
		}
	}

	for (const cachedDir of [...extensionManifestCache.keys()]) {
		if (!seenDirs.has(cachedDir)) extensionManifestCache.delete(cachedDir);
	}

	return [...byId.values()];
}

export function loadQuicklinks(): IRQuicklink[] {
	const out: IRQuicklink[] = [];
	const paths = [
		`${getShellLauncherConfigDir()}/quicklinks.json`,
		`${getVicinaeDataDir()}/shortcuts/shortcuts.json`
	];
	for (const p of paths) {
		const raw = readTextFileSync(p);
		if (!raw) continue;
		const parsed = parseJsonc<unknown>(raw);
		const arr = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === 'object' && Array.isArray((parsed as { shortcuts?: unknown[] }).shortcuts)
				? (parsed as { shortcuts: unknown[] }).shortcuts
				: [];
		for (const item of arr) {
			if (!item || typeof item !== 'object') continue;
			const o = item as Record<string, unknown>;
			const name = String(o.name ?? o.title ?? '').trim();
			const link = String(o.link ?? o.url ?? '').trim();
			if (!name || !link) continue;
			out.push({
				id: String(o.id ?? `quicklink:${name.toLowerCase()}`),
				name,
				link,
				icon: typeof o.icon === 'string' ? o.icon : 'Globe',
				application: typeof o.application === 'string' ? o.application : undefined,
				keywords: Array.isArray(o.keywords) ? o.keywords.map(String) : undefined
			});
		}
	}
	return out;
}

export function loadSnippets(): IRSnippet[] {
	const out: IRSnippet[] = [];
	const paths = [
		`${getShellLauncherConfigDir()}/snippets.json`,
		`${getVicinaeDataDir()}/snippets/snippets.json`
	];
	for (const p of paths) {
		const raw = readTextFileSync(p);
		if (!raw) continue;
		const parsed = parseJsonc<unknown>(raw);
		const arr = Array.isArray(parsed)
			? parsed
			: parsed && typeof parsed === 'object' && Array.isArray((parsed as { snippets?: unknown[] }).snippets)
				? (parsed as { snippets: unknown[] }).snippets
				: [];
		for (const item of arr) {
			if (!item || typeof item !== 'object') continue;
			const o = item as Record<string, unknown>;
			const name = String(o.name ?? o.title ?? '').trim();
			const text = String(o.text ?? o.content ?? o.body ?? '');
			if (!name || !text) continue;
			out.push({
				id: String(o.id ?? `snippet:${name.toLowerCase()}`),
				name,
				text,
				keyword: typeof o.keyword === 'string' ? o.keyword : undefined
			});
		}
	}
	return out;
}
