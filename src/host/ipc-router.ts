/**
 * Layer-1 Dynamic IPC Router & Pub-Sub Broadcaster (`HostIpcRouter`).
 *
 * - Target table is populated exclusively by active modules + built-in `host` target.
 * - Preserves JSON-RPC `id` across every response (success, error, list, ping).
 * - Enforces target-agnostic security invariants: NEVER registers or dispatches
 *   unauthenticated bypass/force-reset IPC methods on any target.
 * - Pure TypeScript with zero GJS/socket coupling; integrates cleanly with Unix socket servers.
 */

import type {
	DoctorReport,
	IpcActionDescriptor,
	IpcActionMetaMap,
	IpcHandlerMap
} from './types.ts';

/** Standard IPC request payload (supports both `{ target, fn, args }` and JSON-RPC `{ id, target, method, params }`). */
export interface HostIpcRequest {
	id?: string | number;
	target?: string;
	fn?: string;
	method?: string;
	args?: unknown[];
	params?: unknown[];
	op?: 'call' | 'list' | 'ping';
}

/** Standard IPC response payload preserving JSON-RPC `id` when present on the request. */
export interface HostIpcResponse<T = unknown> {
	id?: string | number;
	ok: boolean;
	result?: T;
	error?: string;
	code?: 'UNKNOWN_TARGET' | 'UNKNOWN_METHOD' | 'BAD_REQUEST' | 'HANDLER_ERROR' | 'FORBIDDEN';
}

/** Structured pub-sub event frame emitted by `broadcast()`. */
export interface HostIpcEventFrame<T = unknown> {
	readonly event: string;
	readonly data: T;
	readonly timestamp: number;
}

/** Target summary returned by `listTargetInfos()`. */
export interface HostIpcTargetInfo {
	readonly target: string;
	readonly methods: readonly string[];
}

/** Actions supplied by `ShellHost` to power the built-in `host` IPC target. */
export interface HostBuiltinIpcActions {
	status(): unknown | Promise<unknown>;
	modules(): unknown | Promise<unknown>;
	reload(id: string): unknown | Promise<unknown>;
	enable(id: string): unknown | Promise<unknown>;
	disable(id: string): unknown | Promise<unknown>;
	doctor(): DoctorReport | Promise<DoctorReport>;
	/** Optional security guard returning `true` when `id` must not be disabled or reloaded over IPC. */
	isModuleProtected?: (id: string, op: 'disable' | 'reload') => boolean;
}

/**
 * Target-agnostic security deny-list of privileged bypass method names that must NEVER
 * be exposed over local IPC by any target under any circumstances.
 */
const FORBIDDEN_IPC_METHODS: ReadonlySet<string> = new Set([
	'unlock',
	'force-unlock',
	'forceunlock',
	'force-reset',
	'forcereset',
	'bypass'
]);

function isForbiddenEndpoint(_target: string, method: string): boolean {
	return FORBIDDEN_IPC_METHODS.has(method.toLowerCase());
}

/**
 * Dynamic IPC target router and topic pub-sub broadcaster for the Layer-1 Host Runtime.
 */
const NON_BINDABLE_METHODS = new Set([
	'status',
	'list',
	'help',
	'ping',
	'version',
	'inspect',
	'get',
	'info',
	'sources',
	'fonts',
	'check'
]);

function humanizeIpcAction(target: string, method: string): string {
	const cleanTarget = target.split('/').pop() ?? target;
	const tLabel = cleanTarget
		.replace(/[-_]+/g, ' ')
		.replace(/\b\w/g, (c) => c.toUpperCase());
	const mLabel = method
		.replace(/([a-z])([A-Z])/g, '$1 $2')
		.replace(/[-_]+/g, ' ')
		.replace(/\b\w/g, (c) => c.toUpperCase());
	return `${tLabel}: ${mLabel}`;
}

export class HostIpcRouter {
	private readonly targets = new Map<string, IpcHandlerMap>();
	private readonly targetMeta = new Map<string, IpcActionMetaMap>();
	private readonly listeners = new Set<() => void>();
	private readonly subscribers = new Map<string, Set<(frame: HostIpcEventFrame) => void>>();
	private externalBroadcaster: ((topic: string, data: unknown) => number) | null = null;
	private moduleProtectionGuard: ((id: string, op: 'disable' | 'reload') => boolean) | null = null;
	private allowedEndpoints: Map<string, ReadonlySet<string>> | null = null;

	/**
	 * Attaches an optional external transport broadcaster (e.g. a Unix socket server's
	 * `broadcast(topic, data)`) so `router.broadcast()` fans out to connected IPC clients too.
	 */
	setExternalBroadcaster(fn: ((topic: string, data: unknown) => number) | null): void {
		this.externalBroadcaster = fn;
	}

	/**
	 * Installs a security guard queried before dispatching `host.disable` or `host.reload`
	 * so active security-critical modules (such as `lock`) cannot be unloaded or bypassed via IPC.
	 */
	setModuleProtectionGuard(
		guard: ((id: string, op: 'disable' | 'reload') => boolean) | null
	): void {
		this.moduleProtectionGuard = guard;
	}

	/**
	 * Restricts exposed IPC endpoints to an explicit `{ [target]: methods[] }` allowlist
	 * (used e.g. on `shell-lock.sock` so privileged mutation commands are never exposed).
	 * Pass `null` to clear the allowlist.
	 */
	setAllowedEndpoints(allowlist: Record<string, readonly string[]> | null): void {
		if (!allowlist) {
			this.allowedEndpoints = null;
			return;
		}
		const normalized = new Map<string, ReadonlySet<string>>();
		for (const [target, methods] of Object.entries(allowlist)) {
			const cleanTarget = target.trim().toLowerCase();
			if (!cleanTarget) continue;
			normalized.set(
				cleanTarget,
				new Set(methods.map((m) => m.trim().toLowerCase()).filter(Boolean))
			);
		}
		this.allowedEndpoints = normalized;
	}

	private isEndpointAllowed(target: string, method: string): boolean {
		if (!this.allowedEndpoints) return true;
		const allowedMethods = this.allowedEndpoints.get(target.toLowerCase());
		return Boolean(allowedMethods && allowedMethods.has(method.toLowerCase()));
	}

	private isProtectedHostModuleOp(target: string, method: string, moduleId: string): boolean {
		if (target.toLowerCase() !== 'host') return false;
		const op = method.toLowerCase();
		if (op !== 'disable' && op !== 'reload') return false;
		const cleanMod = moduleId.trim().toLowerCase();
		if (!cleanMod) return false;
		return Boolean(this.moduleProtectionGuard?.(cleanMod, op));
	}

	/**
	 * Registers IPC command handlers for `target` (typically a module ID).
	 * Throws immediately if any handler violates host security invariants (e.g. `lock.unlock`).
	 * Returns a disposer function that removes this target cleanly.
	 */
	registerTarget(target: string, handlers: IpcHandlerMap, meta?: IpcActionMetaMap): () => void {
		const cleanTarget = target.trim();
		if (!cleanTarget) {
			throw new Error('IPC target name must be a non-empty string.');
		}

		const safeHandlers: IpcHandlerMap = {};
		for (const [method, fn] of Object.entries(handlers)) {
			if (isForbiddenEndpoint(cleanTarget, method)) {
				throw new Error(
					`Security policy forbids registering privileged IPC endpoint "${cleanTarget}.${method}".`
				);
			}
			if (typeof fn === 'function') {
				safeHandlers[method] = fn;
			}
		}

		this.targets.set(cleanTarget, safeHandlers);
		if (meta) this.targetMeta.set(cleanTarget, meta);
		else this.targetMeta.delete(cleanTarget);
		this.notifyListeners();

		return () => {
			if (this.targets.get(cleanTarget) === safeHandlers) {
				this.targets.delete(cleanTarget);
				this.targetMeta.delete(cleanTarget);
				this.notifyListeners();
			}
		};
	}

	/** Removes `target` from the IPC routing table. */
	unregisterTarget(target: string): void {
		const deleted = this.targets.delete(target);
		this.targetMeta.delete(target);
		if (deleted) this.notifyListeners();
	}

	/** Subscribes to IPC target registry changes (register / unregister). */
	onTargetsChanged(listener: () => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private notifyListeners(): void {
		for (const fn of this.listeners) {
			try {
				fn();
			} catch {
				// ignore listener errors
			}
		}
	}

	/** Returns rich, discoverable IPC action descriptors for every active target & method. */
	listActions(): IpcActionDescriptor[] {
		const out: IpcActionDescriptor[] = [];
		for (const target of [...this.targets.keys()].sort()) {
			if (target === 'host' || target === 'config' || target === 'hooks') continue;
			const handlers = this.targets.get(target)!;
			const metaMap = this.targetMeta.get(target);
			for (const method of Object.keys(handlers).sort()) {
				if (!this.isEndpointAllowed(target, method)) continue;
				const meta = metaMap?.[method];
				const bindable =
					typeof meta?.bindable === 'boolean'
						? meta.bindable
						: !NON_BINDABLE_METHODS.has(method.toLowerCase());
				out.push({
					target,
					method,
					command: `sauce call ${target} ${method}`,
					label: meta?.label || humanizeIpcAction(target, method),
					...(meta?.description ? { description: meta.description } : {}),
					...(meta?.argsHint ? { argsHint: meta.argsHint } : {}),
					bindable
				});
			}
		}
		return out;
	}

	/** Returns `true` if `target` is currently registered (and has at least one allowed method). */
	hasTarget(target: string): boolean {
		const handlers = this.targets.get(target);
		if (!handlers) return false;
		if (!this.allowedEndpoints) return true;
		return Object.keys(handlers).some((m) => this.isEndpointAllowed(target, m));
	}

	/** Returns a sorted map of `{ [target]: methods[] }` for all currently active targets. */
	listTargets(): Record<string, string[]> {
		const out: Record<string, string[]> = {};
		for (const target of [...this.targets.keys()].sort()) {
			const handlers = this.targets.get(target)!;
			const methods = Object.keys(handlers)
				.filter((m) => this.isEndpointAllowed(target, m))
				.sort();
			if (methods.length > 0) {
				out[target] = methods;
			}
		}
		return out;
	}

	/** Returns structured target/method info list (compatible with `svelte-gjs/ipc` dispatchers). */
	listTargetInfos(): HostIpcTargetInfo[] {
		const out: HostIpcTargetInfo[] = [];
		for (const target of [...this.targets.keys()].sort()) {
			const handlers = this.targets.get(target)!;
			const methods = Object.keys(handlers)
				.filter((m) => this.isEndpointAllowed(target, m))
				.sort();
			if (methods.length > 0) {
				out.push({ target, methods });
			}
		}
		return out;
	}

	/**
	 * Registers the built-in `host` IPC target (`status`, `modules`,
	 * `reload`, `enable`, `disable`, `check`, `doctor`).
	 */
	registerHostBuiltins(actions: HostBuiltinIpcActions): () => void {
		const prevGuard = this.moduleProtectionGuard;
		const guard = actions.isModuleProtected ?? null;
		if (guard) {
			this.moduleProtectionGuard = guard;
		}
		const disposeTarget = this.registerTarget('host', {
			status: () => actions.status(),
			modules: () => actions.modules(),
			reload: (id?: string) => {
				if (!id || !id.trim()) throw new Error('Usage: host reload <module-id>');
				const cleanId = id.trim();
				if (this.isProtectedHostModuleOp('host', 'reload', cleanId)) {
					throw new Error(
						`Security policy forbids IPC host.reload on protected module "${cleanId}".`
					);
				}
				return actions.reload(cleanId);
			},
			enable: (id?: string) => {
				if (!id || !id.trim()) throw new Error('Usage: host enable <module-id>');
				return actions.enable(id.trim());
			},
			disable: (id?: string) => {
				if (!id || !id.trim()) throw new Error('Usage: host disable <module-id>');
				const cleanId = id.trim();
				if (this.isProtectedHostModuleOp('host', 'disable', cleanId)) {
					throw new Error(
						`Security policy forbids IPC host.disable on protected module "${cleanId}".`
					);
				}
				return actions.disable(cleanId);
			},
			doctor: () => actions.doctor(),
			check: () => actions.doctor()
		});
		return () => {
			disposeTarget();
			if (guard && this.moduleProtectionGuard === guard) {
				this.moduleProtectionGuard = prevGuard;
			}
		};
	}

	/**
	 * Dispatches a single IPC request (object or raw JSON line) while preserving JSON-RPC `id`.
	 */
	async dispatch(raw: HostIpcRequest | string): Promise<HostIpcResponse> {
		let req: HostIpcRequest;
		if (typeof raw === 'string') {
			try {
				req = JSON.parse(raw) as HostIpcRequest;
			} catch {
				return { ok: false, code: 'BAD_REQUEST', error: 'Invalid JSON payload' };
			}
		} else {
			req = raw;
		}

		if (!req || typeof req !== 'object') {
			return { ok: false, code: 'BAD_REQUEST', error: 'IPC request must be an object' };
		}

		const id = req.id;
		const reply = <T>(payload: HostIpcResponse<T>): HostIpcResponse<T> =>
			id === undefined ? payload : { id, ...payload };

		if (req.op === 'ping' || (!req.target && (req.method === 'ping' || req.fn === 'ping'))) {
			return reply({ ok: true, result: { pong: true } });
		}

		if (
			req.target === '__list__' ||
			req.op === 'list' ||
			(!req.target && (req.method === 'list' || req.fn === 'list'))
		) {
			return reply({ ok: true, result: this.listTargets() });
		}

		let targetName = typeof req.target === 'string' ? req.target.trim() : '';
		let methodName =
			typeof req.fn === 'string'
				? req.fn.trim()
				: typeof req.method === 'string'
					? req.method.trim()
					: '';

		// Support dotted JSON-RPC method names like `{ method: "host.status" }`
		if (!targetName && methodName.includes('.')) {
			const dot = methodName.indexOf('.');
			targetName = methodName.slice(0, dot).trim();
			methodName = methodName.slice(dot + 1).trim();
		}

		if (!targetName) {
			return reply({ ok: false, code: 'BAD_REQUEST', error: 'Missing IPC target' });
		}

		if (!methodName) {
			const methods = Object.keys(this.targets.get(targetName) ?? {}).sort().join(', ');
			return reply({
				ok: false,
				code: 'BAD_REQUEST',
				error: methods
					? `Missing method for target "${targetName}". Available: ${methods}`
					: `Missing method for target "${targetName}"`
			});
		}

		if (isForbiddenEndpoint(targetName, methodName)) {
			return reply({
				ok: false,
				code: 'FORBIDDEN',
				error: `IPC endpoint "${targetName}.${methodName}" is disabled by host security policy.`
			});
		}

		if (!this.isEndpointAllowed(targetName, methodName)) {
			return reply({
				ok: false,
				code: 'FORBIDDEN',
				error: `IPC endpoint "${targetName}.${methodName}" is disabled by restricted socket policy.`
			});
		}

		const rawArgs = Array.isArray(req.args)
			? req.args
			: Array.isArray(req.params)
				? req.params
				: [];
		const strArgs = rawArgs.map((a) => String(a));

		if (
			strArgs.length > 0 &&
			this.isProtectedHostModuleOp(targetName, methodName, strArgs[0])
		) {
			return reply({
				ok: false,
				code: 'FORBIDDEN',
				error: `IPC endpoint "${targetName}.${methodName}" is disabled for protected module "${strArgs[0].trim()}" by host security policy.`
			});
		}

		const group = this.targets.get(targetName);
		if (!group) {
			const avail = Object.keys(this.listTargets()).join(', ');
			return reply({
				ok: false,
				code: 'UNKNOWN_TARGET',
				error: avail
					? `Unknown IPC target "${targetName}". Available: ${avail}`
					: `Unknown IPC target "${targetName}"`
			});
		}

		const handler = Object.hasOwn(group, methodName) ? group[methodName] : undefined;
		if (typeof handler !== 'function') {
			const methods = Object.keys(group)
				.filter((m) => this.isEndpointAllowed(targetName, m))
				.sort()
				.join(', ');
			return reply({
				ok: false,
				code: 'UNKNOWN_METHOD',
				error: `Unknown method "${targetName}.${methodName}". Available: ${methods}`
			});
		}

		try {
			const result = await handler(...strArgs);
			return reply({ ok: true, result: result === undefined ? 'ok' : result });
		} catch (err) {
			return reply({
				ok: false,
				code: 'HANDLER_ERROR',
				error: err instanceof Error ? err.message : String(err)
			});
		}
	}

	/**
	 * Subscribes a local listener to pub-sub topic `topic` (or `'*'` for all topics).
	 * Returns an unsubscribe function.
	 */
	subscribe<T = unknown>(
		topic: string,
		listener: (frame: HostIpcEventFrame<T>) => void
	): () => void {
		let set = this.subscribers.get(topic);
		if (!set) {
			set = new Set();
			this.subscribers.set(topic, set);
		}
		const wrapped = listener as (frame: HostIpcEventFrame) => void;
		set.add(wrapped);
		return () => {
			const cur = this.subscribers.get(topic);
			if (!cur) return;
			cur.delete(wrapped);
			if (cur.size === 0) this.subscribers.delete(topic);
		};
	}

	/**
	 * Publishes an event frame to all matching local subscribers (exact topic + `'*'`)
	 * and to any attached external socket server broadcaster.
	 */
	broadcast<T = unknown>(topic: string, data: T): number {
		const frame: HostIpcEventFrame<T> = {
			event: topic,
			data,
			timestamp: Date.now()
		};
		let delivered = 0;

		const exact = this.subscribers.get(topic);
		if (exact) {
			for (const cb of [...exact]) {
				try {
					cb(frame);
					delivered++;
				} catch {
					// Isolate subscriber errors
				}
			}
		}

		if (topic !== '*') {
			const wildcard = this.subscribers.get('*');
			if (wildcard) {
				for (const cb of [...wildcard]) {
					try {
						cb(frame);
						delivered++;
					} catch {
						// Isolate subscriber errors
					}
				}
			}
		}

		if (this.externalBroadcaster) {
			try {
				delivered += this.externalBroadcaster(topic, data);
			} catch {
				// Ignore transport errors
			}
		}

		return delivered;
	}

	/** Clears all registered IPC targets and local pub-sub subscribers. */
	clear(): void {
		this.targets.clear();
		this.subscribers.clear();
	}
}
