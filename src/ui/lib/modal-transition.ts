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

import {
	easings,
	getGI,
	getRefreshRateDt,
	isReducedMotion,
	scaleDuration,
	scaleSpringDt,
	setup,
	SignalScope,
	springFromDurationBounce,
	stepSpring,
	type SpringState
} from '#gtk';
import { applyA11yToWindow } from './a11y-state.ts';
import { setFixedChildTransform } from './surface.ts';

export interface ModalMorphSpec {
	readonly scaleX: number;
	readonly scaleY: number;
	readonly originX?: number;
	readonly originY?: number;
}

export interface ModalSpringOptions {
	/** Initial horizontal offset in logical px before enter (default `0`). */
	fromX?: number;
	/** Initial vertical offset in logical px before enter (default `16`). */
	fromY?: number;
	/** Target horizontal offset in logical px during exit (default `0`). */
	exitX?: number;
	/** Target vertical offset in logical px during exit (default `10`). */
	exitY?: number;
	/** Optional dynamic exit offset callback evaluated right when exit begins. */
	getExitOffset?: () => { x: number; y: number } | null;
	/** Optional GPU scale-morph origin & initial/exit scale (e.g. morph from a 46x46 button). */
	getMorphFrom?: () => ModalMorphSpec | null;
	/** Perceptual spring duration in seconds for enter (default `0.32`). */
	enterDurationSec?: number;
	/** Perceptual bounce for enter spring in `[-1, 1]` (default `0.22`). */
	enterBounce?: number;
	/** Perceptual spring duration in seconds for exit (default `0.18`). */
	exitDurationSec?: number;
}

export interface ModalTransitionOptions {
	/** Entrance alpha duration in ms when compositor `wp_alpha_modifier_v1` is active (default `180`). */
	enterDurationMs?: number;
	/** Exit animation duration in ms before unmounting the modal surface (default `155`). */
	exitDurationMs?: number;
	/** Delay in ms before zeroing blur target opacity during CSS fallback exit (default `120`). */
	blurFadeMs?: number;
	/** Drive dialog slide/spring via `Gtk.Fixed.set_child_transform` (keeps glass blur tracking 1:1). */
	spring?: boolean | ModalSpringOptions;
	/** Optional callback fired once the modal finishes entering (good for focus/announcements). */
	onEntered?: () => void;
	/** Optional callback fired when exit completes and the window unmounts. */
	onHidden?: () => void;
	/** Skip compositor/dialog alpha fade (e.g. solid geometric width morphs). */
	getSkipAlphaFade?: () => boolean;
	/** Optional dynamic exit duration override in ms (evaluated when exit begins). */
	getExitDurationMs?: () => number;
}

export interface ModalTransitionController {
	/** Reactive-friendly callbacks for Svelte components managing `windowVisible`, `entered`, `closing`. */
	attachWindow: ReturnType<typeof setup>;
	attachStage: ReturnType<typeof setup>;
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
	const getEnterDurationMs = () => options.enterDurationMs ?? 180;
	const getExitDurationMs = () => options.exitDurationMs ?? 155;
	const getBlurFadeMs = () => options.blurFadeMs ?? Math.max(40, getExitDurationMs() - 35);
	const getSpringCfg = () => {
		const rawSpring = options.spring;
		if (!rawSpring) return null;
		return {
			fromX: (typeof rawSpring === 'object' ? rawSpring.fromX : undefined) ?? 0,
			fromY: (typeof rawSpring === 'object' ? rawSpring.fromY : undefined) ?? 16,
			exitX: (typeof rawSpring === 'object' ? rawSpring.exitX : undefined) ?? 0,
			exitY: (typeof rawSpring === 'object' ? rawSpring.exitY : undefined) ?? 10,
			getExitOffset: typeof rawSpring === 'object' ? rawSpring.getExitOffset : undefined,
			getMorphFrom: typeof rawSpring === 'object' ? rawSpring.getMorphFrom : undefined,
			enterDurationSec:
				(typeof rawSpring === 'object' ? rawSpring.enterDurationSec : undefined) ?? 0.32,
			enterBounce: (typeof rawSpring === 'object' ? rawSpring.enterBounce : undefined) ?? 0.22,
			exitDurationSec:
				(typeof rawSpring === 'object' ? rawSpring.exitDurationSec : undefined) ?? 0.18
		};
	};

	const initSpring = getSpringCfg();
	let disposed = false;
	let windowWidget: any = null;
	let stageWidget: any = null;
	let dialogWidget: any = null;
	let alphaDriver: any = null;
	let alphaTickId: number | null = null;
	let springTickId: number | null = null;
	let currentAlpha = 0;
	const xSpring: SpringState = { value: initSpring ? initSpring.fromX : 0, velocity: 0 };
	const ySpring: SpringState = { value: initSpring ? initSpring.fromY : 0, velocity: 0 };
	const sxSpring: SpringState = { value: 1, velocity: 0 };
	const sySpring: SpringState = { value: 1, velocity: 0 };
	let activeMorphOrigin: { x: number; y: number } | null = null;
	let closeAnimTimer: ReturnType<typeof setTimeout> | null = null;
	let closeBlurTimer: ReturnType<typeof setTimeout> | null = null;
	let enterFallbackTimer: ReturnType<typeof setTimeout> | null = null;

	function stopSpringTick() {
		if (springTickId !== null && stageWidget) {
			const id = springTickId;
			springTickId = null;
			try {
				stageWidget.remove_tick_callback?.(id);
			} catch {
				// ignore
			}
		} else {
			springTickId = null;
		}
	}

	function applySpringTransform(x: number, y: number, sx = sxSpring.value, sy = sySpring.value) {
		if (
			!getSpringCfg() ||
			!stageWidget ||
			!dialogWidget ||
			stageWidget.in_destruction?.() ||
			dialogWidget.in_destruction?.()
		) {
			return;
		}
		const hasScale = Math.abs(sx - 1) >= 0.002 || Math.abs(sy - 1) >= 0.002;
		if (Math.abs(x) < 0.05 && Math.abs(y) < 0.05 && !hasScale) {
			setFixedChildTransform(stageWidget, dialogWidget, null);
		} else {
			setFixedChildTransform(stageWidget, dialogWidget, {
				x,
				y,
				...(hasScale
					? {
							scaleX: Math.max(0.05, sx),
							scaleY: Math.max(0.05, sy),
							originX: activeMorphOrigin?.x ?? 0,
							originY: activeMorphOrigin?.y ?? 0
						}
					: {})
			});
		}
	}

	function driveSpring(
		targetX: number,
		targetY: number,
		exiting: boolean,
		targetSx = 1,
		targetSy = 1
	) {
		stopSpringTick();
		const springCfg = getSpringCfg();
		if (!springCfg || !stageWidget || !dialogWidget) return;
		if (isReducedMotion() || typeof stageWidget.add_tick_callback !== 'function') {
			xSpring.value = targetX;
			xSpring.velocity = 0;
			ySpring.value = targetY;
			ySpring.velocity = 0;
			sxSpring.value = targetSx;
			sxSpring.velocity = 0;
			sySpring.value = targetSy;
			sySpring.velocity = 0;
			applySpringTransform(targetX, targetY, targetSx, targetSy);
			return;
		}
		const physics = exiting
			? springFromDurationBounce(springCfg.exitDurationSec, 0)
			: springFromDurationBounce(springCfg.enterDurationSec, springCfg.enterBounce);
		const GLib = getGI('GLib', '2.0');
		let prevUs: number | null = null;
		springTickId = stageWidget.add_tick_callback((_w: any, clock: any) => {
			if (
				!stageWidget ||
				!dialogWidget ||
				stageWidget.in_destruction?.() ||
				dialogWidget.in_destruction?.() ||
				stageWidget.get_mapped?.() === false
			) {
				springTickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs =
				clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
			const rawDt =
				prevUs === null
					? getRefreshRateDt(clock, nowUs, 0.016)
					: Math.min(0.05, Math.max(0.001, (nowUs - prevUs) / 1_000_000));
			prevUs = nowUs;
			const dt = scaleSpringDt(rawDt);
			const moveX = stepSpring(xSpring, targetX, dt, physics);
			const moveY = stepSpring(ySpring, targetY, dt, physics);
			const moveSx = stepSpring(sxSpring, targetSx, dt, physics);
			const moveSy = stepSpring(sySpring, targetSy, dt, physics);
			applySpringTransform(xSpring.value, ySpring.value, sxSpring.value, sySpring.value);
			if (!moveX && !moveY && !moveSx && !moveSy) {
				springTickId = null;
				applySpringTransform(targetX, targetY, targetSx, targetSy);
				return GLib?.SOURCE_REMOVE ?? false;
			}
			return GLib?.SOURCE_CONTINUE ?? true;
		});
	}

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

	function isWidgetAllocated(w: any): boolean {
		if (!w) return false;
		try {
			if (typeof w.in_destruction === 'function' && w.in_destruction()) return false;
			if (typeof w.get_mapped === 'function' && !w.get_mapped()) return false;
			if (typeof w.get_width === 'function' && w.get_width() <= 0) return false;
			if (typeof w.get_height === 'function' && w.get_height() <= 0) return false;
			return true;
		} catch {
			return false;
		}
	}

	function setDriverAlpha(alpha: number) {
		const clamped = Math.max(0, Math.min(1, alpha));
		currentAlpha = clamped;
		if (!alphaDriver || alphaDriver.in_destruction?.()) return;
		try {
			alphaDriver.set_opacity?.(clamped);
			if (isWidgetAllocated(windowWidget)) {
				windowWidget?.queue_draw?.();
			}
		} catch {
			// ignore
		}
	}

	function animateCompositorAlpha(from: number, to: number, durationMs: number, easeIn: boolean) {
		stopAlphaTick();
		if (!alphaDriver || !windowWidget) return;
		const scaledMs = scaleDuration(durationMs);
		if (scaledMs <= 0 || isReducedMotion() || typeof windowWidget.add_tick_callback !== 'function') {
			setDriverAlpha(to);
			return;
		}
		const GLib = getGI('GLib', '2.0');
		let startUs = 0;
		setDriverAlpha(from);
		alphaTickId = windowWidget.add_tick_callback((_w: any, clock: any) => {
			if (
				!alphaDriver ||
				!windowWidget ||
				alphaDriver.in_destruction?.() ||
				windowWidget.in_destruction?.() ||
				windowWidget.get_mapped?.() === false
			) {
				alphaTickId = null;
				return GLib?.SOURCE_REMOVE ?? false;
			}
			const nowUs =
				clock?.get_frame_time?.() ?? (GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
			if (startUs === 0) startUs = nowUs;
			const elapsedMs = Math.max(0, (nowUs - startUs) / 1000);
			const t = Math.max(0, Math.min(1, elapsedMs / scaledMs));
			const eased = easeIn ? t * t * t : easings.expressiveStandard(t);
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
		stopSpringTick();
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
		const springCfg = getSpringCfg();
		const enterDurationMs = getEnterDurationMs();
		const exitDurationMs = getExitDurationMs();
		const blurFadeMs = getBlurFadeMs();
		if (open) {
			const wasVisible = callbacks.getWindowVisible();
			const wasClosing = callbacks.getClosing();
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
					if (options.getSkipAlphaFade?.()) {
						setDriverAlpha(1);
					} else {
						const remFraction = Math.max(0.2, 1 - currentAlpha);
						const revEnterMs = Math.max(40, Math.round(enterDurationMs * remFraction));
						animateCompositorAlpha(isReducedMotion() ? 1 : currentAlpha, 1, revEnterMs, false);
					}
				}
				if (
					springCfg &&
					(isReducedMotion() ||
						wasClosing ||
						Math.abs(xSpring.value) >= 0.05 ||
						Math.abs(ySpring.value) >= 0.05)
				) {
					driveSpring(0, 0, false);
				}
				queueMicrotask(() => {
					if (!disposed && callbacks.getOpen()) options.onEntered?.();
				});
			} else {
				if (springCfg) {
					const morph = springCfg.getMorphFrom?.();
					if (morph) {
						xSpring.value = 0;
						xSpring.velocity = 0;
						ySpring.value = 0;
						ySpring.velocity = 0;
						sxSpring.value = morph.scaleX;
						sxSpring.velocity = 0;
						sySpring.value = morph.scaleY;
						sySpring.velocity = 0;
						activeMorphOrigin = { x: morph.originX ?? 0, y: morph.originY ?? 0 };
					} else {
						xSpring.value = springCfg.fromX;
						xSpring.velocity = 0;
						ySpring.value = springCfg.fromY;
						ySpring.velocity = 0;
						sxSpring.value = 1;
						sxSpring.velocity = 0;
						sySpring.value = 1;
						sySpring.velocity = 0;
						activeMorphOrigin = null;
					}
				}
				callbacks.setEntered(false);
				callbacks.setWindowVisible(true);
			}
		} else if (callbacks.getWindowVisible()) {
			const baseExitMs = options.getExitDurationMs?.() ?? exitDurationMs;
			const scaledExitMs = scaleDuration(baseExitMs);
			const scaledBlurMs = scaleDuration(blurFadeMs);
			const skipAlphaFade = Boolean(options.getSkipAlphaFade?.());
			if (isReducedMotion() || scaledExitMs <= 0) {
				if (springCfg) {
					xSpring.value = 0;
					xSpring.velocity = 0;
					ySpring.value = 0;
					ySpring.velocity = 0;
					applySpringTransform(0, 0);
				}
				callbacks.setEntered(false);
				callbacks.setClosing(false);
				callbacks.setWindowVisible(false);
				options.onHidden?.();
			} else {
				callbacks.setEntered(false);
				callbacks.setClosing(true);
				if (springCfg) {
					const morph = springCfg.getMorphFrom?.();
					if (morph) {
						activeMorphOrigin = { x: morph.originX ?? 0, y: morph.originY ?? 0 };
						driveSpring(0, 0, true, morph.scaleX, morph.scaleY);
					} else {
						const dynExit = springCfg.getExitOffset?.();
						driveSpring(
							dynExit ? dynExit.x : springCfg.exitX,
							dynExit ? dynExit.y : springCfg.exitY,
							true
						);
					}
				}
				if (skipAlphaFade) {
					if (alphaDriver) setDriverAlpha(1);
					closeAnimTimer = setTimeout(() => {
						closeAnimTimer = null;
						stopAlphaTick();
						stopSpringTick();
						callbacks.setWindowVisible(false);
						callbacks.setClosing(false);
						options.onHidden?.();
					}, scaledExitMs);
				} else if (alphaDriver) {
					// Smooth GPU-synchronized surface + m3-glass.glsl fade via wp_alpha_modifier_v1
					const startA = currentAlpha > 0 ? currentAlpha : 1;
					const remFraction = Math.max(0.25, startA);
					const propExitBase = Math.max(35, Math.round(baseExitMs * remFraction));
					const propExitScaled = scaleDuration(propExitBase);
					animateCompositorAlpha(startA, 0, propExitBase, true);
					closeAnimTimer = setTimeout(() => {
						closeAnimTimer = null;
						stopAlphaTick();
						stopSpringTick();
						callbacks.setWindowVisible(false);
						callbacks.setClosing(false);
						options.onHidden?.();
					}, propExitScaled);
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
					}, scaledBlurMs);
					closeAnimTimer = setTimeout(() => {
						closeAnimTimer = null;
						stopAlphaTick();
						stopSpringTick();
						callbacks.setWindowVisible(false);
						callbacks.setClosing(false);
						options.onHidden?.();
					}, scaledExitMs);
				}
			}
		}
	}

	const attachStage = setup((w: any) => {
		stageWidget = w;
		if (getSpringCfg() && dialogWidget && !isReducedMotion() && !callbacks.getClosing()) {
			applySpringTransform(xSpring.value, ySpring.value);
		}
		return () => {
			stopSpringTick();
			if (stageWidget === w) stageWidget = null;
		};
	});

	const attachDialog = setup((w: any) => {
		dialogWidget = w;
		if (alphaDriver) {
			try {
				w.add_css_class?.('compositor-alpha-surface');
			} catch {
				// ignore
			}
		}
		if (getSpringCfg() && stageWidget && !isReducedMotion() && !callbacks.getClosing()) {
			applySpringTransform(xSpring.value, ySpring.value);
		}
		return () => {
			stopSpringTick();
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
				const initialAlpha = options.getSkipAlphaFade?.() ? 1 : 0;
				driver.set_opacity?.(initialAlpha);
				root.add_overlay(driver);
				win.add_css_class?.('compositor-alpha-driven');
				dialogWidget?.add_css_class?.('compositor-alpha-surface');
				const bgChild = root.get_child?.();
				bgChild?.add_css_class?.('compositor-alpha-surface');
				localDriver = driver;
				localOverlay = root;
				alphaDriver = driver;
				currentAlpha = initialAlpha;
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
				if (options.getSkipAlphaFade?.()) {
					setDriverAlpha(1);
				} else {
					animateCompositorAlpha(0, 1, getEnterDurationMs(), false);
				}
			}
			if (getSpringCfg()) {
				driveSpring(0, 0, false);
			}
			queueMicrotask(() => {
				if (!disposed && callbacks.getOpen()) options.onEntered?.();
			});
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
				if (isWidgetAllocated(win)) win.queue_draw?.();
				tickId = win.add_tick_callback(() => {
					if (!isWidgetAllocated(win)) {
						return GLib?.SOURCE_CONTINUE ?? true;
					}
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
		attachStage,
		attachDialog,
		syncOpen,
		dispose: () => {
			disposed = true;
			clearTimers();
		}
	};
}
