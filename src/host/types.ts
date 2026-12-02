/**
 * Core Layer-1 Host Runtime types and lightweight resource scoping primitives.
 *
 * Pure TypeScript — ZERO desktop features, ZERO module IDs, ZERO D-Bus daemons.
 * Exactly ONE domain concept exists in the shell: **modules**.
 * - Static metadata, capabilities, dependencies, and build artifacts live in `manifest.json` (`ModuleManifest`).
 * - Executable runtime hooks live in `index.ts` / `index.svelte.ts` (`ModuleBehavior`).
 * - At runtime, `ModuleLoader` merges `ModuleManifest + ModuleBehavior` into `ModuleDef`.
 */

import type { ModuleSettingsContribution } from './settings.ts';

/** Current Host Module API version. */
export const HOST_API_VERSION = 1 as const;

/** Host API version literal. */
export type HostApiVersion = typeof HOST_API_VERSION;

/** Disposer returned by event/capability subscription methods. */
export type Unsubscribe = () => void;

/** Opaque string key identifying a shared service capability (e.g. `'audio'`, `'compositor'`). */
export type ServiceKey = string;

/** Presentation surface mode for interactive module UI panels. */
export type PresentationMode = 'popover' | 'subpage' | 'tab' | 'standalone' | 'settings';

/** Canonical UI surface slot kinds a module may export. */
export type ModuleSurfaceKind = 'pill' | 'tile' | 'panel' | 'overlay';

/** Normalized external CLI binary dependency used by `binaries.ts` and `shell check`. */
export interface BinaryDependency {
	readonly bin: string;
	readonly alternatives?: readonly string[];
	readonly required?: boolean;
	readonly purpose?: string;
	readonly fallback?: string;
}

/** Binary dependency entry written inside `manifest.json` (`requires.binaries` / `optional.binaries`). */
export type ManifestBinaryDep =
	| string
	| {
			readonly bin: string;
			readonly alternatives?: readonly string[];
			readonly purpose?: string;
			readonly fallback?: string;
	  };

/** D-Bus daemon dependency entry written inside `manifest.json` (`requires.dbus` / `optional.dbus`). */
export interface ManifestDbusDep {
	readonly id?: string;
	readonly name: string;
	readonly bus: 'system' | 'session';
	readonly service: string;
	readonly purpose?: string;
}

/** Normalized passive D-Bus daemon dependency used by `shell check`. */
export interface DbusServiceDependency {
	readonly id?: string;
	readonly name: string;
	readonly bus: 'system' | 'session';
	readonly dbusName: string;
	readonly purpose?: string;
	readonly required?: boolean;
}

/** Structured dependency group shared by both `requires` and `optional` in `manifest.json`. */
export interface ModuleDependencyGroup {
	readonly capabilities?: readonly ServiceKey[];
	readonly binaries?: readonly ManifestBinaryDep[];
	readonly dbus?: readonly ManifestDbusDep[];
}

/** Declarative display and layout metadata for a shell module. */
export interface ModuleMeta {
	readonly label: string;
	readonly icon?: string;
	readonly description?: string;
	readonly defaultSpan?: number;
	readonly defaultSection?: 'start' | 'center' | 'end';
}

/** Optional system/user provisioning hook owned by a module (`shell module setup <id>`). */
export interface ModuleSetupSpec {
	readonly script: string;
	readonly needsRoot?: boolean;
	readonly actions?: readonly string[];
	readonly description?: string;
}

/** Build-time & owned module packaging artifacts declared under `"build"` in `manifest.json`. */
export interface ModuleBuildSpec {
	readonly entry?: {
		readonly name?: string;
		readonly source: string;
		readonly args?: readonly string[];
		readonly blurRadius?: number;
		readonly env?: Readonly<Record<string, string>>;
		readonly demoEnv?: Readonly<Record<string, string>>;
	};
	readonly setup?: ModuleSetupSpec;
	readonly native?: readonly {
		readonly name: string;
		readonly sources: readonly string[];
		readonly protocols?: readonly string[];
		readonly localProtocols?: readonly string[];
		readonly pkgConfig?: readonly string[];
		readonly libs?: readonly string[];
		readonly cflags?: readonly string[];
		readonly shared?: boolean;
		readonly optional?: boolean;
		readonly description?: string;
	}[];
	readonly assets?: readonly string[];
}

/** Pure declarative static metadata stored in `<module>/manifest.json`. */
export interface ModuleManifest {
	readonly id: string;
	readonly apiVersion?: 1;
	readonly meta?: ModuleMeta;
	/** Optional opaque capability key(s) provided by this module (e.g. `'compositor'`, `'audio'`). */
	readonly provides?: ServiceKey | readonly ServiceKey[];
	/** Selection priority when auto-resolving a capability (higher wins; defaults to `0`). */
	readonly priority?: number;
	/** Hard runtime dependencies (capabilities, binaries, D-Bus services). */
	readonly requires?: ModuleDependencyGroup;
	/** Optional runtime enhancements (capabilities, binaries, D-Bus services). */
	readonly optional?: ModuleDependencyGroup;
	/** Build-time owned artifacts (native C helpers, isolated entries, setup hooks, assets). */
	readonly build?: ModuleBuildSpec;
}

/** Extracts required capability keys from a `ModuleManifest` / `ModuleDef`. */
export function getRequiredCapabilities(manifest: Pick<ModuleManifest, 'requires'>): readonly string[] {
	return manifest.requires?.capabilities ?? [];
}

/** Extracts optional capability keys from a `ModuleManifest` / `ModuleDef`. */
export function getOptionalCapabilities(manifest: Pick<ModuleManifest, 'optional'>): readonly string[] {
	return manifest.optional?.capabilities ?? [];
}

/** Extracts normalized binary dependencies (`required: true/false`) from `requires` + `optional`. */
export function getDeclaredBinaries(
	manifest: Pick<ModuleManifest, 'requires' | 'optional'>
): BinaryDependency[] {
	const out: BinaryDependency[] = [];
	const pushGroup = (items: readonly ManifestBinaryDep[] | undefined, required: boolean) => {
		for (const item of items ?? []) {
			if (typeof item === 'string') {
				out.push({ bin: item, required });
			} else {
				out.push({
					bin: item.bin,
					...(item.alternatives ? { alternatives: item.alternatives } : {}),
					required,
					...(item.purpose ? { purpose: item.purpose } : {}),
					...(item.fallback ? { fallback: item.fallback } : {})
				});
			}
		}
	};
	pushGroup(manifest.requires?.binaries, true);
	pushGroup(manifest.optional?.binaries, false);
	return out;
}

/** Extracts normalized passive D-Bus daemon dependencies (`required: true/false`) from `requires` + `optional`. */
export function getDeclaredDbusServices(
	manifest: Pick<ModuleManifest, 'requires' | 'optional'>
): DbusServiceDependency[] {
	const out: DbusServiceDependency[] = [];
	const pushGroup = (items: readonly ManifestDbusDep[] | undefined, required: boolean) => {
		for (const item of items ?? []) {
			out.push({
				...(item.id ? { id: item.id } : {}),
				name: item.name,
				bus: item.bus,
				dbusName: item.service,
				...(item.purpose ? { purpose: item.purpose } : {}),
				required
			});
		}
	};
	pushGroup(manifest.requires?.dbus, true);
	pushGroup(manifest.optional?.dbus, false);
	return out;
}

/**
 * Lightweight disposable resource tracker owned by a module or host instance.
 * Cleanups are executed in reverse (LIFO) registration order upon `dispose()`.
 */
export interface HostScope {
	readonly disposed: boolean;
	add(cleanup: () => void): () => void;
	dispose(): void;
}

/** Creates a fresh {@link HostScope} that guarantees LIFO cleanup and error isolation. */
export function createHostScope(onError?: (err: unknown) => void): HostScope {
	const cleanups: Array<() => void> = [];
	let disposed = false;

	return {
		get disposed() {
			return disposed;
		},
		add(cleanup: () => void): () => void {
			if (disposed) {
				try {
					cleanup();
				} catch (err) {
					onError?.(err);
				}
				return () => {};
			}
			cleanups.push(cleanup);
			return () => {
				const idx = cleanups.lastIndexOf(cleanup);
				if (idx >= 0) cleanups.splice(idx, 1);
			};
		},
		dispose(): void {
			if (disposed) return;
			disposed = true;
			while (cleanups.length > 0) {
				const fn = cleanups.pop()!;
				try {
					fn();
				} catch (err) {
					onError?.(err);
				}
			}
		}
	};
}

/** Standard string-argument IPC handler registered by a module. */
export type IpcHandler = (...args: string[]) => unknown | Promise<unknown>;

/** Map of method name -> handler for a module's IPC target. */
export type IpcHandlerMap = Record<string, IpcHandler>;

/** Lazy component/surface loader returning a Svelte component or GTK surface factory. */
export type ModuleSurfaceLoader = () => Promise<any>;

/** Optional lazy UI surface slots exposed by a module. */
export interface ModuleSurfaces {
	readonly pill?: ModuleSurfaceLoader;
	readonly tile?: ModuleSurfaceLoader;
	readonly panel?: ModuleSurfaceLoader;
	readonly overlay?: ModuleSurfaceLoader;
}

/** Runtime handle representing a live, started module managed by the host. */
export interface ActiveModuleHandle {
	readonly id: string;
	readonly def: ModuleDef<any>;
	readonly config: Record<string, unknown>;
	readonly ctx?: ModuleContext<any>;
	readonly provides: readonly string[];
	readonly surfaces: ModuleSurfaces;
	readonly children: readonly string[];
	readonly startedAt: number;
	stop(): Promise<void>;
}

/** Host-owned lifecycle events ONLY. All module-defined event topics are opaque strings. */
export interface HostEventMap {
	'host:started': { mode: string; modules: string[] };
	'host:stopped': void | undefined;
	'host:module-reloaded': { id: string };
	'host:module-enabled': { id: string };
	'host:module-disabled': { id: string };
	'host:module-failed': { id: string; error: string };
	'host:config-applied': { mode: string; modules: string[] };
	'host:config-error': { message: string; errors: unknown[] };
	'host:check-report': DoctorReport;
	'host:theme-changed': {
		style: string;
		label?: string;
		primary?: string;
		secondary?: string;
		isLight?: boolean;
		palette?: Record<string, string>;
		extracted?: boolean;
		notify?: boolean;
		snapshot?: unknown;
	};
	'host:external-theme-sync': {
		enabled: boolean;
		payload: Record<string, unknown>;
	};
	'host:active-monitor': { connector: string | null };
	'host:setting-changed': { moduleId: string; key: string; value: unknown };
	'host:settings-open': { page?: string; anchor?: string };
}

export type ShellEventMap = HostEventMap;
export type ShellEventName = keyof HostEventMap;

/** Execution context injected into a module's `start()`, `ipc()`, and `check()` hooks. */
export interface ModuleContext<TConfig = Record<string, unknown>> {
	readonly id: string;
	readonly config: TConfig;
	readonly scope: HostScope;
	provide<T = unknown>(key: ServiceKey, impl: T): void;
	use<T = unknown>(key: ServiceKey): T;
	useOptional<T = unknown>(key: ServiceKey): T | undefined;
	has(key: ServiceKey): boolean;
	setProtected(locked: boolean): void;
	on<K extends ShellEventName>(event: K, listener: (payload: HostEventMap[K]) => void): () => void;
	on<T = any>(event: string, listener: (payload: T) => void): () => void;
	emit<K extends ShellEventName>(
		event: K,
		...args: undefined extends HostEventMap[K]
			? [payload?: HostEventMap[K]]
			: [payload: HostEventMap[K]]
	): void;
	emit(event: string, payload?: unknown): void;
	registerIpc(handlers: IpcHandlerMap, targetName?: string): void;
	registerCss(css: string, id?: string): void;
	getChildModule(id: string): ActiveModuleHandle | undefined;
	getActiveModules(): readonly ActiveModuleHandle[];
}

/** Pure executable behavior exported by `<module>/index.{ts,svelte.ts}`. */
export interface ModuleBehavior<TConfig = Record<string, unknown>> {
	/** Optional environment probe; return `false` if this module cannot run in this environment. */
	probe?(): Promise<boolean> | boolean;
	/** Optional module-owned self-health check hook invoked by `shell check` while active. */
	readonly check?: (
		ctx: ModuleContext<TConfig>
	) => Promise<readonly DoctorCheck[]> | readonly DoctorCheck[];
	/** Optional child module expansion function returning opaque child module IDs. */
	readonly children?: (config: TConfig) => readonly string[];
	/** Lifecycle startup hook; may return a cleanup disposer (sync or async). */
	start?(
		ctx: ModuleContext<TConfig>
	): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
	/** Lazy UI surface components keyed by slot kind. */
	readonly surfaces?: ModuleSurfaces;
	/** Optional lazy CSS loader registered only while this module is active. */
	readonly style?: () => Promise<string>;
	/** Optional IPC handler factory bound when this module starts. */
	readonly ipc?: (ctx: ModuleContext<TConfig>) => IpcHandlerMap;
	/** Optional Settings schema & custom `presentation="settings"` pane declarations. */
	readonly settings?: ModuleSettingsContribution;
}

/** Complete runtime module definition (`ModuleManifest` + `ModuleBehavior`). */
export interface ModuleDef<TConfig = Record<string, unknown>>
	extends ModuleManifest,
		ModuleBehavior<TConfig> {
	readonly apiVersion: 1;
}

export type LoadSource = 'builtin' | 'user' | 'explicit' | 'module';
export type DoctorStatus = 'ok' | 'warn' | 'fail' | 'info';

export type DoctorCategory =
	| 'environment'
	| 'native'
	| 'binaries'
	| 'security'
	| 'config'
	| 'daemons'
	| 'modules';

export interface DoctorCheck {
	readonly id: string;
	readonly category: DoctorCategory;
	readonly name: string;
	readonly status: DoctorStatus;
	readonly message: string;
	readonly detail?: string;
	readonly hint?: string;
}

export interface DoctorReport {
	readonly ok: boolean;
	readonly timestamp: string;
	readonly summary: {
		readonly ok: number;
		readonly warn: number;
		readonly fail: number;
		readonly info: number;
	};
	readonly binaries?: {
		readonly available: readonly string[];
		readonly missing: readonly string[];
	};
	readonly checks: readonly DoctorCheck[];
}

export interface ShellRuntimeBridge {
	readonly apiVersion: 1;
	readonly svelte?: unknown;
	readonly gtk?: unknown;
	readonly host?: unknown;
	readonly ui?: unknown;
	readonly [specifier: string]: unknown;
}
