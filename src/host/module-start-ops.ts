import {
	extractParamHint
} from './ipc-router.ts';
import { expandTilde, getHostGI } from './env.ts';
import {
	resolveModuleWorkerEntry
} from './worker-host.ts';
import {
	normalizeCapabilityKey
} from './module-loader.ts';
import {
	isPromiseLike,
	stableFingerprint,
	withTimeout
} from './helpers.ts';
import {
	EMIT_WITH_THREAD,
	EventHandleImpl,
	RESERVED_EMITTER_KEYS,
	type InternalEventEmitter
} from './event-handle.ts';
import {
	type InternalActiveModule
} from './internal-types.ts';
import {
	type ResolvedModuleNode
} from './registry.ts';
import {
	createHostScope,
	type ActiveModuleHandle,
	type EventEmitter,
	type EventEmitterContext,
	type EventHandle,
	type EventListener,
	type EventSubscribeOptions,
	type RegisteredTopicEntry,
	type IpcActionMetaMap,
	type IpcHandlerMap,
	type ModuleContext,
	type ServiceKey
} from './types.ts';
import type { ShellHost } from './index.ts';

export async function startResolvedModule(
	this: ShellHost,
	node: ResolvedModuleNode,
	insertAtIndex?: number
): Promise<ActiveModuleHandle> {
	const existing = this.activeModules.get(node.id);
	if (existing) return existing.handle;

	const { def, source, path: loadedPath } = node.loaded;
	const moduleDir =
		typeof loadedPath === 'string' && loadedPath.includes('/')
			? loadedPath.slice(0, loadedPath.lastIndexOf('/'))
			: undefined;
	const modScope = createHostScope((err) =>
		this.onError(`Module "${node.id}" cleanup error`, err)
	);
	const pendingAsyncCleanups: Promise<void>[] = [];
	const eventHandlers = new Map<string, Set<EventListener<any>>>();
	const deliveredEvents = new WeakSet<EventHandle<any>>();
	this.surfaceActiveState.delete(node.id);

	const ctx: ModuleContext<Record<string, unknown>> = {
		id: node.id,
		...(moduleDir ? { moduleDir } : {}),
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
		every: (interval: number | string, fn: () => void | Promise<void>) => {
			const parseMs = (raw: number | string): number => {
				if (typeof raw === 'number') return Number.isFinite(raw) ? Math.max(100, raw) : 0;
				const m = String(raw).trim().match(/^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/i);
				if (!m) return 0;
				const n = Number(m[1]);
				const unit = (m[2] ?? 'ms').toLowerCase();
				const mult = unit === 'h' ? 3_600_000 : unit === 'm' ? 60_000 : unit === 's' ? 1_000 : 1;
				return Math.max(100, Math.round(n * mult));
			};
			const ms = parseMs(interval);
			if (ms <= 0) return () => {};
			let timer: ReturnType<typeof setInterval> | null = null;
			let paused = false;
			let disposed = false;
			const startTimer = () => {
				if (disposed || paused || timer !== null) return;
				// sauce-lint-allow core/no-raw-js-timers: ctx.schedule() interval cleared on pause/dispose and registered in modScope
				timer = setInterval(() => {
					if (disposed || paused) return;
					try {
						const res = fn();
						if (isPromiseLike(res)) {
							void res.catch((err) => this.recordModuleFault(node.id, err, 'event', false));
						}
					} catch (err) {
						this.recordModuleFault(node.id, err, 'event', false);
					}
				}, ms);
			};
			const stopTimer = () => {
				if (timer !== null) {
					clearInterval(timer);
					timer = null;
				}
			};
			const offLock = ctx.on('session:locked', () => {
				paused = true;
				stopTimer();
			});
			const offUnlock = ctx.on('session:unlocked', () => {
				paused = false;
				startTimer();
			});
			const offSuspend = ctx.on('suspend', () => {
				paused = true;
				stopTimer();
			});
			const offResume = ctx.on('resume', () => {
				paused = false;
				startTimer();
			});
			startTimer();
			const dispose = () => {
				if (disposed) return;
				disposed = true;
				stopTimer();
				offLock();
				offUnlock();
				offSuspend();
				offResume();
			};
			modScope.add(dispose);
			return dispose;
		},
		watch: (
			targetPath: string,
			fn: (ev: { path: string; kind: string }) => void,
			opts?: { debounceMs?: number }
		) => {
			const Gio = getHostGI('Gio', '2.0');
			if (!Gio?.File?.new_for_path) return () => {};
			const resolved = expandTilde(targetPath);
			const debounceMs = Math.max(0, opts?.debounceMs ?? 150);
			let monitor: any = null;
			let signalId = 0;
			let debounceTimer: ReturnType<typeof setTimeout> | null = null;
			let disposed = false;
			try {
				const file = Gio.File.new_for_path(resolved);
				monitor = file.monitor(Gio.FileMonitorFlags?.NONE ?? 0, null);
				signalId = monitor.connect('changed', (_m: any, f: any, _other: any, evType: number) => {
					if (disposed) return;
					const pathStr = f?.get_path?.() ?? resolved;
					const kind =
						evType === Gio.FileMonitorEvent?.CREATED
							? 'created'
							: evType === Gio.FileMonitorEvent?.DELETED
								? 'deleted'
								: 'changed';
					const run = () => {
						if (disposed) return;
						try {
							fn({ path: String(pathStr), kind });
						} catch (err) {
							this.recordModuleFault(node.id, err, 'event', false);
						}
					};
					if (debounceMs > 0) {
						if (debounceTimer !== null) clearTimeout(debounceTimer);
						// sauce-lint-allow core/no-raw-js-timers: ctx.watch() debounce timer cleared in dispose() and registered in modScope
						debounceTimer = setTimeout(() => {
							debounceTimer = null;
							run();
						}, debounceMs);
					} else {
						run();
					}
				});
			} catch {
				return () => {};
			}
			const dispose = () => {
				if (disposed) return;
				disposed = true;
				if (debounceTimer !== null) {
					clearTimeout(debounceTimer);
					debounceTimer = null;
				}
				try {
					if (monitor && signalId) monitor.disconnect(signalId);
					monitor?.cancel?.();
				} catch {
					// ignore
				}
				monitor = null;
			};
			modScope.add(dispose);
			return dispose;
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
							pendingAsyncCleanups.push(
								this.workerHost.unloadModule(node.id).catch((err) => {
									this.onError(`Worker unload error in module "${node.id}"`, err);
								})
							);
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
		this.loader.unregisterModuleComponentCss?.(node.id);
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
