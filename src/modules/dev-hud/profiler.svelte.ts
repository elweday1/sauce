import type { ModuleContext } from '#host';
import { readText } from '#sys/fs';

export interface FrameBudgetStats {
	readonly fps: number;
	readonly avgMs: number;
	readonly p95Ms: number;
	readonly maxMs: number;
	readonly jankCount: number;
}

export interface TopicRateEntry {
	readonly topic: string;
	readonly count: number;
	readonly perSec: number;
}

const FRAME_WINDOW = 60;
const JANK_THRESHOLD_MS = 20;
const CLK_TCK = 100;
const DEFAULT_PAGE_SIZE = 4096;

const MONITORED_TOPICS = [
	'wm:windows',
	'wm:workspaces',
	'wm:outputs',
	'wm:state',
	'audio:updated',
	'media:updated',
	'notifications:updated',
	'battery:updated',
	'hardware:telemetry',
	'activity',
	'toast',
	'host:setting-changed',
	'host:module-reloaded',
	'host:topic-registered',
	'session:locked',
	'session:unlocked'
] as const;

/** Computes FPS, average, P95, max, and >20ms jank count from frame duration samples (ms). */
export function computeFrameStats(samples: readonly number[]): FrameBudgetStats {
	if (!samples || samples.length === 0) {
		return { fps: 0, avgMs: 0, p95Ms: 0, maxMs: 0, jankCount: 0 };
	}
	let sum = 0;
	let maxMs = 0;
	let jankCount = 0;
	const sorted: number[] = [];

	for (let i = 0; i < samples.length; i++) {
		const raw = samples[i];
		if (!Number.isFinite(raw) || raw <= 0) continue;
		const v = Math.min(250, raw);
		sorted.push(v);
		sum += v;
		if (v > maxMs) maxMs = v;
		if (v > JANK_THRESHOLD_MS) jankCount++;
	}

	if (sorted.length === 0) {
		return { fps: 0, avgMs: 0, p95Ms: 0, maxMs: 0, jankCount: 0 };
	}

	sorted.sort((a, b) => a - b);
	const avgMs = sum / sorted.length;
	const p95Idx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95));
	const p95Ms = sorted[p95Idx]!;
	const fps = avgMs > 0 ? Math.min(240, Math.round(1000 / avgMs)) : 0;

	return {
		fps,
		avgMs: Math.round(avgMs * 10) / 10,
		p95Ms: Math.round(p95Ms * 10) / 10,
		maxMs: Math.round(maxMs * 10) / 10,
		jankCount
	};
}

/** Parses resident set size in MiB from Linux `/proc/<pid>/statm` (`size resident shared ...`). */
export function parseStatmRssMb(raw: string | null | undefined, pageSize = DEFAULT_PAGE_SIZE): number {
	if (!raw) return 0;
	const parts = raw.trim().split(/\s+/);
	if (parts.length < 2) return 0;
	const rssPages = Number(parts[1]);
	if (!Number.isFinite(rssPages) || rssPages <= 0) return 0;
	return Math.round(((rssPages * pageSize) / (1024 * 1024)) * 10) / 10;
}

/** Parses cumulative user+kernel CPU ticks from `/proc/<pid>/stat`. */
export function parseProcStatTicks(raw: string | null | undefined): number | null {
	if (!raw) return null;
	const rparen = raw.lastIndexOf(')');
	if (rparen < 0) return null;
	const fields = raw.slice(rparen + 2).trim().split(/\s+/);
	if (fields.length < 13) return null;
	const utime = Number(fields[11]);
	const stime = Number(fields[12]);
	if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;
	return utime + stime;
}

export class DevHudProfiler {
	readonly #ctx: ModuleContext<Record<string, unknown>> | null;
	readonly #now: () => number;

	#open = $state(false);
	#paused = $state(false);
	#frameTimesMs = $state<number[]>([]);
	#rssMb = $state(0);
	#cpuPct = $state(0);
	#eventsPerSec = $state(0);
	#topTopics = $state<TopicRateEntry[]>([]);
	#subscribedTopics = new Set<string>();
	#topicCounts = new Map<string, number>();
	#windowEventTotal = 0;

	#unsubs: Array<() => void> = [];
	#sampleTimer: ReturnType<typeof setInterval> | null = null;
	#lastSampleMs = 0;
	#prevCpuTicks: number | null = null;
	#samplePromise: Promise<void> | null = null;

	constructor(
		ctx: ModuleContext<Record<string, unknown>> | null = null,
		opts?: { readonly nowFn?: () => number }
	) {
		this.#ctx = ctx;
		this.#now = opts?.nowFn ?? (() => Date.now());
	}

	get open(): boolean {
		return this.#open;
	}

	get paused(): boolean {
		return this.#paused;
	}

	get frameTimesMs(): readonly number[] {
		return this.#frameTimesMs;
	}

	get rssMb(): number {
		return this.#rssMb;
	}

	get cpuPct(): number {
		return this.#cpuPct;
	}

	get eventsPerSec(): number {
		return this.#eventsPerSec;
	}

	get topTopics(): readonly TopicRateEntry[] {
		return this.#topTopics;
	}

	frameStats = $derived.by<FrameBudgetStats>(() => computeFrameStats(this.#frameTimesMs));

	get idleHealthy(): boolean {
		return this.#eventsPerSec <= 1 && this.#cpuPct <= 3.0;
	}

	show(): void {
		if (this.#open) return;
		this.#open = true;
		this.#syncMonitoring();
	}

	hide(): void {
		if (!this.#open) return;
		this.#open = false;
		this.#syncMonitoring();
	}

	toggle(): boolean {
		if (this.#open) this.hide();
		else this.show();
		return this.#open;
	}

	setPaused(paused: boolean): void {
		const next = Boolean(paused);
		if (next === this.#paused) return;
		this.#paused = next;
		this.#syncMonitoring();
	}

	reset(): void {
		this.#frameTimesMs = [];
		this.#topicCounts.clear();
		this.#windowEventTotal = 0;
		this.#eventsPerSec = 0;
		this.#topTopics = [];
		this.#prevCpuTicks = null;
		this.#lastSampleMs = this.#now();
	}

	stop(): void {
		this.#open = false;
		this.#teardownMonitoring();
	}

	/** Records a single live frame duration (in ms) when HUD is open and unpaused. */
	recordFrame(dtMs: number): void {
		if (!this.#open || this.#paused) return;
		if (!Number.isFinite(dtMs) || dtMs <= 0) return;
		const clamped = Math.min(250, Math.round(dtMs * 10) / 10);
		const next =
			this.#frameTimesMs.length >= FRAME_WINDOW
				? [...this.#frameTimesMs.slice(1), clamped]
				: [...this.#frameTimesMs, clamped];
		this.#frameTimesMs = next;
	}

	/** Records an observed event-bus emission (exposed for deterministic unit tests & live hooks). */
	recordEvent(topic: string): void {
		if (!this.#open || this.#paused) return;
		const clean = topic.trim();
		if (!clean || clean.startsWith('dev-hud:')) return;
		this.#windowEventTotal++;
		this.#topicCounts.set(clean, (this.#topicCounts.get(clean) ?? 0) + 1);
	}

	/** Advances window counters (and optionally reads `/proc/self/{statm,stat}`) cleanly. */
	flushWindow(explicitNowMs?: number): void {
		const nowMs = explicitNowMs ?? this.#now();
		const elapsedSec = Math.max(0.25, (nowMs - this.#lastSampleMs) / 1000);
		this.#lastSampleMs = nowMs;

		this.#eventsPerSec = Math.round((this.#windowEventTotal / elapsedSec) * 10) / 10;
		const entries: TopicRateEntry[] = [];
		for (const [topic, count] of this.#topicCounts.entries()) {
			entries.push({
				topic,
				count,
				perSec: Math.round((count / elapsedSec) * 10) / 10
			});
		}
		entries.sort((a, b) => b.count - a.count || a.topic.localeCompare(b.topic));
		this.#topTopics = entries.slice(0, 5);
		this.#topicCounts.clear();
		this.#windowEventTotal = 0;
	}

	sampleProc(): Promise<void> {
		if (this.#samplePromise) return this.#samplePromise;
		if (!this.#open || this.#paused) return Promise.resolve();

		const run = (async () => {
			const nowMs = this.#now();
			const elapsedSec = Math.max(0.25, (nowMs - this.#lastSampleMs) / 1000);
			this.flushWindow(nowMs);

			const [statmRaw, statRaw] = await Promise.all([
				readText('/proc/self/statm').catch(() => ''),
				readText('/proc/self/stat').catch(() => '')
			]);
			if (!this.#open) return;

			const rss = parseStatmRssMb(statmRaw);
			if (rss > 0) this.#rssMb = rss;

			const ticks = parseProcStatTicks(statRaw);
			if (ticks !== null) {
				if (this.#prevCpuTicks !== null && ticks >= this.#prevCpuTicks) {
					const dtTicks = ticks - this.#prevCpuTicks;
					const pct = ((dtTicks / CLK_TCK) / elapsedSec) * 100;
					this.#cpuPct = Math.round(pct * 10) / 10;
				}
				this.#prevCpuTicks = ticks;
			}
		})().finally(() => {
			if (this.#samplePromise === run) this.#samplePromise = null;
		});

		this.#samplePromise = run;
		return run;
	}

	#subscribeTopic(topic: string): void {
		if (!this.#ctx?.on || this.#subscribedTopics.has(topic)) return;
		this.#subscribedTopics.add(topic);
		let live = false;
		const unsub = this.#ctx.on(topic, (data, ev) => {
			if (live) {
				this.recordEvent(topic);
			}
			if (topic === 'host:topic-registered' && data && typeof data === 'object') {
				const regTopic = (data as { topic?: unknown }).topic;
				if (typeof regTopic === 'string' && regTopic.trim()) {
					this.#subscribeTopic(regTopic.trim());
				}
			}
			const u = ev?.onUpdate?.(() => {
				if (live) this.recordEvent(topic);
			});
			if (typeof u === 'function') this.#unsubs.push(u);
		});
		live = true;
		this.#unsubs.push(unsub);
	}

	#syncMonitoring(): void {
		if (!this.#open || this.#paused) {
			this.#teardownMonitoring();
			return;
		}
		if (this.#sampleTimer !== null) return;

		this.#lastSampleMs = this.#now();
		this.#prevCpuTicks = null;

		for (const topic of MONITORED_TOPICS) {
			this.#subscribeTopic(topic);
		}

		void this.sampleProc();
		this.#sampleTimer = setInterval(() => {
			void this.sampleProc();
		}, 1000);
	}

	#teardownMonitoring(): void {
		if (this.#sampleTimer !== null) {
			clearInterval(this.#sampleTimer);
			this.#sampleTimer = null;
		}
		for (const unsub of this.#unsubs) {
			try {
				unsub();
			} catch {
				// ignore unsub error
			}
		}
		this.#unsubs = [];
		this.#subscribedTopics.clear();
		this.#prevCpuTicks = null;
	}
}
