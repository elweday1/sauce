/**
 * Zero-subprocess-at-idle Linux System Monitor & Process Center service!
 *
 * Parity with upstream Dux Shell (`ProcessListPopout.qml`, `DeviceSummaryTiles.qml`,
 * `ProcessesView.qml`, `ProcessDetailStrip.qml`, `ProcessContextMenu.qml`):
 *  - Pure `/proc` + `/sys` telemetry for CPU (+ temp + load), Memory (+ Cached + Swap),
 *    GPU (auto-detected via `/sys/class/drm`), Disk I/O (`/proc/diskstats`), and
 *    Network I/O (`/proc/net/dev`), each with a 40-sample history ring buffer.
 *  - Full process table (`ps`) queried ONLY while the popover is open, with:
 *    - App grouping (merges multi-process apps with expandable member rows)
 *    - Search + All/User/System filtering
 *    - Sortable Name / CPU / Memory / PID columns (ascending & descending)
 *    - Hold-order freeze while inspecting/expanding/opening context menu
 *    - Full process actions: Pause (SIGSTOP) / Resume (SIGCONT), Priority (`renice`),
 *      Quit (SIGTERM), Force Quit (SIGKILL), End Process Tree.
 */

import { execAsync, getGI, poll, readFileText } from 'svelte-gjs';
import { popouts } from './popouts.svelte.ts';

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

export interface MemoryState {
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
	sortBy: ProcessSortKey;
	sortAscending: boolean;
	currentUser: string;
	totalProcesses: number;
	allProcesses: ProcessEntry[];
}

const HISTORY_LEN = 36;
const currentUsername = String(getGI('GLib', '2.0')?.get_user_name?.() ?? 'nasser');

let prevCpuTotal = 0;
let prevCpuIdle = 0;
let prevDiskSectors = -1;
let prevDiskTimeMs = 0;
let prevNetBytes = -1;
let prevNetTimeMs = 0;

let cachedCpuTempPath: string | null | undefined = undefined;
let cachedGpuBusyPath: string | null | undefined = undefined;
let cachedGpuTempPath: string | null | undefined = undefined;

function findCpuTempPath(): string | null {
	if (cachedCpuTempPath !== undefined) return cachedCpuTempPath;
	const preferred = ['k10temp', 'coretemp', 'zenpower', 'cpu_thermal', 'acpitz'];
	const candidates: Array<{ priority: number; path: string }> = [];
	for (let i = 0; i < 16; i++) {
		const nameRaw = readFileText(`/sys/class/hwmon/hwmon${i}/name`);
		if (!nameRaw) continue;
		const name = nameRaw.trim().toLowerCase();
		const prio = preferred.indexOf(name);
		if (prio >= 0) {
			const p = `/sys/class/hwmon/hwmon${i}/temp1_input`;
			if (readFileText(p) !== null) {
				candidates.push({ priority: prio, path: p });
			}
		}
	}
	candidates.sort((a, b) => a.priority - b.priority);
	cachedCpuTempPath = candidates[0]?.path ?? null;
	return cachedCpuTempPath;
}

function findGpuPaths(): { busy: string | null; temp: string | null } {
	if (cachedGpuBusyPath !== undefined) {
		return { busy: cachedGpuBusyPath, temp: cachedGpuTempPath ?? null };
	}
	cachedGpuBusyPath = null;
	cachedGpuTempPath = null;
	for (let c = 0; c < 4; c++) {
		const busy = `/sys/class/drm/card${c}/device/gpu_busy_percent`;
		if (readFileText(busy) !== null) {
			cachedGpuBusyPath = busy;
			for (let h = 0; h < 16; h++) {
				const p = `/sys/class/drm/card${c}/device/hwmon/hwmon${h}/temp1_input`;
				if (readFileText(p) !== null) {
					cachedGpuTempPath = p;
					break;
				}
			}
			break;
		}
	}
	return { busy: cachedGpuBusyPath, temp: cachedGpuTempPath };
}

function readTempMillic(path: string | null): number | null {
	if (!path) return null;
	const raw = readFileText(path);
	if (!raw) return null;
	const mc = Number(raw.trim());
	if (!Number.isFinite(mc) || mc <= 0) return null;
	return Math.round(mc / 1000);
}

function readCpuPercent(): number {
	const raw = readFileText('/proc/stat');
	if (!raw) return 0;
	const firstLine = raw.split('\n', 1)[0] ?? '';
	const parts = firstLine.trim().split(/\s+/);
	if (parts[0] !== 'cpu') return 0;
	const nums = parts.slice(1).map(Number);
	const idle = (nums[3] ?? 0) + (nums[4] ?? 0);
	const total = nums.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);

	if (prevCpuTotal === 0) {
		prevCpuTotal = total;
		prevCpuIdle = idle;
		return 0;
	}

	const dTotal = total - prevCpuTotal;
	const dIdle = idle - prevCpuIdle;
	prevCpuTotal = total;
	prevCpuIdle = idle;

	if (dTotal <= 0) return 0;
	return Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 100)));
}

function readDiskRateMb(): number {
	const raw = readFileText('/proc/diskstats');
	if (!raw) return 0;
	let totalSectors = 0;
	for (const line of raw.split('\n')) {
		const parts = line.trim().split(/\s+/);
		if (parts.length < 10) continue;
		const dev = parts[2];
		// Count whole block devices (nvme0n1, sda, vda) to avoid double counting partitions
		if (/^(sd[a-z]|vd[a-z]|nvme\d+n\d+|mmcblk\d+)$/.test(dev)) {
			totalSectors += (Number(parts[5]) || 0) + (Number(parts[9]) || 0);
		}
	}
	const now = Date.now();
	if (prevDiskSectors < 0) {
		prevDiskSectors = totalSectors;
		prevDiskTimeMs = now;
		return 0;
	}
	const dt = Math.max(0.2, (now - prevDiskTimeMs) / 1000);
	const dSec = Math.max(0, totalSectors - prevDiskSectors);
	prevDiskSectors = totalSectors;
	prevDiskTimeMs = now;
	return Math.round(((dSec * 512) / (1024 * 1024) / dt) * 10) / 10;
}

function readNetRateMb(): number {
	const raw = readFileText('/proc/net/dev');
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
	if (prevNetBytes < 0) {
		prevNetBytes = totalBytes;
		prevNetTimeMs = now;
		return 0;
	}
	const dt = Math.max(0.2, (now - prevNetTimeMs) / 1000);
	const dBytes = Math.max(0, totalBytes - prevNetBytes);
	prevNetBytes = totalBytes;
	prevNetTimeMs = now;
	return Math.round((dBytes / (1024 * 1024) / dt) * 100) / 100;
}

function readLoadAvg(): string {
	const raw = readFileText('/proc/loadavg') ?? '';
	const parts = raw.trim().split(/\s+/);
	return parts.length >= 3 ? `${parts[0]} ${parts[1]} ${parts[2]}` : '0.00';
}

function readMemBasics() {
	const raw = readFileText('/proc/meminfo') ?? '';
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
	// Match upstream DMS (`dgop` / `htop` / `free`) actual allocated memory formula:
	// MemTotal - MemFree - Buffers - Cached - SReclaimable + Shmem
	// (avoids Linux MemAvailable's ~500MB watermark reserve that inflated the bar readout!)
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

const procIconCache = new Map<string, string | null>();
function resolveProcessIcon(comm: string): string | null {
	const key = comm.toLowerCase();
	if (procIconCache.has(key)) return procIconCache.get(key) ?? null;

	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	let found: string | null = null;
	if (Gtk && Gdk) {
		const display = Gdk.Display.get_default();
		const theme = display ? Gtk.IconTheme.get_for_display(display) : null;
		if (theme) {
			const cleaned = key.replace(/-bin$|\.bin$|-wrapped$/, '');
			const candidates = [key, cleaned];
			if (key.includes('chrom')) candidates.push('chromium', 'google-chrome');
			if (key.includes('firefox')) candidates.push('firefox');
			if (key.includes('electron') || key.includes('antigravity')) candidates.push('antigravity');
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
	}
	procIconCache.set(key, found);
	return found;
}

export function resolveProcessGlyph(name: string, cmd = ''): string {
	const hay = `${name} ${cmd}`.toLowerCase();
	if (/\b(chrom|firefox|brave|helium|zen|vivaldi|edge|webkit|browser)\b/.test(hay)) return 'public';
	if (/\b(antigravity|code|vscode|nvim|neovim|vim|zed|helix|idea|pycharm|android-studio|language_server)\b/.test(hay)) return 'code';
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
	const kb = Math.round(mbPerSec * 1024);
	return `${kb} KB/s`;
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

let popoverOpen = false;
let holdOrder = false;
let allProcsState = $state<ProcessEntry[]>([]);
let sortByState = $state<ProcessSortKey>('memory');
let sortAscState = $state(false);
let psTick = 0;

function extractProcessName(args: string): string {
	const trimmed = args.trim();
	if (!trimmed) return 'unknown';
	// Kernel threads appear as [kworker/u16:2]
	if (trimmed.startsWith('[')) {
		const end = trimmed.indexOf(']');
		return end > 1 ? trimmed.slice(1, end) : trimmed;
	}
	const firstToken = trimmed.split(/\s+/, 1)[0] ?? trimmed;
	const slash = firstToken.lastIndexOf('/');
	return slash >= 0 ? firstToken.slice(slash + 1) || firstToken : firstToken;
}

async function refreshProcesses(): Promise<void> {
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

		if (holdOrder && allProcsState.length > 0) {
			// Update metrics in-place without reordering rows under the pointer
			const byPid = new Map(parsed.map((p) => [p.pid, p]));
			allProcsState = allProcsState.map((old) => byPid.get(old.pid) ?? old);
		} else {
			allProcsState = parsed;
		}
	} catch {
		// keep previous
	}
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
			.slice(0, 60)
			.map((p) => ({
				...p,
				groupKey: `pid:${p.pid}`,
				children: [p],
				childCount: 0
			}));
	}

	// Group by normalized process name + user (merges Chromium/Electron/Firefox helper pools!)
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
	return rows.slice(0, 50);
}

const initMem = readMemBasics();
const initCpu = readCpuPercent();
const initGpuPaths = findGpuPaths();
const initGpuPct = initGpuPaths.busy ? Number((readFileText(initGpuPaths.busy) ?? '0').trim()) || 0 : 0;
readDiskRateMb();
readNetRateMb();

function sampleFullTelemetry(prev: typeof initSnapshot) {
	const basics = readMemBasics();
	const ramHistory = [...prev.ramHistory.slice(-(HISTORY_LEN - 1)), basics.percent];
	const cpuPercent = readCpuPercent();
	const cpuTempC = readTempMillic(findCpuTempPath());
	const loadAvg = readLoadAvg();
	const gpuPaths = findGpuPaths();
	const gpuPercent = gpuPaths.busy
		? Math.max(0, Math.min(100, Number((readFileText(gpuPaths.busy) ?? '0').trim()) || 0))
		: 0;
	const gpuTempC = readTempMillic(gpuPaths.temp);
	const diskRateMb = readDiskRateMb();
	const netRateMb = readNetRateMb();

	return {
		...basics,
		cpuPercent,
		cpuTempC,
		loadAvg,
		hasGpu: gpuPaths.busy !== null,
		gpuPercent,
		gpuTempC,
		diskRateMb,
		netRateMb,
		ramHistory,
		cpuHistory: [...prev.cpuHistory.slice(-(HISTORY_LEN - 1)), cpuPercent],
		gpuHistory: [...prev.gpuHistory.slice(-(HISTORY_LEN - 1)), gpuPercent],
		diskHistory: [...prev.diskHistory.slice(-(HISTORY_LEN - 1)), diskRateMb],
		netHistory: [...prev.netHistory.slice(-(HISTORY_LEN - 1)), netRateMb]
	};
}

const initSnapshot = {
	...initMem,
	cpuPercent: initCpu,
	cpuTempC: readTempMillic(findCpuTempPath()),
	loadAvg: readLoadAvg(),
	hasGpu: initGpuPaths.busy !== null,
	gpuPercent: initGpuPct,
	gpuTempC: readTempMillic(initGpuPaths.temp),
	diskRateMb: 0,
	netRateMb: 0,
	ramHistory: Array(HISTORY_LEN).fill(initMem.percent),
	cpuHistory: Array(HISTORY_LEN).fill(initCpu),
	gpuHistory: Array(HISTORY_LEN).fill(initGpuPct),
	diskHistory: Array(HISTORY_LEN).fill(0),
	netHistory: Array(HISTORY_LEN).fill(0)
};

let manualSnapshot = $state<typeof initSnapshot | null>(null);

const memBox = poll(2500, initSnapshot, (prev) => {
	const base = manualSnapshot ?? prev;
	manualSnapshot = null;
	// When popover is closed, stay ultra-lightweight: only read `/proc/meminfo`!
	// Skip allocating a new state snapshot when the bar label values are unchanged so
	// the blurred top bar avoids unnecessary GTK relayouts & Vulkan submits.
	if (!popoverOpen) {
		const basics = readMemBasics();
		if (
			base.percent === basics.percent &&
			base.usedGb === basics.usedGb &&
			base.swapUsedGb === basics.swapUsedGb
		) {
			base.ramHistory.push(basics.percent);
			if (base.ramHistory.length > HISTORY_LEN) base.ramHistory.shift();
			return base;
		}
		return {
			...base,
			...basics,
			ramHistory: [...base.ramHistory.slice(-(HISTORY_LEN - 1)), basics.percent]
		};
	}

	psTick++;
	if (psTick % 2 === 0) {
		void refreshProcesses();
	}

	return sampleFullTelemetry(base);
});

export class MemoryService {
	get current(): MemoryState {
		const snap = manualSnapshot ?? memBox.current;
		return {
			...snap,
			sortBy: sortByState,
			sortAscending: sortAscState,
			currentUser: currentUsername,
			totalProcesses: allProcsState.length,
			allProcesses: allProcsState
		};
	}

	setPopoverOpen(open: boolean) {
		popoverOpen = open;
		if (!open) holdOrder = false;
		if (open) {
			psTick = 0;
			manualSnapshot = sampleFullTelemetry(manualSnapshot ?? memBox.current);
			void refreshProcesses();
		}
	}

	setHoldOrder(hold: boolean) {
		holdOrder = hold;
	}

	refreshNow() {
		manualSnapshot = sampleFullTelemetry(manualSnapshot ?? memBox.current);
		void refreshProcesses();
	}

	setSortBy(mode: ProcessSortKey) {
		if (sortByState === mode) {
			sortAscState = !sortAscState;
		} else {
			sortByState = mode;
			sortAscState = false;
		}
	}

	selectSort(mode: ProcessSortKey) {
		sortByState = mode;
		sortAscState = false;
	}

	killProcess(pid: number) {
		execAsync(['kill', '-TERM', String(pid)])
			.then(() => {
				if (popoverOpen) setTimeout(() => void refreshProcesses(), 350);
			})
			.catch(() => {});
	}

	forceKillProcess(pid: number) {
		execAsync(['kill', '-KILL', String(pid)])
			.then(() => {
				if (popoverOpen) setTimeout(() => void refreshProcesses(), 350);
			})
			.catch(() => {});
	}

	killGroup(pids: number[], force = false) {
		const valid = pids.filter((p) => Number.isFinite(p) && p > 1);
		if (valid.length === 0) return;
		execAsync(['kill', force ? '-KILL' : '-TERM', ...valid.map(String)])
			.then(() => {
				if (popoverOpen) setTimeout(() => void refreshProcesses(), 350);
			})
			.catch(() => {});
	}

	endProcessTree(pid: number) {
		execAsync(['sh', '-c', `pkill -TERM -P ${pid} 2>/dev/null || true; kill -TERM ${pid}`])
			.then(() => {
				if (popoverOpen) setTimeout(() => void refreshProcesses(), 350);
			})
			.catch(() => {});
	}

	setPaused(pid: number, paused: boolean) {
		execAsync(['kill', paused ? '-STOP' : '-CONT', String(pid)])
			.then(() => {
				if (popoverOpen) setTimeout(() => void refreshProcesses(), 250);
			})
			.catch(() => {});
	}

	setPriority(pid: number, nice: number) {
		execAsync(['renice', '-n', String(nice), '-p', String(pid)])
			.then(() => {
				if (popoverOpen) setTimeout(() => void refreshProcesses(), 300);
			})
			.catch(() => {});
	}

	openProcessList() {
		popouts.toggle('processlist');
	}
}

export const memory = new MemoryService();
