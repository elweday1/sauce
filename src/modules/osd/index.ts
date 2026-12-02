/**
 * Standalone OSD Module (`src/modules/osd/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { getGI, SignalScope } from '#gtk';
import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { osdStore, type OsdPayload } from './state.svelte.ts';

function watchKeyboardLockStates(): () => void {
	const Gdk = getGI('Gdk', '4.0');
	if (!Gdk?.Display?.get_default) return () => {};

	const rootScope = new SignalScope();
	let kbdScope: SignalScope | null = null;
	let boundKbd: any = null;
	let prevCaps: boolean | null = null;
	let prevNum: boolean | null = null;
	let prevScroll: boolean | null = null;

	const readCaps = (dev: any): boolean | null => {
		try {
			if (typeof dev?.get_caps_lock_state === 'function') {
				return Boolean(dev.get_caps_lock_state());
			}
			if (typeof dev?.caps_lock_state === 'boolean') {
				return dev.caps_lock_state;
			}
		} catch {
			// ignore
		}
		return null;
	};

	const readNum = (dev: any): boolean | null => {
		try {
			if (typeof dev?.get_num_lock_state === 'function') {
				return Boolean(dev.get_num_lock_state());
			}
			if (typeof dev?.num_lock_state === 'boolean') {
				return dev.num_lock_state;
			}
		} catch {
			// ignore
		}
		return null;
	};

	const readScroll = (dev: any): boolean | null => {
		try {
			if (typeof dev?.get_scroll_lock_state === 'function') {
				return Boolean(dev.get_scroll_lock_state());
			}
			if (typeof dev?.scroll_lock_state === 'boolean') {
				return dev.scroll_lock_state;
			}
		} catch {
			// ignore
		}
		return null;
	};

	const bindKeyboard = (seat: any) => {
		let kbd: any = null;
		try {
			kbd = seat?.get_keyboard?.() ?? null;
		} catch {
			kbd = null;
		}
		if (kbd === boundKbd) return;
		kbdScope?.dispose();
		kbdScope = null;
		boundKbd = kbd;
		if (!kbd || typeof kbd.connect !== 'function') {
			prevCaps = null;
			prevNum = null;
			prevScroll = null;
			return;
		}

		prevCaps = readCaps(kbd);
		prevNum = readNum(kbd);
		prevScroll = readScroll(kbd);
		const scope = new SignalScope();
		kbdScope = scope;

		try {
			scope.connect(kbd, 'notify::caps-lock-state', () => {
				const next = readCaps(kbd);
				if (next === null) return;
				if (prevCaps !== null && next !== prevCaps) {
					osdStore.show(
						{
							kind: 'info',
							icon: 'keyboard_capslock',
							label: 'Caps Lock',
							value: next ? 100 : 0,
							displayText: next ? 'Caps Lock On' : 'Caps Lock Off',
							muted: !next,
							announceText: next ? 'Caps Lock on' : 'Caps Lock off'
						},
						1400
					);
				}
				prevCaps = next;
			});
		} catch {
			// Property not supported on this GdkDevice backend
		}

		try {
			scope.connect(kbd, 'notify::num-lock-state', () => {
				const next = readNum(kbd);
				if (next === null) return;
				if (prevNum !== null && next !== prevNum) {
					osdStore.show(
						{
							kind: 'info',
							icon: 'dialpad',
							label: 'Num Lock',
							value: next ? 100 : 0,
							displayText: next ? 'Num Lock On' : 'Num Lock Off',
							muted: !next,
							announceText: next ? 'Num Lock on' : 'Num Lock off'
						},
						1400
					);
				}
				prevNum = next;
			});
		} catch {
			// Property not supported on this GdkDevice backend
		}

		try {
			scope.connect(kbd, 'notify::scroll-lock-state', () => {
				const next = readScroll(kbd);
				if (next === null) return;
				if (prevScroll !== null && next !== prevScroll) {
					osdStore.show(
						{
							kind: 'info',
							icon: 'swap_vert',
							label: 'Scroll Lock',
							value: next ? 100 : 0,
							displayText: next ? 'Scroll Lock On' : 'Scroll Lock Off',
							muted: !next,
							announceText: next ? 'Scroll Lock on' : 'Scroll Lock off'
						},
						1400
					);
				}
				prevScroll = next;
			});
		} catch {
			// Property not supported on this GdkDevice backend
		}
	};

	try {
		const seat = Gdk.Display.get_default()?.get_default_seat?.();
		if (seat) {
			bindKeyboard(seat);
			if (typeof seat.connect === 'function') {
				rootScope.connect(seat, 'device-added', () => bindKeyboard(seat));
				rootScope.connect(seat, 'device-removed', () => bindKeyboard(seat));
			}
		}
	} catch {
		// Headless / unavailable GdkSeat
	}

	return () => {
		kbdScope?.dispose();
		kbdScope = null;
		boundKbd = null;
		rootScope.dispose();
	};
}

export const osdModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./OsdOverlay.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'osd',
		page: 'workspace/capture',
		groups: [
			{
				id: 'osd-feedback',
				page: 'workspace/capture',
				title: 'On-Screen Display (OSD)',
				order: 20,
				fields: [
					owned.slider('timeoutMs', 1900, {
						label: 'OSD Timeout',
						description: 'Duration before the volume and brightness overlay fades out',
						icon: 'timer',
						min: 800,
						max: 5000,
						step: 100,
						unit: 'ms',
						keywords: ['osd', 'timeout', 'duration', 'overlay']
					}),
					owned.slider('volumeStep', 5, {
						label: 'Volume Step',
						description: 'Percentage change per volume key press',
						icon: 'volume_up',
						min: 1,
						max: 15,
						step: 1,
						unit: '%',
						keywords: ['osd', 'volume', 'step', 'audio', 'keys']
					}),
					owned.slider('brightnessStep', 5, {
						label: 'Brightness Step',
						description: 'Percentage change per brightness key press',
						icon: 'brightness_medium',
						min: 1,
						max: 15,
						step: 1,
						unit: '%',
						keywords: ['osd', 'brightness', 'step', 'display', 'keys']
					}),
					owned.toggle('visualFlash', false, {
						label: 'Visual Alert Flash',
						description: 'Show a subtle screen-edge flash for alerts and audio cues',
						icon: 'flash_on',
						keywords: ['osd', 'flash', 'visual', 'alert', 'accessibility', 'hearing'],
						alsoIn: ['accessibility/vision']
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext) {
		const unbind = osdStore.bindContext(ctx);
		const unwatchLocks = watchKeyboardLockStates();
		const unsubShow = ctx.on('osd:show', (payload) => {
			if (!payload || typeof payload !== 'object') return;
			const p = payload as Partial<OsdPayload> & { durationMs?: number };
			osdStore.show(
				{
					kind: p.kind ?? 'info',
					icon: p.icon ?? 'info',
					label: p.label ?? '',
					subtitle: p.subtitle,
					artPath: p.artPath,
					value: typeof p.value === 'number' ? p.value : 100,
					maxValue: p.maxValue,
					displayText: p.displayText,
					muted: p.muted,
					danger: p.danger,
					announceText: p.announceText
				},
				p.durationMs
			);
		});
		const unsubHide = ctx.on('osd:hide', () => osdStore.hide());
		const unsubLock = ctx.on('lock:engaged', () => osdStore.hide());
		const unsubFlash = ctx.on('osd:visual-flash', (payload: any) => {
			const tone = payload?.tone === 'danger' ? 'danger' : 'accent';
			const force = Boolean(payload?.force);
			osdStore.triggerVisualFlash(tone, force);
		});
		const unsubCriticalNotif = ctx.on('notifications:critical', () => {
			osdStore.triggerVisualFlash('accent', false);
		});

		return () => {
			unwatchLocks();
			unsubShow();
			unsubHide();
			unsubLock();
			unsubFlash();
			unsubCriticalNotif();
			unbind();
		};
	},

	ipc() {
		return {
			show(icon?: string, label?: string, value?: string) {
				if (!icon && !label) {
					throw new Error('osd show requires <icon> <label> [value]');
				}
				osdStore.showCustom(icon || 'info', label || '', value);
				return { visible: osdStore.visible, current: osdStore.current };
			},

			hide() {
				osdStore.hide();
				return { visible: false };
			},

			status() {
				return {
					visible: osdStore.visible,
					current: osdStore.current,
					timeoutMs: osdStore.defaultTimeoutMs,
					volumeStep: osdStore.volumeStep,
					brightnessStep: osdStore.brightnessStep
				};
			}
		};
	}
};

export default osdModule;
