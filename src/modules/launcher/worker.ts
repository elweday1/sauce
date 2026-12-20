/**
 * Launcher Supervised Worker (`src/modules/launcher/worker.ts`).
 *
 * Runs inside the `sauce-core` Node/Bun worker daemon so:
 * 1. Raycast / Vicinae extensions execute in-process off the GTK/GJS UI thread,
 *    with native Node/Bun builtins and no extra Node child process.
 * 2. Fuzzy scoring across the desktop application catalog runs in the worker with zero GJS GC pauses.
 */

import { attachExtensionHost } from './runtime/extension-host.mjs';

interface WorkerServiceContext {
	readonly moduleId: string;
	emit(topic: string, payload?: unknown): void;
	invokeHost<T = unknown>(
		method: string,
		payload?: Record<string, unknown>,
		timeoutMs?: number
	): Promise<T>;
}

export interface WorkerCatalogApp {
	readonly id: string;
	readonly name: string;
	readonly executable?: string;
	readonly keywords?: string;
	readonly description?: string;
}

export interface WorkerAppScoreHit {
	readonly id: string;
	readonly score: number;
}

function scoreSingleToken(token: string, target: string): number {
	if (!token || !target) return 0;
	const q = token.toLowerCase();
	const t = target.toLowerCase();

	if (t === q) return 1000;
	if (t.startsWith(q)) return 860 - Math.min(80, t.length - q.length);

	const subIdx = t.indexOf(q);
	if (subIdx >= 0) {
		const prev = target[subIdx - 1];
		const isBoundary =
			prev === ' ' ||
			prev === '-' ||
			prev === '_' ||
			prev === '.' ||
			prev === '/' ||
			(target[subIdx]! >= 'A' && target[subIdx]! <= 'Z');
		return (isBoundary ? 740 : 620) - Math.min(100, subIdx * 2);
	}

	let qi = 0;
	let score = 0;
	let run = 0;
	let firstMatchIdx = -1;

	for (let ti = 0; ti < t.length && qi < q.length; ti++) {
		if (t[ti] === q[qi]) {
			if (firstMatchIdx === -1) firstMatchIdx = ti;
			run++;
			const prev = ti > 0 ? target[ti - 1]! : ' ';
			const boundary =
				ti === 0 ||
				prev === ' ' ||
				prev === '-' ||
				prev === '_' ||
				prev === '.' ||
				prev === '/' ||
				(target[ti]! >= 'A' && target[ti]! <= 'Z');
			score += 18 + run * 12 + (boundary ? 24 : 0);
			qi++;
		} else {
			run = 0;
		}
	}

	if (qi < q.length) {
		if (q.length >= 4) {
			const words = t.split(/[\s\-_./]+/).filter(Boolean);
			for (const word of words) {
				if (Math.abs(word.length - q.length) > 1) continue;
				let i = 0;
				let j = 0;
				let edits = 0;
				while (i < q.length && j < word.length) {
					if (q[i] === word[j]) {
						i++;
						j++;
					} else {
						edits++;
						if (edits > 1) break;
						if (q.length > word.length) i++;
						else if (word.length > q.length) j++;
						else {
							i++;
							j++;
						}
					}
				}
				if (i < q.length || j < word.length) edits++;
				if (edits <= 1) return 300;
			}
		}
		return 0;
	}
	const spanPenalty = Math.min(120, Math.max(0, t.length - q.length) * 1.5);
	const startPenalty = Math.min(80, firstMatchIdx * 2);
	return Math.max(40, Math.min(580, Math.round(score - spanPenalty - startPenalty)));
}

function fuzzyScore(query: string, target: string): number {
	const trimmed = query.trim();
	if (!trimmed || !target) return 0;
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length === 1) {
		return scoreSingleToken(tokens[0]!, target);
	}
	let total = 0;
	for (const tok of tokens) {
		const s = scoreSingleToken(tok, target);
		if (s <= 0) return 0;
		total += s;
	}
	return Math.round(total / tokens.length);
}

interface InProcessExtensionHost {
	handleMessage(msg: Record<string, unknown>): boolean;
	dispose(): void;
}

export function createWorkerService(ctx: WorkerServiceContext) {
	let catalog: WorkerCatalogApp[] = [];
	let extHost: InProcessExtensionHost | null = null;
	let extHostReady: Promise<boolean> | null = null;
	const extLogs: string[] = [];

	function appendLog(level: string, message: string): void {
		const line = `[${new Date().toISOString()}] [${level}] ${message}`;
		extLogs.push(line);
		if (extLogs.length > 200) extLogs.splice(0, extLogs.length - 200);
	}

	function sendExtMessage(payload: Record<string, unknown>): boolean {
		if (!extHost) return false;
		try {
			return extHost.handleMessage(payload);
		} catch (err) {
			const message = err instanceof Error ? err.stack ?? err.message : String(err);
			appendLog('error', `Extension host message failed: ${message}`);
			return false;
		}
	}

	function cleanupExtHost(dispose = true): void {
		const host = extHost;
		extHost = null;
		extHostReady = null;
		if (host) {
			try {
				host.handleMessage({ type: 'shutdown' });
			} catch {
				// ignore
			}
			if (dispose) {
				try {
					host.dispose();
				} catch {
					// ignore
				}
			}
		}
	}

	function handleExtMessage(msg: Record<string, unknown>): void {
		const type = String(msg.type ?? '');
		if (type === 'rpc') {
			const id = String(msg.id ?? '');
			const method = String(msg.method ?? '');
			const payload =
				msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
					? (msg.payload as Record<string, unknown>)
					: {};
			ctx.invokeHost('extRpc', { method, payload }).then(
				(result) => {
					sendExtMessage({ type: 'rpcReply', id, result });
				},
				(err) => {
					appendLog('error', `Extension RPC "${method}" failed: ${err instanceof Error ? err.message : String(err)}`);
					sendExtMessage({
						type: 'rpcReply',
						id,
						error: err instanceof Error ? err.message : String(err)
					});
				}
			);
			return;
		}
		if (type === 'done' && typeof msg.error === 'string' && msg.error) {
			appendLog('error', `Extension session error: ${msg.error}`);
		}
		if (type === 'toast' && msg.toast && typeof msg.toast === 'object') {
			const toast = msg.toast as Record<string, unknown>;
			if (toast.style === 'failure') {
				appendLog('error', `Extension toast: ${String(toast.title ?? '')} ${String(toast.message ?? '')}`.trim());
			}
		}
		ctx.emit('ext', msg);
	}

	async function ensureExtHost(): Promise<boolean> {
		if (extHost) return true;
		if (extHostReady) return extHostReady;

		const load = (async () => {
			try {
				const host = attachExtensionHost({
					send: (msg: Record<string, unknown>) => handleExtMessage(msg)
				}) as InProcessExtensionHost;
				extHost = host;
				appendLog('info', `Extension host attached in sauce-core worker (${process.versions?.bun ? `bun ${process.versions.bun}` : `node ${process.version}`})`);
				handleExtMessage({
					type: 'ready',
					nodeVersion: process.version,
					bunVersion: process.versions?.bun
				});
				return true;
			} catch (err) {
				const message = err instanceof Error ? err.stack ?? err.message : String(err);
				appendLog('error', `Failed to attach in-process extension host: ${message}`);
				extHost = null;
				return false;
			} finally {
				extHostReady = null;
			}
		})();
		extHostReady = load;
		return load;
	}

	return {
		methods: {
			setAppCatalog(apps: WorkerCatalogApp[]) {
				catalog = Array.isArray(apps) ? apps : [];
				return { count: catalog.length };
			},

			searchApps(query: string, limit = 40): WorkerAppScoreHit[] {
				const q = String(query ?? '').trim();
				if (!q || catalog.length === 0) return [];
				const hits: WorkerAppScoreHit[] = [];
				for (const app of catalog) {
					const nameScore = fuzzyScore(q, app.name);
					const execScore = app.executable ? Math.round(fuzzyScore(q, app.executable) * 0.85) : 0;
					const kwScore = app.keywords ? Math.round(fuzzyScore(q, app.keywords) * 0.78) : 0;
					const descScore = app.description ? Math.round(fuzzyScore(q, app.description) * 0.6) : 0;
					const best = Math.max(nameScore, execScore, kwScore, descScore);
					if (best > 0) {
						hits.push({ id: app.id, score: best });
					}
				}
				hits.sort((a, b) => b.score - a.score);
				return limit > 0 ? hits.slice(0, limit) : hits;
			},

			async extLaunch(opts: {
				hostPath?: string;
				payload: Record<string, unknown>;
			}): Promise<boolean> {
				void opts.hostPath;
				const ok = await ensureExtHost();
				if (!ok) return false;
				return sendExtMessage({ ...opts.payload, type: 'run' });
			},

			extSend(payload: Record<string, unknown>): boolean {
				return sendExtMessage(payload);
			},

			extStopAll(): void {
				cleanupExtHost(true);
			},

			extRestart(): boolean {
				cleanupExtHost(true);
				appendLog('info', 'Extension host reset requested');
				return true;
			},

			extGetLogs(): string[] {
				return [...extLogs];
			}
		},
		dispose() {
			cleanupExtHost(true);
			catalog = [];
			extLogs.length = 0;
		}
	};
}

export default createWorkerService;
