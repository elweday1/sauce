/**
 * 2-in-1 / ROG Flow Z13 Tablet Ergonomics & Direct IIO Accelerometer Auto-Rotate Service.
 *
 * - Reads `/sys/bus/iio/devices/iio:device*` (`in_accel_{x,y,z}_raw`) directly in-process
 *   with zero subprocesses and zero external daemon requirement (`iio-sensor-proxy` optional).
 * - Only polls the accelerometer when `autoRotate` is enabled (0.00% CPU when locked).
 * - Uses 2-sample hysteresis & flat-table deadzone so moving the tablet never jitters orientation.
 * - Supports `tabletMode` (larger touch targets across bar & popovers + `tablet-mode` hook).
 */

import { getGI, readFileText } from 'svelte-gjs';
import { readShellState, writeShellState } from '../shell/lib/state-store.js';
import { displays } from './displays.svelte.ts';
import { shellHooks } from './hooks.svelte.ts';
import { osd } from './osd.svelte.ts';

export type ScreenOrientation = 'normal' | '90' | '180' | '270';

interface PersistedTabletState {
	autoRotate: boolean;
	tabletMode: boolean;
}

function findAccelerometerDir(): string | null {
	const GLib = getGI('GLib', '2.0');
	const base = '/sys/bus/iio/devices';
	if (!GLib?.Dir?.open) return null;
	try {
		const dir = GLib.Dir.open(base, 0);
		let name: string | null;
		while ((name = dir.read_name()) !== null) {
			if (!name.startsWith('iio:device')) continue;
			const full = `${base}/${name}`;
			if (GLib.file_test(`${full}/in_accel_x_raw`, GLib.FileTest.EXISTS)) {
				dir.close?.();
				return full;
			}
		}
		dir.close?.();
	} catch {
		// no iio sysfs
	}
	return null;
}

function solveOrientationFromAccel(x: number, y: number, z: number): ScreenOrientation | null {
	const mag = Math.hypot(x, y, z);
	if (!Number.isFinite(mag) || mag < 100) return null;
	// Normalize to [-1, 1] gravity components; ignore when lying nearly flat on a desk
	const nx = x / mag;
	const ny = y / mag;
	const nz = z / mag;
	if (Math.abs(nz) > 0.84) return null;

	const ax = Math.abs(nx);
	const ay = Math.abs(ny);
	if (ay > ax && ay > 0.45) {
		return ny < 0 ? 'normal' : '180';
	}
	if (ax > ay && ax > 0.45) {
		return nx < 0 ? '90' : '270';
	}
	return null;
}

export class TabletService {
	readonly accelDir: string | null = findAccelerometerDir();
	readonly hasAccelerometer: boolean = this.accelDir !== null;

	autoRotate = $state(false);
	tabletMode = $state(false);
	orientation = $state<ScreenOrientation>('normal');

	#pollTimer: ReturnType<typeof setInterval> | null = null;
	#candidateOrientation: ScreenOrientation | null = null;
	#candidateHits = 0;

	constructor() {
		const saved = readShellState<Partial<PersistedTabletState>>('tablet_state.json', {});
		this.autoRotate = Boolean(saved.autoRotate && this.hasAccelerometer);
		this.tabletMode = Boolean(saved.tabletMode);
		if (this.autoRotate) this.#startPolling();
	}

	#persist(): void {
		writeShellState('tablet_state.json', {
			autoRotate: this.autoRotate,
			tabletMode: this.tabletMode
		});
	}

	#startPolling(): void {
		this.#stopPolling();
		if (!this.accelDir || !this.autoRotate) return;
		this.#pollTimer = setInterval(() => this.#sampleAccelerometer(), 750);
	}

	#stopPolling(): void {
		if (this.#pollTimer) {
			clearInterval(this.#pollTimer);
			this.#pollTimer = null;
		}
		this.#candidateOrientation = null;
		this.#candidateHits = 0;
	}

	#sampleAccelerometer(): void {
		if (!this.accelDir || !this.autoRotate) return;
		const x = Number((readFileText(`${this.accelDir}/in_accel_x_raw`) ?? 'NaN').trim());
		const y = Number((readFileText(`${this.accelDir}/in_accel_y_raw`) ?? 'NaN').trim());
		const z = Number((readFileText(`${this.accelDir}/in_accel_z_raw`) ?? 'NaN').trim());
		const next = solveOrientationFromAccel(x, y, z);
		if (!next || next === this.orientation) {
			this.#candidateOrientation = null;
			this.#candidateHits = 0;
			return;
		}
		if (this.#candidateOrientation === next) {
			this.#candidateHits++;
			if (this.#candidateHits >= 2) {
				this.#candidateHits = 0;
				this.#candidateOrientation = null;
				this.applyOrientation(next);
			}
		} else {
			this.#candidateOrientation = next;
			this.#candidateHits = 1;
		}
	}

	applyOrientation(next: ScreenOrientation): void {
		this.orientation = next;
		const internal = displays.outputs.find((o) => o.isInternal) ?? displays.outputs[0];
		if (!internal) return;
		const deg = next === 'normal' ? 0 : (Number(next) as 90 | 180 | 270);
		displays.setTransform(internal.name, deg);
		osd.showInfo('screen_rotation', 'Rotation', next === 'normal' ? 'Landscape' : `${next}°`);
	}

	setAutoRotate(enabled: boolean): void {
		if (!this.hasAccelerometer && enabled) {
			osd.showInfo('screen_lock_rotation', 'Auto-Rotate', 'No Sensor');
			return;
		}
		this.autoRotate = enabled;
		this.#persist();
		if (enabled) this.#startPolling();
		else this.#stopPolling();
		osd.showInfo(
			enabled ? 'screen_rotation' : 'screen_lock_rotation',
			'Auto-Rotate',
			enabled ? 'On' : 'Locked'
		);
	}

	toggleAutoRotate(): boolean {
		this.setAutoRotate(!this.autoRotate);
		return this.autoRotate;
	}

	setTabletMode(active: boolean): void {
		if (this.tabletMode === active) return;
		this.tabletMode = active;
		this.#persist();
		shellHooks.emit('tablet-mode', { active, orientation: this.orientation });
		osd.showInfo(active ? 'tablet_mac' : 'laptop_mac', 'Touch Mode', active ? 'Tablet' : 'Desktop');
	}

	toggleTabletMode(): boolean {
		this.setTabletMode(!this.tabletMode);
		return this.tabletMode;
	}

	stop(): void {
		this.#stopPolling();
	}
}

export const tabletService = new TabletService();
