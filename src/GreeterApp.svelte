<script lang="ts">
	/**
	 * Native `shell` Boot Greeter (`greetd` over `$GREETD_SOCK`).
	 *
	 * Visually identical to `LockScreen.svelte` — shares the same frosted-glass CSS tokens,
	 * blurred wallpaper backdrop, Material 3 `PasswordShapes`, clock typography, and compact
	 * power dock so boot login and session unlock feel like one unified OS.
	 */
	import { onMount } from 'svelte';
	import { createClock, execAsync, getGI, getMonitors, readFileText, setup, shortcut } from 'svelte-gjs';
	import { BlurredBackdrop, MatIcon, PasswordShapes } from './shell/index.js';
	import { themeService } from './services/theme.svelte.ts';
	import { GreeterService } from './services/greeter.svelte.ts';

	let { app }: { app?: any } = $props();

	const greeter = new GreeterService();
	const monitors = $derived.by(() => {
		const m = getMonitors();
		return m.length > 0 ? m : [null];
	});

	let entryWidget: any = null;
	let capsLockOn = $state(false);
	let confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);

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

	function resolveDemoWallpaper(): string {
		try {
			const home = getGI('GLib', '2.0')?.get_home_dir?.() ?? '';
			if (!home) return '';
			const raw = readFileText(`${home}/.local/state/shell/wallpaper_state.json`);
			if (!raw) return '';
			const parsed = JSON.parse(raw);
			return String(parsed?.currentPath ?? parsed?.data?.currentPath ?? '');
		} catch {
			return '';
		}
	}

	const backdropFile = $derived(greeter.cachedWallpaper || (greeter.isDemo ? resolveDemoWallpaper() : ''));

	const initials = $derived.by(() => {
		const src = (greeter.activeUser.realName || greeter.activeUser.username || 'U').trim();
		const parts = src.split(/\s+/).filter(Boolean);
		if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
		return src.slice(0, 2).toUpperCase();
	});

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

	const focusEntry = setup((widget: any) => {
		entryWidget = widget;
		refreshCapsLock();
		const t = setTimeout(() => {
			try {
				widget.grab_focus?.();
			} catch {
				// ignore
			}
		}, 90);
		return () => {
			clearTimeout(t);
			if (entryWidget === widget) entryWidget = null;
		};
	});

	async function handleSubmit() {
		const liveText = entryWidget?.get_text?.();
		const pw = typeof liveText === 'string' && liveText.length > 0 ? liveText : greeter.password;
		const ok = await greeter.submit(pw);
		if (!ok && entryWidget) {
			try {
				entryWidget.set_text?.('');
				entryWidget.grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	function triggerPower(action: 'suspend' | 'reboot' | 'poweroff') {
		if (greeter.isDemo) return;
		if (confirmPower !== action) {
			confirmPower = action;
			setTimeout(() => {
				if (confirmPower === action) confirmPower = null;
			}, 4000);
			return;
		}
		confirmPower = null;
		execAsync(['systemctl', action]).catch(() => {});
	}

	onMount(() => {
		themeService.start();
		greeter.setOnSessionStarted(() => {
			setTimeout(() => app?.quit?.(), 120);
		});
		return () => {
			themeService.stop();
		};
	});
</script>

{#each monitors as monitor, idx (idx)}
	{@const geom = monitorGeom(monitor)}
	<window
		class="lock-window"
		namespace="shell-greeter"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={idx === 0 ? 'exclusive' : 'none'}
		{monitor}
		decorated={false}
		{@attach shortcut('Escape', () => {
			if (confirmPower) {
				confirmPower = null;
				return;
			}
			if (greeter.isDemo) app?.quit?.();
		})}
	>
		<overlay hexpand vexpand>
			<BlurredBackdrop
				file={backdropFile}
				width={geom.width}
				height={geom.height}
				blurRadius={18}
				vignette={true}
			/>

			<box type="overlay" class="lock-root" orientation="vertical" hexpand vexpand>
				{#if greeter.isDemo && idx === 0}
					<box halign="center" margin-top={18}>
						<box class="lock-pill" spacing={6} valign="center">
							<MatIcon name="visibility" size={14} class="dms-primary-icon" />
							<label class="lock-pill-sub">Greeter Preview · Press Esc to close</label>
						</box>
					</box>
				{/if}

				<box orientation="vertical" vexpand hexpand halign="center" valign="center" spacing={20}>
					<!-- Giant Clean Clock & Date -->
					<box orientation="vertical" halign="center" spacing={4}>
						<label class="lock-clock dms-num">{clockTime.current}</label>
						<label class="lock-date">{fullDate.current}</label>
					</box>

					{#if idx === 0}
						<!-- Frosted Glass Sign-In Card -->
						<box class="lock-auth-card" orientation="vertical" spacing={14} width-request={364}>
							<centerbox>
								<box type="start" spacing={12} valign="center">
									<box
										class="lock-avatar"
										width-request={46}
										height-request={46}
										hexpand={false}
										vexpand={false}
										halign="start"
										valign="center"
									>
										<label class="lock-avatar-text" hexpand vexpand xalign={0.5} yalign={0.5}>
											{initials}
										</label>
									</box>
									<box orientation="vertical" spacing={2} valign="center">
										<label xalign={0} class="lock-user-name">{greeter.activeUser.realName}</label>
										<label xalign={0} class="lock-user-sub">
											{greeter.authenticating ? 'Signing in…' : greeter.promptText}
										</label>
									</box>
								</box>

								<box type="end" spacing={5} valign="center">
									{#if greeter.users.length > 1}
										<button
											class="dms-icon-btn sm"
											tooltip="Switch user ({greeter.activeUser.username})"
											onclick={() => greeter.cycleUser()}
										>
											<MatIcon name="switch_account" size={15} />
										</button>
									{/if}
									<button
										class="dms-chip sm"
										tooltip="Session: {greeter.activeSession.name} (Click to switch)"
										onclick={() => greeter.cycleSession()}
									>
										{greeter.activeSession.name}
									</button>
								</box>
							</centerbox>

							<!-- Password Input + Material 3 Shapes + Submit -->
							<box class="lock-input-row" spacing={6} valign="center">
								<overlay hexpand>
									<entry
										{@attach focusEntry}
										hexpand
										class="lock-entry"
										class:masked-shapes={!greeter.showPassword && greeter.password.length > 0}
										visibility={greeter.showPassword}
										placeholder-text="Password"
										onkeydown={refreshCapsLock}
										onkeyup={refreshCapsLock}
										oninput={(val: string) => {
											refreshCapsLock();
											greeter.password = val ?? '';
										}}
										onactivate={handleSubmit}
									/>
									<box type="overlay" hexpand vexpand can-target={false}>
										<PasswordShapes
											count={greeter.password.length}
											visible={!greeter.showPassword}
										/>
									</box>
								</overlay>
								{#if capsLockOn}
									<label class="lock-caps-badge" valign="center" xalign={0.5} yalign={0.5}>CAPS</label>
								{/if}
								<button
									class="lock-input-btn"
									tooltip={greeter.showPassword ? 'Hide Password' : 'Show Password'}
									onclick={() => (greeter.showPassword = !greeter.showPassword)}
								>
									<MatIcon name={greeter.showPassword ? 'visibility_off' : 'visibility'} size={17} />
								</button>
								<button
									class="lock-submit-btn"
									tooltip="Sign In"
									sensitive={!greeter.authenticating}
									onclick={handleSubmit}
								>
									<MatIcon name={greeter.authenticating ? 'hourglass_top' : 'arrow_forward'} size={18} />
								</button>
							</box>

							{#if greeter.errorMessage}
								<box class="lock-error-pill" spacing={6} halign="center" valign="center">
									<MatIcon name="error" size={14} />
									<label class="lock-error-text">{greeter.errorMessage}</label>
								</box>
							{/if}
						</box>
					{/if}
				</box>

				<!-- Minimal Floating Power Dock -->
				{#if idx === 0}
					<box class="lock-bottombar" orientation="vertical" spacing={8} halign="center">
						{#if confirmPower}
							<box class="lock-confirm-pill" spacing={8} halign="center" valign="center">
								<MatIcon name="warning" size={14} />
								<label>Click {confirmPower} again to confirm</label>
							</box>
						{/if}
						<box class="lock-power-dock" spacing={6} halign="center" valign="center">
							<button
								class="lock-power-btn"
								class:armed={confirmPower === 'suspend'}
								tooltip="Sleep"
								onclick={() => triggerPower('suspend')}
							>
								<MatIcon name="bedtime" size={17} />
							</button>
							<button
								class="lock-power-btn"
								class:armed={confirmPower === 'reboot'}
								tooltip="Reboot"
								onclick={() => triggerPower('reboot')}
							>
								<MatIcon name="restart_alt" size={17} />
							</button>
							<button
								class="lock-power-btn danger"
								class:armed={confirmPower === 'poweroff'}
								tooltip="Shut Down"
								onclick={() => triggerPower('poweroff')}
							>
								<MatIcon name="power_settings_new" size={17} />
							</button>
						</box>
					</box>
				{/if}
			</box>
		</overlay>
	</window>
{/each}
