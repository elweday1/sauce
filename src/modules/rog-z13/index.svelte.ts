/**
 * ASUS ROG Flow Z13 (`z13ctl`) Hardware Capability Provider (`src/providers/hardware/rog-z13.svelte.ts`).
 *
 * Composes {@link StandardLinuxHardwareProvider} (native D-Bus power profiles, keyboard backlight,
 * sysfs charge threshold) and enriches it with declarative ROG Flow Z13 telemetry & controls:
 * - Telemetry: APU Temp (°C), Package Power / TDP (W), CPU / GPU Fan RPM.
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
import type { SessionContract } from '#modules/logind-idle/types';
import { execAsync, SignalScope } from '#gtk';
import { findProgramInPathSync, readTextFileSync } from '#host/env';
import { HOST_API_VERSION, type ModuleBehavior, type ModuleContext } from '#host';
import { StandardLinuxHardwareProvider } from './standard-base.svelte.ts';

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

function parseZ13Status(text: string): ParsedZ13Status {
	const apuMatch = text.match(/APU:\s*(\d+(?:\.\d+)?)\s*°?C/i);
	const pkgMatch = text.match(/(?:Package(?:\s+Power)?|PPT|Power\s+Draw):\s*(\d+(?:\.\d+)?)\s*W/i);
	const tdpMatch = text.match(/TDP:\s*(\d+)W\s*\(PL1\)\s*\/\s*(\d+)W\s*\(PL2\)/i);
	const cpuFanMatch = text.match(/CPU\s*Fan:\s*(\d+)\s*RPM/i);
	const gpuFanMatch = text.match(/GPU\s*Fan:\s*(\d+)\s*RPM/i);
	const fansMatch = text.match(/Fans?:\s*(\d+)\s*RPM(?:,\s*mode:\s*([^\n]+))?/i);
	const profMatch = text.match(/Profile:\s*([a-zA-Z0-9._-]+)/i);
	const limMatch = text.match(/limit:\s*(\d+)%/i);

	return {
		apuTempC: apuMatch ? Math.round(Number(apuMatch[1])) : null,
		packagePowerW: pkgMatch ? +Number(pkgMatch[1]).toFixed(1) : null,
		tdpPl1W: tdpMatch ? Number(tdpMatch[1]) : null,
		tdpPl2W: tdpMatch ? Number(tdpMatch[2]) : null,
		fanRpm: fansMatch ? Number(fansMatch[1]) : null,
		cpuFanRpm: cpuFanMatch ? Number(cpuFanMatch[1]) : null,
		gpuFanRpm: gpuFanMatch ? Number(gpuFanMatch[1]) : null,
		fanMode: fansMatch?.[2]?.trim() ?? '',
		profile: profMatch ? normalizeZ13Profile(profMatch[1]) : '',
		batteryLimit: limMatch ? Number(limMatch[1]) : null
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
	#scope = new SignalScope();
	#started = false;
	#refreshInFlight: Promise<void> | null = null;
	#busy = $state<boolean>(false);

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
				return self.#base.powerProfiles?.active ?? (self.#z13Profile === 'quiet' ? 'power-saver' : self.#z13Profile);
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
				// Optimistic immediate update: switch base reactive profile + fire OSD on frame 0 (<1ms),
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

		return sensors;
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
				onChange: (val: string) => self.#setZ13Profile(toZ13ProfileArg(val))
			},
			{
				kind: 'toggle',
				id: 'z13-charge-limit',
				label: 'Battery Health Limit (80%)',
				description: 'Cap charge at 80% to preserve battery lifespan',
				icon: 'battery_saver',
				value: this.#batteryLimit <= 85,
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
		this.#ctx.scope.add(() => this.stop());

		await this.#base.start();
		if (!this.#started) return;

		if (this.#base.chargeLimit) {
			this.#batteryLimit = this.#base.chargeLimit.threshold;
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
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#scope.dispose();
		this.#base.stop();
	}

	async refresh(): Promise<void> {
		if (!this.#started || this.#isSessionPaused()) return;
		await this.#refreshAll(true);
	}

	#refreshAll(includeArmoury: boolean): Promise<void> {
		if (this.#refreshInFlight) return this.#refreshInFlight;
		this.#refreshInFlight = (async () => {
			try {
				await Promise.all([
					this.#base.refresh(),
					this.#refreshStatusOnly(),
					includeArmoury ? this.#refreshArmouryFlags() : Promise.resolve()
				]);
			} finally {
				this.#refreshInFlight = null;
			}
		})();
		return this.#refreshInFlight;
	}

	async #refreshStatusOnly(): Promise<void> {
		if (!this.#started) return;
		try {
			const out = await execAsync(['z13ctl', 'status']);
			if (!this.#started) return;
			const parsed = parseZ13Status(out);
			this.#apuTempC = parsed.apuTempC;
			this.#packagePowerW = parsed.packagePowerW;
			this.#tdpPl1W = parsed.tdpPl1W;
			this.#tdpPl2W = parsed.tdpPl2W;
			this.#fanRpm = parsed.fanRpm;
			this.#cpuFanRpm = parsed.cpuFanRpm;
			this.#gpuFanRpm = parsed.gpuFanRpm;
			if (parsed.profile) {
				this.#z13Profile = parsed.profile;
			}
			if (parsed.batteryLimit !== null) {
				this.#batteryLimit = parsed.batteryLimit;
			}
		} catch {
			// transient z13ctl failure — keep last known readings
		}
	}

	async #refreshArmouryFlags(): Promise<void> {
		if (!this.#started) return;
		const [bootRaw, odRaw] = await Promise.all([
			execAsync(['z13ctl', 'bootsound', '--get']).catch(() => ''),
			execAsync(['z13ctl', 'paneloverdrive', '--get']).catch(() => '')
		]);
		if (!this.#started) return;
		const bootVal = parseBinaryFlagOutput(bootRaw);
		if (bootVal !== null) this.#bootSound = bootVal;
		const odVal = parseBinaryFlagOutput(odRaw);
		if (odVal !== null) this.#panelOverdrive = odVal;
	}

	async #setZ13Profile(profile: Z13Profile): Promise<void> {
		if (!this.#started) return;
		const prev = this.#z13Profile;
		this.#z13Profile = profile;
		this.#busy = true;
		try {
			await execAsync(['z13ctl', 'profile', '--set', profile]);
			void this.#refreshStatusOnly();
		} catch {
			if (this.#z13Profile === profile) {
				this.#z13Profile = prev;
			}
		} finally {
			this.#busy = false;
		}
	}

	async #setBatteryLimit(limit: 80 | 100): Promise<void> {
		if (!this.#started || this.#busy) return;
		this.#busy = true;
		const prev = this.#batteryLimit;
		this.#batteryLimit = limit;
		try {
			await execAsync(['z13ctl', 'batterylimit', '--set', String(limit)]);
			await this.#refreshStatusOnly();
		} catch {
			this.#batteryLimit = prev;
		} finally {
			this.#busy = false;
		}
	}

	async #setArmouryFlag(cmd: 'bootsound' | 'paneloverdrive', enabled: boolean): Promise<void> {
		if (!this.#started || this.#busy) return;
		this.#busy = true;
		const prevBoot = this.#bootSound;
		const prevOd = this.#panelOverdrive;
		if (cmd === 'bootsound') this.#bootSound = enabled;
		else this.#panelOverdrive = enabled;
		try {
			await execAsync(['z13ctl', cmd, '--set', enabled ? '1' : '0']);
			await this.#refreshArmouryFlags();
		} catch {
			if (cmd === 'bootsound') this.#bootSound = prevBoot;
			else this.#panelOverdrive = prevOd;
		} finally {
			this.#busy = false;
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
		await instance.start();
		return () => {
			if (activeRogZ13Instance === instance) activeRogZ13Instance = null;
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
				const target: PowerProfileId =
					norm === 'quiet' ? 'power-saver' : norm === 'performance' ? 'performance' : 'balanced';
				// Fire optimistically without awaiting z13ctl so IPC returns in <1ms
				void pp.set(target);
				return { active: pp.active, target };
			},
			cycleProfile() {
				const pp = activeRogZ13Instance?.powerProfiles;
				if (!pp) throw new Error('rog-z13 hardware provider not active');
				const list = pp.available.length > 0 ? pp.available : (['power-saver', 'balanced', 'performance'] as PowerProfileId[]);
				const curIdx = list.indexOf(pp.active);
				const next = list[(curIdx + 1) % list.length];
				void pp.set(next);
				return { active: pp.active, next };
			}
		};
	}
};

export default rogZ13Module;
