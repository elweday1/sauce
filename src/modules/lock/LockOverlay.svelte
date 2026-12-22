<script lang="ts">
	/**
	 * Hardened `ext-session-lock-v1` Lockscreen (`src/modules/lock/LockOverlay.svelte`).
	 *
	 * Shares the exact same Liquid Glass visual chrome & stylesheet (`#ui/AuthScreen` +
	 * `authScreenCss`) as the boot greeter (`greeter`), plugging in `ext-session-lock-v1`,
	 * PAM/fprintd auth, MPRIS media controls, privacy notification pill, and DPMS controls.
	 */
	import { onDestroy } from 'svelte';
	import { announce } from '#ui/a11y';
	import { getGI, setup, SignalScope } from '#ui/surface';
	import { liquidGlassBackdrop } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import {
		AuthScreen,
		CoverImage,
		getA11yStore,
		MatIcon,
		type A11ySettingsState,
		type AuthScreenGlassContext,
		type AuthScreenMonitor
	} from '#ui';
	import { getMonitorKey, lockController } from './controller.svelte.ts';
	import { lockHost } from './widget-host.svelte.ts';

	let {
		ctx,
		app
	}: {
		ctx?: ModuleContext;
		app?: any;
	} = $props();

	const extProvider = $derived(lockHost.provider);

	$effect(() => {
		if (extProvider) {
			extProvider.setApp?.(app ?? null);
			return () => extProvider.setApp?.(null);
		}
		lockController.setApp(app ?? null);
		return () => lockController.setApp(null);
	});

	const topStartWidgets = $derived(lockHost.widgetsFor('top-start'));
	const topStartPopoverWidgets = $derived(lockHost.widgetsFor('top-start-popover'));
	const belowClockWidgets = $derived(lockHost.widgetsFor('below-clock'));
	const identityWidgets = $derived(lockHost.widgetsFor('identity'));
	const beforeCapsuleWidgets = $derived(lockHost.widgetsFor('before-capsule'));
	const belowCapsuleWidgets = $derived(lockHost.widgetsFor('below-capsule'));
	const afterAuthWidgets = $derived(lockHost.widgetsFor('after-auth'));

	const auth = $derived(lockController.getAuth(ctx));
	const session = $derived(lockController.getSession(ctx));
	const compositor = $derived(lockController.getCompositor(ctx));
	const media = $derived(lockController.getMedia(ctx));
	const battery = $derived(lockController.getBattery(ctx));
	const network = $derived(lockController.getNetwork(ctx));
	const notifs = $derived(lockController.getNotifications(ctx));
	const inputMode = $derived(lockController.getInputMode(ctx));
	const portal = $derived(lockController.getPortal(ctx));

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const showOskBtn = $derived(
		Boolean(inputMode && (inputMode.tabletMode || inputMode.oskVisible))
	);
	const dpmsPaused = $derived(Boolean(session?.dpmsOff || lockController.monitorsOff));

	let confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);
	let powerNotice = $state('');
	let confirmPowerTimer: ReturnType<typeof setTimeout> | null = null;
	let powerNoticeTimer: ReturnType<typeof setTimeout> | null = null;
	let entryWidget: any = null;
	let activeWindowWidget: any = null;

	function clearConfirmPower(): void {
		if (confirmPowerTimer !== null) {
			clearTimeout(confirmPowerTimer);
			confirmPowerTimer = null;
		}
		confirmPower = null;
	}

	function setTemporaryPowerNotice(msg: string, durationMs = 2400): void {
		if (powerNoticeTimer !== null) {
			clearTimeout(powerNoticeTimer);
			powerNoticeTimer = null;
		}
		powerNotice = msg;
		powerNoticeTimer = setTimeout(() => {
			powerNoticeTimer = null;
			powerNotice = '';
		}, durationMs);
	}

	$effect(() => {
		if (!lockController.isActive) {
			clearConfirmPower();
			if (powerNoticeTimer !== null) {
				clearTimeout(powerNoticeTimer);
				powerNoticeTimer = null;
			}
			powerNotice = '';
		}
	});

	onDestroy(() => {
		clearConfirmPower();
		if (powerNoticeTimer !== null) {
			clearTimeout(powerNoticeTimer);
			powerNoticeTimer = null;
		}
	});

	function monitorGeom(monitor: any): { width: number; height: number } {
		try {
			const g = monitor?.get_geometry?.();
			if (g && g.width > 0 && g.height > 0) return { width: g.width, height: g.height };
		} catch {
			// fallback
		}
		return { width: 1707, height: 1067 };
	}

	const screenMonitors = $derived<AuthScreenMonitor[]>(
		lockController.monitors.map((monitor, idx) => {
			const geom = monitorGeom(monitor);
			return {
				key: getMonitorKey(monitor, idx),
				monitor,
				width: geom.width,
				height: geom.height,
				wallpaperPath: lockController.resolveWallpaperForMonitor(monitor)
			};
		})
	);

	const displayName = $derived(auth?.displayName || auth?.username || 'User');
	const avatarPath = $derived(auth?.avatarPath ?? null);

	const kbdShortCode = $derived.by(() => {
		if (!compositor?.keyboardLayouts || compositor.keyboardLayouts.names.length <= 1) return '';
		const raw = compositor.keyboardLayouts.currentName?.trim() ?? '';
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

	const batTooltip = $derived.by(() => {
		if (!battery || !battery.present) return '';
		const pct = Math.round(battery.percent);
		return battery.charging ? `Battery: ${pct}% · Charging` : `Battery: ${pct}%`;
	});

	function attachSlotHint(glass: AuthScreenGlassContext, getLabel: () => string) {
		return setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk || !glass.setHint) return;
			const scope = new SignalScope();
			const controllers: any[] = [];
			let hovered = false;
			let focused = false;
			const sync = () => {
				glass.setHint?.('auth', hovered || focused ? getLabel() : '');
			};
			if (Gtk.EventControllerMotion) {
				const motion = new Gtk.EventControllerMotion();
				scope.connect(motion, 'enter', () => {
					hovered = true;
					sync();
				});
				scope.connect(motion, 'leave', () => {
					hovered = false;
					sync();
				});
				widget.add_controller?.(motion);
				controllers.push(motion);
			}
			if (Gtk.EventControllerFocus) {
				const focusCtrl = new Gtk.EventControllerFocus();
				scope.connect(focusCtrl, 'enter', () => {
					focused = true;
					sync();
				});
				scope.connect(focusCtrl, 'leave', () => {
					focused = false;
					sync();
				});
				widget.add_controller?.(focusCtrl);
				controllers.push(focusCtrl);
			}
			return () => {
				if (hovered || focused) glass.setHint?.('auth', '');
				scope.dispose();
				for (const c of controllers) {
					try {
						widget.remove_controller?.(c);
					} catch {
						// ignore
					}
				}
			};
		});
	}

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

	function formatDurationSec(sec: number): string {
		const s = Math.max(0, Math.floor(sec));
		const mins = Math.floor(s / 60);
		const rem = s % 60;
		return `${mins}:${rem < 10 ? '0' : ''}${rem}`;
	}

	async function handleSubmit(pw?: string): Promise<void> {
		const secret = pw ?? lockController.passwordBuffer;
		if (!secret && lockController.isPreview) {
			lockController.closeDemo();
			return;
		}
		const ok = await lockController.submitPassword(secret);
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
			const label = action === 'suspend' ? 'Sleep' : action === 'reboot' ? 'Reboot' : 'Shut Down';
			setTemporaryPowerNotice(`Preview mode: "${label}" is disabled`);
			return;
		}
		if (!session) {
			setTemporaryPowerNotice('Session power provider unavailable');
			return;
		}
		// Sleep is non-destructive: execute immediately with a smooth blackout fade.
		if (action === 'suspend') {
			clearConfirmPower();
			void lockController.suspendFromLock();
			return;
		}
		if (confirmPower !== action) {
			clearConfirmPower();
			confirmPower = action;
			const label = action === 'reboot' ? 'Reboot' : 'Shut Down';
			if (activeWindowWidget) {
				announce(activeWindowWidget, `Activate ${label} again to confirm`, 'high');
			}
			confirmPowerTimer = setTimeout(() => {
				confirmPowerTimer = null;
				if (confirmPower === action) confirmPower = null;
			}, 4500);
			return;
		}
		clearConfirmPower();
		if (action === 'reboot') void session.reboot().catch(() => {});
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
		if (activeWindowWidget) {
			announce(
				activeWindowWidget,
				`On-screen keyboard ${willShow ? 'shown' : 'hidden'}`,
				'medium'
			);
		}
	}

	function handleEscape(): void {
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
			clearConfirmPower();
			return;
		}
		if (lockController.dpmsFading) {
			lockController.cancelDpmsFade();
			return;
		}
		if (lockController.isPreview) {
			lockController.closeDemo();
			return;
		}
		lockController.setPasswordBuffer('');
		try {
			entryWidget?.set_text?.('');
			entryWidget?.grab_focus?.();
		} catch {
			// ignore
		}
	}
</script>

{#if extProvider && extProvider.active}
	<AuthScreen
		monitors={extProvider.monitors}
		activeMonitorKey={extProvider.activeMonitorKey}
		onSelectMonitor={(mon, idx) => extProvider.onSelectMonitor(mon, idx)}
		namespace={extProvider.namespace}
		ariaLabel={extProvider.ariaLabel}
		inactivePrompt={extProvider.inactivePrompt}
		inactiveIcon="lock"
		leadIcon="lock"
		useNativeSessionLock={false}
		isPreview={extProvider.isPreview}
		previewLabel={extProvider.previewLabel}
		onClosePreview={() => extProvider.onClosePreview()}
		{isTablet}
		displayName={extProvider.displayName}
		avatarPath={extProvider.avatarPath}
		onIdentityClick={extProvider.onIdentityClick}
		identityAriaLabel={extProvider.identityAriaLabel}
		identityTooltip={extProvider.identityTooltip}
		kbdShortCode={extProvider.kbdShortCode}
		kbdFullName={extProvider.kbdFullName}
		onSwitchKbd={() => extProvider.onSwitchKbd()}
		netIcon={extProvider.netIcon}
		netTooltip={extProvider.netTooltip}
		batIcon={extProvider.batIcon}
		batPercent={extProvider.batPercent}
		batTooltip={extProvider.batTooltip ?? ''}
		sleeping={Boolean(extProvider.sleeping)}
		a11yOpen={extProvider.a11yOpen}
		onToggleA11y={() => extProvider.onToggleA11y()}
		onCloseA11y={() => extProvider.onCloseA11y()}
		onA11yChange={(st) => extProvider.onA11yChange(st)}
		{inputMode}
		{showOskBtn}
		onToggleOsk={toggleOsk}
		promptStyle={extProvider.promptStyle}
		promptLabel={extProvider.promptLabel}
		awaitingSecondFactor={extProvider.awaitingSecondFactor}
		passwordValue={extProvider.passwordValue}
		showPassword={extProvider.showPassword}
		onPasswordInput={(val) => extProvider.onPasswordInput(val)}
		onToggleShowPassword={() => extProvider.onToggleShowPassword()}
		onSubmit={(live) => extProvider.onSubmit(live)}
		submitLabel={extProvider.submitLabel}
		authenticating={extProvider.authenticating}
		errorMessage={extProvider.errorMessage}
		errorSeq={extProvider.errorSeq}
		statusLine={extProvider.statusLine}
		showPowerActions={extProvider.showPowerActions}
		showDisplayOff={false}
		confirmPower={extProvider.confirmPower}
		powerNotice={extProvider.powerNotice}
		onPowerAction={(a) => extProvider.onPowerAction(a)}
		onScrimClick={extProvider.onScrimClick}
		onEscape={() => extProvider.onEscape()}
		onWindowAttach={(win, mon, isFocused) => extProvider.onWindowAttach(win, mon, isFocused)}
		onEntryAttach={(wgt) => extProvider.onEntryAttach(wgt)}
		getTargetWindows={() => extProvider.getTargetWindows()}
	>
		{#snippet topStart(glass)}
			{#each topStartWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet topStartPopover(glass)}
			{#each topStartPopoverWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet belowClock(glass)}
			{#each belowClockWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet identityExtra(glass)}
			{#each identityWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet beforeCapsule(glass)}
			{#each beforeCapsuleWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet belowCapsule(glass)}
			{#each belowCapsuleWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet afterAuth(glass)}
			{#each afterAuthWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}
	</AuthScreen>
{:else if lockController.isActive}
	<AuthScreen
		monitors={screenMonitors}
		activeMonitorKey={lockController.activeMonitorKey}
		onSelectMonitor={(mon, idx) => lockController.setActiveMonitor(mon.monitor, idx)}
		namespace="shell-lock"
		ariaLabel="Lock screen"
		inactivePrompt="Click here to unlock"
		inactiveIcon="lock"
		leadIcon="lock"
		useNativeSessionLock={lockController.isNativeSessionLock}
		unlocking={lockController.unlocking}
		isPreview={lockController.isPreview}
		previewLabel="Preview · Esc"
		onClosePreview={() => lockController.closeDemo()}
		{isTablet}
		{dpmsPaused}
		dpmsFading={lockController.dpmsFading}
		sleeping={lockController.sleeping}
		resumeSeq={lockController.resumeSeq}
		onCancelDpms={() => lockController.cancelDpmsFade()}
		onUserActivity={() => lockController.noteUserActivity()}
		showClock={lockController.showClock}
		showAvatar={lockController.showAvatar}
		{displayName}
		{avatarPath}
		{kbdShortCode}
		kbdFullName={compositor?.keyboardLayouts?.currentName ?? ''}
		onSwitchKbd={() => void compositor?.keyboardLayouts?.switchNext()?.catch(() => {})}
		{netIcon}
		{netTooltip}
		{batIcon}
		batPercent={battery && battery.present ? battery.percent : null}
		{batTooltip}
		a11yOpen={lockController.a11yOpen}
		onToggleA11y={() => (lockController.a11yOpen = !lockController.a11yOpen)}
		onCloseA11y={() => (lockController.a11yOpen = false)}
		onA11yChange={handleA11yChange}
		{inputMode}
		{showOskBtn}
		onToggleOsk={toggleOsk}
		promptStyle={lockController.promptStyle}
		promptLabel={lockController.promptLabel}
		awaitingSecondFactor={lockController.awaitingSecondFactor}
		passwordValue={lockController.passwordBuffer}
		showPassword={lockController.showPassword}
		onPasswordInput={(val) => lockController.setPasswordBuffer(val)}
		onToggleShowPassword={() => lockController.toggleShowPassword()}
		onSubmit={handleSubmit}
		submitLabel="Unlock"
		authenticating={lockController.authenticating}
		isLockedOut={lockController.isLockedOut}
		lockoutRemainingSec={lockController.lockoutRemainingSec}
		errorMessage={lockController.errorMessage}
		errorSeq={lockController.errorSeq}
		statusLine={activeStatusLine}
		statusClickable={lockController.fingerprintRetryExhausted}
		statusAriaLabel="Retry fingerprint authentication"
		onStatusClick={() => lockController.retryFingerprint()}
		showPowerActions={lockController.showPowerActions && Boolean(session || lockController.isPreview || compositor)}
		showDisplayOff={!lockController.isPreview && Boolean(compositor)}
		onDisplayOff={() => lockController.lockAndOutputsOff()}
		{confirmPower}
		{powerNotice}
		onPowerAction={session || lockController.isPreview ? triggerPowerAction : undefined}
		onScrimClick={() => clearConfirmPower()}
		onEscape={handleEscape}
		onWindowAttach={(win, mon, isFocused) => {
			const unregister = lockController.registerWindow(win);
			if (isFocused) activeWindowWidget = win;
			if (lockController.isNativeSessionLock && !lockController.unlocking && !win.in_destruction?.()) {
				if (lockController.attachSessionLockWindow(win, mon.monitor)) {
					win.present?.();
				}
			}
			return () => {
				unregister();
				if (activeWindowWidget === win) activeWindowWidget = null;
			};
		}}
		onEntryAttach={(wgt) => {
			entryWidget = wgt;
			return () => {
				if (entryWidget === wgt) entryWidget = null;
			};
		}}
		getTargetWindows={() => lockController.getLockWindows()}
		announcementSeq={lockController.announcementSeq}
		lastAnnouncement={lockController.lastAnnouncement}
	>
		{#snippet topStart(glass)}
			{#each topStartWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet topStartPopover(glass)}
			{#each topStartPopoverWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet identityExtra(glass)}
			{#if lockController.fingerprintEnabled && (auth?.fprintAvailable || lockController.fingerprintStatus)}
				{@const fprintError =
					lockController.fingerprintState === 'no-match' ||
					lockController.fingerprintState === 'locked-out'}
				<button
					class="lock-fprint-btn"
					class:error={fprintError}
					class:retry={lockController.fingerprintRetryExhausted}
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
						class={fprintError ? 'shell-danger-icon' : 'shell-primary-icon'}
					/>
				</button>
			{/if}
			{#each identityWidgets as w (w.id)}
				{@const Widget = w.component}
				<Widget {glass} {...(w.getProps?.() ?? {})} />
			{/each}
		{/snippet}

		{#snippet belowClock(glass)}
			{@const { stage, texture } = glass}
			{#if lockController.showMedia && media && media.activePlayer}
				{@const mediaFrac =
					media.durationSec > 0
						? Math.max(0, Math.min(1, media.positionSec / media.durationSec))
						: 0}
				<overlay
					class="lock-media-card lock-glass-host lock-glass-card"
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
					{@attach liquidGlassBackdrop({
						getStage: () => stage,
						getTexture: () => texture,
						radius: 20,
						surface: 'card'
					})}
				>
					<box
						type="overlay"
						class="lock-media-inner"
						orientation="vertical"
						spacing={7}
						width-request={320}
						accessible-role="region"
						aria-label="Media playback controls"
					>
						<box spacing={10} valign="center">
							<CoverImage
								file={media.artLocalPath}
								width={38}
								height={38}
								radius={10}
								scrim="none"
							/>
							<box orientation="vertical" spacing={1} hexpand valign="center">
								<label xalign={0} ellipsize="end" max-width-chars={18} class="lock-media-title">
									{media.title || media.activePlayer.identity}
								</label>
								{#if media.artist || (media.title && media.activePlayer.identity)}
									<label xalign={0} ellipsize="end" max-width-chars={20} class="lock-media-artist">
										{media.artist || media.activePlayer.identity}
									</label>
								{/if}
							</box>
							<box spacing={3} valign="center">
								<button
									class="lock-media-btn"
									focusable
									disabled={!media.canPrev}
									aria-label="Previous track"
									tooltip="Previous track"
									onclick={() => void media.prev().catch(() => {})}
								>
									<MatIcon name="skip_previous" size={16} />
								</button>
								<button
									class="lock-media-btn primary"
									focusable
									aria-label={media.playing ? 'Pause' : 'Play'}
									tooltip={media.playing ? 'Pause' : 'Play'}
									onclick={() => void media.playPause().catch(() => {})}
								>
									<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={17} />
								</button>
								<button
									class="lock-media-btn"
									focusable
									disabled={!media.canNext}
									aria-label="Next track"
									tooltip="Next track"
									onclick={() => void media.next().catch(() => {})}
								>
									<MatIcon name="skip_next" size={16} />
								</button>
							</box>
						</box>
						{#if media.durationSec > 0}
							<box orientation="vertical" spacing={3}>
								<progressbar class="lock-media-progress" fraction={mediaFrac} />
								<box>
									<label class="lock-media-time shell-num" xalign={0} hexpand>
										{formatDurationSec(media.positionSec)}
									</label>
									<label class="lock-media-time shell-num" xalign={1}>
										{formatDurationSec(media.durationSec)}
									</label>
								</box>
							</box>
						{/if}
					</box>
				</overlay>
			{/if}

			{#if notifs && notifs.items.length > 0}
				<overlay
					class="lock-notifs-pill lock-glass-host lock-glass-pill"
					hexpand={false}
					vexpand={false}
					halign="center"
					valign="center"
					{@attach liquidGlassBackdrop({
						getStage: () => stage,
						getTexture: () => texture,
						radius: 999,
						surface: 'pill'
					})}
				>
					<box
						type="overlay"
						class="lock-notifs-inner"
						spacing={6}
						halign="center"
						valign="center"
						accessible-role="status"
						aria-label={`${notifs.items.length} notification${notifs.items.length === 1 ? '' : 's'}`}
					>
						<MatIcon name="notifications" size={13} />
						<label class="lock-pill-sub shell-num">
							{notifs.items.length} notification{notifs.items.length === 1 ? '' : 's'}
						</label>
					</box>
				</overlay>
			{/if}
		{/snippet}
	</AuthScreen>
{/if}
