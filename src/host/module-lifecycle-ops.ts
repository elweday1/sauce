import {
	cloneHostConfig,
	getEnabledRootModuleIds,
	type HostConfig
} from './config.ts';
import {
	normalizeCapabilityKey
} from './module-loader.ts';
import {
	stableFingerprint
} from './helpers.ts';
import {
	resolveModuleGraph
} from './registry.ts';
import {
	getOptionalCapabilities,
	getRequiredCapabilities,
	type ActiveModuleHandle
} from './types.ts';
import type { ShellHost } from './index.ts';

export async function quarantineModule(
	this: ShellHost,
	id: string,
	err: unknown,
	phase: 'render' | 'event' | 'ipc' | 'runtime' = 'runtime',
	faultCount = 1
): Promise<boolean> {
	const msg = err instanceof Error ? err.message : String(err ?? 'Unknown runtime error');
	const dependents: string[] = [];

	const quarantined = await this.withModuleLock(id, async () => {
		if (!this.activeModules.has(id) || this.quarantiningModules.has(id)) {
			return false;
		}
		if (this.protectedModules.has(id)) {
			this.onError(
				`Protected module "${id}" faulted during ${phase} (kept active for security): ${msg}`,
				err
			);
			this.emit('host:module-failed', { id, error: `[${phase}] ${msg}` });
			return false;
		}

		// Snapshot capability dependents before stopping `id` (stopping unregisters its capabilities).
		for (const other of this.activeModules.values()) {
			if (other.id === id || this.quarantiningModules.has(other.id)) continue;
			const dependsOnId =
				other.resolvedNode.deps.includes(id) ||
				getRequiredCapabilities(other.handle.def).some(
					(cap) => this.registry.getOwner(normalizeCapabilityKey(cap)) === id
				);
			if (dependsOnId) {
				dependents.push(other.id);
			}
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
	});

	if (!quarantined) return false;

	// Cascade quarantine to active capability dependents outside `id`'s lock to avoid lock cycles.
	for (const depId of dependents) {
		if (this.quarantiningModules.has(depId) || !this.activeModules.has(depId)) continue;
		await this.quarantineModule(
			depId,
			new Error(`Required dependency "${id}" was quarantined (${phase}): ${msg}`),
			'runtime',
			1
		);
	}
	return true;
}

export async function sweepOrphanedModules(this: ShellHost): Promise<void> {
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

async function reloadModuleUnlocked(host: ShellHost, id: string): Promise<ActiveModuleHandle> {
	if (host.protectedModules.has(id)) {
		throw new Error(`Security policy forbids reloading protected module "${id}".`);
	}
	const prevRecord = host.activeModules.get(id);
	const wasActive = Boolean(prevRecord);
	const wasDormant = host.dormantModules.has(id);
	const cfgEntry = host._config.modules[id];
	if (!wasActive && !wasDormant && !cfgEntry) {
		throw new Error(`Cannot reload unknown module "${id}": it is not active or configured.`);
	}
	host.clearDehydrationTimer(id);
	const prevDormant = host.disarmDormantModule(id);

	const prevIdx = host.activeOrder.indexOf(id);

	// Phase 1: Candidate resolution & compilation BEFORE stopping the live module so
	// mid-edit syntax errors, bad manifests, or broken dependencies keep the running
	// module instance intact.
	const graph = await resolveModuleGraph({
		config: host._config,
		loader: host.loader,
		registry: host.registry,
		rootModuleIds: [id],
		bustCacheFor: new Set([id]),
		ignoreCapabilitiesOwnedBy: wasActive ? id : undefined,
		onWarn: host.onWarn
	});
	const nonTargetFailures = graph.failedModules.filter((f) => f.id !== id);
	if (nonTargetFailures.length > 0) {
		host.recordQuarantined(nonTargetFailures);
	}
	const targetFailure = graph.failedModules.find((f) => f.id === id);
	if (targetFailure) {
		if (!wasActive) {
			if (prevDormant && host._running) {
				host.armDormantModule(id, prevDormant.activation);
			}
			host.recordQuarantined([targetFailure]);
		}
		throw new Error(targetFailure.error);
	}

	// Phase 2: Stop previous live instance and activate new graph with automatic rollback
	// if runtime `start()` / `ipc()` / `style()` throws.
	if (wasActive) {
		await host.stopSingleModule(id);
	}

	const newlyStartedDepIds: string[] = [];
	try {
		for (const node of graph.orderedModules) {
			if (node.id === id) {
				await host.startResolvedModule(
					node,
					prevIdx >= 0 ? Math.min(prevIdx, host.activeOrder.length) : undefined
				);
			} else if (!host.activeModules.has(node.id)) {
				await host.startResolvedModule(node);
				newlyStartedDepIds.push(node.id);
			}
			host.failedModules.delete(node.id);
		}
	} catch (err) {
		for (let i = newlyStartedDepIds.length - 1; i >= 0; i--) {
			await host.stopSingleModule(newlyStartedDepIds[i]!).catch(() => {});
		}
		if (host.activeModules.has(id)) {
			await host.stopSingleModule(id).catch(() => {});
		}
		if (wasActive && prevRecord) {
			const errMsg = err instanceof Error ? err.message : String(err);
			try {
				await host.startResolvedModule(
					prevRecord.resolvedNode,
					prevIdx >= 0 ? Math.min(prevIdx, host.activeOrder.length) : undefined
				);
				await host.sweepOrphanedModules();
				host.onWarn(
					`Module "${id}" reload failed (${errMsg}); rolled back to previous working instance.`
				);
				host.emit('host:module-reloaded', { id, moduleId: id });
			} catch (rollbackErr) {
				const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
				host.storeFailure(id, 'start-error', `${errMsg} (rollback failed: ${rbMsg})`);
			}
		}
		throw err;
	}

	await host.sweepOrphanedModules();
	const handle = host.activeModules.get(id)?.handle;
	if (!handle) {
		throw new Error(`Module "${id}" did not activate after reloadModule().`);
	}
	host.failedModules.delete(id);
	host.emit('host:module-reloaded', { id, moduleId: id });
	return handle;
}

export async function reloadModule(this: ShellHost, id: string): Promise<ActiveModuleHandle> {
	return this.withModuleLock(id, () => reloadModuleUnlocked(this, id));
}

export async function enableModule(
	this: ShellHost,
	id: string,
	options?: Record<string, unknown>
): Promise<ActiveModuleHandle> {
	return this.withModuleLock(id, async () => {
		const prev = this._config.modules[id];
		this._config.modules[id] = {
			enabled: true,
			...(prev?.from ? { from: prev.from } : {}),
			options: { ...(prev?.options ?? {}), ...(options ?? {}) }
		};

		if (this.activeModules.has(id)) {
			if (options && Object.keys(options).length > 0) {
				return reloadModuleUnlocked(this, id);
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
	});
}

export async function disableModule(this: ShellHost, id: string): Promise<void> {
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

export async function applyConfig(this: ShellHost, newConfig: HostConfig): Promise<void> {
	return this.withModuleLock('__host:config__', async () => {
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
		if (!this._running) return;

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
				await this.withModuleLock(activeId, () => this.stopSingleModule(activeId));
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
			await this.withModuleLock(node.id, async () => {
				if (!this._running) return;
				const existing = this.activeModules.get(node.id);
				const nextFp = stableFingerprint(node.config);
				const nextFrom = this._config.modules[node.id]?.from;
				const needsStart = !existing;
				const needsReload = Boolean(
					existing && (existing.configFingerprint !== nextFp || existing.fromPath !== nextFrom)
				);

				if (!needsStart && !needsReload) {
					return;
				}

				if (needsReload && this.protectedModules.has(node.id)) {
					this.onWarn(`Deferring config reload of protected module "${node.id}".`);
					return;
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
					return;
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
			});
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
	});
}

export async function stopSingleModule(this: ShellHost, id: string): Promise<void> {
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
		this.loader.unregisterModuleComponentCss?.(id);
		this.ipc.unregisterTarget(id);
	}
}
