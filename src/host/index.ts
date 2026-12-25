/**
 * Layer-1 Ultra-Thin Host Runtime (`ShellHost`) & Public Barrel Exports.
 *
 * Architectural guarantees:
 * - Exactly ONE domain concept: **modules** (UI surfaces, headless service modules, or both).
 * - ZERO desktop features, ZERO D-Bus daemons, ZERO module IDs, ZERO provider abstractions.
 * - Single strictly acyclic topological DAG with explicit circular-dependency rejection.
 * - Works identically in Node.js unit tests and GJS GTK4 runtime.
 */

import { cloneHostConfig, createDefaultHostConfig, loadHostConfig, type HostConfig } from './config.ts';
import { HostCssLoader, type HostCssLoaderOptions } from './css-loader.ts';
import { logHostError, logHostWarn, unrefNodeTimer } from './env.ts';
import { runHostChecker, type HostCheckerOptions } from './checker.ts';
import { HostIpcRouter } from './ipc-router.ts';
import { SauceCoreWorkerHost, type WorkerProcessAdapter } from './worker-host.ts';
import type { CommandStep } from './command-schema.ts';
import { SemanticSettingsEngine, type SemanticEmbedder } from './semantic-settings.ts';
import { SettingsRegistry } from './settings.ts';
import { ModuleLoader, normalizeCapabilityKey, type ModuleLoaderOptions } from './module-loader.ts';
import {
	ServiceRegistry,
	type QuarantinedModule,
	type ResolvedModuleGraph,
	type ResolvedModuleNode
} from './registry.ts';
import {
	getDeclaredBinaries,
	getDeclaredDbusServices,
	getRequiredCapabilities,
	type ActiveModuleHandle,
	type AvailableModuleInfo,
	type DoctorCheck,
	type DoctorReport,
	type EventHandle,
	type EventListener,
	type EventSubscribeOptions,
	type HostEventMap,
	type HostScope,
	type ModuleContext,
	type RegisteredTopicEntry,
	type ShellEventName,
	type Unsubscribe
} from './types.ts';
import {
	applyValidatedSetting,
	collectSettingDescriptors,
	findSettingField,
	formatSettingsTable,
	formatSettingTypeSpec,
	isKnownSettingKey,
	parseModuleAndKey,
	readSettingFieldValue,
	resetValidatedSetting
} from './settings-ops.ts';
import {
	buildUnifiedSchema,
	executeCommandBatch,
	findCapabilities,
	formatCommandStepCli,
	performUndo,
	validateAndNormalizeStep
} from './command-ops.ts';
import { start } from './start-ops.ts';
import { startResolvedModule } from './module-start-ops.ts';
import {
	armDormantModule,
	dehydrateModule,
	disarmDormantModule,
	hasActiveDependent,
	hydrateModule,
	replayDormantEvents,
	resolveActivationSentinelPath,
	resolveBootPartitions,
	shouldBootDormantForConfig
} from './dormancy.ts';
import {
	applyConfig,
	disableModule,
	enableModule,
	quarantineModule,
	reloadModule,
	stopSingleModule,
	sweepOrphanedModules
} from './module-lifecycle-ops.ts';
import { EventHandleImpl } from './event-handle.ts';
import type { DormantModuleRecord, InternalActiveModule } from './internal-types.ts';
import {
	cloneConfigValue,
	deleteNestedNodeCopyOnWrite,
	deleteSettingPathCopyOnWrite,
	isPlainConfigObject,
	parseSettingSegments,
	readSettingPath,
	setNestedNodeCopyOnWrite,
	setSettingPathCopyOnWrite,
	withTimeout
} from './helpers.ts';

export interface FailedModuleRecord {
	readonly id: string;
	readonly error: string;
	readonly reason: 'load-error' | 'start-error' | 'dependency-failed' | 'runtime-fault';
	readonly failedAt: number;
}

export interface ShellHostOptions {
	config?: HostConfig;
	configPath?: string;
	loader?: ModuleLoader;
	loaderOptions?: ModuleLoaderOptions;
	css?: HostCssLoader;
	cssOptions?: HostCssLoaderOptions;
	ipc?: HostIpcRouter;
	registry?: ServiceRegistry;
	baseCss?: { tokens?: string; primitives?: string; a11y?: string };
	deferInitialThemeApply?: boolean;
	doctorOptions?: HostCheckerOptions;
	checkerOptions?: HostCheckerOptions;
	moduleStartTimeoutMs?: number;
	moduleStopTimeoutMs?: number;
	/** Total shutdown budget in ms (default 3500; systemd `TimeoutStopSec` is 5s). */
	shutdownDeadlineMs?: number;
	semanticEmbedder?: SemanticEmbedder;
	distDir?: string;
	workerProcess?: WorkerProcessAdapter;
	onWarn?: (message: string) => void;
	onError?: (message: string, err?: unknown) => void;
}

function mutateConfigTarget(
	target: Record<string, unknown>,
	segments: readonly string[],
	canonicalKey: string,
	value: unknown,
	remove: boolean
): void {
	const topKey = segments[0]!;
	if (remove) {
		if (segments.length === 1) {
			delete target[topKey];
		} else {
			const topVal = target[topKey];
			if (isPlainConfigObject(topVal)) {
				const sub = deleteNestedNodeCopyOnWrite(topVal, segments, 1);
				if (sub.changed) {
					if (Object.keys(sub.next).length === 0) delete target[topKey];
					else target[topKey] = sub.next;
				}
			}
			if (Object.prototype.hasOwnProperty.call(target, canonicalKey)) delete target[canonicalKey];
		}
		return;
	}
	if (segments.length === 1) {
		target[topKey] = cloneConfigValue(value);
	} else {
		target[topKey] = setNestedNodeCopyOnWrite(target[topKey], segments, 1, value);
		if (Object.prototype.hasOwnProperty.call(target, canonicalKey)) delete target[canonicalKey];
	}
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
	readonly externalTopics = new Set<string>(['toast', 'preview', 'prompt', 'flash']);

	readonly baseCss?: { tokens?: string; primitives?: string; a11y?: string };
	readonly deferInitialThemeApply: boolean;
	readonly checkerOptions: HostCheckerOptions;
	readonly moduleStartTimeoutMs: number;
	readonly moduleStopTimeoutMs: number;
	/** Total budget for `teardownAll()` — must stay below the service manager's stop timeout. */
	readonly shutdownDeadlineMs: number;
	readonly semantic: SemanticSettingsEngine;
	readonly undoStack: Array<{ label: string; revertSteps: CommandStep[] }> = [];
	readonly onWarn: (message: string) => void;
	readonly onError: (message: string, err?: unknown) => void;

	// Delegated host operations (bound via `this: ShellHost` in sibling *-ops modules)
	parseModuleAndKey = parseModuleAndKey;
	findSettingField = findSettingField;
	isKnownSettingKey = isKnownSettingKey;
	readSettingFieldValue = readSettingFieldValue;
	collectSettingDescriptors = collectSettingDescriptors;
	formatSettingTypeSpec = formatSettingTypeSpec;
	formatSettingsTable = formatSettingsTable;
	applyValidatedSetting = applyValidatedSetting;
	resetValidatedSetting = resetValidatedSetting;
	buildUnifiedSchema = buildUnifiedSchema;
	findCapabilities = findCapabilities;
	formatCommandStepCli = formatCommandStepCli;
	validateAndNormalizeStep = validateAndNormalizeStep;
	performUndo = performUndo;
	executeCommandBatch = executeCommandBatch;
	start = start;
	resolveActivationSentinelPath = resolveActivationSentinelPath;
	shouldBootDormantForConfig = shouldBootDormantForConfig;
	resolveBootPartitions = resolveBootPartitions;
	hasActiveDependent = hasActiveDependent;
	armDormantModule = armDormantModule;
	disarmDormantModule = disarmDormantModule;
	hydrateModule = hydrateModule;
	replayDormantEvents = replayDormantEvents;
	dehydrateModule = dehydrateModule;
	startResolvedModule = startResolvedModule;
	stopSingleModule = stopSingleModule;
	quarantineModule = quarantineModule;
	sweepOrphanedModules = sweepOrphanedModules;
	reloadModule = reloadModule;
	enableModule = enableModule;
	disableModule = disableModule;
	applyConfig = applyConfig;

	constructor(options: ShellHostOptions = {}) {
		this.onWarn = options.onWarn ?? ((msg) => logHostWarn('shell-host', msg));
		this.onError = options.onError ?? ((msg, err) => logHostError('shell-host', msg, err));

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
		this.shutdownDeadlineMs = options.shutdownDeadlineMs ?? 3_500;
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
			if (fallbackEmbedder) return fallbackEmbedder(texts, mode);
			const provider = this.registry.useOptional<{ embed?: SemanticEmbedder }>('embedder');
			return provider && typeof provider.embed === 'function' ? provider.embed(texts, mode) : null;
		});
	}

	async withModuleLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
		const prev = this.moduleOpLocks.get(id) ?? Promise.resolve();
		const next = prev.catch(() => {}).then(fn);
		this.moduleOpLocks.set(id, next);
		try {
			return await next;
		} finally {
			if (this.moduleOpLocks.get(id) === next) this.moduleOpLocks.delete(id);
		}
	}

	get config(): HostConfig {
		return this._config;
	}
	get running(): boolean {
		return this._running;
	}
	get activeMonitorConnector(): string | null {
		return this._activeMonitorConnector;
	}

	setActiveMonitor(connector: string | null): void {
		const clean = connector?.trim() || null;
		if (clean === this._activeMonitorConnector) return;
		this._activeMonitorConnector = clean;
		this.emit('host:active-monitor', { connector: clean });
	}

	isModuleProtected(id: string): boolean {
		return this.protectedModules.has(id);
	}

	getModuleContext(id: string): ModuleContext<any> | undefined {
		return this.activeModules.get(id)?.handle.ctx;
	}

	getModuleSettings(moduleId: string): Record<string, unknown> {
		const src =
			moduleId === 'theme'
				? (this._config.theme as unknown as Record<string, unknown>)
				: (this._config.modules[moduleId]?.options ?? {});
		return cloneConfigValue(src);
	}

	getSetting<T = unknown>(moduleId: string, key: string, defaultValue?: T): T {
		if (moduleId === 'theme') {
			const val = readSettingPath(this._config.theme as unknown as Record<string, unknown>, key);
			return (val !== undefined && val !== null ? val : defaultValue) as T;
		}
		const val = readSettingPath(this._config.modules[moduleId]?.options, key);
		return (val !== undefined ? val : defaultValue) as T;
	}

	async setSetting(moduleId: string, key: string, value: unknown): Promise<void> {
		const segments = parseSettingSegments(key);
		if (!segments) throw new Error(`Invalid setting key "${key}".`);
		const canonicalKey = segments.join('.');
		const clonedValue = cloneConfigValue(value);

		if (moduleId === 'theme') {
			mutateConfigTarget(
				this._config.theme as unknown as Record<string, unknown>,
				segments,
				canonicalKey,
				clonedValue,
				false
			);
		} else {
			const entry = this._config.modules[moduleId] ?? { enabled: true, options: {} };
			entry.options = setSettingPathCopyOnWrite(entry.options, segments, clonedValue);
			this._config.modules[moduleId] = entry;
			const active = this.activeModules.get(moduleId);
			if (active) mutateConfigTarget(active.handle.config, segments, canonicalKey, clonedValue, false);
		}
		this.emit('host:setting-changed', { moduleId, key: canonicalKey, value: clonedValue });
	}

	async resetSetting(moduleId: string, key: string, defaultValue?: unknown): Promise<void> {
		const segments = parseSettingSegments(key);
		if (!segments) throw new Error(`Invalid setting key "${key}".`);
		const canonicalKey = segments.join('.');
		const clonedDefault = cloneConfigValue(defaultValue);

		if (moduleId === 'theme') {
			mutateConfigTarget(
				this._config.theme as unknown as Record<string, unknown>,
				segments,
				canonicalKey,
				clonedDefault ?? null,
				false
			);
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
				mutateConfigTarget(
					active.handle.config,
					segments,
					canonicalKey,
					clonedDefault,
					clonedDefault === undefined
				);
			}
		}
		this.emit('host:setting-changed', { moduleId, key: canonicalKey, value: clonedDefault });
	}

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

	pushUndoFrame(label: string, revertSteps: CommandStep[]): void {
		if (revertSteps.length === 0) return;
		this.undoStack.push({ label, revertSteps });
		if (this.undoStack.length > 32) this.undoStack.shift();
	}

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
	on(
		event: string,
		listener: (data: any, ev: EventHandle<any>) => void | boolean,
		opts?: EventSubscribeOptions
	): Unsubscribe {
		const map = opts?.hook ? this.eventHooks : this.eventListeners;
		let set = map.get(event);
		if (!set) {
			set = new Set();
			map.set(event, set);
		}
		set.add(listener as EventListener<any>);

		if (!opts?.hook) {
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
		}

		return () => {
			const cur = map.get(event);
			if (!cur) return;
			cur.delete(listener as EventListener<any>);
			if (cur.size === 0) map.delete(event);
		};
	}

	emit<K extends ShellEventName>(
		event: K,
		...args: undefined extends HostEventMap[K] ? [payload?: HostEventMap[K]] : [payload: HostEventMap[K]]
	): EventHandle<any>;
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

	allowExternalTopic(topic: string): Unsubscribe {
		const clean = topic.trim();
		if (!clean) return () => {};
		this.externalTopics.add(clean);
		return () => {
			this.externalTopics.delete(clean);
		};
	}

	isExternalTopicAllowed(topic: string): boolean {
		const clean = topic.trim();
		if (!clean) return false;
		if (clean.startsWith('user:') && clean.length > 'user:'.length) return true;
		if (this.externalTopics.has(clean)) return true;
		const bucket = this.topicRegistry.get(clean);
		if (bucket) {
			for (const entry of bucket) if (entry.meta?.external === true) return true;
		}
		return false;
	}

	async request<T = unknown>(topic: string, payload?: unknown, timeoutMs = 60_000): Promise<T> {
		const handle = this.emit(topic, payload);
		if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return (await handle.result) as T;
		let timer: ReturnType<typeof setTimeout> | null = null;
		try {
			return (await Promise.race([
				handle.result,
				new Promise<unknown>((resolve) => {
					// sauce-lint-allow core/no-raw-js-timers: request timeout tracked in timer and cleared in finally()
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
		const handle = new EventHandleImpl<TPayload>({
			id,
			threadId: opts.thread?.threadId ?? id,
			parentId: opts.thread?.parentId,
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

		const hooks = this.eventHooks.get(topic);
		if (hooks && hooks.size > 0) {
			for (const hookFn of [...hooks]) {
				try {
					if (hookFn(delivered as Readonly<TPayload>, handle) === false) handle.cancel('hook-cancelled');
				} catch (err) {
					this.onError(`Event hook error on "${topic}" (${id})`, err);
				}
				if (handle.disposed || handle.cancelled) return handle;
			}
		}

		opts.beforeDispatch?.(handle);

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

		if (!opts.sensitive) this.ipc.broadcast(topic, delivered);
		return handle;
	}

	getActiveModule(id: string): ActiveModuleHandle | undefined {
		return this.activeModules.get(id)?.handle;
	}

	getActiveModules(): readonly ActiveModuleHandle[] {
		return this.activeOrder
			.map((id) => this.activeModules.get(id)?.handle)
			.filter((h): h is ActiveModuleHandle => Boolean(h));
	}

	getDormantModules(): readonly string[] {
		return [...this.dormantModules.keys()].sort();
	}

	status() {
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

	getDormancyStatus() {
		const activeOnDemandModules: Array<{
			readonly id: string;
			readonly surfaceActive: boolean;
			readonly dehydrateAfterMs: number;
			readonly dehydrationPending: boolean;
		}> = [];
		for (const rec of this.activeModules.values()) {
			const activation = rec.resolvedNode.loaded.def.activation ?? this.loader.getManifest(rec.id)?.activation;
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

	listAvailableModules(): readonly AvailableModuleInfo[] {
		const out: AvailableModuleInfo[] = [];
		for (const id of this.loader.listRegisteredModules()) {
			const manifest = this.loader.getManifest(id) as
				| (Record<string, unknown> & {
						kind?: AvailableModuleInfo['kind'];
						role?: AvailableModuleInfo['role'];
						runtime?: AvailableModuleInfo['runtime'];
						meta?: AvailableModuleInfo['meta'];
						declaredSurfaces?: readonly string[];
				  })
				| undefined;
			if (!manifest) continue;
			const activeRec = this.activeModules.get(id);
			const activeSurfaces = activeRec?.handle.surfaces ? Object.keys(activeRec.handle.surfaces) : [];
			const surfaces =
				activeSurfaces.length > 0
					? activeSurfaces
					: Array.isArray(manifest.declaredSurfaces)
						? manifest.declaredSurfaces
						: [];
			out.push({
				id,
				...(manifest.kind ? { kind: manifest.kind } : {}),
				...(manifest.role ? { role: manifest.role } : {}),
				runtime: manifest.runtime ?? 'ui',
				meta: Object.freeze({ ...(manifest.meta ?? {}) }),
				provides: this.loader.getProvides(id),
				surfaces,
				active: Boolean(activeRec),
				...(this.dormantModules.has(id) ? { dormant: true } : {})
			});
		}
		return out;
	}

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
			if (!this.registry.has(cap)) failedCapabilities.add(cap);
		}
		if (reason === 'start-error') this.onError(`Module "${node.id}" failed to start: ${errorMsg}`, err);
		else this.onWarn(errorMsg);
		this.storeFailure(node.id, reason, errorMsg);
	}

	recordQuarantined(failures: readonly QuarantinedModule[]): void {
		for (const f of failures) this.storeFailure(f.id, f.reason, f.error);
	}

	storeFailure(id: string, reason: FailedModuleRecord['reason'], errorMsg: string): void {
		this.failedModules.set(id, { id, error: errorMsg, reason, failedAt: Date.now() });
		this.emit('host:module-failed', { id, error: errorMsg });
	}

	throwIfQuarantined(graph: ResolvedModuleGraph, id: string): void {
		const failure = graph.failedModules.find((f) => f.id === id);
		if (failure) throw new Error(failure.error);
	}

	private _stoppingPromise: Promise<void> | null = null;

	async stop(): Promise<void> {
		if (this._stoppingPromise) return this._stoppingPromise;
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
		this._stoppingPromise = (async () => {
			try {
				await this.teardownAll();
				this.emit('host:stopped');
			} finally {
				this.eventListeners.clear();
				this.eventHooks.clear();
				this._stoppingPromise = null;
			}
		})();
		return this._stoppingPromise;
	}

	async teardownAll(): Promise<void> {
		for (const timer of this.dehydrationTimers.values()) clearTimeout(timer);
		this.dehydrationTimers.clear();
		for (const dormantId of [...this.dormantModules.keys()]) this.disarmDormantModule(dormantId);
		this.surfaceActiveState.clear();

		// Shutdown must fit inside the service manager's stop window (systemd `TimeoutStopSec`, 5s).
		// Modules were previously stopped strictly one-by-one with a 3s cap EACH, so two stuck
		// cleanups already blew the window and got the whole shell SIGABRTed. Now:
		//  - each module's synchronous `scope.dispose()` still runs in reverse start order, but
		//  - their async cleanups are awaited CONCURRENTLY, and
		//  - the total is bounded by `shutdownDeadlineMs`.
		const teardownStart = Date.now();
		const slow: string[] = [];
		const order = [...this.activeOrder].reverse();
		const inFlightStops = new Set<string>(order);
		const stopOne = async (id: string): Promise<void> => {
			const t0 = Date.now();
			try {
				await this.stopSingleModule(id);
			} finally {
				inFlightStops.delete(id);
			}
			const took = Date.now() - t0;
			if (took >= 250) slow.push(`${id} ${took}ms`);
		};
		const stopping = Promise.allSettled(order.map((id) => stopOne(id)));
		const deadline = this.shutdownDeadlineMs;
		let timedOut = false;
		await Promise.race([
			stopping,
			new Promise<void>((resolve) => {
				// sauce-lint-allow core/no-raw-js-timers: shutdown deadline timer cleared in stopping.finally()
				const timer = setTimeout(() => {
					timedOut = true;
					resolve();
				}, deadline);
				void stopping.finally(() => clearTimeout(timer));
			})
		]);
		if (timedOut) {
			this.onWarn(
				`Shutdown deadline (${deadline}ms) reached with ${inFlightStops.size} module(s) still stopping: ` +
					`${[...inFlightStops].join(', ') || '(finishing)'}; continuing teardown.`
			);
		}
		if (slow.length > 0) this.onWarn(`Slow module shutdown: ${slow.join(', ')}`);

		const workerBudget = Math.max(500, deadline - (Date.now() - teardownStart));
		await withTimeout(this.workerHost.stop(), workerBudget, 'Worker host stop').catch((err) =>
			this.onWarn(err instanceof Error ? err.message : String(err))
		);
		this.hostScope?.dispose();
		this.hostScope = null;
		for (const bucket of [...this.activeEvents.values()]) {
			for (const ev of [...bucket]) {
				try {
					ev.dispose('host-stopped');
				} catch {
					// ignore cleanup errors during shutdown
				}
			}
		}
		this.activeEvents.clear();
		this.topicRegistry.clear();
		this.externalTopics.clear();
		this.registry.clear();
		this.css.dispose();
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
		// sauce-lint-allow core/no-raw-js-timers: dehydration timer tracked in this.dehydrationTimers and cleared in clearDehydrationTimer()/stop()
		const timer = setTimeout(() => {
			if (this.dehydrationTimers.get(id) === timer) this.dehydrationTimers.delete(id);
			if (!this._running || !this.activeModules.has(id)) return;
			if (this.surfaceActiveState.get(id) === true) return;
			if (this.moduleOpLocks.has(id) || this.dormantModules.get(id)?.hydrating) return;
			void this.dehydrateModule(id, { reason: 'idle-timeout' }).catch((err) => {
				this.onWarn(`Idle dehydration failed for "${id}": ${err instanceof Error ? err.message : String(err)}`);
			});
		}, delayMs);
		unrefNodeTimer(timer);
		this.dehydrationTimers.set(id, timer);
	}

	async awaitCleanupsBounded(cleanups: Promise<void>[], id: string): Promise<void> {
		if (cleanups.length === 0) return;
		try {
			await withTimeout(Promise.allSettled(cleanups), this.moduleStopTimeoutMs, `Module "${id}" cleanup`);
		} catch (err) {
			this.onWarn(err instanceof Error ? err.message : String(err));
		}
	}

	recordModuleFault(
		id: string,
		err: unknown,
		phase: 'render' | 'event' | 'ipc' | 'runtime' = 'runtime',
		immediate = false
	): void {
		if (!this.activeModules.has(id)) return;
		const now = Date.now();
		const recent = (this.faultWindows.get(id) ?? []).filter((t) => now - t < 10_000);
		recent.push(now);
		this.faultWindows.set(id, recent);

		const msg = err instanceof Error ? err.message : String(err ?? 'Unknown runtime error');
		if (immediate || recent.length >= 3) {
			void this.quarantineModule(id, err, phase, recent.length).catch((qErr) => {
				this.onError(`Failed to quarantine module "${id}" after ${phase} fault`, qErr);
			});
		} else {
			this.onError(`Module "${id}" fault (${recent.length}/3 in 10s, ${phase}): ${msg}`, err);
		}
	}

	hasModule(id: string): boolean {
		return this.loader.hasModule(id, { bustCache: true });
	}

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
				message: failure.reason === 'dependency-failed' ? failure.error : `Failed to start: ${failure.error}`
			});
		}

		const roleCounts: Record<string, number> = { feature: 0, service: 0, style: 0, script: 0 };
		const runtimeCounts: Record<string, number> = { ui: 0, worker: 0, helper: 0 };
		const missingRoleIds: string[] = [];

		for (const id of this.activeOrder) {
			const rec = this.activeModules.get(id);
			if (!rec) continue;
			const manifest = this.loader.getManifest(id);
			if (!manifest?.role) missingRoleIds.push(id);
			else roleCounts[manifest.role] = (roleCounts[manifest.role] ?? 0) + 1;
			const rt = manifest?.runtime ?? rec.handle.def.runtime ?? 'ui';
			runtimeCounts[rt] = (runtimeCounts[rt] ?? 0) + 1;
			for (const dep of getDeclaredBinaries(rec.handle.def)) declaredBinaries.push({ ownerId: id, dep });
			for (const svc of getDeclaredDbusServices(rec.handle.def)) declaredDbusServices.push({ ownerId: id, dep: svc });
			if (typeof rec.handle.def.check === 'function' && rec.handle.ctx) {
				try {
					const modChecks = await rec.handle.def.check(rec.handle.ctx);
					if (Array.isArray(modChecks)) contributedChecks.push(...modChecks);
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

		contributedChecks.push({
			id: 'host.module-roles',
			category: 'modules',
			name: 'Module roles & runtimes',
			status: missingRoleIds.length > 0 ? 'warn' : 'ok',
			message:
				missingRoleIds.length > 0
					? `Missing explicit role on: ${missingRoleIds.join(', ')}`
					: `roles: feature=${roleCounts.feature} service=${roleCounts.service} style=${roleCounts.style} script=${roleCounts.script} · runtimes: ui=${runtimeCounts.ui} worker=${runtimeCounts.worker} helper=${runtimeCounts.helper}`
		});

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

	async doctor(extraOpts: HostCheckerOptions = {}): Promise<DoctorReport> {
		return this.check(extraOpts);
	}
}

// =============================================================================
// Public Barrel Exports
// =============================================================================

export * from './platform.ts';
export * from './types.ts';
export * from './config.ts';
export * from './registry.ts';
export * from './css-loader.ts';
export * from './module-loader.ts';
export * from './ipc-router.ts';
export * from './binaries.ts';
export * from './checker.ts';
export * from './runtime-bridge.ts';
export { SHELL_RUNTIME_BRIDGE_VERSION } from './runtime-bridge.ts';
export * from './runtime-compiler.ts';
export * from './theme-manager.ts';
export * from './hooks.ts';
export * from './settings.ts';
export * from './command-schema.ts';
export * from './module-watcher.ts';
export * from './worker-host.ts';
export { planFastPath, splitCommandClauses } from './command-planner.ts';
export {
	dynamicImport,
	getEnvModuleRoots,
	getUserCacheDir,
	getUserConfigDir,
	getUserDataDir,
	unrefNodeTimer
} from './env.ts';
export {
	bindEvents,
	createModuleSlot,
	createStateChannel,
	parseBoolOption,
	parseIntOption,
	parseJsonIpcArg,
	parseStepArg,
	parseToggleArg,
	watchObjectFields,
	type ModuleSlot,
	type StateChannel
} from './helpers.ts';
