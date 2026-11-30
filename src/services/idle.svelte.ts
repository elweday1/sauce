/**
 * Native Wayland Idle & Auto-Lock Service (`ext-idle-notify-v1`, Svelte 5 reactive class).
 *
 * Features:
 * - Separate AC vs. Battery idle profiles (automatically switches when plugging/unplugging charger!)
 * - Pre-lock screen dimming stage (`--dim=<sec>`): dims backlight smoothly to 15% and restores exact
 *   previous brightness immediately on activity/resume.
 * - Auto-lock (`lockService.lock()`), DPMS (`niri.powerOffMonitors()`), and optional auto-suspend.
 * - Zero-CPU native `dist/native/shell-idle` Wayland helper respecting fullscreen inhibitors.
 */

import { execAsync, getGI } from 'svelte-gjs';
import { readShellState, writeShellState } from '../shell/lib/state-store.js';
import { lockService } from './lock.svelte.ts';
import { niri } from './niri.svelte.ts';
import { control, systemService } from './control.svelte.ts';
import { batteryService } from './battery.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';

export interface IdleProfileTimeouts {
	dimTimeoutSec: number;
	lockTimeoutSec: number;
	dpmsTimeoutSec: number;
	suspendTimeoutSec: number;
}

export interface IdleConfig {
	enabled: boolean;
	dimTimeoutSec: number;
	lockTimeoutSec: number;
	dpmsTimeoutSec: number;
	suspendTimeoutSec: number;
	ac: IdleProfileTimeouts;
	battery: IdleProfileTimeouts;
}

const DEFAULT_AC: IdleProfileTimeouts = {
	dimTimeoutSec: 300, // 5 min
	lockTimeoutSec: 600, // 10 min
	dpmsTimeoutSec: 900, // 15 min
	suspendTimeoutSec: 0 // never auto-suspend on AC
};

const DEFAULT_BATTERY: IdleProfileTimeouts = {
	dimTimeoutSec: 120, // 2 min
	lockTimeoutSec: 180, // 3 min
	dpmsTimeoutSec: 240, // 4 min
	suspendTimeoutSec: 900 // 15 min
};

const DEFAULT_CONFIG: IdleConfig = {
	enabled: true,
	dimTimeoutSec: 240,
	lockTimeoutSec: 300,
	dpmsTimeoutSec: 420,
	suspendTimeoutSec: 0,
	ac: { ...DEFAULT_AC },
	battery: { ...DEFAULT_BATTERY }
};

function findIdleHelper(): string | null {
	const GLib = getGI('GLib', '2.0');
	if (!GLib?.file_test) return null;
	const prog = (globalThis as any).imports?.system?.programPath;
	const candidates: string[] = [];
	if (prog) {
		const dir = GLib.path_get_dirname(prog);
		candidates.push(`${dir}/native/shell-idle`, `${dir}/../dist/native/shell-idle`);
	}
	for (const c of candidates) {
		if (GLib.file_test(c, GLib.FileTest.IS_EXECUTABLE)) return c;
	}
	return null;
}

export class IdleService {
	config = $state<IdleConfig>({
		...DEFAULT_CONFIG,
		ac: { ...DEFAULT_AC },
		battery: { ...DEFAULT_BATTERY }
	});
	running = $state(false);
	paused = $state(false);
	lastStage = $state<string>('active');
	activeProfile = $state<'ac' | 'battery'>('ac');

	#proc: any = null;
	#cancellable: any = null;
	#preDimBrightness: number | null = null;
	#powerHookRegistered = false;

	constructor() {
		const persisted = readShellState<Partial<IdleConfig>>('idle_state.json', {});
		this.config = {
			enabled: persisted.enabled ?? DEFAULT_CONFIG.enabled,
			dimTimeoutSec: persisted.dimTimeoutSec ?? DEFAULT_CONFIG.dimTimeoutSec,
			lockTimeoutSec: persisted.lockTimeoutSec ?? DEFAULT_CONFIG.lockTimeoutSec,
			dpmsTimeoutSec: persisted.dpmsTimeoutSec ?? DEFAULT_CONFIG.dpmsTimeoutSec,
			suspendTimeoutSec: persisted.suspendTimeoutSec ?? DEFAULT_CONFIG.suspendTimeoutSec,
			ac: { ...DEFAULT_AC, ...(persisted.ac ?? {}) },
			battery: { ...DEFAULT_BATTERY, ...(persisted.battery ?? {}) }
		};
	}

	#persist() {
		writeShellState('idle_state.json', $state.snapshot(this.config));
	}

	#currentTimeouts(): IdleProfileTimeouts {
		const bat = batteryService.current;
		const onBattery = bat.present && !bat.pluggedIn;
		this.activeProfile = onBattery ? 'battery' : 'ac';
		return onBattery ? this.config.battery : this.config.ac;
	}

	#restoreBrightnessIfDimmed() {
		if (this.#preDimBrightness !== null) {
			const prev = this.#preDimBrightness;
			this.#preDimBrightness = null;
			systemService.setBrightnessQuiet(prev);
		}
	}

	#handleEvent(ev: { event?: string; stage?: string }) {
		if (!ev?.event) return;
		if (ev.event === 'ready') {
			this.running = true;
			return;
		}
		if (ev.event === 'resumed') {
			this.lastStage = 'active';
			this.#restoreBrightnessIfDimmed();
			lockService.cancelDpmsFade();
			niri.powerOnMonitors();
			return;
		}
		if (ev.event === 'idle') {
			if (this.paused || control.current.idleInhibitor) return;
			this.lastStage = ev.stage ?? 'idle';
			if (ev.stage === 'dim') {
				const cur = systemService.brightness;
				if (this.#preDimBrightness === null && cur > 18) {
					this.#preDimBrightness = cur;
					systemService.setBrightnessQuiet(15);
				}
			} else if (ev.stage === 'lock') {
				if (!lockService.isActive) lockService.lock();
			} else if (ev.stage === 'dpms') {
				niri.powerOffMonitors();
			} else if (ev.stage === 'suspend') {
				execAsync(['systemctl', 'suspend']).catch(() => {});
			}
		}
	}

	stop() {
		this.#restoreBrightnessIfDimmed();
		if (this.#cancellable) {
			try {
				this.#cancellable.cancel();
			} catch {
				// ignore
			}
			this.#cancellable = null;
		}
		if (this.#proc) {
			try {
				this.#proc.force_exit?.();
			} catch {
				// ignore
			}
			this.#proc = null;
		}
		this.running = false;
	}

	start() {
		if (!this.#powerHookRegistered) {
			this.#powerHookRegistered = true;
			shellHooks.on(
				'power-source',
				() => {
					if (this.config.enabled && !this.paused) this.start();
				},
				'idle-ac-battery-switch'
			);
		}

		this.stop();
		if (!this.config.enabled || this.paused) return;

		const t = this.#currentTimeouts();
		if (
			t.dimTimeoutSec <= 0 &&
			t.lockTimeoutSec <= 0 &&
			t.dpmsTimeoutSec <= 0 &&
			t.suspendTimeoutSec <= 0
		) {
			return;
		}

		const helper = findIdleHelper();
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!helper || !Gio?.Subprocess || !Gio?.DataInputStream) return;

		const argv = [helper];
		if (t.dimTimeoutSec > 0) argv.push(`--dim=${Math.round(t.dimTimeoutSec)}`);
		if (t.lockTimeoutSec > 0) argv.push(`--lock=${Math.round(t.lockTimeoutSec)}`);
		if (t.dpmsTimeoutSec > 0) argv.push(`--dpms=${Math.round(t.dpmsTimeoutSec)}`);
		if (t.suspendTimeoutSec > 0) argv.push(`--suspend=${Math.round(t.suspendTimeoutSec)}`);

		try {
			const child = new Gio.Subprocess({
				argv,
				flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_SILENCE
			});
			child.init(null);
			this.#proc = child;
			this.#cancellable = new Gio.Cancellable();

			const stdout = new Gio.DataInputStream({ base_stream: child.get_stdout_pipe() });
			const decoder = new TextDecoder();

			const readNext = () => {
				if (this.#proc !== child) return;
				stdout.read_line_async(
					GLib.PRIORITY_DEFAULT_IDLE ?? 200,
					this.#cancellable,
					(_s: any, res: any) => {
						try {
							const [lineBytes] = stdout.read_line_finish(res);
							if (!lineBytes) {
								if (this.#proc === child) this.running = false;
								return;
							}
							const raw = decoder.decode(lineBytes).trim();
							if (raw) {
								try {
									this.#handleEvent(JSON.parse(raw));
								} catch {
									// ignore malformed line
								}
							}
							readNext();
						} catch {
							if (this.#proc === child) this.running = false;
						}
					}
				);
			};
			readNext();
		} catch {
			this.stop();
		}
	}

	pause() {
		this.paused = true;
		this.stop();
	}

	resume() {
		this.paused = false;
		this.start();
	}

	setTimeouts(lockSec: number, dpmsSec: number, suspendSec = 0, dimSec?: number) {
		const cleanLock = Math.max(0, Math.round(lockSec));
		const cleanDpms = Math.max(0, Math.round(dpmsSec));
		const cleanSuspend = Math.max(0, Math.round(suspendSec));
		const cleanDim =
			dimSec !== undefined
				? Math.max(0, Math.round(dimSec))
				: cleanLock > 45
					? cleanLock - 45
					: 0;
		const profile: IdleProfileTimeouts = {
			dimTimeoutSec: cleanDim,
			lockTimeoutSec: cleanLock,
			dpmsTimeoutSec: cleanDpms,
			suspendTimeoutSec: cleanSuspend
		};
		this.config = {
			...this.config,
			enabled: cleanDim > 0 || cleanLock > 0 || cleanDpms > 0 || cleanSuspend > 0,
			dimTimeoutSec: cleanDim,
			lockTimeoutSec: cleanLock,
			dpmsTimeoutSec: cleanDpms,
			suspendTimeoutSec: cleanSuspend,
			ac: { ...profile },
			battery: { ...profile }
		};
		this.#persist();
		this.start();
	}

	applyKdlConfig(kdlIdle: {
		enabled: boolean;
		lockTimeoutSec: number;
		dpmsTimeoutSec: number;
		suspendTimeoutSec: number;
	}) {
		const lockSec = Math.max(0, Math.round(kdlIdle.lockTimeoutSec));
		const dpmsSec = Math.max(0, Math.round(kdlIdle.dpmsTimeoutSec));
		const suspendSec = Math.max(0, Math.round(kdlIdle.suspendTimeoutSec));
		const dimSec = lockSec > 45 ? lockSec - 45 : 0;
		this.config = {
			enabled: kdlIdle.enabled,
			dimTimeoutSec: dimSec,
			lockTimeoutSec: lockSec,
			dpmsTimeoutSec: dpmsSec,
			suspendTimeoutSec: suspendSec,
			ac: {
				dimTimeoutSec: dimSec > 0 ? Math.round(dimSec * 1.5) : 0,
				lockTimeoutSec: lockSec > 0 ? Math.round(lockSec * 1.5) : 0,
				dpmsTimeoutSec: dpmsSec > 0 ? Math.round(dpmsSec * 1.5) : 0,
				suspendTimeoutSec: 0
			},
			battery: {
				dimTimeoutSec: dimSec,
				lockTimeoutSec: lockSec,
				dpmsTimeoutSec: dpmsSec,
				suspendTimeoutSec: suspendSec
			}
		};
		if (this.running) this.start();
	}
}

export const idleService = new IdleService();
