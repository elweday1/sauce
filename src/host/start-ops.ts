import {
	fileExistsSync,
	getEnv,
	getHostGI,
	logHostInfo,
	readTextFileSync,
	writeTextFileAsync
} from './env.ts';
import {
	parseSettingSegments
} from './helpers.ts';
import {
	buildCommandGbnf,
	filterUnifiedSchema,
	formatCompactSchemaText
} from './command-schema.ts';
import { suggestClosest } from './ipc-router.ts';
import {
	type SemanticAskResult
} from './semantic-settings.ts';
import {
	resolveModuleGraph,
	type ResolvedModuleNode
} from './registry.ts';
import { createHostScope, type ModuleRole } from './types.ts';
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
				// sauce-lint-allow core/no-raw-js-timers: one-shot 0ms boot-wave macrotask yield
				await new Promise<void>((r) => setTimeout(r, 0));
			}
		}

		if (profBoot) {
			slowStarts.sort((a, b) => b.ms - a.ms);
			logHostInfo(
				'shell:profile',
				`ShellHost.start() ${Math.round(performance.now() - tBoot0)}ms (${waves.length} waves); slowest modules:`,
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
			status: (format = '') => {
				const st = this.status();
				if (format.trim().toLowerCase() !== 'text') return st;
				const upSec = Math.floor(st.uptimeMs / 1000);
				const upStr =
					upSec >= 3600
						? `${Math.floor(upSec / 3600)}h ${Math.floor((upSec % 3600) / 60)}m`
						: upSec >= 60
							? `${Math.floor(upSec / 60)}m ${upSec % 60}s`
							: `${upSec}s`;
				const dormantStr =
					st.dormantModules.length > 0 ? ` [${st.dormantModules.join(', ')}]` : '';
				const failedIds = this.getFailedModules().map((f) => f.id);
				const failedStr = failedIds.length > 0 ? ` [${failedIds.join(', ')}]` : '';
				const w = st.worker;
				const workerLine = w.running
					? `worker:  running (pid ${w.pid ?? '?'}, ${w.runtime ?? 'node'}, ${w.loadedModules?.length ?? 0} modules, ${w.crashCount ?? 0} crashes)`
					: `worker:  stopped (${w.crashCount ?? 0} crashes)`;
				return [
					`sauce:   ${st.running ? 'running' : 'stopped'} · mode=${st.mode} · uptime=${upStr}`,
					`modules: ${st.moduleCount} active · ${st.dormantModules.length} dormant${dormantStr} · ${st.failedModuleCount} failed${failedStr} · ${st.capabilityCount} capabilities`,
					workerLine,
					"tips:    'sauce find' (map) | 'sauce module list' | 'sauce check' | 'sauce status --json'"
				].join('\n');
			},
			modules: (format = '') => {
				const rawTokens = format.trim().toLowerCase().split(/\s+/).filter(Boolean);
				const wantsText = rawTokens.includes('text');
				const wantsAll = rawTokens.includes('all') || rawTokens.includes('--all');
				const roleFilter = (['feature', 'service', 'style', 'script'] as const).find(
					(r) => rawTokens.includes(r) || rawTokens.includes(`--role=${r}`)
				) as ModuleRole | undefined;
				// A module with no declared role is invalid: never default it to a role and never hide it
				// behind a filter — always surface it so it gets fixed.
				const matchesRole = (role: ModuleRole | undefined): boolean => {
					if (role === undefined) return true;
					if (roleFilter) return role === roleFilter;
					if (wantsAll) return true;
					return role === 'feature' || role === 'service';
				};
				const active = this.getActiveModules();
				if (!wantsText) {
					return active
						.map((m) => {
							const manifest = this.loader.getManifest(m.id);
							const role = (manifest ?? m.def).role;
							const runtime = manifest?.runtime ?? m.def.runtime ?? 'ui';
							return {
								id: m.id,
								role: role ?? null,
								...(role === undefined ? { issues: ['manifest is missing required "role"'] } : {}),
								runtime,
								provides: m.provides,
								meta: m.def.meta ?? null,
								children: m.children,
								surfaces: Object.keys(m.surfaces)
							};
						})
						.filter((m) => matchesRole(m.role ?? undefined));
				}
				const rows: Array<{
					id: string;
					state: string;
					provides: string;
					description: string;
				}> = [];
				for (const m of active) {
					const manifest = this.loader.getManifest(m.id);
					const role = (manifest ?? m.def).role;
					if (!matchesRole(role)) continue;
					rows.push({
						id: m.id,
						state: role === undefined ? '[no-role]' : '[active]',
						provides: m.provides.join(', '),
						description: m.def.meta?.description ?? ''
					});
				}
				for (const id of this.getDormantModules()) {
					const manifest = this.loader.getManifest(id);
					if (manifest && !matchesRole(manifest.role)) continue;
					rows.push({
						id,
						state: '[dormant]',
						provides: this.loader.getProvides(id).join(', '),
						description: manifest?.meta?.description ?? ''
					});
				}
				for (const f of this.getFailedModules()) {
					const manifest = this.loader.getManifest(f.id);
					if (manifest && !matchesRole(manifest.role)) continue;
					rows.push({
						id: f.id,
						state: '[failed]',
						provides: this.loader.getProvides(f.id).join(', '),
						description: f.error
					});
				}
				rows.sort((a, b) => a.id.localeCompare(b.id));
				const maxId = Math.max(14, ...rows.map((r) => r.id.length));
				const maxProv = Math.min(24, Math.max(8, ...rows.map((r) => r.provides.length)));
				const lines = [
					`Modules (${active.length} active, ${this.dormantModules.size} dormant, ${this.failedModules.size} failed):`
				];
				for (const r of rows) {
					const prov = r.provides.length > maxProv ? `${r.provides.slice(0, maxProv - 3)}...` : r.provides;
					const tail = r.description ? `  ${r.description}` : '';
					lines.push(
						`  ${r.id.padEnd(maxId + 2)}${r.state.padEnd(11)}${prov.padEnd(maxProv + 2)}${tail}`
					);
				}
				lines.push('', "Tip: sauce describe <id> | sauce module reload <id> | sauce module list --json");
				return lines.join('\n');
			},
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
			fork: async (id) => {
				const cleanId = id.trim();
				if (!cleanId || cleanId.includes('/') || cleanId.includes('..')) {
					throw new Error(`Invalid module id "${id}".`);
				}
				const sourceDir = this.loader.getModuleDir(cleanId);
				if (!sourceDir) {
					throw new Error(`Module "${cleanId}" has no drop-in directory to fork.`);
				}
				const targetRoot = this.loader.getUserModulesDir();
				const targetDir = `${targetRoot}/${cleanId}`;
				if (sourceDir === targetDir) {
					return { forked: false, alreadyForked: true, id: cleanId, targetDir };
				}
				if (fileExistsSync(`${targetDir}/manifest.json`)) {
					throw new Error(`User fork already exists at ${targetDir}.`);
				}
				const Gio = getHostGI('Gio', '2.0');
				const GLib = getHostGI('GLib', '2.0');
				if (!Gio?.Subprocess || !GLib?.mkdir_with_parents) {
					throw new Error('Filesystem fork requires GJS Gio/GLib runtime.');
				}
				GLib.mkdir_with_parents(targetRoot, 0o755);
				const proc = Gio.Subprocess.new(
					['cp', '-r', sourceDir, targetDir],
					Gio.SubprocessFlags.STDERR_PIPE ?? Gio.SubprocessFlags.NONE
				);
				const copied = await new Promise<boolean>((resolve, reject) => {
					if (typeof proc.wait_check_async === 'function') {
						proc.wait_check_async(null, (p: any, res: any) => {
							try {
								resolve(Boolean(p.wait_check_finish(res)));
							} catch (err) {
								reject(err);
							}
						});
					} else {
						reject(new Error('Gio.Subprocess.wait_check_async is unavailable.'));
					}
				});
				if (!copied) {
					throw new Error(`Failed to copy "${sourceDir}" to "${targetDir}".`);
				}
				const manifestPath = `${targetDir}/manifest.json`;
				const manifestRaw = readTextFileSync(manifestPath);
				const manifestObj = manifestRaw ? (JSON.parse(manifestRaw) as Record<string, unknown>) : { id: cleanId };
				const forkedFrom = {
					id: cleanId,
					...(typeof (manifestObj.meta as Record<string, unknown> | undefined)?.version === 'string'
						? { version: (manifestObj.meta as Record<string, unknown>).version as string }
						: {})
				};
				manifestObj.forkedFrom = forkedFrom;
				const wrote = await writeTextFileAsync(manifestPath, JSON.stringify(manifestObj, null, '\t') + '\n');
				if (!wrote) {
					throw new Error(`Failed writing forked manifest at "${manifestPath}".`);
				}
				this.loader.invalidateCache();
				return { forked: true, id: cleanId, sourceDir, targetDir, forkedFrom };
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
			schema: (format = 'json', filter = '', section = '') => {
				const rawSchema = this.buildUnifiedSchema();
				const schema = filterUnifiedSchema(rawSchema, filter, section);
				const fmt = format.trim().toLowerCase();
				if (fmt === 'gbnf') return buildCommandGbnf(schema);
				if (fmt === 'compact' || fmt === 'text') return formatCompactSchemaText(schema, filter);
				return schema;
			},
			find: (query = '', format = 'text', limit = '10') => {
				const parsedLimit = Number.parseInt(String(limit ?? '10'), 10);
				const safeLimit = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? parsedLimit : 10;
				return this.findCapabilities(query, { format, limit: safeLimit });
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
				list: (format = '') => {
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
					const ext = [...this.externalTopics].sort();
					if (format.trim().toLowerCase() !== 'text') {
						return {
							externalTopics: ext,
							topics: declared
						};
					}
					const lines = [
						`External topics (emittable via 'sauce events emit|request <topic> [json]'):`,
						`  ${ext.join(', ')} (plus any user:*)`,
						'',
						`Declared bus topics (${declared.length}) (watch via 'sauce subscribe [topic...]'):`
					];
					const sortedDeclared = [...declared].sort((a, b) => a.topic.localeCompare(b.topic));
					const maxTopic = Math.min(36, Math.max(14, ...sortedDeclared.map((t) => t.topic.length)));
					for (const t of sortedDeclared) {
						const tag = t.external ? '[external]' : '[bus]';
						const lbl = t.label ? `  — ${t.label}` : '';
						lines.push(`  ${t.topic.padEnd(maxTopic + 2)}${tag.padEnd(11)}owner=${t.owner}${lbl}`);
					}
					lines.push('', "Tip: sauce events list --json");
					return lines.join('\n');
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
					const id = `${resolved.moduleId}.${cleanKey}`;
					if (!found && !this.isKnownSettingKey(resolved.moduleId, cleanKey)) {
						const allIds = this.collectSettingDescriptors().map((d) => d.id);
						const sameMod = allIds.filter((s) => s.startsWith(`${resolved.moduleId}.`));
						const local = suggestClosest(id, sameMod, 3);
						const close = local.length > 0 ? local : suggestClosest(id, allIds, 3);
						const didYouMean = close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : '';
						throw new Error(
							`Unknown setting "${id}".${didYouMean} Run 'sauce get ${resolved.moduleId}' to list valid keys.`
						);
					}
					const value = found
						? this.readSettingFieldValue(resolved.moduleId, found.field)
						: this.getSetting(resolved.moduleId, cleanKey);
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
				set: async (
					moduleOrDotKey = '',
					keyOrVal?: string,
					maybeVal?: string,
					forceFlag?: string
				) => {
					const first = String(moduleOrDotKey ?? '').trim();
					const allowUnknown = String(forceFlag ?? '').trim().toLowerCase() === 'true';
					let moduleId: string;
					let key: string;
					let rawValStr: string | undefined;

					if (first.includes('.') && (maybeVal === undefined || (forceFlag !== undefined && maybeVal === ''))) {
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
							'Usage: sauce set <module.key> <value> [--force]  (or sauce set <module> <key> <value> [--force])'
						);
					}

					let parsed: unknown = rawValStr;
					try {
						parsed = JSON.parse(rawValStr);
					} catch {
						// treat unquoted tokens cleanly as strings
					}

					const res = await this.applyValidatedSetting(moduleId, key, parsed, { allowUnknown });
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
					argsHint: '<module.key> <value> [--force]',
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
