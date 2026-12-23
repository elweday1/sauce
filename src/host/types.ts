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

/** Canonical UI surface slot kinds a module may export (spatial families + legacy aliases). */
export type ModuleSurfaceKind = 'inline' | 'card' | 'detail' | 'pill' | 'tile' | 'panel' | 'overlay';

/** Architectural classification for a module in `manifest.json`. */
export type ModuleKind = 'ui-host' | 'service' | 'module';

/** Uniform context injected by Slot UI Hosts (`bar`, `control-center`, `dash`, etc.) into mounted surfaces. */
export interface UiHostContext {
	readonly hostId: string;
	readonly orientation: 'horizontal' | 'vertical';
	readonly density: 'compact' | 'normal' | 'touch';
	readonly editing: boolean;
	openDetail(moduleId?: string): void;
	close(): void;
}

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
	readonly mountPriority?: 'immediate' | 'deferred';
}

/** Declarative process isolation and fault-containment metadata in `manifest.json`. */
export interface ModuleProcessSpec {
	/** `'shared'` (runs inside host process, default) or `'isolated'` (dedicated OS/Wayland process). */
	readonly isolation?: 'shared' | 'isolated';
	/** Runtime fault policy: `'quarantine'` (auto-unregister on crash, default) or `'protect'` (keep active). */
	readonly onFault?: 'quarantine' | 'protect';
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

/** Architectural role of a module for humans & CLI grouping (`module.list`). */
export type ModuleRole = 'feature' | 'service' | 'style' | 'script';

/** Provenance metadata recorded when a user forks a module via `module.fork`. */
export interface ModuleForkInfo {
	readonly id: string;
	readonly version?: string;
}

export type ModuleRuntime = 'ui' | 'worker' | 'helper';

export type ModuleActivationMode = 'eager' | 'on-demand';

/** Declarative module hydration & idle UI dehydration policy in `manifest.json`. */
export interface ModuleActivationSpec {
	/** Startup policy (`'eager'` default loads on boot; `'on-demand'` stays dormant until triggered). */
	readonly mode?: ModuleActivationMode;
	/** EventBus topics that hydrate a dormant module and receive triggering payload replay. */
	readonly triggers?: readonly string[];
	/** Idle delay in ms after `ctx.setSurfaceActive(false)` before dehydrating (`0`/unset disables). */
	readonly dehydrateAfterMs?: number;
	/** Optional completion sentinel path (supports `~/` & `$XDG_CONFIG_HOME/`); missing sentinel forces eager boot unless `autoOpen === false`. */
	readonly sentinel?: string;
}

/** Pure declarative static metadata stored in `<module>/manifest.json`. */
export interface ModuleManifest {
	readonly id: string;
	readonly apiVersion?: 1;
	/** Optional architectural role (`'ui-host'` modules must not depend on domain service capabilities). */
	readonly kind?: ModuleKind;
	/** Canonical Architecture v2 role (`'feature' | 'service' | 'style' | 'script'`). */
	readonly role?: ModuleRole;
	/** Provenance metadata when forked via `module.fork <id>`. */
	readonly forkedFrom?: ModuleForkInfo;
	/** Execution runtime for module background logic (`'ui'` default, `'worker'` shared daemon, or `'helper'` native binary). */
	readonly runtime?: ModuleRuntime;
	/** Optional relative worker entrypoint (defaults to sibling `worker.ts` / `worker.mjs`). */
	readonly worker?: string;
	/** Optional on-demand hydration & idle UI dehydration policy. */
	readonly activation?: ModuleActivationSpec;
	readonly meta?: ModuleMeta;
	/** Optional opaque capability key(s) provided by this module (e.g. `'compositor'`, `'audio'`). */
	readonly provides?: ServiceKey | readonly ServiceKey[];
	/** Selection priority when auto-resolving a capability (higher wins; defaults to `0`). */
	readonly priority?: number;
	/** Hard runtime dependencies (capabilities, binaries, D-Bus services). */
	readonly requires?: ModuleDependencyGroup;
	/** Optional runtime enhancements (capabilities, binaries, D-Bus services). */
	readonly optional?: ModuleDependencyGroup;
	/** Declarative process isolation & fault-containment controls. */
	readonly process?: ModuleProcessSpec;
	/** Build-time owned artifacts (native C helpers, isolated entries, setup hooks, assets). */
	readonly build?: ModuleBuildSpec;
}

/** Resolves explicit `ModuleRole` (throws if missing — all modules must declare `role` in `manifest.json`). */
export function resolveModuleRole(manifest: Pick<ModuleManifest, 'role'>): ModuleRole {
	if (!manifest.role) {
		throw new Error('Module manifest is missing required "role" field (expected feature|service|style|script).');
	}
	return manifest.role;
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

export interface IpcActionMeta {
	readonly label?: string;
	readonly description?: string;
	readonly argsHint?: string;
	readonly bindable?: boolean;
	readonly phrases?: readonly string[];
}

export interface IpcActionDescriptor {
	readonly target: string;
	readonly method: string;
	readonly command: string;
	readonly label: string;
	readonly description?: string;
	readonly argsHint?: string;
	readonly bindable: boolean;
	readonly phrases?: readonly string[];
}

export type IpcActionMetaMap = Record<string, IpcActionMeta>;

/** Map of method name -> handler for a module's IPC target. */
export type IpcHandlerMap = Record<string, IpcHandler>;

/** Lazy component/surface loader returning a Svelte component or GTK surface factory. */
export type ModuleSurfaceLoader = () => Promise<any>;

/** Optional lazy UI surface slots exposed by a module (spatial families + backwards-compatible aliases). */
export interface ModuleSurfaces {
	/** 1D strip item (Bar / compact strip — fixed cross-axis, variable width). */
	readonly inline?: ModuleSurfaceLoader;
	/** 2D bounded widget (Control Center / Dash / Lock — declares grid spans). */
	readonly card?: ModuleSurfaceLoader;
	/** Unbounded detail/inspector view (Popover / Subpage / Tab / Settings pane). */
	readonly detail?: ModuleSurfaceLoader;
	readonly pill?: ModuleSurfaceLoader;
	readonly tile?: ModuleSurfaceLoader;
	readonly panel?: ModuleSurfaceLoader;
	readonly overlay?: ModuleSurfaceLoader;
}

/** Runtime handle representing a live, started module managed by the host. */
export interface ActiveModuleHandle {
	readonly id: string;
	readonly def: ModuleDef<any>;
	readonly manifest?: ModuleManifest;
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
	'host:module-reloaded': { id: string; moduleId?: string };
	'host:module-reload-error': { id: string; moduleId: string; error: string };
	'host:module-enabled': { id: string };
	'host:module-disabled': { id: string };
	'host:module-hydrated': { id: string; trigger?: string; reason?: string };
	'host:module-dehydrated': { id: string; reason?: string };
	'host:memory-trim': { source?: string };
	'host:module-failed': { id: string; error: string };
	'host:module-quarantined': { id: string; phase: string; error: string; faultCount: number };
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
	'host:settings-open': { page?: string; anchor?: string; search?: string };
	'host:topic-registered': { topic: string; moduleId: string; meta: Readonly<Record<string, unknown>> };
	'host:topic-unregistered': { topic: string; moduleId: string; meta: Readonly<Record<string, unknown>> };
	'worker:ready': { pid: number | null; crashCount: number };
	'worker:restarting': { crashCount: number; backoffMs: number };
}

export type WorkerRuntimeKind = 'bun-aot' | 'bun-compiled' | 'bun' | 'node';

export interface WorkerRuntimeStatus {
	readonly running: boolean;
	readonly pid: number | null;
	readonly crashCount: number;
	readonly loadedModules: readonly string[];
	readonly runtime?: WorkerRuntimeKind;
}

export interface WorkerEventMessage<T = unknown> {
	readonly topic: string;
	readonly payload: T;
}

export type WorkerRpcHandler = (
	method: string,
	payload: Record<string, unknown>
) => unknown | Promise<unknown>;

export interface WorkerRuntimeBridge {
	readonly running: boolean;
	readonly pid: number | null;
	readonly crashCount: number;
	call<T = unknown>(service: string, method: string, ...args: unknown[]): Promise<T>;
	subscribe(service: string, listener: (msg: WorkerEventMessage) => void): Unsubscribe;
	registerRpcHandler(service: string, handler: WorkerRpcHandler): Unsubscribe;
	restart(): Promise<boolean>;
	status(): WorkerRuntimeStatus;
}

/** Opaque topic declaration registered by a module via `ctx.register(topic, opts)`. */
export interface RegisteredTopicEntry {
	readonly topic: string;
	readonly moduleId: string;
	readonly meta: Readonly<Record<string, unknown>>;
}

/**
 * Live lifecycle handle returned when emitting an event via an {@link EventEmitter}.
 * Supports in-place updates (`emit`), replace-on-chain threads (`next`), hook suppression (`cancel`),
 * and bidirectional disposal (`dispose` / `onDispose`).
 */
export interface EventHandle<TPayload extends Record<string, unknown> = Record<string, unknown>> {
	readonly id: string;
	readonly threadId: string;
	readonly parentId: string | undefined;
	readonly topic: string;
	readonly source: string;
	readonly ownerModuleId: string;
	readonly data: Readonly<TPayload>;
	readonly disposed: boolean;
	readonly cancelled: boolean;
	/** Shallow-merges `patch` into `data` and notifies `onUpdate` subscribers on the same handle. */
	emit(patch: Partial<TPayload>): void;
	/** Replaces this handle with a follow-up event on the same `threadId` and disposes this handle. */
	next<TNext extends Record<string, unknown> = Record<string, unknown>>(
		emitter: EventEmitter<TNext>,
		payload?: Partial<TNext>
	): EventHandle<TNext>;
	/** Suppresses this event during a `ctx.hook()` interceptor before any listeners run. */
	cancel(reason?: string): void;
	/** Ends this event's lifecycle, releases retained bus references, and notifies `onDispose` listeners. */
	dispose(reason?: string): void;
	/** Resolves any awaiting `host.request()` / `sauce events request` caller with a response value. */
	resolve(value: unknown): void;
	/** Promise resolved when a listener calls `ev.resolve(value)` or when this handle is disposed. */
	readonly result: Promise<unknown>;
	/** Subscribes to subsequent `ev.emit(patch)` updates on this handle. */
	onUpdate(listener: (data: Readonly<TPayload>, patch: Partial<TPayload>) => void): Unsubscribe;
	/** Subscribes to disposal of this handle (invoked immediately if already disposed). */
	onDispose(listener: (reason?: string) => void): Unsubscribe;
}

/** Configuration & default metadata passed to `ctx.register(topic, opts)`. */
export interface EventEmitterContext<
	TPayload extends Record<string, unknown> = Record<string, unknown>
> {
	/** Logical source ID (defaults to the registering module ID). */
	source?: string;
	/** Human-readable label for runtime discovery UIs (e.g. Alert & OSD policy panes). */
	label?: string;
	/** Optional category tag. */
	category?: string;
	/** Optional default payload fields merged into each emitted event. */
	defaults?: Partial<TPayload>;
	/** If `true`, the host retains live handles until `dispose()` and replays them to late `on()` callers. */
	retain?: boolean;
	/** If `true`, emitting a new handle automatically disposes the previous active handle from this emitter. */
	singleton?: boolean;
	/** Optional key function; emitting with an existing key disposes the previous active handle for that key. */
	key?: (data: Readonly<TPayload>) => string;
	/** If `true`, never mirrors this event to `ipc.broadcast` (e.g. authentication prompts). */
	sensitive?: boolean;
	/** If `true`, allows external `sauce events emit|request` callers to emit this topic. */
	external?: boolean;
	/** Arbitrary opaque metadata merged as defaults into emitted payloads. */
	[extra: string]: unknown;
}

/** Callable lifecycle emitter returned by `ctx.register(topic, opts)`. */
export type EventEmitter<TPayload extends Record<string, unknown> = Record<string, unknown>> = ((
	payload?: Partial<TPayload>
) => EventHandle<TPayload>) & {
	readonly topic: string;
	readonly source: string;
	/** Disposes all currently active retained handles created by this emitter. */
	disposeAll(reason?: string): void;
	/** Unregisters this topic declaration and disposes any active handles created by it. */
	readonly dispose: Unsubscribe;
};

/** Backwards-compatible alias for {@link EventEmitter}. */
export type TopicEmitter<TPayload extends Record<string, unknown> = Record<string, unknown>> =
	EventEmitter<TPayload>;

/** Options passed to `ctx.on(topic, listener, opts)`. */
export interface EventSubscribeOptions {
	/** If `true`, runs BEFORE normal listeners so it can inspect, transform, re-route, or `ev.cancel()` events. */
	hook?: boolean;
}

/** Unified event listener receiving `(data, ev)` — `ev` is the live {@link EventHandle}. */
export type EventListener<TPayload extends Record<string, unknown> = Record<string, unknown>> = (
	data: Readonly<TPayload>,
	ev: EventHandle<TPayload>
) => void | boolean;

export type ShellEventMap = HostEventMap;
export type ShellEventName = keyof HostEventMap;

/** Lightweight manifest-only descriptor returned by `ctx.listAvailableModules()` (zero JS imported). */
export interface AvailableModuleInfo {
	readonly id: string;
	readonly kind?: ModuleKind;
	readonly role?: ModuleRole;
	readonly runtime?: ModuleRuntime;
	readonly meta: Readonly<Partial<NonNullable<ModuleManifest['meta']>>>;
	readonly provides: readonly string[];
	readonly surfaces: readonly string[];
	readonly active: boolean;
	readonly dormant?: boolean;
}

/** Execution context injected into a module's `start()`, `ipc()`, and `check()` hooks. */
export interface ModuleContext<TConfig = Record<string, unknown>> {
	readonly id: string;
	/** Filesystem directory containing the loaded drop-in module (for resolving `build.assets`). */
	readonly moduleDir?: string;
	readonly config: TConfig;
	readonly scope: HostScope;
	provide<T = unknown>(key: ServiceKey, impl: T): void;
	use<T = unknown>(key: ServiceKey): T;
	useOptional<T = unknown>(key: ServiceKey): T | undefined;
	has(key: ServiceKey): boolean;
	/** Checks whether an active module provides `capability` (registered service OR manifest `provides`). */
	hasCapability?(capability: ServiceKey): boolean;
	setProtected(locked: boolean): void;
	/** Reports whether the module owns an active UI surface/session (`false` starts idle dehydration countdown). */
	setSurfaceActive(active: boolean): void;
	on<K extends ShellEventName>(
		event: K,
		listener: (payload: HostEventMap[K], ev: EventHandle<any>) => void | boolean,
		opts?: EventSubscribeOptions
	): Unsubscribe;
	on<T = any>(
		event: string,
		listener: (
			data: T,
			ev: EventHandle<T extends Record<string, unknown> ? T : Record<string, unknown>>
		) => void | boolean,
		opts?: EventSubscribeOptions
	): Unsubscribe;
	emit<K extends ShellEventName>(
		event: K,
		...args: undefined extends HostEventMap[K]
			? [payload?: HostEventMap[K]]
			: [payload: HostEventMap[K]]
	): EventHandle<any>;
	emit<T extends Record<string, unknown> = Record<string, unknown>>(
		event: string,
		payload?: unknown
	): EventHandle<T>;
	/** Declares an opaque event topic & lifecycle policy, returning a typed `EventEmitter` (auto-cleaned on stop). */
	register?<TPayload extends Record<string, unknown> = Record<string, unknown>>(
		topic: string,
		opts?: EventEmitterContext<TPayload>
	): EventEmitter<TPayload>;
	/** Returns all currently active retained `EventHandle`s for `topic`. */
	getActiveEvents?<TPayload extends Record<string, unknown> = Record<string, unknown>>(
		topic: string
	): readonly EventHandle<TPayload>[];
	/** Returns all active module declarations registered for an opaque event topic. */
	getRegistered?(topic: string): readonly RegisteredTopicEntry[];
	registerIpc(handlers: IpcHandlerMap, targetName?: string, meta?: IpcActionMetaMap): void;
	/** Lists all currently registered IPC actions across active modules (for Shortcuts, Command Palette, etc.). */
	listIpcActions?(): readonly IpcActionDescriptor[];
	registerCss(css: string, id?: string): void;
	getChildModule(id: string): ActiveModuleHandle | undefined;
	getActiveModules(): readonly ActiveModuleHandle[];
	/** Lists all known module manifests (pure JSON metadata, zero JS imported) for dynamic Add-Widget/Pill pickers. */
	listAvailableModules?(): readonly AvailableModuleInfo[];
	/** Hot-enables a registered module in host config and starts it live. */
	enableModule?(id: string): Promise<boolean>;
	/** Reports an unhandled runtime fault in this module so the host can quarantine and unregister it cleanly. */
	reportFault?(err: unknown, phase?: 'render' | 'event' | 'ipc' | 'runtime'): void;
	/** Schedules a recurring callback (`'30s'`, `'5m'`, `'1h'`, or ms), automatically paused while locked/suspended and cleaned up on stop. */
	every?(interval: number | string, fn: () => void | Promise<void>): Unsubscribe;
	/** Watches a file or directory (expands `~`) via native `Gio.FileMonitor` with auto-debounce and cleanup on stop. */
	watch?(
		targetPath: string,
		fn: (ev: { path: string; kind: string }) => void,
		opts?: { debounceMs?: number }
	): Unsubscribe;
	/** Supervised `sauce-core` Node.js worker bridge when `manifest.runtime === 'worker'` (or shared worker access). */
	readonly worker?: WorkerRuntimeBridge;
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
