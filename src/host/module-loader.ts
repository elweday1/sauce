/**
 * Layer-1 Lazy Module Loader with Manifest-First Metadata, User Override Cascade,
 * Capability Indexing, Cache-Busted Hot-Swap, and Shared Runtime Bridge (`globalThis.__SHELL_RUNTIME__`).
 *
 * Uses strictly opaque string module IDs and capability keys — ZERO desktop knowledge.
 * Built-in registrations and drop-in userspace modules (`~/.config/shell/modules/<id>/`, etc.)
 * share the exact same `manifest.json` + `index` behavior merge contract.
 */

import {
	dynamicImport,
	fileExistsSync,
	getEnvModuleRoots,
	getHostGI,
	getNodeBuiltin,
	getUserConfigDir,
	getUserDataDir,
	logHostWarn,
	readTextFileSync,
	toFileUrl
} from './env.ts';
import { DROPIN_ENTRY_CANDIDATES, unregisterModuleComponentCssIds } from './runtime-compiler.ts';
import {
	HOST_API_VERSION,
	type LoadSource,
	type ModuleBehavior,
	type ModuleDef,
	type ModuleManifest,
	type ServiceKey,
	type ShellRuntimeBridge
} from './types.ts';

/** Global key under which the shared Svelte/GTK/Host runtime bridge is published. */
export const SHELL_RUNTIME_GLOBAL_KEY = '__SHELL_RUNTIME__' as const;

/** Lazy loader returning either a behavior-only object (when paired with `manifest`) or a full `ModuleDef`. */
export type BuiltinModuleLoaderFn = () => Promise<
	ModuleBehavior<any> | ModuleDef<any> | { default: ModuleBehavior<any> | ModuleDef<any> }
>;

/** Built-in module registration combining static `manifest` metadata with a lazy behavior loader. */
export interface BuiltinModuleRegistration {
	readonly manifest?: ModuleManifest;
	readonly load: BuiltinModuleLoaderFn;
	readonly provides?: ServiceKey | readonly ServiceKey[];
	readonly priority?: number;
}

/** Candidate module capable of providing a requested opaque capability key. */
export interface CapabilityCandidate {
	readonly id: string;
	readonly capability: string;
	readonly priority: number;
	readonly userPath?: string;
}

/** Loaded module result returned by {@link ModuleLoader.loadModule}. */
export interface LoadedModuleResult<TConfig = Record<string, unknown>> {
	readonly def: ModuleDef<TConfig>;
	readonly source: Exclude<LoadSource, 'module'>;
	readonly path?: string;
}

/** Options configuring {@link ModuleLoader} (injectable adapters for unit testing). */
export interface ModuleLoaderOptions {
	userConfigRoot?: string;
	/** Ordered search roots for drop-in userspace modules (`<root>/<id>/manifest.json` + entry). */
	moduleRoots?: readonly string[];
	/** Subset of `moduleRoots` treated as host-trusted (`source: 'builtin'`); defaults to system root only. */
	trustedModuleRoots?: readonly string[];
	fileExists?: (filePath: string) => boolean;
	listDir?: (dirPath: string) => string[];
	readFile?: (filePath: string) => string | null;
	importer?: (url: string) => Promise<any>;
	/** Called lazily right before importing an external (`from=` or user) module. */
	beforeExternalImport?: () => Promise<void> | void;
	/** Compiles a drop-in module directory (`.svelte` / `.ts` / `.css`) into a loadable `.mjs` entry path. */
	compileExternalModule?: (moduleDir: string, id: string, bustCache: boolean) => Promise<string>;
	onWarn?: (message: string) => void;
}

/**
 * Normalizes an opaque capability key (`'nightLight'`, `'night_light'`, `'shell.night-light'`)
 * into its canonical short kebab-case key (`'night-light'`).
 */
export function normalizeCapabilityKey(rawKey: ServiceKey): string {
	const raw = String(rawKey).trim();
	const stripped = raw.startsWith('shell.') ? raw.slice('shell.'.length) : raw;
	return stripped
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/[_\s]+/g, '-')
		.toLowerCase();
}

/** Normalizes a module's `provides` declaration into a deduplicated list of canonical keys. */
export function normalizeProvidesList(
	provides?: ServiceKey | readonly ServiceKey[]
): string[] {
	if (!provides) return [];
	const arr = Array.isArray(provides) ? provides : [provides];
	const out: string[] = [];
	for (const raw of arr) {
		if (typeof raw !== 'string' || !raw.trim()) continue;
		const norm = normalizeCapabilityKey(raw);
		if (norm && !out.includes(norm)) out.push(norm);
	}
	return out;
}

function defaultListDirSync(dirPath: string): string[] {
	const Gio = getHostGI('Gio', '2.0');
	if (Gio?.File) {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			if (!dir.query_exists(null)) return [];
			const enumerator = dir.enumerate_children(
				'standard::name',
				Gio.FileQueryInfoFlags.NONE,
				null
			);
			const out: string[] = [];
			while (true) {
				const info = enumerator.next_file(null);
				if (!info) break;
				out.push(String(info.get_name()));
			}
			enumerator.close(null);
			return out;
		} catch {
			return [];
		}
	}

	const fs = getNodeBuiltin<typeof import('node:fs')>('node:fs');
	if (fs) {
		try {
			return fs.readdirSync(dirPath);
		} catch {
			return [];
		}
	}

	return [];
}

function unwrapDefault<T>(mod: any): T {
	if (mod && typeof mod === 'object' && 'default' in mod && mod.default !== undefined) {
		return mod.default as T;
	}
	return mod as T;
}

function mergeAndValidateModuleDef(
	raw: unknown,
	manifest: ModuleManifest | undefined,
	expectedId?: string
): { ok: true; def: ModuleDef<any> } | { ok: false; reason: string } {
	let behavior = unwrapDefault<any>(raw);
	if (typeof behavior === 'function') {
		const modObj = raw && typeof raw === 'object' ? (raw as Record<string, any>) : {};
		if (
			modObj.surfaces ||
			typeof modObj.start === 'function' ||
			modObj.settings ||
			modObj.commands ||
			modObj.style
		) {
			const extracted: Record<string, any> = {};
			for (const [k, v] of Object.entries(modObj)) {
				if (k !== 'default') extracted[k] = v;
			}
			behavior = extracted;
		} else {
			// Single-file `.svelte` drop-in component: auto-bind to pill (when panel/bar section meta exists) or overlay.
			const slot = manifest?.meta?.defaultSection ? 'pill' : 'overlay';
			const comp = behavior;
			behavior = { surfaces: { [slot]: () => Promise.resolve(comp) } };
		}
	}
	if (!behavior || typeof behavior !== 'object') {
		return { ok: false, reason: 'Module did not export a valid behavior/ModuleDef object' };
	}

	const merged: Record<string, any> = manifest
		? { ...behavior, ...manifest, apiVersion: manifest.apiVersion ?? behavior.apiVersion ?? HOST_API_VERSION }
		: { ...behavior, apiVersion: behavior.apiVersion ?? HOST_API_VERSION };

	if (merged.apiVersion !== HOST_API_VERSION) {
		return {
			ok: false,
			reason: `Incompatible apiVersion "${String(merged.apiVersion)}" (host requires apiVersion: ${HOST_API_VERSION})`
		};
	}
	if (typeof merged.id !== 'string' || !merged.id.trim()) {
		return { ok: false, reason: 'Module is missing a non-empty string "id" (in manifest.json)' };
	}
	if (expectedId && merged.id !== expectedId) {
		return {
			ok: false,
			reason: `Module id "${merged.id}" does not match expected module id "${expectedId}"`
		};
	}
	return { ok: true, def: merged as ModuleDef<any> };
}

/**
 * Installs (or merges into) the shared singleton runtime bridge on `globalThis.__SHELL_RUNTIME__`,
 * allowing externally compiled user modules to share the single Svelte 5, GTK, Host, and UI runtime.
 */
export function installRuntimeBridge(
	exports: Partial<Omit<ShellRuntimeBridge, 'apiVersion'>> & Record<string, unknown>
): ShellRuntimeBridge {
	const g = globalThis as Record<string, any>;
	const existing = (g[SHELL_RUNTIME_GLOBAL_KEY] ?? {}) as Record<string, unknown>;
	const merged: Record<string, unknown> = {
		...existing,
		apiVersion: HOST_API_VERSION
	};
	for (const [key, value] of Object.entries(exports)) {
		if (key === 'apiVersion' || value === undefined) continue;
		merged[key] = value;
	}
	const bridge = Object.freeze(merged) as ShellRuntimeBridge;
	g[SHELL_RUNTIME_GLOBAL_KEY] = bridge;
	return bridge;
}

/** Retrieves the currently installed shared runtime bridge from `globalThis.__SHELL_RUNTIME__`. */
export function getRuntimeBridge(): ShellRuntimeBridge | undefined {
	const g = globalThis as Record<string, any>;
	return g[SHELL_RUNTIME_GLOBAL_KEY] as ShellRuntimeBridge | undefined;
}

interface InternalBuiltinEntry {
	readonly id: string;
	readonly manifest?: ModuleManifest;
	readonly load: BuiltinModuleLoaderFn;
	readonly provides: readonly string[];
	readonly priority: number;
}

interface DiscoveredDropin {
	id: string;
	dirName: string;
	moduleDir: string;
	entryFile: string;
	entryPath: string;
	manifest?: ModuleManifest;
}

const IGNORED_DROPIN_SUBDIRS = new Set(['dist', 'native', 'node_modules', '__pycache__']);

/** Lazy registry, manifest store, capability index, and user-override cascade loader for Layer-1 Host modules. */
export class ModuleLoader {
	private readonly userConfigRoot: string;
	private readonly moduleRoots: readonly string[];
	private readonly explicitModuleRootsOption: boolean;
	private readonly explicitTrustedRootsOption: boolean;
	private readonly userWritableRoots: ReadonlySet<string>;
	private readonly trustedRoots: ReadonlySet<string>;
	private readonly fileExists: (filePath: string) => boolean;
	private readonly listDir: (dirPath: string) => string[];
	private readonly readFile: (filePath: string) => string | null;
	private readonly importer: (url: string) => Promise<any>;
	private readonly beforeExternalImport?: () => Promise<void> | void;
	private readonly compileExternalModule?: (
		moduleDir: string,
		id: string,
		bustCache: boolean
	) => Promise<string>;
	private readonly onWarn: (message: string) => void;

	private readonly builtinModules = new Map<string, InternalBuiltinEntry>();
	private readonly capabilityIndex = new Map<string, Set<string>>();
	private readonly rootDirCache = new Map<string, { entries: string[]; at: number }>();
	private readonly discoveredRootDropinsCache = new Map<
		string,
		{ entries: readonly DiscoveredDropin[]; at: number }
	>();
	private readonly dropinModuleCache = new Map<
		string,
		{
			result: {
				moduleDir: string;
				entryFile: string;
				entryPath: string;
				rootIndex: number;
				manifest?: ModuleManifest;
			} | null;
			at: number;
		}
	>();
	private static readonly USER_DIR_CACHE_TTL_MS = 2000;
	private cacheBustSeq = 0;

	constructor(options: ModuleLoaderOptions = {}) {
		this.userConfigRoot = (
			options.userConfigRoot ?? `${getUserConfigDir().replace(/\/+$/, '')}/sauce`
		).replace(/\/+$/, '');
		const userModulesDir = `${this.userConfigRoot}/modules`;
		const userDataModulesDir = `${getUserDataDir().replace(/\/+$/, '')}/sauce/modules`;
		this.userWritableRoots = new Set([userModulesDir, userDataModulesDir]);
		this.explicitModuleRootsOption = options.moduleRoots !== undefined;
		this.explicitTrustedRootsOption = options.trustedModuleRoots !== undefined;

		const envRoots =
			!options.moduleRoots && options.userConfigRoot === undefined ? getEnvModuleRoots() : [];
		const rawRoots = options.moduleRoots ?? [
			...envRoots,
			userModulesDir,
			userDataModulesDir,
			'/usr/share/sauce/modules'
		];
		const dedupedRoots: string[] = [];
		for (const r of rawRoots) {
			const clean = r.replace(/\/+$/, '');
			if (clean && !dedupedRoots.includes(clean)) dedupedRoots.push(clean);
		}
		this.moduleRoots = dedupedRoots;

		const trusted = new Set<string>();
		const rawTrusted = [...(options.trustedModuleRoots ?? []), '/usr/share/sauce/modules'];
		for (const r of rawTrusted) {
			const clean = r.replace(/\/+$/, '');
			if (clean && !this.userWritableRoots.has(clean)) trusted.add(clean);
		}
		this.trustedRoots = trusted;

		this.fileExists = options.fileExists ?? fileExistsSync;
		this.listDir = options.listDir ?? defaultListDirSync;
		this.readFile = options.readFile ?? readTextFileSync;
		this.importer = options.importer ?? dynamicImport;
		this.beforeExternalImport = options.beforeExternalImport;
		this.compileExternalModule = options.compileExternalModule;
		this.onWarn = options.onWarn ?? ((msg) => logHostWarn('shell-host', msg));
	}

	registerModule(
		id: string,
		loaderOrReg: BuiltinModuleLoaderFn | BuiltinModuleRegistration,
		meta?: { manifest?: ModuleManifest; provides?: ServiceKey | readonly ServiceKey[]; priority?: number }
	): void {
		const isFn = typeof loaderOrReg === 'function';
		const load = isFn ? loaderOrReg : loaderOrReg.load;
		const manifest = isFn ? meta?.manifest : (loaderOrReg.manifest ?? meta?.manifest);
		const provides = normalizeProvidesList(
			manifest?.provides ?? (isFn ? meta?.provides : (loaderOrReg.provides ?? meta?.provides))
		);
		const priority =
			manifest?.priority ??
			(isFn ? (meta?.priority ?? 0) : (loaderOrReg.priority ?? meta?.priority ?? 0));

		const prev = this.builtinModules.get(id);
		if (prev) {
			for (const cap of prev.provides) {
				this.capabilityIndex.get(cap)?.delete(id);
			}
		}

		this.builtinModules.set(id, { id, manifest, load, provides, priority });
		for (const cap of provides) {
			let set = this.capabilityIndex.get(cap);
			if (!set) {
				set = new Set();
				this.capabilityIndex.set(cap, set);
			}
			set.add(id);
		}
	}

	registerModules(
		map: Record<string, BuiltinModuleLoaderFn | BuiltinModuleRegistration>
	): void {
		for (const [id, entry] of Object.entries(map)) {
			this.registerModule(id, entry);
		}
	}

	invalidateCache(): void {
		this.rootDirCache.clear();
		this.discoveredRootDropinsCache.clear();
		this.dropinModuleCache.clear();
	}

	hasModule(id: string, opts?: { bustCache?: boolean }): boolean {
		if (opts?.bustCache) {
			this.invalidateCache();
		}
		return this.builtinModules.has(id) || this.resolveDropinModule(id) !== null;
	}

	getUserModulesDir(): string {
		return `${this.userConfigRoot}/modules`;
	}

	getModuleDir(id: string): string | undefined {
		return this.resolveDropinModule(id)?.moduleDir;
	}

	getManifest(id: string): ModuleManifest | undefined {
		return this.resolveDropinModule(id)?.manifest ?? this.builtinModules.get(id)?.manifest;
	}

	getProvides(id: string): readonly string[] {
		const dropin = this.resolveDropinModule(id);
		if (dropin?.manifest) return normalizeProvidesList(dropin.manifest.provides);
		return this.builtinModules.get(id)?.provides ?? [];
	}

	listRegisteredModules(): string[] {
		const ids = new Set<string>(this.builtinModules.keys());
		for (const rootDir of this.moduleRoots) {
			for (const entry of this.discoverRootDropins(rootDir)) {
				ids.add(entry.id);
			}
		}
		return [...ids].sort();
	}

	/** @deprecated Use `registerModule` — all modules are replaceable. */
	registerBuiltinModule(
		id: string,
		loaderOrReg: BuiltinModuleLoaderFn | BuiltinModuleRegistration,
		meta?: { manifest?: ModuleManifest; provides?: ServiceKey | readonly ServiceKey[]; priority?: number }
	): void {
		this.registerModule(id, loaderOrReg, meta);
	}

	/** @deprecated Use `registerModules` — all modules are replaceable. */
	registerBuiltinModules(
		map: Record<string, BuiltinModuleLoaderFn | BuiltinModuleRegistration>
	): void {
		this.registerModules(map);
	}

	/** @deprecated Use `hasModule`. */
	hasBuiltinModule(id: string): boolean {
		return this.hasModule(id);
	}

	/** @deprecated Use `getManifest`. */
	getBuiltinManifest(id: string): ModuleManifest | undefined {
		return this.getManifest(id);
	}

	/** @deprecated Use `getProvides`. */
	getBuiltinProvides(id: string): readonly string[] {
		return this.getProvides(id);
	}

	/** @deprecated Use `listRegisteredModules`. */
	listBuiltinModules(): string[] {
		return this.listRegisteredModules();
	}

	getUserModulePath(id: string): string {
		return `${this.userConfigRoot}/modules/${id}/index.mjs`;
	}

	private readSiblingManifest(entryPath: string, fallbackId: string): ModuleManifest | undefined {
		const dir = entryPath.replace(/\/[^/]+$/, '');
		const raw = this.readFile(`${dir}/manifest.json`);
		if (!raw) return undefined;
		try {
			const parsed = JSON.parse(raw) as ModuleManifest;
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
			return {
				...parsed,
				id: typeof parsed.id === 'string' && parsed.id.trim() ? parsed.id.trim() : fallbackId
			};
		} catch (err) {
			this.onWarn(
				`Invalid manifest.json next to "${entryPath}": ${err instanceof Error ? err.message : String(err)}`
			);
			return undefined;
		}
	}

	private listRootDirCached(dirPath: string): string[] {
		const now = Date.now();
		const cached = this.rootDirCache.get(dirPath);
		if (cached && now - cached.at < ModuleLoader.USER_DIR_CACHE_TTL_MS) {
			return cached.entries;
		}
		const entries = this.listDir(dirPath);
		this.rootDirCache.set(dirPath, { entries, at: now });
		return entries;
	}

	private resolveDropinEntry(moduleDir: string): string | null {
		for (const candidate of DROPIN_ENTRY_CANDIDATES) {
			if (this.fileExists(`${moduleDir}/${candidate}`)) {
				return candidate;
			}
		}
		return null;
	}

	private discoverRootDropins(rootDir: string): readonly DiscoveredDropin[] {
		const now = Date.now();
		const cached = this.discoveredRootDropinsCache.get(rootDir);
		if (cached && now - cached.at < ModuleLoader.USER_DIR_CACHE_TTL_MS) {
			return cached.entries;
		}
		const discovered: DiscoveredDropin[] = [];
		const seenIds = new Set<string>();
		const pushDropin = (modDir: string, dirName: string, entryFile: string) => {
			const entryPath = `${modDir}/${entryFile}`;
			const manifest = this.readSiblingManifest(entryPath, dirName);
			const modId =
				typeof manifest?.id === 'string' && manifest.id.trim().length > 0
					? manifest.id.trim()
					: dirName;
			if (seenIds.has(modId)) return;
			seenIds.add(modId);
			discovered.push({
				id: modId,
				dirName,
				moduleDir: modDir,
				entryFile,
				entryPath,
				manifest
			});
		};

		for (const entryName of this.listRootDirCached(rootDir)) {
			if (!entryName || entryName.startsWith('.') || IGNORED_DROPIN_SUBDIRS.has(entryName)) {
				continue;
			}
			const entryDir = `${rootDir}/${entryName}`;
			const directEntry = this.resolveDropinEntry(entryDir);
			if (directEntry) {
				pushDropin(entryDir, entryName, directEntry);
				continue;
			}
			// Support 1-level grouping subdirs (e.g. `src/modules/applets/audio-input/`) when not a broken module dir
			if (this.fileExists(`${entryDir}/manifest.json`)) continue;
			for (const subName of this.listRootDirCached(entryDir)) {
				if (!subName || subName.startsWith('.') || IGNORED_DROPIN_SUBDIRS.has(subName)) {
					continue;
				}
				const subDir = `${entryDir}/${subName}`;
				const subEntry = this.resolveDropinEntry(subDir);
				if (subEntry) {
					pushDropin(subDir, subName, subEntry);
				}
			}
		}

		this.discoveredRootDropinsCache.set(rootDir, { entries: discovered, at: now });
		return discovered;
	}

	private resolveDropinModule(id: string): {
		moduleDir: string;
		entryFile: string;
		entryPath: string;
		rootIndex: number;
		manifest?: ModuleManifest;
	} | null {
		const now = Date.now();
		const cached = this.dropinModuleCache.get(id);
		if (cached && now - cached.at <= ModuleLoader.USER_DIR_CACHE_TTL_MS) {
			return cached.result;
		}
		for (let i = 0; i < this.moduleRoots.length; i++) {
			const rootDir = this.moduleRoots[i];
			const moduleDir = `${rootDir}/${id}`;
			const entryFile = this.resolveDropinEntry(moduleDir);
			if (entryFile) {
				const entryPath = `${moduleDir}/${entryFile}`;
				const manifest = this.readSiblingManifest(entryPath, id);
				const found = { moduleDir, entryFile, entryPath, rootIndex: i, manifest };
				this.dropinModuleCache.set(id, { result: found, at: now });
				return found;
			}
			const rootEntries = this.discoverRootDropins(rootDir);
			const nested =
				rootEntries.find((entry) => entry.id === id) ??
				rootEntries.find((entry) => entry.dirName === id);
			if (nested) {
				const found = {
					moduleDir: nested.moduleDir,
					entryFile: nested.entryFile,
					entryPath: nested.entryPath,
					rootIndex: i,
					manifest: nested.manifest
				};
				this.dropinModuleCache.set(id, { result: found, at: now });
				return found;
			}
		}
		this.dropinModuleCache.set(id, { result: null, at: now });
		return null;
	}

	/**
	 * Discovers all built-in and userspace drop-in modules (`<root>/<id>/manifest.json` + entry)
	 * declaring `provides` for `rawKey`, ordered by descending `priority`.
	 */
	getCapabilityCandidates(rawKey: ServiceKey): CapabilityCandidate[] {
		const cap = normalizeCapabilityKey(rawKey);
		const byId = new Map<string, CapabilityCandidate>();

		const builtinIds = this.capabilityIndex.get(cap);
		if (builtinIds) {
			for (const id of builtinIds) {
				const entry = this.builtinModules.get(id);
				if (!entry) continue;
				byId.set(id, {
					id,
					capability: cap,
					priority: entry.priority
				});
			}
		}

		const seenRootModules = new Set<string>();
		for (const rootDir of this.moduleRoots) {
			for (const dropin of this.discoverRootDropins(rootDir)) {
				const modId = dropin.id;
				if (!modId || modId.startsWith('.') || seenRootModules.has(modId)) continue;
				seenRootModules.add(modId);

				const { entryPath, manifest } = dropin;
				const existing = byId.get(modId);
				if (existing) {
					if (!manifest || normalizeProvidesList(manifest.provides).includes(cap)) {
						byId.set(modId, { ...existing, userPath: entryPath });
					}
					continue;
				}

				if (!manifest) continue;
				const caps = normalizeProvidesList(manifest.provides);
				if (!caps.includes(cap)) continue;
				byId.set(modId, {
					id: modId,
					capability: cap,
					priority: typeof manifest.priority === 'number' ? manifest.priority : 100,
					userPath: entryPath
				});
			}
		}

		return [...byId.values()].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
	}

	private async importPath(filePath: string, bustCache: boolean): Promise<any> {
		if (this.beforeExternalImport) {
			await this.beforeExternalImport();
		}
		const qIdx = filePath.indexOf('?');
		const fsPath = qIdx >= 0 ? filePath.slice(0, qIdx) : filePath;
		const query = qIdx >= 0 ? filePath.slice(qIdx) : '';
		const baseUrl = toFileUrl(fsPath);
		const url = query
			? `${baseUrl}${query}`
			: bustCache
				? `${baseUrl}?v=${Date.now()}-${++this.cacheBustSeq}`
				: baseUrl;
		return this.importer(url);
	}

	private resolveDropinSource(rootIndex: number): 'user' | 'builtin' {
		const rootDir = this.moduleRoots[rootIndex] ?? '';
		if (this.userWritableRoots.has(rootDir)) return 'user';
		if (this.trustedRoots.has(rootDir)) return 'builtin';
		if (!this.explicitTrustedRootsOption && this.explicitModuleRootsOption) {
			return rootIndex === 0 ? 'user' : 'builtin';
		}
		return 'user';
	}

	/** Unregisters any component CSS sheets registered by a compiled userspace module. */
	unregisterModuleComponentCss(id: string): void {
		unregisterModuleComponentCssIds(id);
	}

	async loadModule<TConfig = Record<string, unknown>>(
		id: string,
		opts: { from?: string; bustCache?: boolean } = {}
	): Promise<LoadedModuleResult<TConfig>> {
		const bustCache = Boolean(opts.bustCache);
		if (bustCache) {
			this.unregisterModuleComponentCss(id);
			this.rootDirCache.clear();
			this.discoveredRootDropinsCache.clear();
			this.dropinModuleCache.clear();
		}

		if (opts.from) {
			const manifest = this.readSiblingManifest(opts.from, id);
			let loadTarget = opts.from;
			if (
				this.compileExternalModule &&
				/\.(?:svelte|ts|svelte\.js)$/i.test(opts.from)
			) {
				const slash = opts.from.lastIndexOf('/');
				const dir = slash > 0 ? opts.from.slice(0, slash) : '.';
				loadTarget = await this.compileExternalModule(dir, id, bustCache);
			}
			const raw = await this.importPath(loadTarget, bustCache);
			const validated = mergeAndValidateModuleDef(raw, manifest, id);
			if (!validated.ok) {
				throw new Error(
					`Failed to load module "${id}" from explicit path "${opts.from}": ${validated.reason}`
				);
			}
			return {
				def: validated.def as ModuleDef<TConfig>,
				source: 'explicit',
				path: opts.from
			};
		}

		const dropin = this.resolveDropinModule(id);
		if (dropin) {
			try {
				const builtinEntry = this.builtinModules.get(id);
				const manifest = dropin.manifest ?? builtinEntry?.manifest;
				const importTarget = this.compileExternalModule
					? await this.compileExternalModule(dropin.moduleDir, id, bustCache)
					: dropin.entryPath;
				const raw = await this.importPath(importTarget, bustCache);
				const validated = mergeAndValidateModuleDef(raw, manifest, id);
				if (validated.ok) {
					return {
						def: validated.def as ModuleDef<TConfig>,
						source: this.resolveDropinSource(dropin.rootIndex),
						path: dropin.entryPath
					};
				}
				this.onWarn(
					`Userspace module "${dropin.entryPath}" rejected (${validated.reason}); falling back to built-in module "${id}".`
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (!this.builtinModules.has(id)) {
					throw new Error(`Failed loading userspace module "${id}" from "${dropin.entryPath}": ${msg}`, {
						cause: err
					});
				}
				this.onWarn(
					`Failed to import userspace override "${dropin.entryPath}" (${msg}); falling back to built-in module "${id}".`
				);
			}
		}

		const builtin = this.builtinModules.get(id);
		if (!builtin) {
			throw new Error(
				`Module "${id}" not found. Checked userspace roots (${this.moduleRoots.join(', ')}) and built-in catalog.`
			);
		}
		const raw = await builtin.load();
		const validated = mergeAndValidateModuleDef(raw, builtin.manifest, id);
		if (!validated.ok) {
			throw new Error(`Built-in module "${id}" failed validation: ${validated.reason}`);
		}
		return {
			def: validated.def as ModuleDef<TConfig>,
			source: 'builtin'
		};
	}
}
