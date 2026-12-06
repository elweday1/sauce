/**
 * ASUS ROG Flow Z13 (`z13ctl`) Hardware Capability Provider (`src/modules/rog-z13/index.svelte.ts`).
 *
 * Composes {@link StandardLinuxHardwareProvider} (native D-Bus power profiles, keyboard backlight,
 * sysfs charge threshold) and enriches it with declarative ROG Flow Z13 telemetry & controls:
 * - Telemetry: APU Temp (°C), Package Power / TDP (W), CPU / GPU Fan RPM (with hwmon fallback).
 * - Controls: Power Profile segmented control, Charge Limit 80% <-> 100% toggle,
 *   plus Boot POST Sound and Panel Overdrive toggles when reported by `asus-armoury`.
 * - Session-aware power hygiene: refreshes lazily and pauses completely when
 *   the `'session'` provider reports `locked || dpmsOff || suspended`.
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
	PowerProfileId
} from './types.ts';
import type { SessionContract } from './deps.types.ts';
import { exec } from '#sys/process';
import { findProgramInPathSync, readTextFileSync } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { StandardLinuxHardwareProvider } from './standard-base.svelte.ts';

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

async function execAsync(argv: readonly string[]): Promise<string> {
	const res = await exec(argv);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

type Z13Profile = 'quiet' | 'balanced' | 'performance';

interface ParsedZ13Status {
	apuTempC: number | null;
	packagePowerW: number | null;
	tdpPl1W: number | null;
	tdpPl2W: number | null;
	fanRpm: number | null;
	cpuFanRpm: number | null;
	gpuFanRpm: number | null;
	fanMode: string;
	profile: Z13Profile | '';
	batteryLimit: number | null;
}

function normalizeZ13Profile(raw: string): Z13Profile | '' {
	const low = raw.trim().toLowerCase();
	if (low === 'quiet' || low === 'silent' || low === 'low-power' || low === 'power-saver') {
		return 'quiet';
	}
	if (low === 'balanced') return 'balanced';
	if (low === 'performance' || low === 'turbo') return 'performance';
	return '';
}

function toZ13ProfileArg(profile: PowerProfileId): Z13Profile {
	const norm = normalizeZ13Profile(profile);
	return norm || 'balanced';
}

function toPowerProfileId(profile: Z13Profile): PowerProfileId {
	return profile === 'quiet' ? 'power-saver' : profile;
}

function toFiniteInt(raw: string | undefined, min = 0, max = Number.MAX_SAFE_INTEGER): number | null {
	if (!raw) return null;
	const n = Math.round(Number(raw));
	return Number.isFinite(n) && n >= min && n <= max ? n : null;
}

function parseZ13Status(text: string): ParsedZ13Status {
	const apuMatch = text.match(/APU:\s*(\d+(?:\.\d+)?)\s*°?C/i);
	const pkgMatch = text.match(/(?:Package(?:\s+Power)?|PPT|Power\s+Draw):\s*(\d+(?:\.\d+)?)\s*W/i);
	const tdpMatch = text.match(/TDP:\s*(\d+)\s*W\s*\(PL1\)\s*\/\s*(\d+)\s*W\s*\(PL2\)/i);
	const cpuFanMatch = text.match(/CPU\s*Fan:\s*(\d+)\s*RPM/i);
	const gpuFanMatch = text.match(/GPU\s*Fan:\s*(\d+)\s*RPM/i);
	const fansMatch = text.match(/Fans?:\s*(\d+)\s*RPM(?:,\s*mode:\s*([^\n]+))?/i);
	const profMatch = text.match(/Profile:\s*([a-zA-Z0-9._-]+)/i);
	const limMatch = text.match(/limit:\s*(\d+)%/i);

	const rawPkg = pkgMatch ? Number(pkgMatch[1]) : NaN;
	const packagePowerW = Number.isFinite(rawPkg) && rawPkg >= 0 ? +rawPkg.toFixed(1) : null;

	return {
		apuTempC: toFiniteInt(apuMatch?.[1], 0, 200),
		packagePowerW,
		tdpPl1W: toFiniteInt(tdpMatch?.[1], 0, 500),
		tdpPl2W: toFiniteInt(tdpMatch?.[2], 0, 500),
		fanRpm: toFiniteInt(fansMatch?.[1], 0, 25000),
		cpuFanRpm: toFiniteInt(cpuFanMatch?.[1], 0, 25000),
		gpuFanRpm: toFiniteInt(gpuFanMatch?.[1], 0, 25000),
		fanMode: fansMatch?.[2]?.trim() ?? '',
		profile: profMatch ? normalizeZ13Profile(profMatch[1]) : '',
		batteryLimit: toFiniteInt(limMatch?.[1], 0, 100)
	};
}

function parseBinaryFlagOutput(raw: string): boolean | null {
	const trimmed = raw.trim().toLowerCase();
	if (!trimmed) return null;
	if (trimmed === '1' || trimmed === 'true' || trimmed === 'on' || trimmed === 'enabled') return true;
	if (trimmed === '0' || trimmed === 'false' || trimmed === 'off' || trimmed === 'disabled') return false;
	const numMatch = trimmed.match(/\b([01])\b/);
	if (numMatch) return numMatch[1] === '1';
	return null;
}

class RogZ13HardwareProvider implements HardwareContract {
	readonly id = 'rog-z13';
	readonly apiVersion = HOST_API_VERSION;

	#ctx: ModuleContext;
	#base: StandardLinuxHardwareProvider;
	#scope = new DisposerBag();
	#started = false;
	#runSeq = 0;
	#profileSeq = 0;
	#profileMutationGen = 0;
	#limitSeq = 0;
	#limitMutationGen = 0;
	#armourySeq = 0;
	#armouryMutationGen = 0;
	#refreshInFlight: Promise<void> | null = null;
	#pendingOps = $state<number>(0);

	// Z13-specific reactive status
	#apuTempC = $state<number | null>(null);
	#packagePowerW = $state<number | null>(null);
	#tdpPl1W = $state<number | null>(null);
	#tdpPl2W = $state<number | null>(null);
	#fanRpm = $state<number | null>(null);
	#cpuFanRpm = $state<number | null>(null);
	#gpuFanRpm = $state<number | null>(null);
	#z13Profile = $state<Z13Profile>('balanced');
	#batteryLimit = $state<number>(100);
	#bootSound = $state<boolean | null>(null);
	#panelOverdrive = $state<boolean | null>(null);

	readonly #chargeLimitFacet: HardwareChargeLimitFacet;
	readonly #powerProfilesWrapper: HardwarePowerProfilesFacet;

	get #busy(): boolean {
		return this.#pendingOps > 0;
	}

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#base = new StandardLinuxHardwareProvider(ctx, 'rog-z13');

		const self = this;

		this.#chargeLimitFacet = {
			get supported(): boolean {
				return true;
			},
			get enabled(): boolean {
				return self.#batteryLimit < 100;
			},
			get threshold(): number {
				return self.#batteryLimit;
			},
			get availableThresholds(): number[] {
				return [80, 100];
			},
			async set(enabled: boolean, threshold?: number): Promise<void> {
				const target = enabled ? ((threshold ?? 80) <= 85 ? 80 : 100) : 100;
				await self.#setBatteryLimit(target);
			}
		};

		this.#powerProfilesWrapper = {
			get active(): PowerProfileId {
				return self.#base.powerProfiles?.active ?? toPowerProfileId(self.#z13Profile);
			},
			get available(): PowerProfileId[] {
				return self.#base.powerProfiles?.available ?? ['power-saver', 'balanced', 'performance'];
			},
			get performanceDegraded(): string | null {
				return self.#base.powerProfiles?.performanceDegraded ?? null;
			},
			get activeHolds() {
				return self.#base.powerProfiles?.activeHolds ?? [];
			},
			async set(profile: PowerProfileId): Promise<void> {
				// Optimistic immediate update: switch base reactive profile + Z13 profile on frame 0,
				// then apply z13ctl & UPower D-Bus concurrently in the background.
				const baseTask = self.#base.powerProfiles
					? self.#base.powerProfiles.set(profile).catch(() => {})
					: Promise.resolve();
				const z13Task = self.#setZ13Profile(toZ13ProfileArg(profile));
				await Promise.all([baseTask, z13Task]);
			}
		};
	}

	get deviceName(): string {
		return this.#base.deviceName || 'ASUS ROG Flow Z13';
	}

	get powerProfiles(): HardwarePowerProfilesFacet {
		return this.#powerProfilesWrapper;
	}

	get chargeLimit(): HardwareChargeLimitFacet {
		return this.#chargeLimitFacet;
	}

	get keyboardBacklight(): HardwareKeyboardBacklightFacet | undefined {
		return this.#base.keyboardBacklight;
	}

	get telemetry(): HardwareSensor[] {
		const sensors: HardwareSensor[] = [];

		if (this.#apuTempC !== null) {
			const severity: HardwareSeverity =
				this.#apuTempC >= 90 ? 'danger' : this.#apuTempC >= 78 ? 'warn' : 'normal';
			sensors.push({
				id: 'apu-temp',
				label: 'APU',
				value: this.#apuTempC,
				unit: '°C',
				icon: 'thermostat',
				severity
			});
		}

		if (this.#packagePowerW !== null) {
			sensors.push({
				id: 'package-power',
				label: 'Package',
				value: this.#packagePowerW,
				unit: 'W',
				icon: 'bolt',
				severity: 'normal'
			});
		} else if (this.#tdpPl1W !== null) {
			sensors.push({
				id: 'package-power',
				label: 'TDP',
				value: this.#tdpPl2W !== null ? `${this.#tdpPl1W}/${this.#tdpPl2W}` : this.#tdpPl1W,
				unit: 'W',
				icon: 'bolt',
				severity: 'normal'
			});
		}

		if (this.#cpuFanRpm !== null) {
			sensors.push({
				id: 'cpu-fan-rpm',
				label: 'CPU Fan',
				value: this.#cpuFanRpm,
				unit: 'RPM',
				icon: 'mode_fan',
				severity: this.#cpuFanRpm >= 5500 ? 'warn' : 'normal'
			});
		}
		if (this.#gpuFanRpm !== null) {
			sensors.push({
				id: 'gpu-fan-rpm',
				label: 'GPU Fan',
				value: this.#gpuFanRpm,
				unit: 'RPM',
				icon: 'mode_fan',
				severity: this.#gpuFanRpm >= 5500 ? 'warn' : 'normal'
			});
		}
		if (this.#cpuFanRpm === null && this.#gpuFanRpm === null && this.#fanRpm !== null) {
			sensors.push({
				id: 'fan-rpm',
				label: 'Fans',
				value: this.#fanRpm,
				unit: 'RPM',
				icon: 'mode_fan',
				severity: this.#fanRpm >= 5500 ? 'warn' : 'normal'
			});
		}

		return sensors.length > 0 ? sensors : this.#base.telemetry;
	}

	get controls(): HardwareControl[] {
		const self = this;
		const items: HardwareControl[] = [
			{
				kind: 'segmented',
				id: 'z13-power-profile',
				label: 'Performance Profile',
				description: 'ASUS thermal & TDP target',
				icon: 'speed',
				value: this.#z13Profile,
				disabled: this.#busy,
				options: [
					{ value: 'quiet', label: 'Quiet', icon: 'eco' },
					{ value: 'balanced', label: 'Balanced', icon: 'balance' },
					{ value: 'performance', label: 'Performance', icon: 'bolt' }
				],
				onChange: (val: string) => self.#powerProfilesWrapper.set(toPowerProfileId(toZ13ProfileArg(val)))
			},
			{
				kind: 'toggle',
				id: 'z13-charge-limit',
				label: 'Battery Health Limit (80%)',
				description: 'Cap charge at 80% to preserve battery lifespan',
				icon: 'battery_saver',
				value: this.#batteryLimit < 100,
				disabled: this.#busy,
				onChange: (enabled: boolean) => self.#setBatteryLimit(enabled ? 80 : 100)
			}
		];

		if (this.#bootSound !== null) {
			items.push({
				kind: 'toggle',
				id: 'z13-boot-sound',
				label: 'Boot POST Sound',
				description: 'Audible firmware startup chime',
				icon: 'volume_up',
				value: this.#bootSound,
				disabled: this.#busy,
				onChange: (enabled: boolean) => self.#setArmouryFlag('bootsound', enabled)
			});
		}

		if (this.#panelOverdrive !== null) {
			items.push({
				kind: 'toggle',
				id: 'z13-panel-overdrive',
				label: 'Panel Overdrive',
				description: 'Faster display pixel response times',
				icon: 'monitor',
				value: this.#panelOverdrive,
				disabled: this.#busy,
				onChange: (enabled: boolean) => self.#setArmouryFlag('paneloverdrive', enabled)
			});
		}

		return items;
	}

	#isSessionPaused(): boolean {
		const session = this.#ctx.useOptional<SessionContract>('session');
		if (!session) return false;
		return Boolean(session.locked || session.dpmsOff || session.suspended);
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;
		this.#ctx.scope.add(() => this.stop());

		try {
			await this.#base.start();
		} catch (err) {
			this.stop();
			throw err;
		}
		if (!this.#started || this.#runSeq !== seq) return;

		if (this.#base.chargeLimit) {
			this.#batteryLimit = this.#base.chargeLimit.threshold;
		}
		if (this.#base.powerProfiles) {
			this.#z13Profile = toZ13ProfileArg(this.#base.powerProfiles.active);
		}

		// Hook optional session lifecycle so we refresh immediately on resume from sleep
		const session = this.#ctx.useOptional<SessionContract>('session');
		if (session?.onResume) {
			const unsub = session.onResume(() => {
				if (this.#started && !this.#isSessionPaused()) {
					void this.refresh();
				}
			});
			this.#scope.add(unsub);
		}

		// Initial lazy hydration in background (skipped if already locked/DPMS off).
		// Zero background polling when idle: refreshed on-demand when Battery/Hardware panel opens
		// and on resume from sleep (matching e985075 zero-idle-subprocess behavior).
		if (!this.#isSessionPaused()) {
			void this.#refreshAll(true);
		}
		this.#installHardwareEventBridge();
	}

	#installHardwareEventBridge(): void {
		const ctx = this.#ctx;
		if (!ctx.register || !ctx.on) return;

		const emitProfiles = ctx.register('hardware:power-profiles', {
			id: 'rog-z13-power-profiles',
			retain: true,
			singleton: true
		});
		const emitTelemetry = ctx.register('hardware:telemetry', {
			id: 'rog-z13-telemetry',
			retain: true
		});
		const emitControls = ctx.register('hardware:controls', {
			id: 'rog-z13-controls',
			retain: true
		});

		const emitCharge = ctx.register('hardware:charge-limit', {
			id: 'rog-z13-charge-limit',
			retain: true,
			singleton: true
		});

		const ppHandle = emitProfiles({
			deviceName: this.deviceName,
			available: this.powerProfiles?.available ?? [],
			active: this.powerProfiles?.active ?? 'balanced',
			performanceDegraded: this.powerProfiles?.performanceDegraded ?? null,
			activeHolds: this.powerProfiles?.activeHolds ?? []
		});
		const telHandle = emitTelemetry({ source: 'rog-z13', sensors: this.telemetry });
		const ctrlHandle = emitControls({ source: 'rog-z13', controls: this.controls });
		const clHandle = emitCharge({
			supported: Boolean(this.chargeLimit?.supported),
			enabled: Boolean(this.chargeLimit?.enabled),
			threshold: this.chargeLimit?.threshold ?? 100,
			availableThresholds: this.chargeLimit?.availableThresholds ?? []
		});

		const stopEffects = $effect.root(() => {
			$effect(() => {
				ppHandle.emit({
					deviceName: this.deviceName,
					available: this.powerProfiles?.available ?? [],
					active: this.powerProfiles?.active ?? 'balanced',
					performanceDegraded: this.powerProfiles?.performanceDegraded ?? null,
					activeHolds: this.powerProfiles?.activeHolds ?? []
				});
			});
			$effect(() => {
				telHandle.emit({ source: 'rog-z13', sensors: this.telemetry });
			});
			$effect(() => {
				ctrlHandle.emit({ source: 'rog-z13', controls: this.controls });
			});
			$effect(() => {
				clHandle.emit({
					supported: Boolean(this.chargeLimit?.supported),
					enabled: Boolean(this.chargeLimit?.enabled),
					threshold: this.chargeLimit?.threshold ?? 100,
					availableThresholds: this.chargeLimit?.availableThresholds ?? []
				});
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
					void this.powerProfiles.set(p.profile).catch(() => {});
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
				void this.refresh?.().catch(() => {});
			})
		);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;
		this.#refreshInFlight = null;
		this.#pendingOps = 0;
		this.#scope.dispose();
		this.#base.stop();
	}

	async refresh(): Promise<void> {
		if (!this.#started || this.#isSessionPaused()) return;
		await this.#refreshAll(true);
	}

	#refreshAll(includeArmoury: boolean): Promise<void> {
		if (this.#refreshInFlight) return this.#refreshInFlight;
		const runSeq = this.#runSeq;
		let promise!: Promise<void>;
		promise = (async () => {
			try {
				await Promise.all([
					this.#base.refresh(),
					this.#refreshStatusOnly(),
					includeArmoury ? this.#refreshArmouryFlags() : Promise.resolve()
				]);
			} finally {
				if (this.#refreshInFlight === promise && this.#runSeq === runSeq) {
					this.#refreshInFlight = null;
				}
			}
		})();
		this.#refreshInFlight = promise;
		return promise;
	}

	async #refreshStatusOnly(): Promise<void> {
		if (!this.#started) return;
		const runSeq = this.#runSeq;
		const profileGen = this.#profileMutationGen;
		const limitGen = this.#limitMutationGen;
		try {
			const out = await execAsync(['z13ctl', 'status']);
			if (!this.#started || this.#runSeq !== runSeq) return;
			const parsed = parseZ13Status(out);
			this.#apuTempC = parsed.apuTempC;
			this.#packagePowerW = parsed.packagePowerW;
			this.#tdpPl1W = parsed.tdpPl1W;
			this.#tdpPl2W = parsed.tdpPl2W;
			this.#fanRpm = parsed.fanRpm;
			this.#cpuFanRpm = parsed.cpuFanRpm;
			this.#gpuFanRpm = parsed.gpuFanRpm;
			if (parsed.profile && this.#profileMutationGen === profileGen) {
				this.#z13Profile = parsed.profile;
			}
			if (parsed.batteryLimit !== null && this.#limitMutationGen === limitGen) {
				this.#batteryLimit = parsed.batteryLimit;
			}
		} catch {
			// transient z13ctl failure — keep last known readings
		}
	}

	async #refreshArmouryFlags(): Promise<void> {
		if (!this.#started) return;
		const runSeq = this.#runSeq;
		const armouryGen = this.#armouryMutationGen;
		const [bootRaw, odRaw] = await Promise.all([
			execAsync(['z13ctl', 'bootsound', '--get']).catch(() => ''),
			execAsync(['z13ctl', 'paneloverdrive', '--get']).catch(() => '')
		]);
		if (!this.#started || this.#runSeq !== runSeq || this.#armouryMutationGen !== armouryGen) return;
		const bootVal = parseBinaryFlagOutput(bootRaw);
		if (bootVal !== null) this.#bootSound = bootVal;
		const odVal = parseBinaryFlagOutput(odRaw);
		if (odVal !== null) this.#panelOverdrive = odVal;
	}

	async #setZ13Profile(profile: Z13Profile): Promise<void> {
		if (!this.#started) return;
		const runSeq = this.#runSeq;
		const mySeq = ++this.#profileSeq;
		this.#profileMutationGen++;
		const prev = this.#z13Profile;
		this.#z13Profile = profile;
		this.#pendingOps++;
		try {
			await execAsync(['z13ctl', 'profile', '--set', profile]);
			if (this.#started && this.#runSeq === runSeq && this.#profileSeq === mySeq) {
				await this.#refreshStatusOnly();
			}
		} catch {
			if (this.#started && this.#runSeq === runSeq && this.#profileSeq === mySeq) {
				this.#z13Profile = prev;
			}
		} finally {
			if (this.#runSeq === runSeq) {
				this.#pendingOps = Math.max(0, this.#pendingOps - 1);
			}
		}
	}

	async #setBatteryLimit(limit: 80 | 100): Promise<void> {
		if (!this.#started) return;
		const runSeq = this.#runSeq;
		const mySeq = ++this.#limitSeq;
		this.#limitMutationGen++;
		const prev = this.#batteryLimit;
		this.#batteryLimit = limit;
		this.#pendingOps++;
		try {
			try {
				await execAsync(['z13ctl', 'batterylimit', '--set', String(limit)]);
			} catch (err) {
				if (this.#base.chargeLimit?.supported) {
					await this.#base.chargeLimit.set(limit < 100, limit);
				} else {
					throw err;
				}
			}
			if (this.#started && this.#runSeq === runSeq && this.#limitSeq === mySeq) {
				await this.#refreshStatusOnly();
			}
		} catch {
			if (this.#started && this.#runSeq === runSeq && this.#limitSeq === mySeq) {
				this.#batteryLimit = prev;
			}
		} finally {
			if (this.#runSeq === runSeq) {
				this.#pendingOps = Math.max(0, this.#pendingOps - 1);
			}
		}
	}

	async #setArmouryFlag(cmd: 'bootsound' | 'paneloverdrive', enabled: boolean): Promise<void> {
		if (!this.#started) return;
		const runSeq = this.#runSeq;
		const mySeq = ++this.#armourySeq;
		this.#armouryMutationGen++;
		const prevBoot = this.#bootSound;
		const prevOd = this.#panelOverdrive;
		if (cmd === 'bootsound') this.#bootSound = enabled;
		else this.#panelOverdrive = enabled;
		this.#pendingOps++;
		try {
			await execAsync(['z13ctl', cmd, '--set', enabled ? '1' : '0']);
			if (this.#started && this.#runSeq === runSeq && this.#armourySeq === mySeq) {
				await this.#refreshArmouryFlags();
			}
		} catch {
			if (this.#started && this.#runSeq === runSeq) {
				if (cmd === 'bootsound') this.#bootSound = prevBoot;
				else this.#panelOverdrive = prevOd;
			}
		} finally {
			if (this.#runSeq === runSeq) {
				this.#pendingOps = Math.max(0, this.#pendingOps - 1);
			}
		}
	}
}

let activeRogZ13Instance: RogZ13HardwareProvider | null = null;

/** Headless module for ASUS ROG Flow Z13 hardware (`provides: 'hardware'`). */
export const rogZ13Module: ModuleBehavior = {
	probe(): boolean {
		if (!findProgramInPathSync('z13ctl')) return false;
		const product = readTextFileSync('/sys/class/dmi/id/product_name')?.trim() ?? '';
		if (product) {
			return /ROG.*Z13|GZ30[12]|ASUS/i.test(product);
		}
		// If DMI sysfs is unavailable (e.g. sandboxed container), z13ctl presence suffices
		return true;
	},

	async start(ctx: ModuleContext) {
		const instance = new RogZ13HardwareProvider(ctx);
		activeRogZ13Instance = instance;
		ctx.provide<HardwareContract>('hardware', instance);
		const clearActive = () => {
			if (activeRogZ13Instance === instance) activeRogZ13Instance = null;
		};
		ctx.scope.add(clearActive);
		try {
			await instance.start();
		} catch (err) {
			clearActive();
			instance.stop();
			throw err;
		}
		return () => {
			clearActive();
			instance.stop();
		};
	},

	ipc() {
		return {
			status() {
				const pp = activeRogZ13Instance?.powerProfiles;
				return {
					active: pp?.active ?? null,
					available: pp?.available ?? []
				};
			},
			setProfile(raw?: string) {
				const pp = activeRogZ13Instance?.powerProfiles;
				if (!pp) throw new Error('rog-z13 hardware provider not active');
				const norm = normalizeZ13Profile(String(raw ?? ''));
				if (!norm) {
					throw new Error(
						`Invalid power profile "${String(raw ?? '')}". Expected quiet, balanced, or performance.`
					);
				}
				const target: PowerProfileId = toPowerProfileId(norm);
				// Fire optimistically without awaiting z13ctl so IPC returns in <1ms
				void pp.set(target).catch(() => {});
				return { active: pp.active, target };
			},
			cycleProfile() {
				const pp = activeRogZ13Instance?.powerProfiles;
				if (!pp) throw new Error('rog-z13 hardware provider not active');
				const list =
					pp.available.length > 0
						? pp.available
						: (['power-saver', 'balanced', 'performance'] as PowerProfileId[]);
				const curIdx = list.indexOf(pp.active);
				const next = list[(curIdx + 1) % list.length];
				void pp.set(next).catch(() => {});
				return { active: pp.active, next };
			}
		};
	}
};

export default rogZ13Module;
