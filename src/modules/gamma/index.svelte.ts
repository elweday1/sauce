/**
 * Wayland Gamma-Control Night Light & Circadian Solar Provider (`gamma`).
 *
 * Implements {@link NightLightContract}:
 * - Spawns hardened `dist/native/shell-gamma` (`zwlr_gamma_control_manager_v1`) on demand.
 * - Watches stdout NDJSON events (`ready` / `failed`): sets `hdrConflict` when an HDR output
 *   or VT/DPMS transition rejects gamma LUTs, triggers `rebind` recovery, and clears
 *   `hdrConflict` once outputs report `ready`.
 * - Pure-JS NOAA solar elevation math (zero network) using optional `'location'` provider
 *   lat/lon (or configurable sunrise/sunset fallback hours) for smooth civil-twilight
 *   circadian transitions between `dayKelvin` (6500K) and `nightKelvin` (3600K).
 * - 1-minute coalesced `GLib.timeout_add_seconds(60)` schedule ticks, paused when
 *   `dpmsOff || locked` and completely stopped in `'manual'` mode (0 Hz).
 * - ZERO import-time or constructor side effects; all processes & timers release in `stop()`.
 */

import type { LocationContract } from '#modules/geoclue/types';
import type {
	NightLightContract,
	NightLightScheduleMode,
	NightLightScheduleOptions
} from './types.ts';
import type { SessionContract } from '#modules/logind-idle/types';
import { getGI } from '#gtk';
import type { ModuleBehavior, ModuleContext } from '#host';
import { findNativeBinary } from './util.ts';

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

function createCleanLauncher(Gio: any, GLib: any, flags: number): any {
	const launcher = new Gio.SubprocessLauncher({ flags });
	const curPreload = GLib?.getenv?.('LD_PRELOAD');
	if (
		typeof curPreload === 'string' &&
		(curPreload.includes('libwayland_blur') || curPreload.includes('libgtk4-layer-shell'))
	) {
		const filtered = curPreload
			.split(/[:\s]+/)
			.filter((e) => e && !e.includes('libwayland_blur') && !e.includes('libgtk4-layer-shell'));
		if (filtered.length === 0) {
			launcher.unsetenv('LD_PRELOAD');
		} else {
			launcher.setenv('LD_PRELOAD', filtered.join(':'), true);
		}
	}
	return launcher;
}

function removeGlibSource(id: number | null): void {
	if (id === null) return;
	const GLib = getGI('GLib', '2.0');
	try {
		if (GLib?.Source?.remove) GLib.Source.remove(id);
		else GLib?.source_remove?.(id);
	} catch {
		// ignore
	}
}

function closeStreamSafe(stream: any): void {
	if (!stream) return;
	try {
		stream.close?.(null);
	} catch {
		// ignore
	}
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

	#started = false;
	#runSeq = 0;
	#startMinutes = DEFAULT_START_MINUTES;
	#endMinutes = DEFAULT_END_MINUTES;
	#manualKelvin = DEFAULT_NIGHT_KELVIN;

	#proc: any = null;
	#stdin: any = null;
	#stdout: any = null;
	#cancellable: any = null;
	#killSourceId: number | null = null;
	#killFallbackTimer: ReturnType<typeof setTimeout> | null = null;

	#failedOutputs = new Set<string>();
	#rebindTimerId: number | null = null;
	#rebindFallbackTimer: ReturnType<typeof setTimeout> | null = null;
	#rebindAttempts = 0;

	#scheduleSourceId: number | null = null;
	#scheduleFallbackTimer: ReturnType<typeof setInterval> | null = null;

	#unsubResume: (() => void) | null = null;
	#unsubSystemResume: (() => void) | null = null;
	#unsubIdleResumed: (() => void) | null = null;
	#unsubHotplug: (() => void) | null = null;
	#unsubDisplaysRefresh: (() => void) | null = null;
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
		this.#startMinutes = clampMinutes(this.#cfg.startMinutes ?? DEFAULT_START_MINUTES, DEFAULT_START_MINUTES);
		this.#endMinutes = clampMinutes(this.#cfg.endMinutes ?? DEFAULT_END_MINUTES, DEFAULT_END_MINUTES);
		this.scheduleMode = this.#cfg.scheduleMode ?? 'manual';

		const onWakeOrHotplug = () => {
			if (!this.#started || this.#runSeq !== seq) return;
			const now = Date.now();
			if (now - this.#lastWakeAt < 50) return;
			this.#lastWakeAt = now;
			if (this.scheduleMode !== 'manual') {
				this.#evaluateSchedule();
			}
			if (this.#proc && this.enabled) {
				this.#rebindAttempts = 0;
				this.#sendCommand('rebind');
			}
		};

		this.#unsubResume = this.#ctx.on('resume', onWakeOrHotplug);
		this.#unsubSystemResume = this.#ctx.on('system:resume', onWakeOrHotplug);
		this.#unsubIdleResumed = this.#ctx.on('session:idle-resumed', onWakeOrHotplug);
		this.#unsubHotplug = this.#ctx.on('monitor-hotplug', onWakeOrHotplug);
		this.#unsubDisplaysRefresh = this.#ctx.on('displays:refresh', onWakeOrHotplug);

		if (this.scheduleMode !== 'manual') {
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
		this.#clearRebindTimer();

		this.#unsubResume?.();
		this.#unsubResume = null;
		this.#unsubSystemResume?.();
		this.#unsubSystemResume = null;
		this.#unsubIdleResumed?.();
		this.#unsubIdleResumed = null;
		this.#unsubHotplug?.();
		this.#unsubHotplug = null;
		this.#unsubDisplaysRefresh?.();
		this.#unsubDisplaysRefresh = null;

		this.#stopGammaDaemon();
		this.#failedOutputs.clear();
		this.hdrConflict = false;
	}

	async setEnabled(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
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
	}

	async setKelvin(kelvin: number): Promise<void> {
		const clamped = clampKelvin(kelvin);
		this.#manualKelvin = clamped;
		this.nightKelvin = clamped;
		if (this.enabled) {
			this.kelvin = clamped;
			this.#syncGammaDaemon();
		}
		this.#ctx.emit('night-light:changed', { enabled: this.enabled, kelvin: this.kelvin });
	}

	async setSchedule(schedule: NightLightScheduleOptions): Promise<void> {
		this.scheduleMode = schedule.mode;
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
			this.#stopScheduleTimer();
			this.#syncGammaDaemon();
		} else {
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
		const location = this.#ctx.useOptional<LocationContract>('location');
		if (
			location &&
			typeof location.lat === 'number' &&
			typeof location.lon === 'number' &&
			Number.isFinite(location.lat) &&
			Number.isFinite(location.lon)
		) {
			return { lat: location.lat, lon: location.lon };
		}
		if (
			typeof this.#cfg.lat === 'number' &&
			typeof this.#cfg.lon === 'number' &&
			Number.isFinite(this.#cfg.lat) &&
			Number.isFinite(this.#cfg.lon)
		) {
			return { lat: this.#cfg.lat, lon: this.#cfg.lon };
		}
		return null;
	}

	#evaluateSchedule(): void {
		if (this.scheduleMode === 'manual') return;

		const now = new Date();
		let targetKelvin = this.dayKelvin;

		if (this.scheduleMode === 'sunset') {
			const coords = this.#resolveCoordinates();
			if (coords) {
				const elevDeg = computeSolarElevationDeg(now, coords.lat, coords.lon);
				// Civil twilight range: -6° (full night) to +3° (full day)
				const dayFactor = smoothstep((elevDeg - -6) / 9);
				targetKelvin = Math.round(
					this.nightKelvin + (this.dayKelvin - this.nightKelvin) * dayFactor
				);
			} else {
				targetKelvin = computeCustomWindowKelvin(
					now,
					this.#startMinutes,
					this.#endMinutes,
					this.dayKelvin,
					this.nightKelvin
				);
			}
		} else if (this.scheduleMode === 'custom') {
			targetKelvin = computeCustomWindowKelvin(
				now,
				this.#startMinutes,
				this.#endMinutes,
				this.dayKelvin,
				this.nightKelvin
			);
		}

		const clamped = clampKelvin(targetKelvin);
		const shouldEnable = clamped < MAX_KELVIN - 10;
		const changed = this.enabled !== shouldEnable || Math.abs(this.kelvin - clamped) >= 15;

		this.enabled = shouldEnable;
		this.kelvin = clamped;
		if (changed) {
			this.#syncGammaDaemon();
		}
	}

	#isSessionIdleOrLocked(): boolean {
		const session = this.#ctx.useOptional<SessionContract>('session');
		return Boolean(session?.dpmsOff || session?.locked);
	}

	#startScheduleTimer(seq: number): void {
		this.#stopScheduleTimer();
		if (this.scheduleMode === 'manual') return;

		const GLib = getGI('GLib', '2.0');
		if (typeof GLib?.timeout_add_seconds === 'function') {
			this.#scheduleSourceId = GLib.timeout_add_seconds(
				GLib.PRIORITY_DEFAULT_IDLE ?? 200,
				60,
				() => {
					if (!this.#started || this.#runSeq !== seq || this.scheduleMode === 'manual') {
						this.#scheduleSourceId = null;
						return GLib.SOURCE_REMOVE ?? false;
					}
					if (!this.#isSessionIdleOrLocked()) {
						this.#evaluateSchedule();
					}
					return GLib.SOURCE_CONTINUE ?? true;
				}
			);
		} else {
			this.#scheduleFallbackTimer = setInterval(() => {
				if (!this.#started || this.#runSeq !== seq || this.scheduleMode === 'manual') return;
				if (!this.#isSessionIdleOrLocked()) {
					this.#evaluateSchedule();
				}
			}, 60_000);
		}
	}

	#stopScheduleTimer(): void {
		removeGlibSource(this.#scheduleSourceId);
		this.#scheduleSourceId = null;
		if (this.#scheduleFallbackTimer !== null) {
			clearInterval(this.#scheduleFallbackTimer);
			this.#scheduleFallbackTimer = null;
		}
	}

	// -------------------------------------------------------------------------
	// Native `shell-gamma` Subprocess Management & NDJSON Monitoring
	// -------------------------------------------------------------------------

	#syncGammaDaemon(): void {
		if (!this.#started) return;

		const targetKelvin = this.enabled ? clampKelvin(this.kelvin) : MAX_KELVIN;
		if (!this.enabled || targetKelvin >= MAX_KELVIN) {
			this.#stopGammaDaemon();
			this.#failedOutputs.clear();
			this.hdrConflict = false;
			return;
		}

		if (this.#proc && this.#stdin) {
			if (this.#sendCommand(`set ${targetKelvin} 1.0`)) {
				return;
			}
			this.#stopGammaDaemon();
		}

		this.#spawnGammaDaemon(targetKelvin, this.#runSeq);
	}

	#sendCommand(line: string): boolean {
		if (!this.#stdin) return false;
		try {
			const encoded = new TextEncoder().encode(`${line}\n`);
			this.#stdin.write_all(encoded, null);
			this.#stdin.flush?.(null);
			return true;
		} catch {
			return false;
		}
	}

	#spawnGammaDaemon(initialKelvin: number, seq: number): void {
		const bin = findNativeBinary('shell-gamma');
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!bin || !Gio?.SubprocessLauncher || !Gio?.DataInputStream) return;

		try {
			const launcher = createCleanLauncher(
				Gio,
				GLib,
				Gio.SubprocessFlags.STDIN_PIPE |
					Gio.SubprocessFlags.STDOUT_PIPE |
					Gio.SubprocessFlags.STDERR_SILENCE
			);
			const proc = launcher.spawnv([bin, String(initialKelvin), '1.0']);
			const cancellable = new Gio.Cancellable();
			const stdout = new Gio.DataInputStream({
				base_stream: proc.get_stdout_pipe(),
				close_base_stream: true
			});

			this.#proc = proc;
			this.#stdin = proc.get_stdin_pipe();
			this.#stdout = stdout;
			this.#cancellable = cancellable;
			this.#rebindAttempts = 0;

			proc.wait_async?.(null, () => {
				if (this.#proc === proc) {
					this.#proc = null;
					this.#stdin = null;
					this.#stdout = null;
				}
				removeGlibSource(this.#killSourceId);
				this.#killSourceId = null;
				if (this.#killFallbackTimer !== null) {
					clearTimeout(this.#killFallbackTimer);
					this.#killFallbackTimer = null;
				}
			});

			const readNext = () => {
				if (this.#proc !== proc || !this.#started || this.#runSeq !== seq) return;
				stdout.read_line_async(
					GLib?.PRIORITY_DEFAULT_IDLE ?? 200,
					cancellable,
					(_s: any, res: any) => {
						if (this.#proc !== proc || !this.#started || this.#runSeq !== seq) return;
						try {
							const [line] = stdout.read_line_finish_utf8(res);
							if (line === null) return;
							const trimmed = line.trim();
							if (trimmed) {
								try {
									this.#handleGammaEvent(JSON.parse(trimmed), seq);
								} catch {
									// ignore malformed line
								}
							}
							readNext();
						} catch {
							// Stream closed or cancelled
						}
					}
				);
			};
			readNext();
		} catch {
			this.#stopGammaDaemon();
		}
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

			// Trigger bounded `rebind` recovery in case failure was a transient VT/DPMS/HDR transition
			if (this.#rebindAttempts < 3) {
				this.#rebindAttempts++;
				this.#scheduleRebind(output, seq, 2500 * this.#rebindAttempts);
			}
			return;
		}

		if (ev.event === 'ready') {
			this.#failedOutputs.delete(output);
			if (this.#failedOutputs.size === 0) {
				this.#rebindAttempts = 0;
				this.#clearRebindTimer();
				if (this.hdrConflict) {
					this.hdrConflict = false;
					this.#ctx.emit('night-light:hdr-conflict', { output, conflict: false });
				}
			}
		}
	}

	#scheduleRebind(output: string, seq: number, delayMs: number): void {
		this.#clearRebindTimer();
		const GLib = getGI('GLib', '2.0');
		const run = () => {
			this.#rebindTimerId = null;
			this.#rebindFallbackTimer = null;
			if (!this.#started || this.#runSeq !== seq || !this.#proc || !this.enabled) return;
			this.#sendCommand(output && output !== 'default' ? `rebind ${output}` : 'rebind');
		};

		if (GLib?.timeout_add) {
			this.#rebindTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, delayMs, () => {
				run();
				return GLib.SOURCE_REMOVE ?? false;
			});
		} else {
			this.#rebindFallbackTimer = setTimeout(run, delayMs);
		}
	}

	#clearRebindTimer(): void {
		removeGlibSource(this.#rebindTimerId);
		this.#rebindTimerId = null;
		if (this.#rebindFallbackTimer !== null) {
			clearTimeout(this.#rebindFallbackTimer);
			this.#rebindFallbackTimer = null;
		}
	}

	#stopGammaDaemon(): void {
		this.#clearRebindTimer();
		removeGlibSource(this.#killSourceId);
		this.#killSourceId = null;
		if (this.#killFallbackTimer !== null) {
			clearTimeout(this.#killFallbackTimer);
			this.#killFallbackTimer = null;
		}

		try {
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

		if (this.#stdin) {
			try {
				this.#stdin.write_all?.(new TextEncoder().encode('reset\nquit\n'), null);
			} catch {
				// ignore
			}
			closeStreamSafe(this.#stdin);
			this.#stdin = null;
		}

		closeStreamSafe(this.#stdout);
		this.#stdout = null;

		const proc = this.#proc;
		this.#proc = null;
		if (!proc) return;

		let sentTerm = false;
		if (typeof proc.send_signal === 'function') {
			try {
				proc.send_signal(15);
				sentTerm = true;
			} catch {
				sentTerm = false;
			}
		}

		if (sentTerm) {
			const GLib = getGI('GLib', '2.0');
			const escalate = () => {
				this.#killSourceId = null;
				this.#killFallbackTimer = null;
				try {
					if (!proc.get_if_exited?.() && !proc.get_if_signaled?.()) {
						proc.force_exit?.();
					}
				} catch {
					// ignore
				}
			};
			if (GLib?.timeout_add) {
				this.#killSourceId = GLib.timeout_add(GLib.PRIORITY_DEFAULT ?? 0, 500, () => {
					escalate();
					return GLib.SOURCE_REMOVE ?? false;
				});
			} else {
				this.#killFallbackTimer = setTimeout(escalate, 500);
			}
		} else {
			try {
				proc.force_exit?.();
			} catch {
				// ignore
			}
		}
	}
}

function probeGammaAvailable(): boolean {
	return findNativeBinary('shell-gamma') !== null;
}

export const gammaModule: ModuleBehavior = {
	probe: probeGammaAvailable,
	async start(ctx: ModuleContext) {
		const instance = new GammaNightLightProvider(ctx);
		await instance.start();
		ctx.provide<NightLightContract>('night-light', instance);
		return () => instance.stop();
	}
};

export default gammaModule;
