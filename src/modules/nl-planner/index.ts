/* global AbortController, fetch */
/**
 * Optional Decoupled Tier-2 Natural-Language Command Planner (`src/modules/nl-planner/index.ts`).
 *
 * - Provides `'command-planner'` (`NlPlannerContract`) with ZERO host coupling and ZERO GTK imports.
 * - Talks to any configured HTTP LLM backend (`llama.cpp` `/completion` with GBNF + `cache_prompt: true`,
 *   or OpenAI-compatible `/v1/chat/completions`) when Tier-1 deterministic fast-path does not resolve a query.
 * - Returns parsed candidate steps; Layer-1 host handles all schema validation, destructive guards,
 *   execution, and transactional undo.
 */

import type { ExecOptions, ExecResult } from '#sys/process';
import {
	buildCommandGbnf,
	buildPlannerSystemPrompt,
	defineSettings,
	owned,
	type CommandStep,
	type ModuleBehavior,
	type ModuleContext,
	type NlPlannerContract,
	type NlPlannerRequest,
	type NlPlannerResult,
	type UnifiedCommandSchema
} from '#host';

export type NlPlannerApiFormat = 'auto' | 'llamacpp' | 'openai';

export interface NlPlannerConfig {
	enabled: boolean;
	endpoint: string;
	apiFormat: NlPlannerApiFormat;
	model: string;
	timeoutMs: number;
	autoStartService?: boolean;
	serviceUnit?: string;
	idleStopMinutes?: number;
}

interface ResolvedNlPlannerConfig extends NlPlannerConfig {
	autoStartService: boolean;
	serviceUnit: string;
	idleStopMinutes: number;
}

const DEFAULT_CONFIG: ResolvedNlPlannerConfig = {
	enabled: true,
	endpoint: 'http://127.0.0.1:11435',
	apiFormat: 'auto',
	model: 'default',
	timeoutMs: 8000,
	autoStartService: true,
	serviceUnit: 'sauce-llm.service',
	idleStopMinutes: 5
};

const LOCAL_MANAGED_ENDPOINT_RE = /^https?:\/\/(?:127\.0\.0\.1|localhost):11435(?:[/?#]|$)/i;
const SAFE_SYSTEMD_UNIT_RE = /^[A-Za-z0-9_][A-Za-z0-9_.@-]*$/;

function sanitizeServiceUnit(raw: unknown): string {
	const text = typeof raw === 'string' ? raw.trim() : '';
	if (!text || text.length > 128 || !SAFE_SYSTEMD_UNIT_RE.test(text)) {
		return DEFAULT_CONFIG.serviceUnit;
	}
	return text;
}

function isManagedLocalEndpoint(endpoint: string): boolean {
	return LOCAL_MANAGED_ENDPOINT_RE.test(endpoint);
}

function sanitizeEndpoint(raw: unknown): string {
	const text = typeof raw === 'string' ? raw.trim() : '';
	if (!text) return '';
	if (!text.startsWith('http://') && !text.startsWith('https://')) {
		return '';
	}
	return text.replace(/\/+$/, '');
}

function resolveConfig(cfg: NlPlannerConfig): ResolvedNlPlannerConfig {
	const rawIdle = Number(cfg.idleStopMinutes);
	const idleStopMinutes =
		cfg.idleStopMinutes !== undefined && Number.isFinite(rawIdle) && rawIdle >= 0
			? Math.min(1440, Math.round(rawIdle))
			: DEFAULT_CONFIG.idleStopMinutes;
	return {
		...cfg,
		autoStartService:
			typeof cfg.autoStartService === 'boolean'
				? cfg.autoStartService
				: DEFAULT_CONFIG.autoStartService,
		serviceUnit: sanitizeServiceUnit(cfg.serviceUnit),
		idleStopMinutes
	};
}

function readConfig(raw: Record<string, unknown> | undefined): ResolvedNlPlannerConfig {
	const enabled = typeof raw?.enabled === 'boolean' ? raw.enabled : DEFAULT_CONFIG.enabled;
	const endpoint = sanitizeEndpoint(raw?.endpoint ?? DEFAULT_CONFIG.endpoint);
	const fmt = raw?.apiFormat;
	const apiFormat: NlPlannerApiFormat =
		fmt === 'llamacpp' || fmt === 'openai' || fmt === 'auto' ? fmt : DEFAULT_CONFIG.apiFormat;
	const model =
		typeof raw?.model === 'string' && raw.model.trim() ? raw.model.trim() : DEFAULT_CONFIG.model;
	const rawTimeout = Number(raw?.timeoutMs);
	const timeoutMs =
		Number.isFinite(rawTimeout) && rawTimeout >= 500
			? Math.min(60_000, Math.round(rawTimeout))
			: DEFAULT_CONFIG.timeoutMs;
	const autoStartService =
		typeof raw?.autoStartService === 'boolean'
			? raw.autoStartService
			: DEFAULT_CONFIG.autoStartService;
	const serviceUnit = sanitizeServiceUnit(raw?.serviceUnit);
	const rawIdle = Number(raw?.idleStopMinutes);
	const idleStopMinutes =
		raw?.idleStopMinutes !== undefined && Number.isFinite(rawIdle) && rawIdle >= 0
			? Math.min(1440, Math.round(rawIdle))
			: DEFAULT_CONFIG.idleStopMinutes;
	return { enabled, endpoint, apiFormat, model, timeoutMs, autoStartService, serviceUnit, idleStopMinutes };
}

function stripJsonMarkdown(text: string): string {
	const trimmed = text.trim();
	const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence && fence[1]) return fence[1].trim();
	const firstBrace = trimmed.search(/[{[]/);
	if (firstBrace > 0) return trimmed.slice(firstBrace).trim();
	return trimmed;
}

function normalizeCandidateStep(raw: unknown): CommandStep | null {
	if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	const op = typeof obj.op === 'string' ? obj.op : typeof obj.kind === 'string' ? obj.kind : '';
	if (op === 'undo' || obj.action === 'undo') {
		return { op: 'undo' };
	}

	const rawId = typeof obj.id === 'string' ? obj.id : typeof obj.key === 'string' ? obj.key : '';
	if (op === 'set' || (rawId.trim() !== '' && 'value' in obj && !('target' in obj))) {
		const id = rawId.trim();
		if (!id) return null;
		return {
			op: 'set',
			id,
			value: obj.value
		};
	}
	if (op === 'reset' && rawId.trim() !== '') {
		return {
			op: 'reset',
			id: rawId.trim()
		};
	}

	if (
		(op === 'call' || op === 'ipc' || (typeof obj.target === 'string' && typeof obj.method === 'string')) &&
		typeof obj.target === 'string' &&
		typeof obj.method === 'string'
	) {
		const target = obj.target.trim();
		const method = obj.method.trim();
		if (!target || !method) return null;
		const args = Array.isArray(obj.args) ? obj.args.map((a) => String(a)) : [];
		return args.length > 0
			? { op: 'call', target, method, args }
			: { op: 'call', target, method };
	}
	return null;
}

/** Parses structured steps from raw LLM output (either `{ steps: [...] }` or `[...]`). */
export function parsePlannerModelOutput(rawText: string): CommandStep[] {
	const cleaned = stripJsonMarkdown(rawText);
	if (!cleaned) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		return [];
	}
	const list = Array.isArray(parsed)
		? parsed
		: parsed && typeof parsed === 'object' && Array.isArray((parsed as { steps?: unknown }).steps)
			? (parsed as { steps: unknown[] }).steps
			: parsed && typeof parsed === 'object'
				? [parsed]
				: [];
	const steps: CommandStep[] = [];
	for (const item of list) {
		const normalized = normalizeCandidateStep(item);
		if (normalized) steps.push(normalized);
	}
	return steps;
}

function resolvePromptAndGrammar(req: NlPlannerRequest): {
	systemPrompt: string;
	grammar: string;
} {
	const schema = req.schema as UnifiedCommandSchema;
	const systemPrompt = buildPlannerSystemPrompt(schema);
	const grammar = typeof req.gbnf === 'string' && req.gbnf.trim() ? req.gbnf : buildCommandGbnf(schema);
	return { systemPrompt, grammar };
}

export interface HttpPlannerOptions {
	getConfig: () => NlPlannerConfig;
	trackAbort?: Set<AbortController>;
	signal?: AbortSignal;
	runSystemctl?: (action: 'start' | 'stop', unit: string, signal?: AbortSignal) => Promise<boolean>;
}

export interface ManagedNlPlanner extends NlPlannerContract {
	dispose(): void;
	syncConfig?(cfg: NlPlannerConfig): void;
}

class EndpointUnreachableError extends Error {
	constructor(cause?: unknown) {
		super('NL planner endpoint unreachable');
		this.name = 'EndpointUnreachableError';
		if (cause !== undefined) {
			(this as Error & { cause?: unknown }).cause = cause;
		}
	}
}

/** Creates an HTTP-backed `NlPlannerContract` compatible with `llama-server` and OpenAI APIs. */
export function createHttpNlPlanner(opts: HttpPlannerOptions): ManagedNlPlanner {
	let disposed = false;
	let startingPromise: Promise<boolean> | null = null;
	let managedServiceActive = false;
	let managedUnit = DEFAULT_CONFIG.serviceUnit;
	let idleStopTimer: ReturnType<typeof setTimeout> | null = null;
	let inFlightRequests = 0;
	const waitTimers = new Set<ReturnType<typeof setTimeout>>();

	const isStopped = (): boolean => disposed || Boolean(opts.signal?.aborted);

	const clearIdleStopTimer = () => {
		if (idleStopTimer !== null) {
			clearTimeout(idleStopTimer);
			idleStopTimer = null;
		}
	};

	const runSystemctl = async (action: 'start' | 'stop', unit: string): Promise<boolean> => {
		if (opts.runSystemctl) {
			return await opts.runSystemctl(action, unit, opts.signal);
		}
		type ProcessMod = {
			exec?: (argv: readonly string[], execOpts?: ExecOptions) => Promise<ExecResult>;
		};
		const runtime = (globalThis as Record<string, any>).__SHELL_RUNTIME__ as
			| Record<string, any>
			| undefined;
		const bridged = (runtime?.['#sys/process'] ?? runtime?.sys?.process) as ProcessMod | undefined;
		let execFn = typeof bridged?.exec === 'function' ? bridged.exec : null;
		if (!execFn) {
			try {
				const sysProcSpec = '#sys' + '/process';
				const mod = (await import(sysProcSpec)) as ProcessMod;
				if (typeof mod?.exec === 'function') {
					execFn = mod.exec;
				}
			} catch {
				// Unavailable when running unbridged in Node unit tests
			}
		}
		if (!execFn) return false;
		const res = await execFn(['systemctl', '--user', action, unit], {
			timeoutMs: action === 'start' ? 15_000 : 5_000,
			signal: opts.signal
		});
		return res.ok;
	};

	const stopManagedService = async (unit: string): Promise<void> => {
		if (!managedServiceActive || isStopped()) return;
		if (inFlightRequests > 0 || startingPromise !== null) return;
		managedServiceActive = false;
		try {
			await runSystemctl('stop', unit);
		} catch {
			// ignore stop failures
		}
	};

	const scheduleIdleStop = (cfg: ResolvedNlPlannerConfig) => {
		clearIdleStopTimer();
		if (!managedServiceActive || isStopped()) return;
		if (!cfg.autoStartService || cfg.idleStopMinutes <= 0 || !isManagedLocalEndpoint(cfg.endpoint)) {
			return;
		}
		const delayMs = cfg.idleStopMinutes * 60_000;
		idleStopTimer = setTimeout(() => {
			idleStopTimer = null;
			void stopManagedService(cfg.serviceUnit);
		}, delayMs);
	};

	const sleepAbortable = (ms: number): Promise<boolean> => {
		if (isStopped()) return Promise.resolve(false);
		return new Promise<boolean>((resolve) => {
			let settled = false;
			const finish = (ok: boolean) => {
				if (settled) return;
				settled = true;
				waitTimers.delete(timer);
				opts.signal?.removeEventListener('abort', onAbort);
				resolve(ok);
			};
			const onAbort = () => {
				clearTimeout(timer);
				finish(false);
			};
			const timer = setTimeout(() => finish(true), Math.max(0, ms));
			waitTimers.add(timer);
			opts.signal?.addEventListener('abort', onAbort, { once: true });
		});
	};

	const isHealthReady = async (endpoint: string, timeoutMs: number): Promise<boolean> => {
		if (isStopped()) return false;
		const ac = new AbortController();
		opts.trackAbort?.add(ac);
		const onStopAbort = () => ac.abort();
		opts.signal?.addEventListener('abort', onStopAbort, { once: true });
		const timer = setTimeout(() => ac.abort(), Math.max(100, timeoutMs));
		try {
			const resp = await fetch(`${endpoint}/health`, {
				method: 'GET',
				signal: ac.signal
			});
			return resp.status >= 200 && resp.status < 300;
		} catch {
			return false;
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onStopAbort);
			opts.trackAbort?.delete(ac);
		}
	};

	const ensureLocalServiceStarted = (cfg: ResolvedNlPlannerConfig): Promise<boolean> => {
		if (isStopped()) return Promise.resolve(false);
		if (startingPromise) return startingPromise;

		startingPromise = (async () => {
			try {
				const started = await runSystemctl('start', cfg.serviceUnit);
				if (!started || isStopped()) return false;
			} catch {
				return false;
			}

			managedServiceActive = true;
			managedUnit = cfg.serviceUnit;
			const budgetMs = Math.max(cfg.timeoutMs, 20_000);
			const deadline = Date.now() + budgetMs;

			while (!isStopped()) {
				const remaining = deadline - Date.now();
				if (remaining <= 0) break;
				if (await isHealthReady(cfg.endpoint, Math.min(1500, remaining))) {
					return true;
				}
				const afterProbe = deadline - Date.now();
				if (afterProbe <= 0 || isStopped()) break;
				const slept = await sleepAbortable(Math.min(250, afterProbe));
				if (!slept) break;
			}
			return false;
		})().finally(() => {
			startingPromise = null;
		});

		return startingPromise;
	};

	const callEndpoint = async (
		url: string,
		bodyObj: Record<string, unknown>,
		timeoutMs: number
	): Promise<{ status: number; json: any }> => {
		if (isStopped()) {
			throw new Error('Planner stopped');
		}
		const ac = new AbortController();
		opts.trackAbort?.add(ac);
		let timedOut = false;
		const onStopAbort = () => ac.abort();
		opts.signal?.addEventListener('abort', onStopAbort, { once: true });
		const timer = setTimeout(() => {
			timedOut = true;
			ac.abort();
		}, timeoutMs);
		try {
			const resp = await fetch(url, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(bodyObj),
				signal: ac.signal
			});
			const text = await resp.text();
			let json: any = null;
			try {
				json = text ? JSON.parse(text) : null;
			} catch {
				json = { raw: text };
			}
			return { status: resp.status, json };
		} catch (err) {
			if (!timedOut && !isStopped()) {
				throw new EndpointUnreachableError(err);
			}
			throw err;
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener('abort', onStopAbort);
			opts.trackAbort?.delete(ac);
		}
	};

	const tryLlamaCpp = async (
		cfg: ResolvedNlPlannerConfig,
		systemPrompt: string,
		query: string,
		grammar: string
	): Promise<{ steps: CommandStep[]; model: string; status: number }> => {
		const url = `${cfg.endpoint}/completion`;
		const chatPrompt = `<|im_start|>system\n${systemPrompt}\n<|im_end|>\n<|im_start|>user\n${query.trim()}\n<|im_end|>\n<|im_start|>assistant\n`;
		const { status, json } = await callEndpoint(
			url,
			{
				prompt: chatPrompt,
				grammar,
				n_predict: 160,
				temperature: 0,
				cache_prompt: true,
				stop: ['<|im_end|>', '\n\n']
			},
			cfg.timeoutMs
		);
		if (status < 200 || status >= 300) {
			return { steps: [], model: cfg.model, status };
		}
		const content =
			typeof json?.content === 'string'
				? json.content
				: typeof json?.completion === 'string'
					? json.completion
					: '';
		return {
			steps: parsePlannerModelOutput(content),
			model: typeof json?.model === 'string' ? json.model : cfg.model,
			status
		};
	};

	const tryOpenAiChat = async (
		cfg: ResolvedNlPlannerConfig,
		prompt: string,
		query: string
	): Promise<{ steps: CommandStep[]; model: string; status: number }> => {
		const url = `${cfg.endpoint}/v1/chat/completions`;
		const { status, json } = await callEndpoint(
			url,
			{
				model: cfg.model,
				temperature: 0,
				max_tokens: 256,
				response_format: { type: 'json_object' },
				messages: [
					{ role: 'system', content: prompt },
					{ role: 'user', content: query }
				]
			},
			cfg.timeoutMs
		);
		if (status < 200 || status >= 300) {
			return { steps: [], model: cfg.model, status };
		}
		const content =
			typeof json?.choices?.[0]?.message?.content === 'string'
				? json.choices[0].message.content
				: '';
		return {
			steps: parsePlannerModelOutput(content),
			model: typeof json?.model === 'string' ? json.model : cfg.model,
			status
		};
	};

	const executePlanOnce = async (
		cfg: ResolvedNlPlannerConfig,
		systemPrompt: string,
		query: string,
		grammar: string,
		started: number
	): Promise<{ result: NlPlannerResult | null; loading503: boolean }> => {
		if (cfg.apiFormat === 'openai') {
			const res = await tryOpenAiChat(cfg, systemPrompt, query);
			if (res.status === 503) return { result: null, loading503: true };
			if (res.steps.length === 0) return { result: null, loading503: false };
			return {
				result: {
					steps: res.steps,
					ms: Date.now() - started,
					model: res.model
				},
				loading503: false
			};
		}

		const llamaRes = await tryLlamaCpp(cfg, systemPrompt, query, grammar);
		if (llamaRes.steps.length > 0) {
			return {
				result: {
					steps: llamaRes.steps,
					ms: Date.now() - started,
					model: llamaRes.model
				},
				loading503: false
			};
		}
		if (llamaRes.status === 503) {
			return { result: null, loading503: true };
		}

		// In `auto` mode, gracefully fall back to `/v1/chat/completions` when `/completion` is unsupported
		if (
			cfg.apiFormat === 'auto' &&
			(llamaRes.status === 404 || llamaRes.status === 405 || llamaRes.status === 501)
		) {
			const oaiRes = await tryOpenAiChat(cfg, systemPrompt, query);
			if (oaiRes.status === 503) return { result: null, loading503: true };
			if (oaiRes.steps.length > 0) {
				return {
					result: {
						steps: oaiRes.steps,
						ms: Date.now() - started,
						model: oaiRes.model
					},
					loading503: false
				};
			}
		}

		return { result: null, loading503: false };
	};

	return {
		status(): Record<string, unknown> {
			const cfg = resolveConfig(opts.getConfig());
			return {
				enabled: cfg.enabled,
				endpoint: cfg.endpoint,
				apiFormat: cfg.apiFormat,
				model: cfg.model,
				timeoutMs: cfg.timeoutMs,
				autoStartService: cfg.autoStartService,
				serviceUnit: cfg.serviceUnit,
				idleStopMinutes: cfg.idleStopMinutes
			};
		},

		syncConfig(rawCfg: NlPlannerConfig): void {
			const cfg = resolveConfig(rawCfg);
			const managed = cfg.enabled && cfg.autoStartService && isManagedLocalEndpoint(cfg.endpoint);
			if (managedServiceActive && inFlightRequests === 0 && startingPromise === null) {
				// Live settings: disabling the planner / auto-start (or switching unit or endpoint)
				// releases the service we lazily started instead of leaving it resident.
				if (!managed || cfg.serviceUnit !== managedUnit) {
					clearIdleStopTimer();
					void stopManagedService(managedUnit);
					return;
				}
			}
			if (!managed || cfg.idleStopMinutes <= 0) {
				clearIdleStopTimer();
			} else if (managedServiceActive && inFlightRequests === 0 && startingPromise === null) {
				scheduleIdleStop(cfg);
			}
		},

		dispose(): void {
			disposed = true;
			clearIdleStopTimer();
			for (const t of waitTimers) {
				clearTimeout(t);
			}
			waitTimers.clear();
		},

		async plan(req: NlPlannerRequest): Promise<NlPlannerResult | null> {
			const started = Date.now();
			const cfg = resolveConfig(opts.getConfig());
			if (!cfg.enabled || !cfg.endpoint || isStopped()) {
				return null;
			}

			const isManagedLocal = cfg.autoStartService && isManagedLocalEndpoint(cfg.endpoint);
			if (isManagedLocal) {
				clearIdleStopTimer();
			}

			const { systemPrompt, grammar } = resolvePromptAndGrammar(req);
			inFlightRequests++;
			try {
				let shouldRetryAfterStart = false;
				try {
					const attempt = await executePlanOnce(cfg, systemPrompt, req.query, grammar, started);
					if (attempt.result) {
						return attempt.result;
					}
					shouldRetryAfterStart = attempt.loading503 && isManagedLocal;
				} catch (err) {
					if (err instanceof EndpointUnreachableError && isManagedLocal) {
						shouldRetryAfterStart = true;
					} else {
						return null;
					}
				}

				if (!shouldRetryAfterStart || isStopped()) {
					return null;
				}

				const ready = await ensureLocalServiceStarted(cfg);
				if (!ready || isStopped()) {
					return null;
				}

				try {
					const retry = await executePlanOnce(cfg, systemPrompt, req.query, grammar, started);
					return retry.result;
				} catch {
					return null;
				}
			} finally {
				inFlightRequests = Math.max(0, inFlightRequests - 1);
				if (managedServiceActive) {
					scheduleIdleStop(resolveConfig(opts.getConfig()));
				}
			}
		}
	};
}

let activeCfg: ResolvedNlPlannerConfig = { ...DEFAULT_CONFIG };
let activeInFlight: Set<AbortController> | null = null;

async function probeHealth(cfg: NlPlannerConfig): Promise<{ reachable: boolean; status: number; endpoint: string }> {
	if (!cfg.enabled || !cfg.endpoint) {
		return { reachable: false, status: 0, endpoint: cfg.endpoint };
	}
	const ac = new AbortController();
	const timer = setTimeout(() => ac.abort(), Math.min(cfg.timeoutMs, 2000));
	try {
		const pathSuffix = cfg.apiFormat === 'openai' ? '/v1/models' : '/health';
		const resp = await fetch(`${cfg.endpoint}${pathSuffix}`, {
			method: 'GET',
			signal: ac.signal
		});
		return {
			reachable: resp.status >= 200 && resp.status < 500,
			status: resp.status,
			endpoint: cfg.endpoint
		};
	} catch {
		return { reachable: false, status: 0, endpoint: cfg.endpoint };
	} finally {
		clearTimeout(timer);
	}
}

export const nlPlannerModule: ModuleBehavior<Record<string, unknown>> = {
	settings: defineSettings({
		moduleId: 'nl-planner',
		page: 'system/nl-planner',
		pages: [
			{
				id: 'system/nl-planner',
				category: 'system',
				label: 'NL Command Planner',
				description: 'Optional local or remote language model for natural-language shell commands',
				icon: 'neurology',
				order: 40,
				keywords: [
					'nl',
					'llm',
					'planner',
					'ai',
					'natural language',
					'command',
					'llama',
					'openai',
					'systemd',
					'assistant'
				],
				relatedPages: ['workspace/launcher', 'system/modules', 'system/about']
			}
		],
		groups: [
			{
				id: 'nl-planner-backend',
				page: 'system/nl-planner',
				title: 'Language Model Backend',
				description:
					'Optional Tier-2 fallback used only when the built-in deterministic command matcher cannot resolve a query. Changes apply to the next request.',
				order: 10,
				fields: [
					owned.toggle('enabled', true, {
						label: 'Enable Tier-2 Fallback',
						description: 'Ask the language model to plan commands the fast-path matcher does not understand',
						icon: 'auto_awesome',
						keywords: ['nl', 'llm', 'planner', 'ai', 'fallback', 'natural language', 'assistant', 'command']
					}),
					owned.text('endpoint', DEFAULT_CONFIG.endpoint, {
						label: 'Planner Endpoint URL',
						description: 'HTTP(S) base URL of llama-server or any OpenAI-compatible server',
						placeholder: DEFAULT_CONFIG.endpoint,
						icon: 'dns',
						advanced: true,
						disabled: (values) => values.enabled === false,
						keywords: ['endpoint', 'url', 'llama', 'server', 'http', 'port', 'host', 'ollama']
					}),
					owned.select(
						'apiFormat',
						'auto',
						[
							{ value: 'auto', label: 'Auto (llama.cpp, then OpenAI)' },
							{ value: 'llamacpp', label: 'llama.cpp (/completion + GBNF)' },
							{ value: 'openai', label: 'OpenAI-compatible (/v1/chat/completions)' }
						],
						{
							label: 'Protocol Format',
							description: 'llama.cpp uses grammar-constrained (GBNF) decoding with a KV prompt cache',
							icon: 'code',
							disabled: (values) => values.enabled === false,
							keywords: ['gbnf', 'llamacpp', 'openai', 'protocol', 'grammar', 'api']
						}
					),
					owned.text('model', DEFAULT_CONFIG.model, {
						label: 'Model Name',
						description: 'Model identifier sent to OpenAI-compatible endpoints (ignored by llama.cpp mode)',
						placeholder: DEFAULT_CONFIG.model,
						icon: 'memory',
						advanced: true,
						disabled: (values) => values.enabled === false || values.apiFormat === 'llamacpp',
						keywords: ['model', 'qwen', 'llm', 'gpt']
					}),
					owned.number('timeoutMs', DEFAULT_CONFIG.timeoutMs, {
						label: 'Request Timeout',
						description: 'Maximum wait before cancelling a planning request (500 to 60000 ms)',
						min: 500,
						max: 60_000,
						step: 500,
						unit: 'ms',
						icon: 'timer',
						disabled: (values) => values.enabled === false,
						keywords: ['timeout', 'latency', 'ms', 'slow', 'wait']
					})
				]
			},
			{
				id: 'nl-planner-service',
				page: 'system/nl-planner',
				title: 'Local Service',
				description:
					'Lazily start the bundled local LLM user service on demand (loopback port 11435) and release its memory when idle.',
				order: 20,
				fields: [
					owned.toggle('autoStartService', DEFAULT_CONFIG.autoStartService, {
						label: 'Auto-Start Local Service',
						description: 'Start the local systemd LLM service on demand instead of keeping it resident in RAM',
						icon: 'power_settings_new',
						disabled: (values) => values.enabled === false,
						keywords: ['autostart', 'systemd', 'service', 'lazy', 'memory', 'ram', 'on demand']
					}),
					owned.text('serviceUnit', DEFAULT_CONFIG.serviceUnit, {
						label: 'Systemd Service Unit',
						description: 'User systemd unit to start (letters, digits, and . _ @ - only)',
						placeholder: DEFAULT_CONFIG.serviceUnit,
						icon: 'settings_applications',
						advanced: true,
						disabled: (values) => values.enabled === false || values.autoStartService === false,
						keywords: ['systemd', 'unit', 'sauce-llm', 'service']
					}),
					owned.number('idleStopMinutes', DEFAULT_CONFIG.idleStopMinutes, {
						label: 'Idle Shutdown Delay',
						description: 'Stop the auto-started local service after this many idle minutes (0 keeps it running)',
						min: 0,
						max: 1440,
						step: 1,
						unit: 'min',
						icon: 'hourglass_empty',
						disabled: (values) => values.enabled === false || values.autoStartService === false,
						keywords: ['idle', 'stop', 'timeout', 'unload', 'memory', 'shutdown']
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext<Record<string, unknown>>) {
		activeCfg = readConfig(ctx.config);
		const inFlight = new Set<AbortController>();
		activeInFlight = inFlight;
		const stopController = new AbortController();

		const planner = createHttpNlPlanner({
			getConfig: () => activeCfg,
			trackAbort: inFlight,
			signal: stopController.signal
		});

		ctx.provide<NlPlannerContract>('command-planner', planner);

		// Live settings: re-read `ctx.config` on any NL-planner setting change or config reload so the
		// endpoint, protocol, timeout, and managed-service policy apply to the very next query.
		const resync = (): void => {
			activeCfg = readConfig(ctx.config);
			planner.syncConfig?.(activeCfg);
		};
		const offSettingChanged = ctx.on('host:setting-changed', (ev) => {
			if (ev?.moduleId === 'nl-planner' || ev?.moduleId === ctx.id) resync();
		});
		const offConfigApplied = ctx.on('host:config-applied', resync);
		const unsubSettings = (): void => {
			offSettingChanged();
			offConfigApplied();
		};

		return () => {
			unsubSettings();
			planner.dispose();
			try {
				stopController.abort();
			} catch {
				// ignore
			}
			for (const ac of inFlight) {
				try {
					ac.abort();
				} catch {
					// ignore
				}
			}
			inFlight.clear();
			if (activeInFlight === inFlight) activeInFlight = null;
		};
	},

	ipc() {
		return {
			status() {
				return {
					enabled: activeCfg.enabled,
					endpoint: activeCfg.endpoint,
					apiFormat: activeCfg.apiFormat,
					model: activeCfg.model,
					timeoutMs: activeCfg.timeoutMs,
					autoStartService: activeCfg.autoStartService,
					serviceUnit: activeCfg.serviceUnit,
					idleStopMinutes: activeCfg.idleStopMinutes
				};
			},
			async ping() {
				return await probeHealth(activeCfg);
			}
		};
	}
};

export default nlPlannerModule;
