/**
 * Layer-1 Host JSON Settings/Configuration Loader, Profile Merger & CLI Override Engine.
 *
 * Pure TypeScript — ZERO external parser dependencies, works identically in Node.js and GJS.
 * Single source of truth: `~/.config/sauce/settings.json`.
 */

import {
	expandTilde,
	getHomeDir,
	getUserConfigDir,
	readTextFileSync,
	resolveRelativePath
} from './env.ts';

export type HostMode = 'desktop' | 'minimal';

export interface HostThemeConfig {
	style: string;
	mode: 'dark' | 'light';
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

export interface ModuleConfigEntry {
	enabled: boolean;
	from?: string;
	options: Record<string, unknown>;
}

export interface HostHookEntry {
	commands: string[][];
	timeoutMs?: number;
	debounceMs?: number;
}

export interface HostProfileOverride {
	name: string;
	mode?: HostMode;
	theme?: Partial<HostThemeConfig>;
	modules?: Record<string, ModuleConfigEntry>;
	disabledCapabilities?: string[];
	hooks?: Record<string, HostHookEntry[]>;
}

export interface HostConfig {
	schemaVersion: number;
	mode: HostMode;
	theme: HostThemeConfig;
	modules: Record<string, ModuleConfigEntry>;
	disabledCapabilities: string[];
	profiles: Record<string, HostProfileOverride>;
	hooks: Record<string, HostHookEntry[]>;
}

export interface HostConfigDiagnostic {
	file: string;
	line?: number;
	message: string;
}

export interface ParseHostConfigOptions {
	filePath?: string;
	homeDir?: string;
	readFile?: (filePath: string) => string | null;
}

export interface ParseHostConfigResult {
	ok: boolean;
	config: HostConfig;
	errors: HostConfigDiagnostic[];
	warnings: HostConfigDiagnostic[];
	includedFiles: string[];
}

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

export interface LoadHostConfigOptions extends ParseHostConfigOptions {
	cli?: HostCliOptions;
}

export interface LoadHostConfigResult extends ParseHostConfigResult {
	filePath: string;
	exists: boolean;
}

const KEBAB_KEY_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/;

/** Converts lowercase kebab-case config keys to camelCase, preserving connectors (`eDP-1`), dot-paths, and IDs. */
export function kebabToCamel(key: string): string {
	return KEBAB_KEY_RE.test(key)
		? key.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase())
		: key;
}

/**
 * One-pass top-level kebab-case → camelCase key normalization for plain config objects.
 * Explicit camelCase keys always take precedence over legacy kebab-case aliases; nested user
 * records (monitor names, app IDs, domain maps) are preserved untouched.
 */
export function normalizeConfigKeys(raw: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(raw)) {
		const camel = kebabToCamel(k);
		if (camel === k) {
			out[k] = v;
		} else if (!(camel in raw) && !(camel in out)) {
			out[camel] = v;
		}
	}
	return out;
}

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

export function cloneHostConfig(config: HostConfig): HostConfig {
	return structuredClone(config);
}

export function getDefaultHostConfigPath(): string {
	return `${getUserConfigDir().replace(/\/+$/, '')}/sauce/settings.json`;
}

export function getSiblingModulesConfigPath(settingsPath: string): string {
	return `${settingsPath.replace(/\/[^/]+$/, '')}/modules.json`;
}

export function getEnabledRootModuleIds(config: HostConfig): string[] {
	return Object.entries(config.modules)
		.filter(([, entry]) => Boolean(entry?.enabled))
		.map(([id]) => id);
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
	return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function trimOrNull(val: unknown): string | null {
	return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function cloneModuleEntry(
	enabled: boolean,
	prev?: ModuleConfigEntry,
	extraOptions?: Record<string, unknown>,
	from?: string
): ModuleConfigEntry {
	const resolvedFrom = from ?? prev?.from;
	return {
		enabled,
		...(resolvedFrom ? { from: resolvedFrom } : {}),
		options: { ...(prev?.options ?? {}), ...(extraOptions ?? {}) }
	};
}

const THEME_BOOL_KEYS = new Set<keyof HostThemeConfig>([
	'reduceMotion',
	'reduceTransparency',
	'highContrast',
	'syncExternalApps'
]);

const THEME_NULLABLE_STR_KEYS = new Set<keyof HostThemeConfig>(['accent', 'secondary', 'font']);

const THEME_NUM_RANGES: Record<string, readonly [number, number, boolean]> = {
	fontSize: [6, 48, true],
	radius: [0, 48, true],
	animationScale: [0, 5, false]
};

function normalizeThemeBlock(
	raw: unknown,
	target: HostThemeConfig,
	file: string,
	homeDir: string,
	warnings: HostConfigDiagnostic[]
): void {
	if (!isPlainObject(raw)) return;
	const rec = target as unknown as Record<string, unknown>;
	for (const [key, val] of Object.entries(normalizeConfigKeys(raw))) {
		if (key === 'style') {
			const s = trimOrNull(val);
			if (s) target.style = s;
			else warnings.push({ file, message: 'theme.style must be a non-empty string' });
		} else if (key === 'mode') {
			if (val === 'dark' || val === 'light') target.mode = val;
			else warnings.push({ file, message: 'theme.mode must be "dark" or "light"' });
		} else if (key === 'stylesDir') {
			const s = trimOrNull(val);
			target.stylesDir = s ? expandTilde(s, homeDir) : null;
		} else if (key === 'css') {
			const s = trimOrNull(val);
			target.css = s ? resolveRelativePath(file, expandTilde(s, homeDir)) : null;
		} else if (THEME_NULLABLE_STR_KEYS.has(key as keyof HostThemeConfig)) {
			rec[key] = trimOrNull(val);
		} else if (THEME_BOOL_KEYS.has(key as keyof HostThemeConfig)) {
			if (typeof val === 'boolean') rec[key] = val;
		} else if (key in THEME_NUM_RANGES) {
			const [min, max, nullable] = THEME_NUM_RANGES[key]!;
			if (nullable && val === null) rec[key] = null;
			else if (typeof val === 'number' && Number.isFinite(val) && val >= min && val <= max) rec[key] = val;
			else warnings.push({ file, message: `theme.${key} must be a number between ${min} and ${max}` });
		} else {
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
		const fromStr = trimOrNull(entry.from);
		const from = fromStr ? resolveRelativePath(file, expandTilde(fromStr, homeDir)) : target[id]?.from;
		const explicitOpts = isPlainObject(entry.options) ? normalizeConfigKeys(entry.options) : null;
		const inlineRaw: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(entry)) {
			if (k !== 'enabled' && k !== 'from' && k !== 'options') inlineRaw[k] = v;
		}
		target[id] = cloneModuleEntry(
			enabled,
			target[id],
			{ ...(explicitOpts ?? {}), ...normalizeConfigKeys(inlineRaw) },
			from
		);
	}
}

function normalizeHooksBlock(raw: unknown, target: Record<string, HostHookEntry[]>): void {
	if (!isPlainObject(raw)) return;
	for (const [event, entries] of Object.entries(raw)) {
		if (!Array.isArray(entries)) continue;
		const parsed: HostHookEntry[] = [];
		for (const item of entries) {
			if (!isPlainObject(item) || !Array.isArray(item.commands)) continue;
			const norm = normalizeConfigKeys(item);
			const commands = (norm.commands as unknown[])
				.filter((c): c is string[] => Array.isArray(c) && c.every((a) => typeof a === 'string'))
				.filter((c) => c.length > 0);
			if (commands.length === 0) continue;
			parsed.push({
				commands,
				...(typeof norm.timeoutMs === 'number' ? { timeoutMs: norm.timeoutMs } : {}),
				...(typeof norm.debounceMs === 'number' ? { debounceMs: norm.debounceMs } : {})
			});
		}
		if (parsed.length > 0) target[event] = [...(target[event] ?? []), ...parsed];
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
	for (const [name, rawEntry] of Object.entries(raw)) {
		if (!isPlainObject(rawEntry)) continue;
		const entry = normalizeConfigKeys(rawEntry);
		const prof: HostProfileOverride = { name };
		if (entry.mode === 'desktop' || entry.mode === 'minimal') prof.mode = entry.mode;
		if (isPlainObject(entry.theme)) {
			const normTheme = normalizeConfigKeys(entry.theme);
			const themeTmp = createDefaultHostConfig().theme;
			normalizeThemeBlock(normTheme, themeTmp, file, homeDir, warnings);
			const partialTheme: Partial<HostThemeConfig> = {};
			for (const k of Object.keys(normTheme)) {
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
		if (!trimmed) return { ok: true, config, errors, warnings, includedFiles: [] };
		try {
			rawObj = JSON.parse(trimmed);
		} catch (err) {
			errors.push({ file, message: `Invalid JSON: ${err instanceof Error ? err.message : String(err)}` });
			return { ok: false, config, errors, warnings, includedFiles: [] };
		}
	} else {
		rawObj = input;
	}

	if (!isPlainObject(rawObj)) {
		errors.push({ file, message: 'Top-level settings document must be a JSON object' });
		return { ok: false, config, errors, warnings, includedFiles: [] };
	}

	const doc = normalizeConfigKeys(
		typeof rawObj.$version === 'number' && isPlainObject(rawObj.data) ? rawObj.data : rawObj
	);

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

	const modulesPath = getSiblingModulesConfigPath(file);
	const modText = readTextFileSync(modulesPath);
	if (modText !== null) {
		try {
			const parsedMod = JSON.parse(modText);
			const modDoc = isPlainObject(parsedMod) ? normalizeConfigKeys(parsedMod) : {};
			if (Array.isArray(modDoc.enabled)) {
				const enabledSet = new Set(
					modDoc.enabled.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
				);
				for (const id of Object.keys(config.modules)) config.modules[id].enabled = enabledSet.has(id);
				for (const id of enabledSet) {
					if (!config.modules[id]) config.modules[id] = { enabled: true, options: {} };
				}
			}
			if (Array.isArray(modDoc.disabledCapabilities)) {
				config.disabledCapabilities = modDoc.disabledCapabilities.filter((c): c is string => typeof c === 'string');
			}
		} catch (err) {
			warnings.push({
				file: modulesPath,
				message: `Failed to parse modules.json: ${err instanceof Error ? err.message : String(err)}`
			});
		}
	}

	return { ok: errors.length === 0, config, errors, warnings, includedFiles: [] };
}

export function serializeHostConfig(config: HostConfig): string {
	return `${JSON.stringify(config, null, 2)}\n`;
}

export function resolveHostProfile(config: HostConfig, profileName: string): HostConfig {
	const profile = config.profiles[profileName];
	if (!profile) return cloneHostConfig(config);
	const merged = cloneHostConfig(config);
	if (profile.mode) merged.mode = profile.mode;
	if (profile.theme) merged.theme = { ...merged.theme, ...profile.theme };
	if (profile.modules) {
		for (const [id, entry] of Object.entries(profile.modules)) {
			merged.modules[id] = cloneModuleEntry(entry.enabled, merged.modules[id], entry.options, entry.from);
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
	return raw.split(',').map((s) => s.trim()).filter(Boolean);
}

export function parseCliArgs(argv: readonly string[]): HostCliOptions {
	const out: HostCliOptions = { check: false, doctor: false, json: false, unknownArgs: [] };
	const appendCsv = (key: 'only' | 'without', val: string) => {
		const ids = splitCsvIds(val);
		if (ids.length > 0) out[key] = [...(out[key] ?? []), ...ids];
	};
	const valueFlags: Record<string, (val: string) => void> = {
		'--only': (v) => appendCsv('only', v),
		'--without': (v) => appendCsv('without', v),
		'--config': (v) => { out.configPath = v; },
		'--profile': (v) => { out.profile = v; },
		'--mode': (v) => { if (v === 'minimal' || v === 'desktop') out.mode = v; },
		'--auto-quit': (v) => {
			const n = Number(v);
			if (Number.isFinite(n) && n >= 0) out.autoQuitMs = n;
		}
	};

	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (!arg) continue;
		if (arg === '--doctor' || arg === '--check') {
			out.check = out.doctor = true;
		} else if (arg === '--json') {
			out.json = true;
		} else if (arg in valueFlags && i + 1 < argv.length) {
			valueFlags[arg]!(argv[++i]!);
		} else {
			const eq = arg.indexOf('=');
			const flag = eq > 0 ? arg.slice(0, eq) : '';
			if (flag in valueFlags) valueFlags[flag]!(arg.slice(eq + 1));
			else out.unknownArgs.push(arg);
		}
	}
	return out;
}

export function applyCliOverrides(config: HostConfig, cli: HostCliOptions): HostConfig {
	const next = cli.profile ? resolveHostProfile(config, cli.profile) : cloneHostConfig(config);
	if (cli.mode) next.mode = cli.mode;

	if (cli.only && cli.only.length > 0) {
		const prevModules = next.modules;
		next.mode = 'minimal';
		next.modules = {};
		for (const [id, prev] of Object.entries(prevModules)) {
			if (prev?.enabled === false) next.modules[id] = cloneModuleEntry(false, prev);
		}
		for (const id of cli.only) next.modules[id] = cloneModuleEntry(true, prevModules[id]);
	}

	for (const id of cli.without ?? []) {
		next.modules[id] = cloneModuleEntry(false, next.modules[id]);
	}
	return next;
}

export function loadHostConfig(
	configPath?: string,
	opts: LoadHostConfigOptions = {}
): LoadHostConfigResult {
	const homeDir = opts.homeDir ?? getHomeDir();
	const resolvedPath = expandTilde(configPath ?? opts.cli?.configPath ?? getDefaultHostConfigPath(), homeDir);
	const readFile = opts.readFile ?? readTextFileSync;
	const text = readFile(resolvedPath);

	if (text === null) {
		const base = createDefaultHostConfig('desktop');
		return {
			ok: true,
			exists: false,
			filePath: resolvedPath,
			config: opts.cli ? applyCliOverrides(base, opts.cli) : base,
			errors: [],
			warnings: [],
			includedFiles: []
		};
	}

	const parsed = parseHostConfig(text, { ...opts, filePath: resolvedPath, homeDir, readFile });
	return {
		...parsed,
		exists: true,
		filePath: resolvedPath,
		config: opts.cli ? applyCliOverrides(parsed.config, opts.cli) : parsed.config
	};
}
