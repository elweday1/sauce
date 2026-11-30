/**
 * Floating OSD (On-Screen Display) state service (Svelte 5 reactive class).
 * Reacts to volume, mic mute, brightness, media & power profile changes with zero idle overhead.
 */

import { shouldAutoOpen } from '../lib/theme.js';

export type OsdKind = 'volume' | 'mic' | 'brightness' | 'media' | 'info';

export interface OsdPayload {
	kind: OsdKind;
	icon: string;
	label: string;
	subtitle?: string;
	artPath?: string | null;
	value: number; // 0..100
	displayText?: string;
	muted?: boolean;
	danger?: boolean;
}

export class OsdService {
	visible = $state(false);
	current = $state<OsdPayload>({
		kind: 'volume',
		icon: 'volume_up',
		label: 'Volume',
		value: 68,
		displayText: '68%',
		muted: false,
		danger: false
	});

	#hideTimer: ReturnType<typeof setTimeout> | null = null;
	#autoPreview = shouldAutoOpen('osd');

	constructor() {
		if (this.#autoPreview) {
			setTimeout(() => {
				this.showVolume(68, false);
			}, 450);
		}
	}

	show(payload: OsdPayload, durationMs = 1900) {
		this.current = {
			...payload,
			value: Math.max(0, Math.min(100, Math.round(payload.value)))
		};
		this.visible = true;
		if (this.#hideTimer) clearTimeout(this.#hideTimer);
		if (!this.#autoPreview) {
			this.#hideTimer = setTimeout(() => {
				this.visible = false;
				this.#hideTimer = null;
			}, durationMs);
		}
	}

	showVolume(percent: number, muted: boolean) {
		const icon =
			muted || percent === 0
				? 'volume_off'
				: percent < 35
					? 'volume_mute'
					: percent < 70
						? 'volume_down'
						: 'volume_up';
		this.show({
			kind: 'volume',
			icon,
			label: muted ? 'Audio Muted' : 'Volume',
			value: muted ? 0 : percent,
			displayText: muted ? 'Mute' : `${Math.round(percent)}%`,
			muted,
			danger: muted
		});
	}

	showMic(percent: number, muted: boolean) {
		this.show({
			kind: 'mic',
			icon: muted ? 'mic_off' : 'mic',
			label: muted ? 'Microphone Muted' : 'Microphone',
			value: muted ? 0 : percent,
			displayText: muted ? 'Mute' : `${Math.round(percent)}%`,
			muted,
			danger: muted
		});
	}

	showBrightness(percent: number) {
		const icon =
			percent < 30 ? 'brightness_low' : percent < 70 ? 'brightness_medium' : 'brightness_high';
		this.show({
			kind: 'brightness',
			icon,
			label: 'Brightness',
			value: percent,
			displayText: `${Math.round(percent)}%`,
			muted: false,
			danger: false
		});
	}

	showMedia(title: string, playing: boolean, artist = '', artPath: string | null = null) {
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
				danger: false
			},
			2100
		);
	}

	showMediaAction(
		icon: string,
		actionLabel: string,
		title: string,
		artist = '',
		artPath: string | null = null
	) {
		this.show(
			{
				kind: 'media',
				icon,
				label: title || actionLabel,
				subtitle: artist ? `${artist} · ${actionLabel}` : actionLabel,
				artPath,
				value: 0,
				displayText: actionLabel,
				muted: false,
				danger: false
			},
			2100
		);
	}

	showPowerProfile(profile: string) {
		const meta: Record<string, { icon: string; label: string; pct: number }> = {
			'power-saver': { icon: 'eco', label: 'Power Saver', pct: 33 },
			balanced: { icon: 'balance', label: 'Balanced', pct: 66 },
			performance: { icon: 'bolt', label: 'Performance', pct: 100 }
		};
		const m = meta[profile] ?? { icon: 'bolt', label: profile, pct: 66 };
		this.show({
			kind: 'info',
			icon: m.icon,
			label: 'Power Profile',
			value: m.pct,
			displayText: m.label,
			muted: false,
			danger: false
		});
	}

	showInfo(icon: string, label: string, displayText = '') {
		this.show({
			kind: 'info',
			icon,
			label,
			value: 100,
			displayText,
			muted: false,
			danger: false
		});
	}

	showKbdBrightness(percent: number) {
		this.show({
			kind: 'brightness',
			icon: percent <= 0 ? 'keyboard_hide' : 'keyboard',
			label: 'Keyboard Backlight',
			value: percent,
			displayText: percent <= 0 ? 'Off' : `${Math.round(percent)}%`,
			muted: percent <= 0,
			danger: false
		});
	}

	showKeyboardLayout(shortCode: string, fullName: string) {
		this.show(
			{
				kind: 'info',
				icon: 'language',
				label: fullName || 'Keyboard Layout',
				value: 100,
				displayText: shortCode.toUpperCase(),
				muted: false,
				danger: false
			},
			1400
		);
	}

	showAudioOutput(deviceName: string, icon = 'headphones') {
		this.show(
			{
				kind: 'info',
				icon,
				label: 'Audio Output',
				value: 100,
				displayText: deviceName.length > 22 ? `${deviceName.slice(0, 21)}…` : deviceName,
				muted: false,
				danger: false
			},
			1800
		);
	}

	showAirplaneMode(enabled: boolean) {
		this.show({
			kind: 'info',
			icon: enabled ? 'airplanemode_active' : 'airplanemode_inactive',
			label: 'Airplane Mode',
			value: enabled ? 100 : 0,
			displayText: enabled ? 'On' : 'Off',
			muted: !enabled,
			danger: false
		});
	}

	showCapsLock(on: boolean) {
		this.show(
			{
				kind: 'info',
				icon: 'keyboard_capslock',
				label: 'Caps Lock',
				value: on ? 100 : 0,
				displayText: on ? 'ON' : 'Off',
				muted: !on,
				danger: false
			},
			1200
		);
	}

	hide() {
		if (this.#hideTimer) {
			clearTimeout(this.#hideTimer);
			this.#hideTimer = null;
		}
		this.visible = false;
	}
}

export const osd = new OsdService();
