/**
 * Layer-1 Host JSON Settings/Configuration Loader, Profile Merger & CLI Override Engine.
 *
 * Pure TypeScript — ZERO external parser dependencies (zero `kdljs` / `lodash-es`),
 * works identically in Node.js unit tests and GJS runtime.
 * Single source of truth: `~/.config/sauce/settings.json`.
 */

import {
	expandTilde,
	getHomeDir,
	getUserConfigDir,
	readTextFileSync,
	resolveRelativePath
} from './env.ts';

/** Supported host runtime composition modes. */
export type HostMode = 'desktop' | 'minimal';

/** Theme & accessibility overrides configured under `theme`. */
export interface HostThemeConfig {
	style: string;
	/** Polarity variant for unified styles (`'dark'` default, `'light'` daylight). */
	mode: 'dark' | 'light';
	/** Optional directory containing userland base & theme stylesheets. */
	stylesDir: string | null;
	accent: string | null;
	secondary: string | null;
	font: string | null;
	fontSize: number | null;
	radius: number | null;
	css: string | null;
	reduceMotion: boolean;
	reduceTransparency: boolean;
	highContrast: boolean;
	animationScale: number;
	syncExternalApps?: boolean;
}

/** Module declaration configured under `modules.<module-id>`. */
export interface ModuleConfigEntry {
	enabled: boolean;
	/** Optional explicit module path resolved relative to the settings file. */
	from?: string;
	/** Module-specific owned setting values. */
	options: Record<string, unknown>;
}

/** Event hook entry configured under `hooks.<event>`. */
export interface HostHookEntry {
	commands: string[][];
	timeoutMs?: number;
	debounceMs?: number;
}

/** Partial host config overrides scoped to a named profile. */
export interface HostProfileOverride {
	name: string;
	mode?: HostMode;
	theme?: Partial<HostThemeConfig>;
	modules?: Record<string, ModuleConfigEntry>;
	disabledCapabilities?: string[];
	hooks?: Record<string, HostHookEntry[]>;
}

/** Complete parsed Layer-1 Host configuration & owned settings store. */
export interface HostConfig {
	schemaVersion: number;
	mode: HostMode;
	theme: HostThemeConfig;
	modules: Record<string, ModuleConfigEntry>;
	disabledCapabilities: string[];
	profiles: Record<string, HostProfileOverride>;
	hooks: Record<string, HostHookEntry[]>;
}

/** Structured diagnostic emitted during settings parsing and validation. */
export interface HostConfigDiagnostic {
	file: string;
	line?: number;
	message: string;
}

/** Options accepted by {@link parseHostConfig}. */
export interface ParseHostConfigOptions {
	filePath?: string;
	homeDir?: string;
	/** Custom file reader for optional `include` resolution. */
	readFile?: (filePath: string) => string | null;
}

/** Result returned by {@link parseHostConfig} and {@link loadHostConfig}. */
export interface ParseHostConfigResult {
	ok: boolean;
	config: HostConfig;
	errors: HostConfigDiagnostic[];
	warnings: HostConfigDiagnostic[];
	includedFiles: string[];
}

/** Parsed CLI flags for host startup and override merging. */
export interface HostCliOptions {
	only?: string[];
	without?: string[];
	configPath?: string;
	mode?: HostMode;
	profile?: string;
	check: boolean;
	doctor: boolean;
	json: boolean;
	autoQuitMs?: number;
	unknownArgs: string[];
}

/** Options accepted by {@link loadHostConfig}. */
export interface LoadHostConfigOptions extends ParseHostConfigOptions {
	cli?: HostCliOptions;
}

/** Extended result returned by {@link loadHostConfig}. */
export interface LoadHostConfigResult extends ParseHostConfigResult {
	filePath: string;
	exists: boolean;
}

/** Creates a fresh default {@link HostConfig} with zero desktop modules enabled. */
export function createDefaultHostConfig(mode: HostMode = 'desktop'): HostConfig {
	return {
		schemaVersion: 1,
		mode,
		theme: {
			style: 'glass',
			mode: 'dark',
			stylesDir: null,
			accent: null,
			secondary: null,
			font: null,
			fontSize: null,
			radius: null,
			css: null,
			reduceMotion: false,
			reduceTransparency: false,
			highContrast: false,
			animationScale: 1
		},
		modules: {},
		disabledCapabilities: [],
		profiles: {},
		hooks: {}
	};
}

/** Deeply clones a {@link HostConfig} so CLI/profile merges never mutate the original. */
export function cloneHostConfig(config: HostConfig): HostConfig {
	return structuredClone(config);
}

/** Returns the default user settings/config path (`~/.config/sauce/settings.json`). */
export function getDefaultHostConfigPath(): string {
	return `${getUserConfigDir().replace(/\/+$/, '')}/sauce/settings.json`;
}

/** Returns the sibling module composition file path (`<dir>/modules.json`). */
export function getSiblingModulesConfigPath(settingsPath: string): string {
	const dir = settingsPath.replace(/\/[^/]+$/, '');
	return `${dir}/modules.json`;
}

/** Returns the ordered list of explicitly enabled root module IDs from `config.modules`. */
export function getEnabledRootModuleIds(config: HostConfig): string[] {
	const enabled: string[] = [];
	for (const [id, entry] of Object.entries(config.modules)) {
		if (entry && entry.enabled) {
			enabled.push(id);
		}
	}
	return enabled;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function normalizeThemeBlock(
	raw: unknown,
	target: HostThemeConfig,
	file: string,
	homeDir: string,
	warnings: HostConfigDiagnostic[]
): void {
	if (!isPlainObject(raw)) return;
	for (const [key, val] of Object.entries(raw)) {
		switch (key) {
			case 'style':
				if (typeof val === 'string' && val.trim()) target.style = val.trim();
				else warnings.push({ file, message: 'theme.style must be a non-empty string' });
				break;
			case 'mode':
				if (val === 'dark' || val === 'light') target.mode = val;
				else warnings.push({ file, message: 'theme.mode must be "dark" or "light"' });
				break;
			case 'stylesDir':
				target.stylesDir = typeof val === 'string' && val.trim() ? expandTilde(val.trim(), homeDir) : null;
				break;
			case 'accent':
				target.accent = typeof val === 'string' && val.trim() ? val.trim() : null;
				break;
			case 'secondary':
				target.secondary = typeof val === 'string' && val.trim() ? val.trim() : null;
				break;
			case 'font':
				target.font = typeof val === 'string' && val.trim() ? val.trim() : null;
				break;
			case 'fontSize':
				if (val === null) target.fontSize = null;
				else if (typeof val === 'number' && Number.isFinite(val) && val >= 6 && val <= 48) target.fontSize = val;
				else warnings.push({ file, message: 'theme.fontSize must be a number between 6 and 48' });
				break;
			case 'radius':
				if (val === null) target.radius = null;
				else if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 48) target.radius = val;
				else warnings.push({ file, message: 'theme.radius must be a number between 0 and 48' });
				break;
			case 'css':
				target.css = typeof val === 'string' && val.trim() ? resolveRelativePath(file, expandTilde(val.trim(), homeDir)) : null;
				break;
			case 'reduceMotion':
				if (typeof val === 'boolean') target.reduceMotion = val;
				break;
			case 'reduceTransparency':
				if (typeof val === 'boolean') target.reduceTransparency = val;
				break;
			case 'highContrast':
				if (typeof val === 'boolean') target.highContrast = val;
				break;
			case 'animationScale':
				if (typeof val === 'number' && Number.isFinite(val) && val >= 0 && val <= 5) target.animationScale = val;
				else warnings.push({ file, message: 'theme.animationScale must be a number between 0 and 5' });
				break;
			case 'syncExternalApps':
				if (typeof val === 'boolean') target.syncExternalApps = val;
				break;
			default:
				warnings.push({ file, message: `Unknown theme setting "${key}"` });
		}
	}
}

function normalizeModulesBlock(
	raw: unknown,
	target: Record<string, ModuleConfigEntry>,
	file: string,
	homeDir: string
): void {
	if (!isPlainObject(raw)) return;
	for (const [id, entry] of Object.entries(raw)) {
		if (typeof entry === 'boolean') {
			target[id] = { enabled: entry, options: { ...(target[id]?.options ?? {}) } };
			continue;
		}
		if (!isPlainObject(entry)) continue;
		const enabled = typeof entry.enabled === 'boolean' ? entry.enabled : true;
		const from =
			typeof entry.from === 'string' && entry.from.trim()
				? resolveRelativePath(file, expandTilde(entry.from.trim(), homeDir))
				: target[id]?.from;
		const explicitOpts = isPlainObject(entry.options) ? entry.options : null;
		const inlineOpts: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(entry)) {
			if (k === 'enabled' || k === 'from' || k === 'options') continue;
			inlineOpts[k] = v;
		}
		target[id] = {
			enabled,
			...(from ? { from } : {}),
			options: {
				...(target[id]?.options ?? {}),
				...(explicitOpts ?? {}),
				...inlineOpts
			}
		};
	}
}

function normalizeHooksBlock(raw: unknown, target: Record<string, HostHookEntry[]>): void {
	if (!isPlainObject(raw)) return;
	for (const [event, entries] of Object.entries(raw)) {
		if (!Array.isArray(entries)) continue;
		const parsed: HostHookEntry[] = [];
		for (const item of entries) {
			if (!isPlainObject(item) || !Array.isArray(item.commands)) continue;
			const commands = item.commands
				.filter((c): c is string[] => Array.isArray(c) && c.every((a) => typeof a === 'string'))
				.filter((c) => c.length > 0);
			if (commands.length === 0) continue;
			parsed.push({
				commands,
				...(typeof item.timeoutMs === 'number' ? { timeoutMs: item.timeoutMs } : {}),
				...(typeof item.debounceMs === 'number' ? { debounceMs: item.debounceMs } : {})
			});
		}
		if (parsed.length > 0) {
			target[event] = [...(target[event] ?? []), ...parsed];
		}
	}
}

function normalizeProfilesBlock(
	raw: unknown,
	target: Record<string, HostProfileOverride>,
	file: string,
	homeDir: string,
	warnings: HostConfigDiagnostic[]
): void {
	if (!isPlainObject(raw)) return;
	for (const [name, entry] of Object.entries(raw)) {
		if (!isPlainObject(entry)) continue;
		const prof: HostProfileOverride = { name };
		if (entry.mode === 'desktop' || entry.mode === 'minimal') prof.mode = entry.mode;
		if (isPlainObject(entry.theme)) {
			const themeTmp = createDefaultHostConfig().theme;
			normalizeThemeBlock(entry.theme, themeTmp, file, homeDir, warnings);
			const partialTheme: Partial<HostThemeConfig> = {};
			for (const k of Object.keys(entry.theme)) {
				if (k in themeTmp) {
					(partialTheme as Record<string, unknown>)[k] = (themeTmp as unknown as Record<string, unknown>)[k];
				}
			}
			prof.theme = partialTheme;
		}
		if (isPlainObject(entry.modules)) {
			const mods: Record<string, ModuleConfigEntry> = {};
			normalizeModulesBlock(entry.modules, mods, file, homeDir);
			prof.modules = mods;
		}
		if (Array.isArray(entry.disabledCapabilities)) {
			prof.disabledCapabilities = entry.disabledCapabilities.filter((c): c is string => typeof c === 'string');
		}
		if (isPlainObject(entry.hooks)) {
			const hooks: Record<string, HostHookEntry[]> = {};
			normalizeHooksBlock(entry.hooks, hooks);
			prof.hooks = hooks;
		}
		target[name] = prof;
	}
}

/**
 * Parses and validates a JSON Layer-1 Host settings/configuration document (string or plain object).
 */
export function parseHostConfig(
	input: string | Record<string, unknown>,
	opts: ParseHostConfigOptions = {}
): ParseHostConfigResult {
	const file = opts.filePath ?? 'settings.json';
	const homeDir = opts.homeDir ?? getHomeDir();
	const errors: HostConfigDiagnostic[] = [];
	const warnings: HostConfigDiagnostic[] = [];
	const config = createDefaultHostConfig('desktop');

	let rawObj: unknown;
	if (typeof input === 'string') {
		const trimmed = input.trim();
		if (!trimmed) {
			return { ok: true, config, errors, warnings, includedFiles: [] };
		}
		try {
			rawObj = JSON.parse(trimmed);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			errors.push({ file, message: `Invalid JSON: ${msg}` });
			return { ok: false, config, errors, warnings, includedFiles: [] };
		}
	} else {
		rawObj = input;
	}

	if (!isPlainObject(rawObj)) {
		errors.push({ file, message: 'Top-level settings document must be a JSON object' });
		return { ok: false, config, errors, warnings, includedFiles: [] };
	}

	const doc: Record<string, unknown> =
		typeof rawObj.$version === 'number' && isPlainObject(rawObj.data) ? rawObj.data : rawObj;

	if (typeof doc.schemaVersion === 'number' && Number.isInteger(doc.schemaVersion)) {
		config.schemaVersion = doc.schemaVersion;
	}
	if (doc.mode === 'desktop' || doc.mode === 'minimal') {
		config.mode = doc.mode;
	} else if (doc.mode !== undefined) {
		errors.push({ file, message: `Invalid mode "${String(doc.mode)}" (expected "desktop" or "minimal")` });
	}

	normalizeThemeBlock(doc.theme, config.theme, file, homeDir, warnings);
	normalizeModulesBlock(doc.modules, config.modules, file, homeDir);

	if (Array.isArray(doc.disabledCapabilities)) {
		config.disabledCapabilities = doc.disabledCapabilities.filter((c): c is string => typeof c === 'string');
	}
	normalizeProfilesBlock(doc.profiles, config.profiles, file, homeDir, warnings);
	normalizeHooksBlock(doc.hooks, config.hooks);

	// Merge sibling `modules.json` composition allowlist (if present)
	const modulesPath = getSiblingModulesConfigPath(file);
	const modText = readTextFileSync(modulesPath);
	if (modText !== null) {
		try {
			const modDoc = JSON.parse(modText) as Record<string, unknown>;
			if (Array.isArray(modDoc.enabled)) {
				const enabledSet = new Set(
					modDoc.enabled.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
				);
				for (const id of Object.keys(config.modules)) {
					config.modules[id].enabled = enabledSet.has(id);
				}
				for (const id of enabledSet) {
					if (!config.modules[id]) {
						config.modules[id] = { enabled: true, options: {} };
					}
				}
			}
			if (Array.isArray(modDoc.disabledCapabilities)) {
				config.disabledCapabilities = modDoc.disabledCapabilities.filter(
					(c): c is string => typeof c === 'string'
				);
			}
		} catch (err) {
			warnings.push({
				file: modulesPath,
				message: `Failed to parse modules.json: ${err instanceof Error ? err.message : String(err)}`
			});
		}
	}

	return {
		ok: errors.length === 0,
		config,
		errors,
		warnings,
		includedFiles: []
	};
}

/** Serializes a {@link HostConfig} to clean, deterministic, git-friendly JSON. */
export function serializeHostConfig(config: HostConfig): string {
	return `${JSON.stringify(config, null, 2)}\n`;
}

/** Applies a named `profile` override onto `config`, returning a fresh merged clone. */
export function resolveHostProfile(config: HostConfig, profileName: string): HostConfig {
	const profile = config.profiles[profileName];
	if (!profile) return cloneHostConfig(config);
	const merged = cloneHostConfig(config);
	if (profile.mode) merged.mode = profile.mode;
	if (profile.theme) merged.theme = { ...merged.theme, ...profile.theme };
	if (profile.modules) {
		for (const [id, entry] of Object.entries(profile.modules)) {
			const prev = merged.modules[id];
			merged.modules[id] = {
				enabled: entry.enabled,
				...(entry.from ?? prev?.from ? { from: entry.from ?? prev?.from } : {}),
				options: { ...(prev?.options ?? {}), ...(entry.options ?? {}) }
			};
		}
	}
	if (profile.disabledCapabilities) {
		merged.disabledCapabilities = [...new Set([...merged.disabledCapabilities, ...profile.disabledCapabilities])];
	}
	if (profile.hooks) {
		for (const [event, entries] of Object.entries(profile.hooks)) {
			merged.hooks[event] = [...(merged.hooks[event] ?? []), ...structuredClone(entries)];
		}
	}
	return merged;
}

function splitCsvIds(raw: string): string[] {
	return raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

/** Parses Layer-1 Host CLI flags from `argv`. */
export function parseCliArgs(argv: readonly string[]): HostCliOptions {
	const out: HostCliOptions = {
		check: false,
		doctor: false,
		json: false,
		unknownArgs: []
	};

	const appendOnly = (val: string) => {
		const ids = splitCsvIds(val);
		if (ids.length > 0) out.only = [...(out.only ?? []), ...ids];
	};
	const appendWithout = (val: string) => {
		const ids = splitCsvIds(val);
		if (ids.length > 0) out.without = [...(out.without ?? []), ...ids];
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg) continue;
		if (arg === '--doctor' || arg === '--check') {
			out.check = true;
			out.doctor = true;
		} else if (arg === '--json') {
			out.json = true;
		} else if (arg === '--only' && i + 1 < argv.length) {
			appendOnly(argv[++i]);
		} else if (arg.startsWith('--only=')) {
			appendOnly(arg.slice('--only='.length));
		} else if (arg === '--without' && i + 1 < argv.length) {
			appendWithout(argv[++i]);
		} else if (arg.startsWith('--without=')) {
			appendWithout(arg.slice('--without='.length));
		} else if (arg === '--config' && i + 1 < argv.length) {
			out.configPath = argv[++i];
		} else if (arg.startsWith('--config=')) {
			out.configPath = arg.slice('--config='.length);
		} else if (arg === '--mode' && i + 1 < argv.length) {
			const m = argv[++i];
			if (m === 'minimal' || m === 'desktop') out.mode = m;
		} else if (arg.startsWith('--mode=')) {
			const m = arg.slice('--mode='.length);
			if (m === 'minimal' || m === 'desktop') out.mode = m;
		} else if (arg === '--profile' && i + 1 < argv.length) {
			out.profile = argv[++i];
		} else if (arg.startsWith('--profile=')) {
			out.profile = arg.slice('--profile='.length);
		} else if (arg === '--auto-quit' && i + 1 < argv.length) {
			const n = Number(argv[++i]);
			if (Number.isFinite(n) && n >= 0) out.autoQuitMs = n;
		} else if (arg.startsWith('--auto-quit=')) {
			const n = Number(arg.slice('--auto-quit='.length));
			if (Number.isFinite(n) && n >= 0) out.autoQuitMs = n;
		} else {
			out.unknownArgs.push(arg);
		}
	}

	return out;
}

/** Applies CLI override flags onto a parsed {@link HostConfig}, returning a new config. */
export function applyCliOverrides(config: HostConfig, cli: HostCliOptions): HostConfig {
	const next = cli.profile ? resolveHostProfile(config, cli.profile) : cloneHostConfig(config);

	if (cli.mode) next.mode = cli.mode;

	if (cli.only && cli.only.length > 0) {
		const prevModules = next.modules;
		next.mode = 'minimal';
		next.modules = {};
		for (const [id, prev] of Object.entries(prevModules)) {
			if (prev && prev.enabled === false) {
				next.modules[id] = {
					enabled: false,
					...(prev.from ? { from: prev.from } : {}),
					options: { ...(prev.options ?? {}) }
				};
			}
		}
		for (const id of cli.only) {
			const prev = prevModules[id];
			next.modules[id] = {
				enabled: true,
				...(prev?.from ? { from: prev.from } : {}),
				options: { ...(prev?.options ?? {}) }
			};
		}
	}

	if (cli.without && cli.without.length > 0) {
		for (const id of cli.without) {
			const prev = next.modules[id];
			next.modules[id] = {
				enabled: false,
				...(prev?.from ? { from: prev.from } : {}),
				options: { ...(prev?.options ?? {}) }
			};
		}
	}

	return next;
}

/** Loads, parses, and optionally CLI-merges `~/.config/shell/settings.json` from disk. */
export function loadHostConfig(
	configPath?: string,
	opts: LoadHostConfigOptions = {}
): LoadHostConfigResult {
	const homeDir = opts.homeDir ?? getHomeDir();
	const rawPath = configPath ?? opts.cli?.configPath ?? getDefaultHostConfigPath();
	const resolvedPath = expandTilde(rawPath, homeDir);
	const readFile = opts.readFile ?? readTextFileSync;
	const text = readFile(resolvedPath);

	if (text === null) {
		const base = createDefaultHostConfig('desktop');
		const finalConfig = opts.cli ? applyCliOverrides(base, opts.cli) : base;
		return {
			ok: true,
			exists: false,
			filePath: resolvedPath,
			config: finalConfig,
			errors: [],
			warnings: [],
			includedFiles: []
		};
	}

	const parsed = parseHostConfig(text, {
		...opts,
		filePath: resolvedPath,
		homeDir,
		readFile
	});

	const finalConfig = opts.cli ? applyCliOverrides(parsed.config, opts.cli) : parsed.config;

	return {
		...parsed,
		exists: true,
		filePath: resolvedPath,
		config: finalConfig
	};
}
