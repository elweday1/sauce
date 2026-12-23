/**
 * Layer-1 Dynamic IPC Router & Pub-Sub Broadcaster (`HostIpcRouter`).
 *
 * - Target table is populated exclusively by active modules + built-in `host` target.
 * - Preserves JSON-RPC `id` across every response (success, error, list, ping).
 * - Enforces target-agnostic security invariants: NEVER registers or dispatches
 *   unauthenticated bypass/force-reset IPC methods on any target.
 * - Pure TypeScript with zero GJS/socket coupling; integrates cleanly with Unix socket servers.
 */

import { isDestructiveCall } from './command-schema.ts';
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
	code?:
		| 'UNKNOWN_TARGET'
		| 'UNKNOWN_METHOD'
		| 'BAD_REQUEST'
		| 'HANDLER_ERROR'
		| 'FORBIDDEN'
		| 'HYDRATION_FAILED';
	suggestions?: readonly string[];
	hint?: string;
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

/** Detailed target summary entry returned by `describe()` when no target is selected. */
export interface IpcTargetSummary {
	readonly target: string;
	readonly methodCount: number;
	readonly methods: readonly string[];
}

/** Result returned by `HostIpcRouter.describe()`. */
export interface IpcDescribeResult {
	readonly targets?: readonly IpcTargetSummary[];
	readonly dormantTargets?: readonly string[];
	readonly dormant?: boolean;
	readonly target?: string;
	readonly methods?: readonly IpcActionDescriptor[];
}

/** Actions supplied by `ShellHost` to power the built-in `host` IPC target. */
export interface HostBuiltinIpcActions {
	status(format?: string): unknown | Promise<unknown>;
	modules(format?: string): unknown | Promise<unknown>;
	reload(id: string): unknown | Promise<unknown>;
	enable(id: string): unknown | Promise<unknown>;
	disable(id: string): unknown | Promise<unknown>;
	/** Optional first-class module fork handler copying a built-in module into `~/.config/sauce/modules/<id>/`. */
	fork?: (id: string) => unknown | Promise<unknown>;
	doctor(): DoctorReport | Promise<DoctorReport>;
	/** Optional live completion provider for shell tab-completion (`targets`, `methods`, `settings`, `modules`, `pages`). */
	complete?: (kind: string, prefix?: string, arg?: string) => string[] | Promise<string[]>;
	/** Optional unified schema exporter (`json` | `compact` | `gbnf`) for fast-path and external planners. */
	schema?: (format?: string, filter?: string, section?: string) => unknown | Promise<unknown>;
	/** Optional unified live capability/setting search and overview provider. */
	find?: (query?: string, format?: string, limit?: string) => unknown | Promise<unknown>;
	/** Optional natural-language batch command executor (`query`, `dryRun`, `force`, `format`). */
	do?: (
		query?: string,
		dryRun?: string,
		force?: string,
		format?: string
	) => unknown | Promise<unknown>;
	/** Optional transactional undo handler reverting recent setting mutations. */
	undo?: (format?: string) => unknown | Promise<unknown>;
	/** Optional supervised `sauce-core` Node.js worker status & restart handlers. */
	workerStatus?: () => unknown | Promise<unknown>;
	workerRestart?: () => unknown | Promise<unknown>;
	/** Optional on-demand module lifecycle handlers (`host hydrate`, `host dehydrate`, `host dormancy-status`). */
	hydrate?: (id: string) => unknown | Promise<unknown>;
	dehydrate?: (id: string) => unknown | Promise<unknown>;
	dormancyStatus?: () => unknown | Promise<unknown>;
	/** Optional security guard returning `true` when `id` must not be disabled, reloaded, or dehydrated over IPC. */
	isModuleProtected?: (id: string, op: 'disable' | 'reload' | 'dehydrate') => boolean;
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

function splitTopLevelParams(paramList: string): string[] {
	const out: string[] = [];
	let cur = '';
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let quote: string | null = null;
	let escaped = false;

	for (let i = 0; i < paramList.length; i++) {
		const ch = paramList[i]!;
		if (quote) {
			cur += ch;
			if (escaped) {
				escaped = false;
			} else if (ch === '\\') {
				escaped = true;
			} else if (ch === quote) {
				quote = null;
			}
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') {
			quote = ch;
			cur += ch;
			continue;
		}
		if (ch === '(') paren++;
		else if (ch === ')' && paren > 0) paren--;
		else if (ch === '[') bracket++;
		else if (ch === ']' && bracket > 0) bracket--;
		else if (ch === '{') brace++;
		else if (ch === '}' && brace > 0) brace--;
		else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
			if (cur.trim()) out.push(cur.trim());
			cur = '';
			continue;
		}
		cur += ch;
	}
	if (cur.trim()) out.push(cur.trim());
	return out;
}

function findTopLevelEquals(param: string): number {
	let paren = 0;
	let bracket = 0;
	let brace = 0;
	let quote: string | null = null;
	let escaped = false;

	for (let i = 0; i < param.length; i++) {
		const ch = param[i]!;
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') {
			quote = ch;
			continue;
		}
		if (ch === '(') paren++;
		else if (ch === ')' && paren > 0) paren--;
		else if (ch === '[') bracket++;
		else if (ch === ']' && bracket > 0) bracket--;
		else if (ch === '{') brace++;
		else if (ch === '}' && brace > 0) brace--;
		else if (ch === '=' && param[i + 1] !== '>' && paren === 0 && bracket === 0 && brace === 0) {
			return i;
		}
	}
	return -1;
}

function extractInlineUsageArgs(fnSource: string): string | undefined {
	const usageMatch = fnSource.match(/Usage:\s*([^\n'"`]+)/);
	if (!usageMatch) return undefined;
	const argPart = usageMatch[1]!.match(/([<[].*)$/);
	if (!argPart) return undefined;
	const clean = argPart[1]!.trim();
	return clean || undefined;
}

/**
 * Extracts a CLI parameter usage hint (e.g. `<moduleId> [key] [value]`) from a handler function.
 * Supports method shorthand, arrow functions, defaults (`[arg]`), rest args (`[arg...]`), and
 * falls back cleanly to inline `Usage: ...` strings when needed.
 */
export function extractParamHint(fn: unknown): string | undefined {
	if (typeof fn !== 'function') return undefined;
	let src: string;
	try {
		src = Function.prototype.toString.call(fn).trim();
	} catch {
		return undefined;
	}
	if (!src) return undefined;

	const singleArrow = src.match(/^(?:async\s+)?([A-Za-z_$][\w$]*)\s*=>/);
	if (singleArrow) {
		return `<${singleArrow[1]}>`;
	}

	const openIdx = src.indexOf('(');
	if (openIdx < 0) return extractInlineUsageArgs(src);

	let depth = 0;
	let closeIdx = -1;
	let quote: string | null = null;
	let escaped = false;
	for (let i = openIdx; i < src.length; i++) {
		const ch = src[i]!;
		if (quote) {
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === quote) quote = null;
			continue;
		}
		if (ch === '\'' || ch === '"' || ch === '`') {
			quote = ch;
			continue;
		}
		if (ch === '(') depth++;
		else if (ch === ')') {
			depth--;
			if (depth === 0) {
				closeIdx = i;
				break;
			}
		}
	}
	if (closeIdx < 0) return extractInlineUsageArgs(src);

	const inside = src.slice(openIdx + 1, closeIdx).trim();
	if (!inside) {
		return extractInlineUsageArgs(src);
	}

	const parts = splitTopLevelParams(inside);
	const tokens: string[] = [];
	let restOnly = parts.length === 1;

	for (const part of parts) {
		let work = part.trim();
		const isRest = work.startsWith('...');
		if (isRest) work = work.slice(3).trim();
		if (!isRest) restOnly = false;

		const eqIdx = findTopLevelEquals(work);
		const hasDefault = eqIdx >= 0;
		let rawName = (hasDefault ? work.slice(0, eqIdx) : work).trim();
		let isOptional = hasDefault;
		if (rawName.endsWith('?')) {
			isOptional = true;
			rawName = rawName.slice(0, -1).trim();
		}

		// Skip destructured object/array params cleanly
		if (!rawName || rawName.startsWith('{') || rawName.startsWith('[')) {
			continue;
		}
		if (!/^[A-Za-z_$][\w$]*$/.test(rawName)) {
			continue;
		}

		if (isRest) {
			tokens.push(`[${rawName}...]`);
		} else if (isOptional) {
			tokens.push(`[${rawName}]`);
		} else {
			tokens.push(`<${rawName}>`);
		}
	}

	if (tokens.length === 0 || restOnly) {
		const usageHint = extractInlineUsageArgs(src);
		if (usageHint) return usageHint;
		if (restOnly && tokens[0] === '[args...]') return undefined;
	}
	return tokens.length > 0 ? tokens.join(' ') : undefined;
}

function levenshteinDistance(a: string, b: string): number {
	const al = a.length;
	const bl = b.length;
	if (al === 0) return bl;
	if (bl === 0) return al;
	const prev = new Array<number>(bl + 1);
	const curr = new Array<number>(bl + 1);
	for (let j = 0; j <= bl; j++) prev[j] = j;
	for (let i = 1; i <= al; i++) {
		curr[0] = i;
		for (let j = 1; j <= bl; j++) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			curr[j] = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
		}
		for (let j = 0; j <= bl; j++) prev[j] = curr[j]!;
	}
	return prev[bl]!;
}

export function suggestClosest(needle: string, candidates: readonly string[], max = 3): string[] {
	const cleanNeedle = needle.trim().toLowerCase();
	if (!cleanNeedle || candidates.length === 0) return [];
	const maxDist = Math.max(2, Math.floor(cleanNeedle.length / 3));

	const scored: Array<{ value: string; tier: number; dist: number }> = [];
	for (const cand of candidates) {
		const low = cand.toLowerCase();
		const dist = levenshteinDistance(cleanNeedle, low);
		if (low.startsWith(cleanNeedle) || cleanNeedle.startsWith(low)) {
			scored.push({ value: cand, tier: 0, dist });
		} else if (low.includes(cleanNeedle) || cleanNeedle.includes(low)) {
			scored.push({ value: cand, tier: 1, dist });
		} else if (dist <= maxDist) {
			scored.push({ value: cand, tier: 2, dist });
		}
	}

	scored.sort(
		(a, b) => a.tier - b.tier || a.dist - b.dist || a.value.localeCompare(b.value)
	);
	return scored.slice(0, max).map((s) => s.value);
}

export class HostIpcRouter {
	private readonly handlerTimeoutMs: number;
	private readonly targets = new Map<string, IpcHandlerMap>();
	private readonly targetMeta = new Map<string, IpcActionMetaMap>();
	private readonly dormantTargets = new Map<string, () => Promise<boolean>>();
	private readonly listeners = new Set<() => void>();
	private readonly subscribers = new Map<string, Set<(frame: HostIpcEventFrame) => void>>();
	private externalBroadcaster: ((topic: string, data: unknown) => number) | null = null;
	private moduleProtectionGuard: ((id: string, op: 'disable' | 'reload' | 'dehydrate') => boolean) | null = null;
	private allowedEndpoints: Map<string, ReadonlySet<string>> | null = null;

	constructor(options?: { handlerTimeoutMs?: number }) {
		this.handlerTimeoutMs = options?.handlerTimeoutMs ?? 15_000;
	}

	/**
	 * Attaches an optional external transport broadcaster (e.g. a Unix socket server's
	 * `broadcast(topic, data)`) so `router.broadcast()` fans out to connected IPC clients too.
	 */
	setExternalBroadcaster(fn: ((topic: string, data: unknown) => number) | null): void {
		this.externalBroadcaster = fn;
	}

	/**
	 * Installs a security guard queried before dispatching `host.disable`, `host.reload`, or
	 * `host.dehydrate` so active security-critical modules (such as `lock`) cannot be unloaded or bypassed via IPC.
	 */
	setModuleProtectionGuard(
		guard: ((id: string, op: 'disable' | 'reload' | 'dehydrate') => boolean) | null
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
		if (op !== 'disable' && op !== 'reload' && op !== 'dehydrate') return false;
		const cleanMod = moduleId.trim().toLowerCase();
		if (!cleanMod) return false;
		return Boolean(this.moduleProtectionGuard?.(cleanMod, op));
	}

	/**
	 * Registers a dormant activator for `target` so the first IPC call targeting it
	 * transparently hydrates the module before dispatching the request.
	 */
	registerDormantTarget(target: string, activator: () => boolean | Promise<boolean>): () => void {
		const cleanTarget = target.trim();
		if (!cleanTarget) {
			throw new Error('Dormant IPC target name must be a non-empty string.');
		}
		const wrapped = async (): Promise<boolean> => Boolean(await activator());
		this.dormantTargets.set(cleanTarget, wrapped);
		return () => {
			if (this.dormantTargets.get(cleanTarget) === wrapped) {
				this.dormantTargets.delete(cleanTarget);
			}
		};
	}

	/** Removes a dormant activator for `target`. */
	unregisterDormantTarget(target: string): void {
		this.dormantTargets.delete(target.trim());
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

		this.dormantTargets.delete(cleanTarget);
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

	private resolveTargetName(rawTarget: string): string | null {
		const clean = rawTarget.trim();
		if (!clean) return null;
		if (this.hasTarget(clean)) return clean;
		const lower = clean.toLowerCase();
		for (const key of this.targets.keys()) {
			if (key.toLowerCase() === lower && this.hasTarget(key)) {
				return key;
			}
		}
		return null;
	}

	private buildTargetMethodDescriptors(
		target: string,
		methodFilter?: string,
		includeArgsInCommand = false
	): IpcActionDescriptor[] {
		const handlers = this.targets.get(target);
		if (!handlers) return [];
		const metaMap = this.targetMeta.get(target);
		const allowedMethods = Object.keys(handlers)
			.filter((m) => this.isEndpointAllowed(target, m))
			.sort();

		let selected = allowedMethods;
		const cleanMethod = methodFilter?.trim();
		if (cleanMethod) {
			const exact = allowedMethods.find((m) => m === cleanMethod);
			const ci = exact ?? allowedMethods.find((m) => m.toLowerCase() === cleanMethod.toLowerCase());
			if (!ci) {
				const close = suggestClosest(cleanMethod, allowedMethods);
				const hint = close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : '';
				throw new Error(
					`Unknown method "${target}.${cleanMethod}".${hint} Available on "${target}": ${allowedMethods.join(', ')}.`
				);
			}
			selected = [ci];
		}

		return selected.map((method) => {
			const meta = metaMap?.[method];
			const argsHint =
				meta?.argsHint !== undefined
					? meta.argsHint || undefined
					: extractParamHint(handlers[method]);
			const bindable =
				typeof meta?.bindable === 'boolean'
					? meta.bindable
					: !NON_BINDABLE_METHODS.has(method.toLowerCase());
			const baseCommand = `sauce call ${target} ${method}`;
			const command =
				includeArgsInCommand && argsHint ? `${baseCommand} ${argsHint}` : baseCommand;
			return {
				target,
				method,
				command,
				label: meta?.label || humanizeIpcAction(target, method),
				...(meta?.description ? { description: meta.description } : {}),
				...(argsHint ? { argsHint } : {}),
				...(Array.isArray(meta?.phrases) && meta.phrases.length > 0 ? { phrases: meta.phrases } : {}),
				bindable
			};
		});
	}

	/** Returns rich, discoverable IPC action descriptors for every active target & method. */
	listActions(): IpcActionDescriptor[] {
		const out: IpcActionDescriptor[] = [];
		for (const target of [...this.targets.keys()].sort()) {
			if (target === 'host' || target === 'config' || target === 'hooks') continue;
			out.push(...this.buildTargetMethodDescriptors(target, undefined, false));
		}
		return out;
	}

	/** Returns structured IPC target/method introspection for `target` (or summary of all targets). */
	describe(target?: string, method?: string): IpcDescribeResult {
		let cleanTarget = target?.trim();
		let cleanMethod = method?.trim();
		if (!cleanTarget) {
			const dormantTargets = [...this.dormantTargets.keys()]
				.filter((k) => !this.targets.has(k))
				.sort();
			return {
				targets: this.listTargetInfos().map((info) => ({
					target: info.target,
					methodCount: info.methods.length,
					methods: info.methods
				})),
				...(dormantTargets.length > 0 ? { dormantTargets } : {})
			};
		}

		// Support dotted `target.method` syntax (e.g. `audio.volume`)
		if (!cleanMethod && cleanTarget.includes('.') && !this.hasTarget(cleanTarget)) {
			const dot = cleanTarget.indexOf('.');
			const tPart = cleanTarget.slice(0, dot).trim();
			const mPart = cleanTarget.slice(dot + 1).trim();
			if (tPart && mPart) {
				cleanTarget = tPart;
				cleanMethod = mPart;
			}
		}

		const resolved = this.resolveTargetName(cleanTarget);
		if (!resolved) {
			const dormantKey = this.dormantTargets.has(cleanTarget)
				? cleanTarget
				: [...this.dormantTargets.keys()].find(
						(k) => k.toLowerCase() === cleanTarget!.toLowerCase()
					);
			if (dormantKey) {
				return {
					target: dormantKey,
					dormant: true,
					methods: []
				};
			}
			const avail = [
				...new Set([...Object.keys(this.listTargets()), ...this.dormantTargets.keys()])
			].sort();
			const close = suggestClosest(cleanTarget, avail);
			const hint = close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : '';
			throw new Error(
				`Unknown IPC target "${cleanTarget}".${hint} Run 'sauce list' to see all active targets.`
			);
		}

		return {
			target: resolved,
			methods: this.buildTargetMethodDescriptors(resolved, cleanMethod, true)
		};
	}

	/** Formats `describe(target, method)` into an aligned terminal reference. */
	formatDescribeText(target?: string, method?: string): string {
		const info = this.describe(target, method);
		if (info.targets) {
			if (info.targets.length === 0 && !info.dormantTargets?.length) {
				return 'No active IPC targets.';
			}
			const maxTarget = Math.max(12, ...info.targets.map((t) => t.target.length));
			const lines = [`Active IPC targets (${info.targets.length}):`];
			for (const entry of info.targets) {
				lines.push(
					`  ${entry.target.padEnd(maxTarget + 2)} (${String(entry.methodCount).padStart(2)})  ${entry.methods.join(', ')}`
				);
			}
			if (info.dormantTargets && info.dormantTargets.length > 0) {
				lines.push('');
				lines.push(`Dormant targets (auto-hydrate on call): ${info.dormantTargets.join(', ')}`);
			}
			lines.push('');
			lines.push("Tip: run 'sauce describe <target>' or 'sauce list <target>' for arguments & details.");
			return lines.join('\n');
		}

		const targetLabel = info.target ?? target ?? '';
		if (info.dormant) {
			return [
				`Target "${targetLabel}" is dormant (on-demand) and auto-hydrates on first call.`,
				`Try: sauce call host hydrate ${targetLabel}`,
				`Or:  sauce find ${targetLabel}`
			].join('\n');
		}

		const methods = info.methods ?? [];
		if (methods.length === 0) {
			return `Target "${targetLabel}" has no available IPC methods.`;
		}

		const sigs = methods.map((m) => (m.argsHint ? `${m.method} ${m.argsHint}` : m.method));
		const maxSig = Math.min(44, Math.max(14, ...sigs.map((s) => s.length)));
		const lines = [
			`${targetLabel} — ${methods.length} method${methods.length === 1 ? '' : 's'}:`
		];
		for (let i = 0; i < methods.length; i++) {
			const m = methods[i]!;
			const sig = sigs[i]!;
			const baseDesc = m.description || m.label;
			const desc = isDestructiveCall(targetLabel, m.method)
				? `${baseDesc} [destructive]`
				: baseDesc;
			const pad = sig.length <= maxSig ? ' '.repeat(maxSig - sig.length + 2) : '  ';
			lines.push(`  ${sig}${pad}${desc}`);
		}
		lines.push('');
		if (methods.length === 1) {
			lines.push(`Usage: ${methods[0]!.command}`);
		} else {
			lines.push(`Usage: sauce call ${targetLabel} <method> [args...]`);
		}
		return lines.join('\n');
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
	 * `reload`, `enable`, `disable`, `check`, `doctor`, `describe`,
	 * `complete`, `schema`, `do`, `undo`).
	 */
	registerHostBuiltins(actions: HostBuiltinIpcActions): () => void {
		const prevGuard = this.moduleProtectionGuard;
		const guard = actions.isModuleProtected ?? null;
		if (guard) {
			this.moduleProtectionGuard = guard;
		}
		const disposeTarget = this.registerTarget(
			'host',
			{
				status: (format?: string) => actions.status(format),
				modules: (format?: string) => actions.modules(format),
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
				check: () => actions.doctor(),
				describe: (target?: string, method?: string, format?: string) => {
					const cleanFmt = (format ?? '').trim().toLowerCase();
					return cleanFmt === 'text'
						? this.formatDescribeText(target, method)
						: this.describe(target, method);
				},
				complete: (kind = '', prefix = '', arg = '') =>
					actions.complete ? actions.complete(kind, prefix, arg) : [],
				...(actions.schema
					? {
							schema: (format = 'json', filter = '', section = '') =>
								actions.schema!(format, filter, section)
						}
					: {}),
				...(actions.find
					? {
							find: (query = '', format = 'text', limit = '10') =>
								actions.find!(query, format, limit)
						}
					: {}),
				...(actions.do
					? {
							do: (query = '', dryRun = 'false', force = 'false', format = '') =>
								actions.do!(query, dryRun, force, format)
						}
					: {}),
				...(actions.undo ? { undo: (format = '') => actions.undo!(format) } : {}),
				...(actions.workerStatus ? { 'worker-status': () => actions.workerStatus!() } : {}),
				...(actions.workerRestart ? { 'worker-restart': () => actions.workerRestart!() } : {}),
				...(actions.hydrate
					? {
							hydrate: (id?: string) => {
								if (!id || !id.trim()) throw new Error('Usage: host hydrate <module-id>');
								return actions.hydrate!(id.trim());
							}
						}
					: {}),
				...(actions.dehydrate
					? {
							dehydrate: (id?: string) => {
								if (!id || !id.trim()) throw new Error('Usage: host dehydrate <module-id>');
								const cleanId = id.trim();
								if (this.isProtectedHostModuleOp('host', 'dehydrate', cleanId)) {
									throw new Error(
										`Security policy forbids IPC host.dehydrate on protected module "${cleanId}".`
									);
								}
								return actions.dehydrate!(cleanId);
							}
						}
					: {}),
				...(actions.dormancyStatus ? { 'dormancy-status': () => actions.dormancyStatus!() } : {})
			},
			{
				status: {
					label: 'Host Status',
					description: 'Return runtime mode, uptime, module count, and fault summary',
					argsHint: '[format]',
					bindable: false
				},
				modules: {
					label: 'List Modules',
					description: 'Return active modules, capabilities, children, and UI surfaces',
					argsHint: '[format]',
					bindable: false
				},
				reload: {
					label: 'Reload Module',
					description: 'Hot-reload a running module by ID',
					argsHint: '<moduleId>',
					bindable: false
				},
				enable: {
					label: 'Enable Module',
					description: 'Enable and start a registered module live',
					argsHint: '<moduleId>',
					bindable: false
				},
				disable: {
					label: 'Disable Module',
					description: 'Stop and disable an active module live',
					argsHint: '<moduleId>',
					bindable: false
				},
				doctor: {
					label: 'Run Diagnostics',
					description: 'Run full system, daemon, and dependency diagnostics',
					bindable: false
				},
				check: {
					label: 'Run Diagnostics',
					description: 'Alias for host.doctor diagnostics report',
					bindable: false
				},
				describe: {
					label: 'Describe IPC',
					description: 'Inspect active targets, method signatures, and usage hints',
					argsHint: '[target] [method] [format]',
					bindable: false
				},
				complete: {
					label: 'Complete Candidates',
					description: 'Return live shell completion candidates (targets|methods|settings|modules|pages)',
					argsHint: '<kind> [prefix] [arg]',
					bindable: false
				},
				...(actions.schema
					? {
							schema: {
								label: 'Export Command Schema',
								description: 'Export unified live IPC + settings schema as JSON, compact text, or GBNF grammar',
								argsHint: '[json|compact|gbnf] [filter] [targets|settings]',
								bindable: false
							}
						}
					: {}),
				...(actions.find
					? {
							find: {
								label: 'Find Actions & Settings',
								description: 'Search live IPC actions, settings, modules, and event topics (or show system map when query is empty)',
								argsHint: '[query] [format] [limit]',
								bindable: false
							}
						}
					: {}),
				...(actions.do
					? {
							do: {
								label: 'Execute Natural Command',
								description: 'Plan and execute multi-step natural language desktop commands',
								argsHint: '<query> [dryRun] [force] [format]',
								bindable: false
							}
						}
					: {}),
				...(actions.undo
					? {
							undo: {
								label: 'Undo Last Change',
								description: 'Revert the most recent batch or setting mutation from host undo stack',
								argsHint: '[format]',
								bindable: false
							}
						}
					: {}),
				...(actions.workerStatus
					? {
							'worker-status': {
								label: 'Worker Process Status',
								description: 'Report supervised sauce-core Node.js worker PID, loaded modules, and crash count',
								bindable: false
							}
						}
					: {}),
				...(actions.workerRestart
					? {
							'worker-restart': {
								label: 'Restart Worker Process',
								description: 'Restart the supervised sauce-core worker process and reload worker modules live',
								bindable: false
							}
						}
					: {}),
				...(actions.hydrate
					? {
							hydrate: {
								label: 'Hydrate Dormant Module',
								description: 'Hydrate and start a dormant on-demand module immediately by ID',
								argsHint: '<moduleId>',
								bindable: false
							}
						}
					: {}),
				...(actions.dehydrate
					? {
							dehydrate: {
								label: 'Dehydrate Idle Module',
								description: 'Stop and return an eligible on-demand module to dormant state by ID',
								argsHint: '<moduleId>',
								bindable: false
							}
						}
					: {}),
				...(actions.dormancyStatus
					? {
							'dormancy-status': {
								label: 'Module Dormancy Status',
								description: 'Report dormant on-demand modules, active surface states, and dehydration counts',
								bindable: false
							}
						}
					: {})
			}
		);
		const disposeModuleTarget = this.registerTarget(
			'module',
			{
				list: (format?: string) => actions.modules(format),
				reload: (id?: string) => {
					if (!id || !id.trim()) throw new Error('Usage: module.reload <module-id>');
					const cleanId = id.trim();
					if (this.isProtectedHostModuleOp('host', 'reload', cleanId)) {
						throw new Error(
							`Security policy forbids IPC module.reload on protected module "${cleanId}".`
						);
					}
					return actions.reload(cleanId);
				},
				enable: (id?: string) => {
					if (!id || !id.trim()) throw new Error('Usage: module.enable <module-id>');
					return actions.enable(id.trim());
				},
				disable: (id?: string) => {
					if (!id || !id.trim()) throw new Error('Usage: module.disable <module-id>');
					const cleanId = id.trim();
					if (this.isProtectedHostModuleOp('host', 'disable', cleanId)) {
						throw new Error(
							`Security policy forbids IPC module.disable on protected module "${cleanId}".`
						);
					}
					return actions.disable(cleanId);
				},
				...(actions.fork
					? {
							fork: (id?: string) => {
								if (!id || !id.trim()) throw new Error('Usage: module.fork <module-id>');
								return actions.fork!(id.trim());
							}
						}
					: {})
			},
			{
				list: {
					label: 'List Modules',
					description: 'List modules (alias for host.modules)',
					argsHint: '[format]',
					bindable: false
				},
				reload: {
					label: 'Reload Module',
					description: 'Hot-reload a module by ID',
					argsHint: '<moduleId>',
					bindable: false
				},
				enable: {
					label: 'Enable Module',
					description: 'Enable a module by ID',
					argsHint: '<moduleId>',
					bindable: false
				},
				disable: {
					label: 'Disable Module',
					description: 'Disable a module by ID',
					argsHint: '<moduleId>',
					bindable: false
				},
				...(actions.fork
					? {
							fork: {
								label: 'Fork Module',
								description: 'Fork a module into ~/.config/sauce/modules/<id>/ with forkedFrom provenance',
								argsHint: '<moduleId>',
								bindable: false
							}
						}
					: {})
			}
		);
		const disposeShellTarget = this.registerTarget(
			'shell',
			{
				doctor: () => actions.doctor(),
				status: (format?: string) => actions.status(format)
			},
			{
				doctor: {
					label: 'Run Diagnostics',
					description: 'Run full live shell diagnostics (alias for host.doctor)',
					bindable: false
				},
				status: {
					label: 'Shell Status',
					description: 'Report shell runtime status (alias for host.status)',
					argsHint: '[format]',
					bindable: false
				}
			}
		);
		return () => {
			disposeTarget();
			disposeModuleTarget();
			disposeShellTarget();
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
		} else if (!methodName && targetName.includes('.') && !this.targets.has(targetName)) {
			// Support dotted target shorthand like `{ target: "module.fork", args: ["dock"] }`
			const dot = targetName.indexOf('.');
			methodName = targetName.slice(dot + 1).trim();
			targetName = targetName.slice(0, dot).trim();
		}

		if (!targetName) {
			return reply({ ok: false, code: 'BAD_REQUEST', error: 'Missing IPC target' });
		}

		if (!methodName) {
			const methodsList = Object.keys(this.targets.get(targetName) ?? {})
				.filter((m) => this.isEndpointAllowed(targetName, m))
				.sort();
			const methods = methodsList.join(', ');
			return reply({
				ok: false,
				code: 'BAD_REQUEST',
				error: methods
					? `Missing method for target "${targetName}". Available: ${methods}`
					: `Missing method for target "${targetName}"`,
				...(methodsList.length > 0 ? { suggestions: methodsList } : {}),
				hint: "Run 'sauce describe <target>' for signatures."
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

		let group = this.targets.get(targetName);
		if (!group) {
			const dormantKey = this.dormantTargets.has(targetName)
				? targetName
				: [...this.dormantTargets.keys()].find(
						(k) => k.toLowerCase() === targetName.toLowerCase()
					);
			if (dormantKey) {
				const activate = this.dormantTargets.get(dormantKey);
				if (activate) {
					try {
						const hydrated = await activate();
						if (hydrated) {
							group = this.targets.get(dormantKey) ?? this.targets.get(targetName);
							if (group) targetName = dormantKey;
						}
					} catch (err) {
						return reply({
							ok: false,
							code: 'HYDRATION_FAILED',
							error: `Failed to hydrate dormant target "${dormantKey}": ${
								err instanceof Error ? err.message : String(err)
							}`
						});
					}
				}
			}
		}
		if (!group) {
			const avail = Object.keys(this.listTargets());
			const close = suggestClosest(targetName, avail);
			const hint = close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : '';
			return reply({
				ok: false,
				code: 'UNKNOWN_TARGET',
				error: avail.length > 0
					? `Unknown IPC target "${targetName}".${hint} Run 'sauce list' to see all active targets.`
					: `Unknown IPC target "${targetName}".`,
				...(close.length > 0 ? { suggestions: close } : {}),
				hint: "Run 'sauce find <keyword>' or 'sauce list' to discover targets."
			});
		}

		const handler = Object.hasOwn(group, methodName) ? group[methodName] : undefined;
		if (typeof handler !== 'function') {
			const methods = Object.keys(group)
				.filter((m) => this.isEndpointAllowed(targetName, m))
				.sort();
			const close = suggestClosest(methodName, methods);
			const hint = close.length > 0 ? ` Did you mean: ${close.join(', ')}?` : '';
			return reply({
				ok: false,
				code: 'UNKNOWN_METHOD',
				error: `Unknown method "${targetName}.${methodName}".${hint} Available on "${targetName}": ${methods.join(', ')}.`,
				suggestions: close.length > 0 ? close : methods,
				hint: "Run 'sauce describe <target>' for signatures."
			});
		}

		try {
			const rawResult = handler(...strArgs);
			let result: unknown = rawResult;
			if (
				rawResult !== null &&
				(typeof rawResult === 'object' || typeof rawResult === 'function') &&
				typeof (rawResult as PromiseLike<unknown>).then === 'function'
			) {
				const promise = Promise.resolve(rawResult);
				if (this.handlerTimeoutMs > 0) {
					let timer: ReturnType<typeof setTimeout> | null = null;
					result = await Promise.race([
						promise,
						new Promise<never>((_, reject) => {
							timer = setTimeout(() => {
								timer = null;
								reject(
									new Error(
										`IPC handler "${targetName}.${methodName}" timed out after ${this.handlerTimeoutMs}ms`
									)
								);
							}, this.handlerTimeoutMs);
						})
					]).finally(() => {
						if (timer !== null) {
							clearTimeout(timer);
							timer = null;
						}
					});
				} else {
					result = await promise;
				}
			}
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

	/** Clears all registered IPC targets, dormant activators, and local pub-sub subscribers. */
	clear(): void {
		this.targets.clear();
		this.targetMeta.clear();
		this.dormantTargets.clear();
		this.subscribers.clear();
	}
}
