/**
 * Niri Display Manager & DDC/CI Monitor Service (Svelte 5 reactive class).
 *
 * Inspired by `felri/display-manager-plugin-niri-dank-linux`:
 * - Lists every Niri output (`niri msg -j outputs`) with resolution, refresh rate, scale, VRR, and transform
 * - Toggles outputs on/off (guarding against disabling the last active display)
 * - Adjusts mode (`WxH@Hz`), scale (`0.50`–`3.00`), VRR, and rotation live via `niri msg output`
 * - Routes brightness per display: internal panels (`eDP-*`/`LVDS-*`/`DSI-*`) use kernel backlight
 *   via `control.setBrightness()`; external monitors use `ddcutil` VCP 0x10 (brightness) & 0x12 (contrast)
 * - Probes `ddcutil detect` lazily in background so opening Control Center never stutters
 */

import { execAsync, getGI } from 'svelte-gjs';
import { control } from './control.svelte.ts';
import { sendNiriSocketRequest } from './niri.svelte.ts';
import { toast } from './toast.svelte.ts';

export interface DisplayMode {
	index: number;
	width: number;
	height: number;
	refreshRateMhz: number;
	refreshHz: number;
	label: string;
	isPreferred: boolean;
}

export interface DisplayOutput {
	name: string;
	make: string;
	model: string;
	enabled: boolean;
	isInternal: boolean;
	modes: DisplayMode[];
	currentModeIndex: number;
	scale: number;
	transform: string;
	vrrSupported: boolean;
	vrrEnabled: boolean;
	logicalWidth: number;
	logicalHeight: number;
	ddcBus: number | null;
	ddcBrightness: number | null;
	ddcContrast: number | null;
}

const TRANSFORMS = ['normal', '90', '180', '270'] as const;

function isInternalConnector(name: string): boolean {
	return /^(eDP|LVDS|DSI)/i.test(name);
}

function normalizeTransform(t: string | undefined): string {
	const lower = (t || 'normal').toLowerCase();
	if (lower.includes('270')) return '270';
	if (lower.includes('180')) return '180';
	if (lower.includes('90')) return '90';
	return 'normal';
}

function formatModeLabel(w: number, h: number, mhz: number): string {
	const hz = Math.round(mhz / 1000);
	return `${w}×${h} · ${hz}Hz`;
}

export class DisplaysService {
	outputs = $state<DisplayOutput[]>([]);
	loading = $state(false);
	ddcProbed = $state(false);

	#ddcBusByConnector = new Map<string, number>();
	#ddcValues = new Map<number, { brightness: number; contrast: number }>();
	#ddcTimers = new Map<string, ReturnType<typeof setTimeout>>();

	get enabledCount(): number {
		return this.outputs.filter((o) => o.enabled).length;
	}

	async refresh(probeDdc = false): Promise<void> {
		this.loading = true;
		try {
			let parsed: Record<string, any> | null = null;
			try {
				const sockRes = await sendNiriSocketRequest('Outputs');
				if (sockRes?.Outputs && typeof sockRes.Outputs === 'object') {
					parsed = sockRes.Outputs;
				}
			} catch {
				// fallback to CLI
			}
			if (!parsed) {
				const raw = await execAsync(['niri', 'msg', '-j', 'outputs']);
				parsed = JSON.parse(raw) as Record<string, any>;
			}
			const list: DisplayOutput[] = Object.values(parsed).map((o: any) => {
				const name = String(o.name ?? '');
				const rawModes: any[] = Array.isArray(o.modes) ? o.modes : [];
				const modes: DisplayMode[] = rawModes.map((m, idx) => {
					const w = Number(m.width ?? 0);
					const h = Number(m.height ?? 0);
					const mhz = Number(m.refresh_rate ?? 60000);
					return {
						index: idx,
						width: w,
						height: h,
						refreshRateMhz: mhz,
						refreshHz: +(mhz / 1000).toFixed(2),
						label: formatModeLabel(w, h, mhz),
						isPreferred: Boolean(m.is_preferred)
					};
				});
				const logical = o.logical ?? null;
				const enabled = logical !== null && o.current_mode !== null;
				const bus = this.#ddcBusByConnector.get(name) ?? null;
				const ddcVal = bus !== null ? this.#ddcValues.get(bus) : undefined;
				return {
					name,
					make: String(o.make ?? '').trim(),
					model: String(o.model ?? '').trim(),
					enabled,
					isInternal: isInternalConnector(name),
					modes,
					currentModeIndex: typeof o.current_mode === 'number' ? o.current_mode : 0,
					scale: Number(logical?.scale ?? 1),
					transform: normalizeTransform(logical?.transform),
					vrrSupported: Boolean(o.vrr_supported),
					vrrEnabled: Boolean(o.vrr_enabled),
					logicalWidth: Number(logical?.width ?? 0),
					logicalHeight: Number(logical?.height ?? 0),
					ddcBus: bus,
					ddcBrightness: ddcVal?.brightness ?? null,
					ddcContrast: ddcVal?.contrast ?? null
				};
			});
			list.sort((a, b) => Number(b.isInternal) - Number(a.isInternal) || a.name.localeCompare(b.name));
			this.outputs = list;

			if ((probeDdc || !this.ddcProbed) && list.some((o) => !o.isInternal)) {
				this.probeDdcInBackground();
			} else if (!this.ddcProbed) {
				this.ddcProbed = true;
			}
		} catch {
			// Niri not running or unsupported compositor
		} finally {
			this.loading = false;
		}
	}

	probeDdcInBackground(): void {
		const GLib = getGI('GLib', '2.0');
		if (!GLib?.find_program_in_path?.('ddcutil')) {
			this.ddcProbed = true;
			return;
		}
		this.ddcProbed = true;
		execAsync(['ddcutil', 'detect', '--brief'])
			.then(async (out) => {
				const blocks = out.split(/\n\s*\n/);
				for (const blk of blocks) {
					if (!/^Display\s+\d+/m.test(blk)) continue;
					const busMatch = blk.match(/\/dev\/i2c-(\d+)/);
					const connMatch = blk.match(/DRM connector:\s*card\d+-(.+)/i);
					if (!busMatch || !connMatch) continue;
					const bus = Number(busMatch[1]);
					const connector = connMatch[1].trim();
					this.#ddcBusByConnector.set(connector, bus);
					await this.#readDdcVcp(bus);
				}
				this.#syncDdcIntoOutputs();
			})
			.catch(() => {});
	}

	async #readDdcVcp(bus: number): Promise<void> {
		let brightness = 75;
		let contrast = 50;
		try {
			const bOut = await execAsync(['ddcutil', '--bus', String(bus), '--terse', 'getvcp', '10']);
			const bm = bOut.match(/C\s+(\d+)\s+(\d+)/);
			if (bm && Number(bm[2]) > 0) brightness = Math.round((Number(bm[1]) / Number(bm[2])) * 100);
		} catch {
			// ignore
		}
		try {
			const cOut = await execAsync(['ddcutil', '--bus', String(bus), '--terse', 'getvcp', '12']);
			const cm = cOut.match(/C\s+(\d+)\s+(\d+)/);
			if (cm && Number(cm[2]) > 0) contrast = Math.round((Number(cm[1]) / Number(cm[2])) * 100);
		} catch {
			// ignore
		}
		this.#ddcValues.set(bus, { brightness, contrast });
	}

	#syncDdcIntoOutputs(): void {
		this.outputs = this.outputs.map((o) => {
			const bus = this.#ddcBusByConnector.get(o.name) ?? o.ddcBus;
			const val = bus !== null ? this.#ddcValues.get(bus) : undefined;
			return {
				...o,
				ddcBus: bus,
				ddcBrightness: val?.brightness ?? o.ddcBrightness,
				ddcContrast: val?.contrast ?? o.ddcContrast
			};
		});
	}

	async togglePower(name: string): Promise<void> {
		const target = this.outputs.find((o) => o.name === name);
		if (!target) return;
		if (target.enabled && this.enabledCount <= 1) {
			toast.warn('Display Protected', 'Cannot disable the last active display');
			return;
		}
		const action = target.enabled ? 'off' : 'on';
		try {
			await execAsync(['niri', 'msg', 'output', name, action]);
			setTimeout(() => this.refresh(), 200);
		} catch {
			toast.error('Display Error', `Failed to turn ${name} ${action}`);
		}
	}

	async setMode(name: string, mode: DisplayMode): Promise<void> {
		const hz = (mode.refreshRateMhz / 1000).toFixed(3);
		const spec = `${mode.width}x${mode.height}@${hz}`;
		try {
			await execAsync(['niri', 'msg', 'output', name, 'mode', spec]);
			setTimeout(() => this.refresh(), 200);
		} catch {
			toast.error('Display Mode Failed', `Could not apply ${mode.label}`);
		}
	}

	async setScale(name: string, scale: number): Promise<void> {
		const clamped = Math.max(0.5, Math.min(3.0, Math.round(scale * 4) / 4));
		try {
			await execAsync(['niri', 'msg', 'output', name, 'scale', String(clamped)]);
			this.outputs = this.outputs.map((o) => (o.name === name ? { ...o, scale: clamped } : o));
			setTimeout(() => this.refresh(), 200);
		} catch {
			toast.error('Display Scale Failed', `Could not set scale ${clamped}×`);
		}
	}

	stepScale(name: string, delta: number): void {
		const target = this.outputs.find((o) => o.name === name);
		if (!target) return;
		this.setScale(name, target.scale + delta);
	}

	async toggleVrr(name: string): Promise<void> {
		const target = this.outputs.find((o) => o.name === name);
		if (!target || !target.vrrSupported) return;
		const next = !target.vrrEnabled;
		try {
			await execAsync(['niri', 'msg', 'output', name, 'vrr', next ? 'on' : 'off']);
			this.outputs = this.outputs.map((o) => (o.name === name ? { ...o, vrrEnabled: next } : o));
		} catch {
			toast.error('VRR Failed', `Could not toggle VRR on ${name}`);
		}
	}

	async cycleTransform(name: string): Promise<void> {
		const target = this.outputs.find((o) => o.name === name);
		if (!target) return;
		const idx = TRANSFORMS.indexOf(target.transform as (typeof TRANSFORMS)[number]);
		const next = TRANSFORMS[(idx + 1) % TRANSFORMS.length];
		await this.setTransform(name, next === 'normal' ? 0 : (Number(next) as 90 | 180 | 270));
	}

	async setTransform(name: string, deg: 0 | 90 | 180 | 270): Promise<void> {
		const next = deg === 0 ? 'normal' : String(deg);
		try {
			await execAsync(['niri', 'msg', 'output', name, 'transform', next]);
			this.outputs = this.outputs.map((o) => (o.name === name ? { ...o, transform: next } : o));
		} catch {
			toast.error('Rotation Failed', `Could not rotate ${name}`);
		}
	}

	setOutputBrightness(output: DisplayOutput, pct: number): void {
		const clamped = Math.max(5, Math.min(100, Math.round(pct)));
		if (output.isInternal) {
			control.setBrightness(clamped);
			return;
		}
		if (output.ddcBus === null) return;
		const bus = output.ddcBus;
		const cur = this.#ddcValues.get(bus) ?? { brightness: clamped, contrast: 50 };
		this.#ddcValues.set(bus, { ...cur, brightness: clamped });
		this.#syncDdcIntoOutputs();
		this.#debouncedDdc(bus, '10', clamped);
	}

	setOutputContrast(output: DisplayOutput, pct: number): void {
		const clamped = Math.max(0, Math.min(100, Math.round(pct)));
		if (output.ddcBus === null) return;
		const bus = output.ddcBus;
		const cur = this.#ddcValues.get(bus) ?? { brightness: 75, contrast: clamped };
		this.#ddcValues.set(bus, { ...cur, contrast: clamped });
		this.#syncDdcIntoOutputs();
		this.#debouncedDdc(bus, '12', clamped);
	}

	#debouncedDdc(bus: number, vcp: '10' | '12', val: number): void {
		const key = `${bus}:${vcp}`;
		const prev = this.#ddcTimers.get(key);
		if (prev) clearTimeout(prev);
		this.#ddcTimers.set(
			key,
			setTimeout(() => {
				this.#ddcTimers.delete(key);
				execAsync(['ddcutil', '--bus', String(bus), '--noverify', 'setvcp', vcp, String(val)]).catch(() => {});
			}, 120)
		);
	}
}

export const displays = new DisplaysService();
