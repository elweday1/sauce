/**
 * Universal Standard Linux Hardware Capability Provider (`src/modules/rog-z13/standard-base.svelte.ts`).
 *
 * Shared base hardware provider implementing standard Linux D-Bus + sysfs facets:
 * - Native D-Bus `org.freedesktop.UPower.PowerProfiles` (fallback `net.hadess.PowerProfiles`)
 *   with `PropertiesChanged` subscriptions for `ActiveProfile`, `Profiles`, `PerformanceDegraded`,
 *   and `ActiveProfileHolds` (ZERO `powerprofilesctl` CLI forks!).
 * - UPower 1.90.5+ `EnableChargeThreshold` D-Bus primary with generic sysfs fallback
 *   (`/sys/class/power_supply/* /charge_control_end_threshold`).
 * - Generic `/sys/class/hwmon` CPU/GPU temperature and fan RPM telemetry.
 * - Native `org.freedesktop.UPower.KbdBacklight` D-Bus with automatic fallback to
 *   `/sys/class/leds/*kbd_backlight* /brightness` & `max_brightness`.
 * - ZERO import-time or constructor side effects; clean teardown in `stop()`.
 */

import type {
	HardwareChargeLimitFacet,
	HardwareContract,
	HardwareControl,
	HardwareKeyboardBacklightFacet,
	HardwarePowerProfilesFacet,
	HardwareSensor,
	HardwareSeverity,
	PowerProfileHold,
	PowerProfileId
} from './types.ts';
import {
	call,
	createDbusClient,
	t,
	watchName,
	type DbusClient,
	type DbusInterfaceSchema,
	type DbusTarget
} from '#sys/dbus';
import { env, udev } from '#sys/desktop';
import { existsSync as fileExistsSync, listDirSync, readText, writeText } from '#sys/fs';
import { exec } from '#sys/process';
import { findProgramInPathSync } from '#host/env';
import { HOST_API_VERSION, type ModuleContext } from '#host';

class DisposerBag {
	readonly #items = new Set<() => void>();

	add(fn: (() => void) | null | undefined): () => void {
		if (!fn) return () => {};
		this.#items.add(fn);
		return () => {
			this.#items.delete(fn);
			try {
				fn();
			} catch {
				// ignore
			}
		};
	}

	dispose(): void {
		for (const fn of [...this.#items]) {
			this.#items.delete(fn);
			try {
				fn();
			} catch {
				// ignore
			}
		}
	}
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
		return await readText(filePath, { signal });
	} catch {
		return null;
	}
}

function listDirectoryNames(dirPath: string): string[] {
	try {
		return listDirSync(dirPath).map((entry) => entry.name);
	} catch {
		return [];
	}
}

async function writeTextFileAsync(
	filePath: string,
	content: string,
	signal?: AbortSignal
): Promise<boolean> {
	if (signal?.aborted) return false;
	try {
		await writeText(filePath, content, { atomic: false, signal });
		return true;
	} catch {
		return false;
	}
}

async function execAsync(argv: readonly string[], signal?: AbortSignal): Promise<string> {
	const res = await exec(argv, { signal });
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

const POWER_PROFILE_TARGETS = [
	{
		name: 'org.freedesktop.UPower.PowerProfiles',
		path: '/org/freedesktop/UPower/PowerProfiles',
		iface: 'org.freedesktop.UPower.PowerProfiles'
	},
	{
		name: 'net.hadess.PowerProfiles',
		path: '/net/hadess/PowerProfiles',
		iface: 'net.hadess.PowerProfiles'
	}
] as const;

const KBD_BACKLIGHT_TARGET = {
	bus: 'system' as const,
	name: 'org.freedesktop.UPower',
	path: '/org/freedesktop/UPower/KbdBacklight',
	iface: 'org.freedesktop.UPower.KbdBacklight'
};

const UPOWER_BUS = 'org.freedesktop.UPower';
const UPOWER_PATH = '/org/freedesktop/UPower';
const UPOWER_IFACE = 'org.freedesktop.UPower';
const UPOWER_DEVICE_IFACE = 'org.freedesktop.UPower.Device';
const UPOWER_BATTERY_TYPE = 2;

const POWER_PROFILES_SCHEMA = {
	properties: {
		ActiveProfile: { type: t.str, writable: true }
	}
} as const satisfies DbusInterfaceSchema;

const UPOWER_DEVICE_SCHEMA = {
	methods: {
		EnableChargeThreshold: { args: [t.bool], returns: [] }
	}
} as const satisfies DbusInterfaceSchema;

const KBD_BACKLIGHT_SCHEMA = {
	methods: {
		GetMaxBrightness: { args: [], returns: [t.i32] },
		GetBrightness: { args: [], returns: [t.i32] },
		SetBrightness: { args: [t.i32], returns: [] }
	},
	signals: {
		BrightnessChanged: [t.i32],
		BrightnessChangedWithSource: [t.i32]
	}
} as const satisfies DbusInterfaceSchema;

function parseProfilesList(raw: unknown): PowerProfileId[] {
	if (!Array.isArray(raw)) return [];
	const out: PowerProfileId[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const name = (entry as Record<string, unknown>).Profile;
		if (typeof name === 'string' && name.trim() && !out.includes(name)) {
			out.push(name);
		}
	}
	return out;
}

function parseProfileHolds(raw: unknown): PowerProfileHold[] {
	if (!Array.isArray(raw)) return [];
	const out: PowerProfileHold[] = [];
	for (const entry of raw) {
		if (!entry || typeof entry !== 'object') continue;
		const rec = entry as Record<string, unknown>;
		const appId = String(rec.ApplicationId ?? '').trim();
		const profile = String(rec.Profile ?? '').trim();
		const reason = String(rec.Reason ?? '').trim();
		if (appId || profile) {
			out.push({ appId, profile, reason });
		}
	}
	return out;
}

/**
 * Reusable base hardware provider implementing standard Linux D-Bus + sysfs facets.
 * Exported so vendor-specific providers (e.g. `rog-z13`) and `standard-linux` share one implementation.
 */
export class StandardLinuxHardwareProvider implements HardwareContract {
	readonly id: string = 'standard-linux';
	readonly apiVersion = HOST_API_VERSION;

	deviceName = $state<string>('Linux');
	telemetry = $state.raw<HardwareSensor[]>([]);
	controls = $state.raw<HardwareControl[]>([]);

	// Reactive power profile state
	#ppAvailable = $state<boolean>(false);
	#ppActive = $state<PowerProfileId>('balanced');
	#ppList = $state.raw<PowerProfileId[]>(['power-saver', 'balanced', 'performance']);
	#ppDegraded = $state<string | null>(null);
	#ppHolds = $state.raw<PowerProfileHold[]>([]);

	// Reactive charge limit state (UPower 1.90.5+ D-Bus primary, sysfs fallback)
	#upowerBatteryClient: DbusClient<typeof UPOWER_DEVICE_SCHEMA> | null = null;
	#upowerBatteryTarget: DbusTarget | null = null;
	#upowerChargeSupported = $state<boolean>(false);
	#upowerChargeEnabled = $state<boolean>(false);
	#chargePath = $state<string | null>(null);
	#chargeThreshold = $state<number>(100);

	// Cached generic /sys/class/hwmon telemetry paths
	#hwmonDiscovered = false;
	#cpuTempPath: string | null = null;
	#gpuTempPath: string | null = null;
	#fanRpmPath: string | null = null;

	// Reactive keyboard backlight state
	#kbdSupported = $state<boolean>(false);
	#kbdLevel = $state<number>(0);
	#kbdMax = $state<number>(3);
	#kbdLedName: string | null = null;
	#kbdSysfsBrightnessPath: string | null = null;
	#kbdUsingDbus = false;
	#kbdUdevUnsub: (() => void) | null = null;

	#ctx: ModuleContext;
	#scope = new DisposerBag();
	#started = false;
	#runSeq = 0;
	#abortController: AbortController | null = null;
	#ppClient: DbusClient<typeof POWER_PROFILES_SCHEMA> | null = null;
	#kbdClient: DbusClient<typeof KBD_BACKLIGHT_SCHEMA> | null = null;

	readonly #powerProfilesFacet: HardwarePowerProfilesFacet;
	readonly #chargeLimitFacet: HardwareChargeLimitFacet;
	readonly #keyboardBacklightFacet: HardwareKeyboardBacklightFacet;

	get #signal(): AbortSignal | undefined {
		return this.#abortController?.signal;
	}

	constructor(ctx: ModuleContext, idOverride?: string) {
		this.#ctx = ctx;
		if (idOverride) this.id = idOverride;

		const self = this;

		this.#powerProfilesFacet = {
			get active(): PowerProfileId {
				return self.#ppActive;
			},
			get available(): PowerProfileId[] {
				return self.#ppList;
			},
			get performanceDegraded(): string | null {
				return self.#ppDegraded;
			},
			get activeHolds(): PowerProfileHold[] {
				return self.#ppHolds;
			},
			async set(profile: PowerProfileId): Promise<void> {
				if (!self.#ppClient) return;
				const prev = self.#ppActive;
				self.#ppActive = profile;
				try {
					await self.#ppClient.setProp('ActiveProfile', profile, self.#signal);
				} catch {
					self.#ppActive = prev;
				}
			}
		};

		this.#chargeLimitFacet = {
			get supported(): boolean {
				return self.#upowerChargeSupported || self.#chargePath !== null;
			},
			get enabled(): boolean {
				if (self.#upowerChargeSupported) return self.#upowerChargeEnabled;
				return self.#chargePath !== null && self.#chargeThreshold < 100;
			},
			get threshold(): number {
				return self.#chargeThreshold;
			},
			get availableThresholds(): number[] {
				return [80, 100];
			},
			async set(enabled: boolean, threshold?: number): Promise<void> {
				if (!self.#upowerChargeSupported && !self.#chargePath) {
					throw new Error('Battery charge threshold control is not supported on this hardware');
				}
				const next = enabled
					? Math.max(40, Math.min(100, Math.round(threshold ?? 80)))
					: 100;
				const prevThreshold = self.#chargeThreshold;
				const prevEnabled = self.#upowerChargeEnabled;
				self.#chargeThreshold = next;
				self.#upowerChargeEnabled = Boolean(enabled);

				let upowerErr: unknown = null;
				if (self.#upowerBatteryTarget && self.#upowerChargeSupported) {
					try {
						await call(
							self.#upowerBatteryTarget,
							'EnableChargeThreshold',
							[Boolean(enabled)],
							[t.bool],
							withTimeoutSignal(self.#signal, 4000)
						);
						await self.#refreshChargeLimit();
						return;
					} catch (err) {
						upowerErr = err;
					}
				}

				const targetPath = self.#chargePath;
				if (targetPath) {
					const ok = await writeTextFileAsync(targetPath, `${next}\n`, self.#signal);
					if (ok) {
						await self.#refreshChargeLimit();
						return;
					}
				}

				self.#chargeThreshold = prevThreshold;
				self.#upowerChargeEnabled = prevEnabled;
				const detail =
					upowerErr instanceof Error
						? upowerErr.message
						: 'Permission denied writing battery charge threshold';
				console.warn(`[standard-linux] Failed to set battery charge limit: ${detail}`);
				throw new Error(`Failed to set battery charge limit: ${detail}`);
			}
		};

		this.#keyboardBacklightFacet = {
			get supported(): boolean {
				return self.#kbdSupported;
			},
			get level(): number {
				return self.#kbdLevel;
			},
			get max(): number {
				return self.#kbdMax;
			},
			async set(level: number): Promise<void> {
				if (!self.#kbdSupported) return;
				const clamped = Math.max(0, Math.min(self.#kbdMax, Math.round(level)));
				const prev = self.#kbdLevel;
				self.#kbdLevel = clamped;

				if (self.#kbdUsingDbus && self.#kbdClient) {
					try {
						await call(
							KBD_BACKLIGHT_TARGET,
							'SetBrightness',
							[clamped],
							[t.i32],
							withTimeoutSignal(self.#signal, 3000)
						);
						return;
					} catch {
						self.#kbdLevel = prev;
						return;
					}
				}

				if (self.#kbdSysfsBrightnessPath) {
					const ok = await writeTextFileAsync(
						self.#kbdSysfsBrightnessPath,
						`${clamped}\n`,
						self.#signal
					);
					if (ok) return;
				}

				if (self.#kbdLedName && findProgramInPathSync('brightnessctl')) {
					try {
						await execAsync(
							['brightnessctl', `--device=${self.#kbdLedName}`, 'set', String(clamped)],
							self.#signal
						);
						return;
					} catch {
						// fall through
					}
				}
				self.#kbdLevel = prev;
			}
		};
	}

	get powerProfiles(): HardwarePowerProfilesFacet | undefined {
		return this.#ppAvailable ? this.#powerProfilesFacet : undefined;
	}

	get chargeLimit(): HardwareChargeLimitFacet | undefined {
		return this.#upowerChargeSupported || this.#chargePath !== null
			? this.#chargeLimitFacet
			: undefined;
	}

	get keyboardBacklight(): HardwareKeyboardBacklightFacet | undefined {
		return this.#kbdSupported ? this.#keyboardBacklightFacet : undefined;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;
		this.#ctx.scope.add(() => this.stop());

		this.#abortController = new AbortController();

		await Promise.all([
			this.#hydrateDeviceName(),
			this.#initPowerProfiles(),
			this.#initChargeLimit(),
			this.#initKeyboardBacklight(),
			this.#refreshTelemetry()
		]);
		if (!this.#started || this.#runSeq !== seq) return;
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;
		this.#hwmonDiscovered = false;

		try {
			this.#abortController?.abort();
		} catch {
			// ignore
		}
		this.#abortController = null;

		if (this.#ppClient) {
			this.#ppClient.dispose();
			this.#ppClient = null;
		}
		if (this.#upowerBatteryClient) {
			this.#upowerBatteryClient.dispose();
			this.#upowerBatteryClient = null;
		}
		this.#upowerBatteryTarget = null;
		if (this.#kbdClient) {
			this.#kbdClient.dispose();
			this.#kbdClient = null;
		}
		if (this.#kbdUdevUnsub) {
			try {
				this.#kbdUdevUnsub();
			} catch {
				// ignore
			}
			this.#kbdUdevUnsub = null;
		}

		this.#scope.dispose();
	}

	async refresh(): Promise<void> {
		if (!this.#started) return;
		await Promise.all([
			this.#refreshPowerProfiles(),
			this.#refreshChargeLimit(),
			this.#refreshKeyboardBacklight(),
			this.#refreshTelemetry()
		]);
	}

	/* ---------- Device Identity ---------- */

	async #hydrateDeviceName(): Promise<void> {
		const product = await readFileTextAsync('/sys/class/dmi/id/product_name', this.#signal);
		if (!this.#started) return;
		const cleaned = product?.trim();
		if (cleaned && !/^(to be filled|default string|system product name)/i.test(cleaned)) {
			this.deviceName = cleaned;
			return;
		}
		this.deviceName = env.host || 'Linux';
	}

	/* ---------- Native D-Bus PowerProfiles ---------- */

	#applyPowerProfileProps(props: Record<string, unknown>): void {
		if (typeof props.ActiveProfile === 'string' && props.ActiveProfile.trim()) {
			this.#ppActive = props.ActiveProfile.trim();
		}
		if ('Profiles' in props) {
			const list = parseProfilesList(props.Profiles);
			if (list.length > 0) this.#ppList = list;
		}
		if ('PerformanceDegraded' in props) {
			const deg = typeof props.PerformanceDegraded === 'string' ? props.PerformanceDegraded.trim() : '';
			this.#ppDegraded = deg.length > 0 ? deg : null;
		}
		if ('ActiveProfileHolds' in props) {
			this.#ppHolds = parseProfileHolds(props.ActiveProfileHolds);
		}
	}

	async #attachPowerProfileTarget(target: (typeof POWER_PROFILE_TARGETS)[number]): Promise<boolean> {
		const client = createDbusClient(
			{
				bus: 'system',
				name: target.name,
				path: target.path,
				iface: target.iface
			},
			POWER_PROFILES_SCHEMA
		);
		try {
			const all = await client.getAllProps(this.#signal);
			if (!this.#started) {
				client.dispose();
				return false;
			}
			if (!all || Object.keys(all).length === 0) {
				client.dispose();
				return false;
			}
			if (this.#ppClient) {
				this.#ppClient.dispose();
			}
			this.#ppClient = client;
			this.#ppAvailable = true;
			this.#applyPowerProfileProps(all);

			client.watchProps((changed) => {
				if (!this.#started) return;
				this.#applyPowerProfileProps(changed);
			});
			return true;
		} catch {
			client.dispose();
			return false;
		}
	}

	async #initPowerProfiles(): Promise<void> {
		for (const target of POWER_PROFILE_TARGETS) {
			if (!this.#started) return;
			const ok = await this.#attachPowerProfileTarget(target);
			if (ok) {
				const unwatch = watchName('system', target.name, {
					onAppear: () => {
						if (this.#started) void this.#refreshPowerProfiles();
					},
					onVanish: () => {
						if (this.#started) this.#ppAvailable = false;
					}
				});
				this.#scope.add(unwatch);
				return;
			}
		}

		// Watch primary name in case power-profiles-daemon starts later in session
		if (this.#started) {
			const primary = POWER_PROFILE_TARGETS[0];
			const unwatch = watchName('system', primary.name, {
				onAppear: () => {
					if (this.#started && !this.#ppClient) {
						void this.#attachPowerProfileTarget(primary);
					}
				}
			});
			this.#scope.add(unwatch);
		}
	}

	async #refreshPowerProfiles(): Promise<void> {
		if (!this.#ppClient || !this.#started) return;
		try {
			const all = await this.#ppClient.getAllProps(this.#signal);
			if (this.#started && all && Object.keys(all).length > 0) {
				this.#ppAvailable = true;
				this.#applyPowerProfileProps(all);
			}
		} catch {
			// keep existing state
		}
	}

	/* ---------- UPower D-Bus + Generic Sysfs Battery Charge Threshold ---------- */

	#applyUpowerChargeProps(props: Record<string, unknown>): void {
		if ('ChargeThresholdSupported' in props) {
			this.#upowerChargeSupported = Boolean(props.ChargeThresholdSupported);
		}
		if ('ChargeThresholdEnabled' in props) {
			this.#upowerChargeEnabled = Boolean(props.ChargeThresholdEnabled);
		}
		if ('ChargeEndThreshold' in props) {
			const endVal = Number(props.ChargeEndThreshold);
			if (Number.isFinite(endVal) && endVal > 0 && endVal <= 100) {
				this.#chargeThreshold = Math.round(endVal);
			}
		}
	}

	async #initChargeLimit(): Promise<void> {
		// 1. Discover sysfs charge threshold path (fallback + threshold readback)
		const supplies = listDirectoryNames('/sys/class/power_supply');
		let found: string | null = null;
		for (const name of supplies) {
			const candidate = `/sys/class/power_supply/${name}/charge_control_end_threshold`;
			if (fileExistsSync(candidate)) {
				found = candidate;
				break;
			}
		}
		this.#chargePath = found;

		// 2. Prefer UPower 1.90.5+ `EnableChargeThreshold` D-Bus API (handles permissions via polkit/UPower)
		try {
			const devPaths = await call<string[]>(
				{
					bus: 'system',
					name: UPOWER_BUS,
					path: UPOWER_PATH,
					iface: UPOWER_IFACE
				},
				'EnumerateDevices',
				undefined,
				undefined,
				withTimeoutSignal(this.#signal, 2500)
			);
			if (this.#started && Array.isArray(devPaths)) {
				for (const devPath of devPaths) {
					if (!this.#started) return;
					const devTarget: DbusTarget = {
						bus: 'system',
						name: UPOWER_BUS,
						path: devPath,
						iface: UPOWER_DEVICE_IFACE
					};
					const client = createDbusClient(devTarget, UPOWER_DEVICE_SCHEMA);
					try {
						const props = await client.getAllProps(this.#signal);
						if (
							this.#started &&
							props &&
							Number(props.Type) === UPOWER_BATTERY_TYPE &&
							Boolean(props.ChargeThresholdSupported)
						) {
							if (this.#upowerBatteryClient) {
								this.#upowerBatteryClient.dispose();
							}
							this.#upowerBatteryClient = client;
							this.#upowerBatteryTarget = devTarget;
							this.#applyUpowerChargeProps(props);
							client.watchProps((changed) => {
								if (!this.#started) return;
								this.#applyUpowerChargeProps(changed);
							});
							break;
						}
					} catch {
						// ignore probe error on non-matching device
					}
					client.dispose();
				}
			}
		} catch {
			// UPower D-Bus unavailable — fall back to sysfs
		}

		if (this.#started && (this.#chargePath || this.#upowerBatteryClient)) {
			await this.#refreshChargeLimit();
		}
	}

	async #refreshChargeLimit(): Promise<void> {
		if (!this.#started) return;
		if (this.#upowerBatteryClient) {
			try {
				const props = await this.#upowerBatteryClient.getAllProps(this.#signal);
				if (this.#started && props) {
					this.#applyUpowerChargeProps(props);
				}
			} catch {
				// keep existing UPower state
			}
		}
		if (this.#chargePath) {
			const raw = await readFileTextAsync(this.#chargePath, this.#signal);
			if (this.#started && raw !== null) {
				const num = Number(raw.trim());
				if (Number.isFinite(num) && num >= 0 && num <= 100) {
					this.#chargeThreshold = Math.round(num);
				}
			}
		}
	}

	/* ---------- Generic Linux `/sys/class/hwmon` Async Telemetry ---------- */

	async #discoverHwmonPaths(): Promise<void> {
		if (this.#hwmonDiscovered) return;
		const seq = this.#runSeq;

		const dirs = listDirectoryNames('/sys/class/hwmon').filter((d) => d.startsWith('hwmon'));
		if (dirs.length === 0) {
			this.#hwmonDiscovered = true;
			return;
		}

		const entries = await Promise.all(
			dirs.map(async (dir) => {
				const base = `/sys/class/hwmon/${dir}`;
				const rawName = await readFileTextAsync(`${base}/name`, this.#signal);
				return { base, name: (rawName ?? '').trim().toLowerCase() };
			})
		);
		if (!this.#started || this.#runSeq !== seq) return;

		const cpuOrder = ['k10temp', 'coretemp', 'zenpower', 'cpu_thermal', 'acpitz', 'thinkpad'];
		const gpuOrder = ['amdgpu', 'i915', 'xe', 'nouveau', 'nvidia'];
		const fanOrder = ['thinkpad', 'asus-ec-sensors', 'dell_smm', 'dell_ddv', 'applesmc', 'cros_ec'];

		const cpuCandidates: Array<{ prio: number; base: string }> = [];
		const gpuCandidates: Array<{ prio: number; base: string }> = [];
		const fanCandidates: Array<{ prio: number; path: string }> = [];

		for (const ent of entries) {
			if (!ent.name) continue;
			const cp = cpuOrder.indexOf(ent.name);
			if (cp >= 0) cpuCandidates.push({ prio: cp, base: ent.base });
			const gp = gpuOrder.indexOf(ent.name);
			if (gp >= 0) gpuCandidates.push({ prio: gp, base: ent.base });

			const fan1 = `${ent.base}/fan1_input`;
			if (fileExistsSync(fan1)) {
				const fp = fanOrder.indexOf(ent.name);
				fanCandidates.push({ prio: fp >= 0 ? fp : fanOrder.length + 1, path: fan1 });
			}
		}

		cpuCandidates.sort((a, b) => a.prio - b.prio);
		for (const c of cpuCandidates) {
			// Prefer Tctl / Tdie / Package id 0 label when present, else temp1_input
			let bestTemp: string | null = null;
			for (let idx = 1; idx <= 4; idx++) {
				const inputPath = `${c.base}/temp${idx}_input`;
				if (!fileExistsSync(inputPath)) continue;
				if (!bestTemp) bestTemp = inputPath;
				const lbl = await readFileTextAsync(`${c.base}/temp${idx}_label`, this.#signal);
				if (!this.#started || this.#runSeq !== seq) return;
				if (lbl && /tctl|tdie|package|cpu/i.test(lbl)) {
					bestTemp = inputPath;
					break;
				}
			}
			if (bestTemp) {
				this.#cpuTempPath = bestTemp;
				break;
			}
		}

		gpuCandidates.sort((a, b) => a.prio - b.prio);
		for (const g of gpuCandidates) {
			const t1 = `${g.base}/temp1_input`;
			if (fileExistsSync(t1)) {
				this.#gpuTempPath = t1;
				break;
			}
		}

		fanCandidates.sort((a, b) => a.prio - b.prio);
		this.#fanRpmPath = fanCandidates[0]?.path ?? null;
		this.#hwmonDiscovered = true;
	}

	async #refreshTelemetry(): Promise<void> {
		if (!this.#started) return;
		await this.#discoverHwmonPaths();
		if (!this.#started) return;

		const [cpuRaw, gpuRaw, fanRaw] = await Promise.all([
			this.#cpuTempPath ? readFileTextAsync(this.#cpuTempPath, this.#signal) : Promise.resolve(null),
			this.#gpuTempPath ? readFileTextAsync(this.#gpuTempPath, this.#signal) : Promise.resolve(null),
			this.#fanRpmPath ? readFileTextAsync(this.#fanRpmPath, this.#signal) : Promise.resolve(null)
		]);
		if (!this.#started) return;

		const sensors: HardwareSensor[] = [];

		if (cpuRaw !== null) {
			const mc = Number(cpuRaw.trim());
			if (Number.isFinite(mc) && mc > 0) {
				const tempC = Math.round(mc / 1000);
				const severity: HardwareSeverity = tempC >= 90 ? 'danger' : tempC >= 78 ? 'warn' : 'normal';
				sensors.push({
					id: 'cpu-temp',
					label: 'CPU',
					value: tempC,
					unit: '°C',
					icon: 'thermostat',
					severity
				});
			}
		}

		if (gpuRaw !== null) {
			const mc = Number(gpuRaw.trim());
			if (Number.isFinite(mc) && mc > 0) {
				const tempC = Math.round(mc / 1000);
				const severity: HardwareSeverity = tempC >= 90 ? 'danger' : tempC >= 80 ? 'warn' : 'normal';
				sensors.push({
					id: 'gpu-temp',
					label: 'GPU',
					value: tempC,
					unit: '°C',
					icon: 'memory',
					severity
				});
			}
		}

		if (fanRaw !== null) {
			const rpm = Number(fanRaw.trim());
			if (Number.isFinite(rpm) && rpm >= 0) {
				const rounded = Math.round(rpm);
				sensors.push({
					id: 'fan-rpm',
					label: 'Fan',
					value: rounded,
					unit: 'RPM',
					icon: 'mode_fan',
					severity: rounded >= 5500 ? 'warn' : 'normal'
				});
			}
		}

		this.telemetry = sensors;
	}

	/* ---------- UPower D-Bus + Sysfs Keyboard Backlight ---------- */

	async #initKeyboardBacklight(): Promise<void> {
		// 1. Prefer UPower KbdBacklight D-Bus (handles permissions via PolicyKit / UPower daemon)
		const client = createDbusClient(KBD_BACKLIGHT_TARGET, KBD_BACKLIGHT_SCHEMA);
		try {
			const callSig = withTimeoutSignal(this.#signal, 2500);
			const [maxVal, curVal] = await Promise.all([
				call<number>(KBD_BACKLIGHT_TARGET, 'GetMaxBrightness', undefined, undefined, callSig),
				call<number>(KBD_BACKLIGHT_TARGET, 'GetBrightness', undefined, undefined, callSig)
			]);
			if (!this.#started) {
				client.dispose();
				return;
			}
			const maxNum = Number(maxVal);
			if (Number.isFinite(maxNum) && maxNum > 0) {
				this.#kbdClient = client;
				this.#kbdUsingDbus = true;
				this.#kbdMax = Math.round(maxNum);
				this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curVal) || 0)));
				this.#kbdSupported = true;

				client.watchSignal('BrightnessChanged', (val) => {
					if (!this.#started) return;
					const n = Number(val);
					if (Number.isFinite(n)) this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				});
				client.watchSignal('BrightnessChangedWithSource', (val) => {
					if (!this.#started) return;
					const n = Number(val);
					if (Number.isFinite(n)) this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				});
				// Also attach udev `leds` watcher so direct kernel/EC/asus-nb-wmi hotkey changes update immediately
				this.#discoverKbdSysfsPath();
				this.#watchKbdLedUdev();
				return;
			}
		} catch {
			// UPower KbdBacklight unavailable — fall through to sysfs discovery
		}
		client.dispose();

		if (!this.#started) return;

		// 2. Fallback: generic `/sys/class/leds/*kbd_backlight*`
		const leds = listDirectoryNames('/sys/class/leds').filter((n) =>
			n.toLowerCase().includes('kbd_backlight')
		);
		for (const led of leds) {
			const base = `/sys/class/leds/${led}`;
			const brightnessPath = `${base}/brightness`;
			const maxPath = `${base}/max_brightness`;
			if (!fileExistsSync(brightnessPath)) continue;

			const [maxRaw, curRaw] = await Promise.all([
				readFileTextAsync(maxPath, this.#signal),
				readFileTextAsync(brightnessPath, this.#signal)
			]);
			if (!this.#started) return;
			const maxNum = Number(maxRaw?.trim() ?? 0);
			if (Number.isFinite(maxNum) && maxNum > 0) {
				this.#kbdLedName = led;
				this.#kbdSysfsBrightnessPath = brightnessPath;
				this.#kbdUsingDbus = false;
				this.#kbdMax = Math.round(maxNum);
				this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curRaw?.trim() ?? 0) || 0)));
				this.#kbdSupported = true;
				this.#watchKbdLedUdev();
				return;
			}
		}
	}

	#discoverKbdSysfsPath(): void {
		if (this.#kbdSysfsBrightnessPath) return;
		const leds = listDirectoryNames('/sys/class/leds').filter((n) =>
			n.toLowerCase().includes('kbd_backlight')
		);
		for (const led of leds) {
			const brightnessPath = `/sys/class/leds/${led}/brightness`;
			if (fileExistsSync(brightnessPath)) {
				this.#kbdLedName = led;
				this.#kbdSysfsBrightnessPath = brightnessPath;
				return;
			}
		}
	}

	#watchKbdLedUdev(): void {
		if (!this.#started || this.#kbdUdevUnsub) return;
		const seq = this.#runSeq;
		this.#kbdUdevUnsub = udev.watch(['leds'], (ev) => {
			if (!this.#started || this.#runSeq !== seq) return;
			const name = String(ev.name ?? '').toLowerCase();
			if (!name.includes('kbd_backlight')) return;
			const raw = ev.getSysfsAttr('brightness');
			if (raw !== null && raw !== undefined) {
				const n = Number(String(raw).trim());
				if (Number.isFinite(n)) {
					this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
					return;
				}
			}
			void this.#refreshKeyboardBacklight();
		});
	}

	async #refreshKeyboardBacklight(): Promise<void> {
		if (!this.#kbdSupported || !this.#started) return;
		if (this.#kbdUsingDbus && this.#kbdClient) {
			try {
				const curVal = await call<number>(
					KBD_BACKLIGHT_TARGET,
					'GetBrightness',
					undefined,
					undefined,
					withTimeoutSignal(this.#signal, 2500)
				);
				if (this.#started && Number.isFinite(Number(curVal))) {
					this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curVal))));
				}
			} catch {
				// ignore
			}
			return;
		}
		if (this.#kbdSysfsBrightnessPath) {
			const raw = await readFileTextAsync(this.#kbdSysfsBrightnessPath, this.#signal);
			if (this.#started && raw !== null) {
				const n = Number(raw.trim());
				if (Number.isFinite(n)) {
					this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				}
			}
		}
	}
}
