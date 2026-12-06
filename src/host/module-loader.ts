/**
 * Layer-1 Lazy Module Loader with Manifest-First Metadata, User Override Cascade,
 * Capability Indexing, Cache-Busted Hot-Swap, and Shared Runtime Bridge (`globalThis.__SHELL_RUNTIME__`).
 *
 * Uses strictly opaque string module IDs and capability keys — ZERO desktop knowledge.
 * Built-in modules (from `#modules/catalog`) and user modules (`~/.config/shell/modules/<id>/`)
 * share the exact same `manifest.json` + `index` behavior merge contract.
 */

import {
	dynamicImport,
	fileExistsSync,
	getHostGI,
	getNodeBuiltin,
	getUserConfigDir,
	readTextFileSync,
	toFileUrl
} from './env.ts';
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
	fileExists?: (filePath: string) => boolean;
	listDir?: (dirPath: string) => string[];
	readFile?: (filePath: string) => string | null;
	importer?: (url: string) => Promise<any>;
	/** Called lazily right before importing an external (`from=` or user) module. */
	beforeExternalImport?: () => Promise<void> | void;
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
	const behavior = unwrapDefault<any>(raw);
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

/** Lazy registry, manifest store, capability index, and user-override cascade loader for Layer-1 Host modules. */
export class ModuleLoader {
	private readonly userConfigRoot: string;
	private readonly fileExists: (filePath: string) => boolean;
	private readonly listDir: (dirPath: string) => string[];
	private readonly readFile: (filePath: string) => string | null;
	private readonly importer: (url: string) => Promise<any>;
	private readonly beforeExternalImport?: () => Promise<void> | void;
	private readonly onWarn: (message: string) => void;

	private readonly builtinModules = new Map<string, InternalBuiltinEntry>();
	private readonly capabilityIndex = new Map<string, Set<string>>();
	private userModulesDirCache: { dir: string; entries: string[]; at: number } | null = null;
	private static readonly USER_DIR_CACHE_TTL_MS = 2000;
	private cacheBustSeq = 0;

	constructor(options: ModuleLoaderOptions = {}) {
		this.userConfigRoot = (
			options.userConfigRoot ?? `${getUserConfigDir().replace(/\/+$/, '')}/shell`
		).replace(/\/+$/, '');
		this.fileExists = options.fileExists ?? fileExistsSync;
		this.listDir = options.listDir ?? defaultListDirSync;
		this.readFile = options.readFile ?? readTextFileSync;
		this.importer = options.importer ?? dynamicImport;
		this.beforeExternalImport = options.beforeExternalImport;
		this.onWarn = options.onWarn ?? ((msg) => console.warn(`[shell-host] ${msg}`));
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

	hasModule(id: string): boolean {
		return this.builtinModules.has(id);
	}

	getManifest(id: string): ModuleManifest | undefined {
		return this.builtinModules.get(id)?.manifest;
	}

	getProvides(id: string): readonly string[] {
		return this.builtinModules.get(id)?.provides ?? [];
	}

	listRegisteredModules(): string[] {
		return [...this.builtinModules.keys()].sort();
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

	private listUserModulesDirCached(dirPath: string): string[] {
		const now = Date.now();
		if (
			this.userModulesDirCache &&
			this.userModulesDirCache.dir === dirPath &&
			now - this.userModulesDirCache.at < ModuleLoader.USER_DIR_CACHE_TTL_MS
		) {
			return this.userModulesDirCache.entries;
		}
		const entries = this.listDir(dirPath);
		this.userModulesDirCache = { dir: dirPath, entries, at: now };
		return entries;
	}

	/**
	 * Discovers all built-in and user modules (`~/.config/shell/modules/<id>/manifest.json`)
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

		const userModulesDir = `${this.userConfigRoot}/modules`;
		for (const modId of this.listUserModulesDirCached(userModulesDir)) {
			if (!modId || modId.startsWith('.')) continue;
			const indexPath = `${userModulesDir}/${modId}/index.mjs`;
			if (!this.fileExists(indexPath)) continue;

			const existing = byId.get(modId);
			if (existing) {
				byId.set(modId, { ...existing, userPath: indexPath });
				continue;
			}

			const manifest = this.readSiblingManifest(indexPath, modId);
			if (!manifest) continue;
			const caps = normalizeProvidesList(manifest.provides);
			if (!caps.includes(cap)) continue;
			byId.set(modId, {
				id: modId,
				capability: cap,
				priority: typeof manifest.priority === 'number' ? manifest.priority : 100,
				userPath: indexPath
			});
		}

		return [...byId.values()].sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
	}

	private async importPath(filePath: string, bustCache: boolean): Promise<any> {
		if (this.beforeExternalImport) {
			await this.beforeExternalImport();
		}
		const baseUrl = toFileUrl(filePath);
		const url = bustCache ? `${baseUrl}?v=${Date.now()}-${++this.cacheBustSeq}` : baseUrl;
		return this.importer(url);
	}

	async loadModule<TConfig = Record<string, unknown>>(
		id: string,
		opts: { from?: string; bustCache?: boolean } = {}
	): Promise<LoadedModuleResult<TConfig>> {
		const bustCache = Boolean(opts.bustCache);

		if (opts.from) {
			const manifest = this.readSiblingManifest(opts.from, id);
			const raw = await this.importPath(opts.from, bustCache);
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

		const userPath = this.getUserModulePath(id);
		if (this.fileExists(userPath)) {
			try {
				const manifest = this.readSiblingManifest(userPath, id);
				const raw = await this.importPath(userPath, bustCache);
				const validated = mergeAndValidateModuleDef(raw, manifest, id);
				if (validated.ok) {
					return {
						def: validated.def as ModuleDef<TConfig>,
						source: 'user',
						path: userPath
					};
				}
				this.onWarn(
					`User module override "${userPath}" rejected (${validated.reason}); falling back to built-in module "${id}".`
				);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				this.onWarn(
					`Failed to import user module override "${userPath}" (${msg}); falling back to built-in module "${id}".`
				);
			}
		}

		const builtin = this.builtinModules.get(id);
		if (!builtin) {
			throw new Error(
				`Module "${id}" not found. Checked user path "${userPath}" and built-in module catalog.`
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
