/**
 * Layer-1 Ultra-Thin Host Runtime (`ShellHost`) & Public Barrel Exports.
 *
 * Architectural guarantees:
 * - Exactly ONE domain concept: **modules** (UI surfaces, headless service modules, or both).
 * - ZERO desktop features, ZERO D-Bus daemons, ZERO module IDs, ZERO provider abstractions.
 * - Nothing is imported, probed, or started unless reachable from enabled root modules
 *   via `children(config)`, `requires`, or `enhances`.
 * - Single strictly acyclic topological DAG with explicit circular-dependency rejection.
 * - Works identically in Node.js unit tests and GJS GTK4 runtime.
 */

import {
	cloneHostConfig,
	createDefaultHostConfig,
	getEnabledRootModuleIds,
	loadHostConfig,
	type HostConfig
} from './config.ts';
import { HostCssLoader, type HostCssLoaderOptions } from './css-loader.ts';
import {
	expandTilde,
	fileExistsSync,
	getEnv,
	getUserConfigDir,
	normalizePosixPath,
	unrefNodeTimer
} from './env.ts';
import { runHostChecker, type HostCheckerOptions } from './checker.ts';
import { extractParamHint, HostIpcRouter } from './ipc-router.ts';
import {
	SauceCoreWorkerHost,
	resolveModuleWorkerEntry,
	type WorkerProcessAdapter
} from './worker-host.ts';
import {
	buildCommandGbnf,
	isDestructiveCall,
	type CommandStep,
	type NlPlannerContract,
	type UnifiedCommandSchema,
	type UnifiedSchemaTarget
} from './command-schema.ts';
import { planFastPath } from './command-planner.ts';
import {
	SemanticSettingsEngine,
	type SemanticAskResult,
	type SemanticEmbedder
} from './semantic-settings.ts';
import { SettingsRegistry, type SettingFieldBase } from './settings.ts';
import {
	ModuleLoader,
	normalizeCapabilityKey,
	type ModuleLoaderOptions
} from './module-loader.ts';
import {
	ServiceRegistry,
	resolveModuleGraph,
	type QuarantinedModule,
	type ResolvedModuleGraph,
	type ResolvedModuleNode
} from './registry.ts';
import {
	createHostScope,
	getDeclaredBinaries,
	getDeclaredDbusServices,
	getOptionalCapabilities,
	getRequiredCapabilities,
	type ActiveModuleHandle,
	type AvailableModuleInfo,
	type DoctorCheck,
	type DoctorReport,
	type EventEmitter,
	type EventEmitterContext,
	type EventHandle,
	type EventListener,
	type EventSubscribeOptions,
	type RegisteredTopicEntry,
	type HostEventMap,
	type HostScope,
	type IpcActionMetaMap,
	type IpcHandlerMap,
	type ModuleActivationSpec,
	type ModuleContext,
	type ServiceKey,
	type ShellEventName,
	type Unsubscribe
} from './types.ts';

const EMIT_WITH_THREAD = Symbol('sauce.host.emitWithThread');

interface InternalEventEmitter<TPayload extends Record<string, unknown>>
	extends EventEmitter<TPayload> {
	[EMIT_WITH_THREAD]?: (
		payload: Partial<TPayload> | undefined,
		thread: { threadId: string; parentId: string }
	) => EventHandle<TPayload>;
}

const RESERVED_EMITTER_KEYS = new Set([
	'retain',
	'singleton',
	'key',
	'defaults',
	'sensitive',
	'external'
]);

class EventHandleImpl<TPayload extends Record<string, unknown> = Record<string, unknown>>
	implements EventHandle<TPayload>
{
	readonly id: string;
	readonly threadId: string;
	readonly parentId: string | undefined;
	readonly topic: string;
	readonly source: string;
	readonly ownerModuleId: string;

	private _data: TPayload;
	private _disposed = false;
	private _cancelled = false;
	private _disposeReason: string | undefined;
	private _resolved = false;
	private _resolvedValue: unknown = undefined;
	private _resultPromise: Promise<unknown> | null = null;
	private _resultResolve: ((value: unknown) => void) | null = null;
	private _updateListeners: Set<(data: Readonly<TPayload>, patch: Partial<TPayload>) => void> | null =
		null;
	private _disposeListeners: Set<(reason?: string) => void> | null = null;
	private readonly _onCleanup: (() => void) | null;
	private readonly _onError: (msg: string, err?: unknown) => void;

	constructor(opts: {
		id: string;
		threadId: string;
		parentId?: string;
		topic: string;
		source: string;
		ownerModuleId: string;
		data: TPayload;
		onCleanup?: () => void;
		onError: (msg: string, err?: unknown) => void;
	}) {
		this.id = opts.id;
		this.threadId = opts.threadId;
		this.parentId = opts.parentId;
		this.topic = opts.topic;
		this.source = opts.source;
		this.ownerModuleId = opts.ownerModuleId;
		this._data = opts.data;
		this._onCleanup = opts.onCleanup ?? null;
		this._onError = opts.onError;
	}

	get data(): Readonly<TPayload> {
		return this._data;
	}

	get disposed(): boolean {
		return this._disposed;
	}

	get cancelled(): boolean {
		return this._cancelled;
	}

	emit(patch: Partial<TPayload>): void {
		if (this._disposed || !patch || typeof patch !== 'object') return;
		Object.assign(this._data, patch);
		if (!this._updateListeners || this._updateListeners.size === 0) return;
		for (const fn of [...this._updateListeners]) {
			try {
				fn(this._data, patch);
			} catch (err) {
				this._onError(`EventHandle.onUpdate error on "${this.topic}" (${this.id})`, err);
			}
		}
	}

	next<TNext extends Record<string, unknown> = Record<string, unknown>>(
		emitter: EventEmitter<TNext>,
		payload?: Partial<TNext>
	): EventHandle<TNext> {
		const internal = emitter as InternalEventEmitter<TNext>;
		const followUp = internal[EMIT_WITH_THREAD]
			? internal[EMIT_WITH_THREAD](payload, { threadId: this.threadId, parentId: this.id })
			: emitter(payload);
		this.dispose('chained');
		return followUp;
	}

	cancel(reason = 'cancelled'): void {
		if (this._disposed) return;
		this._cancelled = true;
		this.dispose(reason);
	}

	resolve(value: unknown): void {
		if (this._resolved) return;
		this._resolved = true;
		this._resolvedValue = value;
		if (this._resultResolve) {
			const fn = this._resultResolve;
			this._resultResolve = null;
			fn(value);
		}
	}

	get result(): Promise<unknown> {
		if (this._resolved) return Promise.resolve(this._resolvedValue);
		if (this._disposed) {
			return Promise.resolve({ dismissed: true, reason: this._disposeReason ?? 'disposed' });
		}
		if (!this._resultPromise) {
			this._resultPromise = new Promise<unknown>((resolve) => {
				this._resultResolve = resolve;
			});
		}
		return this._resultPromise;
	}

	dispose(reason?: string): void {
		if (this._disposed) return;
		this._disposed = true;
		this._disposeReason = reason;
		if (!this._resolved) {
			this.resolve({ dismissed: true, reason: reason ?? 'disposed' });
		}
		try {
			this._onCleanup?.();
		} catch (err) {
			this._onError(`EventHandle cleanup error on "${this.topic}" (${this.id})`, err);
		}
		const listeners = this._disposeListeners;
		this._updateListeners = null;
		this._disposeListeners = null;
		if (listeners && listeners.size > 0) {
			for (const fn of [...listeners]) {
				try {
					fn(reason);
				} catch (err) {
					this._onError(`EventHandle.onDispose error on "${this.topic}" (${this.id})`, err);
				}
			}
		}
	}

	onUpdate(listener: (data: Readonly<TPayload>, patch: Partial<TPayload>) => void): Unsubscribe {
		if (this._disposed) return () => {};
		if (!this._updateListeners) this._updateListeners = new Set();
		this._updateListeners.add(listener);
		return () => {
			this._updateListeners?.delete(listener);
		};
	}

	onDispose(listener: (reason?: string) => void): Unsubscribe {
		if (this._disposed) {
			try {
				listener(this._disposeReason);
			} catch (err) {
				this._onError(`EventHandle.onDispose error on "${this.topic}" (${this.id})`, err);
			}
			return () => {};
		}
		if (!this._disposeListeners) this._disposeListeners = new Set();
		this._disposeListeners.add(listener);
		return () => {
			this._disposeListeners?.delete(listener);
		};
	}
}

/** Diagnostic record captured when a module fails to load, start, or faults at runtime. */
export interface FailedModuleRecord {
	readonly id: string;
	readonly error: string;
	readonly reason: 'load-error' | 'start-error' | 'dependency-failed' | 'runtime-fault';
	readonly failedAt: number;
}

/** Configuration options for instantiating {@link ShellHost}. */
export interface ShellHostOptions {
	/** Initial parsed host config (if omitted, loads from `configPath` or defaults). */
	config?: HostConfig;
	/** Optional config file path when `config` is not supplied directly. */
	configPath?: string;
	/** Injectable module loader. */
	loader?: ModuleLoader;
	/** Options passed to default {@link ModuleLoader} if `loader` is not supplied. */
	loaderOptions?: ModuleLoaderOptions;
	/** Injectable layered CSS loader. */
	css?: HostCssLoader;
	/** Options passed to default {@link HostCssLoader} if `css` is not supplied. */
	cssOptions?: HostCssLoaderOptions;
	/** Injectable IPC router. */
	ipc?: HostIpcRouter;
	/** Injectable service capability registry. */
	registry?: ServiceRegistry;
	/** Optional base stylesheet contents loaded on `start()` (`tokens`, `primitives`, `a11y`). */
	baseCss?: { tokens?: string; primitives?: string; a11y?: string };
	/** Skip initial `css.applyTheme()` in `start()` when `HostThemeManager` applies it on `host:started`. */
	deferInitialThemeApply?: boolean;
	/** Optional checker options merged when `host.check()` / `host.doctor()` runs. */
	doctorOptions?: HostCheckerOptions;
	checkerOptions?: HostCheckerOptions;
	/** Max ms allowed for a module's `style()` or `start()` hook before timing out (default 10s). */
	moduleStartTimeoutMs?: number;
	/** Max ms allowed for pending async module cleanups during stop/quarantine (default 3s). */
	moduleStopTimeoutMs?: number;
	/** Optional lazy embedding provider (overrides the `'embedder'` capability) powering `settings.ask`. */
	semanticEmbedder?: SemanticEmbedder;
	/** Optional dist directory containing pre-bundled `sauce-core.mjs` & `modules/<id>/worker.mjs`. */
	distDir?: string;
	/** Optional process adapter for spawning the `sauce-core` Node worker (defaults to `#sys/process` bridge or Node built-ins). */
	workerProcess?: WorkerProcessAdapter;
	onWarn?: (message: string) => void;
	onError?: (message: string, err?: unknown) => void;
}

interface DormantModuleRecord {
	readonly id: string;
	readonly activation: ModuleActivationSpec;
	readonly triggers: readonly string[];
	readonly cleanups: Unsubscribe[];
	readonly pendingEvents: Array<{ topic: string; data: any; ev: EventHandle<any> }>;
	hydrating: Promise<ActiveModuleHandle> | null;
}

interface InternalActiveModule {
	readonly id: string;
	readonly handle: ActiveModuleHandle;
	readonly resolvedNode: ResolvedModuleNode;
	readonly scope: HostScope;
	readonly pendingAsyncCleanups: Promise<void>[];
	readonly configFingerprint: string;
	readonly fromPath?: string;
	readonly autoResolved: boolean;
	readonly eventHandlers: Map<string, Set<EventListener<any>>>;
	readonly deliveredEvents: WeakSet<EventHandle<any>>;
}

function stableFingerprint(value: unknown): string {
	if (value === null || typeof value !== 'object') {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return `[${value.map((v) => stableFingerprint(v)).join(',')}]`;
	}
	const keys = Object.keys(value as Record<string, unknown>).sort();
	const entries = keys.map(
		(k) => `${JSON.stringify(k)}:${stableFingerprint((value as Record<string, unknown>)[k])}`
	);
	return `{${entries.join(',')}}`;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	if (!Number.isFinite(ms) || ms <= 0) return promise;
	let timer: ReturnType<typeof setTimeout> | null = null;
	return Promise.race([
		promise,
		new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				timer = null;
				reject(new Error(`${label} timed out after ${ms}ms`));
			}, ms);
		})
	]).finally(() => {
		if (timer !== null) {
			clearTimeout(timer);
			timer = null;
		}
	});
}

function isPromiseLike<T>(val: unknown): val is PromiseLike<T> {
	return (
		val !== null &&
		(typeof val === 'object' || typeof val === 'function') &&
		typeof (val as { then?: unknown }).then === 'function'
	);
}

const FORBIDDEN_SETTING_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

function isPlainConfigObject(val: unknown): val is Record<string, unknown> {
	if (val === null || typeof val !== 'object' || Array.isArray(val)) return false;
	const proto = Object.getPrototypeOf(val);
	return proto === Object.prototype || proto === null;
}

function cloneConfigValue<T>(val: T): T {
	if (Array.isArray(val)) {
		return val.map((item) => cloneConfigValue(item)) as unknown as T;
	}
	if (isPlainConfigObject(val)) {
		const out: Record<string, unknown> = {};
		for (const [k, v] of Object.entries(val)) {
			out[k] = cloneConfigValue(v);
		}
		return out as T;
	}
	return val;
}

function parseSettingSegments(rawKey: string): string[] | null {
	const key = String(rawKey ?? '').trim();
	if (!key) return null;
	if (!key.includes('.')) {
		return FORBIDDEN_SETTING_SEGMENTS.has(key) ? null : [key];
	}
	const parts = key.split('.');
	if (parts.some((p) => !p || FORBIDDEN_SETTING_SEGMENTS.has(p))) {
		return null;
	}
	return parts;
}

function readSettingPath(root: Record<string, unknown> | undefined, rawKey: string): unknown {
	if (!root || typeof root !== 'object') return undefined;
	const segments = parseSettingSegments(rawKey);
	if (!segments) return undefined;

	if (segments.length === 1) {
		const k = segments[0]!;
		return Object.prototype.hasOwnProperty.call(root, k) ? cloneConfigValue(root[k]) : undefined;
	}

	let cur: unknown = root;
	for (const seg of segments) {
		if (!isPlainConfigObject(cur) || !Object.prototype.hasOwnProperty.call(cur, seg)) {
			cur = undefined;
			break;
		}
		cur = cur[seg];
	}
	if (cur !== undefined) {
		return cloneConfigValue(cur);
	}

	// Preserve compatibility with legacy flat dotted keys (e.g. `options['gameMode.autoFullscreen']`)
	const flatKey = segments.join('.');
	if (Object.prototype.hasOwnProperty.call(root, flatKey) && root[flatKey] !== undefined) {
		return cloneConfigValue(root[flatKey]);
	}
	return undefined;
}

function setNestedNodeCopyOnWrite(
	node: unknown,
	segments: readonly string[],
	idx: number,
	value: unknown
): Record<string, unknown> {
	const base = isPlainConfigObject(node) ? { ...node } : {};
	const seg = segments[idx]!;
	if (idx === segments.length - 1) {
		base[seg] = cloneConfigValue(value);
	} else {
		base[seg] = setNestedNodeCopyOnWrite(base[seg], segments, idx + 1, value);
	}
	return base;
}

function setSettingPathCopyOnWrite(
	root: Record<string, unknown> | undefined,
	segments: readonly string[],
	value: unknown
): Record<string, unknown> {
	const next = setNestedNodeCopyOnWrite(root, segments, 0, value);
	if (segments.length > 1) {
		const flatKey = segments.join('.');
		if (Object.prototype.hasOwnProperty.call(next, flatKey)) {
			delete next[flatKey];
		}
	}
	return next;
}

function deleteNestedNodeCopyOnWrite(
	node: Record<string, unknown>,
	segments: readonly string[],
	idx: number
): { next: Record<string, unknown>; changed: boolean } {
	const seg = segments[idx]!;
	if (!Object.prototype.hasOwnProperty.call(node, seg)) {
		return { next: node, changed: false };
	}
	if (idx === segments.length - 1) {
		const next = { ...node };
		delete next[seg];
		return { next, changed: true };
	}
	const child = node[seg];
	if (!isPlainConfigObject(child)) {
		return { next: node, changed: false };
	}
	const sub = deleteNestedNodeCopyOnWrite(child, segments, idx + 1);
	if (!sub.changed) {
		return { next: node, changed: false };
	}
	const next = { ...node };
	if (Object.keys(sub.next).length === 0) {
		delete next[seg];
	} else {
		next[seg] = sub.next;
	}
	return { next, changed: true };
}

function deleteSettingPathCopyOnWrite(
	root: Record<string, unknown>,
	segments: readonly string[]
): Record<string, unknown> {
	let next = deleteNestedNodeCopyOnWrite(root, segments, 0).next;
	if (segments.length > 1) {
		const flatKey = segments.join('.');
		if (Object.prototype.hasOwnProperty.call(next, flatKey)) {
			if (next === root) next = { ...root };
			delete next[flatKey];
		}
	}
	return next === root ? { ...root } : next;
}

/**
 * Layer-1 Shell Host Runtime orchestrating configuration, lazy module loading,
 * unified acyclic capability/child DAG resolution, layered CSS, dynamic IPC routing, and hot-reload.
 */
export class ShellHost {
	readonly registry: ServiceRegistry;
	readonly loader: ModuleLoader;
	readonly css: HostCssLoader;
	readonly ipc: HostIpcRouter;
	readonly settings = new SettingsRegistry();
	readonly workerHost: SauceCoreWorkerHost;

	private readonly distDir?: string;

	private _config: HostConfig;
	private _running = false;
	private _startedAt: number | null = null;
	private _activeMonitorConnector: string | null = null;
	private readonly protectedModules = new Set<string>();
	private readonly topicRegistry = new Map<string, Set<RegisteredTopicEntry>>();
	private readonly eventHooks = new Map<string, Set<EventListener<any>>>();
	private readonly activeEvents = new Map<string, Set<EventHandle<any>>>();
	private _eventSeq = 0;
	private hostScope: HostScope | null = null;

	private readonly activeModules = new Map<string, InternalActiveModule>();
	private readonly activeOrder: string[] = [];
	private readonly dormantModules = new Map<string, DormantModuleRecord>();
	private readonly dehydrationTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly surfaceActiveState = new Map<string, boolean>();
	private _dehydratedCount = 0;
	private readonly failedModules = new Map<string, FailedModuleRecord>();
	private readonly faultWindows = new Map<string, number[]>();
	private readonly quarantiningModules = new Set<string>();
	private readonly moduleOpLocks = new Map<string, Promise<unknown>>();
	private readonly eventListeners = new Map<string, Set<EventListener<any>>>();

	/** Serializes mutating lifecycle operations (`reloadModule`) per module ID to eliminate stop/start races. */
	private async withModuleLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.moduleOpLocks.get(id) ?? Promise.resolve();
		const next = prev.catch(() => {}).then(fn);
		this.moduleOpLocks.set(id, next);
		try {
			return await next;
		} finally {
			if (this.moduleOpLocks.get(id) === next) {
				this.moduleOpLocks.delete(id);
			}
		}
	}

	private readonly baseCss?: { tokens?: string; primitives?: string; a11y?: string };
	private readonly deferInitialThemeApply: boolean;
	private readonly checkerOptions: HostCheckerOptions;
	private readonly moduleStartTimeoutMs: number;
	private readonly moduleStopTimeoutMs: number;
	private readonly semantic: SemanticSettingsEngine;
	private readonly undoStack: Array<{ label: string; revertSteps: CommandStep[] }> = [];
	private readonly onWarn: (message: string) => void;
	private readonly onError: (message: string, err?: unknown) => void;

	constructor(options: ShellHostOptions = {}) {
		this.onWarn = options.onWarn ?? ((msg) => console.warn(`[shell-host] ${msg}`));
		this.onError = options.onError ?? ((msg, err) => console.error(`[shell-host] ${msg}`, err));

		this._config = options.config
			? cloneHostConfig(options.config)
			: options.configPath
				? loadHostConfig(options.configPath).config
				: createDefaultHostConfig('desktop');

		this.registry = options.registry ?? new ServiceRegistry();
		this.loader = options.loader ?? new ModuleLoader({ onWarn: this.onWarn, ...options.loaderOptions });
		this.css = options.css ?? new HostCssLoader(options.cssOptions);
		this.ipc = options.ipc ?? new HostIpcRouter();
		this.baseCss = options.baseCss;
		this.deferInitialThemeApply = Boolean(options.deferInitialThemeApply);
		this.checkerOptions = options.checkerOptions ?? options.doctorOptions ?? {};
		this.moduleStartTimeoutMs = options.moduleStartTimeoutMs ?? 10_000;
		this.moduleStopTimeoutMs = options.moduleStopTimeoutMs ?? 3_000;
		this.distDir = options.distDir;
		this.workerHost = new SauceCoreWorkerHost({
			distDir: options.distDir,
			processAdapter: options.workerProcess,
			onWarn: this.onWarn,
			onError: this.onError,
			onEvent: (topic, payload) => {
				this.emit(topic, payload);
			}
		});
		const fallbackEmbedder = options.semanticEmbedder ?? null;
		this.semantic = new SemanticSettingsEngine(async (texts, mode) => {
			if (fallbackEmbedder) {
				return fallbackEmbedder(texts, mode);
			}
			const provider = this.registry.useOptional<{ embed?: SemanticEmbedder }>('embedder');
			if (provider && typeof provider.embed === 'function') {
				return provider.embed(texts, mode);
			}
			return null;
		});
	}

	/** Current active host configuration snapshot. */
	get config(): HostConfig {
		return this._config;
	}

	/** `true` while the host has completed `start()` and has not been stopped. */
	get running(): boolean {
		return this._running;
	}

	/** Last active monitor connector name reported via `host:active-monitor`, or `null`. */
	get activeMonitorConnector(): string | null {
		return this._activeMonitorConnector;
	}

	/** Updates the active monitor connector name and notifies overlay hosts. */
	setActiveMonitor(connector: string | null): void {
		const clean = connector?.trim() || null;
		if (clean === this._activeMonitorConnector) return;
		this._activeMonitorConnector = clean;
		this.emit('host:active-monitor', { connector: clean });
	}

	/** `true` if `id` is currently marked protected via `ctx.setProtected(true)`. */
	isModuleProtected(id: string): boolean {
		return this.protectedModules.has(id);
	}

	/** Returns the active `ModuleContext` for a running module, or `undefined`. */
	getModuleContext(id: string): ModuleContext<any> | undefined {
		return this.activeModules.get(id)?.handle.ctx;
	}

	/** Returns the current owned settings map for a module (or `'theme'` for host theme config). */
	getModuleSettings(moduleId: string): Record<string, unknown> {
		if (moduleId === 'theme') {
			return cloneConfigValue(this._config.theme as unknown as Record<string, unknown>);
		}
		return cloneConfigValue(this._config.modules[moduleId]?.options ?? {});
	}

	/** Reads a single owned setting value for `moduleId` (falling back to `defaultValue`). */
	getSetting<T = unknown>(moduleId: string, key: string, defaultValue?: T): T {
		if (moduleId === 'theme') {
			const val = readSettingPath(this._config.theme as unknown as Record<string, unknown>, key);
			return (val !== undefined && val !== null ? val : defaultValue) as T;
		}
		const val = readSettingPath(this._config.modules[moduleId]?.options, key);
		return (val !== undefined ? val : defaultValue) as T;
	}

	/** Updates an owned setting value live, emits `host:setting-changed`, and persists config. */
	async setSetting(moduleId: string, key: string, value: unknown): Promise<void> {
		const segments = parseSettingSegments(key);
		if (!segments) {
			throw new Error(`Invalid setting key "${key}".`);
		}
		const canonicalKey = segments.join('.');
		const clonedValue = cloneConfigValue(value);

		if (moduleId === 'theme') {
			const themeRec = this._config.theme as unknown as Record<string, unknown>;
			if (segments.length === 1) {
				themeRec[segments[0]!] = clonedValue;
			} else {
				const topKey = segments[0]!;
				themeRec[topKey] = setNestedNodeCopyOnWrite(themeRec[topKey], segments, 1, clonedValue);
			}
		} else {
			const entry = this._config.modules[moduleId] ?? { enabled: true, options: {} };
			entry.options = setSettingPathCopyOnWrite(entry.options, segments, clonedValue);
			this._config.modules[moduleId] = entry;
			const active = this.activeModules.get(moduleId);
			if (active) {
				if (segments.length === 1) {
					active.handle.config[segments[0]!] = cloneConfigValue(clonedValue);
				} else {
					const topKey = segments[0]!;
					active.handle.config[topKey] = setNestedNodeCopyOnWrite(
						active.handle.config[topKey],
						segments,
						1,
						clonedValue
					);
					if (Object.prototype.hasOwnProperty.call(active.handle.config, canonicalKey)) {
						delete active.handle.config[canonicalKey];
					}
				}
			}
		}
		this.emit('host:setting-changed', { moduleId, key: canonicalKey, value: clonedValue });
	}

	/** Resets a single owned setting back to `defaultValue`. */
	async resetSetting(moduleId: string, key: string, defaultValue?: unknown): Promise<void> {
		const segments = parseSettingSegments(key);
		if (!segments) {
			throw new Error(`Invalid setting key "${key}".`);
		}
		const canonicalKey = segments.join('.');
		const clonedDefault = cloneConfigValue(defaultValue);

		if (moduleId === 'theme') {
			const themeRec = this._config.theme as unknown as Record<string, unknown>;
			const nextVal = clonedDefault ?? null;
			if (segments.length === 1) {
				themeRec[segments[0]!] = nextVal;
			} else {
				const topKey = segments[0]!;
				themeRec[topKey] = setNestedNodeCopyOnWrite(themeRec[topKey], segments, 1, nextVal);
			}
		} else {
			const modEntry = this._config.modules[moduleId];
			if (modEntry?.options) {
				modEntry.options =
					clonedDefault === undefined
						? deleteSettingPathCopyOnWrite(modEntry.options, segments)
						: setSettingPathCopyOnWrite(modEntry.options, segments, clonedDefault);
			}
			const active = this.activeModules.get(moduleId);
			if (active) {
				if (clonedDefault === undefined) {
					if (segments.length === 1) {
						delete active.handle.config[segments[0]!];
					} else {
						const topKey = segments[0]!;
						const topVal = active.handle.config[topKey];
						if (isPlainConfigObject(topVal)) {
							const sub = deleteNestedNodeCopyOnWrite(topVal, segments, 1);
							if (sub.changed) {
								if (Object.keys(sub.next).length === 0) {
									delete active.handle.config[topKey];
								} else {
									active.handle.config[topKey] = sub.next;
								}
							}
						}
						if (Object.prototype.hasOwnProperty.call(active.handle.config, canonicalKey)) {
							delete active.handle.config[canonicalKey];
						}
					}
				} else if (segments.length === 1) {
					active.handle.config[segments[0]!] = cloneConfigValue(clonedDefault);
				} else {
					const topKey = segments[0]!;
					active.handle.config[topKey] = setNestedNodeCopyOnWrite(
						active.handle.config[topKey],
						segments,
						1,
						clonedDefault
					);
					if (Object.prototype.hasOwnProperty.call(active.handle.config, canonicalKey)) {
						delete active.handle.config[canonicalKey];
					}
				}
			}
		}
		this.emit('host:setting-changed', { moduleId, key: canonicalKey, value: clonedDefault });
	}

	/** Opens the host Android Material 3 Settings window (optionally focused on `page#anchor` or a search query). */
	openSettings(pageOrDeepLink?: string, anchor?: string, search?: string): void {
		let page = pageOrDeepLink?.trim() || undefined;
		let resolvedAnchor = anchor?.trim() || undefined;
		if (page && page.includes('#')) {
			const [p, a] = page.split('#', 2);
			page = p || undefined;
			resolvedAnchor = resolvedAnchor ?? (a || undefined);
		}
		this.emit('host:settings-open', {
			page,
			anchor: resolvedAnchor,
			...(search !== undefined ? { search } : {})
		});
	}

	private parseModuleAndKey(moduleOrDotKey: string, key?: string): { moduleId: string; key: string } {
		const a = String(moduleOrDotKey ?? '').trim();
		const b = typeof key === 'string' ? key.trim() : '';
		if (a.includes('.') && !b) {
			const dot = a.indexOf('.');
			return {
				moduleId: a.slice(0, dot).trim(),
				key: a.slice(dot + 1).trim()
			};
		}
		return { moduleId: a, key: b };
	}

	private findSettingField(
		moduleId: string,
		key: string
	): { pageId: string; field: SettingFieldBase<any> } | null {
		for (const rp of this.settings.getResolvedPages()) {
			for (const group of rp.groups) {
				if (group.mirroredFrom || group.moduleId !== moduleId) continue;
				for (const field of group.fields) {
					if (field.kind === 'action') continue;
					if (field.key === key) {
						return { pageId: rp.page.id, field };
					}
				}
			}
		}
		return null;
	}

	private readSettingFieldValue(moduleId: string, field: SettingFieldBase<any>): unknown {
		if (field.get) {
			try {
				return field.get(this.getModuleContext(moduleId) as any);
			} catch {
				// fall through to owned setting store when live capability is inactive
			}
		}
		return this.getSetting(moduleId, field.key, field.defaultValue);
	}

	private collectSettingDescriptors(filter?: string): Array<{
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly pageId?: string;
		readonly label: string;
		readonly description?: string;
		readonly kind: string;
		readonly source: 'owned' | 'live';
		readonly value: unknown;
		readonly defaultValue?: unknown;
		readonly min?: number;
		readonly max?: number;
		readonly step?: number;
		readonly unit?: string;
		readonly options?: readonly string[];
	}> {
		type Descriptor = {
			readonly id: string;
			readonly moduleId: string;
			readonly key: string;
			readonly pageId?: string;
			readonly label: string;
			readonly description?: string;
			readonly kind: string;
			readonly source: 'owned' | 'live';
			readonly value: unknown;
			readonly defaultValue?: unknown;
			readonly min?: number;
			readonly max?: number;
			readonly step?: number;
			readonly unit?: string;
			readonly options?: readonly string[];
		};
		const map = new Map<string, Descriptor>();

		for (const rp of this.settings.getResolvedPages()) {
			for (const group of rp.groups) {
				if (group.mirroredFrom) continue;
				for (const field of group.fields) {
					if (field.kind === 'action' || field.hidden) continue;
					const id = `${group.moduleId}.${field.key}`;
					if (map.has(id)) continue;
					const value = this.readSettingFieldValue(group.moduleId, field);
					map.set(id, {
						id,
						moduleId: group.moduleId,
						key: field.key,
						pageId: rp.page.id,
						label: field.label,
						...(field.description ? { description: field.description } : {}),
						kind: field.kind,
						source: field.source,
						value: value ?? null,
						...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
						...(field.min !== undefined ? { min: field.min } : {}),
						...(field.max !== undefined ? { max: field.max } : {}),
						...(field.step !== undefined ? { step: field.step } : {}),
						...(field.unit ? { unit: field.unit } : {}),
						...(field.options?.length
							? { options: field.options.map((o) => String(o.value)) }
							: {})
					});
				}
			}
		}

		// Include persisted module & theme keys not yet surfaced by a settings contribution
		for (const [key, val] of Object.entries(this._config.theme as unknown as Record<string, unknown>)) {
			const id = `theme.${key}`;
			if (map.has(id) || val === undefined) continue;
			if (key === 'mode') {
				map.set(id, {
					id,
					moduleId: 'theme',
					key,
					label: 'Theme Mode',
					kind: 'select',
					source: 'owned',
					options: ['dark', 'light'],
					value: val ?? null
				});
				continue;
			}
			map.set(id, {
				id,
				moduleId: 'theme',
				key,
				label: key,
				kind: typeof val === 'boolean' ? 'toggle' : typeof val === 'number' ? 'number' : 'text',
				source: 'owned',
				value: val ?? null
			});
		}

		const pushNestedOptionDescriptors = (
			modId: string,
			obj: Record<string, unknown>,
			prefix: string
		): void => {
			for (const [key, val] of Object.entries(obj)) {
				if (FORBIDDEN_SETTING_SEGMENTS.has(key)) continue;
				const fullKey = prefix ? `${prefix}.${key}` : key;
				const id = `${modId}.${fullKey}`;
				if (map.has(id)) continue;
				if (isPlainConfigObject(val)) {
					pushNestedOptionDescriptors(modId, val, fullKey);
					continue;
				}
				map.set(id, {
					id,
					moduleId: modId,
					key: fullKey,
					label: fullKey,
					kind: 'unknown',
					source: 'owned',
					value: val !== undefined ? cloneConfigValue(val) : null
				});
			}
		};

		for (const [modId, entry] of Object.entries(this._config.modules)) {
			if (!entry?.options) continue;
			pushNestedOptionDescriptors(modId, entry.options, '');
		}

		let list = [...map.values()];
		const cleanFilter = filter?.trim().toLowerCase() ?? '';
		if (cleanFilter) {
			const exactModule = list.filter((d) => d.moduleId.toLowerCase() === cleanFilter);
			list =
				exactModule.length > 0
					? exactModule
					: list.filter(
							(d) =>
								d.id.toLowerCase().includes(cleanFilter) ||
								d.label.toLowerCase().includes(cleanFilter) ||
								(d.description?.toLowerCase().includes(cleanFilter) ?? false)
						);
		}
		return list.sort((a, b) => a.id.localeCompare(b.id));
	}

	private formatSettingTypeSpec(d: {
		kind: string;
		min?: number;
		max?: number;
		unit?: string;
		options?: readonly string[];
	}): string {
		if (d.kind === 'toggle') return 'bool';
		if (d.kind === 'slider' || d.kind === 'number') {
			if (d.min !== undefined || d.max !== undefined) {
				return `number ${d.min ?? ''}..${d.max ?? ''}${d.unit ?? ''}`;
			}
			return 'number';
		}
		if (d.kind === 'select' && d.options?.length) {
			return `select (${d.options.join('|')})`;
		}
		return d.kind;
	}

	private formatSettingsTable(
		entries: ReturnType<ShellHost['collectSettingDescriptors']>
	): string {
		if (entries.length === 0) {
			return "No matching settings found. Run 'sauce get' to list all settings.";
		}
		const maxId = Math.min(36, Math.max(12, ...entries.map((e) => e.id.length)));
		const vals = entries.map((e) => {
			const raw = JSON.stringify(e.value ?? null);
			return raw.length > 28 ? `${raw.slice(0, 25)}...` : raw;
		});
		const maxVal = Math.min(28, Math.max(6, ...vals.map((v) => v.length)));
		const specs = entries.map((e) => this.formatSettingTypeSpec(e));
		const maxSpec = Math.min(32, Math.max(6, ...specs.map((s) => s.length)));

		const lines: string[] = [];
		for (let i = 0; i < entries.length; i++) {
			const e = entries[i]!;
			const val = vals[i]!;
			const spec = specs[i]!;
			const idCol = e.id.length <= maxId ? e.id.padEnd(maxId + 2) : `${e.id}  `;
			const valCol = val.length <= maxVal ? val.padEnd(maxVal + 2) : `${val}  `;
			const specCol = spec.length <= maxSpec ? spec.padEnd(maxSpec + 2) : `${spec}  `;
			lines.push(`  ${idCol}${valCol}${specCol}${e.label}`);
		}
		lines.push('');
		lines.push("Tip: run 'sauce set <module.key> <value>' or 'sauce reset <module.key>'.");
		return lines.join('\n');
	}

	private async applyValidatedSetting(
		moduleId: string,
		key: string,
		parsed: unknown
	): Promise<{
		readonly ok: true;
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly previous: unknown;
		readonly value: unknown;
	}> {
		const segments = parseSettingSegments(key);
		if (!segments) {
			throw new Error(`Invalid setting key "${key}".`);
		}
		const cleanKey = segments.join('.');
		const id = `${moduleId}.${cleanKey}`;
		const found = this.findSettingField(moduleId, cleanKey);
		if (found) {
			const { field } = found;
			if (field.kind === 'toggle' && typeof parsed !== 'boolean') {
				throw new Error(
					`Invalid value for "${id}": expected boolean (true|false), got ${JSON.stringify(parsed)}.`
				);
			}
			if (field.kind === 'slider' || field.kind === 'number') {
				if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
					throw new Error(
						`Invalid value for "${id}": expected a finite number, got ${JSON.stringify(parsed)}.`
					);
				}
				if (
					(field.min !== undefined && parsed < field.min) ||
					(field.max !== undefined && parsed > field.max)
				) {
					throw new Error(
						`Invalid value for "${id}": ${parsed} is outside valid range ${field.min ?? '-inf'}..${field.max ?? 'inf'}${field.unit ?? ''}.`
					);
				}
			}
			if (field.kind === 'select' && field.options?.length) {
				if (!field.options.some((o) => o.value === parsed)) {
					const valid = field.options.map((o) => String(o.value));
					throw new Error(
						`Invalid value for "${id}": expected one of (${valid.join(', ')}), got ${JSON.stringify(parsed)}.`
					);
				}
			}
		}

		const previous = found
			? this.readSettingFieldValue(moduleId, found.field)
			: this.getSetting(moduleId, cleanKey);

		if (found?.field.set) {
			await found.field.set(parsed, this.getModuleContext(moduleId) as any);
		}
		if (!found || found.field.source === 'owned') {
			await this.setSetting(moduleId, cleanKey, parsed);
		}

		return {
			ok: true,
			id,
			moduleId,
			key: cleanKey,
			previous: previous ?? null,
			value: parsed
		};
	}

	private async resetValidatedSetting(
		moduleId: string,
		key: string
	): Promise<{
		readonly ok: true;
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly previous: unknown;
		readonly value: unknown;
	}> {
		const segments = parseSettingSegments(key);
		if (!segments) {
			throw new Error(`Invalid setting key "${key}".`);
		}
		const cleanKey = segments.join('.');
		const found = this.findSettingField(moduleId, cleanKey);
		const previous = found
			? this.readSettingFieldValue(moduleId, found.field)
			: this.getSetting(moduleId, cleanKey);
		await this.resetSetting(moduleId, cleanKey, found?.field.defaultValue);
		if (found?.field.set && found.field.defaultValue !== undefined) {
			await found.field.set(found.field.defaultValue, this.getModuleContext(moduleId) as any);
		}
		const value = found
			? this.readSettingFieldValue(moduleId, found.field)
			: this.getSetting(moduleId, cleanKey);
		return {
			ok: true,
			id: `${moduleId}.${cleanKey}`,
			moduleId,
			key: cleanKey,
			previous: previous ?? null,
			value: value ?? null
		};
	}

	private pushUndoFrame(label: string, revertSteps: CommandStep[]): void {
		if (revertSteps.length === 0) return;
		this.undoStack.push({ label, revertSteps });
		if (this.undoStack.length > 32) {
			this.undoStack.shift();
		}
	}

	/** Builds the live unified command schema across active IPC targets and settings fields. */
	buildUnifiedSchema(): UnifiedCommandSchema {
		const desc = this.ipc.describe();
		const excludedByTarget: Record<string, ReadonlySet<string>> = {
			host: new Set(['complete', 'describe', 'schema', 'do', 'undo']),
			settings: new Set(['ask'])
		};
		const targets: UnifiedSchemaTarget[] = [];
		for (const summary of desc.targets ?? []) {
			const detail = this.ipc.describe(summary.target);
			const skipSet = excludedByTarget[summary.target];
			const methods = (detail.methods ?? [])
				.filter((m) => !skipSet?.has(m.method))
				.map((m) => ({
					method: m.method,
					...(m.argsHint ? { argsHint: m.argsHint } : {}),
					...(m.description ? { description: m.description } : {}),
					...(m.phrases?.length ? { phrases: m.phrases } : {}),
					destructive: isDestructiveCall(summary.target, m.method)
				}));
			if (methods.length > 0) {
				targets.push({ target: summary.target, methods });
			}
		}

		const settings = this.collectSettingDescriptors().map((d) => ({
			id: d.id,
			kind: d.kind,
			value: d.value,
			...(d.defaultValue !== undefined ? { defaultValue: d.defaultValue } : {}),
			...(d.min !== undefined ? { min: d.min } : {}),
			...(d.max !== undefined ? { max: d.max } : {}),
			...(d.unit ? { unit: d.unit } : {}),
			...(d.options ? { options: d.options } : {}),
			label: d.label,
			...(d.description ? { description: d.description } : {})
		}));

		return { targets, settings };
	}

	private formatCommandStepCli(step: CommandStep): string {
		if (step.op === 'undo') return 'sauce undo';
		if (step.op === 'reset') return `sauce reset ${step.id}`;
		if (step.op === 'set') return `sauce set ${step.id} ${JSON.stringify(step.value)}`;
		const args = step.args?.length ? ` ${step.args.join(' ')}` : '';
		return `sauce call ${step.target} ${step.method}${args}`;
	}

	private validateAndNormalizeStep(
		rawStep: CommandStep,
		schema: UnifiedCommandSchema
	): { step: CommandStep; destructive: boolean } {
		if (!rawStep || typeof rawStep !== 'object') {
			throw new Error('Planned command step must be an object.');
		}
		if (rawStep.op === 'undo') {
			return { step: { op: 'undo' }, destructive: false };
		}
		if (rawStep.op === 'reset' || rawStep.op === 'set') {
			const cleanId = String(rawStep.id ?? '').trim().toLowerCase();
			const match = schema.settings.find((s) => s.id.toLowerCase() === cleanId);
			if (!match) {
				throw new Error(`Unknown setting "${rawStep.id}" in planned step.`);
			}
			if (rawStep.op === 'reset') {
				return { step: { op: 'reset', id: match.id }, destructive: false };
			}
			return {
				step: { op: 'set', id: match.id, value: rawStep.value },
				destructive: false
			};
		}
		if (rawStep.op === 'call') {
			const rawT = String(rawStep.target ?? '').trim().toLowerCase();
			const rawM = String(rawStep.method ?? '').trim().toLowerCase();
			const targetEntry = schema.targets.find((t) => t.target.toLowerCase() === rawT);
			if (!targetEntry) {
				throw new Error(`Unknown IPC target "${rawStep.target}" in planned step.`);
			}
			const methodEntry = targetEntry.methods.find((m) => m.method.toLowerCase() === rawM);
			if (!methodEntry) {
				throw new Error(
					`Unknown IPC method "${targetEntry.target}.${rawStep.method}" in planned step.`
				);
			}
			const args = Array.isArray(rawStep.args)
				? rawStep.args.map((a) => String(a))
				: undefined;
			return {
				step:
					args && args.length > 0
						? { op: 'call', target: targetEntry.target, method: methodEntry.method, args }
						: { op: 'call', target: targetEntry.target, method: methodEntry.method },
				destructive: isDestructiveCall(targetEntry.target, methodEntry.method)
			};
		}
		throw new Error('Unsupported command step op.');
	}

	async performUndo(): Promise<{
		readonly ok: true;
		readonly undone: string;
		readonly steps: readonly CommandStep[];
		readonly remainingUndoCount: number;
	}> {
		const frame = this.undoStack.pop();
		if (!frame) {
			throw new Error('Nothing to undo.');
		}
		for (const step of frame.revertSteps) {
			if (step.op === 'set') {
				const { moduleId, key } = this.parseModuleAndKey(step.id);
				await this.applyValidatedSetting(moduleId, key, step.value);
			} else if (step.op === 'reset') {
				const { moduleId, key } = this.parseModuleAndKey(step.id);
				await this.resetValidatedSetting(moduleId, key);
			}
		}
		return {
			ok: true,
			undone: frame.label,
			steps: frame.revertSteps,
			remainingUndoCount: this.undoStack.length
		};
	}

	async executeCommandBatch(
		rawQuery: string,
		opts: { dryRun?: boolean; force?: boolean; format?: string } = {}
	): Promise<unknown> {
		const query = String(rawQuery ?? '').trim();
		if (!query) {
			throw new Error('Usage: sauce do "<natural language command...>" [--dry-run] [--yes]');
		}

		const dryRun = Boolean(opts.dryRun);
		const force = Boolean(opts.force);
		const isText = String(opts.format ?? '').trim().toLowerCase() === 'text';
		const t0 = typeof performance !== 'undefined' ? performance.now() : Date.now();
		const schema = this.buildUnifiedSchema();

		const fast = planFastPath(query, schema);
		let rawSteps: CommandStep[] = [];
		let mode: 'fast' | 'planner' | 'semantic' = 'fast';
		let modelName: string | undefined;

		if (fast.matchedAll) {
			rawSteps = fast.steps;
		} else {
			const planner = this.registry.useOptional<NlPlannerContract>('command-planner');
			if (planner && typeof planner.plan === 'function') {
				const gbnf = buildCommandGbnf(schema);
				const planned = await planner.plan({ query, schema, gbnf });
				if (planned && Array.isArray(planned.steps) && planned.steps.length > 0) {
					rawSteps = [...planned.steps];
					mode = 'planner';
					modelName = planned.model;
				}
			}
			if (rawSteps.length === 0 && fast.steps.length === 0) {
				const descriptors = this.collectSettingDescriptors();
				const askRes = await this.semantic.ask(query, descriptors, 5);
				if (askRes.proposed) {
					rawSteps = [
						askRes.proposed.op === 'reset'
							? { op: 'reset', id: askRes.proposed.id }
							: { op: 'set', id: askRes.proposed.id, value: askRes.proposed.value }
					];
					mode = 'semantic';
				}
			}
		}

		if (rawSteps.length === 0) {
			throw new Error(
				`Could not understand "${query}". Try e.g. 'sauce do "dark mode and mute"', 'sauce list', or enable a 'command-planner' capability provider.`
			);
		}

		const validated = rawSteps.map((s) => this.validateAndNormalizeStep(s, schema));
		const steps = validated.map((v) => v.step);
		const destructiveSteps = validated
			.filter((v) => v.destructive)
			.map((v) => this.formatCommandStepCli(v.step));

		if (destructiveSteps.length > 0 && !force && !dryRun) {
			throw new Error(
				`Refusing destructive action (${destructiveSteps.join('; ')}) without confirmation. Re-run with --yes (or preview with --dry-run).`
			);
		}

		if (dryRun) {
			const ms = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10;
			const payload = {
				ok: true,
				query,
				mode,
				dryRun: true,
				applied: false,
				steps,
				destructive: destructiveSteps,
				undoable: false,
				ms,
				...(modelName ? { model: modelName } : {})
			};
			if (!isText) return payload;
			const lines = [
				`Dry run (${mode}${modelName ? ` · ${modelName}` : ''}, ${ms} ms) — ${steps.length} step${steps.length === 1 ? '' : 's'}:`
			];
			steps.forEach((st, i) => lines.push(`  ${i + 1}. ${this.formatCommandStepCli(st)}`));
			if (destructiveSteps.length > 0) {
				lines.push(`Warning: includes destructive step(s); pass --yes when executing.`);
			}
			return lines.join('\n');
		}

		const revertSteps: CommandStep[] = [];
		const results: Array<{ step: CommandStep; command: string; result: unknown }> = [];

		for (const step of steps) {
			const command = this.formatCommandStepCli(step);
			if (step.op === 'undo') {
				const u = await this.performUndo();
				results.push({ step, command, result: u });
			} else if (step.op === 'set') {
				const { moduleId, key } = this.parseModuleAndKey(step.id);
				const mut = await this.applyValidatedSetting(moduleId, key, step.value);
				const found = this.findSettingField(moduleId, key);
				const wasUnset =
					mut.previous === null ||
					(found?.field.defaultValue !== undefined && mut.previous === found.field.defaultValue);
				revertSteps.push(
					wasUnset && found?.field.defaultValue === undefined
						? { op: 'reset', id: step.id }
						: { op: 'set', id: step.id, value: mut.previous }
				);
				results.push({ step, command, result: mut });
			} else if (step.op === 'reset') {
				const { moduleId, key } = this.parseModuleAndKey(step.id);
				const mut = await this.resetValidatedSetting(moduleId, key);
				if (mut.previous !== null && mut.previous !== undefined) {
					revertSteps.push({ op: 'set', id: step.id, value: mut.previous });
				}
				results.push({ step, command, result: mut });
			} else {
				const res = await this.ipc.dispatch({
					target: step.target,
					method: step.method,
					args: [...(step.args ?? [])]
				});
				if (!res.ok) {
					throw new Error(res.error ?? `Failed executing "${command}"`);
				}
				results.push({ step, command, result: res.result });
			}
		}

		this.pushUndoFrame(query, revertSteps.reverse());
		const ms = Math.round(((typeof performance !== 'undefined' ? performance.now() : Date.now()) - t0) * 10) / 10;
		const payload = {
			ok: true,
			query,
			mode,
			dryRun: false,
			applied: true,
			steps,
			results,
			undoable: revertSteps.length > 0,
			ms,
			...(modelName ? { model: modelName } : {})
		};
		if (!isText) return payload;
		const lines = [
			`Executed (${mode}${modelName ? ` · ${modelName}` : ''}, ${ms} ms) — ${steps.length} step${steps.length === 1 ? '' : 's'}:`
		];
		steps.forEach((st, i) => lines.push(`  ${i + 1}. ${this.formatCommandStepCli(st)}`));
		if (revertSteps.length > 0) {
			lines.push("Run 'sauce undo' to revert.");
		}
		return lines.join('\n');
	}

	/** Subscribes to a strongly-typed host lifecycle event topic. Returns an unsubscribe function. */
	on<K extends ShellEventName>(
		event: K,
		listener: (payload: HostEventMap[K], ev: EventHandle<any>) => void | boolean,
		opts?: EventSubscribeOptions
	): Unsubscribe;
	/** Subscribes to an opaque event topic (`(data, ev) => ...`). Pass `{ hook: true }` to intercept before listeners. */
	on<T = any>(
		event: string,
		listener: (
			data: T,
			ev: EventHandle<T extends Record<string, unknown> ? T : Record<string, unknown>>
		) => void | boolean,
		opts?: EventSubscribeOptions
	): Unsubscribe;
	on(
		event: string,
		listener: (data: any, ev: EventHandle<any>) => void | boolean,
		opts?: EventSubscribeOptions
	): Unsubscribe {
		if (opts?.hook) {
			let hset = this.eventHooks.get(event);
			if (!hset) {
				hset = new Set();
				this.eventHooks.set(event, hset);
			}
			hset.add(listener as EventListener<any>);
			return () => {
				const cur = this.eventHooks.get(event);
				if (!cur) return;
				cur.delete(listener as EventListener<any>);
				if (cur.size === 0) this.eventHooks.delete(event);
			};
		}

		let set = this.eventListeners.get(event);
		if (!set) {
			set = new Set();
			this.eventListeners.set(event, set);
		}
		set.add(listener as EventListener<any>);

		// Replay currently active retained handles to late subscribers.
		const active = this.activeEvents.get(event);
		if (active && active.size > 0) {
			for (const ev of [...active]) {
				if (ev.disposed) continue;
				try {
					listener(ev.data, ev);
				} catch (err) {
					this.onError(`Event replay error on "${event}" (${ev.id})`, err);
				}
			}
		}

		return () => {
			const cur = this.eventListeners.get(event);
			if (!cur) return;
			cur.delete(listener as EventListener<any>);
			if (cur.size === 0) this.eventListeners.delete(event);
		};
	}

	/** Emits a strongly-typed host lifecycle event (and mirrors it to IPC subscribers). */
	emit<K extends ShellEventName>(
		event: K,
		...args: undefined extends HostEventMap[K] ? [payload?: HostEventMap[K]] : [payload: HostEventMap[K]]
	): EventHandle<any>;
	/** Emits an opaque event on the host event bus, returning its live `EventHandle`. */
	emit<T extends Record<string, unknown> = Record<string, unknown>>(
		event: string,
		payload?: unknown
	): EventHandle<T>;
	emit(event: string, payload?: unknown): EventHandle<any> {
		if (event === 'host:active-monitor' && payload && typeof payload === 'object') {
			const c = (payload as { connector?: unknown }).connector;
			this._activeMonitorConnector = typeof c === 'string' && c.trim() ? c.trim() : null;
		}
		const isObj = Boolean(payload && typeof payload === 'object');
		const data: Record<string, unknown> = isObj
			? { ...(payload as Record<string, unknown>) }
			: payload !== undefined
				? { value: payload }
				: {};
		const source = typeof data.source === 'string' && data.source ? data.source : 'host';
		return this.dispatchLifecycleEvent(event, {
			source,
			ownerModuleId: 'host',
			data,
			rawPayload: isObj ? undefined : payload,
			retain: false,
			sensitive: false
		});
	}

	/** Topics explicitly permitted for external `sauce events emit|request` callers. */
	private readonly externalTopics = new Set<string>(['toast', 'preview', 'prompt', 'flash']);

	/** Marks `topic` as permitted for external `sauce events emit|request` callers. */
	allowExternalTopic(topic: string): Unsubscribe {
		const clean = topic.trim();
		if (!clean) return () => {};
		this.externalTopics.add(clean);
		return () => {
			this.externalTopics.delete(clean);
		};
	}

	/** Returns `true` when `topic` may be emitted via external IPC (`sauce events`). */
	isExternalTopicAllowed(topic: string): boolean {
		const clean = topic.trim();
		if (!clean) return false;
		if (clean.startsWith('user:') && clean.length > 'user:'.length) return true;
		if (this.externalTopics.has(clean)) return true;
		const bucket = this.topicRegistry.get(clean);
		if (bucket) {
			for (const entry of bucket) {
				if (entry.meta?.external === true) return true;
			}
		}
		return false;
	}

	/**
	 * Emits `topic` and awaits the resulting `EventHandle.result` (or times out).
	 * Used by `sauce events request` and `.mjs` hooks for interactive request/response flows.
	 */
	async request<T = unknown>(topic: string, payload?: unknown, timeoutMs = 60_000): Promise<T> {
		const handle = this.emit(topic, payload);
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
			return (await handle.result) as T;
		}
		let timer: ReturnType<typeof setTimeout> | null = null;
		try {
			return (await Promise.race([
				handle.result,
				new Promise<unknown>((resolve) => {
					timer = setTimeout(() => {
						timer = null;
						if (!handle.disposed) handle.dispose('timeout');
						resolve({ dismissed: true, reason: 'timeout' });
					}, timeoutMs);
				})
			])) as T;
		} finally {
			if (timer !== null) clearTimeout(timer);
		}
	}

	/** Returns all currently active retained `EventHandle`s for `topic`. */
	getActiveEvents<TPayload extends Record<string, unknown> = Record<string, unknown>>(
		topic: string
	): readonly EventHandle<TPayload>[] {
		const active = this.activeEvents.get(topic);
		return active ? ([...active] as EventHandle<TPayload>[]) : [];
	}

	private dispatchLifecycleEvent<TPayload extends Record<string, unknown>>(
		topic: string,
		opts: {
			source: string;
			ownerModuleId: string;
			data: TPayload;
			rawPayload?: unknown;
			retain: boolean;
			sensitive?: boolean;
			thread?: { threadId: string; parentId: string };
			onCleanup?: () => void;
			beforeDispatch?: (handle: EventHandle<TPayload>) => void;
		}
	): EventHandle<TPayload> {
		const id = `ev-${++this._eventSeq}`;
		const threadId = opts.thread?.threadId ?? id;
		const parentId = opts.thread?.parentId;

		const handle = new EventHandleImpl<TPayload>({
			id,
			threadId,
			parentId,
			topic,
			source: opts.source,
			ownerModuleId: opts.ownerModuleId,
			data: opts.data,
			onCleanup: () => {
				if (opts.retain) {
					const bucket = this.activeEvents.get(topic);
					if (bucket) {
						bucket.delete(handle);
						if (bucket.size === 0) this.activeEvents.delete(topic);
					}
				}
				opts.onCleanup?.();
			},
			onError: this.onError
		});

		const delivered = opts.rawPayload !== undefined ? opts.rawPayload : handle.data;

		// 1. Run pre-dispatch hooks (`on(..., { hook: true })`)
		const hooks = this.eventHooks.get(topic);
		if (hooks && hooks.size > 0) {
			for (const hookFn of [...hooks]) {
				try {
					const res = hookFn(delivered as Readonly<TPayload>, handle);
					if (res === false) {
						handle.cancel('hook-cancelled');
					}
				} catch (err) {
					this.onError(`Event hook error on "${topic}" (${id})`, err);
				}
				if (handle.disposed || handle.cancelled) {
					return handle;
				}
			}
		}

		// 2. Replace previous singleton/keyed handle only if hooks allowed this event through
		opts.beforeDispatch?.(handle);

		// 3. Retain if requested
		if (opts.retain && !handle.disposed) {
			let bucket = this.activeEvents.get(topic);
			if (!bucket) {
				bucket = new Set();
				this.activeEvents.set(topic, bucket);
			}
			bucket.add(handle);
		}

		// 4. Deliver `(data, handle)` to all `on()` subscribers
		const listeners = this.eventListeners.get(topic);
		if (listeners && listeners.size > 0) {
			for (const listener of [...listeners]) {
				try {
					listener(delivered as Readonly<TPayload>, handle);
				} catch (err) {
					this.onError(`Event listener error on "${topic}" (${id})`, err);
				}
			}
		}

		// 5. Mirror to IPC broadcast unless marked `sensitive: true`
		if (!opts.sensitive) {
			this.ipc.broadcast(topic, delivered);
		}
		return handle;
	}

	/** Returns an active module handle by ID, or `undefined` if not running. */
	getActiveModule(id: string): ActiveModuleHandle | undefined {
		return this.activeModules.get(id)?.handle;
	}

	/** Returns a snapshot of all currently active module handles in startup order. */
	getActiveModules(): readonly ActiveModuleHandle[] {
		return this.activeOrder
			.map((id) => this.activeModules.get(id)?.handle)
			.filter((h): h is ActiveModuleHandle => Boolean(h));
	}

	/** Returns the list of module IDs currently dormant (waiting for trigger/IPC hydration). */
	getDormantModules(): readonly string[] {
		return [...this.dormantModules.keys()].sort();
	}

	/** Returns host runtime status summary including active/failed counts and dormant on-demand modules. */
	status(): {
		readonly running: boolean;
		readonly mode: string;
		readonly uptimeMs: number;
		readonly moduleCount: number;
		readonly failedModuleCount: number;
		readonly capabilityCount: number;
		readonly dormantModules: readonly string[];
		readonly dehydratedCount: number;
		readonly worker: ReturnType<SauceCoreWorkerHost['status']>;
	} {
		return {
			running: this._running,
			mode: this._config.mode,
			uptimeMs: this._startedAt ? Date.now() - this._startedAt : 0,
			moduleCount: this.activeModules.size,
			failedModuleCount: this.failedModules.size,
			capabilityCount: this.registry.listCapabilities().length,
			dormantModules: this.getDormantModules(),
			dehydratedCount: this._dehydratedCount,
			worker: this.workerHost.status()
		};
	}

	/** Returns detailed on-demand module dormancy state for IPC inspection (`host dormancy-status`). */
	getDormancyStatus(): {
		readonly dormantModules: readonly string[];
		readonly activeOnDemandModules: readonly {
			readonly id: string;
			readonly surfaceActive: boolean;
			readonly dehydrateAfterMs: number;
			readonly dehydrationPending: boolean;
		}[];
		readonly dehydratedCount: number;
	} {
		const activeOnDemandModules: Array<{
			readonly id: string;
			readonly surfaceActive: boolean;
			readonly dehydrateAfterMs: number;
			readonly dehydrationPending: boolean;
		}> = [];
		for (const rec of this.activeModules.values()) {
			const activation =
				rec.resolvedNode.loaded.def.activation ?? this.loader.getManifest(rec.id)?.activation;
			if (activation?.mode !== 'on-demand') continue;
			activeOnDemandModules.push({
				id: rec.id,
				surfaceActive: Boolean(this.surfaceActiveState.get(rec.id)),
				dehydrateAfterMs: activation.dehydrateAfterMs ?? 0,
				dehydrationPending: this.dehydrationTimers.has(rec.id)
			});
		}
		activeOnDemandModules.sort((a, b) => a.id.localeCompare(b.id));
		return {
			dormantModules: this.getDormantModules(),
			activeOnDemandModules,
			dehydratedCount: this._dehydratedCount
		};
	}

	/** Lists all known module manifests (pure metadata, zero JS imported) for dynamic UI host pickers. */
	listAvailableModules(): readonly AvailableModuleInfo[] {
		const ids = this.loader.listRegisteredModules();
		const out: AvailableModuleInfo[] = [];
		for (const id of ids) {
			const manifest = this.loader.getManifest(id) as
				| (Record<string, unknown> & {
						kind?: AvailableModuleInfo['kind'];
						meta?: AvailableModuleInfo['meta'];
						declaredSurfaces?: readonly string[];
				  })
				| undefined;
			if (!manifest) continue;
			const activeRec = this.activeModules.get(id);
			const isDormant = this.dormantModules.has(id);
			const activeSurfaces = activeRec?.handle.surfaces
				? Object.keys(activeRec.handle.surfaces)
				: [];
			const surfaces =
				activeSurfaces.length > 0
					? activeSurfaces
					: Array.isArray(manifest.declaredSurfaces)
						? manifest.declaredSurfaces
						: [];
			out.push({
				id,
				...(manifest.kind ? { kind: manifest.kind } : {}),
				meta: Object.freeze({ ...(manifest.meta ?? {}) }),
				provides: this.loader.getProvides(id),
				surfaces,
				active: Boolean(activeRec),
				...(isDormant ? { dormant: true } : {})
			});
		}
		return out;
	}

	/** Returns diagnostic records for any modules that failed to start or were skipped due to failed dependencies. */
	getFailedModules(): readonly FailedModuleRecord[] {
		return [...this.failedModules.values()];
	}

	private findFailedRequiredCapabilities(
		node: ResolvedModuleNode,
		graph: ResolvedModuleGraph,
		failedIds: ReadonlySet<string>,
		failedCapabilities: ReadonlySet<string>
	): string[] {
		const missing: string[] = [];
		for (const rawCap of getRequiredCapabilities(node.loaded.def)) {
			const cap = normalizeCapabilityKey(rawCap);
			if (this.registry.has(cap)) continue;
			const owner = graph.capabilityOwners.get(cap);
			if (
				failedCapabilities.has(cap) ||
				(owner !== undefined && (failedIds.has(owner) || this.failedModules.has(owner)))
			) {
				missing.push(cap);
			}
		}
		return missing;
	}

	private recordModuleFailure(
		node: ResolvedModuleNode,
		reason: 'start-error' | 'dependency-failed',
		errorMsg: string,
		failedIds: Set<string>,
		failedCapabilities: Set<string>,
		err?: unknown
	): void {
		failedIds.add(node.id);
		for (const cap of node.provides) {
			if (!this.registry.has(cap)) {
				failedCapabilities.add(cap);
			}
		}
		if (reason === 'start-error') {
			this.onError(`Module "${node.id}" failed to start: ${errorMsg}`, err);
		} else {
			this.onWarn(errorMsg);
		}
		this.storeFailure(node.id, reason, errorMsg);
	}

	/** Records modules quarantined during graph resolution (already logged by the resolver). */
	private recordQuarantined(failures: readonly QuarantinedModule[]): void {
		for (const f of failures) {
			this.storeFailure(f.id, f.reason, f.error);
		}
	}

	private storeFailure(id: string, reason: FailedModuleRecord['reason'], errorMsg: string): void {
		this.failedModules.set(id, {
			id,
			error: errorMsg,
			reason,
			failedAt: Date.now()
		});
		this.emit('host:module-failed', { id, error: errorMsg });
	}

	/** Throws the quarantine error if `id` itself was quarantined while resolving `graph`. */
	private throwIfQuarantined(graph: ResolvedModuleGraph, id: string): void {
		const failure = graph.failedModules.find((f) => f.id === id);
		if (failure) throw new Error(failure.error);
	}

	/**
	 * Boots the host runtime:
	 * 1. Loads base CSS + active theme CSS
	 * 2. Resolves the unified acyclic DAG of enabled root modules, their children, and needed service modules
	 * 3. Starts modules in strict topological dependency order with per-module fault isolation
	 * 4. Registers the built-in `host` IPC target
	 */
	async start(): Promise<void> {
		if (this._running) return;

		this.failedModules.clear();
		this._dehydratedCount = 0;
		this.hostScope = createHostScope((err) => this.onError('Host scope cleanup error', err));

		try {
			if (this.baseCss) {
				this.css.loadBaseLayers(this.baseCss);
			}
			if (!this.deferInitialThemeApply) {
				await this.css.applyTheme(this._config.theme);
			}

			const { eagerRootIds, dormantCandidates } = this.resolveBootPartitions(this._config, false);
			const graph = await resolveModuleGraph({
				config: this._config,
				loader: this.loader,
				registry: this.registry,
				rootModuleIds: eagerRootIds,
				onWarn: this.onWarn
			});
			this.recordQuarantined(graph.failedModules);

			const failedIds = new Set<string>();
			const failedCapabilities = new Set<string>();

			const profBoot = Boolean(getEnv('SHELL_PROFILE_BOOT'));
			const tBoot0 = profBoot ? performance.now() : 0;
			const slowStarts: { id: string; ms: number }[] = [];

			// Partition the already topologically-sorted DAG into parallel waves using `node.deps`
			// so independent modules initialize concurrently (517ms -> ~150ms), yielding between
			// waves so the GTK4/Wayland main loop stays responsive throughout boot.
			const waveIndex = new Map<string, number>();
			const waves: ResolvedModuleNode[][] = [];

			for (const node of graph.orderedModules) {
				let depWave = -1;
				for (const depId of node.deps) {
					const dw = waveIndex.get(depId);
					if (dw !== undefined && dw > depWave) depWave = dw;
				}
				const w = depWave + 1;
				waveIndex.set(node.id, w);
				while (waves.length <= w) waves.push([]);
				waves[w].push(node);
			}

			for (let wi = 0; wi < waves.length; wi++) {
				const wave = waves[wi];
				await Promise.all(
					wave.map(async (node) => {
						const missingCaps = this.findFailedRequiredCapabilities(
							node,
							graph,
							failedIds,
							failedCapabilities
						);
						if (missingCaps.length > 0) {
							this.recordModuleFailure(
								node,
								'dependency-failed',
								`Skipped module "${node.id}": required capability ${missingCaps.join(', ')} failed to register.`,
								failedIds,
								failedCapabilities
							);
							return;
						}
						try {
							const tm0 = profBoot ? performance.now() : 0;
							await this.startResolvedModule(node);
							if (profBoot) {
								const dt = performance.now() - tm0;
								if (dt >= 5) slowStarts.push({ id: node.id, ms: Math.round(dt * 10) / 10 });
							}
						} catch (err) {
							const errorMsg = err instanceof Error ? err.message : String(err);
							this.recordModuleFailure(
								node,
								'start-error',
								errorMsg,
								failedIds,
								failedCapabilities,
								err
							);
						}
					})
				);
				// Yield a macrotask between waves so GTK4/Wayland events never starve during boot
				if (wi + 1 < waves.length && typeof setTimeout === 'function') {
					await new Promise<void>((r) => setTimeout(r, 0));
				}
			}

			if (profBoot) {
				slowStarts.sort((a, b) => b.ms - a.ms);
				console.log(
					`[shell:profile] ShellHost.start() ${Math.round(performance.now() - tBoot0)}ms (${waves.length} waves); slowest modules:`,
					JSON.stringify(slowStarts.slice(0, 15))
				);
			}

			const attempted = graph.orderedModules.length + graph.failedModules.length;
			if (attempted > 0 && this.activeModules.size === 0) {
				const firstFailure = this.failedModules.values().next().value;
				throw new Error(
					`All ${attempted} module(s) failed to start` +
						(firstFailure ? ` (first failure in "${firstFailure.id}": ${firstFailure.error})` : '.')
				);
			}

			this.hostScope.add(
				this.on('host:check-request', () => {
					void this.check()
						.then((report) => {
							this.emit('host:check-report', report);
						})
						.catch((err) => {
							this.onError('host:check-request failed', err);
						});
				})
			);

			const removeHostIpc = this.ipc.registerHostBuiltins({
				status: () => this.status(),
				modules: () =>
					this.getActiveModules().map((m) => ({
						id: m.id,
						provides: m.provides,
						meta: m.def.meta ?? null,
						children: m.children,
						surfaces: Object.keys(m.surfaces)
					})),
				reload: async (id) => {
					const handle = await this.reloadModule(id);
					return { reloaded: handle.id };
				},
				enable: async (id) => {
					const handle = await this.enableModule(id);
					return { enabled: handle.id };
				},
				disable: async (id) => {
					await this.disableModule(id);
					return { disabled: id };
				},
				hydrate: async (id) => {
					const handle = await this.hydrateModule(id, undefined, 'ipc');
					return { hydrated: handle.id };
				},
				dehydrate: async (id) => {
					const dehydrated = await this.dehydrateModule(id, { reason: 'ipc' });
					return { id, dehydrated };
				},
				dormancyStatus: () => this.getDormancyStatus(),
				doctor: () => this.check(),
				complete: (kind = '', prefix = '', arg = '') => {
					const cleanKind = kind.trim().toLowerCase();
					const cleanPrefix = prefix.trim().toLowerCase();
					const cleanArg = arg.trim();
					let candidates: string[];
					switch (cleanKind) {
						case 'targets':
							candidates = Object.keys(this.ipc.listTargets());
							break;
						case 'methods': {
							const targets = this.ipc.listTargets();
							const exact = targets[cleanArg];
							if (exact) {
								candidates = exact;
							} else {
								const ciKey = Object.keys(targets).find(
									(k) => k.toLowerCase() === cleanArg.toLowerCase()
								);
								candidates = ciKey ? (targets[ciKey] ?? []) : [];
							}
							break;
						}
						case 'settings':
							candidates = this.collectSettingDescriptors().map((d) => d.id);
							break;
						case 'modules':
							candidates = [...this.loader.listRegisteredModules()].sort();
							break;
						case 'pages':
							candidates = this.settings
								.getResolvedPages()
								.map((rp) => rp.page.id)
								.sort();
							break;
						default:
							candidates = [];
					}
					if (!cleanPrefix) return candidates;
					return candidates.filter((c) => c.toLowerCase().startsWith(cleanPrefix));
				},
				schema: (format = 'json') => {
					const schema = this.buildUnifiedSchema();
					return format.trim().toLowerCase() === 'gbnf' ? buildCommandGbnf(schema) : schema;
				},
				do: (query = '', dryRun = 'false', force = 'false', format = '') =>
					this.executeCommandBatch(query, {
						dryRun: dryRun.trim().toLowerCase() === 'true',
						force: force.trim().toLowerCase() === 'true',
						format
					}),
				undo: async (format = '') => {
					const res = await this.performUndo();
					if (format.trim().toLowerCase() === 'text') {
						return `Undid "${res.undone}" (${res.steps.length} setting${res.steps.length === 1 ? '' : 's'} reverted).`;
					}
					return res;
				},
				workerStatus: () => this.workerHost.status(),
				workerRestart: async () => {
					const ok = await this.workerHost.restart();
					return { ok, ...this.workerHost.status() };
				},
				isModuleProtected: (id) => this.protectedModules.has(id)
			});
			this.hostScope.add(removeHostIpc);
			const parseExternalPayload = (raw?: string): Record<string, unknown> => {
				if (!raw || !raw.trim()) return {};
				try {
					const parsed = JSON.parse(raw);
					if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
						return parsed as Record<string, unknown>;
					}
					return { value: parsed };
				} catch {
					return { value: raw };
				}
			};
			const normalizeExternalSource = (data: Record<string, unknown>): Record<string, unknown> => {
				const rawSrc = typeof data.source === 'string' && data.source.trim() ? data.source.trim() : 'cli';
				const source = rawSrc.startsWith('external:') ? rawSrc : `external:${rawSrc}`;
				return { ...data, source };
			};
			const removeEventsIpc = this.ipc.registerTarget(
				'events',
				{
					emit: (topic?: string, rawJson?: string) => {
						const clean = String(topic ?? '').trim();
						if (!clean) throw new Error('Usage: sauce events emit <topic> [json]');
						if (!this.isExternalTopicAllowed(clean)) {
							throw new Error(
								`Security policy: topic "${clean}" is not externally emittable. Allowed: user:* or topics marked external.`
							);
						}
						const data = normalizeExternalSource(parseExternalPayload(rawJson));
						const handle = this.emit(clean, data);
						return { ok: true, topic: clean, id: handle.id, source: handle.source };
					},
					request: async (topic?: string, rawJson?: string, rawTimeoutMs?: string) => {
						const clean = String(topic ?? '').trim();
						if (!clean) throw new Error('Usage: sauce events request <topic> [json]');
						if (!this.isExternalTopicAllowed(clean)) {
							throw new Error(
								`Security policy: topic "${clean}" is not externally emittable. Allowed: user:* or topics marked external.`
							);
						}
						const data = normalizeExternalSource(parseExternalPayload(rawJson));
						const parsedTimeout = rawTimeoutMs !== undefined ? Number(rawTimeoutMs) : 60_000;
						const timeoutMs =
							Number.isFinite(parsedTimeout) && parsedTimeout > 0 ? parsedTimeout : 60_000;
						return await this.request(clean, data, timeoutMs);
					},
					list: () => {
						const declared: Array<{
							topic: string;
							source: string;
							owner: string;
							external: boolean;
							label?: string;
						}> = [];
						for (const bucket of this.topicRegistry.values()) {
							for (const e of bucket) {
								declared.push({
									topic: e.topic,
									source: typeof e.meta?.source === 'string' ? e.meta.source : e.moduleId,
									owner: e.moduleId,
									external: this.isExternalTopicAllowed(e.topic),
									label: typeof e.meta?.label === 'string' ? e.meta.label : undefined
								});
							}
						}
						return {
							externalTopics: [...this.externalTopics].sort(),
							topics: declared
						};
					}
				},
				{
					emit: {
						label: 'Emit Host Event',
						description: 'Broadcast a permitted external event topic onto the shell event bus',
						argsHint: '<topic> [json]',
						bindable: false
					},
					request: {
						label: 'Request Host Event',
						description: 'Send a synchronous request event and await handler response',
						argsHint: '<topic> [json] [timeoutMs]',
						bindable: false
					},
					list: {
						label: 'List Event Topics',
						description: 'List declared and externally allowed event bus topics',
						bindable: false
					}
				}
			);
			this.hostScope.add(removeEventsIpc);
			const removeSettingsIpc = this.ipc.registerTarget(
				'settings',
				{
					open: (page?: string, anchor?: string) => {
						this.openSettings(page, anchor);
						return { ok: true, page: page ?? null, anchor: anchor ?? null };
					},
					search: (query = '') => this.settings.search(query),
					find: (query = '') => {
						const q = String(query ?? '').trim();
						const hits = q ? this.settings.search(q, 24) : [];
						const top = hits[0] ?? null;
						if (top) {
							this.openSettings(top.pageId, top.anchorKey, '');
						} else {
							this.openSettings(undefined, undefined, q);
						}
						return { ok: true, query: q, topHit: top, hits };
					},
					highlight: (page = '', anchor = '') => {
						this.openSettings(page, anchor, '');
						return { ok: true, page: page || null, anchor: anchor || null };
					},
					list: () =>
						this.settings.getResolvedPages().map((rp) => ({
							id: rp.page.id,
							category: rp.category.id,
							label: rp.page.label,
							description: rp.page.description
						})),
					keys: (filter = '', format = '') => {
						const entries = this.collectSettingDescriptors(filter);
						return format.trim().toLowerCase() === 'text'
							? this.formatSettingsTable(entries)
							: entries;
					},
					get: (moduleOrDotKey = '', key = '', format = '') => {
						const rawTarget = String(moduleOrDotKey ?? '').trim();
						const rawKey = String(key ?? '').trim();
						const isText = format.trim().toLowerCase() === 'text';

						if (!rawTarget || (!rawKey && !rawTarget.includes('.'))) {
							const entries = this.collectSettingDescriptors(rawTarget);
							return isText ? this.formatSettingsTable(entries) : entries;
						}

						const resolved = this.parseModuleAndKey(rawTarget, rawKey);
						if (!resolved.moduleId || !resolved.key) {
							throw new Error('Usage: sauce get <module.key>  (or sauce get <module>)');
						}
						const segments = parseSettingSegments(resolved.key);
						if (!segments) {
							throw new Error(`Invalid setting key "${resolved.key}".`);
						}
						const cleanKey = segments.join('.');
						const found = this.findSettingField(resolved.moduleId, cleanKey);
						const value = found
							? this.readSettingFieldValue(resolved.moduleId, found.field)
							: this.getSetting(resolved.moduleId, cleanKey);
						const id = `${resolved.moduleId}.${cleanKey}`;
						const descriptor = {
							id,
							moduleId: resolved.moduleId,
							key: cleanKey,
							value: value !== undefined ? value : null,
							...(found
								? {
										pageId: found.pageId,
										label: found.field.label,
										...(found.field.description
											? { description: found.field.description }
											: {}),
										kind: found.field.kind,
										source: found.field.source,
										...(found.field.defaultValue !== undefined
											? { defaultValue: found.field.defaultValue }
											: {}),
										...(found.field.min !== undefined ? { min: found.field.min } : {}),
										...(found.field.max !== undefined ? { max: found.field.max } : {}),
										...(found.field.step !== undefined ? { step: found.field.step } : {}),
										...(found.field.unit ? { unit: found.field.unit } : {}),
										...(found.field.options?.length
											? { options: found.field.options.map((o) => String(o.value)) }
											: {})
									}
								: { source: 'owned' as const, kind: 'unknown' })
						};

						if (isText) {
							const spec = this.formatSettingTypeSpec(descriptor);
							const defStr =
								'defaultValue' in descriptor && descriptor.defaultValue !== undefined
									? `, default: ${JSON.stringify(descriptor.defaultValue)}`
									: '';
							const labelStr =
								'label' in descriptor && descriptor.label ? ` — ${descriptor.label}` : '';
							return `${descriptor.id} = ${JSON.stringify(descriptor.value)}  (${spec}${defStr})${labelStr}`;
						}
						return descriptor;
					},
					set: async (moduleOrDotKey = '', keyOrVal?: string, maybeVal?: string) => {
						const first = String(moduleOrDotKey ?? '').trim();
						let moduleId: string;
						let key: string;
						let rawValStr: string | undefined;

						if (first.includes('.') && maybeVal === undefined) {
							const parsedKey = this.parseModuleAndKey(first);
							moduleId = parsedKey.moduleId;
							key = parsedKey.key;
							rawValStr = keyOrVal;
						} else {
							moduleId = first;
							key = typeof keyOrVal === 'string' ? keyOrVal.trim() : '';
							rawValStr = maybeVal;
						}

						if (!moduleId || !key || rawValStr === undefined) {
							throw new Error(
								'Usage: sauce set <module.key> <value>  (or sauce set <module> <key> <value>)'
							);
						}

						let parsed: unknown = rawValStr;
						try {
							parsed = JSON.parse(rawValStr);
						} catch {
							// treat unquoted tokens cleanly as strings
						}

						const res = await this.applyValidatedSetting(moduleId, key, parsed);
						const found = this.findSettingField(moduleId, key);
						const wasUnset =
							res.previous === null && found?.field.defaultValue === undefined;
						this.pushUndoFrame(`set ${res.id}`, [
							wasUnset ? { op: 'reset', id: res.id } : { op: 'set', id: res.id, value: res.previous }
						]);
						return res;
					},
					reset: async (moduleOrDotKey = '', key = '') => {
						const resolved = this.parseModuleAndKey(moduleOrDotKey, key);
						if (!resolved.moduleId || !resolved.key) {
							throw new Error('Usage: sauce reset <module.key>  (or sauce reset <module> <key>)');
						}
						const res = await this.resetValidatedSetting(resolved.moduleId, resolved.key);
						if (res.previous !== null && res.previous !== undefined) {
							this.pushUndoFrame(`reset ${res.id}`, [{ op: 'set', id: res.id, value: res.previous }]);
						}
						return res;
					},
					ask: async (query = '', applyFlag = 'false', format = '') => {
						const descriptors = this.collectSettingDescriptors();
						let res: SemanticAskResult = await this.semantic.ask(query, descriptors, 5);
						const wantApply = applyFlag.trim().toLowerCase() === 'true';

						if (wantApply) {
							if (!res.proposed) {
								const topIds = res.matches
									.slice(0, 3)
									.map((m) => `${m.id} (${Math.round(m.score * 100)}%)`)
									.join(', ');
								throw new Error(
									`No safe automatic mutation inferred for "${res.query}".` +
										(topIds ? ` Top matches: ${topIds}.` : '') +
										" Use 'sauce set <module.key> <value>' directly."
								);
							}
							const mutation =
								res.proposed.op === 'reset'
									? await this.resetValidatedSetting(res.proposed.moduleId, res.proposed.key)
									: await this.applyValidatedSetting(
											res.proposed.moduleId,
											res.proposed.key,
											res.proposed.value
										);
							res = {
								...res,
								applied: true,
								previous: mutation.previous,
								value: mutation.value
							};
						}

						return format.trim().toLowerCase() === 'text'
							? this.semantic.formatAskText(res)
							: res;
					}
				},
				{
					open: {
						label: 'Open Settings',
						description: 'Open the Settings window (optionally focused on page[#anchor])',
						argsHint: '[page[#anchor]] [anchor]'
					},
					search: {
						label: 'Search Settings',
						description: 'Search Settings pages and options by query string',
						argsHint: '<query>',
						bindable: false
					},
					find: {
						label: 'Find & Open Setting',
						description: 'Search Settings and open the Settings window to the best match',
						argsHint: '<query>',
						bindable: false
					},
					highlight: {
						label: 'Highlight Setting',
						description: 'Open Settings and highlight a specific field anchor',
						argsHint: '<page> <anchor>',
						bindable: false
					},
					list: {
						label: 'List Settings Pages',
						description: 'List all registered Settings pages and categories',
						bindable: false
					},
					keys: {
						label: 'List Setting Keys',
						description: 'List setting keys, current values, types/ranges, and labels',
						argsHint: '[filter] [format]',
						bindable: false
					},
					get: {
						label: 'Get Setting',
						description: 'Read a single <module.key> or list settings for [module]',
						argsHint: '[module.key|module] [key] [format]',
						bindable: false
					},
					set: {
						label: 'Set Setting',
						description: 'Validate, update, apply live, and persist a setting',
						argsHint: '<module.key> <value>',
						bindable: false
					},
					reset: {
						label: 'Reset Setting',
						description: 'Reset a setting back to its schema default',
						argsHint: '<module.key>',
						bindable: false
					},
					ask: {
						label: 'Natural-Language Settings Query',
						description: 'Match settings semantically via any active embedder capability (or lexical fallback) and optionally apply safe mutations',
						argsHint: '<query> [apply] [format]',
						bindable: false
					}
				}
			);
			this.hostScope.add(removeSettingsIpc);

			// Register declarative settings for isolated-process modules (manifest.process.isolation === 'isolated')
			// without starting them in this process, so users can configure them from Settings.
			for (const modId of this.loader.listRegisteredModules()) {
				if (this.activeModules.has(modId)) continue;
				const manifest = this.loader.getManifest(modId);
				if (manifest?.process?.isolation !== 'isolated') continue;
				try {
					const loaded = await this.loader.loadModule(modId);
					if (loaded.def.settings) {
						const unreg = this.settings.register(loaded.def.settings);
						this.hostScope.add(unreg);
					}
				} catch {
					// isolated module settings are optional
				}
			}

			for (const [dormantId, activation] of dormantCandidates) {
				if (
					graph.moduleMap.has(dormantId) ||
					this.activeModules.has(dormantId) ||
					this.failedModules.has(dormantId)
				) {
					continue;
				}
				this.armDormantModule(dormantId, activation);
			}

			this._running = true;
			this._startedAt = Date.now();
			this.emit('host:started', {
				mode: this._config.mode,
				modules: [...this.activeOrder]
			});
		} catch (err) {
			await this.teardownAll();
			throw err;
		}
	}

	/** Cleanly stops all active modules (LIFO), clears dormancy state & timers, IPC targets, and CSS layers. */
	async stop(): Promise<void> {
		if (
			!this._running &&
			this.activeOrder.length === 0 &&
			this.dormantModules.size === 0 &&
			this.dehydrationTimers.size === 0
		) {
			return;
		}
		this._running = false;
		this._startedAt = null;
		this.failedModules.clear();
		this.faultWindows.clear();
		this.quarantiningModules.clear();
		await this.teardownAll();
		this.emit('host:stopped');
	}

	private async teardownAll(): Promise<void> {
		for (const timer of this.dehydrationTimers.values()) {
			clearTimeout(timer);
		}
		this.dehydrationTimers.clear();
		for (const dormantId of [...this.dormantModules.keys()]) {
			this.disarmDormantModule(dormantId);
		}
		this.surfaceActiveState.clear();
		while (this.activeOrder.length > 0) {
			const id = this.activeOrder[this.activeOrder.length - 1];
			await this.stopSingleModule(id);
		}
		await this.workerHost.stop();
		this.hostScope?.dispose();
		this.hostScope = null;
		this.registry.clear();
		this.css.dispose();
	}

	private resolveActivationSentinelPath(
		id: string,
		config: HostConfig,
		activation?: ModuleActivationSpec
	): string | null {
		const modOpts = config.modules[id]?.options as Record<string, unknown> | undefined;
		const override =
			typeof modOpts?.sentinelPath === 'string' && modOpts.sentinelPath.trim()
				? modOpts.sentinelPath.trim()
				: null;
		const raw = override ?? (typeof activation?.sentinel === 'string' ? activation.sentinel.trim() : '');
		if (!raw) return null;
		let expanded = raw;
		if (expanded === '$XDG_CONFIG_HOME' || expanded.startsWith('$XDG_CONFIG_HOME/')) {
			const cfgDir = getUserConfigDir();
			expanded =
				expanded === '$XDG_CONFIG_HOME'
					? cfgDir
					: `${cfgDir}/${expanded.slice('$XDG_CONFIG_HOME/'.length)}`;
		} else {
			expanded = expandTilde(expanded);
		}
		return normalizePosixPath(expanded);
	}

	private shouldBootDormantForConfig(
		id: string,
		config: HostConfig,
		activation?: ModuleActivationSpec
	): boolean {
		const cfg = config.modules[id];
		if (!cfg || cfg.enabled === false) return false;
		if (!activation || activation.mode !== 'on-demand') return false;
		const opts = cfg.options as Record<string, unknown> | undefined;
		if (opts?.eager === true || opts?.dormant === false) return false;
		if (opts?.dormant === true) return true;
		const sentinelPath = this.resolveActivationSentinelPath(id, config, activation);
		if (sentinelPath) {
			const autoOpen = opts?.autoOpen !== false;
			if (autoOpen && !fileExistsSync(sentinelPath)) {
				return false;
			}
		}
		return true;
	}

	private resolveBootPartitions(
		config: HostConfig,
		preserveActive: boolean
	): { eagerRootIds: string[]; dormantCandidates: Map<string, ModuleActivationSpec> } {
		const enabledRoots = getEnabledRootModuleIds(config);
		const eagerRootIds: string[] = [];
		const dormantCandidates = new Map<string, ModuleActivationSpec>();
		for (const id of enabledRoots) {
			if (preserveActive && this.activeModules.has(id)) {
				eagerRootIds.push(id);
				continue;
			}
			const activation = this.loader.getManifest(id)?.activation;
			if (
				activation?.mode === 'on-demand' &&
				this.shouldBootDormantForConfig(id, config, activation)
			) {
				dormantCandidates.set(id, activation);
			} else {
				eagerRootIds.push(id);
			}
		}
		return { eagerRootIds, dormantCandidates };
	}

	private clearDehydrationTimer(id: string): void {
		const timer = this.dehydrationTimers.get(id);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.dehydrationTimers.delete(id);
		}
	}

	private scheduleDehydrationTimer(id: string, delayMs: number): void {
		this.clearDehydrationTimer(id);
		if (!this._running || !Number.isFinite(delayMs) || delayMs <= 0) return;
		const timer = setTimeout(() => {
			if (this.dehydrationTimers.get(id) === timer) {
				this.dehydrationTimers.delete(id);
			}
			if (!this._running || !this.activeModules.has(id)) return;
			if (this.surfaceActiveState.get(id) === true) return;
			if (this.moduleOpLocks.has(id) || this.dormantModules.get(id)?.hydrating) return;
			void this.dehydrateModule(id, { reason: 'idle-timeout' }).catch((err) => {
				this.onWarn(
					`Idle dehydration failed for "${id}": ${err instanceof Error ? err.message : String(err)}`
				);
			});
		}, delayMs);
		unrefNodeTimer(timer);
		this.dehydrationTimers.set(id, timer);
	}

	private hasActiveDependent(id: string): boolean {
		for (const other of this.activeModules.values()) {
			if (other.id === id) continue;
			if (other.handle.children.includes(id) || other.resolvedNode.deps.includes(id)) {
				return true;
			}
			const depCaps = [
				...getRequiredCapabilities(other.handle.def),
				...getOptionalCapabilities(other.handle.def)
			];
			for (const cap of depCaps) {
				if (this.registry.getOwner(normalizeCapabilityKey(cap)) === id) {
					return true;
				}
			}
		}
		return false;
	}

	private armDormantModule(id: string, activation: ModuleActivationSpec): void {
		if (this.activeModules.has(id)) return;
		this.disarmDormantModule(id);
		const seenTopics = new Set<string>();
		const triggers: string[] = [];
		for (const raw of activation.triggers ?? []) {
			const topic = typeof raw === 'string' ? raw.trim() : '';
			if (!topic || seenTopics.has(topic)) continue;
			seenTopics.add(topic);
			triggers.push(topic);
		}
		const record: DormantModuleRecord = {
			id,
			activation,
			triggers,
			cleanups: [],
			pendingEvents: [],
			hydrating: null
		};
		const disposeIpc = this.ipc.registerDormantTarget(id, async () => {
			await this.hydrateModule(id, undefined, 'ipc');
			return this.activeModules.has(id);
		});
		record.cleanups.push(disposeIpc);

		for (const topic of triggers) {
			const unsub = this.on(topic, (data, ev) => {
				record.pendingEvents.push({ topic, data, ev });
				void this.hydrateModule(id, topic, 'event-trigger').catch((err) => {
					this.onError(`On-demand hydration failed for "${id}" on "${topic}"`, err);
				});
			});
			record.cleanups.push(unsub);
		}
		this.dormantModules.set(id, record);
	}

	private disarmDormantModule(id: string): DormantModuleRecord | undefined {
		const record = this.dormantModules.get(id);
		if (!record) return undefined;
		this.dormantModules.delete(id);
		for (const fn of record.cleanups) {
			try {
				fn();
			} catch {
				// ignore cleanup failure
			}
		}
		record.cleanups.length = 0;
		return record;
	}

	/**
	 * Hydrates a dormant `on-demand` module (plus any missing DAG dependencies), replays queued
	 * triggering events onto the newly started module's listeners, and emits `'host:module-hydrated'`.
	 */
	async hydrateModule(
		id: string,
		trigger?: string,
		reason = 'manual'
	): Promise<ActiveModuleHandle> {
		if (!this._running) {
			throw new Error(`Cannot hydrate module "${id}" while host is stopped.`);
		}
		return this.withModuleLock(id, async () => {
			const existing = this.activeModules.get(id);
			if (existing) {
				const staleDormant = this.disarmDormantModule(id);
				if (staleDormant && staleDormant.pendingEvents.length > 0) {
					this.replayDormantEvents(existing, staleDormant.pendingEvents);
				}
				return existing.handle;
			}

			this.clearDehydrationTimer(id);
			const cfgEntry = this._config.modules[id];
			if (cfgEntry?.enabled === false) {
				this.disarmDormantModule(id);
				throw new Error(`Cannot hydrate disabled module "${id}" — enable it first.`);
			}
			if (!this.loader.hasModule(id)) {
				this.disarmDormantModule(id);
				throw new Error(`Cannot hydrate unknown module "${id}".`);
			}

			const dormantSnapshot = this.dormantModules.get(id);
			const graph = await resolveModuleGraph({
				config: this._config,
				loader: this.loader,
				registry: this.registry,
				rootModuleIds: [id],
				onWarn: this.onWarn
			});
			this.recordQuarantined(graph.failedModules);
			this.throwIfQuarantined(graph, id);

			for (const node of graph.orderedModules) {
				if (!this.activeModules.has(node.id)) {
					if (node.id !== id) {
						this.disarmDormantModule(node.id);
					}
					try {
						await this.startResolvedModule(node);
					} catch (err) {
						if (node.id === id) {
							this.disarmDormantModule(id);
						}
						throw err;
					}
				}
				this.failedModules.delete(node.id);
			}

			const finalizedDormant = this.disarmDormantModule(id) ?? dormantSnapshot;
			const activeRec = this.activeModules.get(id);
			if (!activeRec) {
				throw new Error(`Module "${id}" did not activate after hydrateModule().`);
			}

			const queued = finalizedDormant?.pendingEvents
				? finalizedDormant.pendingEvents.splice(0, finalizedDormant.pendingEvents.length)
				: [];
			if (queued.length > 0) {
				this.replayDormantEvents(activeRec, queued);
			}

			const effectiveTrigger = trigger ?? queued[0]?.topic;
			this.failedModules.delete(id);
			this.emit('host:module-hydrated', {
				id,
				...(effectiveTrigger ? { trigger: effectiveTrigger } : {}),
				...(reason ? { reason } : {})
			});
			return activeRec.handle;
		});
	}

	private replayDormantEvents(
		rec: InternalActiveModule,
		queued: readonly { topic: string; data: any; ev: EventHandle<any> }[]
	): void {
		for (const item of queued) {
			if (item.ev && typeof item.ev === 'object' && rec.deliveredEvents.has(item.ev)) {
				continue;
			}
			const handlers = rec.eventHandlers.get(item.topic);
			if (!handlers || handlers.size === 0) continue;
			if (item.ev && typeof item.ev === 'object') {
				rec.deliveredEvents.add(item.ev);
			}
			for (const fn of [...handlers]) {
				try {
					fn(item.data, item.ev);
				} catch (err) {
					this.recordModuleFault(rec.id, err, 'event', false);
				}
			}
		}
	}

	/**
	 * Stops an active `on-demand` module once idle, sweeps orphaned dependencies, re-arms dormant
	 * activators, increments `dehydratedCount`, and emits `'host:module-dehydrated'`.
	 */
	async dehydrateModule(
		id: string,
		opts: { reason?: string; force?: boolean } = {}
	): Promise<boolean> {
		const reason = opts.reason ?? 'manual';
		return this.withModuleLock(id, async () => {
			this.clearDehydrationTimer(id);
			const rec = this.activeModules.get(id);
			if (!rec || !this._running) return false;

			const activation =
				rec.resolvedNode.loaded.def.activation ?? this.loader.getManifest(id)?.activation;
			if (activation?.mode !== 'on-demand') {
				if (reason === 'idle-timeout') return false;
				throw new Error(
					`Module "${id}" does not opt into activation.mode = "on-demand" and cannot be dehydrated.`
				);
			}

			if (this.protectedModules.has(id)) {
				if (reason === 'idle-timeout') return false;
				throw new Error(`Security policy forbids dehydrating protected module "${id}".`);
			}

			if (this.hasActiveDependent(id)) {
				return false;
			}

			if (!opts.force && reason === 'idle-timeout' && this.surfaceActiveState.get(id) === true) {
				return false;
			}

			await this.stopSingleModule(id);
			await this.sweepOrphanedModules();
			this._dehydratedCount += 1;

			if (this._running && this._config.modules[id]?.enabled !== false) {
				this.armDormantModule(id, activation);
			}

			this.emit('host:module-dehydrated', { id, reason });
			return true;
		});
	}

	private async startResolvedModule(
		node: ResolvedModuleNode,
		insertAtIndex?: number
	): Promise<ActiveModuleHandle> {
		const existing = this.activeModules.get(node.id);
		if (existing) return existing.handle;

		const { def, source } = node.loaded;
		const modScope = createHostScope((err) =>
			this.onError(`Module "${node.id}" cleanup error`, err)
		);
		const pendingAsyncCleanups: Promise<void>[] = [];
		const eventHandlers = new Map<string, Set<EventListener<any>>>();
		const deliveredEvents = new WeakSet<EventHandle<any>>();
		this.surfaceActiveState.delete(node.id);

		const ctx: ModuleContext<Record<string, unknown>> = {
			id: node.id,
			config: node.config,
			scope: modScope,
			provide: <T = unknown>(key: ServiceKey, impl: T) => {
				this.registry.provide(key, impl, {
					moduleId: node.id,
					source,
					declared: node.provides
				});
				const emitSvc = ctx.register?.(`service:${key}`, {
					retain: true,
					singleton: true,
					sensitive: true,
					source: `${node.id}:${key}`
				});
				const svcHandle = emitSvc?.({ key, moduleId: node.id, instance: impl }) ?? null;
				modScope.add(() => {
					svcHandle?.dispose('stopped');
					this.registry.unprovide(key, impl);
				});
			},
			use: <T = unknown>(key: ServiceKey) => this.registry.use<T>(key),
			useOptional: <T = unknown>(key: ServiceKey) => this.registry.useOptional<T>(key),
			has: (key: ServiceKey) => this.registry.has(key),
			hasCapability: (capability: ServiceKey) => {
				const cap = normalizeCapabilityKey(capability);
				if (!cap) return false;
				if (this.registry.has(cap)) return true;
				for (const active of this.activeModules.values()) {
					if (active.handle.provides.some((p) => normalizeCapabilityKey(p) === cap)) {
						return true;
					}
				}
				return false;
			},
			setProtected: (locked: boolean) => {
				if (source !== 'builtin') {
					throw new Error(
						`Module "${node.id}" (${source}) cannot call setProtected(): only built-in modules may protect themselves.`
					);
				}
				if (locked) {
					this.protectedModules.add(node.id);
				} else {
					this.protectedModules.delete(node.id);
				}
			},
			setSurfaceActive: (active: boolean) => {
				const isActive = Boolean(active);
				this.surfaceActiveState.set(node.id, isActive);
				if (isActive) {
					this.clearDehydrationTimer(node.id);
					return;
				}
				const activation =
					def.activation ?? this.loader.getManifest(node.id)?.activation;
				const delayMs = activation?.dehydrateAfterMs ?? 0;
				if (
					activation?.mode === 'on-demand' &&
					Number.isFinite(delayMs) &&
					delayMs > 0
				) {
					this.scheduleDehydrationTimer(node.id, delayMs);
				}
			},
			on: ((
				event: string,
				listener: (data: any, ev: EventHandle<any>) => void | boolean,
				opts?: EventSubscribeOptions
			) => {
				const guardedListener = (data: any, ev: EventHandle<any>) => {
					try {
						const res = listener(data, ev) as unknown;
						if (res && typeof (res as Promise<unknown>).then === 'function') {
							(res as Promise<unknown>).catch((err) => {
								this.recordModuleFault(node.id, err, 'event', false);
							});
						}
						return res as void | boolean;
					} catch (err) {
						this.recordModuleFault(node.id, err, 'event', false);
					}
				};
				if (opts?.hook) {
					const unsubHook = this.on(event, guardedListener, opts);
					modScope.add(unsubHook);
					return unsubHook;
				}
				const wrappedListener: EventListener<any> = (data, ev) => {
					if (ev && typeof ev === 'object') {
						deliveredEvents.add(ev);
					}
					return guardedListener(data, ev);
				};
				let bucket = eventHandlers.get(event);
				if (!bucket) {
					bucket = new Set();
					eventHandlers.set(event, bucket);
				}
				bucket.add(wrappedListener);
				const rawUnsub = this.on(event, wrappedListener, opts);
				const unsub = () => {
					rawUnsub();
					const b = eventHandlers.get(event);
					if (b) {
						b.delete(wrappedListener);
						if (b.size === 0) eventHandlers.delete(event);
					}
				};
				modScope.add(unsub);
				return unsub;
			}) as ModuleContext<Record<string, unknown>>['on'],
			emit: ((event: string, payload?: unknown) => this.emit(event, payload)) as ModuleContext<Record<string, unknown>>['emit'],
			register: (<TPayload extends Record<string, unknown> = Record<string, unknown>>(
				topic: string,
				opts: EventEmitterContext<TPayload> = {}
			): EventEmitter<TPayload> => {
				const retain = Boolean(opts.retain);
				const singleton = Boolean(opts.singleton);
				const sensitive = Boolean(opts.sensitive);
				const keyFn = typeof opts.key === 'function' ? opts.key : null;
				const source = typeof opts.source === 'string' && opts.source ? opts.source : node.id;

				// Build default payload + public metadata without control keys.
				const baseDefaults: Record<string, unknown> = {};
				for (const [k, v] of Object.entries(opts)) {
					if (!RESERVED_EMITTER_KEYS.has(k)) {
						baseDefaults[k] = v;
					}
				}
				if (opts.defaults && typeof opts.defaults === 'object') {
					Object.assign(baseDefaults, opts.defaults);
				}
				const frozenMeta = Object.freeze({
					...baseDefaults,
					source,
					...(retain ? { retain: true } : {}),
					...(singleton ? { singleton: true } : {}),
					...(sensitive ? { sensitive: true } : {})
				});
				const entry: RegisteredTopicEntry = { topic, moduleId: node.id, meta: frozenMeta };
				let bucket = this.topicRegistry.get(topic);
				if (!bucket) {
					bucket = new Set();
					this.topicRegistry.set(topic, bucket);
				}
				bucket.add(entry);
				this.emit('host:topic-registered', entry);

				let active = true;
				const ownedHandles = new Set<EventHandle<TPayload>>();
				let singletonHandle: EventHandle<TPayload> | null = null;
				const keyedHandles = keyFn ? new Map<string, EventHandle<TPayload>>() : null;

				const disposeAll = (reason = 'dispose-all') => {
					for (const h of [...ownedHandles]) {
						h.dispose(reason);
					}
					ownedHandles.clear();
					singletonHandle = null;
					keyedHandles?.clear();
				};

				const dispose = () => {
					if (!active) return;
					active = false;
					disposeAll('module-stopped');
					const b = this.topicRegistry.get(topic);
					if (b && b.delete(entry)) {
						if (b.size === 0) this.topicRegistry.delete(topic);
						this.emit('host:topic-unregistered', entry);
					}
				};
				modScope.add(dispose);

				const emitImpl = (
					payload?: Partial<TPayload>,
					thread?: { threadId: string; parentId: string }
				): EventHandle<TPayload> => {
					const merged = {
						...baseDefaults,
						...(payload && typeof payload === 'object' ? payload : {})
					} as TPayload;
					if (!active) {
						const dead = new EventHandleImpl<TPayload>({
							id: `ev-${++this._eventSeq}`,
							threadId: thread?.threadId ?? `ev-${this._eventSeq}`,
							parentId: thread?.parentId,
							topic,
							source,
							ownerModuleId: node.id,
							data: merged,
							onError: this.onError
						});
						dead.cancel('emitter-disposed');
						return dead;
					}

					const k = keyFn ? keyFn(merged) : null;
					let handleRef: EventHandle<TPayload> | null = null;
					const handle = this.dispatchLifecycleEvent<TPayload>(topic, {
						source,
						ownerModuleId: node.id,
						data: merged,
						retain,
						sensitive,
						thread,
						beforeDispatch: (nextHandle) => {
							handleRef = nextHandle;
							if (singleton && singletonHandle && !singletonHandle.disposed) {
								singletonHandle.dispose('replaced');
							}
							if (keyedHandles && k !== null) {
								const prev = keyedHandles.get(k);
								if (prev && !prev.disposed) {
									prev.dispose('replaced');
								}
								keyedHandles.set(k, nextHandle);
							}
							if (singleton) {
								singletonHandle = nextHandle;
							}
							if (retain || singleton || keyedHandles) {
								ownedHandles.add(nextHandle);
							}
						},
						onCleanup: () => {
							if (handleRef) {
								ownedHandles.delete(handleRef);
								if (singletonHandle === handleRef) singletonHandle = null;
								if (keyedHandles && k !== null && keyedHandles.get(k) === handleRef) {
									keyedHandles.delete(k);
								}
							}
						}
					});
					return handle;
				};

				const emitter = ((payload?: Partial<TPayload>) => emitImpl(payload)) as InternalEventEmitter<TPayload>;
				emitter[EMIT_WITH_THREAD] = (payload, thread) => emitImpl(payload, thread);
				Object.defineProperty(emitter, 'topic', { value: topic, enumerable: true });
				Object.defineProperty(emitter, 'source', { value: source, enumerable: true });
				Object.defineProperty(emitter, 'disposeAll', { value: disposeAll, enumerable: true });
				Object.defineProperty(emitter, 'dispose', { value: dispose, enumerable: true });
				return emitter;
			}) as NonNullable<ModuleContext<Record<string, unknown>>['register']>,
			getActiveEvents: (<TPayload extends Record<string, unknown> = Record<string, unknown>>(
				topic: string
			): readonly EventHandle<TPayload>[] => {
				return this.getActiveEvents<TPayload>(topic);
			}) as NonNullable<ModuleContext<Record<string, unknown>>['getActiveEvents']>,
			getRegistered: (topic: string): readonly RegisteredTopicEntry[] => {
				const bucket = this.topicRegistry.get(topic);
				return bucket ? [...bucket] : [];
			},
			registerIpc: (handlers: IpcHandlerMap, targetName?: string, meta?: IpcActionMetaMap) => {
				const wrapped: IpcHandlerMap = {};
				const mergedMeta: IpcActionMetaMap = meta ? { ...meta } : {};
				for (const [cmd, fn] of Object.entries(handlers)) {
					if (mergedMeta[cmd]?.argsHint === undefined) {
						const inferredHint = extractParamHint(fn);
						mergedMeta[cmd] = { ...mergedMeta[cmd], argsHint: inferredHint ?? '' };
					}
					wrapped[cmd] = (...args: string[]) => {
						try {
							const res = fn(...args);
							if (res && typeof (res as Promise<unknown>).then === 'function') {
								return (res as Promise<unknown>).catch((err) => {
									this.recordModuleFault(node.id, err, 'ipc', false);
									throw err;
								});
							}
							return res;
						} catch (err) {
							this.recordModuleFault(node.id, err, 'ipc', false);
							throw err;
						}
					};
				}
				const dispose = this.ipc.registerTarget(targetName || node.id, wrapped, mergedMeta);
				modScope.add(dispose);
			},
			listIpcActions: () => this.ipc.listActions(),
			registerCss: (cssText: string, subId?: string) => {
				const dispose = this.css.registerModuleCss(node.id, cssText, subId);
				modScope.add(dispose);
			},
			getChildModule: (childId: string) => this.activeModules.get(childId)?.handle,
			getActiveModules: () => this.getActiveModules(),
			listAvailableModules: () => this.listAvailableModules(),
			enableModule: async (id: string) => {
				try {
					await this.enableModule(id);
					return this.activeModules.has(id);
				} catch {
					return false;
				}
			},
			reportFault: (err: unknown, phase: 'render' | 'event' | 'ipc' | 'runtime' = 'runtime') => {
				this.recordModuleFault(node.id, err, phase, true);
			},
			worker: this.workerHost.createScopedBridge(node.id, modScope)
		};
		modScope.add(() => {
			this.protectedModules.delete(node.id);
		});

		try {
			const manifestRuntime = (this.loader.getManifest(node.id)?.runtime ?? def.runtime) === 'worker';
			if (manifestRuntime) {
				const workerEntry = resolveModuleWorkerEntry(node.id, node.loaded.path, this.distDir);
				if (workerEntry) {
					try {
						const loadedWorker = await this.workerHost.loadModule(node.id, workerEntry);
						if (loadedWorker) {
							modScope.add(() => {
								void this.workerHost.unloadModule(node.id);
							});
						}
					} catch (err) {
						this.onWarn(
							`Module "${node.id}" worker startup failed (falling back in-process): ${err instanceof Error ? err.message : String(err)}`
						);
					}
				} else {
					this.onWarn(`Module "${node.id}" declares runtime="worker" but no worker.mjs was found; running in-process.`);
				}
			}
			if (def.style) {
				const rawStyle = def.style();
				const cssText = isPromiseLike<string>(rawStyle)
					? await withTimeout(
							Promise.resolve(rawStyle),
							this.moduleStartTimeoutMs,
							`Module "${node.id}" style()`
						)
					: rawStyle;
				if (cssText && cssText.trim()) {
					ctx.registerCss(cssText);
				}
			}

			if (def.ipc) {
				const handlers = def.ipc(ctx);
				if (handlers && Object.keys(handlers).length > 0) {
					ctx.registerIpc(handlers);
				}
			}

			if (def.settings) {
				const unregSettings = this.settings.register(def.settings);
				modScope.add(unregSettings);
			}

			if (def.start) {
				const rawStart = def.start(ctx);
				const cleanup = isPromiseLike<void | (() => void | Promise<void>)>(rawStart)
					? await withTimeout(
							Promise.resolve(rawStart),
							this.moduleStartTimeoutMs,
							`Module "${node.id}" start()`
						)
					: rawStart;
				if (typeof cleanup === 'function') {
					modScope.add(() => {
						const res = cleanup();
						if (res && typeof (res as Promise<void>).then === 'function') {
							pendingAsyncCleanups.push(
								(res as Promise<void>).catch((err) => {
									this.onError(`Async cleanup error in module "${node.id}"`, err);
								})
							);
						}
					});
				}
			}
		} catch (err) {
			modScope.dispose();
			await this.awaitCleanupsBounded(pendingAsyncCleanups, node.id);
			this.css.unregisterModuleCss(node.id);
			this.ipc.unregisterTarget(node.id);
			throw err;
		}

		const startedAt = Date.now();
		const handle: ActiveModuleHandle = {
			id: node.id,
			def,
			manifest: def,
			config: node.config,
			ctx,
			provides: node.provides,
			surfaces: def.surfaces ?? {},
			children: node.children,
			startedAt,
			stop: () => this.stopSingleModule(node.id)
		};

		const record: InternalActiveModule = {
			id: node.id,
			handle,
			resolvedNode: node,
			scope: modScope,
			pendingAsyncCleanups,
			configFingerprint: stableFingerprint(node.config),
			fromPath: this._config.modules[node.id]?.from,
			autoResolved: node.autoResolved,
			eventHandlers,
			deliveredEvents
		};

		this.activeModules.set(node.id, record);
		if (
			insertAtIndex !== undefined &&
			insertAtIndex >= 0 &&
			insertAtIndex <= this.activeOrder.length
		) {
			this.activeOrder.splice(insertAtIndex, 0, node.id);
		} else {
			this.activeOrder.push(node.id);
		}
		return handle;
	}

	private async awaitCleanupsBounded(cleanups: Promise<void>[], id: string): Promise<void> {
		if (cleanups.length === 0) return;
		try {
			await withTimeout(
				Promise.allSettled(cleanups),
				this.moduleStopTimeoutMs,
				`Module "${id}" cleanup`
			);
		} catch (err) {
			this.onWarn(err instanceof Error ? err.message : String(err));
		}
	}

	private async stopSingleModule(id: string): Promise<void> {
		this.clearDehydrationTimer(id);
		this.surfaceActiveState.delete(id);
		const record = this.activeModules.get(id);
		if (!record) return;

		this.activeModules.delete(id);
		this.faultWindows.delete(id);
		const idx = this.activeOrder.indexOf(id);
		if (idx >= 0) this.activeOrder.splice(idx, 1);

		try {
			record.scope.dispose();
			await this.awaitCleanupsBounded(record.pendingAsyncCleanups, id);
		} finally {
			this.css.unregisterModuleCss(id);
			this.ipc.unregisterTarget(id);
		}
	}

	/**
	 * Immediately quarantines and unregisters a faulty module at runtime so it cannot
	 * destabilize the host or other healthy modules. Protected modules (e.g. an active
	 * security lock) are isolated and reported rather than unregistered.
	 */
	async quarantineModule(
		id: string,
		err: unknown,
		phase: 'render' | 'event' | 'ipc' | 'runtime' = 'runtime',
		faultCount = 1
	): Promise<boolean> {
		const msg = err instanceof Error ? err.message : String(err ?? 'Unknown runtime error');
		if (!this.activeModules.has(id) || this.quarantiningModules.has(id)) {
			return false;
		}
		if (this.protectedModules.has(id)) {
			this.onError(`Protected module "${id}" faulted during ${phase} (kept active for security): ${msg}`, err);
			this.emit('host:module-failed', { id, error: `[${phase}] ${msg}` });
			return false;
		}

		this.quarantiningModules.add(id);
		try {
			this.onError(`Quarantining module "${id}" after ${phase} fault: ${msg}`, err);
			await this.stopSingleModule(id);
			this.failedModules.set(id, {
				id,
				error: `[${phase}] ${msg}`,
				reason: 'runtime-fault',
				failedAt: Date.now()
			});
			this.emit('host:module-failed', { id, error: `[${phase}] ${msg}` });
			this.emit('host:module-quarantined', { id, phase, error: msg, faultCount });
			this.emit('host:module-disabled', { id });
			return true;
		} finally {
			this.quarantiningModules.delete(id);
		}
	}

	/**
	 * Records a runtime fault attributed to `id`. When `immediate` is true (e.g. a surface
	 * render crash) or the module exceeds 3 faults within 10s, the host automatically
	 * quarantines and unregisters it.
	 */
	recordModuleFault(
		id: string,
		err: unknown,
		phase: 'render' | 'event' | 'ipc' | 'runtime' = 'runtime',
		immediate = false
	): void {
		if (!this.activeModules.has(id)) return;
		const now = Date.now();
		const windowMs = 10_000;
		const threshold = 3;
		const recent = (this.faultWindows.get(id) ?? []).filter((t) => now - t < windowMs);
		recent.push(now);
		this.faultWindows.set(id, recent);

		const msg = err instanceof Error ? err.message : String(err ?? 'Unknown runtime error');
		if (immediate || recent.length >= threshold) {
			void this.quarantineModule(id, err, phase, recent.length);
		} else {
			this.onError(`Module "${id}" fault (${recent.length}/${threshold} in 10s, ${phase}): ${msg}`, err);
		}
	}

	/** Sweeps non-root modules (orphaned children and auto-resolved service modules) no longer needed. */
	private async sweepOrphanedModules(): Promise<void> {
		const rootIds = new Set(getEnabledRootModuleIds(this._config));
		let changed = true;
		while (changed) {
			changed = false;
			const referencedIds = new Set<string>(rootIds);
			const neededCaps = new Set<string>();
			for (const rec of this.activeModules.values()) {
				for (const childId of rec.handle.children) referencedIds.add(childId);
				for (const cap of getRequiredCapabilities(rec.handle.def))
					neededCaps.add(normalizeCapabilityKey(cap));
				for (const cap of getOptionalCapabilities(rec.handle.def))
					neededCaps.add(normalizeCapabilityKey(cap));
			}
			for (const cap of neededCaps) {
				const owner = this.registry.getOwner(cap);
				if (owner) referencedIds.add(owner);
			}
			for (let i = this.activeOrder.length - 1; i >= 0; i--) {
				const candidateId = this.activeOrder[i];
				if (!referencedIds.has(candidateId) && !this.protectedModules.has(candidateId)) {
					await this.stopSingleModule(candidateId);
					changed = true;
				}
			}
		}
	}

	/**
	 * Hot-reloads a single active module (with cache-busted re-import for user modules)
	 * without disturbing sibling modules.
	 */
	async reloadModule(id: string): Promise<ActiveModuleHandle> {
		return this.withModuleLock(id, async () => {
			if (this.protectedModules.has(id)) {
				throw new Error(`Security policy forbids reloading protected module "${id}".`);
			}
			const prevRecord = this.activeModules.get(id);
			const wasActive = Boolean(prevRecord);
			const wasDormant = this.dormantModules.has(id);
			const cfgEntry = this._config.modules[id];
			if (!wasActive && !wasDormant && !cfgEntry) {
				throw new Error(`Cannot reload unknown module "${id}": it is not active or configured.`);
			}
			this.clearDehydrationTimer(id);
			this.disarmDormantModule(id);

			const prevIdx = this.activeOrder.indexOf(id);

			// Phase 1: Candidate resolution & compilation BEFORE stopping the live module so
			// mid-edit syntax errors, bad manifests, or broken dependencies keep the running
			// module instance intact.
			const graph = await resolveModuleGraph({
				config: this._config,
				loader: this.loader,
				registry: this.registry,
				rootModuleIds: [id],
				bustCacheFor: new Set([id]),
				ignoreCapabilitiesOwnedBy: wasActive ? id : undefined,
				onWarn: this.onWarn
			});
			const nonTargetFailures = graph.failedModules.filter((f) => f.id !== id);
			if (nonTargetFailures.length > 0) {
				this.recordQuarantined(nonTargetFailures);
			}
			const targetFailure = graph.failedModules.find((f) => f.id === id);
			if (targetFailure) {
				if (!wasActive) {
					this.recordQuarantined([targetFailure]);
				}
				throw new Error(targetFailure.error);
			}

			// Phase 2: Stop previous live instance and activate new graph with automatic rollback
			// if runtime `start()` / `ipc()` / `style()` throws.
			if (wasActive) {
				await this.stopSingleModule(id);
			}

			const newlyStartedDepIds: string[] = [];
			try {
				for (const node of graph.orderedModules) {
					if (node.id === id) {
						await this.startResolvedModule(
							node,
							prevIdx >= 0 ? Math.min(prevIdx, this.activeOrder.length) : undefined
						);
					} else if (!this.activeModules.has(node.id)) {
						await this.startResolvedModule(node);
						newlyStartedDepIds.push(node.id);
					}
					this.failedModules.delete(node.id);
				}
			} catch (err) {
				for (let i = newlyStartedDepIds.length - 1; i >= 0; i--) {
					await this.stopSingleModule(newlyStartedDepIds[i]!).catch(() => {});
				}
				if (this.activeModules.has(id)) {
					await this.stopSingleModule(id).catch(() => {});
				}
				if (wasActive && prevRecord) {
					const errMsg = err instanceof Error ? err.message : String(err);
					try {
						await this.startResolvedModule(
							prevRecord.resolvedNode,
							prevIdx >= 0 ? Math.min(prevIdx, this.activeOrder.length) : undefined
						);
						await this.sweepOrphanedModules();
						this.onWarn(
							`Module "${id}" reload failed (${errMsg}); rolled back to previous working instance.`
						);
						this.emit('host:module-reloaded', { id, moduleId: id });
					} catch (rollbackErr) {
						const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
						this.storeFailure(id, 'start-error', `${errMsg} (rollback failed: ${rbMsg})`);
					}
				}
				throw err;
			}

			await this.sweepOrphanedModules();
			const handle = this.activeModules.get(id)?.handle;
			if (!handle) {
				throw new Error(`Module "${id}" did not activate after reloadModule().`);
			}
			this.failedModules.delete(id);
			this.emit('host:module-reloaded', { id, moduleId: id });
			return handle;
		});
	}

	/** Dynamically enables and starts a module (plus any transitive children & needed service modules). */
	async enableModule(
		id: string,
		options?: Record<string, unknown>
	): Promise<ActiveModuleHandle> {
		const prev = this._config.modules[id];
		this._config.modules[id] = {
			enabled: true,
			...(prev?.from ? { from: prev.from } : {}),
			options: { ...(prev?.options ?? {}), ...(options ?? {}) }
		};

		if (this.activeModules.has(id)) {
			if (options && Object.keys(options).length > 0) {
				return this.reloadModule(id);
			}
			this.failedModules.delete(id);
			return this.activeModules.get(id)!.handle;
		}

		const graph = await resolveModuleGraph({
			config: this._config,
			loader: this.loader,
			registry: this.registry,
			rootModuleIds: [id],
			onWarn: this.onWarn
		});
		this.recordQuarantined(graph.failedModules);
		this.throwIfQuarantined(graph, id);

		for (const node of graph.orderedModules) {
			this.disarmDormantModule(node.id);
			if (!this.activeModules.has(node.id)) {
				await this.startResolvedModule(node);
			}
			this.failedModules.delete(node.id);
		}

		const handle = this.activeModules.get(id)?.handle;
		if (!handle) {
			throw new Error(`Module "${id}" did not activate after enableModule().`);
		}
		this.failedModules.delete(id);
		this.emit('host:module-enabled', { id });
		return handle;
	}

	/** Checks whether `id` is currently available in built-in registrations or any module root. */
	hasModule(id: string): boolean {
		return this.loader.hasModule(id, { bustCache: true });
	}

	/** Dynamically disables and stops a module, sweeping orphaned children & auto-resolved services. */
	async disableModule(id: string): Promise<void> {
		return this.withModuleLock(id, async () => {
			if (this.protectedModules.has(id)) {
				throw new Error(`Security policy forbids disabling protected module "${id}".`);
			}
			const prev = this._config.modules[id];
			const wasActive = this.activeModules.has(id);
			const wasDormant = this.dormantModules.has(id);
			const wasFailed = this.failedModules.has(id);
			this.loader.invalidateCache();
			if (prev || wasActive || wasDormant || wasFailed || this.loader.hasModule(id)) {
				this._config.modules[id] = {
					enabled: false,
					...(prev?.from ? { from: prev.from } : {}),
					options: { ...(prev?.options ?? {}) }
				};
			}

			this.clearDehydrationTimer(id);
			this.disarmDormantModule(id);
			this.surfaceActiveState.delete(id);
			this.failedModules.delete(id);
			await this.stopSingleModule(id);
			await this.sweepOrphanedModules();
			this.emit('host:module-disabled', { id });
		});
	}

	/**
	 * Hot-applies a new {@link HostConfig}:
	 * - Resolves the next graph BEFORE mutating `this._config` (atomic on circular dependencies;
	 *   unloadable modules are quarantined instead)
	 * - Re-applies theme CSS if `theme` changed
	 * - Stops removed modules (LIFO), reloads config-changed modules, starts newly added modules
	 *   with per-module fault isolation so one broken module never aborts the reload
	 * - Leaves untouched active modules running undisturbed
	 */
	async applyConfig(newConfig: HostConfig): Promise<void> {
		const prevThemeFp = stableFingerprint(this._config.theme);
		const nextConfig = cloneHostConfig(newConfig);
		const nextThemeFp = stableFingerprint(nextConfig.theme);

		if (!this._running) {
			this._config = nextConfig;
			return;
		}

		const { eagerRootIds, dormantCandidates } = this.resolveBootPartitions(nextConfig, true);
		const nextGraph = await resolveModuleGraph({
			config: nextConfig,
			loader: this.loader,
			registry: this.registry,
			rootModuleIds: eagerRootIds,
			onWarn: this.onWarn
		});

		this._config = nextConfig;

		if (prevThemeFp !== nextThemeFp) {
			await this.css.applyTheme(this._config.theme);
		}

		for (const dormantId of [...this.dormantModules.keys()]) {
			if (!dormantCandidates.has(dormantId) || nextGraph.moduleMap.has(dormantId)) {
				this.disarmDormantModule(dormantId);
			}
		}

		// 1. Stop modules no longer in the resolved graph (LIFO)
		for (let i = this.activeOrder.length - 1; i >= 0; i--) {
			const activeId = this.activeOrder[i];
			if (!nextGraph.moduleMap.has(activeId)) {
				if (this.protectedModules.has(activeId)) {
					this.onWarn(`Skipping config removal of protected module "${activeId}".`);
					continue;
				}
				await this.stopSingleModule(activeId);
			}
		}
		for (const failedId of [...this.failedModules.keys()]) {
			if (!nextGraph.moduleMap.has(failedId)) {
				this.failedModules.delete(failedId);
			}
		}
		this.recordQuarantined(nextGraph.failedModules);

		// 2. Reload modules whose config or explicit `from` path changed; start newly added ones
		const failedIds = new Set<string>();
		const failedCapabilities = new Set<string>();

		for (const node of nextGraph.orderedModules) {
			const existing = this.activeModules.get(node.id);
			const nextFp = stableFingerprint(node.config);
			const nextFrom = this._config.modules[node.id]?.from;
			const needsStart = !existing;
			const needsReload = Boolean(
				existing && (existing.configFingerprint !== nextFp || existing.fromPath !== nextFrom)
			);

			if (!needsStart && !needsReload) {
				continue;
			}

			if (needsReload && this.protectedModules.has(node.id)) {
				this.onWarn(`Deferring config reload of protected module "${node.id}".`);
				continue;
			}

			const missingCaps = this.findFailedRequiredCapabilities(
				node,
				nextGraph,
				failedIds,
				failedCapabilities
			);
			if (missingCaps.length > 0) {
				this.recordModuleFailure(
					node,
					'dependency-failed',
					`Skipped module "${node.id}": required capability ${missingCaps.join(', ')} failed to register.`,
					failedIds,
					failedCapabilities
				);
				continue;
			}

			const prevIdx = existing ? this.activeOrder.indexOf(node.id) : -1;
			try {
				if (needsReload) {
					await this.stopSingleModule(node.id);
				}
				await this.startResolvedModule(
					node,
					prevIdx >= 0 ? Math.min(prevIdx, this.activeOrder.length) : undefined
				);
				this.failedModules.delete(node.id);
			} catch (err) {
				const errorMsg = err instanceof Error ? err.message : String(err);
				this.recordModuleFailure(node, 'start-error', errorMsg, failedIds, failedCapabilities, err);
			}
		}

		for (const [dormantId, activation] of dormantCandidates) {
			if (
				nextGraph.moduleMap.has(dormantId) ||
				this.activeModules.has(dormantId) ||
				this.failedModules.has(dormantId)
			) {
				continue;
			}
			if (!this.dormantModules.has(dormantId)) {
				this.armDormantModule(dormantId, activation);
			}
		}

		this.emit('host:config-applied', {
			mode: this._config.mode,
			modules: [...this.activeOrder]
		});
	}

	/** Runs Layer-1 Host system & runtime checks + all active modules' own checks. */
	async check(extraOpts: HostCheckerOptions = {}): Promise<DoctorReport> {
		const declaredBinaries = [...(extraOpts.declaredBinaries ?? [])];
		const declaredDbusServices = [...(extraOpts.declaredDbusServices ?? [])];
		const contributedChecks: DoctorCheck[] = [...(extraOpts.contributedChecks ?? [])];

		for (const failure of this.failedModules.values()) {
			contributedChecks.push({
				id: `module.${failure.id}.failed`,
				category: 'modules',
				name: `Module ${failure.id}`,
				status: 'warn',
				message:
					failure.reason === 'dependency-failed'
						? failure.error
						: `Failed to start: ${failure.error}`
			});
		}

		for (const id of this.activeOrder) {
			const rec = this.activeModules.get(id);
			if (!rec) continue;
			for (const dep of getDeclaredBinaries(rec.handle.def)) {
				declaredBinaries.push({ ownerId: id, dep });
			}
			for (const svc of getDeclaredDbusServices(rec.handle.def)) {
				declaredDbusServices.push({ ownerId: id, dep: svc });
			}
			if (typeof rec.handle.def.check === 'function' && rec.handle.ctx) {
				try {
					const modChecks = await rec.handle.def.check(rec.handle.ctx);
					if (Array.isArray(modChecks)) {
						contributedChecks.push(...modChecks);
					}
				} catch (err) {
					contributedChecks.push({
						id: `module.${id}.check-error`,
						category: 'modules',
						name: `Module ${id}`,
						status: 'warn',
						message: `Self-check threw: ${err instanceof Error ? err.message : String(err)}`
					});
				}
			}
		}

		return runHostChecker({
			...this.checkerOptions,
			...extraOpts,
			activeConfig: this._config,
			activeModules: [...this.activeOrder],
			activeCapabilities: this.registry.listCapabilities(),
			declaredBinaries,
			declaredDbusServices,
			contributedChecks
		});
	}

	/** Backwards-compatible alias for {@link check}. */
	async doctor(extraOpts: HostCheckerOptions = {}): Promise<DoctorReport> {
		return this.check(extraOpts);
	}
}

// =============================================================================
// Public Barrel Exports
// =============================================================================

export {
	HOST_API_VERSION,
	createHostScope,
	getDeclaredBinaries,
	getDeclaredDbusServices,
	getOptionalCapabilities,
	getRequiredCapabilities,
	type ActiveModuleHandle,
	type AvailableModuleInfo,
	type BinaryDependency,
	type DbusServiceDependency,
	type DoctorCategory,
	type DoctorCheck,
	type DoctorReport,
	type EventEmitter,
	type EventEmitterContext,
	type EventHandle,
	type EventListener,
	type EventSubscribeOptions,
	type RegisteredTopicEntry,
	type TopicEmitter,
	type DoctorStatus,
	type HostApiVersion,
	type HostEventMap,
	type HostScope,
	type IpcHandler,
	type IpcHandlerMap,
	type LoadSource,
	type ManifestBinaryDep,
	type ManifestDbusDep,
	type ModuleActivationMode,
	type ModuleActivationSpec,
	type ModuleBehavior,
	type ModuleBuildSpec,
	type ModuleContext,
	type ModuleDef,
	type ModuleDependencyGroup,
	type ModuleManifest,
	type ModuleMeta,
	type ModuleSetupSpec,
	type ModuleSurfaceKind,
	type ModuleSurfaceLoader,
	type ModuleSurfaces,
	type PresentationMode,
	type ServiceKey,
	type ShellEventMap,
	type ShellEventName,
	type ShellRuntimeBridge,
	type Unsubscribe
} from './types.ts';

export {
	applyCliOverrides,
	cloneHostConfig,
	createDefaultHostConfig,
	getDefaultHostConfigPath,
	getEnabledRootModuleIds,
	loadHostConfig,
	parseCliArgs,
	parseHostConfig,
	resolveHostProfile,
	type FocusModeConfig,
	type HostCliOptions,
	type HostConfig,
	type HostConfigDiagnostic,
	type HostHookEntry,
	type HostMode,
	type HostProfileOverride,
	type HostThemeConfig,
	type LoadHostConfigOptions,
	type LoadHostConfigResult,
	type ModuleConfigEntry,
	type ParseHostConfigOptions,
	type ParseHostConfigResult
} from './config.ts';

export {
	ServiceRegistry,
	resolveModuleGraph,
	type CapabilitySummary,
	type QuarantinedModule,
	type RegisteredCapabilityEntry,
	type ResolveModuleGraphOptions,
	type ResolvedModuleGraph,
	type ResolvedModuleNode
} from './registry.ts';

export {
	BUILTIN_THEME_NAMES,
	HOST_CSS_PRIORITY,
	HostCssLoader,
	buildThemeOverrideCss,
	extractThemeVariantCss,
	normalizeGtkCss,
	type ActiveCssLayer,
	type BuiltinThemeName,
	type HostCssBackend,
	type HostCssLoaderOptions,
	type ThemeVariant
} from './css-loader.ts';

export {
	ModuleLoader,
	SHELL_RUNTIME_GLOBAL_KEY,
	getRuntimeBridge,
	installRuntimeBridge,
	normalizeCapabilityKey,
	normalizeProvidesList,
	type BuiltinModuleLoaderFn,
	type BuiltinModuleRegistration,
	type CapabilityCandidate,
	type LoadedModuleResult,
	type ModuleLoaderOptions
} from './module-loader.ts';

export {
	HostIpcRouter,
	type HostBuiltinIpcActions,
	type HostIpcEventFrame,
	type HostIpcRequest,
	type HostIpcResponse,
	type HostIpcTargetInfo
} from './ipc-router.ts';

export {
	hasAnyBinary,
	hasBinary,
	invalidateBinaryCache,
	probeDeclaredBinaries,
	resolveAnyBinary,
	resolveBinary,
	type BinaryCheckResult,
	type BinaryProbeSummary,
	type DeclaredBinarySource
} from './binaries.ts';

export {
	formatCheckerReport,
	formatDoctorReport,
	runHostChecker,
	runHostDoctor,
	type CheckerCheck,
	type CheckerReport,
	type CheckerStatus,
	type DeclaredDbusServiceSource,
	type HostCheckerAdapters,
	type HostCheckerOptions,
	type HostDoctorAdapters,
	type HostDoctorOptions
} from './checker.ts';

export {
	SHELL_RUNTIME_ABI_STAMP,
	SHELL_RUNTIME_BRIDGE_RE,
	SHELL_RUNTIME_BRIDGE_SPECIFIERS,
	SHELL_RUNTIME_BRIDGE_VERSION,
	SHELL_RUNTIME_SVELTE_ABI,
	SHELL_UI_BRIDGED_LIB_SUBPATHS,
	buildRuntimeBridgeModuleCode,
	buildRuntimeEsmBridgeCode,
	canonicalizeBridgeSpecifier,
	resolveRuntimeBridgeEntry,
	type ShellRuntimeBridgeSpecifier
} from './runtime-bridge.ts';

export {
	DROPIN_ENTRY_CANDIDATES,
	compileUserspaceModule,
	createDefaultCompilerFs,
	resolveModuleEntryFile,
	type CompileUserspaceModuleOptions,
	type CompileUserspaceModuleResult,
	type RuntimeCompilerFs,
	type RuntimeSvelteCompileResult,
	type RuntimeSvelteCompiler
} from './runtime-compiler.ts';

export {
	dynamicImport,
	getEnvModuleRoots,
	getUserCacheDir,
	getUserConfigDir,
	getUserDataDir,
	unrefNodeTimer
} from './env.ts';

export {
	HostThemeManager,
	extractPatchFromPixels,
	type ExtractedPalettePatch,
	type ExtractedPaletteVariant,
	type HostThemeManagerOptions,
	type ResolvedThemeAxes,
	type ThemeAxisKey,
	type ThemeManifest,
	type ThemeMode,
	type ThemeSnapshot,
	type ThemeStyleInfo,
	type ThemeSwatches,
	type ThemeSyncContext,
	type ThemeSyncPayload,
	type ThemeSyncTarget
} from './theme-manager.ts';

export {
	HostHooksRunner,
	type LoadedJsHookInfo,
	type SauceHookApi,
	type SauceJsHookDefinition,
	type HookCommandExecutor,
	type HookExecutionResult,
	type HostHooksRunnerOptions
} from './hooks.ts';

export type {
	IpcActionDescriptor,
	IpcActionMeta,
	IpcActionMetaMap,
	ModuleKind,
	UiHostContext
} from './types.ts';

export {
	DEFAULT_SETTINGS_CATEGORIES,
	DEFAULT_SETTINGS_PAGES,
	SettingsRegistry,
	defineSettings,
	live,
	owned,
	type ModuleSettingsContribution,
	type ResolvedSettingsPage,
	type SelectOption,
	type SettingFieldBase,
	type SettingFieldKind,
	type SettingsCategoryColor,
	type SettingsCategoryDef,
	type SettingsCustomPane,
	type SettingsGroupDef,
	type SettingsPageDef,
	type SettingsSearchEntry,
	type SettingsSearchHit
} from './settings.ts';

export {
	buildCommandGbnf,
	buildCompactPlannerPrompt,
	buildPlannerSystemPrompt,
	isDestructiveCall,
	type CommandStep,
	type NlPlannerContract,
	type NlPlannerRequest,
	type NlPlannerResult,
	type UnifiedCommandSchema,
	type UnifiedSchemaSetting,
	type UnifiedSchemaTarget,
	type UnifiedSchemaTargetMethod
} from './command-schema.ts';

export { planFastPath, splitCommandClauses } from './command-planner.ts';

export {
	watchUserspaceModules,
	type UserspaceModuleWatcherHandle,
	type UserspaceModuleWatcherHost,
	type UserspaceModuleWatcherOptions,
	type WatchDirFn
} from './module-watcher.ts';

export {
	SauceCoreWorkerHost,
	resolveModuleWorkerEntry,
	type SauceCoreWorkerHostOptions,
	type WorkerChildProcess,
	type WorkerProcessAdapter
} from './worker-host.ts';

export type {
	WorkerRuntimeBridge,
	WorkerRuntimeStatus,
	WorkerEventMessage,
	WorkerRpcHandler
} from './types.ts';
