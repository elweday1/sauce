import {
	getEnv
} from './env.ts';
import {
	parseSettingSegments
} from './helpers.ts';
import {
	buildCommandGbnf
} from './command-schema.ts';
import {
	type SemanticAskResult
} from './semantic-settings.ts';
import {
	resolveModuleGraph,
	type ResolvedModuleNode
} from './registry.ts';
import {
	createHostScope
} from './types.ts';
import type { ShellHost } from './index.ts';

export async function start(this: ShellHost): Promise<void> {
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
