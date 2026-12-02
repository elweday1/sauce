/**
 * Universal Standard Linux Hardware Capability Provider (`src/providers/hardware/standard-linux.svelte.ts`).
 *
 * Zero vendor lock-in — works out of the box across ThinkPad, Framework, Dell, ASUS,
 * MacBook Asahi, System76, and desktop Linux machines:
 * - Native D-Bus `org.freedesktop.UPower.PowerProfiles` (fallback `net.hadess.PowerProfiles`)
 *   with `PropertiesChanged` subscriptions for `ActiveProfile`, `Profiles`, `PerformanceDegraded`,
 *   and `ActiveProfileHolds` (ZERO `powerprofilesctl` CLI forks!).
 * - Generic sysfs discovery of `/sys/class/power_supply/* /charge_control_end_threshold`.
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
} from '#modules/rog-z13/types';
import {
	callDbusMethod,
	createDbusProxy,
	watchDbusName,
	type DbusProxy
} from '#gtk/dbus';
import {
	execAsync,
	getGI,
	readFileTextAsync,
	SignalScope
} from '#gtk';
import { fileExistsSync } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { listDirectoryNames, writeTextFileAsync } from './util.ts';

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
 * Exported so vendor-specific providers (e.g. `rog-z13`) can compose it cleanly.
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
	#upowerBatteryProxy: DbusProxy | null = null;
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
	#kbdUdevClient: any = null;
	#kbdUdevSigId: number | null = null;

	#ctx: ModuleContext;
	#scope = new SignalScope();
	#started = false;
	#cancellable: any = null;
	#ppProxy: DbusProxy | null = null;
	#kbdProxy: DbusProxy | null = null;

	readonly #powerProfilesFacet: HardwarePowerProfilesFacet;
	readonly #chargeLimitFacet: HardwareChargeLimitFacet;
	readonly #keyboardBacklightFacet: HardwareKeyboardBacklightFacet;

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
				if (!self.#ppProxy) return;
				const prev = self.#ppActive;
				self.#ppActive = profile;
				try {
					await self.#ppProxy.set('ActiveProfile', 's', profile, self.#cancellable);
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
				if (self.#upowerBatteryProxy && self.#upowerChargeSupported) {
					try {
						await self.#upowerBatteryProxy.call(
							'EnableChargeThreshold',
							'(b)',
							[Boolean(enabled)],
							4000,
							self.#cancellable
						);
						await self.#refreshChargeLimit();
						return;
					} catch (err) {
						upowerErr = err;
					}
				}

				const targetPath = self.#chargePath;
				if (targetPath) {
					const ok = await writeTextFileAsync(targetPath, `${next}\n`, self.#cancellable);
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

				if (self.#kbdUsingDbus && self.#kbdProxy) {
					try {
						await self.#kbdProxy.call('SetBrightness', '(i)', [clamped], 3000, self.#cancellable);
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
						self.#cancellable
					);
					if (ok) return;
				}

				const GLib = getGI('GLib', '2.0');
				if (self.#kbdLedName && GLib?.find_program_in_path?.('brightnessctl')) {
					try {
						await execAsync(['brightnessctl', '--device', self.#kbdLedName, 'set', String(clamped)]);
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
		this.#ctx.scope.add(() => this.stop());

		const Gio = getGI('Gio', '2.0');
		this.#cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

		await Promise.all([
			this.#hydrateDeviceName(),
			this.#initPowerProfiles(),
			this.#initChargeLimit(),
			this.#initKeyboardBacklight(),
			this.#refreshTelemetry()
		]);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;

		try {
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

		if (this.#ppProxy) {
			this.#ppProxy.destroy();
			this.#ppProxy = null;
		}
		if (this.#upowerBatteryProxy) {
			this.#upowerBatteryProxy.destroy();
			this.#upowerBatteryProxy = null;
		}
		if (this.#kbdProxy) {
			this.#kbdProxy.destroy();
			this.#kbdProxy = null;
		}
		if (this.#kbdUdevClient && this.#kbdUdevSigId !== null) {
			try {
				this.#kbdUdevClient.disconnect(this.#kbdUdevSigId);
			} catch {
				// ignore
			}
		}
		this.#kbdUdevClient = null;
		this.#kbdUdevSigId = null;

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
		const product = await readFileTextAsync('/sys/class/dmi/id/product_name', this.#cancellable);
		if (!this.#started) return;
		const cleaned = product?.trim();
		if (cleaned && !/^(to be filled|default string|system product name)/i.test(cleaned)) {
			this.deviceName = cleaned;
			return;
		}
		const GLib = getGI('GLib', '2.0');
		this.deviceName = GLib?.get_host_name?.() || 'Linux';
	}

	/* ---------- Native D-Bus PowerProfiles ---------- */

	#applyPowerProfileProps(props: Record<string, any>): void {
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
		const proxy = createDbusProxy({
			bus: 'system',
			name: target.name,
			path: target.path,
			iface: target.iface
		});
		try {
			const all = await proxy.getAll(this.#cancellable);
			if (!this.#started) {
				proxy.destroy();
				return false;
			}
			if (!all || Object.keys(all).length === 0) {
				proxy.destroy();
				return false;
			}
			if (this.#ppProxy) {
				this.#ppProxy.destroy();
			}
			this.#ppProxy = proxy;
			this.#ppAvailable = true;
			this.#applyPowerProfileProps(all);

			proxy.onPropertiesChanged((changed) => {
				if (!this.#started) return;
				this.#applyPowerProfileProps(changed);
			});
			return true;
		} catch {
			proxy.destroy();
			return false;
		}
	}

	async #initPowerProfiles(): Promise<void> {
		for (const target of POWER_PROFILE_TARGETS) {
			if (!this.#started) return;
			const ok = await this.#attachPowerProfileTarget(target);
			if (ok) {
				const unwatch = watchDbusName(
					target.name,
					{
						onAppeared: () => {
							if (this.#started) void this.#refreshPowerProfiles();
						},
						onVanished: () => {
							if (this.#started) this.#ppAvailable = false;
						}
					},
					'system'
				);
				this.#scope.add(unwatch);
				return;
			}
		}

		// Watch primary name in case power-profiles-daemon starts later in session
		if (this.#started) {
			const primary = POWER_PROFILE_TARGETS[0];
			const unwatch = watchDbusName(
				primary.name,
				{
					onAppeared: () => {
						if (this.#started && !this.#ppProxy) {
							void this.#attachPowerProfileTarget(primary);
						}
					}
				},
				'system'
			);
			this.#scope.add(unwatch);
		}
	}

	async #refreshPowerProfiles(): Promise<void> {
		if (!this.#ppProxy || !this.#started) return;
		try {
			const all = await this.#ppProxy.getAll(this.#cancellable);
			if (this.#started && all && Object.keys(all).length > 0) {
				this.#ppAvailable = true;
				this.#applyPowerProfileProps(all);
			}
		} catch {
			// keep existing state
		}
	}

	/* ---------- UPower D-Bus + Generic Sysfs Battery Charge Threshold ---------- */

	#applyUpowerChargeProps(props: Record<string, any>): void {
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
			const devPaths = await callDbusMethod<string[]>({
				bus: 'system',
				name: UPOWER_BUS,
				path: UPOWER_PATH,
				iface: UPOWER_IFACE,
				method: 'EnumerateDevices',
				timeoutMs: 2500
			});
			if (this.#started && Array.isArray(devPaths)) {
				for (const devPath of devPaths) {
					if (!this.#started) return;
					const proxy = createDbusProxy({
						bus: 'system',
						name: UPOWER_BUS,
						path: devPath,
						iface: UPOWER_DEVICE_IFACE
					});
					try {
						const props = await proxy.getAll(this.#cancellable);
						if (
							this.#started &&
							props &&
							Number(props.Type) === UPOWER_BATTERY_TYPE &&
							Boolean(props.ChargeThresholdSupported)
						) {
							this.#upowerBatteryProxy = proxy;
							this.#applyUpowerChargeProps(props);
							proxy.onPropertiesChanged((changed) => {
								if (!this.#started) return;
								this.#applyUpowerChargeProps(changed);
							});
							break;
						}
					} catch {
						// ignore probe error on non-matching device
					}
					proxy.destroy();
				}
			}
		} catch {
			// UPower D-Bus unavailable — fall back to sysfs
		}

		if (this.#started && (this.#chargePath || this.#upowerBatteryProxy)) {
			await this.#refreshChargeLimit();
		}
	}

	async #refreshChargeLimit(): Promise<void> {
		if (!this.#started) return;
		if (this.#upowerBatteryProxy) {
			try {
				const props = await this.#upowerBatteryProxy.getAll(this.#cancellable);
				if (this.#started && props) {
					this.#applyUpowerChargeProps(props);
				}
			} catch {
				// keep existing UPower state
			}
		}
		if (this.#chargePath) {
			const raw = await readFileTextAsync(this.#chargePath, this.#cancellable);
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
		this.#hwmonDiscovered = true;

		const dirs = listDirectoryNames('/sys/class/hwmon').filter((d) => d.startsWith('hwmon'));
		if (dirs.length === 0) return;

		const entries = await Promise.all(
			dirs.map(async (dir) => {
				const base = `/sys/class/hwmon/${dir}`;
				const rawName = await readFileTextAsync(`${base}/name`, this.#cancellable);
				return { base, name: (rawName ?? '').trim().toLowerCase() };
			})
		);
		if (!this.#started) return;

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
				const lbl = await readFileTextAsync(`${c.base}/temp${idx}_label`, this.#cancellable);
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
	}

	async #refreshTelemetry(): Promise<void> {
		if (!this.#started) return;
		await this.#discoverHwmonPaths();
		if (!this.#started) return;

		const [cpuRaw, gpuRaw, fanRaw] = await Promise.all([
			this.#cpuTempPath ? readFileTextAsync(this.#cpuTempPath, this.#cancellable) : Promise.resolve(null),
			this.#gpuTempPath ? readFileTextAsync(this.#gpuTempPath, this.#cancellable) : Promise.resolve(null),
			this.#fanRpmPath ? readFileTextAsync(this.#fanRpmPath, this.#cancellable) : Promise.resolve(null)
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
		const proxy = createDbusProxy(KBD_BACKLIGHT_TARGET);
		try {
			const [maxVal, curVal] = await Promise.all([
				proxy.call<number>('GetMaxBrightness', undefined, undefined, 2500, this.#cancellable),
				proxy.call<number>('GetBrightness', undefined, undefined, 2500, this.#cancellable)
			]);
			if (!this.#started) {
				proxy.destroy();
				return;
			}
			const maxNum = Number(maxVal);
			if (Number.isFinite(maxNum) && maxNum > 0) {
				this.#kbdProxy = proxy;
				this.#kbdUsingDbus = true;
				this.#kbdMax = Math.round(maxNum);
				this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curVal) || 0)));
				this.#kbdSupported = true;

				proxy.onSignal('BrightnessChanged', (val: number) => {
					if (!this.#started) return;
					const n = Number(val);
					if (Number.isFinite(n)) this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				});
				proxy.onSignal('BrightnessChangedWithSource', (val: number) => {
					if (!this.#started) return;
					const n = Number(val);
					if (Number.isFinite(n)) this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				});
				// Also attach GUdev `leds` watcher so direct kernel/EC/asus-nb-wmi hotkey changes update immediately
				this.#discoverKbdSysfsPath();
				void this.#watchKbdLedUdev();
				return;
			}
		} catch {
			// UPower KbdBacklight unavailable — fall through to sysfs discovery
		}
		proxy.destroy();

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
				readFileTextAsync(maxPath, this.#cancellable),
				readFileTextAsync(brightnessPath, this.#cancellable)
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
				void this.#watchKbdLedUdev();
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

	async #watchKbdLedUdev(): Promise<void> {
		if (!this.#started || this.#kbdUdevClient) return;
		try {
			const mod: any = await import(/* @vite-ignore */ 'gi://GUdev?version=1.0');
			const GUdev = mod?.default ?? mod;
			if (!this.#started || !GUdev?.Client) return;

			const client = new GUdev.Client({ subsystems: ['leds'] });
			const sigId = client.connect('uevent', (_c: any, _action: string, device: any) => {
				if (!this.#started) return;
				const name = String(device?.get_name?.() ?? '').toLowerCase();
				if (!name.includes('kbd_backlight')) return;
				const raw = device?.get_sysfs_attr?.('brightness');
				if (raw !== null && raw !== undefined) {
					const n = Number(String(raw).trim());
					if (Number.isFinite(n)) {
						this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
						return;
					}
				}
				void this.#refreshKeyboardBacklight();
			});
			this.#kbdUdevClient = client;
			this.#kbdUdevSigId = sigId;
		} catch {
			// GUdev optional — UPower D-Bus signals still active
		}
	}

	async #refreshKeyboardBacklight(): Promise<void> {
		if (!this.#kbdSupported || !this.#started) return;
		if (this.#kbdUsingDbus && this.#kbdProxy) {
			try {
				const curVal = await this.#kbdProxy.call<number>(
					'GetBrightness',
					undefined,
					undefined,
					2500,
					this.#cancellable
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
			const raw = await readFileTextAsync(this.#kbdSysfsBrightnessPath, this.#cancellable);
			if (this.#started && raw !== null) {
				const n = Number(raw.trim());
				if (Number.isFinite(n)) {
					this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				}
			}
		}
	}
}

/** Universal fallback Linux hardware module (`provides: 'hardware'`). */
export const standardLinuxModule: ModuleBehavior = {
	probe(): boolean {
		return true;
	},

	async start(ctx: ModuleContext) {
		const instance = new StandardLinuxHardwareProvider(ctx);
		await instance.start();
		ctx.provide<HardwareContract>('hardware', instance);
		return () => instance.stop();
	}
};

export default standardLinuxModule;
