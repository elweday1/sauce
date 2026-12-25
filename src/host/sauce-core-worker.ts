/**
 * Generic `sauce-core` Supervised Worker Daemon (`src/host/sauce-core-worker.ts`).
 *
 * - Runs completely independent of GTK4 and GJS (Bun AOT native binary, Bun runtime, or Node.js V8).
 * - Zero imports from `src/modules/` — supports build-time registered built-in workers via
 *   `registerBuiltinWorker` / `globalThis.__SAUCE_BUILTIN_WORKERS__` as well as arbitrary
 *   userspace/drop-in worker entrypoints over NDJSON stdin/stdout frames.
 * - Supports bidirectional host RPC (`invokeHost`), event streaming (`emit`), hot module reload,
 *   and clean shutdown when stdin closes.
 */

import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

export type WorkerMethod = (...args: any[]) => unknown | Promise<unknown>;

export interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
	invokeHost<T = unknown>(
		method: string,
		payload?: Record<string, unknown>,
		timeoutMs?: number
	): Promise<T>;
}

export interface WorkerServiceHandle {
	readonly methods: Readonly<Record<string, WorkerMethod>>;
	dispose?(): void | Promise<void>;
}

export type WorkerServiceFactory = (
	ctx: WorkerServiceContext
) => WorkerServiceHandle | Record<string, WorkerMethod> | Promise<WorkerServiceHandle | Record<string, WorkerMethod>>;

export type BuiltinWorkerEntry =
	| WorkerServiceFactory
	| {
			readonly createWorkerService?: WorkerServiceFactory;
			readonly default?: WorkerServiceFactory;
	  };

interface RegisteredWorkerService {
	readonly methods: Readonly<Record<string, WorkerMethod>>;
	readonly dispose?: () => void | Promise<void>;
}

const BUILTIN_WORKERS_KEY = '__SAUCE_BUILTIN_WORKERS__';
const AUTOSTART_OVERRIDE_KEY = '__SAUCE_CORE_AUTOSTART__';

const services = new Map<string, RegisteredWorkerService>();
const pendingRpcs = new Map<
	string,
	{
		resolve: (value: unknown) => void;
		reject: (err: Error) => void;
		timer?: ReturnType<typeof setTimeout>;
	}
>();

let loadSeq = 0;
let rpcSeq = 0;
let shuttingDown = false;
let started = false;

function extractWorkerFactory(modOrFactory: unknown): WorkerServiceFactory | null {
	if (typeof modOrFactory === 'function') {
		return modOrFactory as WorkerServiceFactory;
	}
	if (modOrFactory && typeof modOrFactory === 'object') {
		const mod = modOrFactory as {
			createWorkerService?: WorkerServiceFactory;
			default?: WorkerServiceFactory;
		};
		if (typeof mod.createWorkerService === 'function') {
			return mod.createWorkerService;
		}
		if (typeof mod.default === 'function') {
			return mod.default;
		}
	}
	return null;
}

function getBuiltinWorkerMap(): Map<string, WorkerServiceFactory> {
	const g = globalThis as Record<string, unknown>;
	const existing = g[BUILTIN_WORKERS_KEY];
	if (existing instanceof Map) {
		return existing as Map<string, WorkerServiceFactory>;
	}
	const map = new Map<string, WorkerServiceFactory>();
	if (existing && typeof existing === 'object') {
		for (const [id, entry] of Object.entries(existing as Record<string, unknown>)) {
			const cleanId = id.trim();
			const factory = extractWorkerFactory(entry);
			if (cleanId && factory) {
				map.set(cleanId, factory);
			}
		}
	}
	g[BUILTIN_WORKERS_KEY] = map;
	return map;
}

function getBuiltinWorker(moduleId: string): WorkerServiceFactory | null {
	const g = globalThis as Record<string, unknown>;
	const reg = g[BUILTIN_WORKERS_KEY];
	if (!reg) return null;
	if (reg instanceof Map) {
		return extractWorkerFactory(reg.get(moduleId));
	}
	if (typeof reg === 'object') {
		return extractWorkerFactory((reg as Record<string, unknown>)[moduleId]);
	}
	return null;
}

export function registerBuiltinWorker(moduleId: string, entry: BuiltinWorkerEntry): void {
	const id = String(moduleId ?? '').trim();
	if (!id) {
		throw new Error('registerBuiltinWorker requires a non-empty moduleId.');
	}
	const factory = extractWorkerFactory(entry);
	if (!factory) {
		throw new Error(
			`Built-in worker "${id}" must export createWorkerService(ctx) or default function.`
		);
	}
	getBuiltinWorkerMap().set(id, factory);
}

export function registerBuiltinWorkers(
	entries: Record<string, BuiltinWorkerEntry> | Iterable<readonly [string, BuiltinWorkerEntry]>
): void {
	if (!entries) return;
	if (Symbol.iterator in entries && typeof (entries as Iterable<unknown>)[Symbol.iterator] === 'function') {
		for (const [id, entry] of entries as Iterable<readonly [string, BuiltinWorkerEntry]>) {
			registerBuiltinWorker(id, entry);
		}
		return;
	}
	for (const [id, entry] of Object.entries(entries as Record<string, BuiltinWorkerEntry>)) {
		registerBuiltinWorker(id, entry);
	}
}

export function listBuiltinWorkers(): string[] {
	const g = globalThis as Record<string, unknown>;
	const reg = g[BUILTIN_WORKERS_KEY];
	if (!reg) return [];
	if (reg instanceof Map) {
		return [...reg.keys()].map(String);
	}
	if (typeof reg === 'object') {
		return Object.keys(reg as Record<string, unknown>);
	}
	return [];
}

function isShippedBuiltinWorkerPath(moduleId: string, entryPath: string): boolean {
	if (process.env.SAUCE_WORKER_PREFER_DISK === '1') {
		return false;
	}
	const clean = entryPath.trim();
	if (!clean || clean === 'builtin' || clean === `builtin:${moduleId}`) {
		return true;
	}
	const norm = path.resolve(clean).replace(/\\/g, '/');
	const escapedId = moduleId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	if (new RegExp(`/dist/modules/${escapedId}/worker\\.(?:mjs|js)$`).test(norm)) {
		return true;
	}
	const dataHome = (process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share')).replace(
		/\\/g,
		'/'
	);
	const execDir = path.dirname(process.execPath).replace(/\\/g, '/');
	const shippedCandidates = [
		`${dataHome.replace(/\/+$/, '')}/sauce/modules/${moduleId}/worker.mjs`,
		`${dataHome.replace(/\/+$/, '')}/sauce/modules/${moduleId}/worker.js`,
		`/usr/share/sauce/modules/${moduleId}/worker.mjs`,
		`/usr/share/sauce/modules/${moduleId}/worker.js`,
		`${execDir}/modules/${moduleId}/worker.mjs`,
		`${execDir}/modules/${moduleId}/worker.js`
	];
	return shippedCandidates.includes(norm);
}

function sendFrame(frame: Record<string, unknown>): void {
	try {
		process.stdout.write(`${JSON.stringify(frame)}\n`);
	} catch (err) {
		try {
			const fallback = {
				type: frame.type ?? 'log',
				...(frame.id !== undefined ? { id: frame.id } : {}),
				error: `Worker serialization error: ${err instanceof Error ? err.message : String(err)}`
			};
			process.stdout.write(`${JSON.stringify(fallback)}\n`);
		} catch {
			// ignore broken stdout pipe
		}
	}
}

async function unloadModule(moduleId: string): Promise<void> {
	const existing = services.get(moduleId);
	if (!existing) return;
	services.delete(moduleId);
	if (typeof existing.dispose === 'function') {
		try {
			await existing.dispose();
		} catch (err) {
			process.stderr.write(
				`[sauce-core] Error disposing worker module "${moduleId}": ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`
			);
		}
	}
}

let lifecycleQueue: Promise<unknown> = Promise.resolve();

/** Serializes load/unload/shutdown so concurrent hot-reload frames cannot race. */
function enqueueLifecycle<T>(task: () => Promise<T>): Promise<T> {
	const run = lifecycleQueue.then(task, task);
	lifecycleQueue = run.catch(() => {});
	return run;
}

async function loadModule(
	moduleId: string,
	entryPath = ''
): Promise<{ moduleId: string; source: 'builtin' | 'disk' }> {
	await unloadModule(moduleId);

	const builtinFactory = getBuiltinWorker(moduleId);
	let factory: WorkerServiceFactory;
	let source: 'builtin' | 'disk';

	if (builtinFactory && isShippedBuiltinWorkerPath(moduleId, entryPath)) {
		factory = builtinFactory;
		source = 'builtin';
	} else {
		const cleanEntry = entryPath.trim();
		if (!cleanEntry) {
			throw new Error(`loadModule requires entryPath for non-builtin worker "${moduleId}".`);
		}
		const href = `${pathToFileURL(cleanEntry).href}?v=${++loadSeq}`;
		const mod = (await import(href)) as BuiltinWorkerEntry;
		const loadedFactory = extractWorkerFactory(mod);
		if (!loadedFactory) {
			throw new Error(
				`Worker entry "${cleanEntry}" must export createWorkerService(ctx) or default function.`
			);
		}
		factory = loadedFactory;
		source = 'disk';
	}

	const ctx: WorkerServiceContext = {
		moduleId,
		emit(topic: string, payload?: unknown) {
			sendFrame({ type: 'event', service: moduleId, topic, payload });
		},
		invokeHost<T = unknown>(
			method: string,
			payload: Record<string, unknown> = {},
			timeoutMs = 15_000
		): Promise<T> {
			const id = `rpc-${++rpcSeq}`;
			return new Promise<T>((resolve, reject) => {
				const timer =
					timeoutMs > 0
						? // sauce-lint-allow core/no-raw-js-timers: host RPC timeout tracked in pendingRpcs and cleared on reply/shutdown
							setTimeout(() => {
								pendingRpcs.delete(id);
								reject(new Error(`Host RPC "${moduleId}.${method}" timed out after ${timeoutMs}ms`));
							}, timeoutMs)
						: undefined;
				pendingRpcs.set(id, {
					resolve: resolve as (value: unknown) => void,
					reject,
					timer
				});
				sendFrame({ type: 'rpc', id, service: moduleId, method, payload });
			});
		}
	};

	const raw = await factory(ctx);
	let methods: Record<string, WorkerMethod> = {};
	let dispose: (() => void | Promise<void>) | undefined;

	if (raw && typeof raw === 'object' && 'methods' in raw && raw.methods && typeof raw.methods === 'object') {
		const handle = raw as WorkerServiceHandle;
		methods = { ...handle.methods };
		dispose = typeof handle.dispose === 'function' ? () => handle.dispose!() : undefined;
	} else if (raw && typeof raw === 'object') {
		for (const [k, v] of Object.entries(raw)) {
			if (k === 'dispose' && typeof v === 'function') {
				dispose = v as () => void | Promise<void>;
			} else if (typeof v === 'function') {
				methods[k] = v as WorkerMethod;
			}
		}
	}

	services.set(moduleId, { methods, dispose });
	return { moduleId, source };
}

async function shutdownAll(): Promise<void> {
	if (shuttingDown) return;
	shuttingDown = true;
	for (const pending of pendingRpcs.values()) {
		if (pending.timer) clearTimeout(pending.timer);
		pending.reject(new Error('Worker shutting down'));
	}
	pendingRpcs.clear();
	for (const id of [...services.keys()]) {
		await unloadModule(id);
	}
}

async function handleFrame(msg: Record<string, unknown>): Promise<void> {
	const type = String(msg.type ?? '');
	const id = msg.id;

	if (type === 'ping') {
		sendFrame({
			type: 'reply',
			id,
			result: { ok: true, pid: process.pid, builtinModules: listBuiltinWorkers() }
		});
		return;
	}

	if (type === 'loadModule') {
		try {
			const moduleId = String(msg.moduleId ?? '').trim();
			const entryPath = String(msg.entryPath ?? '').trim();
			if (!moduleId || (!entryPath && !getBuiltinWorker(moduleId))) {
				throw new Error('loadModule requires moduleId and entryPath');
			}
			const result = await enqueueLifecycle(() => loadModule(moduleId, entryPath));
			sendFrame({ type: 'reply', id, result });
		} catch (err) {
			sendFrame({
				type: 'reply',
				id,
				error: err instanceof Error ? err.message : String(err)
			});
		}
		return;
	}

	if (type === 'unloadModule') {
		try {
			const moduleId = String(msg.moduleId ?? '').trim();
			await enqueueLifecycle(() => unloadModule(moduleId));
			sendFrame({ type: 'reply', id, result: { ok: true } });
		} catch (err) {
			sendFrame({
				type: 'reply',
				id,
				error: err instanceof Error ? err.message : String(err)
			});
		}
		return;
	}

	if (type === 'call') {
		const service = String(msg.service ?? '');
		const method = String(msg.method ?? '');
		const args = Array.isArray(msg.args) ? msg.args : [];
		const reg = services.get(service);
		const fn = reg?.methods?.[method];
		if (typeof fn !== 'function') {
			sendFrame({
				type: 'reply',
				id,
				error: reg
					? `Unknown worker method "${service}.${method}"`
					: `Worker module "${service}" is not loaded`
			});
			return;
		}
		try {
			const result = await fn(...args);
			sendFrame({ type: 'reply', id, result });
		} catch (err) {
			sendFrame({
				type: 'reply',
				id,
				error: err instanceof Error ? err.message : String(err)
			});
		}
		return;
	}

	if (type === 'rpcReply') {
		const reqId = String(msg.id ?? '');
		const entry = pendingRpcs.get(reqId);
		if (!entry) return;
		pendingRpcs.delete(reqId);
		if (entry.timer) clearTimeout(entry.timer);
		if (typeof msg.error === 'string' && msg.error) {
			entry.reject(new Error(msg.error));
		} else {
			entry.resolve(msg.result);
		}
		return;
	}

	if (type === 'shutdown') {
		await enqueueLifecycle(() => shutdownAll());
		if (id !== undefined) {
			sendFrame({ type: 'reply', id, result: { ok: true } });
		}
		process.exit(0);
	}
}

function resolveAutoStart(): boolean {
	const g = globalThis as Record<string, unknown>;
	if (typeof g[AUTOSTART_OVERRIDE_KEY] === 'boolean') {
		return Boolean(g[AUTOSTART_OVERRIDE_KEY]);
	}
	const metaMain = (import.meta as { main?: boolean }).main;
	if (typeof metaMain === 'boolean') {
		return metaMain;
	}
	const argv1 = process.argv[1];
	if (!argv1) return false;
	try {
		return pathToFileURL(path.resolve(argv1)).href === import.meta.url;
	} catch {
		return false;
	}
}

export const autoStart: boolean = resolveAutoStart();

export function startSauceCoreWorker(): boolean {
	if (started) return false;
	started = true;
	shuttingDown = false;

	process.on('uncaughtException', (err) => {
		process.stderr.write(`[sauce-core] uncaughtException: ${err.stack ?? err.message}\n`);
		process.exit(1);
	});

	process.on('unhandledRejection', (reason) => {
		process.stderr.write(
			`[sauce-core] unhandledRejection: ${reason instanceof Error ? reason.stack ?? reason.message : String(reason)}\n`
		);
	});

	const handleTermSignal = () => {
		void enqueueLifecycle(() => shutdownAll()).finally(() => {
			process.exit(0);
		});
	};
	process.on('SIGTERM', handleTermSignal);
	process.on('SIGINT', handleTermSignal);

	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on('line', (raw) => {
		const line = raw.trim();
		if (!line) return;
		let parsed: Record<string, unknown>;
		try {
			parsed = JSON.parse(line) as Record<string, unknown>;
		} catch {
			return;
		}
		void handleFrame(parsed).catch((err) => {
			process.stderr.write(
				`[sauce-core] handleFrame error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`
			);
		});
	});

	rl.on('close', () => {
		void enqueueLifecycle(() => shutdownAll()).finally(() => {
			process.exit(0);
		});
	});

	sendFrame({ type: 'ready', pid: process.pid });
	return true;
}

if (autoStart) {
	startSauceCoreWorker();
}
