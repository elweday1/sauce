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
import type { SessionContract } from '#modules/logind-idle/types';
import { execAsync, getGI, poll, readFileTextAsync, type ReactiveBox } from '#gtk';
import { resolveBinary } from '#host';

export type ProcessSortKey = 'cpu' | 'memory' | 'name' | 'pid';
export type ProcessFilterMode = 'all' | 'user' | 'system';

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
	return String(getGI('GLib', '2.0')?.get_user_name?.() ?? 'user');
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

	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	let found: string | null = null;
	if (Gtk && Gdk) {
		try {
			const display = Gdk.Display.get_default();
			const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
			if (theme) {
				const cleaned = key.replace(/-bin$|\.bin$|-wrapped$/, '');
				const candidates = [key, cleaned];
				if (key.includes('chrom')) candidates.push('chromium', 'google-chrome');
				if (key.includes('firefox')) candidates.push('firefox');
				if (key.includes('code')) candidates.push('visual-studio-code', 'code');
				if (key.includes('ghostty') || key.includes('kitty') || key.includes('alacritty')) {
					candidates.push(key, 'utilities-terminal');
				}
				for (const c of candidates) {
					if (theme.has_icon(c)) {
						found = c;
						break;
					}
				}
			}
		} catch {
			// ignore headless display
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

	if (!opts.grouped) {
		return [...filtered]
			.sort(comparator)
			.slice(0, q ? 45 : 35)
			.map((p) => ({
				...p,
				groupKey: `pid:${p.pid}`,
				children: [p],
				childCount: 0
			}));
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
		members.sort(comparator);
		const lead = members[0];
		if (members.length === 1) {
			rows.push({
				...lead,
				groupKey: key,
				children: members,
				childCount: 0
			});
		} else {
			let sumCpu = 0;
			let sumRss = 0;
			let sumThreads = 0;
			for (const m of members) {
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
				children: members,
				childCount: members.length
			});
		}
	}

	rows.sort(comparator);
	return rows.slice(0, q ? 45 : 35);
}

function resolveDgopBinary(): string | null {
	return resolveBinary('dgop');
}

function listDirNames(dirPath: string): string[] {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.Dir?.open) return [];
	try {
		const dir = GLib.Dir.open(dirPath, 0);
		const out: string[] = [];
		let ent: string | null;
		while ((ent = dir.read_name()) !== null) {
			out.push(ent);
		}
		dir.close?.();
		return out;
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
	#holdOrder = false;
	#psTick = 0;
	#totalTasks = $state(0);

	#dgopBin: string | null | undefined = undefined;
	#dgopCpuCursor = '';
	#dgopProcCursor = '';
	#dgopDiskCursor = '';
	#dgopNetCursor = '';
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

	#getDgopBin(): string | null {
		if (this.#dgopBin === undefined) {
			this.#dgopBin = resolveDgopBinary();
		}
		return this.#dgopBin;
	}

	#ensurePoller(): ReactiveBox<SysmonTelemetry> {
		if (!this.#telemetryBox) {
			this.#telemetryBox = poll<SysmonTelemetry>(
				3000,
				createInitialTelemetry(),
				async (prev) => {
					const base = untrack(() => this.#manualSnap) ?? prev;
					this.#manualSnap = null;

					if (this.#panelRefCount <= 0) {
						// Bar pill only: zero subprocesses, lightweight /proc/meminfo read only
						const basics = await this.#readMemBasics();
						if (
							base.totalGb > 0 &&
							base.percent === basics.percent &&
							base.usedGb === basics.usedGb &&
							base.swapUsedGb === basics.swapUsedGb
						) {
							return base;
						}
						return {
							...base,
							...basics,
							ramHistory: [...base.ramHistory.slice(-(HISTORY_LEN - 1)), basics.percent]
						};
					}

					// Panel open: throttle to calm >=2.5s cadence (dgop cursor mode or /proc+ps fallback)
					const now = Date.now();
					if (now - this.#lastPanelSampleAt < 2200) return base;
					return this.#samplePanel(base);
				},
				{
					paused: () => {
						const s = this.#sessionGetter();
						return Boolean(s?.locked || s?.dpmsOff);
					}
				}
			);
		}
		return this.#telemetryBox;
	}

	get current(): SysmonState {
		const box = this.#ensurePoller();
		const snap = this.#manualSnap ?? box.current;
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
			if (this.#panelRefCount === 0) {
				this.#holdOrder = false;
				this.#allProcs = [];
			}
		};
	}

	async #primeAndRefresh(): Promise<void> {
		const prev = untrack(() => {
			const box = this.#ensurePoller();
			return this.#manualSnap ?? box.current;
		});
		// Instant <25ms first render via /proc + ps when opening cold (no 600ms "Loading processes..." stall),
		// then seamlessly hand off to dgop cursor mode for live delta CPU%, temp, and PSS/RSS metrics.
		if (this.#allProcs.length === 0) {
			try {
				const [fastSnap] = await Promise.all([this.#sampleFull(prev), this.#refreshProcesses()]);
				if (this.#panelRefCount > 0) {
					this.#manualSnap = fastSnap;
				}
			} catch {
				// continue to dgop sample below
			}
		}
		// If we already have warm dgop cursors (180ms fast path), refresh immediately;
		// otherwise seed dgop cursors in the background so the next 3s tick is already fast cursor-mode.
		const dgop = this.#getDgopBin();
		if (dgop && this.#panelRefCount > 0) {
			const latest = untrack(() => this.#manualSnap ?? prev);
			const next = await this.#samplePanel(latest);
			if (this.#panelRefCount > 0) {
				this.#manualSnap = next;
			}
		}
	}

	setHoldOrder(hold: boolean): void {
		this.#holdOrder = hold;
	}

	async refreshNow(): Promise<void> {
		const prev = untrack(() => {
			const box = this.#ensurePoller();
			return this.#manualSnap ?? box.current;
		});
		const next = await this.#samplePanel(prev);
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

	async killProcess(pid: number): Promise<void> {
		if (!Number.isInteger(pid) || pid <= 1) return;
		await execAsync(['kill', '-TERM', String(pid)]).catch(() => {});
		if (this.#panelRefCount > 0) setTimeout(() => void this.#refreshProcesses(), 300);
	}

	async forceKillProcess(pid: number): Promise<void> {
		if (!Number.isInteger(pid) || pid <= 1) return;
		await execAsync(['kill', '-KILL', String(pid)]).catch(() => {});
		if (this.#panelRefCount > 0) setTimeout(() => void this.#refreshProcesses(), 300);
	}

	async killGroup(pids: number[], force = false): Promise<void> {
		const valid = pids.filter((p) => Number.isInteger(p) && p > 1);
		if (valid.length === 0) return;
		await execAsync(['kill', force ? '-KILL' : '-TERM', ...valid.map(String)]).catch(() => {});
		if (this.#panelRefCount > 0) setTimeout(() => void this.#refreshProcesses(), 300);
	}

	async endProcessTree(pid: number): Promise<void> {
		if (!Number.isInteger(pid) || pid <= 1) return;
		await execAsync(['pkill', '-TERM', '-P', String(pid)]).catch(() => {});
		await execAsync(['kill', '-TERM', String(pid)]).catch(() => {});
		if (this.#panelRefCount > 0) setTimeout(() => void this.#refreshProcesses(), 300);
	}

	async setPaused(pid: number, paused: boolean): Promise<void> {
		if (!Number.isInteger(pid) || pid <= 1) return;
		await execAsync(['kill', paused ? '-STOP' : '-CONT', String(pid)]).catch(() => {});
		if (this.#panelRefCount > 0) setTimeout(() => void this.#refreshProcesses(), 220);
	}

	async setPriority(pid: number, nice: number): Promise<void> {
		if (!Number.isInteger(pid) || pid <= 1) return;
		await execAsync(['renice', '-n', String(nice), '-p', String(pid)]).catch(() => {});
		if (this.#panelRefCount > 0) setTimeout(() => void this.#refreshProcesses(), 260);
	}

	async #findCpuTempPath(): Promise<string | null> {
		if (this.#cpuTempPath !== undefined) return this.#cpuTempPath;
		const preferred = ['k10temp', 'coretemp', 'zenpower', 'cpu_thermal', 'acpitz'];
		const candidates: Array<{ priority: number; path: string }> = [];
		const hwmons = listDirNames('/sys/class/hwmon').filter((d) => d.startsWith('hwmon'));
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
		const entries = listDirNames(hwDir).filter((d) => d.startsWith('hwmon'));
		for (const hw of entries) {
			const p = `${hwDir}/${hw}/temp1_input`;
			if ((await readFileTextAsync(p)) !== null) {
				return p;
			}
		}
		return null;
	}

	async #findHwmonTempByNames(names: readonly string[]): Promise<string | null> {
		const hwmons = listDirNames('/sys/class/hwmon').filter((d) => d.startsWith('hwmon'));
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

		const cards = listDirNames('/sys/class/drm')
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
					const out = await execAsync([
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
			if (/^(sd[a-z]|vd[a-z]|nvme\d+n\d+|mmcblk\d+)$/.test(dev)) {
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
			if (!iface || iface === 'lo' || iface.startsWith('docker') || iface.startsWith('veth')) continue;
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
			ramHistory: [...prev.ramHistory.slice(-(HISTORY_LEN - 1)), basics.percent],
			cpuHistory: [...prev.cpuHistory.slice(-(HISTORY_LEN - 1)), cpuPercent],
			gpuHistory: [...prev.gpuHistory.slice(-(HISTORY_LEN - 1)), gpuPercent],
			diskHistory: [...prev.diskHistory.slice(-(HISTORY_LEN - 1)), diskRateMb],
			netHistory: [...prev.netHistory.slice(-(HISTORY_LEN - 1)), netRateMb]
		};
	}

	#samplePanel(prev: SysmonTelemetry): Promise<SysmonTelemetry> {
		if (this.#sampleInFlight) return this.#sampleInFlight;
		this.#sampleInFlight = (async () => {
			try {
				this.#lastPanelSampleAt = Date.now();
				const dgop = this.#getDgopBin();
				if (dgop) {
					const viaDgop = await this.#sampleViaDgop(dgop, prev);
					if (viaDgop) return viaDgop;
				}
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

	async #sampleViaDgop(dgopBin: string, prev: SysmonTelemetry): Promise<SysmonTelemetry | null> {
		try {
			const sortArg = untrack(() => this.#sortBy);
			const argv = [
				dgopBin,
				'meta',
				'--modules',
				'cpu,memory,processes,disk-rate,net-rate,system',
				'--merge-children=false',
				'--limit',
				'70',
				'--sort',
				sortArg,
				'--json'
			];
			if (this.#dgopCpuCursor) argv.push('--cpu-cursor', this.#dgopCpuCursor);
			if (this.#dgopProcCursor) argv.push('--proc-cursor', this.#dgopProcCursor);
			if (this.#dgopDiskCursor) argv.push('--disk-rate-cursor', this.#dgopDiskCursor);
			if (this.#dgopNetCursor) argv.push('--net-rate-cursor', this.#dgopNetCursor);

			const [raw, gpuSample] = await Promise.all([execAsync(argv), this.#readGpuSample()]);
			const { hasGpu, gpuPercent, gpuTempC } = gpuSample;

			const data = JSON.parse(raw) as any;
			if (!data || typeof data !== 'object') return null;

			if (typeof data.cpu?.cursor === 'string') this.#dgopCpuCursor = data.cpu.cursor;
			if (typeof data.cursor === 'string') this.#dgopProcCursor = data.cursor;
			if (typeof data.diskrate?.cursor === 'string') this.#dgopDiskCursor = data.diskrate.cursor;
			if (typeof data.netrate?.cursor === 'string') this.#dgopNetCursor = data.netrate.cursor;

			const mem = data.memory ?? {};
			const toGb = (kb: number) => +(Math.max(0, Number(kb) || 0) / (1024 * 1024)).toFixed(1);
			const totalKb = Number(mem.total) || 0;
			const usedKb = Number(mem.used) || 0;
			const availKb = Number(mem.available) || 0;
			const cachedKb = (Number(mem.cached) || 0) + (Number(mem.buffers) || 0);
			const swapTotalKb = Number(mem.swaptotal) || 0;
			const swapFreeKb = Number(mem.swapfree) || 0;
			const swapUsedKb = Math.max(0, swapTotalKb - swapFreeKb);
			const percent =
				typeof mem.usedPercent === 'number' && Number.isFinite(mem.usedPercent)
					? Math.max(0, Math.min(100, Math.round(mem.usedPercent)))
					: totalKb > 0
						? Math.round((usedKb / totalKb) * 100)
						: 0;
			const swapPercent = swapTotalKb > 0 ? Math.round((swapUsedKb / swapTotalKb) * 100) : 0;

			const cpuPercent = Math.max(0, Math.min(100, Math.round(Number(data.cpu?.usage) || 0)));
			const cpuTempRaw = Number(data.cpu?.temperature);
			const cpuTempC = Number.isFinite(cpuTempRaw) && cpuTempRaw > 0 ? Math.round(cpuTempRaw) : null;
			const loadAvg =
				typeof data.system?.loadavg === 'string' && data.system.loadavg.trim()
					? data.system.loadavg.trim()
					: prev.loadAvg;
			if (typeof data.system?.processes === 'number' && data.system.processes > 0) {
				this.#totalTasks = data.system.processes;
			}

			let diskBytesPerSec = 0;
			if (Array.isArray(data.diskrate?.disks)) {
				for (const d of data.diskrate.disks) {
					diskBytesPerSec += (Number(d.readrate) || 0) + (Number(d.writerate) || 0);
				}
			}
			const diskRateMb = Math.round((diskBytesPerSec / (1024 * 1024)) * 10) / 10;

			let netBytesPerSec = 0;
			if (Array.isArray(data.netrate?.interfaces)) {
				for (const iface of data.netrate.interfaces) {
					const name = String(iface.interface ?? '');
					if (!name || name === 'lo' || name.startsWith('docker') || name.startsWith('veth')) continue;
					netBytesPerSec += (Number(iface.rxrate) || 0) + (Number(iface.txrate) || 0);
				}
			}
			const netRateMb = Math.round((netBytesPerSec / (1024 * 1024)) * 100) / 100;

			if (this.#panelRefCount > 0 && Array.isArray(data.processes)) {
				const parsed: ProcessEntry[] = [];
				for (const p of data.processes) {
					const pid = Number(p.pid);
					if (!Number.isFinite(pid) || pid <= 0) continue;
					const fullCommand = String(p.fullCommand || p.command || '').trim();
					const name = String(p.command || extractProcessName(fullCommand)).trim() || 'unknown';
					const rssKb = Number(p.rssKB ?? p.memoryKB ?? 0) || 0;
					parsed.push({
						pid,
						ppid: Number(p.ppid) || 0,
						user: String(p.username || 'root'),
						stat: 'S',
						isPaused: false,
						nice: 0,
						threads: 1,
						rssMb: Math.round(rssKb / 1024),
						cpuPct: Math.round((Number(p.cpu) || 0) * 10) / 10,
						uptimeSec: -1,
						name,
						fullCommand: fullCommand || name,
						iconName: resolveProcessIcon(name)
					});
				}
				if (this.#holdOrder && this.#allProcs.length > 0) {
					const byPid = new Map(parsed.map((p) => [p.pid, p]));
					this.#allProcs = this.#allProcs.map((old) => byPid.get(old.pid) ?? old);
				} else {
					this.#allProcs = parsed;
				}
			}

			return {
				usedGb: toGb(usedKb),
				totalGb: toGb(totalKb),
				availableGb: toGb(availKb),
				cachedGb: toGb(cachedKb),
				percent,
				cpuPercent,
				cpuTempC,
				loadAvg,
				swapUsedGb: toGb(swapUsedKb),
				swapTotalGb: toGb(swapTotalKb),
				swapPercent,
				hasGpu,
				gpuPercent,
				gpuTempC,
				diskRateMb,
				netRateMb,
				level: percent >= 90 ? 'danger' : percent >= 75 ? 'warn' : 'normal',
				ramHistory: [...prev.ramHistory.slice(-(HISTORY_LEN - 1)), percent],
				cpuHistory: [...prev.cpuHistory.slice(-(HISTORY_LEN - 1)), cpuPercent],
				gpuHistory: [...prev.gpuHistory.slice(-(HISTORY_LEN - 1)), gpuPercent],
				diskHistory: [...prev.diskHistory.slice(-(HISTORY_LEN - 1)), diskRateMb],
				netHistory: [...prev.netHistory.slice(-(HISTORY_LEN - 1)), netRateMb]
			};
		} catch {
			return null;
		}
	}

	async #refreshProcesses(): Promise<void> {
		if (this.#procInFlight) return this.#procInFlight;
		this.#procInFlight = (async () => {
			try {
				const out = await execAsync([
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
				if (this.#holdOrder && this.#allProcs.length > 0) {
					const byPid = new Map(parsed.map((p) => [p.pid, p]));
					this.#allProcs = this.#allProcs.map((old) => byPid.get(old.pid) ?? old);
				} else {
					this.#allProcs = parsed;
				}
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
