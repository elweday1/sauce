/**
 * Module-local reactive state for the standalone `osd` module.
 * Consumes ONLY `#host` and pure provider types — ZERO cross-module imports.
 */

import type { ModuleContext } from '#host';
import type { AudioContract } from '#modules/pipewire/types';
import type { BrightnessContract } from '#modules/brightness/types';
import type { CompositorContract } from '#modules/niri/types';
import type { HardwareContract } from '#modules/rog-z13/types';
import type { InputModeContract } from '#modules/tablet-sensors/types';
import type { MediaContract } from '#modules/mpris/types';
import type { NetworkContract } from '#modules/nm/types';

export type OsdKind = 'meter' | 'info' | 'media';

export interface OsdPayload {
	readonly kind: OsdKind;
	readonly icon: string;
	readonly label: string;
	readonly subtitle?: string;
	readonly artPath?: string | null;
	readonly value: number; // 0..150 (clamped to bar 0..100 or overdrive)
	readonly maxValue?: number;
	readonly displayText?: string;
	readonly muted?: boolean;
	readonly danger?: boolean;
	readonly announceText?: string;
}

class OsdModuleStore {
	ctx = $state.raw<ModuleContext | null>(null);
	visible = $state(false);
	seq = $state(0);
	flashActive = $state(false);
	flashTone = $state<'accent' | 'danger'>('accent');
	current = $state<OsdPayload>({
		kind: 'meter',
		icon: 'volume_up',
		label: 'Volume',
		value: 0,
		maxValue: 100,
		displayText: '0%',
		muted: false,
		danger: false
	});

	#hideTimer: ReturnType<typeof setTimeout> | null = null;
	#flashTimer: ReturnType<typeof setTimeout> | null = null;

	get visualFlashEnabled(): boolean {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = cfg?.visualFlash ?? cfg?.['visual-flash'];
		return raw === true || raw === 'true' || raw === 'on';
	}

	get defaultTimeoutMs(): number {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = Number(cfg?.timeoutMs ?? cfg?.['timeout-ms']);
		return Number.isFinite(raw) && raw >= 300 ? Math.min(15_000, Math.round(raw)) : 1900;
	}

	get volumeStep(): number {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = Number(cfg?.volumeStep ?? cfg?.['volume-step']);
		return Number.isFinite(raw) && raw > 0 ? Math.min(50, Math.round(raw)) : 5;
	}

	get brightnessStep(): number {
		const cfg = this.ctx?.config as Record<string, unknown> | undefined;
		const raw = Number(cfg?.brightnessStep ?? cfg?.['brightness-step']);
		return Number.isFinite(raw) && raw > 0 ? Math.min(50, Math.round(raw)) : 5;
	}

	bindContext(ctx: ModuleContext): () => void {
		this.ctx = ctx;
		return () => {
			this.hide();
			if (this.ctx === ctx) this.ctx = null;
		};
	}

	getAudio(explicitCtx?: ModuleContext): AudioContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<AudioContract>('audio');
	}

	getBrightness(explicitCtx?: ModuleContext): BrightnessContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<BrightnessContract>('brightness');
	}

	getHardware(explicitCtx?: ModuleContext): HardwareContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<HardwareContract>('hardware');
	}

	getCompositor(explicitCtx?: ModuleContext): CompositorContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<CompositorContract>('compositor');
	}

	getMedia(explicitCtx?: ModuleContext): MediaContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<MediaContract>('media');
	}

	getNetwork(explicitCtx?: ModuleContext): NetworkContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<NetworkContract>('network');
	}

	getInputMode(explicitCtx?: ModuleContext): InputModeContract | undefined {
		return (explicitCtx ?? this.ctx)?.useOptional<InputModeContract>('input-mode');
	}

	show(payload: OsdPayload, durationMs?: number): void {
		const effectiveDuration =
			typeof durationMs === 'number' && Number.isFinite(durationMs)
				? durationMs
				: this.defaultTimeoutMs;
		const maxVal = payload.maxValue && payload.maxValue > 0 ? payload.maxValue : 100;
		const clampedVal = Math.max(0, Math.min(maxVal, Math.round(payload.value)));
		this.current = {
			...payload,
			value: clampedVal,
			maxValue: maxVal
		};
		this.seq += 1;
		this.visible = true;

		if (this.#hideTimer !== null) {
			clearTimeout(this.#hideTimer);
		}
		this.#hideTimer = setTimeout(() => {
			this.#hideTimer = null;
			this.visible = false;
		}, Math.max(600, effectiveDuration));
	}

	showVolume(percent: number, muted: boolean, overdriveEnabled = false): void {
		const rounded = Math.max(0, Math.min(overdriveEnabled ? 150 : 100, Math.round(percent)));
		const icon =
			muted || rounded === 0
				? 'volume_off'
				: rounded < 35
					? 'volume_mute'
					: rounded < 70
						? 'volume_down'
						: 'volume_up';
		this.show({
			kind: 'meter',
			icon,
			label: muted ? 'Audio muted' : 'Volume',
			value: muted ? 0 : rounded,
			maxValue: overdriveEnabled && rounded > 100 ? 150 : 100,
			displayText: muted ? 'Mute' : `${rounded}%`,
			muted,
			danger: muted || rounded > 100,
			announceText: muted ? 'Volume muted' : `Volume ${rounded} percent`
		});
	}

	showMic(percent: number, muted: boolean): void {
		const rounded = Math.max(0, Math.min(100, Math.round(percent)));
		this.show({
			kind: 'meter',
			icon: muted ? 'mic_off' : 'mic',
			label: muted ? 'Microphone muted' : 'Microphone',
			value: muted ? 0 : rounded,
			maxValue: 100,
			displayText: muted ? 'Mute' : `${rounded}%`,
			muted,
			danger: muted,
			announceText: muted ? 'Microphone muted' : `Microphone ${rounded} percent`
		});
	}

	showBrightness(percent: number): void {
		const rounded = Math.max(0, Math.min(100, Math.round(percent)));
		const icon =
			rounded < 30 ? 'brightness_low' : rounded < 70 ? 'brightness_medium' : 'brightness_high';
		this.show({
			kind: 'meter',
			icon,
			label: 'Brightness',
			value: rounded,
			maxValue: 100,
			displayText: `${rounded}%`,
			announceText: `Brightness ${rounded} percent`
		});
	}

	showKbdBacklight(level: number, max: number): void {
		const safeMax = Math.max(1, max);
		const pct = Math.max(0, Math.min(100, Math.round((level / safeMax) * 100)));
		this.show({
			kind: 'meter',
			icon: level <= 0 ? 'keyboard_hide' : 'keyboard',
			label: 'Keyboard Backlight',
			value: pct,
			maxValue: 100,
			displayText: level <= 0 ? 'Off' : `${pct}%`,
			muted: level <= 0,
			announceText:
				level <= 0 ? 'Keyboard backlight off' : `Keyboard backlight ${pct} percent`
		});
	}

	showPowerProfile(profile: string): void {
		const meta: Record<string, { icon: string; label: string }> = {
			'power-saver': { icon: 'eco', label: 'Power Saver' },
			balanced: { icon: 'balance', label: 'Balanced' },
			performance: { icon: 'bolt', label: 'Performance' }
		};
		const m = meta[profile] ?? { icon: 'bolt', label: profile };
		this.show({
			kind: 'info',
			icon: m.icon,
			label: 'Power Profile',
			value: 100,
			displayText: m.label,
			announceText: `Power profile ${m.label}`
		});
	}

	showKeyboardLayout(layoutName: string): void {
		const clean = layoutName.trim() || 'Layout';
		const short = clean.length <= 4 ? clean.toUpperCase() : clean.slice(0, 18);
		this.show(
			{
				kind: 'info',
				icon: 'language',
				label: 'Keyboard Layout',
				value: 100,
				displayText: short,
				announceText: `Keyboard layout ${clean}`
			},
			1500
		);
	}

	showMedia(title: string, playing: boolean, artist = '', artPath: string | null = null): void {
		const statusText = playing ? 'Playing' : 'Paused';
		this.show(
			{
				kind: 'media',
				icon: playing ? 'play_arrow' : 'pause',
				label: title || statusText,
				subtitle: artist ? `${artist} · ${statusText}` : statusText,
				artPath,
				value: 0,
				displayText: statusText,
				muted: !playing,
				danger: false,
				announceText: `${statusText}: ${title || 'Media'}`
			},
			2100
		);
	}

	showAudioOutput(deviceName: string, icon = 'headphones'): void {
		const clean = deviceName.trim() || 'Audio Output';
		this.show(
			{
				kind: 'info',
				icon,
				label: 'Audio Output',
				value: 100,
				displayText: clean.length > 22 ? `${clean.slice(0, 21)}…` : clean,
				announceText: `Audio output ${clean}`
			},
			1800
		);
	}

	showAirplaneMode(enabled: boolean): void {
		this.show({
			kind: 'info',
			icon: enabled ? 'airplanemode_active' : 'airplanemode_inactive',
			label: 'Airplane Mode',
			value: enabled ? 100 : 0,
			displayText: enabled ? 'Airplane On' : 'Airplane Off',
			muted: !enabled,
			announceText: enabled ? 'Airplane mode on' : 'Airplane mode off'
		});
	}

	showTouchpad(enabled: boolean): void {
		this.show(
			{
				kind: 'info',
				icon: enabled ? 'touchpad_mouse' : 'do_not_touch',
				label: 'Touchpad',
				value: enabled ? 100 : 0,
				displayText: enabled ? 'Touchpad On' : 'Touchpad Off',
				muted: !enabled,
				danger: !enabled,
				announceText: enabled ? 'Touchpad enabled' : 'Touchpad disabled'
			},
			1600
		);
	}

	showCustom(icon: string, label: string, rawValue?: string): void {
		const trimmedIcon = (icon || 'info').trim() || 'info';
		const trimmedLabel = (label || '').trim() || 'Status';
		if (rawValue !== undefined && rawValue !== '') {
			const num = Number(rawValue);
			if (Number.isFinite(num)) {
				const pct = Math.max(0, Math.min(150, Math.round(num)));
				this.show({
					kind: 'meter',
					icon: trimmedIcon,
					label: trimmedLabel,
					value: pct,
					maxValue: pct > 100 ? 150 : 100,
					displayText: `${pct}%`,
					danger: pct > 100,
					announceText: `${trimmedLabel} ${pct} percent`
				});
				return;
			}
			this.show({
				kind: 'info',
				icon: trimmedIcon,
				label: trimmedLabel,
				value: 100,
				displayText: rawValue,
				announceText: `${trimmedLabel}: ${rawValue}`
			});
			return;
		}
		this.show({
			kind: 'info',
			icon: trimmedIcon,
			label: trimmedLabel,
			value: 100,
			displayText: trimmedLabel,
			announceText: trimmedLabel
		});
	}

	triggerVisualFlash(tone: 'accent' | 'danger' = 'accent', force = false): void {
		if (!force && !this.visualFlashEnabled) return;
		this.flashTone = tone;
		this.flashActive = true;
		if (this.#flashTimer !== null) {
			clearTimeout(this.#flashTimer);
		}
		this.#flashTimer = setTimeout(() => {
			this.#flashTimer = null;
			this.flashActive = false;
		}, 280);
	}

	hide(): void {
		if (this.#hideTimer !== null) {
			clearTimeout(this.#hideTimer);
			this.#hideTimer = null;
		}
		if (this.#flashTimer !== null) {
			clearTimeout(this.#flashTimer);
			this.#flashTimer = null;
		}
		this.visible = false;
		this.flashActive = false;
	}
}

export const osdStore = new OsdModuleStore();
