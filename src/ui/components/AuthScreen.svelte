<script lang="ts">
	/**
	 * Unified Liquid Glass + Material 3 Expressive Authentication Screen (`src/ui/components/AuthScreen.svelte`).
	 *
	 * Shared by both the `ext-session-lock-v1` Lockscreen (`lock`) and the `greetd` Boot Greeter (`greeter`)
	 * so both surfaces render the exact same visual chrome, GPU-aligned `liquidGlassBackdrop` capsules,
	 * VSync-locked entrance/exit choreography, floating clock/avatar, password shapes, A11y panel, and
	 * bottom power dock — differing only in their auth backend and optional mode-specific snippets.
	 */
	import { untrack, type Snippet } from 'svelte';
	import {
		announce,
		desktopStyle,
		focusTrap,
		getAnimationScale,
		getGI,
		getRefreshRateDt,
		isReducedMotion,
		liquidGlassBackdrop,
		scaleDuration,
		scaleSpringDt,
		setup,
		shortcut,
		SignalScope,
		springFromDurationBounce,
		stepSpring,
		type SpringState
	} from '#gtk';
	import A11yQuickPanel from './A11yQuickPanel.svelte';
	import BlurredBackdrop from './BlurredBackdrop.svelte';
	import CoverImage from './CoverImage.svelte';
	import MatIcon from './Icon.svelte';
	import PasswordIndicator from './PasswordIndicator.svelte';
	import { applyA11yToWindow, getA11yStore } from '../lib/a11y-state.ts';
	import { loadBlurredTextureAsync, peekBlurTextureCache } from '../lib/blurred-backdrop-cache.ts';
	import { setFixedChildTransform } from '../lib/surface.ts';
	import type {
		A11ySettingsState,
		AuthScreenGlassContext,
		AuthScreenHintZone,
		AuthScreenMonitor,
		OskControllerLike
	} from '../lib/types.ts';

	let {
		monitors = [],
		activeMonitorKey = '',
		onSelectMonitor,
		namespace = 'shell-auth',
		ariaLabel = 'Authentication screen',
		inactivePrompt = 'Click here to unlock',
		inactiveIcon = 'key',
		leadIcon = 'key',
		useNativeSessionLock = false,
		unlocking = false,
		isPreview = false,
		previewLabel = 'Preview · Esc',
		onClosePreview,
		isTablet = false,
		dpmsPaused = false,
		dpmsFading = false,
		sleeping = false,
		resumeSeq = 0,
		onCancelDpms,
		onUserActivity,
		showClock = true,
		showAvatar = true,
		displayName = 'User',
		avatarPath = null,
		kbdShortCode = '',
		kbdFullName = '',
		onSwitchKbd,
		netIcon = '',
		netTooltip = '',
		batIcon = '',
		batPercent = null,
		batTooltip = '',
		a11yOpen = false,
		onToggleA11y,
		onCloseA11y,
		onA11yChange,
		inputMode = null,
		showOskBtn = false,
		onToggleOsk,
		promptStyle = 'secret',
		promptLabel = 'Enter password…',
		awaitingSecondFactor = false,
		passwordValue = '',
		showPassword = false,
		onPasswordInput,
		onToggleShowPassword,
		onSubmit,
		submitLabel = 'Unlock',
		authenticating = false,
		isLockedOut = false,
		lockoutRemainingSec = 0,
		errorMessage = '',
		errorSeq = 0,
		statusLine = '',
		statusClickable = false,
		statusAriaLabel = '',
		onStatusClick,
		showPowerActions = true,
		showDisplayOff = false,
		onDisplayOff,
		confirmPower = null,
		powerNotice = '',
		onPowerAction,
		onEscape,
		onWindowAttach,
		onEntryAttach,
		getTargetWindows,
		announcementSeq = 0,
		lastAnnouncement,
		topStart,
		topStartPopover,
		belowClock,
		identityExtra,
		onIdentityClick,
		identityAriaLabel = '',
		identityTooltip = '',
		onScrimClick,
		beforeCapsule,
		belowCapsule,
		afterAuth
	}: {
		monitors: readonly AuthScreenMonitor[];
		activeMonitorKey: string;
		onSelectMonitor?: (mon: AuthScreenMonitor, idx: number) => void;
		namespace?: string;
		ariaLabel?: string;
		inactivePrompt?: string;
		inactiveIcon?: string;
		leadIcon?: string;
		useNativeSessionLock?: boolean;
		unlocking?: boolean;
		isPreview?: boolean;
		previewLabel?: string;
		onClosePreview?: () => void;
		isTablet?: boolean;
		dpmsPaused?: boolean;
		dpmsFading?: boolean;
		sleeping?: boolean;
		resumeSeq?: number;
		onCancelDpms?: () => void;
		onUserActivity?: () => void;
		showClock?: boolean;
		showAvatar?: boolean;
		displayName: string;
		avatarPath?: string | null;
		kbdShortCode?: string;
		kbdFullName?: string;
		onSwitchKbd?: () => void;
		netIcon?: string;
		netTooltip?: string;
		batIcon?: string;
		batPercent?: number | null;
		batTooltip?: string;
		a11yOpen?: boolean;
		onToggleA11y?: () => void;
		onCloseA11y?: () => void;
		onA11yChange?: (state: A11ySettingsState) => void;
		inputMode?: (OskControllerLike & { tabletMode?: boolean; hasTouch?: boolean }) | null;
		showOskBtn?: boolean;
		onToggleOsk?: () => void;
		promptStyle?: 'secret' | 'visible';
		promptLabel?: string;
		awaitingSecondFactor?: boolean;
		passwordValue: string;
		showPassword?: boolean;
		onPasswordInput?: (value: string) => void;
		onToggleShowPassword?: () => void;
		onSubmit?: (liveText?: string) => void | Promise<void>;
		submitLabel?: string;
		authenticating?: boolean;
		isLockedOut?: boolean;
		lockoutRemainingSec?: number;
		errorMessage?: string;
		errorSeq?: number;
		statusLine?: string;
		statusClickable?: boolean;
		statusAriaLabel?: string;
		onStatusClick?: () => void;
		showPowerActions?: boolean;
		showDisplayOff?: boolean;
		onDisplayOff?: () => void;
		confirmPower?: 'suspend' | 'reboot' | 'poweroff' | null;
		powerNotice?: string;
		onPowerAction?: (action: 'suspend' | 'reboot' | 'poweroff') => void;
		onEscape?: () => void;
		onWindowAttach?: (win: any, mon: AuthScreenMonitor, isFocused: boolean) => void | (() => void);
		onEntryAttach?: (entry: any) => void | (() => void);
		getTargetWindows?: () => any[];
		announcementSeq?: number;
		lastAnnouncement?: { text: string; priority: 'low' | 'medium' | 'high' };
		topStart?: Snippet<[AuthScreenGlassContext]>;
		topStartPopover?: Snippet<[AuthScreenGlassContext]>;
		belowClock?: Snippet<[AuthScreenGlassContext]>;
		identityExtra?: Snippet<[AuthScreenGlassContext]>;
		onIdentityClick?: () => void;
		identityAriaLabel?: string;
		identityTooltip?: string;
		onScrimClick?: () => void;
		beforeCapsule?: Snippet<[AuthScreenGlassContext]>;
		belowCapsule?: Snippet<[AuthScreenGlassContext]>;
		afterAuth?: Snippet<[AuthScreenGlassContext]>;
	} = $props();

	let capsLockOn = $state(false);
	let enteredByMonitor = $state<Record<string, boolean>>({});
	let stageByMonitor = $state.raw<Record<string, any>>({});
	let glassTexByMonitor = $state.raw<Record<string, any>>({});
	let errorPulse = $state(false);
	let errorShake = $state(false);
	let entryFocused = $state(false);
	let themeAccentRgb = $state<[number, number, number] | undefined>(undefined);
	let entryWidget: any = null;
	let a11yCardWidget: any = null;
	let a11yToggleWidget: any = null;
	let identityBtnWidget: any = null;
	let belowCapsuleSlotWidget: any = null;
	let afterAuthWrapWidget: any = null;
	let powerDockWidget: any = null;
	let activeWindowWidget: any = null;
	const mountedWindows = new Set<any>();
	const pendingEnterByMonitor = new Map<string, Set<() => void>>();
	const activeExitRunners = new Set<() => void>();
	let lastSpokenSeq = 0;

	let hoverHints = $state<Record<AuthScreenHintZone, string>>({
		'top-start': '',
		'top-end': '',
		auth: '',
		power: ''
	});
	const hintTimers = new Map<AuthScreenHintZone, ReturnType<typeof setTimeout>>();
	let dpmsShownAtMs = 0;

	function clearHintTimer(zone: AuthScreenHintZone): void {
		const t = hintTimers.get(zone);
		if (t !== undefined) {
			clearTimeout(t);
			hintTimers.delete(zone);
		}
	}

	function setHoverHint(zone: AuthScreenHintZone, text: string): void {
		const trimmed = (text || '').trim();
		clearHintTimer(zone);
		if (!trimmed) {
			if (hoverHints[zone]) {
				hoverHints = { ...hoverHints, [zone]: '' };
			}
			return;
		}
		// If a label is already visible in this zone (moving between adjacent icons), switch immediately.
		if (hoverHints[zone]) {
			if (hoverHints[zone] !== trimmed) {
				hoverHints = { ...hoverHints, [zone]: trimmed };
			}
			return;
		}
		hintTimers.set(
			zone,
			setTimeout(() => {
				hintTimers.delete(zone);
				if (hoverHints[zone] !== trimmed) {
					hoverHints = { ...hoverHints, [zone]: trimmed };
				}
			}, 220)
		);
	}

	function clearAllHoverHints(): void {
		for (const zone of ['top-start', 'top-end', 'auth', 'power'] as AuthScreenHintZone[]) {
			clearHintTimer(zone);
		}
		if (hoverHints['top-start'] || hoverHints['top-end'] || hoverHints.auth || hoverHints.power) {
			hoverHints = { 'top-start': '', 'top-end': '', auth: '', power: '' };
		}
	}

	function attachHint(zone: AuthScreenHintZone, getLabel: () => string) {
		return setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk?.EventControllerMotion) return;
			const scope = new SignalScope();
			let hovered = false;
			const motion = new Gtk.EventControllerMotion();
			scope.connect(motion, 'enter', () => {
				hovered = true;
				setHoverHint(zone, getLabel());
			});
			scope.connect(motion, 'leave', () => {
				hovered = false;
				setHoverHint(zone, '');
			});
			widget.add_controller?.(motion);
			return () => {
				if (hovered) {
					hovered = false;
					setHoverHint(zone, '');
				}
				scope.dispose();
				try {
					widget.remove_controller?.(motion);
				} catch {
					// ignore
				}
			};
		});
	}

	function formatPowerActionName(action: 'suspend' | 'reboot' | 'poweroff'): string {
		if (action === 'suspend') return 'Sleep';
		if (action === 'reboot') return 'Reboot';
		return 'Shut Down';
	}

	$effect(() => {
		if (dpmsFading) {
			dpmsShownAtMs = Date.now();
			clearAllHoverHints();
		} else {
			dpmsShownAtMs = 0;
		}
	});

	$effect(() => {
		if (sleeping) {
			clearAllHoverHints();
		}
	});

	const a11yStore = getA11yStore();

	const isHighContrast = $derived(
		Boolean(a11yStore.current.highContrast || desktopStyle.highContrast)
	);
	const isReduceTransparency = $derived(
		Boolean(a11yStore.current.reduceTransparency || desktopStyle.prefersReducedTransparency)
	);
	const themeFinish = $derived.by(() => {
		void desktopStyle.themeRevision;
		return desktopStyle.getToken<string>('material.finish', 'glass');
	});
	const isGlassTheme = $derived.by(() => {
		void desktopStyle.themeRevision;
		return (
			!isHighContrast &&
			!isReduceTransparency &&
			themeFinish === 'glass' &&
			desktopStyle.getToken<boolean>('material.blur.enabled', true)
		);
	});
	const isTextureGrid = $derived.by(() => {
		void desktopStyle.themeRevision;
		return desktopStyle.getToken<string>('material.texture.kind', 'none') === 'grid';
	});
	const chromeElevation = $derived.by(() => {
		void desktopStyle.themeRevision;
		return desktopStyle.getToken<string>('chrome.elevation', 'refract');
	});
	const emphasisActive = $derived.by(() => {
		void desktopStyle.themeRevision;
		return desktopStyle.getToken<string>('emphasis.active', 'highlight');
	});
	const headersUpper = $derived.by(() => {
		void desktopStyle.themeRevision;
		return desktopStyle.getToken<string>('typography.headers', 'normal') === 'upper';
	});

	function lookupStyleColorRgb(widget: any, colorName: string): [number, number, number] | undefined {
		try {
			const ctx = widget?.get_style_context?.();
			if (!ctx || typeof ctx.lookup_color !== 'function') return undefined;
			const res = ctx.lookup_color(colorName);
			if (Array.isArray(res) && res[0] && res[1]) {
				return [res[1].red ?? 0.5, res[1].green ?? 0.5, res[1].blue ?? 0.5];
			}
		} catch {
			// ignore
		}
		return undefined;
	}

	function syncThemeAccentRgb(): void {
		if (!entryWidget) return;
		if (isHighContrast) {
			themeAccentRgb =
				lookupStyleColorRgb(entryWidget, 'window_fg_color') ?? [1, 1, 1];
			return;
		}
		themeAccentRgb =
			lookupStyleColorRgb(entryWidget, 'accent_bg_color') ??
			lookupStyleColorRgb(entryWidget, 'window_fg_color');
	}

	// Repaint active stages and sync password shape accent when theme, focus, or error state changes live
	$effect(() => {
		void desktopStyle.themeRevision;
		void isGlassTheme;
		void isHighContrast;
		void isReduceTransparency;
		void entryFocused;
		void errorPulse;
		void errorMessage;
		void isLockedOut;
		syncThemeAccentRgb();
		for (const stage of Object.values(stageByMonitor)) {
			queueDrawGlassHosts(stage);
			stage?.queue_draw?.();
		}
	});

	// Trigger tactile non-blur auth error feedback on new failures (works cleanly on repeated attempts)
	let prevErrorSeq = 0;
	let prevErrorMsg = '';
	let errorPulseTimer: ReturnType<typeof setTimeout> | null = null;
	let errorShakeTimer: ReturnType<typeof setTimeout> | null = null;
	let errorRestartTimer: ReturnType<typeof setTimeout> | null = null;

	function triggerAuthErrorFeedback(): void {
		if (errorPulseTimer !== null) {
			clearTimeout(errorPulseTimer);
			errorPulseTimer = null;
		}
		if (errorShakeTimer !== null) {
			clearTimeout(errorShakeTimer);
			errorShakeTimer = null;
		}
		if (errorRestartTimer !== null) {
			clearTimeout(errorRestartTimer);
			errorRestartTimer = null;
		}

		errorPulse = true;
		const pulseMs = Math.max(180, scaleDuration(480) || 480);
		errorPulseTimer = setTimeout(() => {
			errorPulseTimer = null;
			errorPulse = false;
		}, pulseMs);

		const shakeDur = scaleDuration(320);
		if (isReducedMotion() || getAnimationScale() <= 0 || shakeDur <= 0) {
			errorShake = false;
			return;
		}

		const startShake = () => {
			errorShake = true;
			errorShakeTimer = setTimeout(() => {
				errorShakeTimer = null;
				errorShake = false;
			}, shakeDur + 40);
		};

		if (errorShake) {
			errorShake = false;
			errorRestartTimer = setTimeout(() => {
				errorRestartTimer = null;
				startShake();
			}, 18);
		} else {
			startShake();
		}
	}

	$effect(() => {
		const seqChanged = errorSeq !== prevErrorSeq && errorSeq > 0;
		const appeared = Boolean(errorMessage) && errorMessage !== prevErrorMsg && errorSeq === 0;
		prevErrorSeq = errorSeq;
		prevErrorMsg = errorMessage;
		if (seqChanged || appeared) {
			triggerAuthErrorFeedback();
		}
	});

	function isPointInsideWidget(target: any, container: any, x: number, y: number): boolean {
		if (!target || !container || typeof target.compute_bounds !== 'function') return false;
		if (!target.get_mapped?.()) return false;
		try {
			const [ok, rect] = target.compute_bounds(container);
			if (!ok || !rect) return false;
			const rx = rect.origin?.x ?? 0;
			const ry = rect.origin?.y ?? 0;
			const rw = rect.size?.width ?? 0;
			const rh = rect.size?.height ?? 0;
			return x >= rx && x <= rx + rw && y >= ry && y <= ry + rh;
		} catch {
			return false;
		}
	}

	const attachA11yCard = setup((widget: any) => {
		a11yCardWidget = widget;
		return () => {
			if (a11yCardWidget === widget) a11yCardWidget = null;
		};
	});

	const attachA11yToggle = setup((widget: any) => {
		a11yToggleWidget = widget;
		return () => {
			if (a11yToggleWidget === widget) a11yToggleWidget = null;
		};
	});

	const attachIdentityBtn = setup((widget: any) => {
		identityBtnWidget = widget;
		return () => {
			if (identityBtnWidget === widget) identityBtnWidget = null;
		};
	});

	const attachBelowCapsuleSlot = setup((widget: any) => {
		belowCapsuleSlotWidget = widget;
		return () => {
			if (belowCapsuleSlotWidget === widget) belowCapsuleSlotWidget = null;
		};
	});

	const attachAfterAuthWrap = setup((widget: any) => {
		afterAuthWrapWidget = widget;
		return () => {
			if (afterAuthWrapWidget === widget) afterAuthWrapWidget = null;
		};
	});

	const attachPowerDock = setup((widget: any) => {
		powerDockWidget = widget;
		return () => {
			if (powerDockWidget === widget) powerDockWidget = null;
		};
	});

	const attachActivityAndWake = setup((win: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk) return;
		const scope = new SignalScope();
		const controllers: any[] = [];
		let lastX: number | null = null;
		let lastY: number | null = null;
		let wakeMotionAccum = 0;
		let activityMotionAccum = 0;

		const wakeFromDpms = () => {
			wakeMotionAccum = 0;
			onCancelDpms?.();
			try {
				entryWidget?.grab_focus?.();
			} catch {
				// ignore
			}
		};

		if (Gtk.EventControllerKey) {
			const keyCtrl = new Gtk.EventControllerKey();
			keyCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(keyCtrl, 'key-pressed', (_ctrl: any, keyval: number) => {
				if (untrack(() => sleeping)) return true;
				onUserActivity?.();
				if (untrack(() => dpmsFading)) {
					const elapsed = Date.now() - dpmsShownAtMs;
					if (elapsed >= 220) {
						wakeFromDpms();
						// Consume wake key (Shift/Ctrl/Alt/Space/Escape/etc.) so waking doesn't insert noise
						const isWakeOnlyKey =
							keyval === 0xff1b || // Escape
							keyval === 0x0020 || // Space
							keyval === 0xff0d || // Return
							(keyval >= 0xffe1 && keyval <= 0xffee); // Modifiers
						return isWakeOnlyKey;
					}
					return true;
				}
				return false;
			});
			win.add_controller?.(keyCtrl);
			controllers.push(keyCtrl);
		}

		if (Gtk.GestureClick) {
			const clickCtrl = new Gtk.GestureClick();
			clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(clickCtrl, 'pressed', () => {
				if (untrack(() => sleeping)) return;
				onUserActivity?.();
				if (untrack(() => dpmsFading)) {
					if (Date.now() - dpmsShownAtMs >= 220) {
						wakeFromDpms();
					}
				}
			});
			win.add_controller?.(clickCtrl);
			controllers.push(clickCtrl);
		}

		if (Gtk.EventControllerMotion) {
			const motionCtrl = new Gtk.EventControllerMotion();
			motionCtrl.set_propagation_phase?.(Gtk.PropagationPhase.CAPTURE);
			scope.connect(motionCtrl, 'motion', (_ctrl: any, x: number, y: number) => {
				if (untrack(() => sleeping)) return;
				if (lastX === null || lastY === null) {
					lastX = x;
					lastY = y;
					return;
				}
				const dist = Math.hypot(x - lastX, y - lastY);
				lastX = x;
				lastY = y;
				if (!Number.isFinite(dist) || dist <= 0) return;

				if (untrack(() => dpmsFading)) {
					// Ignore post-click mouse lift / wireless micro-jitter during initial settle window
					if (Date.now() - dpmsShownAtMs < 700) return;
					wakeMotionAccum += dist;
					if (wakeMotionAccum >= 28) {
						wakeFromDpms();
					}
					return;
				}

				wakeMotionAccum = 0;
				activityMotionAccum += dist;
				if (activityMotionAccum >= 18) {
					activityMotionAccum = 0;
					onUserActivity?.();
				}
			});
			win.add_controller?.(motionCtrl);
			controllers.push(motionCtrl);
		}

		return () => {
			scope.dispose();
			for (const c of controllers) {
				try {
					win.remove_controller?.(c);
				} catch {
					// ignore
				}
			}
		};
	});

	function isPointInsideChildren(container: any, root: any, x: number, y: number): boolean {
		let child = container?.get_first_child?.() ?? null;
		while (child) {
			if (isPointInsideWidget(child, root, x, y)) return true;
			child = child.get_next_sibling?.() ?? null;
		}
		return false;
	}

	const attachScrimDismiss = setup((scrim: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.GestureClick) return;
		const scope = new SignalScope();
		const clickCtrl = new Gtk.GestureClick();
		clickCtrl.set_button?.(1);
		clickCtrl.set_propagation_phase?.(Gtk.PropagationPhase.BUBBLE);
		scope.connect(clickCtrl, 'pressed', (_g: any, _n: number, x: number, y: number) => {
			if (a11yOpen && onCloseA11y) {
				if (isPointInsideWidget(a11yCardWidget, scrim, x, y)) return;
				if (isPointInsideWidget(a11yToggleWidget, scrim, x, y)) return;
				onCloseA11y();
				return;
			}
			// Do not dismiss open pickers on mouse-down inside interactive controls
			// (otherwise the drawer starts collapsing before GtkButton's release `clicked` fires).
			if (isPointInsideWidget(identityBtnWidget, scrim, x, y)) return;
			if (isPointInsideWidget(powerDockWidget, scrim, x, y)) return;
			if (isPointInsideChildren(belowCapsuleSlotWidget, scrim, x, y)) return;
			if (isPointInsideChildren(afterAuthWrapWidget, scrim, x, y)) return;
			onScrimClick?.();
		});
		scrim.add_controller?.(clickCtrl);
		return () => {
			scope.dispose();
			try {
				scrim.remove_controller?.(clickCtrl);
			} catch {
				// ignore if disposed
			}
		};
	});

	// Return focus smoothly to password entry when closing A11y panel
	let prevA11yOpen = false;
	$effect(() => {
		const wasOpen = prevA11yOpen;
		prevA11yOpen = a11yOpen;
		if (wasOpen && !a11yOpen && !unlocking) {
			setTimeout(() => {
				try {
					entryWidget?.grab_focus?.();
				} catch {
					// ignore
				}
			}, 40);
		}
	});

	$effect(() => {
		if (!unlocking) return;
		for (const runExit of activeExitRunners) {
			runExit();
		}
	});

	function queueDrawGlassHosts(root: any): void {
		if (!root) return;
		try {
			if (root.has_css_class?.('lock-glass-host')) {
				root.__shellLiquidGlass?.queue_draw?.();
				root.queue_draw?.();
			}
			let child = root.get_first_child?.();
			while (child) {
				queueDrawGlassHosts(child);
				child = child.get_next_sibling?.();
			}
		} catch {
			// ignore
		}
	}

	function flushMonitorEnter(monKey: string): void {
		const callbacks = pendingEnterByMonitor.get(monKey);
		if (!callbacks) return;
		pendingEnterByMonitor.delete(monKey);
		for (const fn of callbacks) fn();
	}

	// Preload shared frosted GPU wallpaper textures (radius 14) only when Liquid Glass is active
	// and explicitly repaint all `.lock-glass-host` surfaces once the async texture resolves.
	$effect(() => {
		if (!isGlassTheme) {
			if (Object.keys(glassTexByMonitor).length > 0) {
				glassTexByMonitor = {};
			}
			return;
		}
		if (monitors.length === 0) return;
		let cancelled = false;
		for (const mon of monitors) {
			if (!mon.wallpaperPath) continue;
			const cached = peekBlurTextureCache(mon.wallpaperPath, mon.width, mon.height, 14);
			if (cached) {
				if (glassTexByMonitor[mon.key] !== cached) {
					glassTexByMonitor = { ...glassTexByMonitor, [mon.key]: cached };
					const st = stageByMonitor[mon.key];
					if (st) {
						queueDrawGlassHosts(st);
						st.queue_draw?.();
					}
				}
				continue;
			}
			void loadBlurredTextureAsync(mon.wallpaperPath, mon.width, mon.height, 14).then((tex) => {
				if (cancelled || !tex) return;
				glassTexByMonitor = { ...glassTexByMonitor, [mon.key]: tex };
				const st = stageByMonitor[mon.key];
				if (st) {
					queueDrawGlassHosts(st);
					st.queue_draw?.();
				}
			});
		}
		return () => {
			cancelled = true;
		};
	});

	// Minute-aligned clock that pauses completely during DPMS off (0 Hz wakeup when displays sleep)
	let clockTime = $state('');
	let fullDate = $state('');

	function updateClockStrings(): void {
		const d = new Date();
		clockTime = d.toLocaleTimeString(undefined, {
			hour: '2-digit',
			minute: '2-digit',
			hour12: false
		});
		fullDate = d
			.toLocaleDateString(undefined, {
				weekday: 'long',
				month: 'long',
				day: 'numeric'
			})
			.replace(/,\s*/, ' · ')
			.toUpperCase();
	}

	$effect(() => {
		void resumeSeq;
		if (monitors.length === 0 || dpmsPaused) return;
		updateClockStrings();
		let timer: ReturnType<typeof setTimeout> | null = null;
		const scheduleNextMinute = () => {
			const msToNextMin = Math.max(200, 60_000 - (Date.now() % 60_000) + 30);
			timer = setTimeout(() => {
				updateClockStrings();
				scheduleNextMinute();
			}, msToNextMin);
		};
		scheduleNextMinute();
		return () => {
			if (timer !== null) clearTimeout(timer);
		};
	});

	// Immediately refresh Caps Lock, clear stale hints, and refocus password input on system resume
	let lastHandledResumeSeq = 0;
	$effect(() => {
		if (resumeSeq !== lastHandledResumeSeq) {
			lastHandledResumeSeq = resumeSeq;
			clearAllHoverHints();
			refreshCapsLock(false);
			updateClockStrings();
			try {
				entryWidget?.grab_focus?.();
			} catch {
				// ignore
			}
		}
	});

	// Forward announcements to Orca / AT-SPI2 on the active window
	$effect(() => {
		if (announcementSeq !== lastSpokenSeq && activeWindowWidget && lastAnnouncement?.text) {
			lastSpokenSeq = announcementSeq;
			announce(activeWindowWidget, lastAnnouncement.text, lastAnnouncement.priority);
		}
	});

	const initials = $derived.by(() => {
		const src = displayName.trim() || 'U';
		const parts = src.split(/\s+/).filter(Boolean);
		if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
		return src.slice(0, 2).toUpperCase();
	});

	function refreshCapsLock(announceChange = false): void {
		try {
			const Gdk = getGI('Gdk', '4.0');
			const kbd = Gdk?.Display?.get_default?.()?.get_default_seat?.()?.get_keyboard?.();
			if (kbd && typeof kbd.get_caps_lock_state === 'function') {
				const next = Boolean(kbd.get_caps_lock_state());
				if (announceChange && next !== capsLockOn && activeWindowWidget) {
					announce(activeWindowWidget, next ? 'Caps Lock is on' : 'Caps Lock is off', 'high');
				}
				capsLockOn = next;
			}
		} catch {
			// ignore
		}
	}

	async function triggerSubmit(): Promise<void> {
		const liveText = entryWidget?.get_text?.();
		const pw = typeof liveText === 'string' && liveText.length > 0 ? liveText : passwordValue;
		await onSubmit?.(pw);
	}

	const focusEntry = setup((wgt: any) => {
		entryWidget = wgt;
		const extraCleanup = onEntryAttach?.(wgt);
		syncThemeAccentRgb();
		refreshCapsLock(false);
		const tryFocus = () => {
			try {
				wgt.grab_focus?.();
				refreshCapsLock(false);
			} catch {
				// ignore
			}
		};
		if (wgt.get_mapped?.()) tryFocus();
		const t = setTimeout(tryFocus, 40);
		return () => {
			clearTimeout(t);
			extraCleanup?.();
			if (entryWidget === wgt) entryWidget = null;
		};
	});

	/**
	 * 180 Hz VSync-locked `Gtk.Fixed` (`setFixedChildTransform`) spring choreography
	 * for non-tearing movement of `.lock-glass-host` cards and foreground hero elements.
	 * Clears `GskTransform` (`null`) immediately on settle for 0% idle overhead.
	 */
	function attachFixedSpring(kind: 'clock' | 'center' | 'panel', monKey: string) {
		return setup((child: any) => {
			const GLib = getGI('GLib', '2.0');
			const fixed = child?.get_parent?.();
			let tickId: number | null = null;
			let pendingFn: (() => void) | null = null;
			let exited = false;

			const stopTick = () => {
				if (tickId !== null) {
					const id = tickId;
					tickId = null;
					try {
						child.remove_tick_callback?.(id);
					} catch {
						// ignore
					}
				}
			};

			const queueHosts = () => {
				queueDrawGlassHosts(child);
				stageByMonitor[monKey]?.queue_draw?.();
			};

			const runSpring = (opts: {
				fromY: number;
				toY: number;
				fromScale: number;
				toScale: number;
				fromOpacity: number;
				toOpacity: number;
				durationMs: number;
				bounce: number;
			}) => {
				stopTick();
				const durMs = scaleDuration(opts.durationMs);
				if (
					!fixed ||
					isReducedMotion() ||
					getAnimationScale() <= 0 ||
					durMs <= 0 ||
					typeof child.add_tick_callback !== 'function'
				) {
					if (opts.toOpacity > 0) setFixedChildTransform(fixed, child, null);
					child.set_opacity?.(opts.toOpacity);
					queueHosts();
					return;
				}

				const bounceScale = untrack(() => chromeElevation) === 'refract' ? 1 : 0.35;
				const basePhysics = springFromDurationBounce(durMs / 1000, opts.bounce * bounceScale);
				const yPhysics = { ...basePhysics, posEps: 0.15, velEps: 1.0 };
				const sPhysics = { ...basePhysics, posEps: 0.001, velEps: 0.01 };
				const yState: SpringState = { value: opts.fromY, velocity: 0 };
				const sState: SpringState = { value: opts.fromScale, velocity: 0 };
				let lastUs = 0;
				let startUs = 0;
				const fadeMs = Math.max(80, durMs * 0.62);

				const w0 = Math.max(1, child.get_width?.() || 396);
				const h0 = Math.max(1, child.get_height?.() || 180);
				setFixedChildTransform(fixed, child, {
					y: opts.fromY,
					scaleX: opts.fromScale,
					scaleY: opts.fromScale,
					originX: w0 / 2,
					originY: h0 / 2
				});
				child.set_opacity?.(opts.fromOpacity);
				queueHosts();

				tickId = child.add_tick_callback((_w: any, clock: any) => {
					const nowUs =
						clock?.get_frame_time?.() ??
						(GLib?.get_monotonic_time?.() ?? performance.now() * 1000);
					if (lastUs === 0) {
						lastUs = nowUs;
						startUs = nowUs;
						return GLib?.SOURCE_CONTINUE ?? true;
					}
					const dt = scaleSpringDt(
						Math.min(0.05, Math.max(0.0005, (nowUs - lastUs) / 1_000_000 || getRefreshRateDt(child)))
					);
					lastUs = nowUs;

					const yActive = stepSpring(yState, opts.toY, dt, yPhysics);
					const sActive = stepSpring(sState, opts.toScale, dt, sPhysics);
					const elapsedMs = Math.max(0, (nowUs - startUs) / 1000);
					const opT = Math.min(1, elapsedMs / fadeMs);
					const opEased =
						opts.toOpacity >= opts.fromOpacity
							? 1 - Math.pow(1 - opT, 3)
							: opT * opT;
					child.set_opacity?.(
						opts.fromOpacity + (opts.toOpacity - opts.fromOpacity) * opEased
					);

					const curW = Math.max(1, child.get_width?.() || w0);
					const curH = Math.max(1, child.get_height?.() || h0);
					if (!yActive && !sActive && opT >= 1) {
						tickId = null;
						if (opts.toOpacity > 0) {
							setFixedChildTransform(fixed, child, null);
						} else {
							setFixedChildTransform(fixed, child, {
								y: opts.toY,
								scaleX: opts.toScale,
								scaleY: opts.toScale,
								originX: curW / 2,
								originY: curH / 2
							});
						}
						child.set_opacity?.(opts.toOpacity);
						queueHosts();
						return GLib?.SOURCE_REMOVE ?? false;
					}

					setFixedChildTransform(fixed, child, {
						y: yState.value,
						scaleX: sState.value,
						scaleY: sState.value,
						originX: curW / 2,
						originY: curH / 2
					});
					queueHosts();
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			};

			const runEnter = () => {
				if (exited || untrack(() => unlocking)) return;
				if (kind === 'clock') {
					runSpring({
						fromY: -10,
						toY: 0,
						fromScale: 0.985,
						toScale: 1,
						fromOpacity: 0,
						toOpacity: 1,
						durationMs: 320,
						bounce: 0.06
					});
				} else if (kind === 'panel') {
					runSpring({
						fromY: 12,
						toY: 0,
						fromScale: 0.972,
						toScale: 1,
						fromOpacity: 0,
						toOpacity: 1,
						durationMs: 220,
						bounce: 0.08
					});
				} else {
					runSpring({
						fromY: 16,
						toY: 0,
						fromScale: 0.96,
						toScale: 1,
						fromOpacity: 0,
						toOpacity: 1,
						durationMs: 300,
						bounce: 0.08
					});
				}
			};

			const runExit = () => {
				if (exited) return;
				exited = true;
				runSpring({
					fromY: 0,
					toY: kind === 'clock' ? -8 : 10,
					fromScale: 1,
					toScale: kind === 'clock' ? 0.985 : 0.965,
					fromOpacity: 1,
					toOpacity: 0,
					durationMs: 175,
					bounce: 0
				});
			};

			activeExitRunners.add(runExit);

			const alreadyEntered = untrack(() => Boolean(enteredByMonitor[monKey]));
			if (untrack(() => unlocking)) {
				runExit();
			} else if (alreadyEntered) {
				runEnter();
			} else {
				if (!isReducedMotion() && getAnimationScale() > 0 && scaleDuration(300) > 0) {
					child.set_opacity?.(0);
				}
				let set = pendingEnterByMonitor.get(monKey);
				if (!set) {
					set = new Set();
					pendingEnterByMonitor.set(monKey, set);
				}
				pendingFn = runEnter;
				set.add(pendingFn);
			}

			return () => {
				stopTick();
				activeExitRunners.delete(runExit);
				if (pendingFn) {
					const set = pendingEnterByMonitor.get(monKey);
					set?.delete(pendingFn);
					if (set && set.size === 0) pendingEnterByMonitor.delete(monKey);
				}
			};
		});
	}

	const windowByMonitorKey = new Map<string, any>();

	$effect(() => {
		const win = windowByMonitorKey.get(activeMonitorKey) ?? null;
		if (win) activeWindowWidget = win;
	});

	function attachSurfaceWindow(monKey: string) {
		return setup((win: any) => {
			applyA11yToWindow(win);
			mountedWindows.add(win);
			windowByMonitorKey.set(monKey, win);
			const initialMon = untrack(() => monitors.find((m) => m.key === monKey));
			const isActiveMon = untrack(() => activeMonitorKey === monKey);
			if (isActiveMon) activeWindowWidget = win;
			const extraCleanup = initialMon ? onWindowAttach?.(win, initialMon, isActiveMon) : undefined;

			return () => {
				extraCleanup?.();
				mountedWindows.delete(win);
				if (windowByMonitorKey.get(monKey) === win) windowByMonitorKey.delete(monKey);
				const copy = { ...enteredByMonitor };
				delete copy[monKey];
				enteredByMonitor = copy;
				if (activeWindowWidget === win) activeWindowWidget = null;
			};
		});
	}

	/**
	 * VSync-locked entrance driver on `.lock-stage`.
	 *
	 * Paints frame 1 at `opacity = 0.01` so GTK4 uploads the fullscreen backdrop texture
	 * BEFORE starting the 340ms cubic-out opacity + staggered CSS transform reveal on frame 2.
	 */
	function attachStage(monKey: string) {
		return setup((stage: any) => {
			stageByMonitor = { ...stageByMonitor, [monKey]: stage };
			const GLib = getGI('GLib', '2.0');
			const scope = new SignalScope();
			let tickId: number | null = null;
			let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
			let started = false;

			const clearHandles = () => {
				if (tickId !== null) {
					const id = tickId;
					tickId = null;
					try {
						stage.remove_tick_callback?.(id);
					} catch {
						// ignore
					}
				}
				if (fallbackTimer !== null) {
					clearTimeout(fallbackTimer);
					fallbackTimer = null;
				}
			};

			const finishInstant = () => {
				clearHandles();
				stage.set_opacity?.(1);
				enteredByMonitor = { ...enteredByMonitor, [monKey]: true };
				flushMonitorEnter(monKey);
			};

			const startEntrance = () => {
				if (started) return;
				started = true;
				if (isReducedMotion() || getAnimationScale() <= 0) {
					finishInstant();
					return;
				}

				const isNativeLock = untrack(() => Boolean(useNativeSessionLock));
				if (isNativeLock) {
					// Keep opaque frame 0 under ext-session-lock-v1; only animate foreground chrome in
					stage.set_opacity?.(1);
					if (typeof stage.add_tick_callback !== 'function') {
						fallbackTimer = setTimeout(() => {
							fallbackTimer = null;
							enteredByMonitor = { ...enteredByMonitor, [monKey]: true };
							flushMonitorEnter(monKey);
						}, 16);
						return;
					}
					let committedFrame0 = false;
					stage.queue_draw?.();
					tickId = stage.add_tick_callback((w: any) => {
						w.set_opacity?.(1);
						if (!committedFrame0) {
							committedFrame0 = true;
							w.queue_draw?.();
							return GLib?.SOURCE_CONTINUE ?? true;
						}
						tickId = null;
						enteredByMonitor = { ...enteredByMonitor, [monKey]: true };
						flushMonitorEnter(monKey);
						return GLib?.SOURCE_REMOVE ?? false;
					});
					return;
				}

				stage.set_opacity?.(0.01);

				if (typeof stage.add_tick_callback !== 'function') {
					fallbackTimer = setTimeout(finishInstant, 32);
					return;
				}

				const DURATION_MS = scaleDuration(340);
				if (DURATION_MS <= 0) {
					finishInstant();
					return;
				}
				let phaseStep = 0;
				let startUs = 0;
				stage.queue_draw?.();

				tickId = stage.add_tick_callback((w: any, clock: any) => {
					if (unlocking) {
						tickId = null;
						w.set_opacity?.(1);
						return GLib?.SOURCE_REMOVE ?? false;
					}
					const nowUs =
						clock?.get_frame_time?.() ??
						(GLib?.get_monotonic_time?.() ?? performance.now() * 1000);

					if (phaseStep === 0) {
						phaseStep = 1;
						w.set_opacity?.(0.01);
						w.queue_draw?.();
						return GLib?.SOURCE_CONTINUE ?? true;
					}

					if (phaseStep === 1) {
						phaseStep = 2;
						startUs = nowUs;
						enteredByMonitor = { ...enteredByMonitor, [monKey]: true };
						flushMonitorEnter(monKey);
						w.set_opacity?.(0.04);
						w.queue_draw?.();
						return GLib?.SOURCE_CONTINUE ?? true;
					}

					const elapsedMs = Math.max(0, (nowUs - startUs) / 1000);
					const t = Math.min(1, elapsedMs / DURATION_MS);
					const u = 1 - t;
					const eased = 1 - u * u * u;
					w.set_opacity?.(0.01 + 0.99 * eased);
					w.queue_draw?.();

					if (t >= 1) {
						tickId = null;
						w.set_opacity?.(1);
						return GLib?.SOURCE_REMOVE ?? false;
					}
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			};

			const immediateEnter = isReducedMotion() || getAnimationScale() <= 0;
			enteredByMonitor = { ...enteredByMonitor, [monKey]: immediateEnter };
			if (!immediateEnter && !untrack(() => Boolean(useNativeSessionLock))) {
				stage.set_opacity?.(0.01);
			} else {
				stage.set_opacity?.(1);
			}

			scope.connect(stage, 'map', startEntrance);
			if (stage.get_mapped?.()) startEntrance();

			scope.add(clearHandles);
			scope.add(() => {
				if (errorPulseTimer !== null) {
					clearTimeout(errorPulseTimer);
					errorPulseTimer = null;
				}
				if (errorShakeTimer !== null) {
					clearTimeout(errorShakeTimer);
					errorShakeTimer = null;
				}
				if (errorRestartTimer !== null) {
					clearTimeout(errorRestartTimer);
					errorRestartTimer = null;
				}
				if (stageByMonitor[monKey] === stage) {
					const next = { ...stageByMonitor };
					delete next[monKey];
					stageByMonitor = next;
				}
			});
			return () => scope.dispose();
		});
	}
</script>

{#each monitors as mon, idx (mon.key)}
	{@const isFocusedMon = mon.key === activeMonitorKey || (!activeMonitorKey && idx === 0)}
	{@const hasWallpaper = Boolean(mon.wallpaperPath) && !isHighContrast && !isReduceTransparency}
	{@const stagePhase = unlocking
		? 'exit'
		: enteredByMonitor[mon.key]
			? 'shown'
			: 'enter'}
	{@const glassCtx: AuthScreenGlassContext = {
		stage: stageByMonitor[mon.key] ?? null,
		texture: glassTexByMonitor[mon.key] ?? null,
		monitorKey: mon.key,
		setHint: setHoverHint
	}}
	<window
		class={[
			'shell-lock-window',
			'no-blur',
			{
				'tablet-mode': isTablet,
				'native-session-lock': useNativeSessionLock,
				unlocking
			}
		]}
		{namespace}
		layer={useNativeSessionLock ? undefined : 'overlay'}
		anchor={useNativeSessionLock ? undefined : 'top bottom left right'}
		exclusivity={useNativeSessionLock ? undefined : 'ignore'}
		keymode={useNativeSessionLock ? undefined : isFocusedMon ? 'exclusive' : 'on-demand'}
		monitor={useNativeSessionLock ? undefined : mon.monitor}
		visible={!useNativeSessionLock}
		decorated={false}
		accessible-role="dialog"
		aria-label={ariaLabel}
		{@attach attachSurfaceWindow(mon.key)}
		{@attach attachActivityAndWake}
		{@attach focusTrap({ autoFocus: false, restoreFocus: false })}
		{@attach shortcut('Escape', () => onEscape?.())}
		onpointerenter={() => onSelectMonitor?.(mon, idx)}
	>
		<overlay
			class="lock-stage"
			class:native-lock={useNativeSessionLock}
			class:auth-theme-opaque={!isGlassTheme}
			class:auth-texture-grid={isTextureGrid && !isHighContrast}
			class:auth-elevation-offset={chromeElevation === 'offset'}
			class:auth-elevation-hairline={chromeElevation === 'hairline'}
			class:auth-elevation-shadow={chromeElevation === 'shadow'}
			class:auth-emphasis-invert={emphasisActive === 'invert'}
			class:auth-emphasis-underline={emphasisActive === 'underline'}
			class:auth-emphasis-tonal={emphasisActive === 'tonal'}
			class:auth-headers-upper={headersUpper}
			class:auth-high-contrast={isHighContrast}
			class:auth-reduced-transparency={isReduceTransparency}
			class:auth-no-wallpaper={!hasWallpaper}
			class:phase-enter={stagePhase === 'enter'}
			class:phase-shown={stagePhase === 'shown'}
			class:phase-exit={stagePhase === 'exit'}
			hexpand
			vexpand
			{@attach attachStage(mon.key)}
		>
			<box class="lock-backdrop-wrap" hexpand vexpand>
				{#if hasWallpaper}
					<BlurredBackdrop
						file={mon.wallpaperPath}
						width={mon.width}
						height={mon.height}
						blurRadius={isGlassTheme ? 0 : 2}
						dim={isGlassTheme ? 0.04 : 0.16}
						vignette={true}
					/>
				{:else}
					<box class="lock-backdrop-solid" hexpand vexpand />
				{/if}
			</box>

			<box
				type="overlay"
				class="lock-scrim"
				orientation="vertical"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				{@attach attachScrimDismiss}
			>
				<!-- Zone 1: Quiet Floating Header -->
				<centerbox class="lock-topbar" hexpand vexpand={false} valign="start">
					<box type="start" spacing={8} valign="center" vexpand={false}>
						{#if topStart}
							{@render topStart(glassCtx)}
						{/if}
						{#if isPreview && isFocusedMon}
							<overlay
								class="lock-glass-host lock-glass-pill"
								hexpand={false}
								vexpand={false}
								halign="start"
								valign="center"
								{@attach liquidGlassBackdrop({
									getStage: () => stageByMonitor[mon.key] ?? null,
									getTexture: () => glassTexByMonitor[mon.key] ?? null,
									radius: 999,
									surface: 'pill'
								})}
							>
								<button
									type="overlay"
									class="lock-pill lock-preview-chip"
									focusable
									aria-label="Exit preview"
									onclick={() => onClosePreview?.()}
								>
									<box spacing={6} valign="center">
										<MatIcon name="visibility" size={13} />
										<label class="lock-preview-label">{previewLabel}</label>
										<MatIcon name="close" size={12} />
									</box>
								</button>
							</overlay>
						{/if}
					</box>

					<box type="end" spacing={6} valign="center" vexpand={false}>
						{#if (kbdShortCode && onSwitchKbd) || netIcon || (batIcon && batPercent !== null) || (isFocusedMon && onToggleA11y)}
							<overlay
								class="lock-glass-host lock-glass-pill"
								hexpand={false}
								vexpand={false}
								valign="center"
								{@attach liquidGlassBackdrop({
									getStage: () => stageByMonitor[mon.key] ?? null,
									getTexture: () => glassTexByMonitor[mon.key] ?? null,
									radius: 999,
									surface: 'pill'
								})}
							>
								<box type="overlay" class="lock-top-cluster" spacing={2} valign="center">
									{#if kbdShortCode && onSwitchKbd}
										<button
											class="lock-cluster-btn"
											focusable
											aria-label={`Switch keyboard layout, current ${kbdFullName || kbdShortCode}`}
											tooltip={`Keyboard: ${kbdFullName || kbdShortCode}`}
											{@attach attachHint('top-end', () => `Keyboard: ${kbdFullName || kbdShortCode}`)}
											onclick={() => onSwitchKbd?.()}
										>
											<label class="lock-pill-text">{kbdShortCode}</label>
										</button>
									{/if}

									{#if netIcon || (batIcon && batPercent !== null)}
										{#if kbdShortCode && onSwitchKbd}
											<box class="lock-cluster-sep" valign="center" />
										{/if}
										<box class="lock-cluster-status" spacing={8} valign="center">
											{#if netIcon}
												<box
													valign="center"
													tooltip={netTooltip}
													aria-label={netTooltip}
													{@attach attachHint('top-end', () => netTooltip)}
												>
													<MatIcon name={netIcon} size={14} />
												</box>
											{/if}
											{#if batIcon && batPercent !== null}
												{@const resolvedBatTip = batTooltip || `Battery: ${batPercent}%`}
												<box
													spacing={4}
													valign="center"
													tooltip={resolvedBatTip}
													aria-label={resolvedBatTip}
													{@attach attachHint('top-end', () => batTooltip || `Battery: ${batPercent}%`)}
												>
													<MatIcon name={batIcon} size={14} class="lock-bat-icon" />
													<label class="lock-pill-text shell-num">{batPercent}%</label>
												</box>
											{/if}
										</box>
									{/if}

									{#if isFocusedMon && onToggleA11y}
										{#if (kbdShortCode && onSwitchKbd) || netIcon || (batIcon && batPercent !== null)}
											<box class="lock-cluster-sep" valign="center" />
										{/if}
										<button
											class="lock-cluster-icon-btn"
											class:active={a11yOpen}
											width-request={isTablet ? 40 : 28}
											height-request={isTablet ? 40 : 28}
											focusable
											aria-expanded={a11yOpen}
											aria-label="Accessibility quick settings"
											tooltip="Accessibility"
											{@attach attachHint('top-end', () => 'Accessibility')}
											onclick={() => onToggleA11y?.()}
											{@attach attachA11yToggle}
										>
											<MatIcon name="accessibility_new" size={15} />
										</button>
									{/if}
								</box>
							</overlay>
						{/if}
					</box>
				</centerbox>

				<!-- Zone 2: Upper-Third Editorial Hero Clock & Optional Live Strip -->
				{#if showClock || belowClock}
					<box
						class="lock-upper-zone"
						orientation="vertical"
						halign="center"
						valign="start"
						vexpand={false}
						spacing={14}
					>
						{#if showClock}
							<fixed class="lock-clock-fixed" halign="center" valign="center">
								<box
									class="lock-hero-clock"
									orientation="vertical"
									halign="center"
									spacing={0}
									{@attach attachFixedSpring('clock', mon.key)}
								>
									<label class="lock-date">{fullDate}</label>
									<label class="lock-clock shell-num">{clockTime}</label>
								</box>
							</fixed>
						{/if}

						{#if isFocusedMon && belowClock}
							<box orientation="vertical" halign="center" spacing={8}>
								{@render belowClock(glassCtx)}
							</box>
						{/if}
					</box>
				{/if}

				<!-- Open Breathing Middle Canvas (keeps wallpaper artwork unobstructed) -->
				<box vexpand hexpand can-target={false} />

				<!-- Zone 3: Grounded Lower Auth Dock (never displaced by top-bar popovers) -->
				<box
					class="lock-lower-zone"
					orientation="vertical"
					halign="center"
					valign="end"
					vexpand={false}
					spacing={12}
				>
					{#if isFocusedMon}
						{#if afterAuth}
							<box
								orientation="vertical"
								halign="center"
								{@attach attachAfterAuthWrap}
							>
								{@render afterAuth(glassCtx)}
							</box>
						{/if}

						<fixed class="lock-center-fixed" halign="center" valign="start">
							<box
								class="lock-auth-stack"
								orientation="vertical"
								spacing={12}
								halign="center"
								{@attach attachFixedSpring('center', mon.key)}
							>
								<!-- Sleek Floating Identity Block -->
								{#if onIdentityClick}
									<button
										class="lock-identity-btn"
										focusable
										halign="center"
										{@attach attachIdentityBtn}
										aria-label={identityAriaLabel || displayName}
										tooltip={identityTooltip || displayName}
										onclick={() => onIdentityClick?.()}
									>
										<box orientation="vertical" spacing={7} halign="center">
											{#if showAvatar}
												{#if avatarPath}
													<box class="lock-avatar-img" halign="center" valign="center">
														<CoverImage
															file={avatarPath}
															width={62}
															height={62}
															radius={31}
															label={`${displayName} avatar`}
														/>
													</box>
												{:else}
													<box
														class="lock-avatar"
														width-request={62}
														height-request={62}
														hexpand={false}
														vexpand={false}
														halign="center"
														valign="center"
													>
														<label class="lock-avatar-text" hexpand vexpand xalign={0.5} yalign={0.5}>
															{initials}
														</label>
													</box>
												{/if}
											{/if}

											<box spacing={5} halign="center" valign="center">
												<label class="lock-user-name">{displayName}</label>
												{#if identityExtra}
													{@render identityExtra(glassCtx)}
												{/if}
											</box>
										</box>
									</button>
								{:else}
									<box orientation="vertical" spacing={7} halign="center">
										{#if showAvatar}
											{#if avatarPath}
												<box class="lock-avatar-img" halign="center" valign="center">
													<CoverImage
														file={avatarPath}
														width={56}
														height={56}
														radius={28}
														label={`${displayName} avatar`}
													/>
												</box>
											{:else}
												<box
													class="lock-avatar"
													width-request={56}
													height-request={56}
													hexpand={false}
													vexpand={false}
													halign="center"
													valign="center"
												>
													<label class="lock-avatar-text" hexpand vexpand xalign={0.5} yalign={0.5}>
														{initials}
													</label>
												</box>
											{/if}
										{/if}

										<box spacing={5} halign="center" valign="center">
											<label class="lock-user-name">{displayName}</label>
											{#if identityExtra}
												{@render identityExtra(glassCtx)}
											{/if}
										</box>
									</box>
								{/if}

								{#if beforeCapsule}
									{@render beforeCapsule(glassCtx)}
								{/if}

								<!-- Single-Rim Smoked-Glass Auth Capsule -->
								<overlay
									class="lock-auth-glass lock-glass-host lock-glass-pill"
									class:has-error={Boolean(errorMessage || isLockedOut)}
									class:error-pulse={errorPulse}
									hexpand={false}
									vexpand={false}
									halign="center"
									valign="center"
									{@attach liquidGlassBackdrop({
										getStage: () => stageByMonitor[mon.key] ?? null,
										getTexture: () => glassTexByMonitor[mon.key] ?? null,
										radius: 999,
										surface: 'modal',
										getState: () =>
											errorPulse
												? 'pulse'
												: errorMessage || isLockedOut
													? 'error'
													: entryFocused
														? 'focused'
														: 'idle'
									})}
								>
									<box
										type="overlay"
										class="lock-auth-capsule"
										class:has-error={Boolean(errorMessage || isLockedOut)}
										class:error-pulse={errorPulse}
										width-request={296}
										halign="center"
										valign="center"
									>
										<box
											class="lock-auth-input-wrap"
											class:shaking={errorShake}
											hexpand
											spacing={4}
											valign="center"
										>
											{#if awaitingSecondFactor}
												<box class="lock-input-lead" valign="center" can-target={false}>
													<MatIcon name="key" size={15} class="lock-input-icon" />
												</box>
											{/if}

											<overlay hexpand valign="center">
												<entry
													{@attach focusEntry}
													hexpand
													class="lock-entry"
													class:masked-shapes={promptStyle === 'secret' &&
														!showPassword &&
														passwordValue.length > 0}
													visibility={promptStyle === 'visible' || showPassword}
													sensitive={!authenticating && !isLockedOut}
													placeholder-text={isLockedOut
														? `Wait ${lockoutRemainingSec}s`
														: promptLabel && promptLabel !== 'Enter password…'
															? promptLabel
															: 'Enter Password'}
													aria-label={awaitingSecondFactor ? promptLabel : 'Password'}
													onfocus={() => {
														entryFocused = true;
														if (inputMode?.tabletMode) {
															void Promise.resolve(inputMode.showOsk?.()).catch(() => {});
														}
													}}
													onblur={() => {
														entryFocused = false;
													}}
													onkeydown={() => refreshCapsLock(true)}
													onkeyup={() => refreshCapsLock(true)}
													oninput={(val: string) => {
														refreshCapsLock(false);
														onPasswordInput?.(val ?? '');
													}}
													onactivate={() => void triggerSubmit()}
												/>
												<box type="overlay" hexpand vexpand can-target={false}>
													<PasswordIndicator
														count={passwordValue.length}
														visible={promptStyle === 'secret' && !showPassword}
														radius={5.6}
														step={17}
														accentRgb={isGlassTheme ? [0.95, 0.97, 1.0] : themeAccentRgb}
													/>
												</box>
											</overlay>

											{#if capsLockOn}
												<label
													class="lock-caps-badge"
													valign="center"
													xalign={0.5}
													yalign={0.5}
													accessible-role="alert"
													aria-label="Caps Lock is on"
												>
													CAPS
												</label>
											{/if}

											{#if promptStyle === 'secret' && passwordValue.length > 0}
												<button
													class="lock-util-btn"
													class:active={showPassword}
													width-request={isTablet ? 40 : 30}
													height-request={isTablet ? 40 : 30}
													hexpand={false}
													valign="center"
													focusable
													aria-pressed={showPassword}
													aria-label={showPassword ? 'Hide password' : 'Show password'}
													tooltip={showPassword ? 'Hide Password' : 'Show Password'}
													onclick={() => onToggleShowPassword?.()}
												>
													<MatIcon
														name={showPassword ? 'visibility_off' : 'visibility'}
														size={15}
													/>
												</button>
											{/if}

											{#if showOskBtn && onToggleOsk}
												<button
													class="lock-util-btn"
													class:active={Boolean(inputMode?.oskVisible)}
													width-request={isTablet ? 40 : 30}
													height-request={isTablet ? 40 : 30}
													hexpand={false}
													valign="center"
													focusable
													aria-pressed={Boolean(inputMode?.oskVisible)}
													aria-label="Toggle on-screen keyboard"
													tooltip="On-Screen Keyboard"
													onclick={() => onToggleOsk?.()}
												>
													<MatIcon name="keyboard" size={15} />
												</button>
											{/if}

											<button
												class="lock-submit-btn"
												class:ready={passwordValue.length > 0 || promptStyle === 'visible'}
												class:authenticating
												width-request={isTablet ? 40 : 32}
												height-request={isTablet ? 40 : 32}
												hexpand={false}
												valign="center"
												focusable
												aria-label={submitLabel}
												tooltip={isLockedOut
													? `Locked out (${lockoutRemainingSec}s)`
													: submitLabel}
												sensitive={!authenticating && !isLockedOut}
												onclick={() => void triggerSubmit()}
											>
												<MatIcon
													name={authenticating || isLockedOut ? 'hourglass_top' : 'arrow_forward'}
													size={15}
												/>
											</button>
										</box>
									</box>
								</overlay>

								{#if errorMessage || isLockedOut}
									<box
										class="lock-error-pill"
										spacing={6}
										halign="center"
										valign="center"
										accessible-role="alert"
									>
										<MatIcon name="error" size={13} class="lock-error-icon" />
										<label class="lock-error-text" wrap max-width-chars={44}>
											{errorMessage
												? isLockedOut
													? `${errorMessage} · Wait ${lockoutRemainingSec}s`
													: errorMessage
												: `Too many attempts — try again in ${lockoutRemainingSec}s`}
										</label>
									</box>
								{:else if statusLine}
									{#if statusClickable && onStatusClick}
										<button
											class="lock-status-btn"
											focusable
											halign="center"
											aria-label={statusAriaLabel || statusLine}
											onclick={() => onStatusClick?.()}
										>
											<label class="lock-status-sub">{statusLine}</label>
										</button>
									{:else}
										<label class="lock-status-sub" halign="center">{statusLine}</label>
									{/if}
								{/if}

								{#if belowCapsule}
									<box
										class="lock-below-capsule-slot"
										halign="center"
										valign="start"
										{@attach attachBelowCapsuleSlot}
									>
										{@render belowCapsule(glassCtx)}
									</box>
								{/if}
							</box>
						</fixed>
					{:else}
						<fixed class="lock-center-fixed" halign="center" valign="start">
							<overlay
								class="lock-glass-host lock-glass-pill"
								hexpand={false}
								vexpand={false}
								halign="center"
								valign="center"
								{@attach attachFixedSpring('center', mon.key)}
								{@attach liquidGlassBackdrop({
									getStage: () => stageByMonitor[mon.key] ?? null,
									getTexture: () => glassTexByMonitor[mon.key] ?? null,
									radius: 999,
									surface: 'pill'
								})}
							>
								<button
									type="overlay"
									class="lock-pill lock-kbd-btn"
									focusable
									aria-label={inactivePrompt}
									onclick={() => onSelectMonitor?.(mon, idx)}
								>
									<box spacing={6} valign="center">
										<MatIcon name={inactiveIcon} size={14} class="shell-primary-icon" />
										<label class="lock-pill-sub">{inactivePrompt}</label>
									</box>
								</button>
							</overlay>
						</fixed>
					{/if}
				</box>

				<!-- Bottom breathing spacer (power icons live cleanly in bottom-right corner overlay) -->
			</box>

			<!-- Bottom-Right Anchored Whisper-Quiet Power Icon Dock -->
			{#if isFocusedMon && showPowerActions}
				<box
					type="overlay"
					class="lock-bottombar lock-bottom-end-layer"
					orientation="vertical"
					spacing={8}
					halign="end"
					valign="end"
					hexpand={false}
					vexpand={false}
				>
					{#if confirmPower}
						<box class="lock-confirm-pill" spacing={7} halign="end" valign="center">
							<MatIcon name="warning" size={13} />
							<label>Click {formatPowerActionName(confirmPower)} again to confirm</label>
						</box>
					{:else if powerNotice}
						<box class="lock-notice-pill" halign="end">
							<label class="lock-pill-sub">{powerNotice}</label>
						</box>
					{:else if hoverHints.power}
						<box class="lock-hover-tooltip" halign="end" can-target={false}>
							<label>{hoverHints.power}</label>
						</box>
					{/if}

					<overlay
						class="lock-glass-host lock-glass-pill"
						hexpand={false}
						vexpand={false}
						halign="end"
						valign="end"
						{@attach attachPowerDock}
						{@attach liquidGlassBackdrop({
							getStage: () => stageByMonitor[mon.key] ?? null,
							getTexture: () => glassTexByMonitor[mon.key] ?? null,
							radius: 999,
							surface: 'pill'
						})}
					>
						<box type="overlay" class="lock-power-dock" spacing={2} halign="center" valign="center">
							{#if showDisplayOff && onDisplayOff}
								<button
									class="lock-power-icon-btn"
									width-request={isTablet ? 40 : 30}
									height-request={isTablet ? 40 : 30}
									focusable
									aria-label="Turn Off Display"
									tooltip="Turn Off Display"
									{@attach attachHint('power', () => 'Turn Off Display')}
									onclick={() => onDisplayOff?.()}
								>
									<MatIcon name="desktop_access_disabled" size={15} />
								</button>
							{/if}
							{#if onPowerAction}
								<button
									class="lock-power-icon-btn"
									class:armed={confirmPower === 'suspend'}
									width-request={isTablet ? 40 : 30}
									height-request={isTablet ? 40 : 30}
									focusable
									aria-label="Sleep"
									tooltip="Sleep"
									{@attach attachHint('power', () => 'Sleep')}
									onclick={() => onPowerAction?.('suspend')}
								>
									<MatIcon name="bedtime" size={15} />
								</button>
								<button
									class="lock-power-icon-btn"
									class:armed={confirmPower === 'reboot'}
									width-request={isTablet ? 40 : 30}
									height-request={isTablet ? 40 : 30}
									focusable
									aria-label="Reboot"
									tooltip="Reboot"
									{@attach attachHint('power', () => 'Reboot')}
									onclick={() => onPowerAction?.('reboot')}
								>
									<MatIcon name="restart_alt" size={15} />
								</button>
								<button
									class="lock-power-icon-btn danger"
									class:armed={confirmPower === 'poweroff'}
									width-request={isTablet ? 40 : 30}
									height-request={isTablet ? 40 : 30}
									focusable
									aria-label="Shut Down"
									tooltip="Shut Down"
									{@attach attachHint('power', () => 'Shut Down')}
									onclick={() => onPowerAction?.('poweroff')}
								>
									<MatIcon name="power_settings_new" size={15} />
								</button>
							{/if}
						</box>
					</overlay>
				</box>
			{/if}

			<!-- Top-Left Anchored Popover Layer (e.g. Hosted Session Chooser — zero layout shift) -->
			{#if isFocusedMon && topStartPopover}
				<box
					type="overlay"
					class="lock-top-popover-layer"
					halign="start"
					valign="start"
					hexpand={false}
					vexpand={false}
				>
					{@render topStartPopover(glassCtx)}
				</box>
			{/if}

			<!-- Top-Right Anchored Popover Layer (Accessibility Quick Panel — matches top-left popover!) -->
			{#if isFocusedMon && a11yOpen}
				<box
					type="overlay"
					class="lock-top-end-popover-layer"
					halign="end"
					valign="start"
					hexpand={false}
					vexpand={false}
				>
					<overlay
						class="lock-picker-card lock-a11y-card lock-glass-host"
						hexpand={false}
						vexpand={false}
						halign="end"
						valign="start"
						{@attach attachA11yCard}
						{@attach focusTrap({
							active: () => a11yOpen,
							autoFocus: true,
							restoreFocus: false,
							onEscape: () => onCloseA11y?.()
						})}
						{@attach liquidGlassBackdrop({
							getStage: () => stageByMonitor[mon.key] ?? null,
							getTexture: () => glassTexByMonitor[mon.key] ?? null,
							radius: 18,
							surface: 'modal'
						})}
					>
						<box type="overlay" class="lock-a11y-inner" width-request={336}>
							<A11yQuickPanel
								{inputMode}
								compact={true}
								showHeader={true}
								showBack={false}
								targetWindows={getTargetWindows ? getTargetWindows() : [...mountedWindows]}
								onback={() => onCloseA11y?.()}
								onchange={(st) => onA11yChange?.(st)}
							/>
						</box>
					</overlay>
				</box>
			{/if}

			<!-- Inline Frosted Hover Tooltips (icon-only controls; works natively under ext-session-lock-v1) -->
			{#if isFocusedMon && hoverHints['top-end'] && !a11yOpen && !dpmsFading && !sleeping}
				<box
					type="overlay"
					class="lock-top-end-hint-layer"
					halign="end"
					valign="start"
					hexpand={false}
					vexpand={false}
					can-target={false}
				>
					<box class="lock-hover-tooltip" can-target={false}>
						<label>{hoverHints['top-end']}</label>
					</box>
				</box>
			{/if}

			<!-- Smooth Sleep / Cancellable DPMS Blackout Curtain -->
			{#if sleeping}
				<box
					type="overlay"
					class="lock-dpms-fade sleeping"
					hexpand
					vexpand
					halign="fill"
					valign="fill"
					accessible-role="status"
					aria-label="Entering sleep"
				>
					<box hexpand vexpand halign="center" valign="center" spacing={10}>
						<MatIcon name="bedtime" size={20} class="lock-sleep-status" />
						<label class="lock-sleep-status">Sleeping…</label>
					</box>
				</box>
			{:else if dpmsFading}
				<button
					type="overlay"
					class="lock-dpms-fade"
					hexpand
					vexpand
					aria-label="Wake display"
					onclick={() => {
						if (Date.now() - dpmsShownAtMs >= 220) {
							onCancelDpms?.();
						}
					}}
				/>
			{/if}
		</overlay>
	</window>
{/each}
