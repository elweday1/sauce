/**
 * Zero-subprocess-at-idle Battery, Peripheral UPower Devices & Power Profile service.
 *
 * - Main battery: reads `/sys/class/power_supply/BAT*` directly in-process.
 * - Peripheral batteries (Bluetooth headphones, keyboards, mice, styluses): queried over
 *   native `org.freedesktop.UPower` D-Bus with zero subprocess spawns.
 * - Hysteresis low/critical battery alerts (20% / 10% / 5%) + AC plug/unplug events via `shellHooks`.
 */

import { execAsync, getGI, poll, readFileText } from 'svelte-gjs';
import { osd } from './osd.svelte.ts';
import { toast } from './toast.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';

export type PowerProfileName = 'power-saver' | 'balanced' | 'performance';

export interface PeripheralBattery {
	objectPath: string;
	name: string;
	percentage: number;
	charging: boolean;
	icon: string;
	kind: string;
	mac?: string;
}

export interface BatteryDetails {
	present: boolean;
	percentage: number;
	status: string;
	charging: boolean;
	pluggedIn: boolean;
	powerWatts: number;
	voltageVolts: number | null;
	capacityWh: number | null;
	designWh: number | null;
	tempC: number | null;
	timeRemaining: string;
	estimatedClockTime: string;
	healthPercent: number | null;
	cycles: number | null;
	matIcon: string;
	powerProfile: PowerProfileName;
}

function getBatteryMaterialIcon(pct: number, charging: boolean, present: boolean): string {
	if (!present) return 'power';
	if (charging) return 'battery_charging_full';
	if (pct >= 95) return 'battery_full';
	if (pct >= 80) return 'battery_6_bar';
	if (pct >= 65) return 'battery_5_bar';
	if (pct >= 50) return 'battery_4_bar';
	if (pct >= 35) return 'battery_3_bar';
	if (pct >= 20) return 'battery_2_bar';
	if (pct >= 10) return 'battery_1_bar';
	return 'battery_0_bar';
}

function upowerTypeInfo(typeCode: number, model: string): { icon: string; kind: string } {
	const m = model.toLowerCase();
	if (typeCode === 5 || m.includes('mouse')) return { icon: 'mouse', kind: 'Mouse' };
	if (typeCode === 6 || m.includes('keyboard') || m.includes(' kb')) return { icon: 'keyboard', kind: 'Keyboard' };
	if (typeCode === 17 || typeCode === 18 || /xm[3-6]|wh-|head|airpods|buds|ear|sony|bose/.test(m)) {
		return { icon: 'headphones', kind: 'Audio' };
	}
	if (typeCode === 12 || /controller|gamepad|dualsense|xbox/.test(m)) {
		return { icon: 'sports_esports', kind: 'Controller' };
	}
	if (typeCode === 24 || typeCode === 25 || /stylus|pen|tablet/.test(m)) {
		return { icon: 'stylus', kind: 'Stylus' };
	}
	if (typeCode === 19 || /speaker/.test(m)) return { icon: 'speaker', kind: 'Speaker' };
	return { icon: 'devices_other', kind: 'Device' };
}

function formatHours(hours: number): string {
	if (!Number.isFinite(hours) || hours <= 0 || hours > 99) return '';
	const h = Math.floor(hours);
	const m = Math.round((hours - h) * 60);
	if (h === 0) return `${m}m`;
	return `${h}h ${m}m`;
}

function readSysfsBattery(): Omit<BatteryDetails, 'powerProfile'> {
	for (const name of ['BAT0', 'BAT1', 'BATT']) {
		const base = `/sys/class/power_supply/${name}`;
		const capRaw = readFileText(`${base}/capacity`);
		if (capRaw === null) continue;

		const percentage = Math.max(0, Math.min(100, Number(capRaw.trim()) || 0));
		const status = (readFileText(`${base}/status`) ?? 'Unknown').trim();
		const charging = status === 'Charging';
		const pluggedIn = status === 'Charging' || status === 'Full' || status === 'Not charging';

		const powerUw = Number((readFileText(`${base}/power_now`) ?? '0').trim()) || 0;
		const voltUv = Number((readFileText(`${base}/voltage_now`) ?? '0').trim()) || 0;
		const energyNow = Number((readFileText(`${base}/energy_now`) ?? '0').trim()) || 0;
		const energyFull = Number((readFileText(`${base}/energy_full`) ?? '0').trim()) || 0;
		const energyDesign = Number((readFileText(`${base}/energy_full_design`) ?? '0').trim()) || 0;
		const cyclesRaw = readFileText(`${base}/cycle_count`);
		const tempRaw = readFileText(`${base}/temp`);

		const powerWatts = +(powerUw / 1_000_000).toFixed(1);
		const voltageVolts = voltUv > 0 ? +(voltUv / 1_000_000).toFixed(2) : null;
		const capacityWh = energyFull > 0 ? +(energyFull / 1_000_000).toFixed(1) : null;
		const designWh = energyDesign > 0 ? +(energyDesign / 1_000_000).toFixed(1) : null;
		const tempNum = tempRaw !== null ? Number(tempRaw.trim()) : NaN;
		const tempC = Number.isFinite(tempNum) && tempNum > 0 ? +(tempNum / 10).toFixed(1) : null;

		let timeRemaining = '';
		let estimatedClockTime = '';
		if (powerUw > 100_000) {
			let hrs = 0;
			let kind: 'full' | 'empty' | null = null;
			if (charging && energyFull > energyNow) {
				hrs = (energyFull - energyNow) / powerUw;
				kind = 'full';
				timeRemaining = `${formatHours(hrs)} to full`;
			} else if (!charging && energyNow > 0) {
				hrs = energyNow / powerUw;
				kind = 'empty';
				timeRemaining = `${formatHours(hrs)} left`;
			}
			if (kind && Number.isFinite(hrs) && hrs > 0 && hrs < 48) {
				const eta = new Date(Date.now() + hrs * 3600 * 1000);
				const hh = String(eta.getHours()).padStart(2, '0');
				const mm = String(eta.getMinutes()).padStart(2, '0');
				estimatedClockTime = kind === 'full' ? `Full at ${hh}:${mm}` : `Empty at ${hh}:${mm}`;
			}
		}

		const healthPercent =
			energyFull > 0 && energyDesign > 0
				? Math.min(100, Math.round((energyFull / energyDesign) * 100))
				: null;
		const cycles = cyclesRaw !== null ? Number(cyclesRaw.trim()) || null : null;

		return {
			present: true,
			percentage,
			status,
			charging,
			pluggedIn,
			powerWatts,
			voltageVolts,
			capacityWh,
			designWh,
			tempC,
			timeRemaining,
			estimatedClockTime,
			healthPercent,
			cycles,
			matIcon: getBatteryMaterialIcon(percentage, charging, true)
		};
	}

	return {
		present: false,
		percentage: 100,
		status: 'AC Power',
		charging: false,
		pluggedIn: true,
		powerWatts: 0,
		voltageVolts: null,
		capacityWh: null,
		designWh: null,
		tempC: null,
		timeRemaining: '',
		estimatedClockTime: '',
		healthPercent: null,
		cycles: null,
		matIcon: 'power'
	};
}

function queryUPowerPeripherals(): Promise<PeripheralBattery[]> {
	return new Promise((resolve) => {
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		const bus = Gio?.DBus?.system;
		if (!bus || !GLib?.Variant) {
			resolve([]);
			return;
		}
		try {
			bus.call(
				'org.freedesktop.UPower',
				'/org/freedesktop/UPower',
				'org.freedesktop.UPower',
				'EnumerateDevices',
				null,
				null,
				Gio.DBusCallFlags.NONE,
				2500,
				null,
				(_conn: any, res: any) => {
					try {
						const out = bus.call_finish(res);
						const paths = (out?.deepUnpack?.()?.[0] ?? []) as string[];
						const candidates = paths.filter(
							(p) =>
								!p.endsWith('/DisplayDevice') &&
								!/\/(line_power_|battery_BAT\d|battery_BATT)/.test(p)
						);
						if (candidates.length === 0) {
							resolve([]);
							return;
						}
						let pending = candidates.length;
						const results: PeripheralBattery[] = [];
						for (const objPath of candidates) {
							bus.call(
								'org.freedesktop.UPower',
								objPath,
								'org.freedesktop.DBus.Properties',
								'GetAll',
								new GLib.Variant('(s)', ['org.freedesktop.UPower.Device']),
								null,
								Gio.DBusCallFlags.NONE,
								2000,
								null,
								(_c2: any, r2: any) => {
									try {
										const propVar = bus.call_finish(r2);
										const raw = propVar?.deepUnpack?.()?.[0] as Record<string, any> | undefined;
										if (raw) {
											const unpack = (v: any) => (v && typeof v.deepUnpack === 'function' ? v.deepUnpack() : v);
											const isPresent = Boolean(unpack(raw.IsPresent) ?? true);
											const pct = Math.round(Number(unpack(raw.Percentage) ?? 0));
											const state = Number(unpack(raw.State) ?? 0);
											const typeCode = Number(unpack(raw.Type) ?? 0);
											const model = String(unpack(raw.Model) ?? '').trim();
											const nativePath = String(unpack(raw.NativePath) ?? '');
											if (isPresent && pct > 0 && typeCode !== 1 && model) {
												const macMatch = objPath.match(/dev_([0-9A-Fa-f]{2}(?:_[0-9A-Fa-f]{2}){5})/);
												const mac = macMatch ? macMatch[1].replace(/_/g, ':').toUpperCase() : undefined;
												const info = upowerTypeInfo(typeCode, model);
												results.push({
													objectPath: objPath,
													name: model,
													percentage: Math.max(0, Math.min(100, pct)),
													charging: state === 1,
													icon: info.icon,
													kind: info.kind,
													mac: mac || (nativePath.includes(':') ? nativePath.toUpperCase() : undefined)
												});
											}
										}
									} catch {
										// ignore unreadable device
									} finally {
										pending--;
										if (pending <= 0) {
											results.sort((a, b) => a.name.localeCompare(b.name));
											resolve(results);
										}
									}
								}
							);
						}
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

export class BatteryService {
	#activeProfile = $state<PowerProfileName>('balanced');
	peripherals = $state<PeripheralBattery[]>([]);

	#profileFetchedOnce = false;
	#prevPluggedIn: boolean | null = null;
	#alertLevel: 'none' | 'low' | 'urgent' | 'critical' = 'none';
	#warnedPeripherals = new Set<string>();
	#tickCount = 0;

	#batBox = poll<Omit<BatteryDetails, 'powerProfile'>>(5000, readSysfsBattery(), () => {
		if (!this.#profileFetchedOnce) {
			this.#profileFetchedOnce = true;
			void this.#fetchProfile();
			void this.refreshPeripherals();
		}
		this.#tickCount++;
		if (this.#tickCount % 6 === 0) {
			void this.refreshPeripherals();
		}
		const snap = readSysfsBattery();
		this.#checkAlerts(snap);
		return snap;
	});

	#checkAlerts(snap: Omit<BatteryDetails, 'powerProfile'>) {
		if (!snap.present) return;

		// AC plug/unplug transition
		if (this.#prevPluggedIn !== null && snap.pluggedIn !== this.#prevPluggedIn) {
			shellHooks.emit('power-source', {
				pluggedIn: snap.pluggedIn,
				percentage: snap.percentage
			});
			if (snap.pluggedIn) {
				toast.info(
					'Charger Connected',
					snap.charging
						? `Charging · ${snap.percentage}%${snap.timeRemaining ? ` (${snap.timeRemaining})` : ''}`
						: `On AC Power · ${snap.percentage}%`
				);
			} else {
				toast.info(
					'On Battery Power',
					`${snap.percentage}%${snap.timeRemaining ? ` · ${snap.timeRemaining}` : ''}`
				);
			}
		}
		this.#prevPluggedIn = snap.pluggedIn;

		// Reset hysteresis when charging or above 25%
		if (snap.pluggedIn || snap.percentage >= 25) {
			this.#alertLevel = 'none';
			return;
		}

		// Graduated hysteresis alerts while discharging
		if (snap.percentage <= 5 && this.#alertLevel !== 'critical') {
			this.#alertLevel = 'critical';
			toast.error('Critical Battery (5%)', 'Plug in immediately to prevent shutdown', 0);
			shellHooks.emit('battery-low', { percentage: snap.percentage, level: 'critical' });
		} else if (snap.percentage <= 10 && this.#alertLevel !== 'urgent' && this.#alertLevel !== 'critical') {
			this.#alertLevel = 'urgent';
			toast.error('Very Low Battery', `${snap.percentage}% remaining — connect charger soon`, 0);
			shellHooks.emit('battery-low', { percentage: snap.percentage, level: 'urgent' });
		} else if (snap.percentage <= 20 && this.#alertLevel === 'none') {
			this.#alertLevel = 'low';
			toast.warn(
				'Low Battery',
				`${snap.percentage}% remaining${snap.timeRemaining ? ` (${snap.timeRemaining})` : ''}`
			);
			shellHooks.emit('battery-low', { percentage: snap.percentage, level: 'low' });
		}
	}

	async refreshPeripherals(): Promise<void> {
		const list = await queryUPowerPeripherals();
		this.peripherals = list;
		for (const dev of list) {
			if (!dev.charging && dev.percentage <= 15 && !this.#warnedPeripherals.has(dev.objectPath)) {
				this.#warnedPeripherals.add(dev.objectPath);
				toast.warn(`${dev.name} Battery Low`, `${dev.percentage}% remaining`);
			} else if (dev.percentage > 25 || dev.charging) {
				this.#warnedPeripherals.delete(dev.objectPath);
			}
		}
	}

	/** Lookup live UPower battery % for a Bluetooth MAC address or device name. */
	getPeripheralBattery(mac?: string, name?: string): number | null {
		const cleanMac = mac?.toUpperCase();
		const cleanName = name?.toLowerCase();
		for (const p of this.peripherals) {
			if (cleanMac && p.mac && p.mac === cleanMac) return p.percentage;
			if (cleanName && p.name.toLowerCase() === cleanName) return p.percentage;
		}
		return null;
	}

	async #fetchProfile(): Promise<void> {
		try {
			const out = await execAsync(['powerprofilesctl', 'get']);
			const clean = out.trim() as PowerProfileName;
			if (clean === 'power-saver' || clean === 'balanced' || clean === 'performance') {
				this.#activeProfile = clean;
			}
		} catch {
			// powerprofilesctl unavailable
		}
	}

	get current(): BatteryDetails {
		return { ...this.#batBox.current, powerProfile: this.#activeProfile };
	}

	refreshProfile() {
		void this.#fetchProfile();
	}

	setProfile(profile: PowerProfileName) {
		this.#activeProfile = profile;
		osd.showPowerProfile(profile);
		execAsync(['powerprofilesctl', 'set', profile]).catch(() => {});
	}

	cycleProfile() {
		const order: PowerProfileName[] = ['power-saver', 'balanced', 'performance'];
		const idx = order.indexOf(this.#activeProfile);
		this.setProfile(order[(idx + 1) % order.length]);
	}

	setPowerProfile(profile: string) {
		if (profile === 'power-saver' || profile === 'balanced' || profile === 'performance') {
			this.setProfile(profile);
		}
	}
}

export const batteryService = new BatteryService();
