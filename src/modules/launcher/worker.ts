/**
 * Launcher Supervised Worker (`src/modules/launcher/worker.ts`).
 *
 * Runs inside the `sauce-core` Node.js worker daemon so:
 * 1. Raycast / Vicinae extensions execute off the GTK/GJS UI thread with crash isolation.
 * 2. Fuzzy scoring across the desktop application catalog runs in V8 with zero GJS GC pauses.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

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

	if (qi < q.length) return 0;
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

function resolveDefaultExtensionHostPath(): string | null {
	const scriptDir = path.dirname(fileURLToPath(import.meta.url));
	const home = os.homedir();
	const pwd = process.env.PWD ?? '';
	const candidates = [
		path.join(scriptDir, 'runtime', 'extension-host.mjs'),
		path.join(scriptDir, '..', 'runtime', 'extension-host.mjs'),
		...(pwd
			? [
					path.join(pwd, 'dist', 'modules', 'launcher', 'runtime', 'extension-host.mjs'),
					path.join(pwd, 'src', 'modules', 'launcher', 'runtime', 'extension-host.mjs')
				]
			: []),
		path.join(home, '.local', 'share', 'shell', 'modules', 'launcher', 'runtime', 'extension-host.mjs')
	];
	for (const p of candidates) {
		try {
			if (fs.existsSync(p)) return p;
		} catch {
			// ignore
		}
	}
	return null;
}

export function createWorkerService(ctx: WorkerServiceContext) {
	let catalog: WorkerCatalogApp[] = [];
	let extChild: ChildProcess | null = null;
	let readyPromise: Promise<boolean> | null = null;
	let resolveReady: ((ok: boolean) => void) | null = null;
	let readyTimer: ReturnType<typeof setTimeout> | null = null;

	function writeExtLine(payload: Record<string, unknown>): boolean {
		const target = extChild;
		if (!target?.stdin || target.stdin.destroyed) return false;
		try {
			target.stdin.write(`${JSON.stringify(payload)}\n`);
			return true;
		} catch {
			return false;
		}
	}

	function cleanupExtHost(): void {
		if (readyTimer) {
			clearTimeout(readyTimer);
			readyTimer = null;
		}
		const target = extChild;
		extChild = null;
		if (target) {
			try {
				target.stdin?.end();
			} catch {
				// ignore
			}
			try {
				target.kill('SIGKILL');
			} catch {
				// ignore
			}
		}
		resolveReady?.(false);
		resolveReady = null;
		readyPromise = null;
	}

	function handleExtMessage(msg: Record<string, unknown>): void {
		const type = String(msg.type ?? '');
		if (type === 'ready') {
			if (readyTimer) {
				clearTimeout(readyTimer);
				readyTimer = null;
			}
			resolveReady?.(true);
			resolveReady = null;
			return;
		}

		if (type === 'rpc') {
			const id = String(msg.id ?? '');
			const method = String(msg.method ?? '');
			const payload =
				msg.payload && typeof msg.payload === 'object' && !Array.isArray(msg.payload)
					? (msg.payload as Record<string, unknown>)
					: {};
			ctx.invokeHost('extRpc', { method, payload }).then(
				(result) => {
					writeExtLine({ type: 'rpcReply', id, result });
				},
				(err) => {
					writeExtLine({
						type: 'rpcReply',
						id,
						error: err instanceof Error ? err.message : String(err)
					});
				}
			);
			return;
		}

		ctx.emit('ext', msg);
	}

	async function ensureExtHost(explicitHostPath?: string): Promise<boolean> {
		if (extChild && readyPromise) return readyPromise;

		const hostPath =
			explicitHostPath && fs.existsSync(explicitHostPath)
				? explicitHostPath
				: resolveDefaultExtensionHostPath();
		if (!hostPath) {
			return false;
		}

		let child: ChildProcess;
		try {
			child = spawn(process.execPath, [hostPath], {
				stdio: ['pipe', 'pipe', 'ignore']
			});
		} catch {
			cleanupExtHost();
			return false;
		}

		extChild = child;
		readyPromise = new Promise<boolean>((resolve) => {
			resolveReady = resolve;
			readyTimer = setTimeout(() => {
				readyTimer = null;
				if (resolveReady) {
					cleanupExtHost();
				}
			}, 4000);
		});

		if (child.stdout) {
			readline
				.createInterface({ input: child.stdout, crlfDelay: Infinity })
				.on('line', (raw) => {
					if (extChild !== child) return;
					const line = raw.trim();
					if (!line) return;
					try {
						const parsed = JSON.parse(line) as Record<string, unknown>;
						handleExtMessage(parsed);
					} catch {
						// ignore non-JSON line
					}
				});
		}

		child.on('exit', () => {
			if (extChild === child) {
				cleanupExtHost();
			}
		});

		return readyPromise;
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
				const ok = await ensureExtHost(opts.hostPath);
				if (!ok) return false;
				return writeExtLine({ ...opts.payload, type: 'run' });
			},

			extSend(payload: Record<string, unknown>): boolean {
				return writeExtLine(payload);
			},

			extStopAll(): void {
				writeExtLine({ type: 'shutdown' });
				cleanupExtHost();
			}
		},
		dispose() {
			writeExtLine({ type: 'shutdown' });
			cleanupExtHost();
			catalog = [];
		}
	};
}

export default createWorkerService;
