/**
 * Zero-subprocess-at-idle Linux System Monitor & Process Store (`sysmon-store.svelte.ts`).
 *
 * - ZERO import-time side effects: no `/proc` reads or timers run until observed.
 * - Uses `poll(2000, ..., { paused: () => Boolean(session?.locked || session?.dpmsOff) })`
 *   with async `readFileTextAsync()` reads so the GTK4 main loop never blocks and polling
 *   automatically pauses when locked or DPMS-off.
 * - Queries `ps` ONLY while a SysmonPanel is open.
 */

import { untrack } from 'svelte';
import type { SessionContract } from './deps.types.ts';
import { env, icons } from '#sys/desktop';
import { listDir, readFileTextAsync } from '#sys/fs';
import { exec } from '#sys/process';
import { clamp } from '#sys/util';
import { poll, type ReactiveBox } from '#ui/surface';
import { resolveBinary } from '#host';

async function execStdout(argv: readonly string[]): Promise<string> {
	const res = await exec(argv);
	if (!res.ok) {
		throw new Error((res.stderr || res.stdout || `Command failed: ${argv.join(' ')}`).trim());
	}
	return res.stdout.trim();
}

export type ProcessSortKey = 'cpu' | 'memory' | 'name' | 'pid';
export type ProcessFilterMode = 'all' | 'user' | 'system';

export interface ProcessActionResult {
	ok: boolean;
	error?: string;
}

export interface ProcessEntry {
	pid: number;
	ppid: number;
	user: string;
	stat: string;
	isPaused: boolean;
	nice: number;
	threads: number;
	rssMb: number;
	cpuPct: number;
	uptimeSec: number;
	name: string;
	fullCommand: string;
	iconName: string | null;
}

export interface ProcessDisplayRow extends ProcessEntry {
	groupKey: string;
	children: ProcessEntry[];
	childCount: number;
}

export interface SysmonTelemetry {
	usedGb: number;
	totalGb: number;
	availableGb: number;
	cachedGb: number;
	percent: number;
	cpuPercent: number;
	cpuTempC: number | null;
	loadAvg: string;
	swapUsedGb: number;
	swapTotalGb: number;
	swapPercent: number;
	hasGpu: boolean;
	gpuPercent: number;
	gpuTempC: number | null;
	diskRateMb: number;
	netRateMb: number;
	level: 'normal' | 'warn' | 'danger';
	ramHistory: number[];
	cpuHistory: number[];
	gpuHistory: number[];
	diskHistory: number[];
	netHistory: number[];
}

export interface SysmonState extends SysmonTelemetry {
	sortBy: ProcessSortKey;
	sortAscending: boolean;
	currentUser: string;
	totalProcesses: number;
	allProcesses: ProcessEntry[];
}

const HISTORY_LEN = 36;

function createInitialTelemetry(): SysmonTelemetry {
	return {
		usedGb: 0,
		totalGb: 0,
		availableGb: 0,
		cachedGb: 0,
		percent: 0,
		cpuPercent: 0,
		cpuTempC: null,
		loadAvg: '0.00 0.00 0.00',
		swapUsedGb: 0,
		swapTotalGb: 0,
		swapPercent: 0,
		hasGpu: false,
		gpuPercent: 0,
		gpuTempC: null,
		diskRateMb: 0,
		netRateMb: 0,
		level: 'normal',
		ramHistory: Array(HISTORY_LEN).fill(0),
		cpuHistory: Array(HISTORY_LEN).fill(0),
		gpuHistory: Array(HISTORY_LEN).fill(0),
		diskHistory: Array(HISTORY_LEN).fill(0),
		netHistory: Array(HISTORY_LEN).fill(0)
	};
}

function getCurrentUsername(): string {
	return env.user;
}

const MAX_PROC_ICON_CACHE = 256;
const procIconCache = new Map<string, string | null>();
function resolveProcessIcon(comm: string): string | null {
	const key = comm.toLowerCase();
	if (procIconCache.has(key)) {
		const cached = procIconCache.get(key) ?? null;
		// Refresh LRU recency
		procIconCache.delete(key);
		procIconCache.set(key, cached);
		return cached;
	}

	let found: string | null = null;
	const cleaned = key.replace(/-bin$|\.bin$|-wrapped$/, '');
	const candidates = [key, cleaned];
	if (key.includes('chrom')) candidates.push('chromium', 'google-chrome');
	if (key.includes('firefox')) candidates.push('firefox');
	if (key.includes('code')) candidates.push('visual-studio-code', 'code');
	if (key.includes('ghostty') || key.includes('kitty') || key.includes('alacritty')) {
		candidates.push('utilities-terminal');
	}
	for (const c of candidates) {
		if (icons.exists(c)) {
			found = c;
			break;
		}
	}
	if (procIconCache.size >= MAX_PROC_ICON_CACHE) {
		const oldestKey = procIconCache.keys().next().value;
		if (oldestKey !== undefined) {
			procIconCache.delete(oldestKey);
		}
	}
	procIconCache.set(key, found);
	return found;
}

export function resolveProcessGlyph(name: string, cmd = ''): string {
	const hay = `${name} ${cmd}`.toLowerCase();
	if (/\b(chrom|firefox|brave|helium|zen|vivaldi|edge|webkit|browser)\b/.test(hay)) return 'public';
	if (/\b(antigravity|code|vscode|nvim|neovim|vim|zed|helix|idea|pycharm|language_server)\b/.test(hay)) return 'code';
	if (/\b(node|bun|deno|python|java|rustc|cargo|go|gcc|clang|esbuild|vite|webpack|tsc)\b/.test(hay)) return 'data_object';
	if (/\b(kitty|ghostty|alacritty|wezterm|foot|konsole|bash|zsh|fish|tmux|ssh)\b/.test(hay)) return 'terminal';
	if (/\b(pipewire|wireplumber|pulse|spotify|mpv|vlc|easyeffects|audio|sound)\b/.test(hay)) return 'graphic_eq';
	if (/\b(docker|podman|containerd|qemu|libvirt|virt|kworker|systemd|dbus)\b/.test(hay)) return 'dns';
	if (/\b(discord|telegram|signal|slack|whatsapp|element|thunderbird|mail)\b/.test(hay)) return 'chat_bubble';
	if (/\b(niri|hyprland|sway|wayland|xwayland|gjs|gtk|gnome|kde|kwin)\b/.test(hay)) return 'desktop_windows';
	if (/\b(steam|gamescope|wine|proton|lutris|minecraft|godot|blender)\b/.test(hay)) return 'sports_esports';
	if (/\b(network|nm-|wpa_|iwd|tailscale|wireguard|bluetooth|bluez)\b/.test(hay)) return 'hub';
	return 'memory';
}

export function formatProcessDuration(seconds: number): string {
	if (!Number.isFinite(seconds) || seconds < 0) return '—';
	if (seconds < 60) return `${Math.floor(seconds)}s`;
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	const h = Math.floor(seconds / 3600);
	const m = Math.floor((seconds % 3600) / 60);
	if (h < 24) return m > 0 ? `${h}h ${m}m` : `${h}h`;
	return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export function formatRateMb(mbPerSec: number): string {
	if (mbPerSec >= 1) return `${mbPerSec.toFixed(1)} MB/s`;
	return `${Math.round(mbPerSec * 1024)} KB/s`;
}

export function formatRamMb(mb: number): string {
	if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
	return `${Math.round(mb)} MB`;
}

export function describeStat(stat: string): string {
	const ch = (stat || '')[0];
	switch (ch) {
		case 'R':
			return 'Running';
		case 'S':
			return 'Sleeping';
		case 'D':
			return 'Disk sleep';
		case 'T':
		case 't':
			return 'Paused';
		case 'Z':
			return 'Zombie';
		case 'I':
			return 'Idle';
		default:
			return stat || 'Unknown';
	}
}

function extractProcessName(args: string): string {
	const trimmed = args.trim();
	if (!trimmed) return 'unknown';
	if (trimmed.startsWith('[')) {
		const end = trimmed.indexOf(']');
		return end > 1 ? trimmed.slice(1, end) : trimmed;
	}
	const firstToken = trimmed.split(/\s+/, 1)[0] ?? trimmed;
	const slash = firstToken.lastIndexOf('/');
	return slash >= 0 ? firstToken.slice(slash + 1) || firstToken : firstToken;
}

export function buildDisplayRows(
	procs: ProcessEntry[],
	opts: {
		search: string;
		filter: ProcessFilterMode;
		grouped: boolean;
		sortBy: ProcessSortKey;
		ascending: boolean;
		currentUser: string;
		prevRowKeys?: readonly string[];
		prevChildPids?: ReadonlyMap<string, readonly number[]>;
	}
): ProcessDisplayRow[] {
	let filtered = procs;

	if (opts.filter === 'user') {
		filtered = filtered.filter((p) => p.user === opts.currentUser);
	} else if (opts.filter === 'system') {
		filtered = filtered.filter((p) => p.user !== opts.currentUser);
	}

	const q = opts.search.trim().toLowerCase();
	if (q) {
		filtered = filtered.filter(
			(p) =>
				p.name.toLowerCase().includes(q) ||
				p.fullCommand.toLowerCase().includes(q) ||
				p.user.toLowerCase().includes(q) ||
				String(p.pid).includes(q)
		);
	}

	const comparator = (a: ProcessEntry, b: ProcessEntry): number => {
		let diff = 0;
		switch (opts.sortBy) {
			case 'cpu':
				diff = b.cpuPct - a.cpuPct || b.rssMb - a.rssMb;
				break;
			case 'memory':
				diff = b.rssMb - a.rssMb || b.cpuPct - a.cpuPct;
				break;
			case 'name':
				diff = a.name.localeCompare(b.name);
				break;
			case 'pid':
				diff = a.pid - b.pid;
				break;
		}
		return opts.ascending ? -diff : diff;
	};

	const orderByPrev = <T, K>(
		items: T[],
		getKey: (item: T) => K,
		prevOrder: readonly K[] | undefined,
		fallbackSort: (a: T, b: T) => number
	): T[] => {
		if (!prevOrder || prevOrder.length === 0) {
			return [...items].sort(fallbackSort);
		}
		const rank = new Map<K, number>();
		for (let i = 0; i < prevOrder.length; i++) {
			rank.set(prevOrder[i], i);
		}
		const known: T[] = [];
		const added: T[] = [];
		for (const item of items) {
			if (rank.has(getKey(item))) known.push(item);
			else added.push(item);
		}
		known.sort((a, b) => (rank.get(getKey(a)) ?? 0) - (rank.get(getKey(b)) ?? 0));
		added.sort(fallbackSort);
		return [...known, ...added];
	};

	const limit = q ? 45 : 35;

	if (!opts.grouped) {
		const rawRows: ProcessDisplayRow[] = filtered.map((p) => ({
			...p,
			groupKey: `pid:${p.pid}`,
			children: [p],
			childCount: 0
		}));
		return orderByPrev(rawRows, (r) => r.groupKey, opts.prevRowKeys, comparator).slice(0, limit);
	}

	const groups = new Map<string, ProcessEntry[]>();
	for (const p of filtered) {
		const key = `${p.user}:${p.name.toLowerCase()}`;
		let arr = groups.get(key);
		if (!arr) {
			arr = [];
			groups.set(key, arr);
		}
		arr.push(p);
	}

	const rows: ProcessDisplayRow[] = [];
	for (const [key, members] of groups.entries()) {
		const orderedMembers = orderByPrev(
			members,
			(m) => m.pid,
			opts.prevChildPids?.get(key),
			comparator
		);
		const lead = orderedMembers[0];
		if (orderedMembers.length === 1) {
			rows.push({
				...lead,
				groupKey: key,
				children: orderedMembers,
				childCount: 0
			});
		} else {
			let sumCpu = 0;
			let sumRss = 0;
			let sumThreads = 0;
			for (const m of orderedMembers) {
				sumCpu += m.cpuPct;
				sumRss += m.rssMb;
				sumThreads += m.threads;
			}
			rows.push({
				...lead,
				cpuPct: Math.round(sumCpu * 10) / 10,
				rssMb: sumRss,
				threads: sumThreads,
				groupKey: key,
				children: orderedMembers,
				childCount: orderedMembers.length
			});
		}
	}

	return orderByPrev(rows, (r) => r.groupKey, opts.prevRowKeys, comparator).slice(0, limit);
}

function pushHistory(arr: readonly number[], value: number): number[] {
	return [...arr.slice(-(HISTORY_LEN - 1)), value];
}

async function listDirNames(dirPath: string): Promise<string[]> {
	try {
		return (await listDir(dirPath)).map((entry) => entry.name);
	} catch {
		return [];
	}
}

type GpuBackend =
	| { kind: 'none' }
	| { kind: 'amd'; busyPath: string; tempPath: string | null }
	| {
			kind: 'intel';
			curFreqPath: string;
			maxFreqPath: string;
			minFreqPath: string | null;
			tempPath: string | null;
	  }
	| {
			kind: 'nvidia-smi';
			bin: string;
			runtimeStatusPath: string | null;
			tempPath: string | null;
	  }
	| { kind: 'hwmon-only'; tempPath: string };

class SysmonStore {
	#sessionGetter: () => SessionContract | undefined = () => undefined;
	#telemetryBox: ReactiveBox<SysmonTelemetry> | null = null;
	#manualSnap = $state.raw<SysmonTelemetry | null>(null);
	#allProcs = $state.raw<ProcessEntry[]>([]);
	#sortBy = $state<ProcessSortKey>('memory');
	#sortAsc = $state(false);
	#panelRefCount = 0;
	#panelOpen = $state(false);
	#pillRefCount = $state(0);
	#pillVisibilityManaged = $state(false);
	#disposed = $state(false);
	#psTick = 0;
	#totalTasks = $state(0);
	#pollIntervalMs = 3000;
	#inspectedPid: number | null = null;
	#postActionTimer: ReturnType<typeof setTimeout> | null = null;

	#sampleInFlight: Promise<SysmonTelemetry> | null = null;
	#procInFlight: Promise<void> | null = null;
	#lastPanelSampleAt = 0;

	#prevCpuTotal = 0;
	#prevCpuIdle = 0;
	#prevDiskSectors = -1;
	#prevDiskTimeMs = 0;
	#prevNetBytes = -1;
	#prevNetTimeMs = 0;

	#cpuTempPath: string | null | undefined = undefined;
	#gpuBackend: GpuBackend | null = null;
	#currentUser: string | null = null;

	bindSession(getter: () => SessionContract | undefined): void {
		this.#sessionGetter = getter;
	}

	dispose(): void {
		this.#disposed = true;
		if (this.#postActionTimer !== null) {
			clearTimeout(this.#postActionTimer);
			this.#postActionTimer = null;
		}
		this.#inspectedPid = null;
		this.#panelRefCount = 0;
		this.#panelOpen = false;
		this.#pillRefCount = 0;
		this.#telemetryBox = null;
	}

	#hasActiveConsumer(): boolean {
		if (this.#disposed) return false;
		if (this.#pillVisibilityManaged) {
			return this.#pillRefCount > 0 || this.#panelOpen;
		}
		return true;
	}

	acquirePill(): () => void {
		this.#pillVisibilityManaged = true;
		const wasIdle = this.#pillRefCount === 0 && !this.#panelOpen;
		this.#pillRefCount++;
		if (wasIdle && !this.#disposed) {
			const s = this.#sessionGetter();
			if (!s?.locked && !s?.dpmsOff) {
				const prev = untrack(() => this.#manualSnap ?? this.#telemetryBox?.current ?? createInitialTelemetry());
				void this.#readPillBasics(prev).then((next) => {
					if (!this.#disposed && this.#hasActiveConsumer() && this.#panelRefCount <= 0) {
						this.#manualSnap = next;
					}
				});
			}
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#pillRefCount = Math.max(0, this.#pillRefCount - 1);
		};
	}

	configure(opts: { pollIntervalMs?: number }): void {
		if (typeof opts.pollIntervalMs === 'number' && Number.isFinite(opts.pollIntervalMs)) {
			this.#pollIntervalMs = clamp(Math.round(opts.pollIntervalMs), 1000, 60_000);
		}
	}

	#ensurePoller(): ReactiveBox<SysmonTelemetry> {
		if (!this.#telemetryBox) {
			const intervalMs = this.#pollIntervalMs;
			const minPanelGapMs = Math.min(2200, Math.round(intervalMs * 0.7));
			this.#telemetryBox = poll<SysmonTelemetry>(
				intervalMs,
				createInitialTelemetry(),
				async (prev) => {
					const capturedManual = untrack(() => this.#manualSnap);
					const base = capturedManual ?? prev;

					let next: SysmonTelemetry;
					if (this.#panelRefCount <= 0) {
						next = await this.#readPillBasics(base);
					} else {
						const now = Date.now();
						next = now - this.#lastPanelSampleAt < minPanelGapMs ? base : await this.#samplePanel(base);
					}

					// Clear #manualSnap only after async work if no newer manual snapshot arrived
					if (capturedManual !== null && untrack(() => this.#manualSnap) === capturedManual) {
						this.#manualSnap = null;
					}
					return next;
				},
				{
					paused: () => {
						if (!this.#hasActiveConsumer()) return true;
						const s = this.#sessionGetter();
						return Boolean(s?.locked || s?.dpmsOff);
					}
				}
			);
		}
		return this.#telemetryBox;
	}

	get current(): SysmonState {
		const snap = this.#disposed
			? (this.#manualSnap ?? createInitialTelemetry())
			: (this.#manualSnap ?? this.#ensurePoller().current);
		if (!this.#currentUser) this.#currentUser = getCurrentUsername();
		return {
			...snap,
			sortBy: this.#sortBy,
			sortAscending: this.#sortAsc,
			currentUser: this.#currentUser,
			totalProcesses: this.#totalTasks || this.#allProcs.length,
			allProcesses: this.#allProcs
		};
	}

	acquirePanel(): () => void {
		this.#panelRefCount++;
		this.#panelOpen = true;
		if (this.#panelRefCount === 1) {
			this.#psTick = 0;
			this.#lastPanelSampleAt = 0;
			void this.#primeAndRefresh();
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			this.#panelRefCount = Math.max(0, this.#panelRefCount - 1);
			this.#panelOpen = this.#panelRefCount > 0;
			if (this.#panelRefCount === 0) {
				this.#inspectedPid = null;
				if (this.#postActionTimer !== null) {
					clearTimeout(this.#postActionTimer);
					this.#postActionTimer = null;
				}
			}
		};
	}

	async #primeAndRefresh(): Promise<void> {
		const prev = untrack(() => this.#manualSnap ?? this.#ensurePoller().current);
		try {
			const [snap] = await Promise.all([this.#sampleFull(prev), this.#refreshProcesses()]);
			if (this.#panelRefCount > 0) this.#manualSnap = snap;
		} catch {
			// ignore
		}
	}

	setHoldOrder(_hold: boolean): void {
		// Row-order freezing is handled reactively in SysmonPanel.svelte
	}

	async inspectProcess(pid: number | null): Promise<void> {
		this.#inspectedPid = pid;
		if (!pid || !Number.isInteger(pid) || pid <= 0) return;
		const stat = await this.#readProcStat(pid);
		if (!stat || this.#inspectedPid !== pid || this.#panelRefCount <= 0) return;
		this.#patchProcInPlace(pid, stat);
	}

	#patchProcInPlace(pid: number, patch: Partial<ProcessEntry>): void {
		const idx = this.#allProcs.findIndex((p) => p.pid === pid);
		if (idx < 0) return;
		const next = [...this.#allProcs];
		next[idx] = { ...next[idx], ...patch };
		this.#allProcs = next;
	}

	async #readProcStat(
		pid: number
	): Promise<{ stat: string; isPaused: boolean; nice: number; threads: number } | null> {
		if (!Number.isInteger(pid) || pid <= 0) return null;
		const raw = await readFileTextAsync(`/proc/${pid}/stat`);
		if (!raw) return null;
		const rparen = raw.lastIndexOf(')');
		if (rparen < 0) return null;
		const fields = raw.slice(rparen + 2).trim().split(/\s+/);
		const stat = fields[0] || 'S';
		const nice = Number(fields[16]);
		const threads = Number(fields[17]);
		return {
			stat,
			isPaused: stat.startsWith('T') || stat.startsWith('t'),
			nice: Number.isFinite(nice) ? nice : 0,
			threads: Number.isFinite(threads) && threads > 0 ? threads : 1
		};
	}

	async refreshNow(): Promise<void> {
		const prev = untrack(() => {
			const box = this.#ensurePoller();
			return this.#manualSnap ?? box.current;
		});
		const next =
			this.#panelRefCount > 0 ? await this.#samplePanel(prev) : await this.#sampleFull(prev);
		this.#manualSnap = next;
	}

	setSortBy(mode: ProcessSortKey): void {
		if (this.#sortBy === mode) {
			this.#sortAsc = !this.#sortAsc;
		} else {
			this.#sortBy = mode;
			this.#sortAsc = false;
		}
	}

	selectSort(mode: ProcessSortKey): void {
		this.#sortBy = mode;
		this.#sortAsc = false;
	}

	#schedulePostActionRefresh(delayMs: number): void {
		if (this.#panelRefCount <= 0) return;
		if (this.#postActionTimer !== null) clearTimeout(this.#postActionTimer);
		this.#postActionTimer = setTimeout(() => {
			this.#postActionTimer = null;
			if (this.#panelRefCount > 0) void this.#refreshProcesses();
		}, delayMs);
	}

	async #runProcessAction(argv: string[], delayMs: number): Promise<ProcessActionResult> {
		try {
			await execStdout(argv);
			this.#schedulePostActionRefresh(delayMs);
			return { ok: true };
		} catch (err) {
			const raw = err instanceof Error ? err.message : String(err ?? '');
			const cleaned = raw.replace(/^kill:\s*\(\d+\)\s*-\s*/i, '').replace(/^renice:\s*/i, '').trim();
			return { ok: false, error: cleaned || 'Operation failed' };
		}
	}

	#pidAction(pid: number, argv: string[], delayMs = 300): Promise<ProcessActionResult> {
		if (!Number.isInteger(pid) || pid <= 1) return Promise.resolve({ ok: false, error: 'Protected PID' });
		return this.#runProcessAction(argv, delayMs);
	}

	killProcess(pid: number): Promise<ProcessActionResult> {
		return this.#pidAction(pid, ['kill', '-TERM', String(pid)]);
	}

	forceKillProcess(pid: number): Promise<ProcessActionResult> {
		return this.#pidAction(pid, ['kill', '-KILL', String(pid)]);
	}

	async killGroup(pids: number[], force = false): Promise<ProcessActionResult> {
		const valid = pids.filter((p) => Number.isInteger(p) && p > 1);
		if (valid.length === 0) return { ok: false, error: 'No valid PIDs' };
		return this.#runProcessAction(['kill', force ? '-KILL' : '-TERM', ...valid.map(String)], 300);
	}

	async endProcessTree(pid: number): Promise<ProcessActionResult> {
		if (!Number.isInteger(pid) || pid <= 1) return { ok: false, error: 'Protected PID' };
		await exec(['pkill', '-TERM', '-P', String(pid)]).catch(() => {});
		return this.#runProcessAction(['kill', '-TERM', String(pid)], 300);
	}

	async setPaused(pid: number, paused: boolean): Promise<ProcessActionResult> {
		const res = await this.#pidAction(pid, ['kill', paused ? '-STOP' : '-CONT', String(pid)], 220);
		if (res.ok) this.#patchProcInPlace(pid, { isPaused: paused, stat: paused ? 'T' : 'S' });
		return res;
	}

	async setPriority(pid: number, nice: number): Promise<ProcessActionResult> {
		const res = await this.#pidAction(pid, ['renice', '-n', String(nice), '-p', String(pid)], 260);
		if (res.ok) this.#patchProcInPlace(pid, { nice });
		return res;
	}

	async #findCpuTempPath(): Promise<string | null> {
		if (this.#cpuTempPath !== undefined) return this.#cpuTempPath;
		const preferred = ['k10temp', 'coretemp', 'zenpower', 'cpu_thermal', 'acpitz'];
		const candidates: Array<{ priority: number; path: string }> = [];
		const hwmons = (await listDirNames('/sys/class/hwmon')).filter((d) => d.startsWith('hwmon'));
		for (const hw of hwmons) {
			const nameRaw = await readFileTextAsync(`/sys/class/hwmon/${hw}/name`);
			if (!nameRaw) continue;
			const prio = preferred.indexOf(nameRaw.trim().toLowerCase());
			if (prio >= 0) {
				const p = `/sys/class/hwmon/${hw}/temp1_input`;
				if ((await readFileTextAsync(p)) !== null) {
					candidates.push({ priority: prio, path: p });
				}
			}
		}
		candidates.sort((a, b) => a.priority - b.priority);
		this.#cpuTempPath = candidates[0]?.path ?? null;
		return this.#cpuTempPath;
	}

	async #findCardHwmonTemp(cardBase: string): Promise<string | null> {
		const hwDir = `${cardBase}/device/hwmon`;
		const entries = (await listDirNames(hwDir)).filter((d) => d.startsWith('hwmon'));
		for (const hw of entries) {
			const p = `${hwDir}/${hw}/temp1_input`;
			if ((await readFileTextAsync(p)) !== null) {
				return p;
			}
		}
		return null;
	}

	async #findHwmonTempByNames(names: readonly string[]): Promise<string | null> {
		const hwmons = (await listDirNames('/sys/class/hwmon')).filter((d) => d.startsWith('hwmon'));
		for (const hw of hwmons) {
			const rawName = await readFileTextAsync(`/sys/class/hwmon/${hw}/name`);
			if (!rawName) continue;
			if (names.includes(rawName.trim().toLowerCase())) {
				const p = `/sys/class/hwmon/${hw}/temp1_input`;
				if ((await readFileTextAsync(p)) !== null) return p;
			}
		}
		return null;
	}

	async #detectGpuBackend(): Promise<GpuBackend> {
		if (this.#gpuBackend !== null) return this.#gpuBackend;

		const cards = (await listDirNames('/sys/class/drm'))
			.filter((d) => /^card\d+$/.test(d))
			.sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));

		let amdCandidate: GpuBackend | null = null;
		let intelCandidate: GpuBackend | null = null;
		let nvidiaCard: { runtimeStatusPath: string | null; tempPath: string | null; active: boolean } | null =
			null;

		for (const card of cards) {
			const base = `/sys/class/drm/${card}`;
			const vendorRaw = await readFileTextAsync(`${base}/device/vendor`);
			const vendor = (vendorRaw ?? '').trim().toLowerCase();

			// 1. AMD (`amdgpu`)
			const amdBusy = `${base}/device/gpu_busy_percent`;
			if (!amdCandidate && (await readFileTextAsync(amdBusy)) !== null) {
				const tempPath = await this.#findCardHwmonTemp(base);
				amdCandidate = { kind: 'amd', busyPath: amdBusy, tempPath };
				continue;
			}

			// 2. Intel (`i915` / `xe`)
			if (!intelCandidate && (vendor === '0x8086' || vendor === '')) {
				const intelTriples: Array<[string, string, string]> = [
					[`${base}/gt_cur_freq_mhz`, `${base}/gt_max_freq_mhz`, `${base}/gt_min_freq_mhz`],
					[`${base}/gt/gt0/rps_cur_freq_mhz`, `${base}/gt/gt0/rps_max_freq_mhz`, `${base}/gt/gt0/rps_min_freq_mhz`],
					[
						`${base}/device/tile0/gt0/freq0/cur_freq`,
						`${base}/device/tile0/gt0/freq0/max_freq`,
						`${base}/device/tile0/gt0/freq0/min_freq`
					]
				];
				for (const [curP, maxP, minP] of intelTriples) {
					if ((await readFileTextAsync(curP)) !== null && (await readFileTextAsync(maxP)) !== null) {
						const hasMin = (await readFileTextAsync(minP)) !== null;
						const tempPath =
							(await this.#findCardHwmonTemp(base)) ??
							(await this.#findHwmonTempByNames(['i915', 'xe']));
						intelCandidate = {
							kind: 'intel',
							curFreqPath: curP,
							maxFreqPath: maxP,
							minFreqPath: hasMin ? minP : null,
							tempPath
						};
						break;
					}
				}
			}

			// 3. NVIDIA (`nvidia` / `nouveau`)
			if (!nvidiaCard && vendor === '0x10de') {
				const rtPath = `${base}/device/power/runtime_status`;
				const rtRaw = await readFileTextAsync(rtPath);
				const active = rtRaw === null || rtRaw.trim().toLowerCase() !== 'suspended';
				const tempPath =
					(await this.#findCardHwmonTemp(base)) ??
					(await this.#findHwmonTempByNames(['nouveau', 'nvidia']));
				nvidiaCard = {
					runtimeStatusPath: rtRaw !== null ? rtPath : null,
					tempPath,
					active
				};
			}
		}

		const nvidiaSmi = resolveBinary('nvidia-smi');

		// Prefer active discrete NVIDIA if present and awake (never wake a D3cold sleeping laptop dGPU)
		if (nvidiaSmi && nvidiaCard?.active) {
			this.#gpuBackend = {
				kind: 'nvidia-smi',
				bin: nvidiaSmi,
				runtimeStatusPath: nvidiaCard.runtimeStatusPath,
				tempPath: nvidiaCard.tempPath
			};
		} else if (amdCandidate) {
			this.#gpuBackend = amdCandidate;
		} else if (intelCandidate) {
			this.#gpuBackend = intelCandidate;
		} else if (nvidiaSmi) {
			this.#gpuBackend = {
				kind: 'nvidia-smi',
				bin: nvidiaSmi,
				runtimeStatusPath: nvidiaCard?.runtimeStatusPath ?? null,
				tempPath: nvidiaCard?.tempPath ?? null
			};
		} else if (nvidiaCard?.tempPath) {
			this.#gpuBackend = { kind: 'hwmon-only', tempPath: nvidiaCard.tempPath };
		} else {
			this.#gpuBackend = { kind: 'none' };
		}

		return this.#gpuBackend;
	}

	async #readGpuSample(): Promise<{ hasGpu: boolean; gpuPercent: number; gpuTempC: number | null }> {
		const backend = await this.#detectGpuBackend();
		switch (backend.kind) {
			case 'amd': {
				const [busyRaw, tempC] = await Promise.all([
					readFileTextAsync(backend.busyPath),
					this.#readTempMillic(backend.tempPath)
				]);
				const pct = busyRaw ? Math.max(0, Math.min(100, Math.round(Number(busyRaw.trim()) || 0))) : 0;
				return { hasGpu: true, gpuPercent: pct, gpuTempC: tempC };
			}
			case 'intel': {
				const [curRaw, maxRaw, minRaw, tempC] = await Promise.all([
					readFileTextAsync(backend.curFreqPath),
					readFileTextAsync(backend.maxFreqPath),
					backend.minFreqPath ? readFileTextAsync(backend.minFreqPath) : Promise.resolve(null),
					this.#readTempMillic(backend.tempPath)
				]);
				const cur = Number(curRaw?.trim() ?? 0);
				const max = Number(maxRaw?.trim() ?? 0);
				const min = Number(minRaw?.trim() ?? 0);
				let pct = 0;
				if (Number.isFinite(cur) && Number.isFinite(max) && max > 0) {
					if (Number.isFinite(min) && min > 0 && max > min) {
						pct = cur <= min ? 0 : Math.round(((cur - min) / (max - min)) * 100);
					} else {
						pct = Math.round((cur / max) * 100);
					}
				}
				return { hasGpu: true, gpuPercent: Math.max(0, Math.min(100, pct)), gpuTempC: tempC };
			}
			case 'nvidia-smi': {
				// Avoid waking a runtime-suspended laptop dGPU
				if (backend.runtimeStatusPath) {
					const rt = await readFileTextAsync(backend.runtimeStatusPath);
					if (rt && rt.trim().toLowerCase() === 'suspended') {
						return { hasGpu: true, gpuPercent: 0, gpuTempC: null };
					}
				}
				try {
					const out = await execStdout([
						backend.bin,
						'--query-gpu=utilization.gpu,temperature.gpu',
						'--format=csv,noheader,nounits'
					]);
					const firstLine = out.trim().split('\n', 1)[0] ?? '';
					const parts = firstLine.split(',').map((s) => s.trim());
					const util = Number(parts[0]);
					const temp = Number(parts[1]);
					return {
						hasGpu: true,
						gpuPercent: Number.isFinite(util) ? Math.max(0, Math.min(100, Math.round(util))) : 0,
						gpuTempC: Number.isFinite(temp) && temp > 0 ? Math.round(temp) : null
					};
				} catch {
					const tempC = await this.#readTempMillic(backend.tempPath);
					return { hasGpu: tempC !== null, gpuPercent: 0, gpuTempC: tempC };
				}
			}
			case 'hwmon-only': {
				const tempC = await this.#readTempMillic(backend.tempPath);
				return { hasGpu: tempC !== null, gpuPercent: 0, gpuTempC: tempC };
			}
			default:
				return { hasGpu: false, gpuPercent: 0, gpuTempC: null };
		}
	}

	async #readTempMillic(path: string | null): Promise<number | null> {
		if (!path) return null;
		const raw = await readFileTextAsync(path);
		if (!raw) return null;
		const mc = Number(raw.trim());
		return Number.isFinite(mc) && mc > 0 ? Math.round(mc / 1000) : null;
	}

	async #readMemBasics() {
		const raw = (await readFileTextAsync('/proc/meminfo')) ?? '';
		const getKb = (key: string): number => {
			const m = raw.match(new RegExp(`^${key}:\\s+(\\d+)`, 'm'));
			return m ? Number(m[1]) : 0;
		};
		const totalKb = getKb('MemTotal');
		const freeKb = getKb('MemFree');
		const availKb = getKb('MemAvailable');
		const buffersKb = getKb('Buffers');
		const cachedKb = getKb('Cached');
		const sReclaimableKb = getKb('SReclaimable');
		const shmemKb = getKb('Shmem');
		const usedKb = Math.max(0, totalKb - freeKb - buffersKb - cachedKb - sReclaimableKb + shmemKb);
		const swapTotalKb = getKb('SwapTotal');
		const swapFreeKb = getKb('SwapFree');
		const swapUsedKb = Math.max(0, swapTotalKb - swapFreeKb);

		const toGb = (kb: number) => +(kb / (1024 * 1024)).toFixed(1);
		const percent = totalKb > 0 ? Math.round((usedKb / totalKb) * 100) : 0;
		const swapPercent = swapTotalKb > 0 ? Math.round((swapUsedKb / swapTotalKb) * 100) : 0;

		return {
			usedGb: toGb(usedKb),
			totalGb: toGb(totalKb),
			availableGb: toGb(availKb),
			cachedGb: toGb(cachedKb + buffersKb),
			percent,
			swapUsedGb: toGb(swapUsedKb),
			swapTotalGb: toGb(swapTotalKb),
			swapPercent,
			level: (percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'normal') as
				| 'normal'
				| 'warn'
				| 'danger'
		};
	}

	async #readCpuPercent(): Promise<number> {
		const raw = await readFileTextAsync('/proc/stat');
		if (!raw) return 0;
		const firstLine = raw.split('\n', 1)[0] ?? '';
		const parts = firstLine.trim().split(/\s+/);
		if (parts[0] !== 'cpu') return 0;
		const nums = parts.slice(1).map(Number);
		const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
		const total = nums.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);

		if (this.#prevCpuTotal === 0) {
			this.#prevCpuTotal = total;
			this.#prevCpuIdle = idle;
			return 0;
		}
		const dTotal = total - this.#prevCpuTotal;
		const dIdle = idle - this.#prevCpuIdle;
		this.#prevCpuTotal = total;
		this.#prevCpuIdle = idle;
		if (dTotal <= 0) return 0;
		return Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
	}

	async #readDiskRateMb(): Promise<number> {
		const raw = await readFileTextAsync('/proc/diskstats');
		if (!raw) return 0;
		let totalSectors = 0;
		for (const line of raw.split('\n')) {
			const parts = line.trim().split(/\s+/);
			if (parts.length < 10) continue;
			const dev = parts[2];
			if (/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/.test(dev)) {
				totalSectors += (Number(parts[5]) || 0) + (Number(parts[9]) || 0);
			}
		}
		const now = Date.now();
		if (this.#prevDiskSectors < 0) {
			this.#prevDiskSectors = totalSectors;
			this.#prevDiskTimeMs = now;
			return 0;
		}
		const dt = Math.max(0.2, (now - this.#prevDiskTimeMs) / 1000);
		const dSec = Math.max(0, totalSectors - this.#prevDiskSectors);
		this.#prevDiskSectors = totalSectors;
		this.#prevDiskTimeMs = now;
		return Math.round(((dSec * 512) / (1024 * 1024) / dt) * 10) / 10;
	}

	async #readNetRateMb(): Promise<number> {
		const raw = await readFileTextAsync('/proc/net/dev');
		if (!raw) return 0;
		let totalBytes = 0;
		for (const line of raw.split('\n').slice(2)) {
			const colon = line.indexOf(':');
			if (colon < 0) continue;
			const iface = line.slice(0, colon).trim();
			if (
				!iface ||
				iface === 'lo' ||
				iface.startsWith('docker') ||
				iface.startsWith('veth') ||
				iface.startsWith('br-') ||
				iface.startsWith('virbr')
			) {
				continue;
			}
			const cols = line.slice(colon + 1).trim().split(/\s+/);
			totalBytes += (Number(cols[0]) || 0) + (Number(cols[8]) || 0);
		}
		const now = Date.now();
		if (this.#prevNetBytes < 0) {
			this.#prevNetBytes = totalBytes;
			this.#prevNetTimeMs = now;
			return 0;
		}
		const dt = Math.max(0.2, (now - this.#prevNetTimeMs) / 1000);
		const dBytes = Math.max(0, totalBytes - this.#prevNetBytes);
		this.#prevNetBytes = totalBytes;
		this.#prevNetTimeMs = now;
		return Math.round((dBytes / (1024 * 1024) / dt) * 100) / 100;
	}

	async #readLoadAvg(): Promise<string> {
		const raw = (await readFileTextAsync('/proc/loadavg')) ?? '';
		const parts = raw.trim().split(/\s+/);
		return parts.length >= 3 ? `${parts[0]} ${parts[1]} ${parts[2]}` : '0.00 0.00 0.00';
	}

	async #readPillBasics(prev: SysmonTelemetry): Promise<SysmonTelemetry> {
		if (!this.#hasActiveConsumer()) return prev;
		const [basics, cpuPercent, loadAvg] = await Promise.all([
			this.#readMemBasics(),
			this.#readCpuPercent(),
			this.#readLoadAvg()
		]);
		return {
			...prev,
			...basics,
			cpuPercent,
			loadAvg,
			ramHistory: pushHistory(prev.ramHistory, basics.percent),
			cpuHistory: pushHistory(prev.cpuHistory, cpuPercent)
		};
	}

	async #sampleFull(prev: SysmonTelemetry): Promise<SysmonTelemetry> {
		const [basics, cpuPercent, loadAvg, cpuTempPath, gpuSample, diskRateMb, netRateMb] =
			await Promise.all([
				this.#readMemBasics(),
				this.#readCpuPercent(),
				this.#readLoadAvg(),
				this.#findCpuTempPath(),
				this.#readGpuSample(),
				this.#readDiskRateMb(),
				this.#readNetRateMb()
			]);

		const cpuTempC = await this.#readTempMillic(cpuTempPath);
		const { hasGpu, gpuPercent, gpuTempC } = gpuSample;

		return {
			...basics,
			cpuPercent,
			cpuTempC,
			loadAvg,
			hasGpu,
			gpuPercent,
			gpuTempC,
			diskRateMb,
			netRateMb,
			ramHistory: pushHistory(prev.ramHistory, basics.percent),
			cpuHistory: pushHistory(prev.cpuHistory, cpuPercent),
			gpuHistory: pushHistory(prev.gpuHistory, gpuPercent),
			diskHistory: pushHistory(prev.diskHistory, diskRateMb),
			netHistory: pushHistory(prev.netHistory, netRateMb)
		};
	}

	#samplePanel(prev: SysmonTelemetry): Promise<SysmonTelemetry> {
		if (this.#sampleInFlight) return this.#sampleInFlight;
		this.#sampleInFlight = (async () => {
			try {
				this.#lastPanelSampleAt = Date.now();
				const next = await this.#sampleFull(prev);
				this.#psTick++;
				if (this.#panelRefCount > 0 && (this.#psTick === 1 || this.#psTick % 2 === 0)) {
					await this.#refreshProcesses();
				}
				return next;
			} finally {
				this.#sampleInFlight = null;
			}
		})();
		return this.#sampleInFlight;
	}

	async #refreshProcesses(): Promise<void> {
		if (this.#procInFlight) return this.#procInFlight;
		this.#procInFlight = (async () => {
			try {
				const out = await execStdout([
					'ps',
					'-eo',
					'pid=,ppid=,user:24=,stat=,ni=,nlwp=,rss=,%cpu=,etimes=,args='
				]);
				const parsed: ProcessEntry[] = [];
				for (const rawLine of out.split('\n')) {
					const line = rawLine.trim();
					if (!line) continue;
					const m = line.match(
						/^(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\d+)\s+(\d+)\s+([0-9.]+)\s+(\d+)\s+(.+)$/
					);
					if (!m) continue;
					const fullCommand = m[10].trim();
					const name = extractProcessName(fullCommand);
					const stat = m[4];
					const niceNum = Number(m[5]);
					parsed.push({
						pid: Number(m[1]),
						ppid: Number(m[2]),
						user: m[3],
						stat,
						isPaused: stat.startsWith('T') || stat.startsWith('t'),
						nice: Number.isFinite(niceNum) ? niceNum : 0,
						threads: Number(m[6]),
						rssMb: Math.round(Number(m[7]) / 1024),
						cpuPct: Math.round(Number(m[8]) * 10) / 10,
						uptimeSec: Number(m[9]),
						name,
						fullCommand,
						iconName: resolveProcessIcon(name)
					});
				}
				this.#totalTasks = parsed.length;
				this.#allProcs = parsed;
			} catch {
				// Keep previous snapshot
			} finally {
				this.#procInFlight = null;
			}
		})();
		return this.#procInFlight;
	}
}

let sharedStore: SysmonStore | null = null;

/** Lazily returns the shared {@link SysmonStore} (ZERO work at import time). */
export function getSysmonStore(getSession?: () => SessionContract | undefined): SysmonStore {
	if (!sharedStore) {
		sharedStore = new SysmonStore();
	}
	if (getSession) {
		sharedStore.bindSession(getSession);
	}
	return sharedStore;
}
