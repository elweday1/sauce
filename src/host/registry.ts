/**
 * Layer-1 Unified Opaque Capability Registry & Single-Concept Acyclic Module DAG Resolver.
 *
 * Architectural invariants:
 * - Exactly ONE concept exists: **modules**. Headless service modules are ordinary modules
 *   declaring `provides: '<capability>'` and calling `ctx.provide('<capability>', api)`.
 * - ZERO modules are imported, probed, or instantiated unless reachable from the enabled
 *   root modules via `children(config)`, `requires`, or `enhances`.
 * - Single topological DAG guarantees:
 *     1. Every capability-providing module starts BEFORE every module consuming it.
 *     2. Every child module starts BEFORE its parent container module.
 *     3. ANY circular dependency throws an explicit diagnostic error with the exact cycle path.
 * - Fault isolation: a module that cannot be loaded, or whose required capability cannot be
 *   resolved, is quarantined together with every module that transitively requires it. The
 *   rest of the graph still resolves; quarantined modules are reported in `failedModules`.
 * - Capability ownership: a module may only publish keys declared in its manifest `provides`,
 *   and a key owned by one live module cannot be overwritten by another.
 * - Strict LIFO teardown on `stop()`.
 */

import { getEnabledRootModuleIds, type HostConfig } from './config.ts';
import { logHostWarn } from './env.ts';
import {
	ModuleLoader,
	normalizeCapabilityKey,
	normalizeProvidesList,
	type LoadedModuleResult
} from './module-loader.ts';
import {
	getOptionalCapabilities,
	getRequiredCapabilities,
	type LoadSource,
	type ServiceKey
} from './types.ts';

/** Public summary of a live service capability published by an active module. */
export interface CapabilitySummary {
	readonly key: string;
	readonly moduleId: string;
	readonly source: LoadSource;
}

/** Internal registry record for a live capability binding. */
export interface RegisteredCapabilityEntry<T = unknown> {
	readonly key: string;
	readonly moduleId: string;
	readonly source: LoadSource;
	readonly instance: T;
}

/** Opaque string-keyed service capability registry owned by {@link ShellHost}. */
export class ServiceRegistry {
	private readonly entries = new Map<string, RegisteredCapabilityEntry<any>>();
	private readonly order: string[] = [];

	/**
	 * Binds a live capability implementation published by `moduleId`.
	 * Throws if `declared` (the module's manifest `provides`) does not list the key, or if the key
	 * is currently owned by a different module.
	 */
	provide<T = unknown>(
		rawKey: ServiceKey,
		impl: T,
		meta: { moduleId: string; source?: LoadSource; declared: readonly string[] }
	): void {
		const key = normalizeCapabilityKey(rawKey);
		if (!meta.declared.includes(key)) {
			throw new Error(
				`Module "${meta.moduleId}" cannot provide capability "${key}": it is not declared in its manifest \`provides\`` +
					(meta.declared.length > 0 ? ` (declared: ${meta.declared.join(', ')}).` : ' (declares none).')
			);
		}
		const owner = this.entries.get(key)?.moduleId;
		if (owner !== undefined && owner !== meta.moduleId) {
			throw new Error(
				`Module "${meta.moduleId}" cannot provide capability "${key}": it is already provided by module "${owner}".`
			);
		}
		const idx = this.order.indexOf(key);
		if (idx >= 0) this.order.splice(idx, 1);

		this.entries.set(key, {
			key,
			moduleId: meta.moduleId,
			source: meta.source ?? 'module',
			instance: impl
		});
		this.order.push(key);
	}

	/** Removes a live capability binding if it still matches `expectedInstance` (when given). */
	unprovide<T = unknown>(rawKey: ServiceKey, expectedInstance?: T): void {
		const key = normalizeCapabilityKey(rawKey);
		const cur = this.entries.get(key);
		if (!cur) return;
		if (expectedInstance !== undefined && cur.instance !== expectedInstance) return;
		this.entries.delete(key);
		const idx = this.order.indexOf(key);
		if (idx >= 0) this.order.splice(idx, 1);
	}

	/** Returns `true` if a live service capability is registered for `rawKey`. */
	has(rawKey: ServiceKey): boolean {
		return this.entries.has(normalizeCapabilityKey(rawKey));
	}

	/** Retrieves a required capability implementation or throws a clear diagnostic error. */
	use<T = unknown>(rawKey: ServiceKey): T {
		const key = normalizeCapabilityKey(rawKey);
		const entry = this.entries.get(key);
		if (!entry) {
			throw new Error(`Required capability "${key}" is not available in the host registry.`);
		}
		return entry.instance as T;
	}

	/** Retrieves an optional capability implementation, or `undefined` if absent. */
	useOptional<T = unknown>(rawKey: ServiceKey): T | undefined {
		const entry = this.entries.get(normalizeCapabilityKey(rawKey));
		return entry ? (entry.instance as T) : undefined;
	}

	/** Returns the active module ID currently owning `rawKey`, if any. */
	getOwner(rawKey: ServiceKey): string | undefined {
		return this.entries.get(normalizeCapabilityKey(rawKey))?.moduleId;
	}

	/** Returns summaries of all currently published capabilities in registration order. */
	listCapabilities(): readonly CapabilitySummary[] {
		return this.order
			.map((key) => this.entries.get(key))
			.filter((e): e is RegisteredCapabilityEntry<any> => Boolean(e))
			.map((e) => ({
				key: e.key,
				moduleId: e.moduleId,
				source: e.source
			}));
	}

	/** Clears all bindings (individual module scopes handle teardown in LIFO order). */
	clear(): void {
		this.entries.clear();
		this.order.length = 0;
	}
}

/** Loaded node in the resolved unified acyclic module dependency graph. */
export interface ResolvedModuleNode {
	readonly id: string;
	readonly loaded: LoadedModuleResult<Record<string, unknown>>;
	readonly config: Record<string, unknown>;
	readonly provides: readonly string[];
	readonly children: readonly string[];
	/** Module IDs that this module depends on (children + resolved capability-providing modules). */
	readonly deps: readonly string[];
	readonly isRoot: boolean;
	readonly autoResolved: boolean;
}

/** Module quarantined during graph resolution (it and its dependents are not started). */
export interface QuarantinedModule {
	readonly id: string;
	readonly error: string;
	/** `load-error`: the module itself could not be loaded; `dependency-failed`: a required capability is unavailable. */
	readonly reason: 'load-error' | 'dependency-failed';
}

/** Result of resolving the unified acyclic module graph. */
export interface ResolvedModuleGraph {
	readonly orderedModules: readonly ResolvedModuleNode[];
	readonly moduleMap: ReadonlyMap<string, ResolvedModuleNode>;
	/** Map from normalized capability key -> resolved providing module ID. */
	readonly capabilityOwners: ReadonlyMap<string, string>;
	readonly requiredCapabilities: readonly string[];
	readonly enhancedCapabilities: readonly string[];
	readonly omittedEnhancements: readonly string[];
	/** Modules quarantined during resolution, in discovery order. */
	readonly failedModules: readonly QuarantinedModule[];
}

export interface ResolveModuleGraphOptions {
	config: HostConfig;
	loader: ModuleLoader;
	registry: ServiceRegistry;
	rootModuleIds?: readonly string[];
	bustCacheFor?: ReadonlySet<string>;
	/** Excludes capabilities currently registered by a module being candidate-resolved before stopping it. */
	readonly ignoreCapabilitiesOwnedBy?: string;
	onWarn?: (message: string) => void;
}

/**
 * Resolves the unified acyclic module DAG starting from enabled root modules:
 * 1. Walks root modules and their `children(config)`.
 * 2. Recursively resolves `requires` & `enhances` capabilities to modules declaring `provides`
 *    (preferring explicitly configured modules, then priority-ordered `probe()` auto-resolution).
 * 3. Quarantines modules that fail to load or have an unresolvable required capability, plus every
 *    module that transitively requires a quarantined provider.
 * 4. Runs strict 3-color topological sort; throws an explicit error on any circular dependency.
 */
export async function resolveModuleGraph(
	opts: ResolveModuleGraphOptions
): Promise<ResolvedModuleGraph> {
	const { config, loader, registry } = opts;
	const onWarn = opts.onWarn ?? ((msg) => logHostWarn('shell-host', msg));

	const rootIds = opts.rootModuleIds
		? [...opts.rootModuleIds]
		: getEnabledRootModuleIds(config);
	const rootSet = new Set(rootIds);

	const disabledModules = new Set<string>();
	for (const [id, entry] of Object.entries(config.modules)) {
		if (entry && entry.enabled === false) {
			disabledModules.add(id);
		}
	}
	const disabledCapabilities = new Set<string>(
		(config.disabledCapabilities ?? []).map((c) => normalizeCapabilityKey(c))
	);

	interface WorkingNode {
		id: string;
		loaded: LoadedModuleResult<Record<string, unknown>>;
		config: Record<string, unknown>;
		provides: string[];
		children: string[];
		depIds: Set<string>;
		isRoot: boolean;
		autoResolved: boolean;
		/** Resolved owner module per required capability (for failure propagation). */
		requiredOwners: Map<string, string>;
	}

	const working = new Map<string, WorkingNode>();
	const capabilityOwners = new Map<string, string>();
	const requiredSet = new Set<string>();
	const enhancedSet = new Set<string>();
	const omittedEnhancements = new Set<string>();
	const failed = new Map<string, QuarantinedModule>();
	const quarantine = (id: string, reason: QuarantinedModule['reason'], error: string): void => {
		if (!failed.has(id)) failed.set(id, { id, reason, error });
	};

	// Seed already-bound capabilities from live registry (important for incremental enableModule/reloadModule)
	for (const cap of registry.listCapabilities()) {
		if (cap.moduleId === opts.ignoreCapabilitiesOwnedBy) continue;
		capabilityOwners.set(cap.key, cap.moduleId);
	}

	const inFlightNodes = new Map<string, Promise<WorkingNode | null>>();
	const inFlightCapProbes = new Map<
		string,
		Promise<{ owner: string | null; attemptReasons: string[] }>
	>();
	const inFlightCapLoads = new Map<string, Promise<LoadedModuleResult<Record<string, unknown>>>>();

	const loadCandidateOnce = (
		candidateId: string,
		explicitFrom?: string
	): Promise<LoadedModuleResult<Record<string, unknown>>> => {
		const cacheKey = `${candidateId}\0${explicitFrom ?? ''}`;
		const existing = inFlightCapLoads.get(cacheKey);
		if (existing) return existing;
		const cfgEntry = config.modules[candidateId];
		const promise = loader
			.loadModule<Record<string, unknown>>(candidateId, {
				from: explicitFrom ?? cfgEntry?.from,
				bustCache: opts.bustCacheFor?.has(candidateId)
			})
			.finally(() => {
				inFlightCapLoads.delete(cacheKey);
			});
		inFlightCapLoads.set(cacheKey, promise);
		return promise;
	};

	const loadAndRegisterNode = async (
		id: string,
		isRoot: boolean,
		autoResolved: boolean
	): Promise<WorkingNode | null> => {
		const existing = working.get(id);
		if (existing) {
			if (isRoot && !existing.isRoot) {
				existing.isRoot = true;
				for (const cap of existing.provides) {
					capabilityOwners.set(cap, id);
				}
			}
			return existing;
		}
		if (failed.has(id)) return null;

		const pending = inFlightNodes.get(id);
		if (pending) {
			const node = await pending;
			if (node && isRoot && !node.isRoot) {
				node.isRoot = true;
				for (const cap of node.provides) {
					capabilityOwners.set(cap, id);
				}
			}
			return node;
		}

		const promise = (async (): Promise<WorkingNode | null> => {
			const cfgEntry = config.modules[id];
			if (!isRoot && cfgEntry && cfgEntry.enabled === false) {
				return null;
			}

			let loaded: LoadedModuleResult<Record<string, unknown>>;
			try {
				loaded = await loader.loadModule<Record<string, unknown>>(id, {
					from: cfgEntry?.from,
					bustCache: opts.bustCacheFor?.has(id)
				});
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				onWarn(`Module "${id}" could not be loaded: ${msg}`);
				quarantine(id, 'load-error', msg);
				return null;
			}

			const provides = normalizeProvidesList(loaded.def.provides);
			const moduleConfig: Record<string, unknown> = { ...(cfgEntry?.options ?? {}) };
			const node: WorkingNode = {
				id,
				loaded,
				config: moduleConfig,
				provides,
				children: [],
				depIds: new Set<string>(),
				isRoot,
				autoResolved,
				requiredOwners: new Map()
			};
			working.set(id, node);

			for (const cap of provides) {
				if (!capabilityOwners.has(cap) || isRoot) {
					capabilityOwners.set(cap, id);
				}
			}

			// Expand children(config) concurrently while preserving declaration order
			const rawChildren = loaded.def.children ? loaded.def.children(moduleConfig) : [];
			const childIds: string[] = [];
			for (const rawChild of rawChildren) {
				const childId = typeof rawChild === 'string' ? rawChild.trim() : '';
				if (childId && childId !== id) childIds.push(childId);
			}
			const childResults = await Promise.all(
				childIds.map(async (childId) => ({
					childId,
					childNode: await loadAndRegisterNode(childId, rootSet.has(childId), false)
				}))
			);
			for (const { childId, childNode } of childResults) {
				if (childNode) {
					if (!node.children.includes(childId)) node.children.push(childId);
					node.depIds.add(childId);
				}
			}

			return node;
		})().finally(() => {
			inFlightNodes.delete(id);
		});

		inFlightNodes.set(id, promise);
		return promise;
	};

	const probeCapabilityOwner = (
		cap: string
	): Promise<{ owner: string | null; attemptReasons: string[] }> => {
		const existingProbe = inFlightCapProbes.get(cap);
		if (existingProbe) return existingProbe;

		const promise = (async (): Promise<{ owner: string | null; attemptReasons: string[] }> => {
			const existingOwner = capabilityOwners.get(cap);
			if (existingOwner) {
				return { owner: existingOwner, attemptReasons: [] };
			}

			// Check explicitly configured enabled modules first (e.g., user pinned `wayland-generic` or custom `from="..."`)
			const attemptReasons: string[] = [];
			const triedIds = new Set<string>();

			const tryCandidate = async (
				candidateId: string,
				explicitFrom?: string
			): Promise<string | null> => {
				if (triedIds.has(candidateId)) return null;
				triedIds.add(candidateId);
				if (disabledModules.has(candidateId)) {
					attemptReasons.push(`${candidateId}: disabled in config`);
					return null;
				}
				const alreadyWorking = working.get(candidateId);
				if (alreadyWorking) {
					return alreadyWorking.provides.includes(cap) ? candidateId : null;
				}
				const pendingNode = inFlightNodes.get(candidateId);
				if (pendingNode) {
					const resolved = await pendingNode;
					return resolved && resolved.provides.includes(cap) ? candidateId : null;
				}
				try {
					const cfgEntry = config.modules[candidateId];
					const loaded = await loadCandidateOnce(candidateId, explicitFrom);
					const provides = normalizeProvidesList(loaded.def.provides);
					if (!provides.includes(cap)) {
						return null;
					}
					if (loaded.def.probe) {
						const ok = await loaded.def.probe();
						if (!ok) {
							attemptReasons.push(`${candidateId}: probe()=false`);
							return null;
						}
					}
					if (!working.has(candidateId)) {
						const node: WorkingNode = {
							id: candidateId,
							loaded,
							config: { ...(cfgEntry?.options ?? {}) },
							provides,
							children: [],
							depIds: new Set<string>(),
							isRoot: rootSet.has(candidateId),
							autoResolved: !rootSet.has(candidateId),
							requiredOwners: new Map()
						};
						working.set(candidateId, node);
					}
					for (const p of provides) {
						if (!capabilityOwners.has(p) || rootSet.has(candidateId)) {
							capabilityOwners.set(p, candidateId);
						}
					}
					return candidateId;
				} catch (err) {
					const reason = err instanceof Error ? err.message : String(err);
					attemptReasons.push(`${candidateId}: ${reason}`);
					return null;
				}
			};

			// Priority A: Enabled user-configured modules declaring this capability
			for (const [modId, entry] of Object.entries(config.modules)) {
				if (!entry?.enabled) continue;
				const knownProvides = loader.getProvides(modId);
				if (knownProvides.includes(cap) || entry.from) {
					const matched = await tryCandidate(modId, entry.from);
					if (matched) return { owner: matched, attemptReasons };
				}
			}

			// Priority B: Priority-ordered auto-probing across built-in & user catalog
			const candidates = loader.getCapabilityCandidates(cap);
			for (const candidate of candidates) {
				const matched = await tryCandidate(candidate.id);
				if (matched) return { owner: matched, attemptReasons };
			}

			return { owner: null, attemptReasons };
		})().finally(() => {
			inFlightCapProbes.delete(cap);
		});

		inFlightCapProbes.set(cap, promise);
		return promise;
	};

	const resolveCapabilityFor = async (
		capKey: string,
		consumerId: string,
		isRequired: boolean
	): Promise<string | null> => {
		const cap = normalizeCapabilityKey(capKey);
		if (isRequired) requiredSet.add(cap);
		else enhancedSet.add(cap);

		if (disabledCapabilities.has(cap)) {
			if (isRequired) {
				throw new Error(
					`Capability "${cap}" is disabled in config, but is required by module "${consumerId}".`
				);
			}
			omittedEnhancements.add(cap);
			return null;
		}

		// 1. Already owned by an active/loaded module
		const existingOwner = capabilityOwners.get(cap);
		if (existingOwner) {
			return existingOwner;
		}

		// 2. Deduplicated Priority A + Priority B capability resolution
		const { owner, attemptReasons } = await probeCapabilityOwner(cap);
		if (owner) {
			return owner;
		}

		if (isRequired) {
			const details =
				attemptReasons.length > 0
					? ` Tried: ${attemptReasons.join('; ')}.`
					: ' No built-in or user module declares `provides` for this capability.';
			throw new Error(
				`Required capability "${cap}" (needed by module "${consumerId}") could not be resolved.${details}`
			);
		}
		omittedEnhancements.add(cap);
		return null;
	};

	// Phase 1: Load all explicitly enabled root modules and their children concurrently
	await Promise.all(rootIds.map((rootId) => loadAndRegisterNode(rootId, true, false)));

	// Phase 2: Fixed-point expansion of `requires` and `enhances` across the full transitive graph (parallel per wave)
	const expandedDepsFor = new Set<string>();
	while (true) {
		const pending = [...working.values()].filter((n) => !expandedDepsFor.has(n.id));
		if (pending.length === 0) break;

		for (const node of pending) {
			expandedDepsFor.add(node.id);
		}

		await Promise.all(
			pending.map(async (node) => {
				const reqCaps = getRequiredCapabilities(node.loaded.def);
				const reqResults = await Promise.all(
					reqCaps.map(async (rawCap) => {
						try {
							const ownerId = await resolveCapabilityFor(rawCap, node.id, true);
							return { rawCap, ownerId, err: null as unknown };
						} catch (err) {
							return { rawCap, ownerId: null, err };
						}
					})
				);
				for (const res of reqResults) {
					if (res.err) {
						const msg = res.err instanceof Error ? res.err.message : String(res.err);
						onWarn(msg);
						quarantine(node.id, 'dependency-failed', msg);
						return;
					}
					if (res.ownerId) {
						node.requiredOwners.set(normalizeCapabilityKey(res.rawCap), res.ownerId);
						if (res.ownerId !== node.id && working.has(res.ownerId)) {
							node.depIds.add(res.ownerId);
						}
					}
				}

				const optCaps = getOptionalCapabilities(node.loaded.def);
				const optResults = await Promise.all(
					optCaps.map((rawCap) => resolveCapabilityFor(rawCap, node.id, false))
				);
				for (const ownerId of optResults) {
					if (ownerId && ownerId !== node.id && working.has(ownerId)) {
						node.depIds.add(ownerId);
					}
				}
			})
		);
	}

	// Phase 2b: Propagate quarantine to every module requiring a capability owned by a quarantined module
	let propagated = true;
	while (propagated) {
		propagated = false;
		for (const node of working.values()) {
			if (failed.has(node.id)) continue;
			for (const [cap, ownerId] of node.requiredOwners) {
				const ownerFailure = failed.get(ownerId);
				if (!ownerFailure) continue;
				quarantine(
					node.id,
					'dependency-failed',
					`Required capability "${cap}" (needed by module "${node.id}") is unavailable: provider "${ownerId}" failed (${ownerFailure.error}).`
				);
				propagated = true;
				break;
			}
		}
	}
	for (const id of failed.keys()) working.delete(id);

	// Drop the rest of each quarantined subtree: nodes no longer reachable from a surviving root
	const reachable = new Set<string>();
	const visit = (id: string): void => {
		if (reachable.has(id)) return;
		const node = working.get(id);
		if (!node) return;
		reachable.add(id);
		for (const depId of node.depIds) visit(depId);
	};
	for (const node of working.values()) {
		if (node.isRoot) visit(node.id);
	}
	const dropped = new Set<string>(failed.keys());
	for (const id of [...working.keys()]) {
		if (!reachable.has(id)) {
			working.delete(id);
			dropped.add(id);
		}
	}
	for (const [cap, ownerId] of [...capabilityOwners]) {
		if (dropped.has(ownerId)) {
			capabilityOwners.delete(cap);
			if (enhancedSet.has(cap)) omittedEnhancements.add(cap);
		}
	}
	for (const node of working.values()) {
		for (const depId of [...node.depIds]) {
			if (failed.has(depId)) node.depIds.delete(depId);
		}
		node.children = node.children.filter((childId) => !failed.has(childId));
	}

	// Phase 3: Strict 3-color topological sort with explicit cycle detection
	const WHITE = 0;
	const GRAY = 1;
	const BLACK = 2;
	const color = new Map<string, number>();
	const stack: string[] = [];
	const orderedIds: string[] = [];

	const dfs = (id: string): void => {
		color.set(id, GRAY);
		stack.push(id);
		const node = working.get(id)!;
		for (const depId of node.depIds) {
			if (!working.has(depId)) continue;
			const state = color.get(depId) ?? WHITE;
			if (state === GRAY) {
				const cycleStart = stack.indexOf(depId);
				const cyclePath = [...stack.slice(cycleStart), depId].join(' -> ');
				throw new Error(
					`Circular module dependency detected: ${cyclePath}. ` +
						'Split the shared capability into a separate headless module.'
				);
			}
			if (state === WHITE) {
				dfs(depId);
			}
		}
		stack.pop();
		color.set(id, BLACK);
		orderedIds.push(id);
	};

	for (const id of working.keys()) {
		if ((color.get(id) ?? WHITE) === WHITE) {
			dfs(id);
		}
	}

	const moduleMap = new Map<string, ResolvedModuleNode>();
	const orderedModules: ResolvedModuleNode[] = [];
	for (const id of orderedIds) {
		const w = working.get(id)!;
		const resolved: ResolvedModuleNode = {
			id: w.id,
			loaded: w.loaded,
			config: w.config,
			provides: [...w.provides],
			children: [...w.children],
			deps: [...w.depIds],
			isRoot: w.isRoot,
			autoResolved: w.autoResolved
		};
		moduleMap.set(id, resolved);
		orderedModules.push(resolved);
	}

	return {
		orderedModules,
		moduleMap,
		capabilityOwners,
		requiredCapabilities: [...requiredSet],
		enhancedCapabilities: [...enhancedSet],
		omittedEnhancements: [...omittedEnhancements],
		failedModules: [...failed.values()]
	};
}
