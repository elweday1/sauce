/**
 * Composite Internal Backlight + External DDC/CI + ALS Auto-Brightness Provider (`composite`).
 *
 * Implements {@link BrightnessContract}:
 * - Internal backlight: dynamically discovers `/sys/class/backlight/*`, sets levels directly via
 *   async `org.freedesktop.login1.Session.SetBrightness("backlight", ...)` D-Bus (ZERO
 *   `brightnessctl` forks!), and watches brightness files with `Gio.FileMonitor`.
 * - External DDC/CI monitors (`ddcutil`): discovers external non-internal I2C bus numbers
 *   directly from `/sys/class/drm/card*-<connector>` (NEVER runs global `ddcutil detect --brief`, which
 *   probes `/dev/i2c-*` and can freeze AMD eDP PSR panels via the eDP AUX channel), queries
 *   `--bus <N> getvcp 10 --brief` ONLY on those external buses, re-probes on `monitor-hotplug` /
 *   `Gdk.Display` monitor changes and `reprobeExternal()`, passes `--disable-cross-instance-locks`
 *   when supported, and enforces a STRICT 500 ms debounce (NEVER animated!) before `setvcp 10`
 *   to protect monitor EEPROM/NVRAM.
 * - ALS Auto-Brightness: integrates with optional `'input-mode'` provider (`ambientLux` /
 *   `'input-mode:ambient-lux'`) with logarithmic lux mapping and hysteresis.
 * - ZERO import-time or constructor side effects; all monitors and timers release in `stop()`.
 */

import type { BrightnessContract, BrightnessDisplay } from './types.ts';
import type { InputModeContract } from './brightness-deps.types.ts';
import type { SessionContract } from './brightness-deps.types.ts';
import { call, t } from '#sys/dbus';
import { monitors, paths, udev } from '#sys/desktop';
import { listDir, readText, watch, writeText } from '#sys/fs';
import { exec } from '#sys/process';
import { hasBinary } from '#host/binaries';
import type { ModuleBehavior, ModuleContext } from '#host';

interface BrightnessProviderConfig {
	autoBrightness?: boolean;
	ddcEnabled?: boolean;
	ddcDebounceMs?: number;
	alsHysteresisPercent?: number;
}

const BRIGHTNESS_EXPONENT = 1.35;
const MIN_DDC_DEBOUNCE_MS = 500;
const HOTPLUG_REPROBE_DELAY_MS = 1500;
const RESUME_REPROBE_DELAY_MS = 3000;
const ALS_COOLDOWN_MS = 2000;
const ALS_STEP_INTERVAL_MS = 45;

const PREFERRED_BACKLIGHT_ORDER = [
	'amdgpu_bl1',
	'amdgpu_bl0',
	'intel_backlight',
	'apple-panel-bl',
	'nvidia_0',
	'acpi_video0'
];

function rawToPerceptualPct(cur: number, max: number): number {
	if (!Number.isFinite(max) || max <= 0) return 100;
	const norm = Math.max(0, Math.min(1, cur / max));
	return Math.max(1, Math.min(100, Math.round(Math.pow(norm, 1 / BRIGHTNESS_EXPONENT) * 100)));
}

function perceptualPctToRaw(pct: number, max: number): number {
	const norm = Math.max(0.01, Math.min(1, pct / 100));
	return Math.max(1, Math.min(max, Math.round(Math.pow(norm, BRIGHTNESS_EXPONENT) * max)));
}

function luxToTargetPercent(lux: number): number {
	const clampedLux = Math.max(1, Math.min(10_000, lux));
	// Logarithmic Weber-Fechner mapping: 1 lux -> 12%, 10 lux -> 41%, 100 lux -> 70%, 1000 lux -> 99%
	const pct = 12 + 29 * Math.log10(clampedLux);
	return Math.max(10, Math.min(100, Math.round(pct)));
}

function withTimeoutSignal(parent: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSig = AbortSignal.timeout(timeoutMs);
	if (!parent || typeof AbortSignal.any !== 'function') {
		return parent ?? timeoutSig;
	}
	return AbortSignal.any([parent, timeoutSig]);
}

async function execAsync(argv: readonly string[], signal?: AbortSignal): Promise<string> {
	const res = await exec(argv, signal ? { signal } : undefined);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

async function readFileTextAsync(filePath: string, signal?: AbortSignal): Promise<string | null> {
	if (signal?.aborted) return null;
	try {
		return await readText(filePath, signal ? { signal } : undefined);
	} catch {
		return null;
	}
}

async function listDirNamesAsync(dirPath: string, signal?: AbortSignal): Promise<string[]> {
	if (signal?.aborted) return [];
	try {
		const entries = await listDir(dirPath, signal ? { signal } : undefined);
		return entries.map((e) => e.name);
	} catch {
		return [];
	}
}

function hasDdcutil(): boolean {
	return hasBinary('ddcutil');
}

const INTERNAL_CONNECTOR_RE = /^(eDP|LVDS|DSI|Virtual|Writeback)(-|\d|$)/i;

/**
 * Returns `true` ONLY when at least one non-internal (external) display connector
 * (e.g. `DP-*`, `HDMI-*`, `DVI-*`) is currently connected.
 *
 * CRITICAL: Never run `ddcutil detect` on eDP-only laptops/tablets — probing `/dev/i2c-*`
 * hits the `amdgpu` eDP AUX channel and freezes the entire display engine (even hardware cursor)
 * on AMD Strix Halo / Panel Replay / PSR panels!
 */
function hasExternalMonitorConnected(): boolean {
	try {
		const list = monitors.all;
		if (list.length > 0) {
			let sawConnector = false;
			for (const mon of list) {
				const conn = mon.connector ?? '';
				if (!conn) continue;
				sawConnector = true;
				if (!INTERNAL_CONNECTOR_RE.test(conn)) {
					return true;
				}
			}
			// Every connected monitor reported an internal connector (e.g. eDP-1 only)
			if (sawConnector) return false;
		}
	} catch {
		// Fall through to conservative false when display info is unavailable
	}
	return false;
}

async function getCurrentUidAsync(signal?: AbortSignal): Promise<number> {
	const status = await readFileTextAsync('/proc/self/status', signal);
	if (status) {
		const match = status.match(/^Uid:\s+(\d+)/m);
		if (match) {
			const uid = Number(match[1]);
			if (Number.isFinite(uid) && uid >= 0) return uid;
		}
	}
	const runtimeMatch = paths.runtime().match(/\/run\/user\/(\d+)/);
	if (runtimeMatch) {
		const uid = Number(runtimeMatch[1]);
		if (Number.isFinite(uid) && uid >= 0) return uid;
	}
	return 1000;
}

interface ParsedDdcDisplay {
	bus: number;
	name: string;
	connector: string | null;
}

async function resolveConnectorI2cBus(basePath: string, signal?: AbortSignal): Promise<number | null> {
	const ddcI2cEntries = await listDirNamesAsync(`${basePath}/ddc/i2c-dev`, signal);
	for (const child of ddcI2cEntries) {
		const m = child.match(/^i2c-(\d+)$/);
		if (m) {
			const parsed = Number(m[1]);
			if (Number.isFinite(parsed)) return parsed;
		}
	}

	const children = await listDirNamesAsync(basePath, signal);
	for (const child of children) {
		const m = child.match(/^i2c-(\d+)$/);
		if (m) {
			const parsed = Number(m[1]);
			if (Number.isFinite(parsed)) return parsed;
		}
	}

	try {
		const res = await exec(['readlink', `${basePath}/ddc`], signal ? { signal } : undefined);
		if (res.ok) {
			const m = res.stdout.match(/i2c-(\d+)(?:\/|$|\s)/);
			if (m) {
				const parsed = Number(m[1]);
				if (Number.isFinite(parsed)) return parsed;
			}
		}
	} catch {
		// ignore
	}
	return null;
}

function getConnectorLabel(connector: string): string | null {
	try {
		for (const mon of monitors.all) {
			if (mon.connector !== connector) continue;
			const monModel = mon.model?.trim() ?? '';
			if (monModel) return monModel;
			const mfg = mon.manufacturer?.trim() ?? '';
			if (mfg) return mfg;
		}
	} catch {
		// ignore
	}
	return null;
}

/**
 * Discovers external non-internal I2C bus numbers directly from `/sys/class/drm/card*-<connector>`.
 * Avoids global `ddcutil detect --brief` so the `amdgpu` eDP AUX I2C bus is NEVER probed.
 */
async function discoverExternalDrmI2cBusesAsync(signal?: AbortSignal): Promise<ParsedDdcDisplay[]> {
	const entries = await listDirNamesAsync('/sys/class/drm', signal);
	const found: ParsedDdcDisplay[] = [];
	const seenBuses = new Set<number>();

	for (const entry of entries) {
		const m = entry.match(/^card\d+-(.+)$/);
		if (!m) continue;
		const connector = m[1];
		if (INTERNAL_CONNECTOR_RE.test(connector)) continue;

		const basePath = `/sys/class/drm/${entry}`;
		const statusRaw = await readFileTextAsync(`${basePath}/status`, signal);
		if (!statusRaw || statusRaw.trim().toLowerCase() !== 'connected') continue;

		const bus = await resolveConnectorI2cBus(basePath, signal);
		if (bus === null || seenBuses.has(bus)) continue;
		seenBuses.add(bus);

		const name = getConnectorLabel(connector) || `External (${connector})`;
		found.push({ bus, name, connector });
	}

	return found;
}

function parseDdcVcp10(output: string): { current: number; max: number } | null {
	const briefMatch = output.match(/\bC\s+(\d+)\s+(\d+)/);
	if (briefMatch) {
		const current = Number(briefMatch[1]);
		const max = Number(briefMatch[2]);
		if (Number.isFinite(current) && Number.isFinite(max) && max > 0) {
			return { current, max };
		}
	}
	const verboseMatch = output.match(/current value\s*=\s*(\d+).*?max value\s*=\s*(\d+)/i);
	if (verboseMatch) {
		const current = Number(verboseMatch[1]);
		const max = Number(verboseMatch[2]);
		if (Number.isFinite(current) && Number.isFinite(max) && max > 0) {
			return { current, max };
		}
	}
	return null;
}

type TimerHandle = ReturnType<typeof setTimeout>;

function scheduleOnce(delayMs: number, fn: () => void): TimerHandle {
	return setTimeout(fn, delayMs);
}

function cancelTimerHandle(handle: TimerHandle | null | undefined): void {
	if (handle !== null && handle !== undefined) {
		clearTimeout(handle);
	}
}

class CompositeBrightnessProvider implements BrightnessContract {
	readonly id = 'brightness';
	readonly apiVersion = 1 as const;

	displays = $state.raw<BrightnessDisplay[]>([]);
	primaryPercent = $state(100);
	autoBrightness = $state(false);

	readonly #ctx: ModuleContext;
	/** Always re-read from `ctx.config` so `host:setting-changed` / profile switches apply live. */
	get #cfg(): BrightnessProviderConfig {
		return (this.#ctx.config ?? {}) as BrightnessProviderConfig;
	}

	#started = false;
	#runSeq = 0;
	#abortController: AbortController | null = null;
	#loginSessionPath: string | null = null;

	// Internal backlight monitors & write timestamps
	#backlightMonitorUnsubs: Array<() => void> = [];
	#backlightMaxByDev = new Map<string, number>();
	#unsubUdev: (() => void) | null = null;
	#lastInternalWriteAt = new Map<string, number>();

	// External DDC/CI state
	#supportsDisableLocks: boolean | null = null;
	#ddcProbing = false;
	#ddcReprobeQueued = false;
	#ddcDebounceTimers = new Map<number, TimerHandle>();
	#ddcPendingValues = new Map<number, number>();
	#ddcInFlightBuses = new Set<number>();
	#hotplugDebounceTimer: TimerHandle | null = null;
	#unsubMonitors: (() => void) | null = null;
	#unsubHotplugEvent: (() => void) | null = null;
	#unsubDisplaysRefresh: (() => void) | null = null;
	#unsubResumeEvent: (() => void) | null = null;
	#unsubSystemResumeEvent: (() => void) | null = null;
	#lastResumeSyncAt = 0;

	// ALS Auto-Brightness state
	#unsubAmbientLux: (() => void) | null = null;
	#lastAlsAdjustAt = 0;
	#alsRampTimer: TimerHandle | null = null;
	#alsRampTarget: number | null = null;

	// Session idle dimming / restore state (decoupled from logind-idle via event bus)
	#preDimBrightness: number | null = null;
	#preDimDisplayId: string | null = null;
	#unsubIdleStage: (() => void) | null = null;
	#unsubIdleResumed: (() => void) | null = null;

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

		if (typeof this.#cfg.autoBrightness === 'boolean') {
			this.autoBrightness = this.#cfg.autoBrightness;
		}

		this.#subscribeHotplug(seq);
		this.#subscribeAmbientLight(seq);
		this.#subscribeIdleDimming(seq);

		await Promise.allSettled([
			this.#discoverInternalBacklights(seq),
			this.#resolveLoginSessionPath(seq)
		]);

		if (!this.#started || this.#runSeq !== seq) return;

		// Probe external DDC/CI displays lazily in background so startup never blocks
		if (this.#cfg.ddcEnabled !== false && hasDdcutil()) {
			void this.reprobeExternal();
		}

		// Apply initial ALS reading if autoBrightness is enabled
		if (this.autoBrightness) {
			const inputMode = this.#ctx.useOptional<InputModeContract>('input-mode');
			if (inputMode?.ambientLux !== null && inputMode?.ambientLux !== undefined) {
				this.#handleAmbientLux(inputMode.ambientLux, seq);
			}
		}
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

		this.#restorePreDimBrightness();

		this.#clearBacklightMonitors();
		this.#clearAllDdcTimers();
		cancelTimerHandle(this.#hotplugDebounceTimer);
		this.#hotplugDebounceTimer = null;
		this.#cancelAlsRamp();

		this.#unsubHotplugEvent?.();
		this.#unsubHotplugEvent = null;
		this.#unsubDisplaysRefresh?.();
		this.#unsubDisplaysRefresh = null;
		this.#unsubResumeEvent?.();
		this.#unsubResumeEvent = null;
		this.#unsubSystemResumeEvent?.();
		this.#unsubSystemResumeEvent = null;
		this.#unsubAmbientLux?.();
		this.#unsubAmbientLux = null;
		this.#unsubIdleStage?.();
		this.#unsubIdleStage = null;
		this.#unsubIdleResumed?.();
		this.#unsubIdleResumed = null;

		this.#unsubMonitors?.();
		this.#unsubMonitors = null;

		this.#ddcPendingValues.clear();
		this.#ddcInFlightBuses.clear();
		this.#ddcProbing = false;
		this.#ddcReprobeQueued = false;
	}

	async setDisplay(id: string, percent: number): Promise<void> {
		const target = this.displays.find((d) => d.id === id);
		if (!target) return;

		if (target.kind === 'internal') {
			// Manual adjustment interrupts any active ALS ramp
			this.#cancelAlsRamp();
			const clamped = Math.max(1, Math.min(100, Math.round(percent)));
			await this.#applyInternalBrightness(target.id, target.max, clamped);
			return;
		}

		if (target.kind === 'ddc' && typeof target.bus === 'number') {
			const clamped = Math.max(0, Math.min(100, Math.round(percent)));
			this.#updateDisplayPercent(target.id, clamped);
			const rawVal = Math.max(0, Math.min(target.max, Math.round((clamped / 100) * target.max)));
			this.#scheduleDebouncedDdcWrite(target.bus, rawVal);
		}
	}

	async adjustPrimary(delta: number): Promise<void> {
		const primary = this.#getPrimaryDisplay();
		if (!primary) return;
		const next = primary.percent + delta;
		await this.setDisplay(primary.id, next);
	}

	async setAutoBrightness(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.autoBrightness = next;
		this.#ctx.emit('brightness:auto-brightness', { enabled: next });
		if (!next) {
			this.#cancelAlsRamp();
			return;
		}
		const inputMode = this.#ctx.useOptional<InputModeContract>('input-mode');
		if (inputMode?.ambientLux !== null && inputMode?.ambientLux !== undefined) {
			this.#handleAmbientLux(inputMode.ambientLux, this.#runSeq);
		}
	}

	/**
	 * Re-applies live config (`ddcEnabled`, `ddcDebounceMs`, `alsHysteresisPercent` are re-read on
	 * use; this handles the knobs that need an active transition).
	 */
	applyConfig(): void {
		if (!this.#started) return;
		if (this.#cfg.ddcEnabled === false) {
			this.#clearAllDdcTimers();
			this.#ddcPendingValues.clear();
			cancelTimerHandle(this.#hotplugDebounceTimer);
			this.#hotplugDebounceTimer = null;
			const internalOnly = this.displays.filter((d) => d.kind === 'internal');
			if (internalOnly.length !== this.displays.length) {
				this.displays = internalOnly;
				this.#syncPrimaryPercent();
			}
		} else if (!this.displays.some((d) => d.kind === 'ddc')) {
			void this.reprobeExternal();
		}
	}

	async reprobeExternal(): Promise<void> {
		if (!this.#started || this.#cfg.ddcEnabled === false || !hasDdcutil()) return;

		// Skip `ddcutil detect` completely when only internal eDP/LVDS/DSI panel(s) are connected:
		// probing `/dev/i2c-*` hits the GPU eDP AUX bus and can hard-freeze AMD/Intel eDP PSR displays!
		if (!hasExternalMonitorConnected()) {
			const internalOnly = this.displays.filter((d) => d.kind === 'internal');
			if (internalOnly.length !== this.displays.length) {
				this.displays = internalOnly;
				this.#syncPrimaryPercent();
			}
			return;
		}

		if (this.#ddcProbing) {
			this.#ddcReprobeQueued = true;
			return;
		}

		const seq = this.#runSeq;
		this.#ddcProbing = true;
		try {
			const detected = await discoverExternalDrmI2cBusesAsync(this.#signal);
			if (!this.#started || this.#runSeq !== seq) return;

			if (detected.length === 0) {
				const internalOnly = this.displays.filter((d) => d.kind === 'internal');
				if (internalOnly.length !== this.displays.length) {
					this.displays = internalOnly;
					this.#syncPrimaryPercent();
				}
				return;
			}

			const lockFlag = await this.#getDdcLockArgs();
			if (!this.#started || this.#runSeq !== seq) return;

			const externalDisplays: BrightnessDisplay[] = [];

			// Query VCP 0x10 sequentially ONLY on discovered external non-eDP buses
			for (const mon of detected) {
				if (!this.#started || this.#runSeq !== seq) return;
				try {
					const vcpOut = await execAsync([
						'ddcutil',
						...lockFlag,
						'--bus',
						String(mon.bus),
						'getvcp',
						'10',
						'--brief'
					]);
					if (!this.#started || this.#runSeq !== seq) return;
					const parsed = parseDdcVcp10(vcpOut);
					if (!parsed) continue;
					const max = parsed.max;
					const percent = Math.max(0, Math.min(100, Math.round((parsed.current / parsed.max) * 100)));

					externalDisplays.push({
						id: mon.connector ? `ddc:${mon.connector}` : `ddc:i2c-${mon.bus}`,
						name: mon.name,
						kind: 'ddc',
						percent,
						max,
						bus: mon.bus
					});
				} catch {
					// Monitor does not support DDC/CI VCP 0x10 or lacks i2c-dev permissions
				}
			}

			if (!this.#started || this.#runSeq !== seq) return;
			const internalOnly = this.displays.filter((d) => d.kind === 'internal');
			this.displays = [...internalOnly, ...externalDisplays];
			this.#syncPrimaryPercent();
		} catch {
			// External DRM/DDC discovery failed
		} finally {
			this.#ddcProbing = false;
			if (this.#ddcReprobeQueued && this.#started && this.#runSeq === seq) {
				this.#ddcReprobeQueued = false;
				void this.reprobeExternal();
			}
		}
	}

	// -------------------------------------------------------------------------
	// Internal Backlights (`/sys/class/backlight/*` + logind SetBrightness)
	// -------------------------------------------------------------------------

	async #discoverInternalBacklights(seq: number): Promise<void> {
		this.#clearBacklightMonitors();
		const entries = await listDirNamesAsync('/sys/class/backlight', this.#signal);
		if (!this.#started || this.#runSeq !== seq) return;

		entries.sort((a, b) => {
			const ia = PREFERRED_BACKLIGHT_ORDER.indexOf(a);
			const ib = PREFERRED_BACKLIGHT_ORDER.indexOf(b);
			if (ia >= 0 && ib >= 0) return ia - ib;
			if (ia >= 0) return -1;
			if (ib >= 0) return 1;
			return a.localeCompare(b);
		});

		const internalDisplays: BrightnessDisplay[] = [];
		for (const dev of entries) {
			const [curRaw, maxRaw] = await Promise.all([
				readFileTextAsync(`/sys/class/backlight/${dev}/brightness`, this.#signal),
				readFileTextAsync(`/sys/class/backlight/${dev}/max_brightness`, this.#signal)
			]);
			if (!this.#started || this.#runSeq !== seq) return;
			if (curRaw === null || maxRaw === null) continue;

			const cur = Number(curRaw.trim());
			const max = Number(maxRaw.trim());
			if (!Number.isFinite(cur) || !Number.isFinite(max) || max <= 0) continue;

			const safeMax = max >= 65535 ? 64500 : max;
			internalDisplays.push({
				id: dev,
				name: internalDisplays.length === 0 ? 'Built-in Display' : `Backlight (${dev})`,
				kind: 'internal',
				percent: rawToPerceptualPct(cur, safeMax),
				max: safeMax
			});

			this.#backlightMaxByDev.set(dev, safeMax);
			this.#watchBacklightDevice(dev, safeMax, seq);
		}

		if (internalDisplays.length > 0) {
			this.#startUdevBacklightWatcher(seq);
		}

		const externalOnly = this.displays.filter((d) => d.kind === 'ddc');
		this.displays = [...internalDisplays, ...externalOnly];
		this.#syncPrimaryPercent();
	}

	#startUdevBacklightWatcher(seq: number): void {
		if (this.#unsubUdev) return;
		this.#unsubUdev = udev.watch(['backlight'], (ev) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (ev.action !== 'change') return;
			const dev = String(ev.name ?? '').trim();
			if (!dev) return;
			const safeMax = this.#backlightMaxByDev.get(dev);
			if (!safeMax) return;
			const lastWrite = this.#lastInternalWriteAt.get(dev) ?? 0;
			if (Date.now() - lastWrite < 280) return;

			const rawAttr = ev.getSysfsAttr('brightness') ?? ev.getSysfsAttr('actual_brightness');
			if (rawAttr !== null && rawAttr.trim() !== '') {
				const cur = Number(rawAttr.trim());
				if (Number.isFinite(cur)) {
					this.#updateDisplayPercent(dev, rawToPerceptualPct(cur, safeMax));
					return;
				}
			}
			void readFileTextAsync(`/sys/class/backlight/${dev}/brightness`, this.#signal).then(
				(raw) => {
					if (!this.#started || this.#runSeq !== seq || raw === null) return;
					const cur = Number(raw.trim());
					if (!Number.isFinite(cur)) return;
					this.#updateDisplayPercent(dev, rawToPerceptualPct(cur, safeMax));
				}
			);
		});
	}

	#watchBacklightDevice(dev: string, safeMax: number, seq: number): void {
		try {
			const unsub = watch(`/sys/class/backlight/${dev}/brightness`, () => {
				if (!this.#started || this.#runSeq !== seq) return;
				const lastWrite = this.#lastInternalWriteAt.get(dev) ?? 0;
				if (Date.now() - lastWrite < 350) return;

				void readFileTextAsync(`/sys/class/backlight/${dev}/brightness`, this.#signal).then(
					(raw) => {
						if (!this.#started || this.#runSeq !== seq || raw === null) return;
						const cur = Number(raw.trim());
						if (!Number.isFinite(cur)) return;
						const pct = rawToPerceptualPct(cur, safeMax);
						this.#updateDisplayPercent(dev, pct);
					}
				);
			});
			this.#backlightMonitorUnsubs.push(unsub);
		} catch {
			// sysfs monitor unsupported on this kernel
		}
	}

	#clearBacklightMonitors(): void {
		for (const unsub of this.#backlightMonitorUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#backlightMonitorUnsubs = [];
		this.#backlightMaxByDev.clear();
		this.#unsubUdev?.();
		this.#unsubUdev = null;
	}

	async #resolveLoginSessionPath(seq: number): Promise<void> {
		const session = this.#ctx.useOptional<SessionContract>('session');
		const sid = session?.sessionId;
		if (sid) {
			try {
				const path = await call<string>(
					{
						bus: 'system',
						name: 'org.freedesktop.login1',
						path: '/org/freedesktop/login1',
						iface: 'org.freedesktop.login1.Manager'
					},
					'GetSession',
					[sid],
					[t.str],
					withTimeoutSignal(this.#signal, 2000)
				);
				if (this.#started && this.#runSeq === seq && typeof path === 'string' && path.startsWith('/')) {
					this.#loginSessionPath = path;
					return;
				}
			} catch {
				// fall through
			}
		}

		try {
			const path = await call<string>(
				{
					bus: 'system',
					name: 'org.freedesktop.login1',
					path: '/org/freedesktop/login1',
					iface: 'org.freedesktop.login1.Manager'
				},
				'GetSessionByPID',
				[0],
				[t.u32],
				withTimeoutSignal(this.#signal, 2000)
			);
			if (this.#started && this.#runSeq === seq && typeof path === 'string' && path.startsWith('/')) {
				this.#loginSessionPath = path;
				return;
			}
		} catch {
			// Inside `systemd --user` service, fall back to ListSessions
		}

		try {
			const rows = await call<Array<[string, number, string, string, string]>>(
				{
					bus: 'system',
					name: 'org.freedesktop.login1',
					path: '/org/freedesktop/login1',
					iface: 'org.freedesktop.login1.Manager'
				},
				'ListSessions',
				undefined,
				undefined,
				withTimeoutSignal(this.#signal, 2000)
			);
			if (!this.#started || this.#runSeq !== seq || !Array.isArray(rows)) return;
			const uid = await getCurrentUidAsync(this.#signal);
			if (!this.#started || this.#runSeq !== seq) return;
			const mine = rows.filter((r) => Array.isArray(r) && Number(r[1]) === uid);
			const seated = mine.find((r) => Boolean(r[3])) ?? mine[0];
			if (seated && typeof seated[4] === 'string' && seated[4].startsWith('/')) {
				this.#loginSessionPath = seated[4];
			}
		} catch {
			// Will fall back to /org/freedesktop/login1/session/auto
		}
	}

	async #applyInternalBrightness(device: string, safeMax: number, percent: number): Promise<void> {
		this.#lastInternalWriteAt.set(device, Date.now());
		this.#updateDisplayPercent(device, percent);

		const targetRaw = percent >= 100 ? safeMax : perceptualPctToRaw(percent, safeMax);
		const candidatePaths = this.#loginSessionPath
			? [this.#loginSessionPath, '/org/freedesktop/login1/session/auto']
			: ['/org/freedesktop/login1/session/auto'];

		for (const path of candidatePaths) {
			try {
				await call(
					{
						bus: 'system',
						name: 'org.freedesktop.login1',
						path,
						iface: 'org.freedesktop.login1.Session'
					},
					'SetBrightness',
					['backlight', device, targetRaw],
					[t.str, t.str, t.u32],
					withTimeoutSignal(this.#signal, 2000)
				);
				return;
			} catch {
				// Try next session path
			}
		}

		// Last-resort direct sysfs write (works if user is in `video` group, still zero fork!)
		try {
			await writeText(`/sys/class/backlight/${device}/brightness`, `${targetRaw}\n`, {
				atomic: false,
				signal: this.#signal
			});
		} catch {
			// No permission to write sysfs directly
		}
	}

	// -------------------------------------------------------------------------
	// External DDC/CI Strict 500ms Debounce + Hotplug Re-Probing
	// -------------------------------------------------------------------------

	async #getDdcLockArgs(): Promise<string[]> {
		if (this.#supportsDisableLocks !== null) {
			return this.#supportsDisableLocks ? ['--disable-cross-instance-locks'] : [];
		}
		try {
			const help = await execAsync(['ddcutil', '--help']);
			this.#supportsDisableLocks = help.includes('--disable-cross-instance-locks');
		} catch {
			this.#supportsDisableLocks = false;
		}
		return this.#supportsDisableLocks ? ['--disable-cross-instance-locks'] : [];
	}

	#scheduleDebouncedDdcWrite(bus: number, rawValue: number): void {
		const debounceMs = Math.max(MIN_DDC_DEBOUNCE_MS, Math.round(this.#cfg.ddcDebounceMs ?? MIN_DDC_DEBOUNCE_MS));
		this.#ddcPendingValues.set(bus, rawValue);

		const existing = this.#ddcDebounceTimers.get(bus);
		if (existing) cancelTimerHandle(existing);

		const seq = this.#runSeq;
		const timer = scheduleOnce(debounceMs, () => {
			this.#ddcDebounceTimers.delete(bus);
			if (!this.#started || this.#runSeq !== seq) return;
			void this.#flushDdcBus(bus, seq);
		});
		this.#ddcDebounceTimers.set(bus, timer);
	}

	async #flushDdcBus(bus: number, seq: number): Promise<void> {
		if (this.#ddcInFlightBuses.has(bus)) return;
		const val = this.#ddcPendingValues.get(bus);
		if (val === undefined) return;
		this.#ddcPendingValues.delete(bus);
		this.#ddcInFlightBuses.add(bus);

		try {
			const lockArgs = await this.#getDdcLockArgs();
			if (!this.#started || this.#runSeq !== seq) return;
			await execAsync([
				'ddcutil',
				...lockArgs,
				'--bus',
				String(bus),
				'--noverify',
				'setvcp',
				'10',
				String(val)
			]);
		} catch {
			// DDC write failed (monitor sleeping or unplugged)
		} finally {
			this.#ddcInFlightBuses.delete(bus);
			// If a newer debounced value arrived while I2C write was in flight, flush latest once
			if (this.#started && this.#runSeq === seq && this.#ddcPendingValues.has(bus) && !this.#ddcDebounceTimers.has(bus)) {
				void this.#flushDdcBus(bus, seq);
			}
		}
	}

	#clearAllDdcTimers(): void {
		for (const handle of this.#ddcDebounceTimers.values()) {
			cancelTimerHandle(handle);
		}
		this.#ddcDebounceTimers.clear();
	}

	#subscribeHotplug(seq: number): void {
		const scheduleHotplugReprobe = (delayMs = HOTPLUG_REPROBE_DELAY_MS) => {
			if (!this.#started || this.#runSeq !== seq || this.#cfg.ddcEnabled === false || !hasDdcutil()) {
				return;
			}
			cancelTimerHandle(this.#hotplugDebounceTimer);
			// Wait for monitor I2C/EDID to settle before probing external DDC/CI buses
			this.#hotplugDebounceTimer = scheduleOnce(delayMs, () => {
				this.#hotplugDebounceTimer = null;
				if (this.#started && this.#runSeq === seq) {
					void this.reprobeExternal();
				}
			});
		};

		this.#unsubHotplugEvent = this.#ctx.on('monitor-hotplug', () => {
			scheduleHotplugReprobe();
		});
		this.#unsubDisplaysRefresh = this.#ctx.on('displays:refresh', () => {
			scheduleHotplugReprobe();
		});

		const onSystemResume = () => {
			if (!this.#started || this.#runSeq !== seq) return;
			const now = Date.now();
			if (now - this.#lastResumeSyncAt < 150) return;
			this.#lastResumeSyncAt = now;
			void this.#discoverInternalBacklights(seq);
			if (hasExternalMonitorConnected() || this.displays.some((d) => d.kind === 'ddc')) {
				scheduleHotplugReprobe(RESUME_REPROBE_DELAY_MS);
			}
		};
		this.#unsubResumeEvent = this.#ctx.on('resume', onSystemResume);
		this.#unsubSystemResumeEvent = this.#ctx.on('system:resume', onSystemResume);

		this.#unsubMonitors = monitors.subscribe(() => {
			scheduleHotplugReprobe();
		});
	}

	// -------------------------------------------------------------------------
	// Ambient Light Sensor Auto-Brightness (internal panel ONLY, with hysteresis)
	// -------------------------------------------------------------------------

	#subscribeAmbientLight(seq: number): void {
		this.#unsubAmbientLux = this.#ctx.on('input-mode:ambient-lux', (payload: unknown) => {
			if (!this.#started || this.#runSeq !== seq || !this.autoBrightness) return;
			const lux = Number((payload as { lux?: number } | null)?.lux);
			if (Number.isFinite(lux) && lux >= 0) {
				this.#handleAmbientLux(lux, seq);
			}
		});
	}

	#handleAmbientLux(lux: number, seq: number): void {
		if (!this.autoBrightness || !this.#started || this.#runSeq !== seq) return;
		const internal = this.displays.find((d) => d.kind === 'internal');
		if (!internal) return;

		const targetPct = luxToTargetPercent(lux);
		const hysteresis = Math.max(2, Math.round(this.#cfg.alsHysteresisPercent ?? 5));
		const now = Date.now();

		if (Math.abs(targetPct - internal.percent) < hysteresis) return;
		if (now - this.#lastAlsAdjustAt < ALS_COOLDOWN_MS && this.#alsRampTarget === null) return;

		this.#lastAlsAdjustAt = now;
		this.#startAlsRamp(internal.id, internal.max, targetPct, seq);
	}

	#startAlsRamp(device: string, safeMax: number, targetPct: number, seq: number): void {
		this.#cancelAlsRamp();
		this.#alsRampTarget = targetPct;

		const step = () => {
			this.#alsRampTimer = null;
			if (!this.#started || this.#runSeq !== seq || !this.autoBrightness || this.#alsRampTarget === null) {
				this.#alsRampTarget = null;
				return;
			}
			const currentDisp = this.displays.find((d) => d.id === device && d.kind === 'internal');
			if (!currentDisp) {
				this.#alsRampTarget = null;
				return;
			}

			const diff = this.#alsRampTarget - currentDisp.percent;
			if (Math.abs(diff) <= 1) {
				const finalPct = this.#alsRampTarget;
				this.#alsRampTarget = null;
				if (finalPct !== currentDisp.percent) {
					void this.#applyInternalBrightness(device, safeMax, finalPct);
				}
				return;
			}

			const delta = diff > 0 ? Math.min(2, diff) : Math.max(-2, diff);
			const nextPct = currentDisp.percent + delta;
			void this.#applyInternalBrightness(device, safeMax, nextPct);
			this.#alsRampTimer = scheduleOnce(ALS_STEP_INTERVAL_MS, step);
		};

		this.#alsRampTimer = scheduleOnce(ALS_STEP_INTERVAL_MS, step);
	}

	#cancelAlsRamp(): void {
		cancelTimerHandle(this.#alsRampTimer);
		this.#alsRampTimer = null;
		this.#alsRampTarget = null;
	}

	// -------------------------------------------------------------------------
	// Session Idle Dimming & Restore (subscribes to `session:idle-stage` / `session:idle-resumed`)
	// -------------------------------------------------------------------------

	#subscribeIdleDimming(seq: number): void {
		this.#unsubIdleStage = this.#ctx.on('session:idle-stage', (payload: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			const stage = (payload as { stage?: string } | null)?.stage;
			if (stage !== 'dim') return;
			const internal = this.displays.find((d) => d.kind === 'internal');
			if (internal && this.#preDimBrightness === null && internal.percent > 18) {
				this.#preDimBrightness = internal.percent;
				this.#preDimDisplayId = internal.id;
				void this.setDisplay(internal.id, 15).catch(() => {});
			}
		});
		this.#unsubIdleResumed = this.#ctx.on('session:idle-resumed', () => {
			if (!this.#started || this.#runSeq !== seq) return;
			this.#restorePreDimBrightness();
		});
	}

	#restorePreDimBrightness(): void {
		if (this.#preDimBrightness === null || !this.#preDimDisplayId) return;
		const pct = this.#preDimBrightness;
		const id = this.#preDimDisplayId;
		this.#preDimBrightness = null;
		this.#preDimDisplayId = null;
		void this.setDisplay(id, pct).catch(() => {});
	}

	// -------------------------------------------------------------------------
	// State helpers
	// -------------------------------------------------------------------------

	#getPrimaryDisplay(): BrightnessDisplay | undefined {
		return this.displays.find((d) => d.kind === 'internal') ?? this.displays[0];
	}

	#updateDisplayPercent(id: string, percent: number): void {
		let changed = false;
		const next = this.displays.map((d) => {
			if (d.id !== id) return d;
			if (d.percent === percent) return d;
			changed = true;
			return { ...d, percent };
		});
		if (changed) {
			this.displays = next;
			this.#syncPrimaryPercent();
			this.#ctx.emit('brightness:changed', { id, percent });
		}
	}

	#syncPrimaryPercent(): void {
		const primary = this.#getPrimaryDisplay();
		if (primary && this.primaryPercent !== primary.percent) {
			this.primaryPercent = primary.percent;
		}
	}
}

async function probeBrightnessAvailable(): Promise<boolean> {
	const backlights = await listDirNamesAsync('/sys/class/backlight');
	if (backlights.length > 0) return true;
	return hasDdcutil();
}

export const brightnessModule: ModuleBehavior = {
	probe: probeBrightnessAvailable,
	async start(ctx: ModuleContext) {
		const instance = new CompositeBrightnessProvider(ctx);
		await instance.start();
		ctx.provide<BrightnessContract>('brightness', instance);
		// Live settings: DDC/CI enable toggle applies immediately; debounce + ALS hysteresis are re-read on use.
		const ownKeys = new Set(['ddcEnabled', 'ddcDebounceMs', 'alsHysteresisPercent']);
		ctx.scope.add(
			ctx.on('host:setting-changed', (ev) => {
				if (ev.moduleId === ctx.id && ownKeys.has(ev.key)) instance.applyConfig();
			})
		);
		ctx.scope.add(ctx.on('host:config-applied', () => instance.applyConfig()));
		const emitBrightness = ctx.register?.('toast', {
			id: 'brightness',
			kind: 'meter',
			label: 'Brightness',
			icon: 'brightness_medium',
			maxValue: 100,
			singleton: true
		});
		let prevPct: number | null = null;
		const stopOsd = $effect.root(() => {
			$effect(() => {
				const pct = instance.primaryPercent;
				if (prevPct !== null && prevPct !== pct) {
					const icon = pct <= 25 ? 'brightness_low' : pct <= 65 ? 'brightness_medium' : 'brightness_high';
					emitBrightness?.({ icon, value: pct, displayText: `${Math.round(pct)}%` });
				}
				prevPct = pct;
			});
		});
		return () => {
			stopOsd();
			return instance.stop();
		};
	}
};

export default brightnessModule;
