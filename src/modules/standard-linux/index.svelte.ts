/**
 * Universal Standard Linux Hardware Capability Provider (`src/modules/standard-linux/index.svelte.ts`).
 *
 * Zero vendor lock-in — works out of the box across ThinkPad, Framework, Dell, ASUS,
 * MacBook Asahi, System76, and desktop Linux machines:
 * - Native D-Bus `org.freedesktop.UPower.PowerProfiles` (fallback `net.hadess.PowerProfiles`)
 *   with `PropertiesChanged` subscriptions for `ActiveProfile`, `Profiles`, `PerformanceDegraded`,
 *   and `ActiveProfileHolds` (ZERO `powerprofilesctl` CLI forks!).
 * - UPower 1.90.5+ `EnableChargeThreshold` D-Bus primary with generic sysfs fallback
 *   (`/sys/class/power_supply/* /charge_control_end_threshold`).
 * - Generic `/sys/class/hwmon` CPU/GPU temperature and fan RPM telemetry.
 * - Native `org.freedesktop.UPower.KbdBacklight` D-Bus with automatic fallback to
 *   `/sys/class/leds/*kbd_backlight* /brightness` & `max_brightness` (and optional `brightnessctl`).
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
import { listDir, readText, writeText } from '#sys/fs';
import { exec } from '#sys/process';
import { findProgramInPathSync } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';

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

async function listDirNamesAsync(dirPath: string, signal?: AbortSignal): Promise<string[]> {
	if (signal?.aborted) return [];
	try {
		const entries = await listDir(dirPath, { signal });
		return entries.map((e) => e.name);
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

function sensorsEqual(a: readonly HardwareSensor[], b: readonly HardwareSensor[]): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const sa = a[i];
		const sb = b[i];
		if (
			sa.id !== sb.id ||
			sa.label !== sb.label ||
			sa.value !== sb.value ||
			sa.unit !== sb.unit ||
			sa.icon !== sb.icon ||
			sa.severity !== sb.severity
		) {
			return false;
		}
	}
	return true;
}

/**
 * Reusable base hardware provider implementing standard Linux D-Bus + sysfs facets.
 * Exported so vendor-specific providers can compose it cleanly.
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
	#ppTargetName: string | null = null;
	#kbdClient: DbusClient<typeof KBD_BACKLIGHT_SCHEMA> | null = null;
	#refreshInFlight: Promise<void> | null = null;

	readonly #powerProfilesFacet: HardwarePowerProfilesFacet;
	readonly #chargeLimitFacet: HardwareChargeLimitFacet;
	readonly #keyboardBacklightFacet: HardwareKeyboardBacklightFacet;

	get #signal(): AbortSignal | undefined {
		return this.#abortController?.signal;
	}

	get #aborted(): boolean {
		return Boolean(this.#abortController?.signal.aborted);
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
				const trimmed = typeof profile === 'string' ? profile.trim() : '';
				if (!trimmed || !self.#ppClient || !self.#started) return;
				const prev = self.#ppActive;
				self.#ppActive = trimmed;
				try {
					await self.#ppClient.setProp('ActiveProfile', trimmed, self.#signal);
				} catch {
					if (self.#started && self.#ppActive === trimmed) {
						self.#ppActive = prev;
					}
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
				if (targetPath && self.#started && !self.#aborted) {
					const ok = await writeTextFileAsync(targetPath, `${next}\n`, self.#signal);
					if (ok) {
						await self.#refreshChargeLimit();
						return;
					}
				}

				if (self.#started && self.#chargeThreshold === next) {
					self.#chargeThreshold = prevThreshold;
					self.#upowerChargeEnabled = prevEnabled;
				}
				const detail =
					upowerErr instanceof Error
						? upowerErr.message
						: 'Permission denied writing battery charge threshold';
				console.warn(`[${self.id}] Failed to set battery charge limit: ${detail}`);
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
				if (!self.#kbdSupported || !self.#started) return;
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
						if (!self.#started || self.#aborted) {
							if (self.#started && self.#kbdLevel === clamped) self.#kbdLevel = prev;
							return;
						}
						// Fall through to sysfs / brightnessctl fallback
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
				if (self.#started && self.#kbdLevel === clamped) {
					self.#kbdLevel = prev;
				}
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
		this.#scope.add(this.#ctx.scope.add(() => this.stop()));
		if (!this.#started || this.#runSeq !== seq) return;

		this.#abortController = new AbortController();

		await Promise.all([
			this.#hydrateDeviceName(seq),
			this.#initPowerProfiles(seq),
			this.#initChargeLimit(seq),
			this.#initKeyboardBacklight(seq),
			this.#refreshTelemetry(seq)
		]);
		if (!this.#started || this.#runSeq !== seq) return;
		this.#installHardwareEventBridge();
	}

	#installHardwareEventBridge(): void {
		const ctx = this.#ctx;
		if (!ctx.register || !ctx.on) return;

		const emitProfiles = ctx.register('hardware:power-profiles', {
			id: `${this.id}-power-profiles`,
			retain: true,
			singleton: true
		});
		const emitTelemetry = ctx.register('hardware:telemetry', {
			id: `${this.id}-telemetry`,
			retain: true
		});
		const emitControls = ctx.register('hardware:controls', {
			id: `${this.id}-controls`,
			retain: true
		});

		const emitCharge = ctx.register('hardware:charge-limit', {
			id: `${this.id}-charge-limit`,
			retain: true,
			singleton: true
		});

		const readProfilesPayload = () => ({
			deviceName: this.deviceName,
			available: this.#ppAvailable ? this.#ppList : [],
			active: this.#ppActive,
			performanceDegraded: this.#ppDegraded,
			activeHolds: this.#ppHolds
		});

		const readChargePayload = () => {
			const cl = this.chargeLimit;
			return {
				supported: Boolean(cl?.supported),
				enabled: Boolean(cl?.enabled),
				threshold: cl?.threshold ?? 100,
				availableThresholds: cl?.availableThresholds ?? []
			};
		};

		const ppHandle = emitProfiles(readProfilesPayload());
		const telHandle = emitTelemetry({ source: this.id, sensors: this.telemetry });
		const ctrlHandle = emitControls({ source: this.id, controls: this.controls });
		const clHandle = emitCharge(readChargePayload());

		let firstPp = true;
		let firstTel = true;
		let firstCtrl = true;
		let firstCl = true;

		const stopEffects = $effect.root(() => {
			$effect(() => {
				const payload = readProfilesPayload();
				if (firstPp) {
					firstPp = false;
					return;
				}
				ppHandle.emit(payload);
			});
			$effect(() => {
				const sensors = this.telemetry;
				if (firstTel) {
					firstTel = false;
					return;
				}
				telHandle.emit({ source: this.id, sensors });
			});
			$effect(() => {
				const controls = this.controls;
				if (firstCtrl) {
					firstCtrl = false;
					return;
				}
				ctrlHandle.emit({ source: this.id, controls });
			});
			$effect(() => {
				const payload = readChargePayload();
				if (firstCl) {
					firstCl = false;
					return;
				}
				clHandle.emit(payload);
			});
		});

		this.#scope.add(() => {
			stopEffects();
			ppHandle.dispose('stopped');
			telHandle.dispose('stopped');
			ctrlHandle.dispose('stopped');
			clHandle.dispose('stopped');
		});

		this.#scope.add(
			ctx.on<{ profile?: string }>('hardware:set-power-profile', (p) => {
				if (p?.profile && this.powerProfiles) {
					void this.powerProfiles.set(p.profile).catch((err) => {
						console.warn(`[${this.id}] Failed to set power profile:`, err);
					});
				}
			})
		);
		this.#scope.add(
			ctx.on<{ enabled?: boolean; threshold?: number }>('hardware:set-charge-limit', (p) => {
				if (this.chargeLimit && typeof p?.enabled === 'boolean') {
					void this.chargeLimit.set(p.enabled, p.threshold).catch(() => {});
				}
			})
		);
		this.#scope.add(
			ctx.on('hardware:refresh', () => {
				void this.refresh().catch(() => {});
			})
		);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;
		this.#refreshInFlight = null;
		this.#hwmonDiscovered = false;
		this.#cpuTempPath = null;
		this.#gpuTempPath = null;
		this.#fanRpmPath = null;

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
		this.#ppTargetName = null;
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

	refresh(): Promise<void> {
		if (!this.#started) return Promise.resolve();
		if (this.#refreshInFlight) return this.#refreshInFlight;

		const seq = this.#runSeq;
		const task = Promise.all([
			this.#refreshPowerProfiles(seq),
			this.#refreshChargeLimit(seq),
			this.#refreshKeyboardBacklight(seq),
			this.#refreshTelemetry(seq)
		])
			.then(() => {})
			.finally(() => {
				if (this.#refreshInFlight === task) {
					this.#refreshInFlight = null;
				}
			});

		this.#refreshInFlight = task;
		return task;
	}

	/* ---------- Device Identity ---------- */

	async #hydrateDeviceName(seq = this.#runSeq): Promise<void> {
		const product = await readFileTextAsync('/sys/class/dmi/id/product_name', this.#signal);
		if (!this.#started || this.#runSeq !== seq) return;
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

	async #attachPowerProfileTarget(
		target: (typeof POWER_PROFILE_TARGETS)[number],
		seq = this.#runSeq
	): Promise<boolean> {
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
			if (!this.#started || this.#runSeq !== seq) {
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
			this.#ppTargetName = target.name;
			this.#ppAvailable = true;
			this.#applyPowerProfileProps(all);

			client.watchProps((changed) => {
				if (!this.#started || this.#runSeq !== seq) return;
				this.#applyPowerProfileProps(changed);
			});
			return true;
		} catch {
			client.dispose();
			return false;
		}
	}

	async #initPowerProfiles(seq = this.#runSeq): Promise<void> {
		for (const target of POWER_PROFILE_TARGETS) {
			if (!this.#started || this.#runSeq !== seq) return;
			const ok = await this.#attachPowerProfileTarget(target, seq);
			if (!this.#started || this.#runSeq !== seq) return;
			if (ok) {
				let skipFirstAppear = true;
				let lastOwner: string | null = null;
				const unwatch = watchName('system', target.name, {
					onAppear: (owner) => {
						if (!this.#started || this.#runSeq !== seq) return;
						if (skipFirstAppear) {
							skipFirstAppear = false;
							lastOwner = owner;
							return;
						}
						if (!this.#ppAvailable || owner !== lastOwner) {
							lastOwner = owner;
							void this.#refreshPowerProfiles(seq);
						}
					},
					onVanish: () => {
						if (!this.#started || this.#runSeq !== seq) return;
						skipFirstAppear = false;
						lastOwner = null;
						this.#ppAvailable = false;
					}
				});
				this.#scope.add(unwatch);
				return;
			}
		}

		// Watch both bus names in case power-profiles-daemon starts later in session
		if (this.#started && this.#runSeq === seq) {
			for (const target of POWER_PROFILE_TARGETS) {
				const unwatch = watchName('system', target.name, {
					onAppear: () => {
						if (!this.#started || this.#runSeq !== seq) return;
						if (!this.#ppClient) {
							void this.#attachPowerProfileTarget(target, seq);
						} else if (this.#ppTargetName === target.name) {
							void this.#refreshPowerProfiles(seq);
						}
					},
					onVanish: () => {
						if (!this.#started || this.#runSeq !== seq) return;
						if (this.#ppTargetName === target.name) {
							this.#ppAvailable = false;
						}
					}
				});
				this.#scope.add(unwatch);
			}
		}
	}

	async #refreshPowerProfiles(seq = this.#runSeq): Promise<void> {
		if (!this.#ppClient || !this.#started || this.#runSeq !== seq) return;
		try {
			const all = await this.#ppClient.getAllProps(this.#signal);
			if (this.#started && this.#runSeq === seq && all && Object.keys(all).length > 0) {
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

	async #initChargeLimit(seq = this.#runSeq): Promise<void> {
		// 1. Discover sysfs charge threshold path (fallback + threshold readback)
		const supplies = await listDirNamesAsync('/sys/class/power_supply', this.#signal);
		if (!this.#started || this.#runSeq !== seq) return;

		let found: string | null = null;
		for (const name of supplies) {
			const attrs = await listDirNamesAsync(`/sys/class/power_supply/${name}`, this.#signal);
			if (!this.#started || this.#runSeq !== seq) return;
			if (attrs.includes('charge_control_end_threshold')) {
				found = `/sys/class/power_supply/${name}/charge_control_end_threshold`;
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
			if (this.#started && this.#runSeq === seq && Array.isArray(devPaths)) {
				for (const devPath of devPaths) {
					if (!this.#started || this.#runSeq !== seq) return;
					const devTarget: DbusTarget = {
						bus: 'system',
						name: UPOWER_BUS,
						path: devPath,
						iface: UPOWER_DEVICE_IFACE
					};
					const client = createDbusClient(devTarget, UPOWER_DEVICE_SCHEMA);
					try {
						const props = await client.getAllProps(this.#signal);
						if (!this.#started || this.#runSeq !== seq) {
							client.dispose();
							return;
						}
						if (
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
								if (!this.#started || this.#runSeq !== seq) return;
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

		if (this.#started && this.#runSeq === seq && (this.#chargePath || this.#upowerBatteryClient)) {
			await this.#refreshChargeLimit(seq);
		}
	}

	async #refreshChargeLimit(seq = this.#runSeq): Promise<void> {
		if (!this.#started || this.#runSeq !== seq) return;
		if (this.#upowerBatteryClient) {
			try {
				const props = await this.#upowerBatteryClient.getAllProps(this.#signal);
				if (this.#started && this.#runSeq === seq && props) {
					this.#applyUpowerChargeProps(props);
				}
			} catch {
				// keep existing UPower state
			}
		}
		if (this.#chargePath && this.#started && this.#runSeq === seq) {
			const raw = await readFileTextAsync(this.#chargePath, this.#signal);
			if (this.#started && this.#runSeq === seq && raw !== null) {
				const num = Number(raw.trim());
				if (Number.isFinite(num) && num > 0 && num <= 100) {
					this.#chargeThreshold = Math.round(num);
				}
			}
		}
	}

	/* ---------- Generic Linux `/sys/class/hwmon` Async Telemetry ---------- */

	async #discoverHwmonPaths(seq = this.#runSeq): Promise<void> {
		if (this.#hwmonDiscovered) return;

		const dirs = (await listDirNamesAsync('/sys/class/hwmon')).filter((d) =>
			d.startsWith('hwmon')
		);
		if (!this.#started || this.#runSeq !== seq) return;
		if (dirs.length === 0) {
			this.#hwmonDiscovered = true;
			return;
		}

		const entries = await Promise.all(
			dirs.map(async (dir) => {
				const base = `/sys/class/hwmon/${dir}`;
				const [rawName, files] = await Promise.all([
					readFileTextAsync(`${base}/name`, this.#signal),
					listDirNamesAsync(base, this.#signal)
				]);
				return {
					base,
					name: (rawName ?? '').trim().toLowerCase(),
					files: new Set(files)
				};
			})
		);
		if (!this.#started || this.#runSeq !== seq) return;

		const cpuOrder = ['k10temp', 'coretemp', 'zenpower', 'cpu_thermal', 'acpitz', 'thinkpad'];
		const gpuOrder = ['amdgpu', 'i915', 'xe', 'nouveau', 'nvidia'];
		const fanOrder = ['thinkpad', 'asus-ec-sensors', 'dell_smm', 'dell_ddv', 'applesmc', 'cros_ec'];

		const cpuCandidates: Array<{ prio: number; base: string; files: Set<string> }> = [];
		const gpuCandidates: Array<{ prio: number; base: string; files: Set<string> }> = [];
		const fanCandidates: Array<{ prio: number; path: string }> = [];

		for (const ent of entries) {
			if (!ent.name) continue;
			const cp = cpuOrder.indexOf(ent.name);
			if (cp >= 0) cpuCandidates.push({ prio: cp, base: ent.base, files: ent.files });
			const gp = gpuOrder.indexOf(ent.name);
			if (gp >= 0) gpuCandidates.push({ prio: gp, base: ent.base, files: ent.files });

			if (ent.files.has('fan1_input')) {
				const fp = fanOrder.indexOf(ent.name);
				fanCandidates.push({
					prio: fp >= 0 ? fp : fanOrder.length + 1,
					path: `${ent.base}/fan1_input`
				});
			}
		}

		cpuCandidates.sort((a, b) => a.prio - b.prio);
		for (const c of cpuCandidates) {
			// Prefer Tctl / Tdie / Package id 0 label when present, else temp1_input
			let bestTemp: string | null = null;
			for (let idx = 1; idx <= 4; idx++) {
				if (!c.files.has(`temp${idx}_input`)) continue;
				const inputPath = `${c.base}/temp${idx}_input`;
				if (!bestTemp) bestTemp = inputPath;
				if (!c.files.has(`temp${idx}_label`)) continue;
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
			if (g.files.has('temp1_input')) {
				this.#gpuTempPath = `${g.base}/temp1_input`;
				break;
			}
		}

		fanCandidates.sort((a, b) => a.prio - b.prio);
		this.#fanRpmPath = fanCandidates[0]?.path ?? null;
		this.#hwmonDiscovered = true;
	}

	async #refreshTelemetry(seq = this.#runSeq): Promise<void> {
		if (!this.#started || this.#runSeq !== seq) return;
		await this.#discoverHwmonPaths(seq);
		if (!this.#started || this.#runSeq !== seq) return;

		const [cpuRaw, gpuRaw, fanRaw] = await Promise.all([
			this.#cpuTempPath ? readFileTextAsync(this.#cpuTempPath, this.#signal) : Promise.resolve(null),
			this.#gpuTempPath ? readFileTextAsync(this.#gpuTempPath, this.#signal) : Promise.resolve(null),
			this.#fanRpmPath ? readFileTextAsync(this.#fanRpmPath, this.#signal) : Promise.resolve(null)
		]);
		if (!this.#started || this.#runSeq !== seq) return;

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

		if (!sensorsEqual(this.telemetry, sensors)) {
			this.telemetry = sensors;
		}
	}

	/* ---------- UPower D-Bus + Sysfs Keyboard Backlight ---------- */

	async #initKeyboardBacklight(seq = this.#runSeq): Promise<void> {
		// 1. Prefer UPower KbdBacklight D-Bus (handles permissions via PolicyKit / UPower daemon)
		const client = createDbusClient(KBD_BACKLIGHT_TARGET, KBD_BACKLIGHT_SCHEMA);
		try {
			const callSig = withTimeoutSignal(this.#signal, 2500);
			const [maxVal, curVal] = await Promise.all([
				call<number>(KBD_BACKLIGHT_TARGET, 'GetMaxBrightness', undefined, undefined, callSig),
				call<number>(KBD_BACKLIGHT_TARGET, 'GetBrightness', undefined, undefined, callSig)
			]);
			if (!this.#started || this.#runSeq !== seq) {
				client.dispose();
				return;
			}
			const maxNum = Number(maxVal);
			if (Number.isFinite(maxNum) && maxNum > 0) {
				if (this.#kbdClient) {
					this.#kbdClient.dispose();
				}
				this.#kbdClient = client;
				this.#kbdUsingDbus = true;
				this.#kbdMax = Math.round(maxNum);
				this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curVal) || 0)));
				this.#kbdSupported = true;

				client.watchSignal('BrightnessChanged', (val) => {
					if (!this.#started || this.#runSeq !== seq) return;
					const n = Number(val);
					if (Number.isFinite(n)) this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				});
				client.watchSignal('BrightnessChangedWithSource', (val) => {
					if (!this.#started || this.#runSeq !== seq) return;
					const n = Number(val);
					if (Number.isFinite(n)) this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(n)));
				});
				// Also attach udev `leds` watcher so direct kernel/EC/asus-nb-wmi hotkey changes update immediately
				void this.#discoverKbdSysfsPath(seq);
				this.#watchKbdLedUdev(seq);
				return;
			}
		} catch {
			// UPower KbdBacklight unavailable — fall through to sysfs discovery
		}
		client.dispose();

		if (!this.#started || this.#runSeq !== seq) return;

		// 2. Fallback: generic `/sys/class/leds/*kbd_backlight*`
		const leds = (await listDirNamesAsync('/sys/class/leds', this.#signal)).filter((n) =>
			n.toLowerCase().includes('kbd_backlight')
		);
		if (!this.#started || this.#runSeq !== seq) return;

		for (const led of leds) {
			const base = `/sys/class/leds/${led}`;
			const brightnessPath = `${base}/brightness`;
			const maxPath = `${base}/max_brightness`;

			const [maxRaw, curRaw] = await Promise.all([
				readFileTextAsync(maxPath, this.#signal),
				readFileTextAsync(brightnessPath, this.#signal)
			]);
			if (!this.#started || this.#runSeq !== seq) return;
			if (maxRaw === null || curRaw === null) continue;

			const maxNum = Number(maxRaw.trim());
			if (Number.isFinite(maxNum) && maxNum > 0) {
				this.#kbdLedName = led;
				this.#kbdSysfsBrightnessPath = brightnessPath;
				this.#kbdUsingDbus = false;
				this.#kbdMax = Math.round(maxNum);
				this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curRaw.trim()) || 0)));
				this.#kbdSupported = true;
				this.#watchKbdLedUdev(seq);
				return;
			}
		}
	}

	async #discoverKbdSysfsPath(seq = this.#runSeq): Promise<void> {
		if (this.#kbdSysfsBrightnessPath || !this.#started || this.#runSeq !== seq) return;
		const leds = (await listDirNamesAsync('/sys/class/leds', this.#signal)).filter((n) =>
			n.toLowerCase().includes('kbd_backlight')
		);
		if (!this.#started || this.#runSeq !== seq) return;

		for (const led of leds) {
			const attrs = await listDirNamesAsync(`/sys/class/leds/${led}`, this.#signal);
			if (!this.#started || this.#runSeq !== seq) return;
			if (attrs.includes('brightness')) {
				this.#kbdLedName = led;
				this.#kbdSysfsBrightnessPath = `/sys/class/leds/${led}/brightness`;
				return;
			}
		}
	}

	#watchKbdLedUdev(seq = this.#runSeq): void {
		if (!this.#started || this.#runSeq !== seq || this.#kbdUdevUnsub) return;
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
			void this.#refreshKeyboardBacklight(seq);
		});
	}

	async #refreshKeyboardBacklight(seq = this.#runSeq): Promise<void> {
		if (!this.#kbdSupported || !this.#started || this.#runSeq !== seq) return;
		if (this.#kbdUsingDbus && this.#kbdClient) {
			try {
				const curVal = await call<number>(
					KBD_BACKLIGHT_TARGET,
					'GetBrightness',
					undefined,
					undefined,
					withTimeoutSignal(this.#signal, 2500)
				);
				if (this.#started && this.#runSeq === seq && Number.isFinite(Number(curVal))) {
					this.#kbdLevel = Math.max(0, Math.min(this.#kbdMax, Math.round(Number(curVal))));
				}
			} catch {
				// ignore
			}
			return;
		}
		if (this.#kbdSysfsBrightnessPath) {
			const raw = await readFileTextAsync(this.#kbdSysfsBrightnessPath, this.#signal);
			if (this.#started && this.#runSeq === seq && raw !== null) {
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
		try {
			await instance.start();
		} catch (err) {
			instance.stop();
			throw err;
		}
		ctx.provide<HardwareContract>('hardware', instance);
		return () => instance.stop();
	}
};

export default standardLinuxModule;
