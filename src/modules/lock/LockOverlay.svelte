<script lang="ts">
	/**
	 * Sleek Animated Multi-Monitor Accessible Lockscreen (`src/modules/lock/LockOverlay.svelte`).
	 *
	 * - Crisp light-blur wallpaper (`blurRadius={2}`, `dim={0.14}`) preserving photographic detail.
	 * - Smooth staggered entrance & graceful zoom/fade unlock exit (`.unlocking`) honoring reduced-motion.
	 * - Zero information duplication: borderless floating identity, compact single-pill top-right status,
	 *   and single-line privacy notification pill.
	 * - Wide, uncluttered pill password input with external circular Eye & Unlock buttons to the right.
	 * - Uses `createSessionLock()` (`ext-session-lock-v1`), `shell-pam`, `fprintd`, OSK, and A11y panel.
	 */
	import {
		announce,
		focusTrap,
		getGI,
		isReducedMotion,
		scaleDuration,
		setup,
		shortcut,
		SignalScope
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		A11yQuickPanel,
		BlurredBackdrop,
		CoverImage,
		MatIcon,
		PasswordShapes,
		type A11ySettingsState
	} from '#ui';
	import { applyA11yToWindow } from '#ui';
	import { getMonitorKey, lockController } from './controller.svelte.ts';

	let {
		ctx
	}: {
		ctx?: ModuleContext;
	} = $props();

	const auth = $derived(lockController.getAuth(ctx));
	const session = $derived(lockController.getSession(ctx));
	const compositor = $derived(lockController.getCompositor(ctx));
	const media = $derived(lockController.getMedia(ctx));
	const battery = $derived(lockController.getBattery(ctx));
	const network = $derived(lockController.getNetwork(ctx));
	const notifs = $derived(lockController.getNotifications(ctx));
	const inputMode = $derived(lockController.getInputMode(ctx));
	const portal = $derived(lockController.getPortal(ctx));

	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const showOskBtn = $derived(
		Boolean(inputMode && (inputMode.oskAvailable || inputMode.tabletMode || inputMode.hasTouch))
	);
	const dpmsPaused = $derived(Boolean(session?.dpmsOff || lockController.monitorsOff));

	let confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);
	let powerNotice = $state('');
	let capsLockOn = $state(false);
	let enteredByMonitor = $state<Record<string, boolean>>({});
	let entryWidget: any = null;
	let activeWindowWidget: any = null;
	let lastSpokenSeq = 0;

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
		fullDate = d.toLocaleDateString(undefined, {
			weekday: 'long',
			month: 'long',
			day: 'numeric'
		});
	}

	$effect(() => {
		if (!lockController.isActive || dpmsPaused) return;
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

	// Forward controller announcements to Orca / AT-SPI2 on the active lock window
	$effect(() => {
		const seq = lockController.announcementSeq;
		const msg = lockController.lastAnnouncement;
		if (seq !== lastSpokenSeq && activeWindowWidget && msg.text) {
			lastSpokenSeq = seq;
			announce(activeWindowWidget, msg.text, msg.priority);
		}
	});

	const displayName = $derived(auth?.displayName || auth?.username || 'User');
	const avatarPath = $derived(auth?.avatarPath ?? null);

	const initials = $derived.by(() => {
		const src = displayName.trim() || 'U';
		const parts = src.split(/\s+/).filter(Boolean);
		if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
		return src.slice(0, 2).toUpperCase();
	});

	const kbdShortCode = $derived.by(() => {
		const raw = compositor?.keyboardLayouts?.currentName?.trim() ?? '';
		if (!raw) return '';
		const paren = raw.match(/\(([A-Z]{2,3})\)/);
		if (paren) return paren[1];
		return raw.slice(0, 2).toUpperCase();
	});

	const netIcon = $derived.by(() => {
		if (!network) return '';
		if (network.primaryKind === 'ethernet') return 'lan';
		if (network.primaryKind === 'wifi') {
			const sig = network.wifi.signal;
			return sig >= 70 ? 'wifi' : sig >= 35 ? 'wifi_2_bar' : 'wifi_1_bar';
		}
		if (network.primaryKind === 'wwan') return 'signal_cellular_alt';
		return 'wifi_off';
	});

	const netTooltip = $derived.by(() => {
		if (!network) return '';
		if (network.primaryKind === 'ethernet') return 'Ethernet connected';
		if (network.primaryKind === 'wifi') {
			return lockController.showSsid && network.wifi.ssid
				? `Wi-Fi: ${network.wifi.ssid}`
				: 'Wi-Fi connected';
		}
		if (network.primaryKind === 'wwan') {
			return lockController.showSsid && network.wwan?.carrier
				? network.wwan.carrier
				: 'Cellular connected';
		}
		return 'Offline';
	});

	const batIcon = $derived.by(() => {
		if (!battery || !battery.present) return '';
		if (battery.charging) return 'battery_charging_full';
		if (battery.percent >= 85) return 'battery_full';
		if (battery.percent >= 50) return 'battery_4_bar';
		if (battery.percent >= 20) return 'battery_2_bar';
		return 'battery_alert';
	});

	const activeStatusLine = $derived.by(() => {
		if (lockController.authenticating) {
			return lockController.infoMessage || 'Verifying…';
		}
		if (lockController.isLockedOut) {
			return `Too many attempts — try again in ${lockController.lockoutRemainingSec}s`;
		}
		if (lockController.infoMessage) {
			return lockController.infoMessage;
		}
		if (lockController.awaitingSecondFactor && lockController.promptLabel) {
			return lockController.promptLabel;
		}
		if (lockController.fingerprintEnabled && lockController.fingerprintStatus) {
			return lockController.fingerprintStatus;
		}
		return '';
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

	function monitorGeom(monitor: any): { width: number; height: number } {
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0 && g.height > 0) return { width: g.width, height: g.height };
		} catch {
			// fallback
		}
		return { width: 1707, height: 1067 };
	}

	async function handleSubmit(): Promise<void> {
		const liveText = entryWidget?.get_text?.();
		const pw =
			typeof liveText === 'string' && liveText.length > 0
				? liveText
				: lockController.passwordBuffer;
		if (!pw && lockController.isPreview) {
			lockController.closeDemo();
			return;
		}
		const ok = await lockController.submitPassword(pw);
		if (!ok && entryWidget) {
			try {
				entryWidget.set_text?.('');
				entryWidget.grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	function triggerPowerAction(action: 'suspend' | 'reboot' | 'poweroff'): void {
		if (lockController.isPreview) {
			powerNotice = `Preview mode: "${action}" is disabled`;
			setTimeout(() => {
				if (powerNotice.includes(action)) powerNotice = '';
			}, 2400);
			return;
		}
		if (!session) {
			powerNotice = 'Session power provider unavailable';
			setTimeout(() => (powerNotice = ''), 2400);
			return;
		}
		if (confirmPower !== action) {
			confirmPower = action;
			announce(activeWindowWidget, `Activate ${action} again to confirm`, 'high');
			setTimeout(() => {
				if (confirmPower === action) confirmPower = null;
			}, 4500);
			return;
		}
		confirmPower = null;
		if (action === 'suspend') void session.suspend().catch(() => {});
		else if (action === 'reboot') void session.reboot().catch(() => {});
		else if (action === 'poweroff') void session.powerOff().catch(() => {});
	}

	function handleA11yChange(state: A11ySettingsState): void {
		if (!portal) return;
		void portal.setHighContrast?.(state.highContrast)?.catch(() => {});
		void portal.setReducedMotion?.(state.reduceMotion)?.catch(() => {});
		void portal.setReducedTransparency?.(state.reduceTransparency)?.catch(() => {});
		void portal.setTextScale?.(state.textScale)?.catch(() => {});
	}

	function toggleOsk(): void {
		if (!inputMode) return;
		const willShow = !inputMode.oskVisible;
		void inputMode.toggleOsk?.()?.catch(() => {});
		announce(
			activeWindowWidget,
			`On-screen keyboard ${willShow ? 'shown' : 'hidden'}`,
			'medium'
		);
	}

	const focusEntry = setup((wgt: any) => {
		entryWidget = wgt;
		refreshCapsLock(false);
		const t = setTimeout(() => {
			try {
				wgt.grab_focus?.();
				refreshCapsLock(false);
			} catch {
				// ignore
			}
		}, 40);
		return () => {
			clearTimeout(t);
			if (entryWidget === wgt) entryWidget = null;
		};
	});

	function attachLockSurface(monitor: any, monKey: string, isActiveMon: boolean) {
		return setup((win: any) => {
			applyA11yToWindow(win);
			const unregister = lockController.registerWindow(win);
			if (isActiveMon) activeWindowWidget = win;

			if (lockController.isNativeSessionLock) {
				lockController.attachSessionLockWindow(win, monitor);
				win.present?.();
			}

			return () => {
				unregister();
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
	 * Prevents wall-clock transition skipping during initial fullscreen Wayland map.
	 */
	function attachLockStage(monKey: string) {
		return setup((stage: any) => {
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
			};

			const startEntrance = () => {
				if (started) return;
				started = true;
				if (isReducedMotion()) {
					finishInstant();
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
					if (lockController.unlocking) {
						tickId = null;
						w.set_opacity?.(1);
						return GLib?.SOURCE_REMOVE ?? false;
					}
					const nowUs =
						clock?.get_frame_time?.() ??
						(GLib?.get_monotonic_time?.() ?? performance.now() * 1000);

					// Frame 1: let GTK4 commit & upload initial `.phase-enter` geometry at 1% opacity
					if (phaseStep === 0) {
						phaseStep = 1;
						w.set_opacity?.(0.01);
						w.queue_draw?.();
						return GLib?.SOURCE_CONTINUE ?? true;
					}

					// Frame 2: start clock cleanly AFTER first paint and trigger staggered CSS transforms
					if (phaseStep === 1) {
						phaseStep = 2;
						startUs = nowUs;
						enteredByMonitor = { ...enteredByMonitor, [monKey]: true };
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

			enteredByMonitor = { ...enteredByMonitor, [monKey]: isReducedMotion() };
			if (!isReducedMotion()) stage.set_opacity?.(0.01);

			scope.connect(stage, 'map', startEntrance);
			if (stage.get_mapped?.()) startEntrance();

			scope.add(clearHandles);
			return () => scope.dispose();
		});
	}
</script>

{#if lockController.isActive}
	{#each lockController.monitors as monitor, idx (getMonitorKey(monitor, idx))}
		{@const monKey = getMonitorKey(monitor, idx)}
		{@const isFocusedMon = monKey === lockController.activeMonitorKey || (!lockController.activeMonitorKey && idx === 0)}
		{@const geom = monitorGeom(monitor)}
		{@const useNativeSession = lockController.isNativeSessionLock}
		{@const backdropPath = lockController.resolveWallpaperForMonitor(monitor)}
		{@const stagePhase = lockController.unlocking
			? 'exit'
			: enteredByMonitor[monKey]
				? 'shown'
				: 'enter'}
		<window
			class={['shell-lock-window', 'no-blur', { 'tablet-mode': isTablet, unlocking: lockController.unlocking }]}
			namespace="shell-lock"
			layer={useNativeSession ? undefined : 'overlay'}
			anchor={useNativeSession ? undefined : 'top bottom left right'}
			exclusivity={useNativeSession ? undefined : 'ignore'}
			keymode={useNativeSession ? undefined : isFocusedMon ? 'exclusive' : 'on-demand'}
			monitor={useNativeSession ? undefined : monitor}
			visible={!useNativeSession}
			decorated={false}
			accessible-role="dialog"
			aria-label="Lock screen"
			{@attach attachLockSurface(monitor, monKey, isFocusedMon)}
			{@attach focusTrap({ autoFocus: false, restoreFocus: false })}
			{@attach shortcut('Escape', () => {
				if (lockController.a11yOpen) {
					lockController.a11yOpen = false;
					return;
				}
				if (lockController.awaitingSecondFactor) {
					lockController.cancelPamChallenge();
					try {
						entryWidget?.set_text?.('');
						entryWidget?.grab_focus?.();
					} catch {
						// ignore
					}
					return;
				}
				if (confirmPower) {
					confirmPower = null;
					return;
				}
				if (lockController.dpmsFading) {
					lockController.cancelDpmsFade();
					return;
				}
				if (lockController.isPreview) lockController.closeDemo();
			})}
			onpointerenter={() => lockController.setActiveMonitor(monitor, idx)}
		>
			<overlay
				class="lock-stage"
				class:phase-enter={stagePhase === 'enter'}
				class:phase-shown={stagePhase === 'shown'}
				class:phase-exit={stagePhase === 'exit'}
				hexpand
				vexpand
				{@attach attachLockStage(monKey)}
			>
				<box class="lock-backdrop-wrap" hexpand vexpand>
					<BlurredBackdrop
						file={backdropPath}
						width={geom.width}
						height={geom.height}
						blurRadius={2}
						dim={0.14}
						vignette={true}
					/>
				</box>

				<box
					type="overlay"
					class="lock-scrim"
					orientation="vertical"
					hexpand
					vexpand
					halign="fill"
					valign="fill"
				>
					<!-- Whisper-Minimal Top Bar (Zero duplicate user/OSK/SSID clutter) -->
					<centerbox class="lock-topbar" hexpand>
						<box type="start" spacing={8} valign="center">
							{#if lockController.isPreview}
								<button
									class="lock-pill lock-preview-chip"
									focusable
									aria-label="Exit lock screen preview"
									onclick={() => lockController.closeDemo()}
								>
									<box spacing={6} valign="center">
										<MatIcon name="visibility" size={14} />
										<label class="lock-preview-label">Preview · Esc</label>
										<MatIcon name="close" size={13} />
									</box>
								</button>
							{/if}
						</box>

						<box type="end" spacing={6} valign="center">
							{#if compositor?.keyboardLayouts && compositor.keyboardLayouts.names.length > 1}
								<button
									class="lock-pill lock-kbd-btn compact"
									focusable
									aria-label={`Switch keyboard layout, current ${compositor.keyboardLayouts.currentName}`}
									tooltip={`Keyboard: ${compositor.keyboardLayouts.currentName}`}
									onclick={() => void compositor.keyboardLayouts?.switchNext()}
								>
									<label class="lock-pill-text">{kbdShortCode}</label>
								</button>
							{/if}

							{#if isFocusedMon}
								<button
									class="lock-circle-btn"
									class:active={lockController.a11yOpen}
									width-request={isTablet ? 44 : 34}
									height-request={isTablet ? 44 : 34}
									focusable
									aria-expanded={lockController.a11yOpen}
									aria-label="Accessibility quick settings"
									tooltip="Accessibility"
									onclick={() => (lockController.a11yOpen = !lockController.a11yOpen)}
								>
									<MatIcon name="accessibility_new" size={16} />
								</button>
							{/if}

							{#if network || (battery && battery.present)}
								<box class="lock-pill lock-status-pill" spacing={9} valign="center">
									{#if network}
										<box valign="center" tooltip={netTooltip} aria-label={netTooltip}>
											<MatIcon name={netIcon} size={15} />
										</box>
									{/if}
									{#if battery && battery.present}
										<box spacing={4} valign="center" aria-label={`Battery ${battery.percent} percent`}>
											<MatIcon name={batIcon} size={15} class="shell-primary-icon" />
											<label class="lock-pill-text shell-num">{battery.percent}%</label>
										</box>
									{/if}
								</box>
							{/if}
						</box>
					</centerbox>

					<!-- Sleek Centered Hero: Clock + Floating Identity & Wide External-Button Input -->
					<box
						orientation="vertical"
						vexpand
						hexpand
						halign="center"
						valign="center"
						spacing={24}
					>
						{#if lockController.showClock}
							<box class="lock-hero-clock" orientation="vertical" halign="center" spacing={2}>
								<label class="lock-date">{fullDate}</label>
								<label class="lock-clock shell-num">{clockTime}</label>
							</box>
						{/if}

						{#if isFocusedMon}
							{#if lockController.a11yOpen}
								<box class="lock-a11y-card" width-request={364}>
									<A11yQuickPanel
										{inputMode}
										compact={true}
										showHeader={true}
										showBack={true}
										targetWindows={lockController.getLockWindows()}
										onback={() => (lockController.a11yOpen = false)}
										onchange={handleA11yChange}
									/>
								</box>
							{:else}
								<box class="lock-auth-stack" orientation="vertical" spacing={14} halign="center">
									<!-- Borderless Floating User Avatar & Name -->
									<box orientation="vertical" spacing={8} halign="center">
										{#if lockController.showAvatar}
											{#if avatarPath}
												<box class="lock-avatar-img" halign="center" valign="center">
													<CoverImage
														file={avatarPath}
														width={68}
														height={68}
														radius={34}
														label={`${displayName} avatar`}
													/>
												</box>
											{:else}
												<box
													class="lock-avatar"
													width-request={68}
													height-request={68}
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

										<box spacing={6} halign="center" valign="center">
											<label class="lock-user-name">{displayName}</label>
											{#if lockController.fingerprintEnabled && (auth?.fprintAvailable || lockController.fingerprintStatus)}
												<button
													class="lock-fprint-btn"
													focusable
													aria-label={lockController.fingerprintRetryExhausted
														? 'Retry fingerprint authentication'
														: 'Fingerprint authentication status'}
													tooltip={lockController.fingerprintRetryExhausted
														? 'Click to retry fingerprint'
														: lockController.fingerprintStatus || 'Touch fingerprint sensor'}
													onclick={() => lockController.retryFingerprint()}
												>
													<MatIcon
														name="fingerprint"
														size={18}
														class={lockController.fingerprintState === 'no-match' ||
														lockController.fingerprintState === 'locked-out'
															? 'shell-danger-icon'
															: 'shell-primary-icon'}
													/>
												</button>
											{/if}
										</box>
									</box>

									<!-- Unified Segmented Auth Input Bar: Recessed Input + Merged Options (Hide / OSK) + Distinct Send Action -->
									<box
										class="lock-auth-bar"
										class:has-error={Boolean(lockController.errorMessage)}
										width-request={404}
										spacing={0}
										halign="center"
										valign="center"
									>
										<box class="lock-input-zone" hexpand spacing={9} valign="fill">
											<box valign="center" can-target={false}>
												<MatIcon
													name={lockController.awaitingSecondFactor ? 'key' : 'lock'}
													size={15}
													class="lock-input-icon"
												/>
											</box>

											<overlay hexpand valign="center">
												<entry
													{@attach focusEntry}
													hexpand
													class="lock-entry"
													class:masked-shapes={lockController.promptStyle === 'secret' &&
														!lockController.showPassword &&
														lockController.passwordBuffer.length > 0}
													visibility={lockController.promptStyle === 'visible' ||
														lockController.showPassword}
													sensitive={!lockController.authenticating && !lockController.isLockedOut}
													placeholder-text={lockController.isLockedOut
														? `Wait ${lockController.lockoutRemainingSec}s…`
														: lockController.promptLabel || 'Enter password…'}
													aria-label={lockController.awaitingSecondFactor
														? lockController.promptLabel
														: 'Password'}
													onfocus={() => {
														if (inputMode?.tabletMode) {
															void inputMode.showOsk?.()?.catch(() => {});
														}
													}}
													onkeydown={() => refreshCapsLock(true)}
													onkeyup={() => refreshCapsLock(true)}
													oninput={(val: string) => {
														refreshCapsLock(false);
														lockController.setPasswordBuffer(val ?? '');
													}}
													onactivate={() => void handleSubmit()}
												/>
												<box type="overlay" hexpand vexpand can-target={false}>
													<PasswordShapes
														count={lockController.passwordBuffer.length}
														visible={lockController.promptStyle === 'secret' &&
															!lockController.showPassword}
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
										</box>

										{#if lockController.promptStyle === 'secret'}
											<box class="lock-auth-divider" vexpand />

											<button
												class="lock-util-btn"
												class:active={lockController.showPassword}
												width-request={isTablet ? 44 : 40}
												height-request={44}
												hexpand={false}
												vexpand
												focusable
												aria-pressed={lockController.showPassword}
												aria-label={lockController.showPassword ? 'Hide password' : 'Show password'}
												tooltip={lockController.showPassword ? 'Hide Password' : 'Show Password'}
												onclick={() => lockController.toggleShowPassword()}
											>
												<MatIcon
													name={lockController.showPassword ? 'visibility_off' : 'visibility'}
													size={17}
												/>
											</button>
										{/if}

										{#if showOskBtn}
											<box class="lock-auth-divider" vexpand />

											<button
												class="lock-util-btn"
												class:active={Boolean(inputMode?.oskVisible)}
												width-request={isTablet ? 44 : 40}
												height-request={44}
												hexpand={false}
												vexpand
												focusable
												aria-pressed={Boolean(inputMode?.oskVisible)}
												aria-label="Toggle on-screen keyboard"
												tooltip="On-Screen Keyboard"
												onclick={toggleOsk}
											>
												<MatIcon name="keyboard" size={17} />
											</button>
										{/if}

										<button
											class="lock-submit-seg"
											width-request={isTablet ? 54 : 50}
											height-request={44}
											hexpand={false}
											vexpand
											focusable
											aria-label="Unlock"
											tooltip={lockController.isLockedOut
												? `Locked out (${lockController.lockoutRemainingSec}s)`
												: 'Unlock'}
											sensitive={!lockController.authenticating && !lockController.isLockedOut}
											onclick={() => void handleSubmit()}
										>
											<MatIcon
												name={lockController.authenticating || lockController.isLockedOut
													? 'hourglass_top'
													: 'arrow_forward'}
												size={19}
											/>
										</button>
									</box>

									{#if lockController.errorMessage || lockController.isLockedOut}
										<box
											class="lock-error-pill"
											spacing={6}
											halign="center"
											valign="center"
											accessible-role="alert"
										>
											<MatIcon name="error" size={14} />
											<label class="lock-error-text" wrap max-width-chars={44}>
												{lockController.errorMessage
													? lockController.isLockedOut
														? `${lockController.errorMessage} · Wait ${lockController.lockoutRemainingSec}s`
														: lockController.errorMessage
													: `Too many attempts — try again in ${lockController.lockoutRemainingSec}s`}
											</label>
										</box>
									{:else if activeStatusLine}
										{#if lockController.fingerprintRetryExhausted}
											<button
												class="lock-status-btn"
												focusable
												halign="center"
												aria-label="Retry fingerprint authentication"
												onclick={() => lockController.retryFingerprint()}
											>
												<label class="lock-status-sub">{activeStatusLine}</label>
											</button>
										{:else}
											<label class="lock-status-sub" halign="center">{activeStatusLine}</label>
										{/if}
									{/if}
								</box>

								<!-- Slim Floating Media Capsule (only when enabled and a player is active) -->
								{#if lockController.showMedia && media && media.activePlayer}
									{@const mediaFrac =
										media.durationSec > 0
											? Math.max(0, Math.min(1, media.positionSec / media.durationSec))
											: 0}
									<box
										class="lock-media-card"
										orientation="vertical"
										spacing={7}
										width-request={404}
										accessible-role="region"
										aria-label="Media playback controls"
									>
										<box spacing={10} valign="center">
											<CoverImage
												file={media.artLocalPath}
												width={38}
												height={38}
												radius={8}
												scrim="none"
											/>
											<box orientation="vertical" spacing={1} hexpand valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={20} class="lock-media-title">
													{media.title || media.activePlayer.identity}
												</label>
												<label xalign={0} ellipsize="end" max-width-chars={22} class="lock-media-artist">
													{media.artist || media.activePlayer.identity}
												</label>
											</box>
											<box spacing={4} valign="center">
												<button
													class="lock-media-btn"
													focusable
													disabled={!media.canPrev}
													aria-label="Previous track"
													tooltip="Previous track"
													onclick={() => void media.prev()}
												>
													<MatIcon name="skip_previous" size={17} />
												</button>
												<button
													class="lock-media-btn primary"
													focusable
													aria-label="Play/Pause"
													tooltip={media.playing ? 'Pause' : 'Play'}
													onclick={() => void media.playPause()}
												>
													<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={18} />
												</button>
												<button
													class="lock-media-btn"
													focusable
													disabled={!media.canNext}
													aria-label="Next track"
													tooltip="Next track"
													onclick={() => void media.next()}
												>
													<MatIcon name="skip_next" size={17} />
												</button>
											</box>
										</box>
										{#if media.durationSec > 0}
											<progressbar class="lock-media-progress" fraction={mediaFrac} />
										{/if}
									</box>
								{/if}

								<!-- Single-Line Whisper Privacy Notification Pill -->
								{#if notifs && notifs.items.length > 0}
									<box
										class="lock-notifs-pill"
										spacing={7}
										halign="center"
										valign="center"
										accessible-role="status"
										aria-label={`${notifs.items.length} notification${notifs.items.length === 1 ? '' : 's'}`}
									>
										<MatIcon name="notifications" size={14} class="shell-primary-icon" />
										<label class="lock-pill-sub shell-num">
											{notifs.items.length} notification{notifs.items.length === 1 ? '' : 's'}
										</label>
									</box>
								{/if}
							{/if}
						{:else}
							<button
								class="lock-pill lock-kbd-btn"
								focusable
								aria-label="Unlock on this display"
								onclick={() => lockController.setActiveMonitor(monitor, idx)}
							>
								<box spacing={6} valign="center">
									<MatIcon name="lock" size={14} class="shell-primary-icon" />
									<label class="lock-pill-sub">Click here to unlock</label>
								</box>
							</button>
						{/if}
					</box>

					<!-- Bottom Floating Power Actions Dock -->
					{#if isFocusedMon && lockController.showPowerActions}
						<box class="lock-bottombar" orientation="vertical" spacing={8} halign="center">
							{#if confirmPower}
								<box class="lock-confirm-pill" spacing={8} halign="center" valign="center">
									<MatIcon name="warning" size={14} />
									<label>Click {confirmPower} again to confirm</label>
								</box>
							{:else if powerNotice}
								<box class="lock-pill" halign="center">
									<label class="lock-pill-sub">{powerNotice}</label>
								</box>
							{/if}

							<box class="lock-power-dock" spacing={4} halign="center" valign="center">
								{#if !lockController.isPreview && compositor}
									<button
										class="lock-power-btn"
										focusable
										aria-label="Turn off display"
										tooltip="Turn off display (DPMS)"
										onclick={() => lockController.lockAndOutputsOff()}
									>
										<box spacing={5} valign="center">
											<MatIcon name="monitor" size={15} />
											<label>Display Off</label>
										</box>
									</button>
								{/if}
								{#if session || lockController.isPreview}
									<button
										class="lock-power-btn"
										class:armed={confirmPower === 'suspend'}
										focusable
										aria-label="Suspend"
										tooltip="Suspend"
										onclick={() => triggerPowerAction('suspend')}
									>
										<box spacing={5} valign="center">
											<MatIcon name="bedtime" size={15} />
											<label>Suspend</label>
										</box>
									</button>
									<button
										class="lock-power-btn"
										class:armed={confirmPower === 'reboot'}
										focusable
										aria-label="Reboot"
										tooltip="Reboot"
										onclick={() => triggerPowerAction('reboot')}
									>
										<box spacing={5} valign="center">
											<MatIcon name="restart_alt" size={15} />
											<label>Reboot</label>
										</box>
									</button>
									<button
										class="lock-power-btn danger"
										class:armed={confirmPower === 'poweroff'}
										focusable
										aria-label="Shut Down"
										tooltip="Shut Down"
										onclick={() => triggerPowerAction('poweroff')}
									>
										<box spacing={5} valign="center">
											<MatIcon name="power_settings_new" size={15} />
											<label>Shut Down</label>
										</box>
									</button>
								{/if}
							</box>
						</box>
					{/if}
				</box>

				<!-- Cancellable DPMS Blackout Curtain -->
				{#if lockController.dpmsFading}
					<button
						type="overlay"
						class="lock-dpms-fade"
						hexpand
						vexpand
						aria-label="Cancel display sleep"
						onclick={() => lockController.cancelDpmsFade()}
					/>
				{/if}
			</overlay>
		</window>
	{/each}
{/if}
