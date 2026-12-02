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
import { getEnv } from './env.ts';
import { runHostChecker, type HostCheckerOptions } from './checker.ts';
import { HostIpcRouter } from './ipc-router.ts';
import { SettingsRegistry } from './settings.ts';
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
	type DoctorCheck,
	type DoctorReport,
	type HostEventMap,
	type HostScope,
	type IpcHandlerMap,
	type ModuleContext,
	type ServiceKey,
	type ShellEventName
} from './types.ts';

/** Diagnostic record captured when a module fails to load or start, or is skipped due to a failed dependency. */
export interface FailedModuleRecord {
	readonly id: string;
	readonly error: string;
	readonly reason: 'load-error' | 'start-error' | 'dependency-failed';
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
	/** Optional checker options merged when `host.check()` / `host.doctor()` runs. */
	doctorOptions?: HostCheckerOptions;
	checkerOptions?: HostCheckerOptions;
	onWarn?: (message: string) => void;
	onError?: (message: string, err?: unknown) => void;
}

interface InternalActiveModule {
	readonly id: string;
	readonly handle: ActiveModuleHandle;
	readonly scope: HostScope;
	readonly pendingAsyncCleanups: Promise<void>[];
	readonly configFingerprint: string;
	readonly fromPath?: string;
	readonly autoResolved: boolean;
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

	private _config: HostConfig;
	private _running = false;
	private _startedAt: number | null = null;
	private _activeMonitorConnector: string | null = null;
	private readonly protectedModules = new Set<string>();
	private hostScope: HostScope | null = null;

	private readonly activeModules = new Map<string, InternalActiveModule>();
	private readonly activeOrder: string[] = [];
	private readonly failedModules = new Map<string, FailedModuleRecord>();
	private readonly eventListeners = new Map<string, Set<(payload: unknown) => void>>();

	private readonly baseCss?: { tokens?: string; primitives?: string; a11y?: string };
	private readonly checkerOptions: HostCheckerOptions;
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
		this.checkerOptions = options.checkerOptions ?? options.doctorOptions ?? {};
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
			return { ...this._config.theme } as Record<string, unknown>;
		}
		return { ...(this._config.modules[moduleId]?.options ?? {}) };
	}

	/** Reads a single owned setting value for `moduleId` (falling back to `defaultValue`). */
	getSetting<T = unknown>(moduleId: string, key: string, defaultValue?: T): T {
		if (moduleId === 'theme') {
			const val = (this._config.theme as unknown as Record<string, unknown>)[key];
			return (val !== undefined && val !== null ? val : defaultValue) as T;
		}
		const val = this._config.modules[moduleId]?.options?.[key];
		return (val !== undefined ? val : defaultValue) as T;
	}

	/** Updates an owned setting value live, emits `host:setting-changed`, and persists config. */
	async setSetting(moduleId: string, key: string, value: unknown): Promise<void> {
		if (moduleId === 'theme') {
			(this._config.theme as unknown as Record<string, unknown>)[key] = value;
		} else {
			const entry = this._config.modules[moduleId] ?? { enabled: true, options: {} };
			entry.options = { ...entry.options, [key]: value };
			this._config.modules[moduleId] = entry;
			const active = this.activeModules.get(moduleId);
			if (active) {
				active.handle.config[key] = value;
			}
		}
		this.emit('host:setting-changed', { moduleId, key, value });
	}

	/** Resets a single owned setting back to `defaultValue`. */
	async resetSetting(moduleId: string, key: string, defaultValue?: unknown): Promise<void> {
		if (moduleId === 'theme') {
			(this._config.theme as unknown as Record<string, unknown>)[key] = defaultValue ?? null;
		} else if (this._config.modules[moduleId]?.options) {
			const nextOpts = { ...this._config.modules[moduleId].options };
			if (defaultValue === undefined) {
				delete nextOpts[key];
			} else {
				nextOpts[key] = defaultValue;
			}
			this._config.modules[moduleId].options = nextOpts;
			const active = this.activeModules.get(moduleId);
			if (active) {
				if (defaultValue === undefined) {
					delete active.handle.config[key];
				} else {
					active.handle.config[key] = defaultValue;
				}
			}
		}
		this.emit('host:setting-changed', { moduleId, key, value: defaultValue });
	}

	/** Opens the host Android Material 3 Settings window (optionally focused on `page#anchor`). */
	openSettings(pageOrDeepLink?: string, anchor?: string): void {
		let page = pageOrDeepLink?.trim() || undefined;
		let resolvedAnchor = anchor?.trim() || undefined;
		if (page && page.includes('#')) {
			const [p, a] = page.split('#', 2);
			page = p || undefined;
			resolvedAnchor = resolvedAnchor ?? (a || undefined);
		}
		this.emit('host:settings-open', { page, anchor: resolvedAnchor });
	}

	/** Subscribes to a strongly-typed host lifecycle event topic. Returns an unsubscribe function. */
	on<K extends ShellEventName>(
		event: K,
		listener: (payload: HostEventMap[K]) => void
	): () => void;
	/** Subscribes to an opaque event bus topic. Returns an unsubscribe function. */
	on(event: string, listener: (payload: any) => void): () => void;
	on(event: string, listener: (payload: any) => void): () => void {
		let set = this.eventListeners.get(event);
		if (!set) {
			set = new Set();
			this.eventListeners.set(event, set);
		}
		set.add(listener);
		return () => {
			const cur = this.eventListeners.get(event);
			if (!cur) return;
			cur.delete(listener);
			if (cur.size === 0) this.eventListeners.delete(event);
		};
	}

	/** Emits a strongly-typed host lifecycle event (and mirrors it to IPC subscribers). */
	emit<K extends ShellEventName>(
		event: K,
		...args: undefined extends HostEventMap[K] ? [payload?: HostEventMap[K]] : [payload: HostEventMap[K]]
	): void;
	/** Emits an opaque event on the host event bus (and mirrors it to IPC subscribers). */
	emit(event: string, payload?: unknown): void;
	emit(event: string, payload?: unknown): void {
		if (event === 'host:active-monitor' && payload && typeof payload === 'object') {
			const c = (payload as { connector?: unknown }).connector;
			this._activeMonitorConnector = typeof c === 'string' && c.trim() ? c.trim() : null;
		}
		const set = this.eventListeners.get(event);
		if (set) {
			for (const listener of [...set]) {
				try {
					listener(payload);
				} catch (err) {
					this.onError(`Event listener error on "${event}"`, err);
				}
			}
		}
		this.ipc.broadcast(event, payload);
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
		this.hostScope = createHostScope((err) => this.onError('Host scope cleanup error', err));

		try {
			if (this.baseCss) {
				this.css.loadBaseLayers(this.baseCss);
			}
			await this.css.applyTheme(this._config.theme);

			const graph = await resolveModuleGraph({
				config: this._config,
				loader: this.loader,
				registry: this.registry,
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
				status: () => ({
					running: this._running,
					mode: this._config.mode,
					uptimeMs: this._startedAt ? Date.now() - this._startedAt : 0,
					moduleCount: this.activeModules.size,
					failedModuleCount: this.failedModules.size,
					capabilityCount: this.registry.listCapabilities().length
				}),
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
				doctor: () => this.check(),
				isModuleProtected: (id) => this.protectedModules.has(id)
			});
			this.hostScope.add(removeHostIpc);
			const removeSettingsIpc = this.ipc.registerTarget('settings', {
				open: (page?: string, anchor?: string) => {
					this.openSettings(page, anchor);
					return { ok: true, page: page ?? null, anchor: anchor ?? null };
				},
				search: (query = '') => this.settings.search(query),
				list: () =>
					this.settings.getResolvedPages().map((rp) => ({
						id: rp.page.id,
						category: rp.category.id,
						label: rp.page.label,
						description: rp.page.description
					})),
				get: (moduleId = '', key = '') => ({
					moduleId,
					key,
					value: this.getSetting(moduleId, key)
				}),
				set: async (moduleId = '', key = '', rawVal = '') => {
					let parsed: unknown = rawVal;
					try {
						parsed = JSON.parse(rawVal);
					} catch {
						// treat as raw string
					}
					await this.setSetting(moduleId, key, parsed);
					return { ok: true, moduleId, key, value: parsed };
				},
				reset: async (moduleId = '', key = '') => {
					await this.resetSetting(moduleId, key);
					return { ok: true, moduleId, key };
				}
			});
			this.hostScope.add(removeSettingsIpc);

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

	/** Cleanly stops all active modules (LIFO), IPC targets, and CSS layers. */
	async stop(): Promise<void> {
		if (!this._running && this.activeOrder.length === 0) return;
		this._running = false;
		this._startedAt = null;
		this.failedModules.clear();
		await this.teardownAll();
		this.emit('host:stopped');
	}

	private async teardownAll(): Promise<void> {
		while (this.activeOrder.length > 0) {
			const id = this.activeOrder[this.activeOrder.length - 1];
			await this.stopSingleModule(id);
		}
		this.hostScope?.dispose();
		this.hostScope = null;
		this.registry.clear();
		this.css.dispose();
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
				modScope.add(() => {
					this.registry.unprovide(key, impl);
				});
			},
			use: <T = unknown>(key: ServiceKey) => this.registry.use<T>(key),
			useOptional: <T = unknown>(key: ServiceKey) => this.registry.useOptional<T>(key),
			has: (key: ServiceKey) => this.registry.has(key),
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
			on: ((event: string, listener: (payload: any) => void) => {
				const unsub = this.on(event, listener);
				modScope.add(unsub);
				return unsub;
			}) as ModuleContext<Record<string, unknown>>['on'],
			emit: ((event: string, payload?: unknown) => this.emit(event, payload)) as ModuleContext<Record<string, unknown>>['emit'],
			registerIpc: (handlers: IpcHandlerMap, targetName?: string) => {
				const dispose = this.ipc.registerTarget(targetName || node.id, handlers);
				modScope.add(dispose);
			},
			registerCss: (cssText: string, subId?: string) => {
				const dispose = this.css.registerModuleCss(node.id, cssText, subId);
				modScope.add(dispose);
			},
			getChildModule: (childId: string) => this.activeModules.get(childId)?.handle,
			getActiveModules: () => this.getActiveModules()
		};
		modScope.add(() => {
			this.protectedModules.delete(node.id);
		});

		try {
			if (def.style) {
				const cssText = await def.style();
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
				const cleanup = await def.start(ctx);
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
			if (pendingAsyncCleanups.length > 0) {
				await Promise.allSettled(pendingAsyncCleanups);
			}
			this.css.unregisterModuleCss(node.id);
			this.ipc.unregisterTarget(node.id);
			throw err;
		}

		const startedAt = Date.now();
		const handle: ActiveModuleHandle = {
			id: node.id,
			def,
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
			scope: modScope,
			pendingAsyncCleanups,
			configFingerprint: stableFingerprint(node.config),
			fromPath: this._config.modules[node.id]?.from,
			autoResolved: node.autoResolved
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

	private async stopSingleModule(id: string): Promise<void> {
		const record = this.activeModules.get(id);
		if (!record) return;

		this.activeModules.delete(id);
		const idx = this.activeOrder.indexOf(id);
		if (idx >= 0) this.activeOrder.splice(idx, 1);

		try {
			record.scope.dispose();
			if (record.pendingAsyncCleanups.length > 0) {
				await Promise.allSettled(record.pendingAsyncCleanups);
			}
		} finally {
			this.css.unregisterModuleCss(id);
			this.ipc.unregisterTarget(id);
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
		if (this.protectedModules.has(id)) {
			throw new Error(`Security policy forbids reloading protected module "${id}".`);
		}
		const wasActive = this.activeModules.has(id);
		const cfgEntry = this._config.modules[id];
		if (!wasActive && !cfgEntry) {
			throw new Error(`Cannot reload unknown module "${id}": it is not active or configured.`);
		}

		const prevIdx = this.activeOrder.indexOf(id);
		await this.stopSingleModule(id);

		const graph = await resolveModuleGraph({
			config: this._config,
			loader: this.loader,
			registry: this.registry,
			rootModuleIds: [id],
			bustCacheFor: new Set([id]),
			onWarn: this.onWarn
		});
		this.recordQuarantined(graph.failedModules);
		this.throwIfQuarantined(graph, id);

		for (const node of graph.orderedModules) {
			if (node.id === id) {
				await this.startResolvedModule(
					node,
					prevIdx >= 0 ? Math.min(prevIdx, this.activeOrder.length) : undefined
				);
			} else if (!this.activeModules.has(node.id)) {
				await this.startResolvedModule(node);
			}
		}

		await this.sweepOrphanedModules();
		const handle = this.activeModules.get(id)?.handle;
		if (!handle) {
			throw new Error(`Module "${id}" did not activate after reloadModule().`);
		}
		this.emit('host:module-reloaded', { id });
		return handle;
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
			if (!this.activeModules.has(node.id)) {
				await this.startResolvedModule(node);
			}
		}

		const handle = this.activeModules.get(id)?.handle;
		if (!handle) {
			throw new Error(`Module "${id}" did not activate after enableModule().`);
		}
		this.emit('host:module-enabled', { id });
		return handle;
	}

	/** Dynamically disables and stops a module, sweeping orphaned children & auto-resolved services. */
	async disableModule(id: string): Promise<void> {
		if (this.protectedModules.has(id)) {
			throw new Error(`Security policy forbids disabling protected module "${id}".`);
		}
		const prev = this._config.modules[id];
		this._config.modules[id] = {
			enabled: false,
			...(prev?.from ? { from: prev.from } : {}),
			options: { ...(prev?.options ?? {}) }
		};

		await this.stopSingleModule(id);
		await this.sweepOrphanedModules();
		this.emit('host:module-disabled', { id });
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

		const nextGraph = await resolveModuleGraph({
			config: nextConfig,
			loader: this.loader,
			registry: this.registry,
			onWarn: this.onWarn
		});

		this._config = nextConfig;

		if (prevThemeFp !== nextThemeFp) {
			await this.css.applyTheme(this._config.theme);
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
	type BinaryDependency,
	type DbusServiceDependency,
	type DoctorCategory,
	type DoctorCheck,
	type DoctorReport,
	type DoctorStatus,
	type HostApiVersion,
	type HostEventMap,
	type HostScope,
	type IpcHandler,
	type IpcHandlerMap,
	type LoadSource,
	type ManifestBinaryDep,
	type ManifestDbusDep,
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
	canonicalizeBridgeSpecifier,
	type ShellRuntimeBridgeSpecifier
} from './runtime-bridge.ts';

export {
	BUILTIN_THEME_META,
	HostThemeManager,
	extractPatchFromPixels,
	type ExtractedPalettePatch,
	type ExtractedPaletteVariant,
	type HostThemeManagerOptions,
	type ThemeSnapshot,
	type ThemeStyleInfo,
	type ThemeSyncContext,
	type ThemeSyncPayload,
	type ThemeSyncTarget
} from './theme-manager.ts';

export {
	HostHooksRunner,
	type HookCommandExecutor,
	type HookExecutionResult,
	type HostHooksRunnerOptions
} from './hooks.ts';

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
