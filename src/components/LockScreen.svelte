<script lang="ts">
	import { createClock, execAsync, getGI, setup, shortcut } from 'svelte-gjs';
	import { BlurredBackdrop, CoverImage, MatIcon, PasswordShapes } from '../shell/index.js';
	import { lockService } from '../services/lock.svelte.ts';
	import { wallpaper } from '../services/wallpaper.svelte.ts';
	import { weather } from '../services/weather.svelte.ts';
	import { prayer } from '../services/prayer.svelte.ts';
	import { control } from '../services/control.svelte.ts';
	import { batteryService } from '../services/battery.svelte.ts';
	import { media } from '../services/media.svelte.ts';
	import { notifications } from '../services/notifications.svelte.ts';
	import { niri } from '../services/niri.svelte.ts';

	let confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);
	let powerNotice = $state('');
	let capsLockOn = $state(false);
	let entryWidget: any = null;

	// 15s cadence — only shows HH:MM, zero 1Hz wakeups!
	const clockTime = createClock(15000, (d) =>
		d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false })
	);

	const fullDate = createClock(60000, (d) =>
		d.toLocaleDateString('en-US', {
			weekday: 'long',
			month: 'long',
			day: 'numeric'
		})
	);

	const w = $derived(weather.current);
	const p = $derived(prayer.current);
	const c = $derived(control.current);
	const b = $derived(batteryService.current);
	const m = $derived(media.current);

	const initials = $derived.by(() => {
		const src = (lockService.realName || lockService.username || 'U').trim();
		const parts = src.split(/\s+/).filter(Boolean);
		if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
		return src.slice(0, 2).toUpperCase();
	});

	const netIcon = $derived(
		c.netType === 'ethernet'
			? 'lan'
			: c.netType === 'wifi'
				? c.wifiSignal >= 70
					? 'wifi'
					: c.wifiSignal >= 35
						? 'wifi_2_bar'
						: 'wifi_1_bar'
				: 'wifi_off'
	);

	const volIcon = $derived(
		c.muted || c.volume === 0 ? 'volume_off' : c.volume < 50 ? 'volume_down' : 'volume_up'
	);

	const batIcon = $derived(
		b.charging
			? 'battery_charging_full'
			: b.percentage >= 85
				? 'battery_full'
				: b.percentage >= 50
					? 'battery_4_bar'
					: b.percentage >= 20
						? 'battery_2_bar'
						: 'battery_alert'
	);

	function refreshCapsLock() {
		try {
			const Gdk = getGI('Gdk', '4.0');
			const kbd = Gdk?.Display?.get_default?.()?.get_default_seat?.()?.get_keyboard?.();
			if (kbd && typeof kbd.get_caps_lock_state === 'function') {
				capsLockOn = Boolean(kbd.get_caps_lock_state());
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

	async function handleSubmit() {
		const liveText = entryWidget?.get_text?.();
		const pw = typeof liveText === 'string' && liveText.length > 0 ? liveText : lockService.passwordBuffer;
		if (!pw && lockService.isPreview) {
			lockService.closePreview();
			return;
		}
		const ok = await lockService.submitPassword(pw);
		if (!ok && entryWidget) {
			try {
				entryWidget.set_text?.('');
				entryWidget.grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	function triggerLockPower(action: 'suspend' | 'reboot' | 'poweroff') {
		if (lockService.isPreview) {
			powerNotice = `Preview mode: "${action}" is disabled`;
			setTimeout(() => (powerNotice = ''), 2400);
			return;
		}
		if (confirmPower !== action) {
			confirmPower = action;
			setTimeout(() => {
				if (confirmPower === action) confirmPower = null;
			}, 4000);
			return;
		}
		confirmPower = null;
		if (action === 'suspend') execAsync(['systemctl', 'suspend']).catch(() => {});
		else if (action === 'reboot') execAsync(['systemctl', 'reboot']).catch(() => {});
		else if (action === 'poweroff') execAsync(['systemctl', 'poweroff']).catch(() => {});
	}

	const focusEntry = setup((wgt: any) => {
		entryWidget = wgt;
		refreshCapsLock();
		const t = setTimeout(() => {
			try {
				wgt.grab_focus?.();
				refreshCapsLock();
			} catch {
				// ignore
			}
		}, 100);
		return () => {
			clearTimeout(t);
			if (entryWidget === wgt) entryWidget = null;
		};
	});

	function attachLockSurface(monitor: any) {
		return setup((win: any) => {
			if (lockService.isNativeSessionLock) {
				// Must assign_window_to_monitor BEFORE presenting on ext-session-lock-v1
				lockService.attachSessionLockWindow(win, monitor);
				win.present?.();
			}
		});
	}
</script>

{#if lockService.isActive}
	{#each lockService.monitors as monitor, idx (monitor ?? idx)}
		{@const geom = monitorGeom(monitor)}
		{@const useNativeSession = lockService.isNativeSessionLock}
		<window
			class="dms-lock-window no-blur"
			namespace="shell-lock"
			layer={useNativeSession ? undefined : 'overlay'}
			anchor={useNativeSession ? undefined : 'top bottom left right'}
			exclusivity={useNativeSession ? undefined : 'ignore'}
			keymode={useNativeSession ? undefined : 'exclusive'}
			monitor={useNativeSession ? undefined : monitor}
			visible={!useNativeSession}
			decorated={false}
			{@attach attachLockSurface(monitor)}
			{@attach shortcut('Escape', () => {
				if (lockService.dpmsFading) {
					lockService.cancelDpmsFade();
					return;
				}
				if (lockService.isPreview) lockService.closePreview();
			})}
		>
			<overlay hexpand vexpand>
				<!-- Full-bleed Gaussian-Blurred Wallpaper Backdrop + Atmospheric Vignette -->
				<BlurredBackdrop
					file={wallpaper.currentPath}
					width={geom.width}
					height={geom.height}
					blurRadius={7}
					dim={0.28}
					vignette={true}
				/>

				<!-- Atmospheric Frosted Scrim + Lockscreen Foreground -->
				<box
					type="overlay"
					class="lock-scrim"
					orientation="vertical"
					hexpand
					vexpand
					halign="fill"
					valign="fill"
					onclick={() => {
						if (lockService.dpmsFading) lockService.cancelDpmsFade();
					}}
				>
					<!-- Top Floating Status Strip -->
					<centerbox class="lock-topbar" hexpand>
						<box type="start" spacing={8} valign="center">
							<box class="lock-pill" spacing={7} valign="center">
								<MatIcon name={lockService.isPreview ? 'visibility' : 'shield_lock'} size={15} class="dms-primary-icon" />
								<label class="lock-pill-text">{lockService.username}@{lockService.hostname}</label>
							</box>
							{#if lockService.isPreview}
								<button class="lock-pill lock-preview-chip" onclick={() => lockService.closePreview()}>
									<box spacing={6} valign="center">
										<label class="lock-preview-label">Preview Mode · Esc to Exit</label>
										<MatIcon name="close" size={14} />
									</box>
								</button>
							{/if}
						</box>

						<box type="center" spacing={8} valign="center">
							{#if w.available || p.available}
								<box class="lock-pill" spacing={10} valign="center">
									{#if w.available}
										<box spacing={5} valign="center">
											<MatIcon name={w.iconName} size={15} class="dms-primary-icon" />
											<label class="lock-pill-text dms-num">{weather.formatTemp(w.tempC, true)}</label>
										</box>
									{/if}
									{#if w.available && p.available}
										<label class="dms-dot-sep">•</label>
									{/if}
									{#if p.available}
										<box spacing={5} valign="center">
											<MatIcon name={p.currIconName} size={15} class="dms-primary-icon" />
											<label class="lock-pill-text dms-num">{p.nextName} in {p.countdownText}</label>
										</box>
									{/if}
								</box>
							{/if}
						</box>

						<box type="end" spacing={8} valign="center">
							{#if niri.keyboardLayouts.length > 1}
								<button
									class="lock-pill lock-kbd-btn"
									tooltip={`Keyboard: ${niri.currentLayoutName} (Click to switch)`}
									onclick={() => niri.switchKeyboardLayout()}
								>
									<box spacing={5} valign="center">
										<MatIcon name="keyboard" size={15} class="dms-primary-icon" />
										<label class="lock-pill-text dms-num">{niri.currentLayoutShort}</label>
									</box>
								</button>
							{/if}

							<box class="lock-pill" spacing={10} valign="center">
								<box spacing={4} valign="center">
									<MatIcon name={netIcon} size={15} />
									{#if c.netName}
										<label class="lock-pill-sub">{c.netName}</label>
									{/if}
								</box>
								<box spacing={4} valign="center">
									<MatIcon name={volIcon} size={15} />
									<label class="lock-pill-text dms-num">{c.muted ? 'Mute' : `${c.volume}%`}</label>
								</box>
								{#if b.present}
									<box spacing={4} valign="center">
										<MatIcon name={batIcon} size={15} class="dms-primary-icon" />
										<label class="lock-pill-text dms-num">{b.percentage}%</label>
									</box>
								{/if}
							</box>
						</box>
					</centerbox>

					<!-- Center Hero: Expressive Clock + Frosted Auth Card + Compact Cover-as-UI Media -->
					<box
						orientation="vertical"
						vexpand
						hexpand
						halign="center"
						valign="center"
						spacing={20}
					>
						<!-- Giant Modern Clock & Date -->
						<box orientation="vertical" halign="center" spacing={4}>
							<label class="lock-clock dms-num">{clockTime.current}</label>
							<box spacing={8} halign="center" valign="center">
								<label class="lock-date">{fullDate.current}</label>
								{#if p.dateHijri}
									<label class="dms-dot-sep">•</label>
									<label class="lock-hijri">{p.dateHijri}</label>
								{/if}
							</box>
						</box>

						<!-- Centered Frosted Glass Auth Card (on primary monitor) -->
						{#if idx === 0}
							<box class="lock-auth-card" orientation="vertical" spacing={14} width-request={364}>
								<!-- User Identity Row -->
								<box spacing={12} valign="center">
									<box class="lock-avatar" width-request={48} height-request={48} hexpand={false} vexpand={false} halign="start" valign="center">
										<label class="lock-avatar-text" hexpand vexpand xalign={0.5} yalign={0.5}>{initials}</label>
									</box>
									<box orientation="vertical" spacing={2} hexpand valign="center">
										<label xalign={0} class="lock-user-name">{lockService.realName}</label>
										<label xalign={0} class="lock-user-sub">
											{lockService.authenticating
												? 'Verifying credentials…'
												: lockService.fingerprintStatus ||
													(lockService.isPreview
														? 'Type password to test PAM, or press Esc'
														: 'Enter password to unlock')}
										</label>
									</box>
									{#if lockService.fingerprintStatus}
										<MatIcon name="fingerprint" size={22} class="dms-primary-icon" />
									{/if}
								</box>

								<!-- Password Entry with Material 3 Expressive Shapes + Caps Lock + Toggle + Submit -->
								<box class="lock-input-row" spacing={6} valign="center">
									<overlay hexpand>
										<entry
											{@attach focusEntry}
											hexpand
											class="lock-entry"
											class:masked-shapes={!lockService.showPassword && lockService.passwordBuffer.length > 0}
											visibility={lockService.showPassword}
											placeholder-text="Password"
											onkeydown={refreshCapsLock}
											onkeyup={refreshCapsLock}
											oninput={(val: string) => {
												refreshCapsLock();
												lockService.setPasswordBuffer(val ?? '');
											}}
											onactivate={handleSubmit}
										/>
										<box type="overlay" hexpand vexpand can-target={false}>
											<PasswordShapes
												count={lockService.passwordBuffer.length}
												visible={!lockService.showPassword}
											/>
										</box>
									</overlay>
									{#if capsLockOn}
										<label class="lock-caps-badge" valign="center" xalign={0.5} yalign={0.5}>CAPS</label>
									{/if}
									<button
										class="lock-input-btn"
										tooltip={lockService.showPassword ? 'Hide Password' : 'Show Password'}
										onclick={() => lockService.toggleShowPassword()}
									>
										<MatIcon name={lockService.showPassword ? 'visibility_off' : 'visibility'} size={17} />
									</button>
									<button
										class="lock-submit-btn"
										tooltip="Unlock"
										sensitive={!lockService.authenticating}
										onclick={handleSubmit}
									>
										<MatIcon name={lockService.authenticating ? 'hourglass_top' : 'arrow_forward'} size={18} />
									</button>
								</box>

								{#if lockService.errorMessage}
									<box class="lock-error-pill" spacing={6} halign="center" valign="center">
										<MatIcon name="error" size={14} />
										<label class="lock-error-text">{lockService.errorMessage}</label>
									</box>
								{/if}
							</box>

							<!-- Sleek Cover-as-UI Mini Media Card (when a track is active) -->
							{#if m.active}
								{@const mediaFrac = m.lengthSec > 0 ? Math.max(0, Math.min(1, m.positionSec / m.lengthSec)) : 0}
								<box class="lock-media-card" orientation="vertical" spacing={8} width-request={364}>
									<box spacing={12} valign="center">
										<CoverImage
											file={m.artPath}
											width={50}
											height={50}
											radius={10}
											scrim="none"
										/>
										<box orientation="vertical" spacing={2} hexpand valign="center">
											<label xalign={0} ellipsize="end" max-width-chars={20} class="lock-media-title">
												{m.title}
											</label>
											<label xalign={0} ellipsize="end" max-width-chars={22} class="lock-media-artist">
												{m.artist || m.player}
											</label>
										</box>
										<box spacing={4} valign="center">
											<button class="lock-media-btn" onclick={() => media.previous()}>
												<MatIcon name="skip_previous" size={18} />
											</button>
											<button class="lock-media-btn primary" onclick={() => media.playPause()}>
												<MatIcon name={m.playing ? 'pause' : 'play_arrow'} size={20} />
											</button>
											<button class="lock-media-btn" onclick={() => media.next()}>
												<MatIcon name="skip_next" size={18} />
											</button>
										</box>
									</box>
									{#if m.lengthSec > 0}
										<progressbar class="lock-media-progress" fraction={mediaFrac} />
									{/if}
								</box>
							{/if}

							<!-- Compact Lockscreen Notifications Preview (with Privacy Mode toggle) -->
							{#if notifications.items.length > 0}
								{@const latest = notifications.items[0]}
								<box class="lock-notifs-card" spacing={10} width-request={364} valign="center">
									<MatIcon
										name={notifications.privacyMode ? 'notifications_off' : 'notifications'}
										size={17}
										class="dms-primary-icon"
									/>
									<box orientation="vertical" spacing={1} hexpand valign="center">
										{#if notifications.privacyMode}
											<label xalign={0} class="lock-media-title">Notifications hidden</label>
											<label xalign={0} class="lock-media-artist dms-num">
												{notifications.items.length} notification{notifications.items.length === 1 ? '' : 's'} waiting
											</label>
										{:else}
											<label xalign={0} ellipsize="end" max-width-chars={26} class="lock-media-title">
												{latest.summary || latest.appName}
											</label>
											<label xalign={0} ellipsize="end" max-width-chars={30} class="lock-media-artist">
												{latest.appName}{notifications.items.length > 1 ? ` · +${notifications.items.length - 1} more` : ''}
											</label>
										{/if}
									</box>
									<button
										class="lock-input-btn"
										tooltip={notifications.privacyMode ? 'Show notification content' : 'Hide notification content'}
										onclick={() => notifications.togglePrivacyMode()}
									>
										<MatIcon name={notifications.privacyMode ? 'visibility' : 'visibility_off'} size={15} />
									</button>
									<label class="dms-badge accent dms-num" valign="center">{notifications.items.length}</label>
								</box>
							{/if}
						{/if}
					</box>

					<!-- Bottom Floating Power Actions Dock -->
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

						<box class="lock-power-dock" spacing={6} halign="center" valign="center">
							{#if !lockService.isPreview}
								<button
									class="lock-power-btn"
									tooltip="Turn off display (DPMS)"
									onclick={() => lockService.lockAndOutputsOff()}
								>
									<box spacing={6} valign="center">
										<MatIcon name="monitor" size={16} />
										<label>Display Off</label>
									</box>
								</button>
							{/if}
							<button
								class="lock-power-btn"
								class:armed={confirmPower === 'suspend'}
								tooltip="Suspend"
								onclick={() => triggerLockPower('suspend')}
							>
								<box spacing={6} valign="center">
									<MatIcon name="bedtime" size={16} />
									<label>Suspend</label>
								</box>
							</button>
							<button
								class="lock-power-btn"
								class:armed={confirmPower === 'reboot'}
								tooltip="Reboot"
								onclick={() => triggerLockPower('reboot')}
							>
								<box spacing={6} valign="center">
									<MatIcon name="restart_alt" size={16} />
									<label>Reboot</label>
								</box>
							</button>
							<button
								class="lock-power-btn danger"
								class:armed={confirmPower === 'poweroff'}
								tooltip="Shut Down"
								onclick={() => triggerLockPower('poweroff')}
							>
								<box spacing={6} valign="center">
									<MatIcon name="power_settings_new" size={16} />
									<label>Shut Down</label>
								</box>
							</button>
						</box>
					</box>
				</box>

				<!-- Smooth Fade-to-DPMS Blackout Curtain (cancels instantly on click/key) -->
				{#if lockService.dpmsFading}
					<box
						type="overlay"
						class="lock-dpms-fade"
						hexpand
						vexpand
						halign="fill"
						valign="fill"
						onclick={() => lockService.cancelDpmsFade()}
					/>
				{/if}
			</overlay>
		</window>
	{/each}
{/if}
