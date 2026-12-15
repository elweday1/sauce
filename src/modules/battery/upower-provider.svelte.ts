/**
 * 0 Hz Event-Driven UPower Battery, Peripheral Power, History, Inhibitors & Energy Culprits Provider (`upower`).
 *
 * Implements {@link BatteryContract}:
 * - 0 Hz event-driven `org.freedesktop.UPower` D-Bus (`DeviceAdded`, `DeviceRemoved`, and
 *   per-device `PropertiesChanged` — ZERO 5s/30s polling loops!).
 * - Multi-battery aggregation across all internal `PowerSupply` batteries (ThinkPad dual-battery,
 *   Apple Silicon `macsmc-battery`, Qualcomm, ROG Flow Z13), with `EnergyRate`, `Capacity`
 *   (`healthPercent`), `ChargeCycles`, and async `charge_now * voltage_now` fallback.
 * - Tracks all UPower peripheral batteries (Bluetooth headsets, mice, keyboards, controllers, styluses).
 * - Async `refreshHistory()` via native `org.freedesktop.UPower.Device.GetHistory` over
 *   `Gio.DBus.system.call` (ZERO `call_sync`, ZERO `gdbus`/`upower` forks!).
 * - Visible sleep inhibitors via async `org.freedesktop.login1.Manager.ListInhibitors()` updated
 *   on `BlockInhibited`/`DelayInhibited` `PropertiesChanged` (0 Hz).
 * - On-demand `refreshEnergyCulprits()` (0% background CPU!) sampling `/proc/<pid>/{stat,status,comm}`
 *   500 ms apart ONLY when explicitly requested while the Battery popover is open.
 * - ZERO import-time or constructor side effects; every proxy & subscription releases in `stop()`.
 */

import type {
	BatteryContract,
	BatteryHistoryPoint,
	EnergyCulprit,
	PeripheralBatteryInfo,
	SleepInhibitor
} from './types.ts';
import {
	call,
	createDbusClient,
	t,
	watchName,
	type DbusClient
} from '#sys/dbus';
import { listDir, readText } from '#sys/fs';
import {
	defineSettings,
	owned,
	type EventEmitter,
	type ModuleBehavior,
	type ModuleContext
} from '#host';

const UPOWER_NAME = 'org.freedesktop.UPower';
const UPOWER_ROOT_PATH = '/org/freedesktop/UPower';
const UPOWER_ROOT_IFACE = 'org.freedesktop.UPower';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';
const UPOWER_DISPLAY_DEVICE_PATH = '/org/freedesktop/UPower/devices/DisplayDevice';

const LOGIN1_NAME = 'org.freedesktop.login1';
const LOGIN1_MANAGER_PATH = '/org/freedesktop/login1';
const LOGIN1_MANAGER_IFACE = 'org.freedesktop.login1.Manager';

// Linux user-space clock ticks per second (USER_HZ = 100 across Linux architectures)
const LINUX_USER_HZ = 100;
const CULPRIT_SAMPLE_WINDOW_MS = 500;

const UPOWER_ROOT_SCHEMA = {
	methods: {
		EnumerateDevices: { returns: [t.array(t.objPath)] }
	},
	properties: {
		OnBattery: { type: t.bool }
	},
	signals: {
		DeviceAdded: [t.objPath],
		DeviceRemoved: [t.objPath]
	}
} as const;

interface TrackedUpowerDevice {
	path: string;
	client: DbusClient;
	props: Record<string, any>;
}

interface ProcSample {
	pid: number;
	comm: string;
	cpuTicks: number;
	wakeups: number;
}

function upowerPeripheralMeta(typeCode: number, model: string): { icon: string; kind: string } {
	const m = model.toLowerCase();
	if (typeCode === 5 || m.includes('mouse')) return { icon: 'mouse', kind: 'Mouse' };
	if (typeCode === 6 || m.includes('keyboard') || m.includes(' kb')) {
		return { icon: 'keyboard', kind: 'Keyboard' };
	}
	if (
		typeCode === 17 ||
		typeCode === 19 ||
		typeCode === 21 ||
		/xm[3-6]|wh-|wf-|head|airpods|buds|ear|sony|bose/.test(m)
	) {
		return { icon: 'headphones', kind: 'Audio' };
	}
	if (typeCode === 18 || /speaker/.test(m)) return { icon: 'speaker', kind: 'Speaker' };
	if (typeCode === 12 || /controller|gamepad|dualsense|xbox|joy-con/.test(m)) {
		return { icon: 'sports_esports', kind: 'Controller' };
	}
	if (typeCode === 10 || typeCode === 13 || /stylus|pen|wacom|tablet/.test(m)) {
		return { icon: 'stylus', kind: 'Stylus' };
	}
	if (typeCode === 8 || /phone|iphone|pixel|galaxy/.test(m)) {
		return { icon: 'smartphone', kind: 'Phone' };
	}
	if (typeCode === 26 || /watch|band|ring/.test(m)) {
		return { icon: 'watch', kind: 'Wearable' };
	}
	if (typeCode === 14 || /trackpad|touchpad/.test(m)) {
		return { icon: 'touch_app', kind: 'Touchpad' };
	}
	return { icon: 'devices_other', kind: 'Device' };
}

function extractPeripheralAddress(objPath: string, props: Record<string, any>): string | undefined {
	const pathMatch = objPath.match(/dev_([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})/);
	if (pathMatch) {
		return pathMatch[1].replace(/_/g, ':').toUpperCase();
	}
	for (const field of [props.Serial, props.NativePath]) {
		const s = String(field ?? '').trim();
		if (/^([0-9A-Fa-f]{2}[:-]){5}[0-9A-Fa-f]{2}$/.test(s)) {
			return s.replace(/-/g, ':').toUpperCase();
		}
	}
	return undefined;
}

function parseProcStatTicks(raw: string): { comm: string; cpuTicks: number; ppid: number } | null {
	const openParen = raw.indexOf('(');
	const closeParen = raw.lastIndexOf(')');
	if (openParen < 0 || closeParen <= openParen) return null;

	const comm = raw.slice(openParen + 1, closeParen).trim();
	const fields = raw.slice(closeParen + 2).trim().split(/\s+/);
	if (fields.length < 13) return null;

	const ppid = Number(fields[1]) || 0;
	const utime = Number(fields[11]);
	const stime = Number(fields[12]);
	if (!Number.isFinite(utime) || !Number.isFinite(stime)) return null;

	return { comm, cpuTicks: utime + stime, ppid };
}

function parseProcStatusWakeups(raw: string): { wakeups: number; isKernelThread: boolean } {
	let vol = 0;
	let nonvol = 0;
	let hasVmRss = false;
	for (const line of raw.split('\n')) {
		if (line.startsWith('VmRSS:')) {
			hasVmRss = true;
		} else if (line.startsWith('voluntary_ctxt_switches:')) {
			vol = parseInt(line.slice('voluntary_ctxt_switches:'.length).trim(), 10) || 0;
		} else if (line.startsWith('nonvoluntary_ctxt_switches:')) {
			nonvol = parseInt(line.slice('nonvoluntary_ctxt_switches:'.length).trim(), 10) || 0;
		}
	}
	return { wakeups: vol + nonvol, isKernelThread: !hasVmRss };
}

function withTimeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	if (!parent || typeof AbortSignal.any !== 'function') {
		return parent ?? timeoutSig;
	}
	return AbortSignal.any([parent, timeoutSig]);
}

async function readFileTextAsync(filePath: string, signal?: AbortSignal): Promise<string | null> {
	if (signal?.aborted) return null;
	try {
		return await readText(filePath, signal ? { signal } : undefined);
	} catch {
		return null;
	}
}

async function listProcPidsAsync(signal?: AbortSignal): Promise<number[]> {
	if (signal?.aborted) return [];
	try {
		const entries = await listDir('/proc', signal ? { signal } : undefined);
		const pids: number[] = [];
		for (const entry of entries) {
			if (/^\d+$/.test(entry.name)) {
				const pid = Number(entry.name);
				if (pid > 2) pids.push(pid);
			}
		}
		return pids;
	} catch {
		return [];
	}
}

function normalizeAppIdentity(comm: string): { appId: string; displayName: string } {
	const clean = comm.trim();
	const lower = clean.toLowerCase();

	// Group common multi-process browsers/Electron apps cleanly
	if (lower.includes('chrome') || lower.includes('chromium')) {
		return { appId: 'chromium', displayName: 'Chromium' };
	}
	if (lower.includes('firefox') || lower.includes('web content') || lower.includes('isolated web')) {
		return { appId: 'firefox', displayName: 'Firefox' };
	}
	if (lower.includes('discord')) {
		return { appId: 'discord', displayName: 'Discord' };
	}
	if (lower.includes('code') && lower !== 'codec') {
		return { appId: 'code', displayName: 'VS Code' };
	}
	if (lower.includes('electron')) {
		return { appId: 'electron', displayName: 'Electron' };
	}

	return { appId: clean, displayName: clean };
}

function delayAsync(
	ms: number,
	shouldAbort: () => boolean,
	onRegisterCancel?: (cancel: () => void) => void
): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		if (shouldAbort()) {
			resolve(false);
			return;
		}
		let settled = false;
		let jsTimer: ReturnType<typeof setTimeout> | null = null;

		const done = (ok: boolean) => {
			if (settled) return;
			settled = true;
			resolve(ok);
		};

		const cancel = () => {
			if (settled) return;
			if (jsTimer !== null) {
				clearTimeout(jsTimer);
				jsTimer = null;
			}
			done(false);
		};

		onRegisterCancel?.(cancel);

		jsTimer = setTimeout(() => {
			jsTimer = null;
			done(!shouldAbort());
		}, ms);
	});
}

class UpowerBatteryProvider implements BatteryContract {
	readonly id = 'upower';
	readonly apiVersion = 1 as const;

	present = $state(false);
	percent = $state(100);
	charging = $state(false);
	pluggedIn = $state(true);
	powerWatts = $state(0);
	timeToEmptySec = $state<number | null>(null);
	timeToFullSec = $state<number | null>(null);
	healthPercent = $state<number | null>(null);
	cycleCount = $state<number | null>(null);
	peripherals = $state.raw<PeripheralBatteryInfo[]>([]);
	history = $state.raw<BatteryHistoryPoint[]>([]);
	sleepInhibitors = $state.raw<SleepInhibitor[]>([]);
	energyCulprits = $state.raw<EnergyCulprit[]>([]);

	readonly #ctx: ModuleContext;

	#started = false;
	#runSeq = 0;
	#abortController: AbortController | null = null;
	#unsubSettings: (() => void)[] = [];
	#thresholdTimer: ReturnType<typeof setTimeout> | null = null;

	#unwatchUpower: (() => void) | null = null;
	#upowerRootClient: DbusClient<typeof UPOWER_ROOT_SCHEMA> | null = null;
	#login1Client: DbusClient | null = null;
	#devices = new Map<string, TrackedUpowerDevice>();
	#upowerOnBattery: boolean | null = null;

	#prevPluggedIn: boolean | null = null;
	#lowAlertLevel: 'none' | 'low' | 'urgent' | 'critical' = 'none';
	#historySeq = 0;
	#culpritsInFlight: Promise<void> | null = null;
	#cancelCulpritDelay: (() => void) | null = null;
	#sysfsFallbackInFlight = new Set<string>();
	#sysfsFallbackCache = new Map<
		string,
		{ watts: number; energyWh: number; energyFullWh: number; energyDesignWh: number }
	>();

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	get #signal(): AbortSignal | undefined {
		return this.#abortController?.signal;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		this.#abortController = new AbortController();

		// Live settings: thresholds / charger alerts are re-read from `ctx.config` on every
		// transition check; here we just re-evaluate promptly (debounced while a slider drags).
		const reevaluate = (): void => {
			if (this.#thresholdTimer) clearTimeout(this.#thresholdTimer);
			this.#thresholdTimer = setTimeout(() => {
				this.#thresholdTimer = null;
				if (this.#started && this.#runSeq === seq) this.#emitTransitions();
			}, 400);
		};
		this.#unsubSettings = [
			this.#ctx.on('host:setting-changed', (ev) => {
				if (ev?.moduleId === 'battery' || ev?.moduleId === this.#ctx.id) reevaluate();
			}),
			this.#ctx.on('host:config-applied', reevaluate)
		];

		this.#setupUpowerWatcher(seq);
		this.#setupLogin1InhibitorWatcher(seq);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		try {
			this.#abortController?.abort();
		} catch {
			// ignore
		}
		this.#abortController = null;

		for (const off of this.#unsubSettings) off();
		this.#unsubSettings = [];
		if (this.#thresholdTimer) clearTimeout(this.#thresholdTimer);
		this.#thresholdTimer = null;

		this.#unwatchUpower?.();
		this.#unwatchUpower = null;
		this.#teardownUpowerProxies();

		this.#login1Client?.dispose();
		this.#login1Client = null;

		this.#cancelCulpritDelay?.();
		this.#cancelCulpritDelay = null;
		this.#sysfsFallbackInFlight.clear();
		this.#sysfsFallbackCache.clear();
		this.#culpritsInFlight = null;
		this.#prevPluggedIn = null;
		this.#lowAlertLevel = 'none';
	}

	async refreshHistory(): Promise<void> {
		if (!this.#started) return;
		const seq = this.#runSeq;
		const histSeq = ++this.#historySeq;

		// Also refresh active sleep inhibitors when user opens the Battery view
		void this.#refreshSleepInhibitors(seq);

		const primaryPath = this.#findPrimaryBatteryPath() ?? UPOWER_DISPLAY_DEVICE_PATH;

		try {
			const devTarget = {
				bus: 'system' as const,
				name: UPOWER_NAME,
				path: primaryPath,
				iface: UPOWER_DEVICE_IFACE
			};
			const sig = withTimeoutSignal(this.#signal, 3000);
			const [chargeRows, rateRows] = await Promise.all([
				call<Array<[number, number, number]>>(
					devTarget,
					'GetHistory',
					['charge', 86400, 120],
					[t.str, t.u32, t.u32],
					sig
				),
				call<Array<[number, number, number]>>(
					devTarget,
					'GetHistory',
					['rate', 86400, 120],
					[t.str, t.u32, t.u32],
					sig
				).catch(() => [] as Array<[number, number, number]>)
			]);

			if (!this.#started || this.#runSeq !== seq || this.#historySeq !== histSeq) return;
			if (!Array.isArray(chargeRows)) return;

			const ratePoints = Array.isArray(rateRows)
				? rateRows
						.map(([t, w]) => ({ timeSec: Number(t), watts: Number(w) }))
						.filter((r) => Number.isFinite(r.timeSec) && r.timeSec > 0 && Number.isFinite(r.watts))
						.sort((a, b) => a.timeSec - b.timeSec)
				: [];

			const findNearestWatts = (timeSec: number): number | undefined => {
				let bestDist = 120;
				let bestWatts: number | undefined;
				for (const r of ratePoints) {
					const dist = Math.abs(r.timeSec - timeSec);
					if (dist <= bestDist) {
						bestDist = dist;
						bestWatts = +Math.abs(r.watts).toFixed(1);
					}
				}
				return bestWatts;
			};

			const points: BatteryHistoryPoint[] = [];
			for (const row of chargeRows) {
				if (!Array.isArray(row) || row.length < 3) continue;
				const timeSec = Number(row[0]);
				const pct = Number(row[1]);
				const state = Number(row[2]);
				if (!Number.isFinite(timeSec) || timeSec <= 0 || state === 0) continue;
				const watts = findNearestWatts(timeSec);
				points.push({
					timestampMs: Math.round(timeSec * 1000),
					percent: Math.max(0, Math.min(100, Math.round(pct * 10) / 10)),
					charging: state === 1 || state === 4 || state === 5,
					...(watts !== undefined ? { powerWatts: watts } : {})
				});
			}

			points.sort((a, b) => a.timestampMs - b.timestampMs);
			this.history = points;
		} catch {
			// UPower history unavailable (e.g. desktop without battery)
		}
	}

	async refreshEnergyCulprits(): Promise<void> {
		if (!this.#started) return;
		if (this.#culpritsInFlight) {
			return this.#culpritsInFlight;
		}

		const seq = this.#runSeq;
		const run = (async () => {
			try {
				const pids = await listProcPidsAsync(this.#signal);
				if (!this.#started || this.#runSeq !== seq || pids.length === 0) return;

				const t1 = Date.now();
				const snap1 = await this.#sampleProcBatch(pids, seq);
				if (!this.#started || this.#runSeq !== seq || snap1.size === 0) return;

				const ok = await delayAsync(
					CULPRIT_SAMPLE_WINDOW_MS,
					() => !this.#started || this.#runSeq !== seq,
					(cancel) => {
						this.#cancelCulpritDelay = cancel;
					}
				);
				this.#cancelCulpritDelay = null;
				if (!ok) return;

				const t2 = Date.now();
				const snap2 = await this.#sampleProcBatch([...snap1.keys()], seq);
				if (!this.#started || this.#runSeq !== seq) return;

				const dtSec = Math.max(0.1, (t2 - t1) / 1000);
				const grouped = new Map<
					string,
					{
						pid: number;
						name: string;
						appId: string;
						cpuPercent: number;
						wakeupsPerSec: number;
						energyImpact: number;
						leaderImpact: number;
					}
				>();

				for (const [pid, s2] of snap2) {
					const s1 = snap1.get(pid);
					if (!s1 || s1.comm !== s2.comm) continue;

					const dTicks = Math.max(0, s2.cpuTicks - s1.cpuTicks);
					const dWakeups = Math.max(0, s2.wakeups - s1.wakeups);
					const cpuPercent = (dTicks / LINUX_USER_HZ / dtSec) * 100;
					const wakeupsPerSec = dWakeups / dtSec;
					const impact = cpuPercent * 1.5 + wakeupsPerSec * 0.05;

					if (impact < 0.5) continue;

					const ident = normalizeAppIdentity(s2.comm);
					const existing = grouped.get(ident.appId);
					if (existing) {
						existing.cpuPercent += cpuPercent;
						existing.wakeupsPerSec += wakeupsPerSec;
						existing.energyImpact += impact;
						if (impact > existing.leaderImpact) {
							existing.pid = pid;
							existing.leaderImpact = impact;
						}
					} else {
						grouped.set(ident.appId, {
							pid,
							name: ident.displayName,
							appId: ident.appId,
							cpuPercent,
							wakeupsPerSec,
							energyImpact: impact,
							leaderImpact: impact
						});
					}
				}

				const culprits: EnergyCulprit[] = [...grouped.values()]
					.filter((c) => c.energyImpact >= 1.0)
					.sort((a, b) => b.energyImpact - a.energyImpact)
					.slice(0, 8)
					.map((c) => ({
						pid: c.pid,
						name: c.name,
						appId: c.appId,
						cpuPercent: +c.cpuPercent.toFixed(1),
						wakeupsPerSec: Math.round(c.wakeupsPerSec),
						energyImpact: +c.energyImpact.toFixed(1)
					}));

				this.energyCulprits = culprits;
			} catch {
				// ignore transient /proc errors
			}
		})();

		this.#culpritsInFlight = run;
		try {
			await run;
		} finally {
			if (this.#culpritsInFlight === run) {
				this.#culpritsInFlight = null;
			}
		}
	}

	async #sampleProcBatch(pids: number[], seq: number): Promise<Map<number, ProcSample>> {
		const results = new Map<number, ProcSample>();
		const chunkSize = 48;

		for (let i = 0; i < pids.length; i += chunkSize) {
			if (!this.#started || this.#runSeq !== seq) break;
			const chunk = pids.slice(i, i + chunkSize);
			const sampled = await Promise.all(
				chunk.map(async (pid): Promise<ProcSample | null> => {
					const [statRaw, statusRaw] = await Promise.all([
						readFileTextAsync(`/proc/${pid}/stat`, this.#signal),
						readFileTextAsync(`/proc/${pid}/status`, this.#signal)
					]);
					if (!statRaw || !statusRaw) return null;

					const parsedStat = parseProcStatTicks(statRaw);
					if (!parsedStat) return null;

					const parsedStatus = parseProcStatusWakeups(statusRaw);
					if (parsedStatus.isKernelThread) return null;

					return {
						pid,
						comm: parsedStat.comm,
						cpuTicks: parsedStat.cpuTicks,
						wakeups: parsedStatus.wakeups
					};
				})
			);

			for (const entry of sampled) {
				if (entry) results.set(entry.pid, entry);
			}
		}

		return results;
	}

	// -------------------------------------------------------------------------
	// 0 Hz Event-Driven UPower D-Bus Subscriptions & Multi-Battery Aggregation
	// -------------------------------------------------------------------------

	#setupUpowerWatcher(seq: number): void {
		this.#unwatchUpower = watchName('system', UPOWER_NAME, {
			onAppear: () => {
				if (this.#started && this.#runSeq === seq) {
					void this.#connectUpower(seq);
				}
			},
			onVanish: () => {
				if (!this.#started || this.#runSeq !== seq) return;
				this.#teardownUpowerProxies();
				this.#recomputeState(seq);
			}
		});
	}

	#teardownUpowerProxies(): void {
		this.#upowerRootClient?.dispose();
		this.#upowerRootClient = null;
		for (const dev of this.#devices.values()) {
			dev.client.dispose();
		}
		this.#devices.clear();
		this.#upowerOnBattery = null;
	}

	async #connectUpower(seq: number): Promise<void> {
		this.#teardownUpowerProxies();

		const rootTarget = {
			bus: 'system' as const,
			name: UPOWER_NAME,
			path: UPOWER_ROOT_PATH,
			iface: UPOWER_ROOT_IFACE
		};
		const root = createDbusClient(rootTarget, UPOWER_ROOT_SCHEMA);
		this.#upowerRootClient = root;

		root.watchSignal('DeviceAdded', (objPath: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (typeof objPath === 'string' && objPath.startsWith('/')) {
				void this.#trackDevice(objPath, seq);
			}
		});

		root.watchSignal('DeviceRemoved', (objPath: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (typeof objPath === 'string') {
				const existing = this.#devices.get(objPath);
				if (existing) {
					existing.client.dispose();
					this.#devices.delete(objPath);
					this.#recomputeState(seq);
				}
			}
		});

		root.watchProps((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('OnBattery' in changed) {
				this.#upowerOnBattery = Boolean(changed.OnBattery);
				this.#recomputeState(seq);
			}
		});

		try {
			const [onBat, paths] = await Promise.all([
				root.getProp('OnBattery', this.#signal).catch(() => null),
				call<string[]>(
					rootTarget,
					'EnumerateDevices',
					undefined,
					undefined,
					withTimeoutSignal(this.#signal, 3000)
				)
			]);
			if (!this.#started || this.#runSeq !== seq || this.#upowerRootClient !== root) return;

			if (typeof onBat === 'boolean') {
				this.#upowerOnBattery = onBat;
			}

			const allPaths = new Set<string>(Array.isArray(paths) ? paths : []);
			allPaths.add(UPOWER_DISPLAY_DEVICE_PATH);

			await Promise.allSettled([...allPaths].map((p) => this.#trackDevice(p, seq)));
			if (this.#started && this.#runSeq === seq) {
				this.#recomputeState(seq);
			}
		} catch {
			// UPower enumeration failed
		}
	}

	async #trackDevice(path: string, seq: number): Promise<void> {
		if (this.#devices.has(path)) return;

		const client = createDbusClient({
			bus: 'system',
			name: UPOWER_NAME,
			path,
			iface: UPOWER_DEVICE_IFACE
		});

		const entry: TrackedUpowerDevice = { path, client, props: {} };
		this.#devices.set(path, entry);

		client.watchProps((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (this.#devices.get(path) !== entry) return;
			Object.assign(entry.props, changed);
			this.#recomputeState(seq);
		});

		try {
			const allProps = await client.getAllProps(this.#signal);
			if (!this.#started || this.#runSeq !== seq || this.#devices.get(path) !== entry) {
				client.dispose();
				return;
			}
			entry.props = allProps;
			this.#recomputeState(seq);
		} catch {
			// Device disappeared before GetAll completed
			if (this.#devices.get(path) === entry) {
				this.#devices.delete(path);
			}
			client.dispose();
		}
	}

	#findPrimaryBatteryPath(): string | null {
		for (const dev of this.#devices.values()) {
			if (dev.path === UPOWER_DISPLAY_DEVICE_PATH) continue;
			const p = dev.props;
			if (Number(p.Type) === 2 && Boolean(p.PowerSupply) && Boolean(p.IsPresent)) {
				return dev.path;
			}
		}
		return null;
	}

	async #refreshSysfsChargeVoltageFallback(nativePath: string, seq: number): Promise<void> {
		if (!nativePath || nativePath.includes('/') || nativePath.includes('..')) return;
		if (this.#sysfsFallbackInFlight.has(nativePath)) return;
		this.#sysfsFallbackInFlight.add(nativePath);
		try {
			const base = `/sys/class/power_supply/${nativePath}`;
			const [currRaw, voltRaw, chargeNowRaw, chargeFullRaw, chargeDesignRaw] = await Promise.all([
				readFileTextAsync(`${base}/current_now`, this.#signal),
				readFileTextAsync(`${base}/voltage_now`, this.#signal),
				readFileTextAsync(`${base}/charge_now`, this.#signal),
				readFileTextAsync(`${base}/charge_full`, this.#signal),
				readFileTextAsync(`${base}/charge_full_design`, this.#signal)
			]);
			if (!this.#started || this.#runSeq !== seq || voltRaw === null) return;
			const voltageUv = Math.abs(Number(voltRaw.trim()));
			if (!Number.isFinite(voltageUv) || voltageUv <= 0) return;

			const currentUa = currRaw !== null ? Math.abs(Number(currRaw.trim())) : 0;
			const chargeNowUah = chargeNowRaw !== null ? Math.abs(Number(chargeNowRaw.trim())) : 0;
			const chargeFullUah = chargeFullRaw !== null ? Math.abs(Number(chargeFullRaw.trim())) : 0;
			const chargeDesignUah = chargeDesignRaw !== null ? Math.abs(Number(chargeDesignRaw.trim())) : 0;

			const watts = Number.isFinite(currentUa) ? +((currentUa * voltageUv) / 1e12).toFixed(1) : 0;
			const energyWh = Number.isFinite(chargeNowUah) ? (chargeNowUah * voltageUv) / 1e12 : 0;
			const energyFullWh = Number.isFinite(chargeFullUah) ? (chargeFullUah * voltageUv) / 1e12 : 0;
			const energyDesignWh = Number.isFinite(chargeDesignUah) ? (chargeDesignUah * voltageUv) / 1e12 : 0;

			const prev = this.#sysfsFallbackCache.get(nativePath);
			const changed =
				!prev ||
				prev.watts !== watts ||
				Math.abs(prev.energyWh - energyWh) > 0.05 ||
				Math.abs(prev.energyFullWh - energyFullWh) > 0.05;

			if (changed) {
				this.#sysfsFallbackCache.set(nativePath, {
					watts,
					energyWh,
					energyFullWh,
					energyDesignWh
				});
				this.#recomputeState(seq);
			}
		} finally {
			this.#sysfsFallbackInFlight.delete(nativePath);
		}
	}

	#recomputeState(seq: number): void {
		const displayDev = this.#devices.get(UPOWER_DISPLAY_DEVICE_PATH)?.props ?? null;

		const internalBatteries: TrackedUpowerDevice[] = [];
		const linePowers: TrackedUpowerDevice[] = [];
		const nextPeripherals: PeripheralBatteryInfo[] = [];

		for (const dev of this.#devices.values()) {
			if (dev.path === UPOWER_DISPLAY_DEVICE_PATH) continue;
			const p = dev.props;
			const typeCode = Number(p.Type ?? 0);
			const powerSupply = Boolean(p.PowerSupply);
			const isPresent = p.IsPresent !== undefined ? Boolean(p.IsPresent) : true;

			if (typeCode === 1) {
				linePowers.push(dev);
				continue;
			}

			if (typeCode === 2 && powerSupply) {
				if (isPresent) internalBatteries.push(dev);
				continue;
			}

			// Connected peripheral battery (headset, mouse, keyboard, stylus, controller, etc.)
			const rawPct = Number(p.Percentage ?? 0);
			const model = String(p.Model ?? '').trim() || String(p.NativePath ?? '').trim();
			if (isPresent && rawPct > 0 && model) {
				const info = upowerPeripheralMeta(typeCode, model);
				const address = extractPeripheralAddress(dev.path, p);
				nextPeripherals.push({
					id: dev.path,
					name: model,
					percent: Math.max(0, Math.min(100, Math.round(rawPct))),
					charging: Number(p.State ?? 0) === 1,
					icon: info.icon,
					kind: info.kind,
					...(address ? { address } : {})
				});
			}
		}

		nextPeripherals.sort((a, b) => a.name.localeCompare(b.name));
		this.peripherals = nextPeripherals;

		const lineOnline = linePowers.some((lp) => Boolean(lp.props.Online));

		// Aggregate all internal PowerSupply batteries (handles ThinkPad BAT0+BAT1, macsmc-battery, Qualcomm, Z13)
		if (internalBatteries.length > 0) {
			let totalEnergy = 0;
			let totalEnergyFull = 0;
			let totalEnergyDesign = 0;
			let totalPowerWatts = 0;
			let anyCharging = false;
			let anyPluggedState = false;
			let sumTimeToEmpty = 0;
			let sumTimeToFull = 0;
			let pctSum = 0;
			let capSum = 0;
			let capCount = 0;
			let cyclesTotal = 0;
			let hasCycles = false;

			for (const bat of internalBatteries) {
				const p = bat.props;
				const state = Number(p.State ?? 0);
				if (state === 1) anyCharging = true;
				if (state === 1 || state === 4 || state === 5) anyPluggedState = true;

				const energy = Number(p.Energy ?? 0);
				const energyFull = Number(p.EnergyFull ?? 0);
				const energyDesign = Number(p.EnergyFullDesign ?? 0);
				const rate = Math.abs(Number(p.EnergyRate ?? 0));
				const pct = Number(p.Percentage ?? 0);
				const capacity = Number(p.Capacity ?? 0);
				const cycles = Number(p.ChargeCycles ?? -1);
				const tEmpty = Number(p.TimeToEmpty ?? 0);
				const tFull = Number(p.TimeToFull ?? 0);

				const nativePath = String(p.NativePath ?? '');
				const fallback = nativePath ? this.#sysfsFallbackCache.get(nativePath) : undefined;
				const effEnergy = Number.isFinite(energy) && energy > 0 ? energy : (fallback?.energyWh ?? 0);
				const effEnergyFull =
					Number.isFinite(energyFull) && energyFull > 0 ? energyFull : (fallback?.energyFullWh ?? 0);
				const effEnergyDesign =
					Number.isFinite(energyDesign) && energyDesign > 0
						? energyDesign
						: (fallback?.energyDesignWh ?? 0);

				if (effEnergy > 0) totalEnergy += effEnergy;
				if (effEnergyFull > 0) totalEnergyFull += effEnergyFull;
				if (effEnergyDesign > 0) totalEnergyDesign += effEnergyDesign;
				if (Number.isFinite(rate) && rate > 0) {
					totalPowerWatts += rate;
				} else if (fallback && fallback.watts > 0) {
					totalPowerWatts += fallback.watts;
				} else if (nativePath && (state === 1 || state === 2 || effEnergy <= 0)) {
					void this.#refreshSysfsChargeVoltageFallback(nativePath, seq);
				}

				if (Number.isFinite(pct)) pctSum += pct;
				if (Number.isFinite(capacity) && capacity > 0 && capacity <= 100) {
					capSum += capacity;
					capCount++;
				}
				if (Number.isFinite(cycles) && cycles > 0) {
					cyclesTotal += Math.round(cycles);
					hasCycles = true;
				}
				if (Number.isFinite(tEmpty) && tEmpty > 0) sumTimeToEmpty += tEmpty;
				if (Number.isFinite(tFull) && tFull > 0) sumTimeToFull += tFull;
			}

			const weightedPct =
				totalEnergyFull > 0
					? (totalEnergy / totalEnergyFull) * 100
					: displayDev && Number(displayDev.Percentage) > 0
						? Number(displayDev.Percentage)
						: pctSum / internalBatteries.length;

			const nextPct = Math.max(0, Math.min(100, Math.round(weightedPct)));
			const nextCharging = anyCharging || Number(displayDev?.State ?? 0) === 1;
			const nextPluggedIn =
				lineOnline ||
				anyPluggedState ||
				(this.#upowerOnBattery !== null ? !this.#upowerOnBattery : nextCharging);

			const displayRate = Math.abs(Number(displayDev?.EnergyRate ?? 0));
			const watts = totalPowerWatts > 0 ? totalPowerWatts : displayRate;

			let nextTimeToEmpty: number | null = null;
			let nextTimeToFull: number | null = null;
			if (nextCharging) {
				const dispFull = Number(displayDev?.TimeToFull ?? 0);
				if (dispFull > 0) nextTimeToFull = Math.round(dispFull);
				else if (sumTimeToFull > 0) nextTimeToFull = Math.round(sumTimeToFull);
				else if (watts > 0.1 && totalEnergyFull > totalEnergy) {
					nextTimeToFull = Math.round(((totalEnergyFull - totalEnergy) / watts) * 3600);
				}
			} else if (!nextPluggedIn) {
				const dispEmpty = Number(displayDev?.TimeToEmpty ?? 0);
				if (dispEmpty > 0) nextTimeToEmpty = Math.round(dispEmpty);
				else if (sumTimeToEmpty > 0) nextTimeToEmpty = Math.round(sumTimeToEmpty);
				else if (watts > 0.1 && totalEnergy > 0) {
					nextTimeToEmpty = Math.round((totalEnergy / watts) * 3600);
				}
			}

			const nextHealth =
				totalEnergyDesign > 0 && totalEnergyFull > 0
					? Math.min(100, Math.round((totalEnergyFull / totalEnergyDesign) * 100))
					: capCount > 0
						? Math.min(100, Math.round(capSum / capCount))
						: null;

			this.present = true;
			this.percent = nextPct;
			this.charging = nextCharging;
			this.pluggedIn = nextPluggedIn;
			this.powerWatts = +watts.toFixed(1);
			this.timeToEmptySec = nextTimeToEmpty;
			this.timeToFullSec = nextTimeToFull;
			this.healthPercent = nextHealth;
			this.cycleCount = hasCycles ? cyclesTotal : null;

			this.#emitTransitions();
			return;
		}

		// Fallback to UPower DisplayDevice if no standalone internal battery device was listed
		if (displayDev && Boolean(displayDev.IsPresent) && Number(displayDev.Type) === 2) {
			const state = Number(displayDev.State ?? 0);
			const nextPct = Math.max(0, Math.min(100, Math.round(Number(displayDev.Percentage ?? 100))));
			const nextCharging = state === 1;
			const nextPluggedIn =
				lineOnline ||
				state === 1 ||
				state === 4 ||
				state === 5 ||
				(this.#upowerOnBattery !== null ? !this.#upowerOnBattery : nextCharging);
			const watts = Math.abs(Number(displayDev.EnergyRate ?? 0));
			const tEmpty = Number(displayDev.TimeToEmpty ?? 0);
			const tFull = Number(displayDev.TimeToFull ?? 0);
			const cap = Number(displayDev.Capacity ?? 0);
			const cycles = Number(displayDev.ChargeCycles ?? -1);

			this.present = true;
			this.percent = nextPct;
			this.charging = nextCharging;
			this.pluggedIn = nextPluggedIn;
			this.powerWatts = +watts.toFixed(1);
			this.timeToEmptySec = !nextPluggedIn && tEmpty > 0 ? Math.round(tEmpty) : null;
			this.timeToFullSec = nextCharging && tFull > 0 ? Math.round(tFull) : null;
			this.healthPercent = cap > 0 && cap <= 100 ? Math.round(cap) : null;
			this.cycleCount = cycles > 0 ? Math.round(cycles) : null;

			this.#emitTransitions();
			return;
		}

		// Desktop / AC-only system without internal battery
		this.present = false;
		this.percent = 100;
		this.charging = false;
		this.pluggedIn = true;
		this.powerWatts = 0;
		this.timeToEmptySec = null;
		this.timeToFullSec = null;
		this.healthPercent = null;
		this.cycleCount = null;
	}

	#emitTransitions(): void {
		if (!this.present) return;
		const cfg = this.#ctx.config as Record<string, unknown>;
		const chargerAlerts = cfg.chargerAlerts !== false;
		const lowThreshold = Math.max(
			5,
			Math.min(40, Math.round(Number(cfg.lowBatteryThreshold ?? 20) || 20))
		);
		const criticalThreshold = Math.max(
			3,
			Math.min(lowThreshold - 2, Math.round(Number(cfg.criticalBatteryThreshold ?? 8) || 8))
		);

		if (this.#prevPluggedIn !== null && this.pluggedIn !== this.#prevPluggedIn) {
			this.#ctx.emit('battery:power-source', {
				pluggedIn: this.pluggedIn,
				charging: this.charging,
				percent: this.percent
			});
			if (chargerAlerts) {
				this.#emitChargerToast?.({
					icon: this.pluggedIn ? 'battery_charging_full' : 'battery_std',
					title: this.pluggedIn ? 'Charger Connected' : 'On Battery',
					displayText: this.pluggedIn
						? `${this.charging ? 'Charging' : 'Plugged In'} · ${this.percent}%`
						: `On Battery · ${this.percent}%`,
					durationMs: 2000
				});
			}
		}
		this.#prevPluggedIn = this.pluggedIn;

		if (this.pluggedIn || this.percent > lowThreshold + 3) {
			this.#lowAlertLevel = 'none';
			return;
		}

		if (this.percent <= criticalThreshold && this.#lowAlertLevel !== 'critical') {
			this.#lowAlertLevel = 'critical';
			this.#ctx.emit('battery:low', { percent: this.percent, level: 'critical' });
			this.#emitBatteryAlert?.({
				kind: 'feedback',
				level: 'error',
				icon: 'battery_alert',
				title: `Critical Battery (${this.percent}%)`,
				body: 'Plug in your charger immediately to avoid shutdown.',
				danger: true,
				durationMs: 6500
			});
		} else if (this.percent <= lowThreshold && this.#lowAlertLevel === 'none') {
			this.#lowAlertLevel = 'low';
			this.#ctx.emit('battery:low', { percent: this.percent, level: 'low' });
			this.#emitBatteryAlert?.({
				kind: 'feedback',
				level: 'warn',
				icon: 'battery_2_bar',
				title: `Low Battery (${this.percent}%)`,
				body: 'Connect your charger soon.',
				durationMs: 4800
			});
		}
	}

	#emitChargerToast: EventEmitter | null = null;
	#emitBatteryAlert: EventEmitter | null = null;

	bindAlertEmitters(charger: EventEmitter | null, lowAlert: EventEmitter | null): void {
		this.#emitChargerToast = charger;
		this.#emitBatteryAlert = lowAlert;
	}

	// -------------------------------------------------------------------------
	// Visible Sleep Inhibitors (KDE PowerDevil Pattern via login1.ListInhibitors)
	// -------------------------------------------------------------------------

	#setupLogin1InhibitorWatcher(seq: number): void {
		this.#login1Client = createDbusClient({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE
		});

		this.#login1Client.watchProps((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('BlockInhibited' in changed || 'DelayInhibited' in changed) {
				void this.#refreshSleepInhibitors(seq);
			}
		});

		void this.#refreshSleepInhibitors(seq);
	}

	async #refreshSleepInhibitors(seq: number): Promise<void> {
		try {
			const rows = await call<Array<[string, string, string, string, number, number]>>(
				{
					bus: 'system',
					name: LOGIN1_NAME,
					path: LOGIN1_MANAGER_PATH,
					iface: LOGIN1_MANAGER_IFACE
				},
				'ListInhibitors',
				undefined,
				undefined,
				withTimeoutSignal(this.#signal, 2500)
			);
			if (!this.#started || this.#runSeq !== seq || !Array.isArray(rows)) return;

			const inhibitors: SleepInhibitor[] = [];
			for (const row of rows) {
				if (!Array.isArray(row) || row.length < 4) continue;
				const what = String(row[0] ?? '').trim();
				const app = String(row[1] ?? '').trim();
				const reason = String(row[2] ?? '').trim();
				const modeRaw = String(row[3] ?? 'block').trim();
				const pid = Number(row[5] ?? 0);

				if (!what || !app) continue;
				// Surface sleep, idle, shutdown, and lid-switch inhibitors
				if (!/(sleep|idle|handle-lid-switch|shutdown)/i.test(what)) continue;

				inhibitors.push({
					app,
					reason: reason || 'Inhibiting power action',
					what,
					...(Number.isFinite(pid) && pid > 0 ? { pid } : {}),
					mode: modeRaw === 'delay' ? 'delay' : 'block'
				});
			}

			this.sleepInhibitors = inhibitors;
		} catch {
			// logind unavailable
		}
	}
}

async function probeUpowerOwned(): Promise<boolean> {
	try {
		const owned = await call<boolean>(
			{
				bus: 'system',
				name: 'org.freedesktop.DBus',
				path: '/org/freedesktop/DBus',
				iface: 'org.freedesktop.DBus'
			},
			'NameHasOwner',
			[UPOWER_NAME],
			[t.str],
			AbortSignal.timeout(1500)
		);
		return Boolean(owned);
	} catch {
		return false;
	}
}

export const upowerModule: ModuleBehavior = {
	probe: probeUpowerOwned,
	settings: defineSettings({
		moduleId: 'battery',
		page: 'hardware/power',
		groups: [
			{
				id: 'battery-alerts',
				page: 'hardware/power',
				title: 'Battery',
				description: 'Bar readout, low-battery warning levels, and charger notifications. Changes apply immediately.',
				order: 30,
				fields: [
					owned.toggle('showWatts', false, {
						label: 'Show Power Draw in Bar',
						description: 'Display live charge / discharge wattage next to the battery percentage',
						icon: 'bolt',
						keywords: ['battery', 'watts', 'power draw', 'wattage', 'consumption', 'pill', 'bar']
					}),
					owned.toggle('chargerAlerts', true, {
						label: 'Charger Plug / Unplug Alert',
						description: 'Show a brief toast when AC power is connected or removed',
						icon: 'battery_charging_full',
						keywords: ['charger', 'ac', 'plug', 'unplug', 'battery', 'toast', 'osd', 'notification']
					}),
					owned.slider('lowBatteryThreshold', 20, {
						label: 'Low Battery Warning Level',
						description: 'Warn when battery drops to this percentage (also tints the bar icon)',
						icon: 'battery_2_bar',
						min: 5,
						max: 40,
						step: 1,
						unit: '%',
						keywords: ['battery', 'low', 'threshold', 'warning', 'alert', 'percentage']
					}),
					owned.slider('criticalBatteryThreshold', 8, {
						label: 'Critical Battery Alert Level',
						description:
							'Urgent warning at this percentage. Always kept at least 2 points below the low warning level',
						icon: 'battery_alert',
						min: 3,
						max: 15,
						step: 1,
						unit: '%',
						keywords: ['battery', 'critical', 'threshold', 'alert', 'urgent', 'percentage']
					})
				]
			}
		]
	}),
	async start(ctx: ModuleContext) {
		const instance = new UpowerBatteryProvider(ctx);
		const emitCharger =
			ctx.register?.('toast', {
				id: 'battery-power',
				kind: 'info',
				label: 'Charger Connected / Disconnected',
				icon: 'battery_charging_full',
				singleton: true
			}) ?? null;
		const emitLow =
			ctx.register?.('toast', {
				id: 'battery-low',
				kind: 'feedback',
				label: 'Low Battery Alert',
				icon: 'battery_alert',
				singleton: true
			}) ?? null;
		instance.bindAlertEmitters(emitCharger, emitLow);
		await instance.start();
		ctx.provide<BatteryContract>('battery', instance);
		return () => instance.stop();
	}
};

export default upowerModule;
