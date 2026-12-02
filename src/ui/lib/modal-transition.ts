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
	/** Entrance alpha duration in ms when compositor `wp_alpha_modifier_v1` is active (default `180`). */
	enterDurationMs?: number;
	/** Exit animation duration in ms before unmounting the modal surface (default `155`). */
	exitDurationMs?: number;
	/** Delay in ms before zeroing blur target opacity during CSS fallback exit (default `120`). */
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
	const enterDurationMs = options.enterDurationMs ?? 180;
	const exitDurationMs = options.exitDurationMs ?? 155;
	const blurFadeMs = options.blurFadeMs ?? Math.max(40, exitDurationMs - 35);

	let windowWidget: any = null;
	let dialogWidget: any = null;
	let alphaDriver: any = null;
	let alphaTickId: number | null = null;
	let currentAlpha = 0;
	let closeAnimTimer: ReturnType<typeof setTimeout> | null = null;
	let closeBlurTimer: ReturnType<typeof setTimeout> | null = null;
	let enterFallbackTimer: ReturnType<typeof setTimeout> | null = null;

	function stopAlphaTick() {
		if (alphaTickId !== null && windowWidget) {
			const id = alphaTickId;
			alphaTickId = null;
			try {
				windowWidget.remove_tick_callback?.(id);
			} catch {
				// ignore
			}
		} else {
			alphaTickId = null;
		}
	}

	function setDriverAlpha(alpha: number) {
		const clamped = Math.max(0, Math.min(1, alpha));
		currentAlpha = clamped;
		if (!alphaDriver) return;
		try {
			alphaDriver.set_opacity?.(clamped);
			windowWidget?.queue_draw?.();
		} catch {
			// ignore
		}
	}

	function animateCompositorAlpha(from: number, to: number, durationMs: number, easeIn: boolean) {
		stopAlphaTick();
		if (!alphaDriver || !windowWidget) return;
		if (durationMs <= 0 || isReducedMotion() || typeof windowWidget.add_tick_callback !== 'function') {
			setDriverAlpha(to);
			return;
		}
		const GLib = getGI('GLib', '2.0');
		const startMs = Date.now();
		setDriverAlpha(from);
		alphaTickId = windowWidget.add_tick_callback(() => {
			if (!alphaDriver || !windowWidget) {
				alphaTickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const t = Math.max(0, Math.min(1, (Date.now() - startMs) / durationMs));
			const eased = easeIn ? t * t * t : 1 - (1 - t) * (1 - t) * (1 - t);
			setDriverAlpha(from + (to - from) * eased);
			if (t >= 1) {
				alphaTickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

	function clearTimers() {
		stopAlphaTick();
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
				if (alphaDriver) {
					animateCompositorAlpha(isReducedMotion() ? 1 : currentAlpha, 1, enterDurationMs, false);
				}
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
				if (alphaDriver) {
					// Smooth GPU-synchronized surface + m3-glass.glsl fade via wp_alpha_modifier_v1
					animateCompositorAlpha(currentAlpha > 0 ? currentAlpha : 1, 0, exitDurationMs, true);
				} else {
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
				}
				closeAnimTimer = setTimeout(() => {
					closeAnimTimer = null;
					stopAlphaTick();
					callbacks.setWindowVisible(false);
					callbacks.setClosing(false);
					options.onHidden?.();
				}, exitDurationMs);
			}
		}
	}

	const attachDialog = setup((w: any) => {
		dialogWidget = w;
		if (alphaDriver) {
			try {
				w.add_css_class?.('compositor-alpha-surface');
			} catch {
				// ignore
			}
		}
		return () => {
			if (dialogWidget === w) dialogWidget = null;
		};
	});

	const attachWindow = setup((win: any) => {
		windowWidget = win;
		applyA11yToWindow(win);
		const GLib = getGI('GLib', '2.0');
		const Gtk = getGI('Gtk', '4.0');
		const scope = new SignalScope();
		let tickId: number | null = null;
		let started = false;
		let localDriver: any = null;
		let localOverlay: any = null;

		const ensureAlphaDriver = () => {
			if (localDriver || isReducedMotion()) return;
			if (!Gtk?.Box || !win.has_css_class?.('compositor-alpha')) return;
			const root = win.get_child?.();
			if (!root || typeof root.add_overlay !== 'function') return;
			try {
				const driver = new Gtk.Box();
				driver.add_css_class?.('blur-alpha-driver');
				driver.set_visible?.(false);
				driver.set_can_target?.(false);
				driver.set_opacity?.(0);
				root.add_overlay(driver);
				win.add_css_class?.('compositor-alpha-driven');
				dialogWidget?.add_css_class?.('compositor-alpha-surface');
				const bgChild = root.get_child?.();
				bgChild?.add_css_class?.('compositor-alpha-surface');
				localDriver = driver;
				localOverlay = root;
				alphaDriver = driver;
				currentAlpha = 0;
			} catch {
				// ignore headless or non-overlay windows
			}
		};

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
			ensureAlphaDriver();
			try {
				dialogWidget?.set_opacity?.(1);
			} catch {
				// ignore
			}
			callbacks.setEntered(true);
			if (alphaDriver) {
				animateCompositorAlpha(0, 1, enterDurationMs, false);
			}
			queueMicrotask(() => options.onEntered?.());
		};

		const scheduleEnter = () => {
			if (started || !callbacks.getOpen()) return;
			started = true;
			ensureAlphaDriver();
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
		scope.add(() => {
			stopAlphaTick();
			if (localDriver && localOverlay) {
				try {
					if (typeof localDriver.get_parent !== 'function' || localDriver.get_parent() === localOverlay) {
						localOverlay.remove_overlay?.(localDriver);
					}
				} catch {
					// ignore
				}
			}
			if (alphaDriver === localDriver) alphaDriver = null;
			localDriver = null;
			localOverlay = null;
			if (windowWidget === win) windowWidget = null;
		});

		return () => scope.dispose();
	});

	return {
		attachWindow,
		attachDialog,
		syncOpen,
		dispose: clearTimers
	};
}
