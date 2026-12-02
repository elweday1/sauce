/**
 * Standardized 180 Hz Wayland Layer-Shell Modal Enter/Exit Transition (`src/ui/lib/modal-transition.ts`).
 *
 * Ensures every glass modal overlay (`Launcher`, `WindowSwitcher`, `PowerMenu`, `Wallpaper`,
 * `KeybindsHud`, `Polkit`):
 * 1. Mounts un-entered and waits for Wayland `'map'` + 2 frame-clock ticks before applying
 *    `.entered` so CSS scale/translate/opacity transitions NEVER snap on cold open.
 * 2. Animates exit smoothly, clearing GTK widget opacity (`set_opacity(0)`) right before unmount
 *    so Wayland `ext-background-effect-v1` glass blur dissolves cleanly with zero ghost frame.
 * 3. Respects `isReducedMotion()` strictly (instant open/close when reduced motion is active).
 */

import { getGI, isReducedMotion, setup, SignalScope } from '#gtk';
import { applyA11yToWindow } from './a11y-state.ts';

export interface ModalTransitionOptions {
	/** Exit animation duration in ms before unmounting the modal surface (default `155`). */
	exitDurationMs?: number;
	/** Delay in ms before zeroing blur target opacity during exit (default `120`). */
	blurFadeMs?: number;
	/** Optional callback fired once the modal finishes entering (good for focus/announcements). */
	onEntered?: () => void;
	/** Optional callback fired when exit completes and the window unmounts. */
	onHidden?: () => void;
}

export interface ModalTransitionController {
	/** Reactive-friendly callbacks for Svelte components managing `windowVisible`, `entered`, `closing`. */
	attachWindow: ReturnType<typeof setup>;
	attachDialog: ReturnType<typeof setup>;
	syncOpen: (open: boolean) => void;
	dispose: () => void;
}

export function createModalTransition(
	callbacks: {
		getOpen: () => boolean;
		setWindowVisible: (v: boolean) => void;
		getWindowVisible: () => boolean;
		setEntered: (v: boolean) => void;
		setClosing: (v: boolean) => void;
		getClosing: () => boolean;
	},
	options: ModalTransitionOptions = {}
): ModalTransitionController {
	const exitDurationMs = options.exitDurationMs ?? 155;
	const blurFadeMs = options.blurFadeMs ?? Math.max(40, exitDurationMs - 35);

	let dialogWidget: any = null;
	let closeAnimTimer: ReturnType<typeof setTimeout> | null = null;
	let closeBlurTimer: ReturnType<typeof setTimeout> | null = null;
	let enterFallbackTimer: ReturnType<typeof setTimeout> | null = null;

	function clearTimers() {
		if (closeAnimTimer) {
			clearTimeout(closeAnimTimer);
			closeAnimTimer = null;
		}
		if (closeBlurTimer) {
			clearTimeout(closeBlurTimer);
			closeBlurTimer = null;
		}
		if (enterFallbackTimer) {
			clearTimeout(enterFallbackTimer);
			enterFallbackTimer = null;
		}
	}

	function syncOpen(open: boolean) {
		clearTimers();
		if (open) {
			const wasVisible = callbacks.getWindowVisible();
			callbacks.setClosing(false);
			try {
				dialogWidget?.set_opacity?.(1);
			} catch {
				// ignore
			}
			if (isReducedMotion() || wasVisible) {
				callbacks.setWindowVisible(true);
				callbacks.setEntered(true);
				queueMicrotask(() => options.onEntered?.());
			} else {
				callbacks.setEntered(false);
				callbacks.setWindowVisible(true);
			}
		} else if (callbacks.getWindowVisible()) {
			if (isReducedMotion()) {
				callbacks.setEntered(false);
				callbacks.setClosing(false);
				callbacks.setWindowVisible(false);
				options.onHidden?.();
			} else {
				callbacks.setEntered(false);
				callbacks.setClosing(true);
				closeBlurTimer = setTimeout(() => {
					closeBlurTimer = null;
					if (callbacks.getClosing()) {
						try {
							dialogWidget?.set_opacity?.(0);
						} catch {
							// ignore
						}
					}
				}, blurFadeMs);
				closeAnimTimer = setTimeout(() => {
					closeAnimTimer = null;
					callbacks.setWindowVisible(false);
					callbacks.setClosing(false);
					options.onHidden?.();
				}, exitDurationMs);
			}
		}
	}

	const attachDialog = setup((w: any) => {
		dialogWidget = w;
		return () => {
			if (dialogWidget === w) dialogWidget = null;
		};
	});

	const attachWindow = setup((win: any) => {
		applyA11yToWindow(win);
		const GLib = getGI('GLib', '2.0');
		const scope = new SignalScope();
		let tickId: number | null = null;
		let started = false;

		const clearTick = () => {
			if (tickId !== null) {
				const id = tickId;
				tickId = null;
				try {
					win.remove_tick_callback?.(id);
				} catch {
					// ignore
				}
			}
			if (enterFallbackTimer) {
				clearTimeout(enterFallbackTimer);
				enterFallbackTimer = null;
			}
		};

		const commitEnter = () => {
			clearTick();
			if (!callbacks.getOpen()) return;
			try {
				dialogWidget?.set_opacity?.(1);
			} catch {
				// ignore
			}
			callbacks.setEntered(true);
			queueMicrotask(() => options.onEntered?.());
		};

		const scheduleEnter = () => {
			if (started || !callbacks.getOpen()) return;
			started = true;
			if (isReducedMotion()) {
				commitEnter();
				return;
			}
			if (typeof win.add_tick_callback === 'function') {
				let frames = 0;
				win.queue_draw?.();
				tickId = win.add_tick_callback(() => {
					frames += 1;
					if (frames >= 2) {
						tickId = null;
						commitEnter();
						return GLib?.SOURCE_REMOVE ?? false;
					}
					win.queue_draw?.();
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}
			enterFallbackTimer = setTimeout(commitEnter, 48);
		};

		scope.connect(win, 'map', scheduleEnter);
		if (win.get_mapped?.()) scheduleEnter();
		scope.add(clearTick);

		return () => scope.dispose();
	});

	return {
		attachWindow,
		attachDialog,
		syncOpen,
		dispose: clearTimers
	};
}
