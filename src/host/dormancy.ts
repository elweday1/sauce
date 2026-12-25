import {
	getEnabledRootModuleIds,
	type HostConfig
} from './config.ts';
import {
	expandTilde,
	fileExistsSync,
	getUserConfigDir,
	normalizePosixPath
} from './env.ts';
import {
	normalizeCapabilityKey
} from './module-loader.ts';
import {
	type DormantModuleRecord,
	type InternalActiveModule
} from './internal-types.ts';
import {
	resolveModuleGraph
} from './registry.ts';
import {
	getOptionalCapabilities,
	getRequiredCapabilities,
	type ActiveModuleHandle,
	type EventHandle,
	type ModuleActivationSpec
} from './types.ts';
import type { ShellHost } from './index.ts';

export function resolveActivationSentinelPath(
	this: ShellHost,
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

export function shouldBootDormantForConfig(
	this: ShellHost,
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

export function resolveBootPartitions(
	this: ShellHost,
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

export function hasActiveDependent(this: ShellHost, id: string): boolean {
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

export function armDormantModule(this: ShellHost, id: string, activation: ModuleActivationSpec): void {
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
			if (record.pendingEvents.length >= 64) {
				record.pendingEvents.shift();
			}
			record.pendingEvents.push({ topic, data, ev });
			void this.hydrateModule(id, topic, 'event-trigger').catch((err) => {
				this.onError(`On-demand hydration failed for "${id}" on "${topic}"`, err);
			});
		});
		record.cleanups.push(unsub);
	}
	this.dormantModules.set(id, record);
}

export function disarmDormantModule(this: ShellHost, id: string): DormantModuleRecord | undefined {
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

export async function hydrateModule(
	this: ShellHost,
	id: string,
	trigger?: string,
	reason = 'manual'
): Promise<ActiveModuleHandle> {
	if (!this._running) {
		throw new Error(`Cannot hydrate module "${id}" while host is stopped.`);
	}
	return this.withModuleLock(id, async () => {
		if (!this._running) {
			throw new Error(`Cannot hydrate module "${id}" while host is stopped.`);
		}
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
		if (!this._running) {
			throw new Error(`Cannot hydrate module "${id}" while host is stopped.`);
		}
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

export function replayDormantEvents(
	this: ShellHost,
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

export async function dehydrateModule(
	this: ShellHost,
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
