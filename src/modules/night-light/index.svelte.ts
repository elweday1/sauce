/**
 * Wayland Gamma-Control Night Light & Circadian Solar Provider (`night-light`).
 *
 * Implements {@link NightLightContract}:
 * - Spawns hardened `dist/native/gamma` (`native/shell_gamma.c`, `zwlr_gamma_control_manager_v1`)
 *   via `#host/native` `spawnNdjsonDaemon` (non-blocking async stdin/stdout, graceful teardown).
 * - Watches stdout NDJSON events (`ready` / `failed` / `removed`): sets `hdrConflict` when an HDR
 *   output or VT/DPMS transition rejects gamma LUTs, triggers `rebind` recovery on wake/hotplug,
 *   and clears `hdrConflict` once all remaining outputs report `ready`.
 * - Pure-JS NOAA solar elevation math (zero network) using optional `'location'` provider
 *   lat/lon (or configurable sunrise/sunset fallback hours) for smooth civil-twilight
 *   circadian transitions between `dayKelvin` (6500K) and `nightKelvin` (3600K).
 * - Event-driven solar/custom boundary `setTimeout` scheduling (0 Hz outside twilight/custom
 *   transition boundaries), paused when `dpmsOff || locked || suspended` and stopped in
 *   `'manual'` mode (0 Hz).
 * - ZERO import-time or constructor side effects; all processes, signals & timers release in `stop()`.
 */

import type { LocationContract, SessionContract } from './deps.types.ts';
import type { NightLightContract, NightLightScheduleMode, NightLightScheduleOptions } from './types.ts';
import type { IpcActionMetaMap, ModuleBehavior, ModuleContext } from '#host';
import { findNativeBinary, spawnNdjsonDaemon, type NdjsonDaemonHandle } from '#host/native';

interface NightLightProviderConfig {
	enabled?: boolean;
	kelvin?: number;
	scheduleMode?: NightLightScheduleMode;
	dayKelvin?: number;
	nightKelvin?: number;
	startMinutes?: number;
	endMinutes?: number;
	lat?: number;
	lon?: number;
}

const MIN_KELVIN = 1800;
const MAX_KELVIN = 6500;
const DEFAULT_DAY_KELVIN = 6500;
const DEFAULT_NIGHT_KELVIN = 3600;
const DEFAULT_START_MINUTES = 19 * 60 + 30; // 19:30
const DEFAULT_END_MINUTES = 6 * 60 + 30; // 06:30
const CUSTOM_TWILIGHT_MINUTES = 30;

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;

function clampKelvin(k: number): number {
	if (!Number.isFinite(k)) return DEFAULT_NIGHT_KELVIN;
	return Math.max(MIN_KELVIN, Math.min(MAX_KELVIN, Math.round(k)));
}

function clampMinutes(m: number, fallback: number): number {
	if (!Number.isFinite(m)) return fallback;
	const mod = Math.round(m) % 1440;
	return mod < 0 ? mod + 1440 : mod;
}

function normalizeScheduleMode(mode: unknown): NightLightScheduleMode {
	if (mode === 'sunset' || mode === 'custom' || mode === 'manual') return mode;
	return 'manual';
}

function smoothstep(t: number): number {
	const x = Math.max(0, Math.min(1, t));
	return x * x * (3 - 2 * x);
}

/**
 * Computes true solar elevation angle in degrees using the NOAA Solar Calculations
 * equations (accurate to ~0.01° across 1900–2100 with zero external dependencies).
 */
export function computeSolarElevationDeg(date: Date, latDeg: number, lonDeg: number): number {
	const jd = date.getTime() / 86_400_000 + 2440587.5;
	const T = (jd - 2451545.0) / 36525.0;

	const L0 = (((280.46646 + T * (36000.76983 + T * 0.0003032)) % 360) + 360) % 360;
	const M = 357.52911 + T * (35999.05029 - 0.0001537 * T);
	const e = 0.016708634 - T * (0.000042037 + 0.0000001267 * T);

	const Mrad = M * DEG2RAD;
	const C =
		Math.sin(Mrad) * (1.914602 - T * (0.004817 + 0.000014 * T)) +
		Math.sin(2 * Mrad) * (0.019993 - 0.000101 * T) +
		Math.sin(3 * Mrad) * 0.000289;

	const trueLong = L0 + C;
	const omega = 125.04 - 1934.136 * T;
	const lambda = trueLong - 0.00569 - 0.00478 * Math.sin(omega * DEG2RAD);

	const obliq0 =
		23 + (26 + (21.448 - T * (46.815 + T * (0.00059 - T * 0.001813))) / 60) / 60;
	const obliq = obliq0 + 0.00256 * Math.cos(omega * DEG2RAD);

	const sinDecl = Math.max(-1, Math.min(1, Math.sin(obliq * DEG2RAD) * Math.sin(lambda * DEG2RAD)));
	const decl = Math.asin(sinDecl);

	const y = Math.tan((obliq * DEG2RAD) / 2) ** 2;
	const L0rad = L0 * DEG2RAD;
	const eqTime =
		4 *
		RAD2DEG *
		(y * Math.sin(2 * L0rad) -
			2 * e * Math.sin(Mrad) +
			4 * e * y * Math.sin(Mrad) * Math.cos(2 * L0rad) -
			0.5 * y * y * Math.sin(4 * L0rad) -
			1.25 * e * e * Math.sin(2 * Mrad));

	const utcMinutes =
		date.getUTCHours() * 60 + date.getUTCMinutes() + date.getUTCSeconds() / 60;
	const tst = (((utcMinutes + eqTime + 4 * lonDeg) % 1440) + 1440) % 1440;
	const ha = tst / 4 - 180;

	const latRad = latDeg * DEG2RAD;
	const cosZenith = Math.max(
		-1,
		Math.min(
			1,
			Math.sin(latRad) * Math.sin(decl) +
				Math.cos(latRad) * Math.cos(decl) * Math.cos(ha * DEG2RAD)
		)
	);
	return 90 - Math.acos(cosZenith) * RAD2DEG;
}

/**
 * Computes smoothly blended circadian temperature for a custom daily window
 * `[startMinutes -> endMinutes]` (wrapping across midnight when `start > end`).
 */
function computeCustomWindowKelvin(
	now: Date,
	startMinutes: number,
	endMinutes: number,
	dayKelvin: number,
	nightKelvin: number
): number {
	if (startMinutes === endMinutes) return dayKelvin;

	const cur = now.getHours() * 60 + now.getMinutes() + now.getSeconds() / 60;
	const ramp = CUSTOM_TWILIGHT_MINUTES;

	// Circular signed distance `cur - target` in (-720, +720]
	const circularDiff = (a: number, b: number): number => {
		let d = (a - b) % 1440;
		if (d > 720) d -= 1440;
		if (d <= -720) d += 1440;
		return d;
	};

	const inNight =
		startMinutes < endMinutes
			? cur >= startMinutes && cur < endMinutes
			: cur >= startMinutes || cur < endMinutes;

	// Smooth transition into night around startMinutes: [start - ramp/2, start + ramp/2]
	const distStart = circularDiff(cur, startMinutes);
	if (Math.abs(distStart) <= ramp / 2) {
		const f = smoothstep((distStart + ramp / 2) / ramp); // 0 = day, 1 = night
		return Math.round(dayKelvin + (nightKelvin - dayKelvin) * f);
	}

	// Smooth transition back to day around endMinutes: [end - ramp/2, end + ramp/2]
	const distEnd = circularDiff(cur, endMinutes);
	if (Math.abs(distEnd) <= ramp / 2) {
		const f = smoothstep((distEnd + ramp / 2) / ramp); // 0 = night, 1 = day
		return Math.round(nightKelvin + (dayKelvin - nightKelvin) * f);
	}

	return inNight ? nightKelvin : dayKelvin;
}

class GammaNightLightProvider implements NightLightContract {
	readonly id = 'gamma';
	readonly apiVersion = 1 as const;

	enabled = $state(false);
	kelvin = $state(DEFAULT_DAY_KELVIN);
	scheduleMode = $state<NightLightScheduleMode>('manual');
	dayKelvin = $state(DEFAULT_DAY_KELVIN);
	nightKelvin = $state(DEFAULT_NIGHT_KELVIN);
	hdrConflict = $state(false);

	readonly #ctx: ModuleContext;
	readonly #cfg: NightLightProviderConfig;
	readonly #unsubs: Array<() => void> = [];
	readonly #scheduleUnsubs: Array<() => void> = [];
	#scheduleTimer: ReturnType<typeof setTimeout> | null = null;

	#started = false;
	#runSeq = 0;
	#startMinutes = DEFAULT_START_MINUTES;
	#endMinutes = DEFAULT_END_MINUTES;
	#manualKelvin = DEFAULT_NIGHT_KELVIN;

	#daemon: NdjsonDaemonHandle | null = null;
	#failedOutputs = new Set<string>();
	#lastWakeAt = 0;

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
		this.#cfg = (ctx.config ?? {}) as NightLightProviderConfig;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		this.dayKelvin = clampKelvin(this.#cfg.dayKelvin ?? DEFAULT_DAY_KELVIN);
		this.nightKelvin = clampKelvin(this.#cfg.nightKelvin ?? DEFAULT_NIGHT_KELVIN);
		this.#manualKelvin = clampKelvin(this.#cfg.kelvin ?? this.nightKelvin);
		this.#startMinutes = clampMinutes(
			this.#cfg.startMinutes ?? DEFAULT_START_MINUTES,
			DEFAULT_START_MINUTES
		);
		this.#endMinutes = clampMinutes(
			this.#cfg.endMinutes ?? DEFAULT_END_MINUTES,
			DEFAULT_END_MINUTES
		);
		this.scheduleMode = normalizeScheduleMode(this.#cfg.scheduleMode);

		const onWakeOrHotplug = () => {
			if (!this.#started || this.#runSeq !== seq) return;
			const now = Date.now();
			const withinDebounce = now - this.#lastWakeAt < 50;
			this.#lastWakeAt = now;

			if (this.scheduleMode !== 'manual') {
				this.#evaluateSchedule();
				this.#startScheduleTimer(seq);
			}
			if (withinDebounce) return;

			const hadDaemon = Boolean(this.#daemon?.running);
			if (hadDaemon && this.#daemon?.running && this.enabled) {
				this.#daemon.sendLine('rebind');
			}
		};

		this.#unsubs.push(this.#ctx.on('resume', onWakeOrHotplug));
		this.#unsubs.push(this.#ctx.on('system:resume', onWakeOrHotplug));
		this.#unsubs.push(this.#ctx.on('session:idle-resumed', onWakeOrHotplug));
		this.#unsubs.push(this.#ctx.on('monitor-hotplug', onWakeOrHotplug));
		this.#unsubs.push(this.#ctx.on('displays:refresh', onWakeOrHotplug));

		if (this.scheduleMode !== 'manual') {
			this.#ensureScheduleListeners(seq);
			this.#evaluateSchedule();
			this.#startScheduleTimer(seq);
		} else {
			this.enabled = Boolean(this.#cfg.enabled);
			this.kelvin = this.enabled ? this.#manualKelvin : this.dayKelvin;
			this.#syncGammaDaemon();
		}
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		this.#stopScheduleTimer();
		this.#clearScheduleListeners();
		for (const unsub of this.#unsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#stopGammaDaemon();
		this.#failedOutputs.clear();
		this.hdrConflict = false;
	}

	async setEnabled(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		const wasEnabled = this.enabled;
		this.enabled = next;
		if (next) {
			if (this.scheduleMode === 'manual') {
				this.kelvin = this.#manualKelvin;
			} else if (this.kelvin >= MAX_KELVIN) {
				this.kelvin = this.nightKelvin;
			}
		} else {
			this.kelvin = this.dayKelvin;
		}
		this.#syncGammaDaemon();
		this.#ctx.emit('night-light:changed', { enabled: this.enabled, kelvin: this.kelvin });
		if (wasEnabled !== next) {
			this.#ctx.emit('toast', {
				id: 'night-light',
				kind: 'info',
				icon: this.enabled ? 'nightlight' : 'wb_sunny',
				title: this.enabled ? 'Night Light On' : 'Night Light Off',
				displayText: this.enabled ? `Night Light · ${this.kelvin}K` : 'Night Light Off',
				durationMs: 1700
			});
		}
	}

	async setKelvin(kelvin: number): Promise<void> {
		const clamped = clampKelvin(kelvin);
		const prevManual = this.#manualKelvin;
		const prevNight = this.nightKelvin;
		const prevKelvin = this.kelvin;

		this.#manualKelvin = clamped;
		this.nightKelvin = clamped;
		if (this.enabled) {
			this.kelvin = clamped;
			if (clamped !== prevKelvin || !this.#daemon?.running) {
				this.#syncGammaDaemon();
			}
		}
		if (prevManual !== clamped || prevNight !== clamped || prevKelvin !== this.kelvin) {
			this.#ctx.emit('night-light:changed', { enabled: this.enabled, kelvin: this.kelvin });
		}
		if (this.#started && this.scheduleMode !== 'manual') {
			this.#startScheduleTimer(this.#runSeq);
		}
	}

	async setSchedule(schedule: NightLightScheduleOptions): Promise<void> {
		this.scheduleMode = normalizeScheduleMode(schedule.mode);
		if (schedule.dayKelvin !== undefined) {
			this.dayKelvin = clampKelvin(schedule.dayKelvin);
		}
		if (schedule.nightKelvin !== undefined) {
			this.nightKelvin = clampKelvin(schedule.nightKelvin);
			this.#manualKelvin = this.nightKelvin;
		}
		if (schedule.startMinutes !== undefined) {
			this.#startMinutes = clampMinutes(schedule.startMinutes, this.#startMinutes);
		}
		if (schedule.endMinutes !== undefined) {
			this.#endMinutes = clampMinutes(schedule.endMinutes, this.#endMinutes);
		}

		if (!this.#started) return;

		if (this.scheduleMode === 'manual') {
			this.#clearScheduleListeners();
			this.#stopScheduleTimer();
			this.#syncGammaDaemon();
		} else {
			this.#ensureScheduleListeners(this.#runSeq);
			this.#evaluateSchedule();
			this.#startScheduleTimer(this.#runSeq);
		}

		this.#ctx.emit('night-light:schedule', {
			mode: this.scheduleMode,
			dayKelvin: this.dayKelvin,
			nightKelvin: this.nightKelvin
		});
	}

	// -------------------------------------------------------------------------
	// Circadian Solar & Custom Scheduling (1-minute coalesced GLib timer)
	// -------------------------------------------------------------------------

	#resolveCoordinates(): { lat: number; lon: number } | null {
		const toCoords = (lat: unknown, lon: unknown): { lat: number; lon: number } | null =>
			typeof lat === 'number' &&
			typeof lon === 'number' &&
			Number.isFinite(lat) &&
			Number.isFinite(lon) &&
			Math.abs(lat) <= 90 &&
			Math.abs(lon) <= 180
				? { lat, lon }
				: null;

		const location = this.#ctx.useOptional<LocationContract>('location');
		return (
			(location ? toCoords(location.lat, location.lon) : null) ??
			toCoords(this.#cfg.lat, this.#cfg.lon)
		);
	}

	#computeTargetKelvinAt(
		date: Date,
		coords: { lat: number; lon: number } | null
	): number {
		let targetKelvin = this.dayKelvin;

		if (this.scheduleMode === 'sunset') {
			if (coords) {
				const elevDeg = computeSolarElevationDeg(date, coords.lat, coords.lon);
				// Civil twilight range: -6° (full night) to +3° (full day)
				const dayFactor = smoothstep((elevDeg - -6) / 9);
				targetKelvin = Math.round(
					this.nightKelvin + (this.dayKelvin - this.nightKelvin) * dayFactor
				);
			} else {
				targetKelvin = computeCustomWindowKelvin(
					date,
					this.#startMinutes,
					this.#endMinutes,
					this.dayKelvin,
					this.nightKelvin
				);
			}
		} else if (this.scheduleMode === 'custom') {
			targetKelvin = computeCustomWindowKelvin(
				date,
				this.#startMinutes,
				this.#endMinutes,
				this.dayKelvin,
				this.nightKelvin
			);
		}

		return clampKelvin(targetKelvin);
	}

	#willTransitionFromCurrent(targetKelvin: number): boolean {
		const shouldEnable = targetKelvin < MAX_KELVIN - 10;
		const atEndpoint = targetKelvin === this.dayKelvin || targetKelvin === this.nightKelvin;
		return (
			this.enabled !== shouldEnable ||
			Math.abs(this.kelvin - targetKelvin) >= 15 ||
			(atEndpoint && this.kelvin !== targetKelvin)
		);
	}

	#computeNextTransitionDelayMs(now: Date): number | null {
		if (this.scheduleMode === 'manual') return null;

		const coords = this.scheduleMode === 'sunset' ? this.#resolveCoordinates() : null;
		const usesWindow = this.scheduleMode === 'custom' || !coords;
		const constantSolar = this.dayKelvin === this.nightKelvin;
		const constantWindow =
			usesWindow && (this.#startMinutes === this.#endMinutes || constantSolar);

		if (constantSolar || constantWindow) {
			const steadyTarget = clampKelvin(this.dayKelvin);
			return this.#willTransitionFromCurrent(steadyTarget) ? 60_000 : null;
		}

		const nowMs = now.getTime();
		const matchesAt = (offsetMs: number): boolean =>
			this.#willTransitionFromCurrent(
				this.#computeTargetKelvinAt(new Date(nowMs + offsetMs), coords)
			);

		if (matchesAt(1000)) {
			return 60_000;
		}

		const FINE_END_MS = 30 * 60_000;
		const FINE_STEP_MS = 10_000;
		const COARSE_END_MS = 24 * 60 * 60_000;
		const COARSE_STEP_MS = 120_000;

		let prevOffset = 1000;
		let hitOffset: number | null = null;

		for (let offset = FINE_STEP_MS; offset <= FINE_END_MS; offset += FINE_STEP_MS) {
			if (matchesAt(offset)) {
				hitOffset = offset;
				break;
			}
			prevOffset = offset;
		}

		if (hitOffset === null) {
			for (
				let offset = FINE_END_MS + COARSE_STEP_MS;
				offset <= COARSE_END_MS;
				offset += COARSE_STEP_MS
			) {
				if (matchesAt(offset)) {
					hitOffset = offset;
					break;
				}
				prevOffset = offset;
			}
		}

		if (hitOffset === null) {
			// Polar sun stays continuously above/below twilight for >24h; recheck twice daily
			return usesWindow ? null : 12 * 60 * 60_000;
		}

		let lo = prevOffset;
		let hi = hitOffset;
		while (hi - lo > 1000) {
			const mid = Math.floor((lo + hi) / 2);
			if (matchesAt(mid)) {
				hi = mid;
			} else {
				lo = mid;
			}
		}

		return Math.max(1000, hi + 250);
	}

	#evaluateSchedule(): void {
		if (this.scheduleMode === 'manual') return;

		const coords = this.scheduleMode === 'sunset' ? this.#resolveCoordinates() : null;
		const clamped = this.#computeTargetKelvinAt(new Date(), coords);
		const shouldEnable = clamped < MAX_KELVIN - 10;

		if (this.#willTransitionFromCurrent(clamped)) {
			this.enabled = shouldEnable;
			this.kelvin = clamped;
			this.#syncGammaDaemon();
			this.#ctx.emit('night-light:changed', { enabled: this.enabled, kelvin: this.kelvin });
		}
	}

	#isSessionIdleOrLocked(): boolean {
		const session = this.#ctx.useOptional<SessionContract>('session');
		return Boolean(session?.dpmsOff || session?.locked || session?.suspended);
	}

	#ensureScheduleListeners(seq: number): void {
		this.#clearScheduleListeners();
		const onWakeOrUpdate = () => {
			if (!this.#started || this.#runSeq !== seq || this.scheduleMode === 'manual') return;
			if (this.#isSessionIdleOrLocked()) return;
			this.#evaluateSchedule();
			this.#startScheduleTimer(seq);
		};
		this.#scheduleUnsubs.push(
			this.#ctx.on('session:locked', () => {
				this.#stopScheduleTimer();
			}),
			this.#ctx.on('suspend', () => {
				this.#stopScheduleTimer();
			}),
			this.#ctx.on('wm:outputs-power', (payload: unknown) => {
				if (payload && typeof payload === 'object' && (payload as { on?: unknown }).on === false) {
					this.#stopScheduleTimer();
				} else {
					onWakeOrUpdate();
				}
			}),
			this.#ctx.on('session:unlocked', onWakeOrUpdate),
			this.#ctx.on('location:updated', onWakeOrUpdate)
		);
	}

	#clearScheduleListeners(): void {
		for (const unsub of this.#scheduleUnsubs.splice(0)) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
	}

	#startScheduleTimer(seq: number): void {
		this.#stopScheduleTimer();
		if (!this.#started || this.#runSeq !== seq || this.scheduleMode === 'manual') return;
		if (this.#isSessionIdleOrLocked()) return;

		const delayMs = this.#computeNextTransitionDelayMs(new Date());
		if (delayMs === null) return;

		this.#scheduleTimer = setTimeout(() => {
			this.#scheduleTimer = null;
			if (!this.#started || this.#runSeq !== seq || this.scheduleMode === 'manual') return;
			if (this.#isSessionIdleOrLocked()) return;
			this.#evaluateSchedule();
			this.#startScheduleTimer(seq);
		}, Math.min(2_147_483_000, delayMs));
	}

	#stopScheduleTimer(): void {
		if (this.#scheduleTimer !== null) {
			clearTimeout(this.#scheduleTimer);
			this.#scheduleTimer = null;
		}
	}

	// -------------------------------------------------------------------------
	// Native `gamma` (`shell_gamma.c`) Subprocess Management & NDJSON Monitoring
	// -------------------------------------------------------------------------

	#syncGammaDaemon(): void {
		if (!this.#started) return;

		const targetKelvin = this.enabled ? clampKelvin(this.kelvin) : MAX_KELVIN;
		if (!this.enabled || targetKelvin >= MAX_KELVIN) {
			this.#stopGammaDaemon();
			this.#failedOutputs.clear();
			if (this.hdrConflict) {
				this.hdrConflict = false;
				this.#ctx.emit('night-light:hdr-conflict', { output: 'default', conflict: false });
			}
			return;
		}

		if (this.#daemon?.running) {
			this.#daemon.sendLine(`set ${targetKelvin} 1.0`);
			return;
		}

		this.#spawnGammaDaemon(targetKelvin, this.#runSeq);
	}

	#spawnGammaDaemon(initialKelvin: number, seq: number): void {
		const bin = findNativeBinary('gamma');
		if (!bin) return;

		this.#stopGammaDaemon();
		this.#daemon = spawnNdjsonDaemon({
			argv: [bin, String(initialKelvin), '1.0'],
			quitCommand: 'reset\nquit',
			maxRestarts: 3,
			initialBackoffMs: 500,
			maxBackoffMs: 4000,
			onStart: (attempt) => {
				if (attempt > 0 && this.#started && this.#runSeq === seq && this.enabled) {
					const target = clampKelvin(this.kelvin);
					if (target < MAX_KELVIN) {
						this.#daemon?.sendLine(`set ${target} 1.0`);
					}
				}
			},
			onMessage: (msg) => {
				if (!this.#started || this.#runSeq !== seq || !msg || typeof msg !== 'object') return;
				this.#handleGammaEvent(msg as { event?: string; output?: string }, seq);
			},
			onExit: (info) => {
				if (this.#runSeq !== seq) return;
				// Exit code 2 means the compositor does not expose zwlr_gamma_control_manager_v1
				if (!info.intentional && info.status === 2) {
					queueMicrotask(() => {
						if (this.#runSeq === seq) {
							this.#stopGammaDaemon();
						}
					});
				}
			}
		});
	}

	#handleGammaEvent(ev: { event?: string; output?: string }, seq: number): void {
		if (!ev?.event || !this.#started || this.#runSeq !== seq) return;
		const output = String(ev.output ?? 'default');

		if (ev.event === 'failed') {
			this.#failedOutputs.add(output);
			if (!this.hdrConflict) {
				this.hdrConflict = true;
			}
			this.#ctx.emit('night-light:hdr-conflict', { output, conflict: true });
			return;
		}

		if (ev.event === 'ready' || ev.event === 'removed') {
			this.#failedOutputs.delete(output);
			if (this.#failedOutputs.size === 0 && this.hdrConflict) {
				this.hdrConflict = false;
				this.#ctx.emit('night-light:hdr-conflict', { output, conflict: false });
			}
		}
	}

	#stopGammaDaemon(): void {
		const daemon = this.#daemon;
		this.#daemon = null;
		daemon?.stop();
	}
}

function probeGammaAvailable(): boolean {
	return findNativeBinary('gamma') !== null;
}

let activeCtx: ModuleContext | null = null;
let activeProvider = $state.raw<GammaNightLightProvider | null>(null);

export function getNightLightContext(): ModuleContext | null {
	return activeCtx;
}

export function getNightLightProvider(): GammaNightLightProvider | null {
	return activeProvider;
}

export const nightLightModule: ModuleBehavior = {
	probe: probeGammaAvailable,
	surfaces: {
		tile: () => import('./NightLightTile.svelte').then((m) => m.default)
	},
	async start(ctx: ModuleContext) {
		activeCtx = ctx;
		const instance = new GammaNightLightProvider(ctx);
		activeProvider = instance;
		await instance.start();
		ctx.provide<NightLightContract>('night-light', instance);
		return () => {
			instance.stop();
			if (activeProvider === instance) activeProvider = null;
			if (activeCtx === ctx) activeCtx = null;
		};
	},
	ipc(ctx) {
		const handlers = {
			async toggle() {
				const nl = activeProvider;
				if (!nl) return { enabled: false, kelvin: 0 };
				await nl.setEnabled(!nl.enabled);
				return { enabled: nl.enabled, kelvin: nl.kelvin };
			},
			async on() {
				const nl = activeProvider;
				if (!nl) return { enabled: false, kelvin: 0 };
				await nl.setEnabled(true);
				return { enabled: nl.enabled, kelvin: nl.kelvin };
			},
			async off() {
				const nl = activeProvider;
				if (!nl) return { enabled: false, kelvin: 0 };
				await nl.setEnabled(false);
				return { enabled: nl.enabled, kelvin: nl.kelvin };
			},
			async setKelvin(val: string) {
				const nl = activeProvider;
				const k = Number.parseInt(String(val ?? ''), 10);
				if (nl && Number.isFinite(k)) await nl.setKelvin(k);
				return { enabled: Boolean(nl?.enabled), kelvin: nl?.kelvin ?? 0 };
			},
			status() {
				return {
					enabled: Boolean(activeProvider?.enabled),
					kelvin: activeProvider?.kelvin ?? 0,
					schedule: activeProvider?.scheduleMode ?? 'off'
				};
			}
		};

		const meta: IpcActionMetaMap = {
			toggle: {
				label: 'Toggle Night Light',
				description: 'Toggle night light warm color filter',
				bindable: true,
				phrases: ['toggle night light', 'night light']
			},
			on: {
				label: 'Night Light On',
				description: 'Enable night light warm color filter',
				bindable: true,
				phrases: ['enable night light', 'turn on night light']
			},
			off: {
				label: 'Night Light Off',
				description: 'Disable night light warm color filter',
				bindable: true,
				phrases: ['disable night light', 'turn off night light']
			},
			setKelvin: {
				label: 'Set Color Temperature',
				description: 'Set night light color temperature in Kelvin',
				argsHint: '<2000..6500>',
				bindable: true
			},
			status: {
				label: 'Night Light Status',
				description: 'Read current night light state and temperature',
				bindable: false
			}
		};

		if (typeof ctx?.registerIpc === 'function') {
			ctx.registerIpc(handlers, 'night-light', meta);
			return {};
		}
		return handlers;
	}
};

export default nightLightModule;
