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
	callDbusMethod,
	createDbusProxy,
	watchDbusName,
	type DbusProxy
} from '#gtk/dbus';
import { getGI, readFileTextAsync } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';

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

interface TrackedUpowerDevice {
	path: string;
	proxy: DbusProxy;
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

async function listProcPidsAsync(): Promise<number[]> {
	const Gio = getGI('Gio', '2.0');
	const GLib = getGI('GLib', '2.0');
	if (!Gio?.File?.new_for_path) return [];

	return new Promise<number[]>((resolve) => {
		try {
			const dir = Gio.File.new_for_path('/proc');
			dir.enumerate_children_async(
				'standard::name',
				Gio.FileQueryInfoFlags?.NONE ?? 0,
				GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
				null,
				(f: any, res: any) => {
					try {
						const en = f.enumerate_children_finish(res);
						const pids: number[] = [];
						const nextBatch = () => {
							en.next_files_async(
								128,
								GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
								null,
								(e2: any, r2: any) => {
									try {
										const list = e2.next_files_finish(r2);
										if (!list || list.length === 0) {
											try {
												en.close?.(null);
											} catch {
												// ignore
											}
											resolve(pids);
											return;
										}
										for (const info of list) {
											const name = info?.get_name?.();
											if (typeof name === 'string' && /^\d+$/.test(name)) {
												const pid = Number(name);
												if (pid > 2) pids.push(pid);
											}
										}
										nextBatch();
									} catch {
										resolve(pids);
									}
								}
							);
						};
						nextBatch();
					} catch {
						resolve([]);
					}
				}
			);
		} catch {
			resolve([]);
		}
	});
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

function delayAsync(ms: number, shouldAbort: () => boolean): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		if (shouldAbort()) {
			resolve(false);
			return;
		}
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, ms, () => {
				resolve(!shouldAbort());
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			setTimeout(() => resolve(!shouldAbort()), ms);
		}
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
	#cancellable: any = null;

	#unwatchUpower: (() => void) | null = null;
	#upowerRootProxy: DbusProxy | null = null;
	#login1Proxy: DbusProxy | null = null;
	#devices = new Map<string, TrackedUpowerDevice>();
	#upowerOnBattery: boolean | null = null;

	#prevPluggedIn: boolean | null = null;
	#lowAlertLevel: 'none' | 'low' | 'urgent' | 'critical' = 'none';
	#culpritsInFlight: Promise<void> | null = null;
	#sysfsFallbackCache = new Map<
		string,
		{ watts: number; energyWh: number; energyFullWh: number; energyDesignWh: number }
	>();

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		const Gio = getGI('Gio', '2.0');
		this.#cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

		this.#setupUpowerWatcher(seq);
		this.#setupLogin1InhibitorWatcher(seq);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		try {
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

		this.#unwatchUpower?.();
		this.#unwatchUpower = null;
		this.#teardownUpowerProxies();

		this.#login1Proxy?.destroy();
		this.#login1Proxy = null;

		this.#sysfsFallbackCache.clear();
		this.#culpritsInFlight = null;
		this.#prevPluggedIn = null;
		this.#lowAlertLevel = 'none';
	}

	async refreshHistory(): Promise<void> {
		if (!this.#started) return;
		const seq = this.#runSeq;

		// Also refresh active sleep inhibitors when user opens the Battery view
		void this.#refreshSleepInhibitors(seq);

		const primaryPath = this.#findPrimaryBatteryPath() ?? UPOWER_DISPLAY_DEVICE_PATH;

		try {
			const [chargeRows, rateRows] = await Promise.all([
				callDbusMethod<Array<[number, number, number]>>({
					bus: 'system',
					name: UPOWER_NAME,
					path: primaryPath,
					iface: UPOWER_DEVICE_IFACE,
					method: 'GetHistory',
					signature: '(suu)',
					args: ['charge', 86400, 120],
					timeoutMs: 3000,
					cancellable: this.#cancellable
				}),
				callDbusMethod<Array<[number, number, number]>>({
					bus: 'system',
					name: UPOWER_NAME,
					path: primaryPath,
					iface: UPOWER_DEVICE_IFACE,
					method: 'GetHistory',
					signature: '(suu)',
					args: ['rate', 86400, 120],
					timeoutMs: 3000,
					cancellable: this.#cancellable
				}).catch(() => [] as Array<[number, number, number]>)
			]);

			if (!this.#started || this.#runSeq !== seq) return;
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
				const pids = await listProcPidsAsync();
				if (!this.#started || this.#runSeq !== seq || pids.length === 0) return;

				const t1 = Date.now();
				const snap1 = await this.#sampleProcBatch(pids, seq);
				if (!this.#started || this.#runSeq !== seq || snap1.size === 0) return;

				const ok = await delayAsync(
					CULPRIT_SAMPLE_WINDOW_MS,
					() => !this.#started || this.#runSeq !== seq
				);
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
						readFileTextAsync(`/proc/${pid}/stat`, this.#cancellable),
						readFileTextAsync(`/proc/${pid}/status`, this.#cancellable)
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
		this.#unwatchUpower = watchDbusName(
			UPOWER_NAME,
			{
				onAppeared: () => {
					if (this.#started && this.#runSeq === seq) {
						void this.#connectUpower(seq);
					}
				},
				onVanished: () => {
					if (!this.#started || this.#runSeq !== seq) return;
					this.#teardownUpowerProxies();
					this.#recomputeState(seq);
				}
			},
			'system'
		);
	}

	#teardownUpowerProxies(): void {
		this.#upowerRootProxy?.destroy();
		this.#upowerRootProxy = null;
		for (const dev of this.#devices.values()) {
			dev.proxy.destroy();
		}
		this.#devices.clear();
		this.#upowerOnBattery = null;
	}

	async #connectUpower(seq: number): Promise<void> {
		this.#teardownUpowerProxies();

		const root = createDbusProxy({
			bus: 'system',
			name: UPOWER_NAME,
			path: UPOWER_ROOT_PATH,
			iface: UPOWER_ROOT_IFACE
		});
		this.#upowerRootProxy = root;

		root.onSignal('DeviceAdded', (objPath: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (typeof objPath === 'string' && objPath.startsWith('/')) {
				void this.#trackDevice(objPath, seq);
			}
		});

		root.onSignal('DeviceRemoved', (objPath: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (typeof objPath === 'string') {
				const existing = this.#devices.get(objPath);
				if (existing) {
					existing.proxy.destroy();
					this.#devices.delete(objPath);
					this.#recomputeState(seq);
				}
			}
		});

		root.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('OnBattery' in changed) {
				this.#upowerOnBattery = Boolean(changed.OnBattery);
				this.#recomputeState(seq);
			}
		});

		try {
			const [onBat, paths] = await Promise.all([
				root.get<boolean>('OnBattery', this.#cancellable).catch(() => null),
				root.call<string[]>('EnumerateDevices', undefined, undefined, 3000, this.#cancellable)
			]);
			if (!this.#started || this.#runSeq !== seq || this.#upowerRootProxy !== root) return;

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

		const proxy = createDbusProxy({
			bus: 'system',
			name: UPOWER_NAME,
			path,
			iface: UPOWER_DEVICE_IFACE
		});

		const entry: TrackedUpowerDevice = { path, proxy, props: {} };
		this.#devices.set(path, entry);

		proxy.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (this.#devices.get(path) !== entry) return;
			Object.assign(entry.props, changed);
			this.#recomputeState(seq);
		});

		try {
			const allProps = await proxy.getAll(this.#cancellable);
			if (!this.#started || this.#runSeq !== seq || this.#devices.get(path) !== entry) {
				proxy.destroy();
				return;
			}
			entry.props = allProps;
			this.#recomputeState(seq);
		} catch {
			// Device disappeared before GetAll completed
			if (this.#devices.get(path) === entry) {
				this.#devices.delete(path);
			}
			proxy.destroy();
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
		if (!nativePath || nativePath.includes('/')) return;
		const base = `/sys/class/power_supply/${nativePath}`;
		const [currRaw, voltRaw, chargeNowRaw, chargeFullRaw, chargeDesignRaw] = await Promise.all([
			readFileTextAsync(`${base}/current_now`, this.#cancellable),
			readFileTextAsync(`${base}/voltage_now`, this.#cancellable),
			readFileTextAsync(`${base}/charge_now`, this.#cancellable),
			readFileTextAsync(`${base}/charge_full`, this.#cancellable),
			readFileTextAsync(`${base}/charge_full_design`, this.#cancellable)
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

		if (this.#prevPluggedIn !== null && this.pluggedIn !== this.#prevPluggedIn) {
			this.#ctx.emit('battery:power-source', {
				pluggedIn: this.pluggedIn,
				charging: this.charging,
				percent: this.percent
			});
		}
		this.#prevPluggedIn = this.pluggedIn;

		if (this.pluggedIn || this.percent >= 25) {
			this.#lowAlertLevel = 'none';
			return;
		}

		if (this.percent <= 5 && this.#lowAlertLevel !== 'critical') {
			this.#lowAlertLevel = 'critical';
			this.#ctx.emit('battery:low', { percent: this.percent, level: 'critical' });
		} else if (
			this.percent <= 10 &&
			this.#lowAlertLevel !== 'urgent' &&
			this.#lowAlertLevel !== 'critical'
		) {
			this.#lowAlertLevel = 'urgent';
			this.#ctx.emit('battery:low', { percent: this.percent, level: 'urgent' });
		} else if (this.percent <= 20 && this.#lowAlertLevel === 'none') {
			this.#lowAlertLevel = 'low';
			this.#ctx.emit('battery:low', { percent: this.percent, level: 'low' });
		}
	}

	// -------------------------------------------------------------------------
	// Visible Sleep Inhibitors (KDE PowerDevil Pattern via login1.ListInhibitors)
	// -------------------------------------------------------------------------

	#setupLogin1InhibitorWatcher(seq: number): void {
		this.#login1Proxy = createDbusProxy({
			bus: 'system',
			name: LOGIN1_NAME,
			path: LOGIN1_MANAGER_PATH,
			iface: LOGIN1_MANAGER_IFACE
		});

		this.#login1Proxy.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('BlockInhibited' in changed || 'DelayInhibited' in changed) {
				void this.#refreshSleepInhibitors(seq);
			}
		});

		void this.#refreshSleepInhibitors(seq);
	}

	async #refreshSleepInhibitors(seq: number): Promise<void> {
		try {
			const rows = await callDbusMethod<Array<[string, string, string, string, number, number]>>({
				bus: 'system',
				name: LOGIN1_NAME,
				path: LOGIN1_MANAGER_PATH,
				iface: LOGIN1_MANAGER_IFACE,
				method: 'ListInhibitors',
				timeoutMs: 2500,
				cancellable: this.#cancellable
			});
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
		const owned = await callDbusMethod<boolean>({
			bus: 'system',
			name: 'org.freedesktop.DBus',
			path: '/org/freedesktop/DBus',
			iface: 'org.freedesktop.DBus',
			method: 'NameHasOwner',
			signature: '(s)',
			args: [UPOWER_NAME],
			timeoutMs: 1500
		});
		return Boolean(owned);
	} catch {
		return false;
	}
}

export const upowerModule: ModuleBehavior = {
	probe: probeUpowerOwned,
	async start(ctx: ModuleContext) {
		const instance = new UpowerBatteryProvider(ctx);
		await instance.start();
		ctx.provide<BatteryContract>('battery', instance);
		return () => instance.stop();
	}
};

export default upowerModule;
