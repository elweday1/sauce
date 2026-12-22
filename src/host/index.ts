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
import {
	parseModuleAndKey,
	findSettingField,
	isKnownSettingKey,
	readSettingFieldValue,
	collectSettingDescriptors,
	formatSettingTypeSpec,
	formatSettingsTable,
	applyValidatedSetting,
	resetValidatedSetting
} from './settings-ops.ts';
import {
	formatCommandStepCli,
	validateAndNormalizeStep,
	performUndo,
	executeCommandBatch,
	buildUnifiedSchema,
	findCapabilities
} from './command-ops.ts';
import {
	start
} from './start-ops.ts';
import {
	startResolvedModule
} from './module-start-ops.ts';
import {
	resolveActivationSentinelPath,
	shouldBootDormantForConfig,
	resolveBootPartitions,
	hasActiveDependent,
	armDormantModule,
	disarmDormantModule,
	hydrateModule,
	replayDormantEvents,
	dehydrateModule
} from './dormancy.ts';
import {
	quarantineModule,
	sweepOrphanedModules,
	reloadModule,
	enableModule,
	disableModule,
	applyConfig,
	stopSingleModule
} from './module-lifecycle-ops.ts';
import {
	EventHandleImpl
} from './event-handle.ts';
import type {
	DormantModuleRecord,
	InternalActiveModule
} from './internal-types.ts';
import {
	withTimeout,
	isPlainConfigObject,
	cloneConfigValue,
	parseSettingSegments,
	readSettingPath,
	setNestedNodeCopyOnWrite,
	setSettingPathCopyOnWrite,
	deleteNestedNodeCopyOnWrite,
	deleteSettingPathCopyOnWrite
} from './helpers.ts';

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

	readonly distDir?: string;

	_config: HostConfig;
	_running = false;
	_startedAt: number | null = null;
	_activeMonitorConnector: string | null = null;
	readonly protectedModules = new Set<string>();
	readonly topicRegistry = new Map<string, Set<RegisteredTopicEntry>>();
	readonly eventHooks = new Map<string, Set<EventListener<any>>>();
	readonly activeEvents = new Map<string, Set<EventHandle<any>>>();
	_eventSeq = 0;
	hostScope: HostScope | null = null;

	readonly activeModules = new Map<string, InternalActiveModule>();
	readonly activeOrder: string[] = [];
	readonly dormantModules = new Map<string, DormantModuleRecord>();
	readonly dehydrationTimers = new Map<string, ReturnType<typeof setTimeout>>();
	readonly surfaceActiveState = new Map<string, boolean>();
	_dehydratedCount = 0;
	readonly failedModules = new Map<string, FailedModuleRecord>();
	readonly faultWindows = new Map<string, number[]>();
	readonly quarantiningModules = new Set<string>();
	readonly moduleOpLocks = new Map<string, Promise<unknown>>();
	readonly eventListeners = new Map<string, Set<EventListener<any>>>();

	/** Serializes mutating lifecycle operations (`reloadModule`) per module ID to eliminate stop/start races. */
	async withModuleLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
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

	readonly baseCss?: { tokens?: string; primitives?: string; a11y?: string };
	readonly deferInitialThemeApply: boolean;
	readonly checkerOptions: HostCheckerOptions;
	readonly moduleStartTimeoutMs: number;
	readonly moduleStopTimeoutMs: number;
	readonly semantic: SemanticSettingsEngine;
	readonly undoStack: Array<{ label: string; revertSteps: CommandStep[] }> = [];
	readonly onWarn: (message: string) => void;
	readonly onError: (message: string, err?: unknown) => void;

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

	parseModuleAndKey(moduleOrDotKey: string, key?: string): { moduleId: string; key: string } {
		return parseModuleAndKey.call(this, moduleOrDotKey, key);
	}

	findSettingField(
		moduleId: string,
		key: string
	): { pageId: string; field: SettingFieldBase<any> } | null {
		return findSettingField.call(this, moduleId, key);
	}

	isKnownSettingKey(moduleId: string, cleanKey: string): boolean {
		return isKnownSettingKey.call(this, moduleId, cleanKey);
	}

	readSettingFieldValue(moduleId: string, field: SettingFieldBase<any>): unknown {
		return readSettingFieldValue.call(this, moduleId, field);
	}

	collectSettingDescriptors(filter?: string): Array<{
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
		return collectSettingDescriptors.call(this, filter);
	}

	formatSettingTypeSpec(d: {
		kind: string;
		min?: number;
		max?: number;
		unit?: string;
		options?: readonly string[];
	}): string {
		return formatSettingTypeSpec.call(this, d);
	}

	formatSettingsTable(
		entries: ReturnType<ShellHost['collectSettingDescriptors']>
	): string {
		return formatSettingsTable.call(this, entries);
	}

	async applyValidatedSetting(
		moduleId: string,
		key: string,
		parsed: unknown,
		opts?: { allowUnknown?: boolean }
	): Promise<{
		readonly ok: true;
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly previous: unknown;
		readonly value: unknown;
	}> {
		return applyValidatedSetting.call(this, moduleId, key, parsed, opts);
	}

	async resetValidatedSetting(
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
		return resetValidatedSetting.call(this, moduleId, key);
	}

	pushUndoFrame(label: string, revertSteps: CommandStep[]): void {
		if (revertSteps.length === 0) return;
		this.undoStack.push({ label, revertSteps });
		if (this.undoStack.length > 32) {
			this.undoStack.shift();
		}
	}

	/** Builds the live unified command schema across active IPC targets and settings fields. */
	buildUnifiedSchema(): UnifiedCommandSchema {
		return buildUnifiedSchema.call(this);
	}

	/** Searches live IPC actions, settings, modules, and event topics (or returns system overview when empty). */
	findCapabilities(
		rawQuery = '',
		opts: { format?: string; limit?: number } = {}
	): unknown {
		return findCapabilities.call(this, rawQuery, opts);
	}

	formatCommandStepCli(step: CommandStep): string {
		return formatCommandStepCli.call(this, step);
	}

	validateAndNormalizeStep(
		rawStep: CommandStep,
		schema: UnifiedCommandSchema
	): { step: CommandStep; destructive: boolean } {
		return validateAndNormalizeStep.call(this, rawStep, schema);
	}

	async performUndo(): Promise<{
		readonly ok: true;
		readonly undone: string;
		readonly steps: readonly CommandStep[];
		readonly remainingUndoCount: number;
	}> {
		return performUndo.call(this);
	}

	async executeCommandBatch(
		rawQuery: string,
		opts: { dryRun?: boolean; force?: boolean; format?: string } = {}
	): Promise<unknown> {
		return executeCommandBatch.call(this, rawQuery, opts);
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
	readonly externalTopics = new Set<string>(['toast', 'preview', 'prompt', 'flash']);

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

	dispatchLifecycleEvent<TPayload extends Record<string, unknown>>(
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

		// 3. Retain if requested (bounded per topic, evicting oldest)
		if (opts.retain && !handle.disposed) {
			let bucket = this.activeEvents.get(topic);
			if (!bucket) {
				bucket = new Set();
				this.activeEvents.set(topic, bucket);
			}
			while (bucket.size >= 128) {
				const oldest = bucket.values().next().value;
				if (!oldest) break;
				bucket.delete(oldest);
				try {
					oldest.dispose();
				} catch {
					// ignore cleanup errors during eviction
				}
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

	findFailedRequiredCapabilities(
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

	recordModuleFailure(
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
	recordQuarantined(failures: readonly QuarantinedModule[]): void {
		for (const f of failures) {
			this.storeFailure(f.id, f.reason, f.error);
		}
	}

	storeFailure(id: string, reason: FailedModuleRecord['reason'], errorMsg: string): void {
		this.failedModules.set(id, {
			id,
			error: errorMsg,
			reason,
			failedAt: Date.now()
		});
		this.emit('host:module-failed', { id, error: errorMsg });
	}

	/** Throws the quarantine error if `id` itself was quarantined while resolving `graph`. */
	throwIfQuarantined(graph: ResolvedModuleGraph, id: string): void {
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
		return start.call(this);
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

	async teardownAll(): Promise<void> {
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

	resolveActivationSentinelPath(
		id: string,
		config: HostConfig,
		activation?: ModuleActivationSpec
	): string | null {
		return resolveActivationSentinelPath.call(this, id, config, activation);
	}

	shouldBootDormantForConfig(
		id: string,
		config: HostConfig,
		activation?: ModuleActivationSpec
	): boolean {
		return shouldBootDormantForConfig.call(this, id, config, activation);
	}

	resolveBootPartitions(
		config: HostConfig,
		preserveActive: boolean
	): { eagerRootIds: string[]; dormantCandidates: Map<string, ModuleActivationSpec> } {
		return resolveBootPartitions.call(this, config, preserveActive);
	}

	clearDehydrationTimer(id: string): void {
		const timer = this.dehydrationTimers.get(id);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.dehydrationTimers.delete(id);
		}
	}

	scheduleDehydrationTimer(id: string, delayMs: number): void {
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

	hasActiveDependent(id: string): boolean {
		return hasActiveDependent.call(this, id);
	}

	armDormantModule(id: string, activation: ModuleActivationSpec): void {
		return armDormantModule.call(this, id, activation);
	}

	disarmDormantModule(id: string): DormantModuleRecord | undefined {
		return disarmDormantModule.call(this, id);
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
		return hydrateModule.call(this, id, trigger, reason);
	}

	replayDormantEvents(
		rec: InternalActiveModule,
		queued: readonly { topic: string; data: any; ev: EventHandle<any> }[]
	): void {
		return replayDormantEvents.call(this, rec, queued);
	}

	/**
	 * Stops an active `on-demand` module once idle, sweeps orphaned dependencies, re-arms dormant
	 * activators, increments `dehydratedCount`, and emits `'host:module-dehydrated'`.
	 */
	async dehydrateModule(
		id: string,
		opts: { reason?: string; force?: boolean } = {}
	): Promise<boolean> {
		return dehydrateModule.call(this, id, opts);
	}

	async startResolvedModule(
		node: ResolvedModuleNode,
		insertAtIndex?: number
	): Promise<ActiveModuleHandle> {
		return startResolvedModule.call(this, node, insertAtIndex);
	}

	async awaitCleanupsBounded(cleanups: Promise<void>[], id: string): Promise<void> {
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

	async stopSingleModule(id: string): Promise<void> {
		return stopSingleModule.call(this, id);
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
		return quarantineModule.call(this, id, err, phase, faultCount);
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
			void this.quarantineModule(id, err, phase, recent.length).catch((qErr) => {
				this.onError(`Failed to quarantine module "${id}" after ${phase} fault`, qErr);
			});
		} else {
			this.onError(`Module "${id}" fault (${recent.length}/${threshold} in 10s, ${phase}): ${msg}`, err);
		}
	}

	/** Sweeps non-root modules (orphaned children and auto-resolved service modules) no longer needed. */
	async sweepOrphanedModules(): Promise<void> {
		return sweepOrphanedModules.call(this);
	}

	/**
	 * Hot-reloads a single active module (with cache-busted re-import for user modules)
	 * without disturbing sibling modules.
	 */
	async reloadModule(id: string): Promise<ActiveModuleHandle> {
		return reloadModule.call(this, id);
	}

	/** Dynamically enables and starts a module (plus any transitive children & needed service modules). */
	async enableModule(
		id: string,
		options?: Record<string, unknown>
	): Promise<ActiveModuleHandle> {
		return enableModule.call(this, id, options);
	}

	/** Checks whether `id` is currently available in built-in registrations or any module root. */
	hasModule(id: string): boolean {
		return this.loader.hasModule(id, { bustCache: true });
	}

	/** Dynamically disables and stops a module, sweeping orphaned children & auto-resolved services. */
	async disableModule(id: string): Promise<void> {
		return disableModule.call(this, id);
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
		return applyConfig.call(this, newConfig);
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
	filterUnifiedSchema,
	formatCompactSchemaText,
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
