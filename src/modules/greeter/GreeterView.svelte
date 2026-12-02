<script lang="ts">
	/**
	 * Native Async `greetd` Boot Greeter (`src/modules/greeter/GreeterView.svelte`).
	 *
	 * - Uses unified `shell-lock-window` + `lock-scrim` CSS classes (fixing GreeterApp mismatch!).
	 * - Reactive `MonitorQuery` for live monitor hotplug & unplug.
	 * - Active-monitor auth card (shifts cleanly when moving pointer/clicking another display).
	 * - User switcher + auto-discovered Wayland/X11 session picker.
	 * - Built-in OSK toggle (auto-summons in tablet mode) + Login Accessibility Quick Panel
	 *   (GNOME 49 parity via `#ui/A11yQuickPanel`).
	 * - Keyboard layout + battery + network status pills, minute-aligned clock, and async
	 *   `logind` D-Bus power dock (ZERO `systemctl` forks!).
	 */
	import { onMount } from 'svelte';
	import {
		announce,
		execAsync,
		focusOnMount,
		getAllDbusProperties,
		getGI,
		MonitorQuery,
		setup,
		shortcut
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import type { PortalContract } from '#modules/xdg-portal/types';
	import {
		A11yQuickPanel,
		BlurredBackdrop,
		ContextMenu,
		CoverImage,
		MatIcon,
		PasswordShapes,
		type A11ySettingsState,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { applyA11yToWindow } from '#ui';
	import {
		AsyncGreetdClient,
		discoverSessionsAsync,
		discoverUsersAsync,
		probeGreeterBatteryAsync,
		probeGreeterNetworkAsync,
		probeKeyboardLayoutAsync,
		resolveGreeterWallpaperAsync,
		splitExecArgv,
		triggerLogindPowerAsync,
		type GreeterBatterySnapshot,
		type GreeterNetworkSnapshot,
		type GreeterSession,
		type GreeterUser
	} from './greeter-client.ts';
	import { greeterState } from './index.ts';

	let {
		ctx,
		app
	}: {
		ctx?: ModuleContext;
		app?: any;
	} = $props();

	const activeCtx = $derived(ctx ?? greeterState.ctx);
	const inputMode = $derived(activeCtx?.useOptional<InputModeContract>('input-mode'));
	const portal = $derived(activeCtx?.useOptional<PortalContract>('portal'));

	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const showOskBtn = $derived(
		Boolean(inputMode && (inputMode.oskAvailable || inputMode.tabletMode || inputMode.hasTouch))
	);

	const monitorQuery = new MonitorQuery();
	const snapshots = $derived(monitorQuery.current);
	const displayEntries = $derived(
		snapshots.length > 0
			? snapshots.map((s) => ({
					key: s.edidKey || s.connector || 'mon-0',
					monitor: s.monitor,
					width: s.width || 1707,
					height: s.height || 1067
				}))
			: [{ key: 'default-0', monitor: null, width: 1707, height: 1067 }]
	);

	let activeMonitorKey = $state('');
	const resolvedActiveKey = $derived(
		displayEntries.some((d) => d.key === activeMonitorKey)
			? activeMonitorKey
			: displayEntries[0]?.key ?? 'default-0'
	);

	const GLib = getGI('GLib', '2.0');
	const sockPath = String(GLib?.getenv?.('GREETD_SOCK') ?? '').trim();
	const isDemo = GLib?.getenv?.('SHELL_GREETER_DEMO') === '1' || !sockPath;
	const hostname = String(GLib?.get_host_name?.() ?? 'linux');
	const client = sockPath && !isDemo ? new AsyncGreetdClient(sockPath) : null;

	let users = $state<GreeterUser[]>([
		{
			username: String(GLib?.get_user_name?.() ?? 'user'),
			displayName: String(GLib?.get_real_name?.() || GLib?.get_user_name?.() || 'User'),
			avatarPath: null
		}
	]);
	let sessions = $state<GreeterSession[]>([
		{
			id: 'niri',
			name: 'Niri',
			exec: 'niri-session',
			desktopNames: 'niri',
			isWayland: true
		}
	]);
	let selectedUserIdx = $state(0);
	let selectedSessionIdx = $state(0);
	let backdropFile = $state('');
	let battery = $state<GreeterBatterySnapshot>({ present: false, percent: 0, charging: false });
	let network = $state<GreeterNetworkSnapshot>({
		available: false,
		online: false,
		label: '',
		icon: 'wifi_off'
	});
	let kbdLayouts = $state<string[]>(['US']);
	let kbdLayoutIdx = $state(0);

	let manualUserMode = $state(false);
	let manualUsername = $state('');
	let awaitingChallenge = $state(false);
	let infoMessage = $state('');

	let password = $state('');
	let showPassword = $state(false);
	let promptType = $state<'secret' | 'visible'>('secret');
	let promptText = $state('Enter password to sign in');
	let authenticating = $state(false);
	let errorMessage = $state('');
	let capsLockOn = $state(false);
	let a11yOpen = $state(false);
	let confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);

	let entryWidget: any = null;
	let usernameEntryWidget: any = null;
	let activeWindowWidget: any = null;
	let sessionMenu: ContextMenuApi | null = null;
	let userMenu: ContextMenuApi | null = null;
	const greeterWindows = new Set<any>();

	function formatLayoutShortCode(raw: string): string {
		const trimmed = (raw || '').trim();
		if (!trimmed) return 'US';
		const paren = trimmed.match(/\(([A-Z]{2,3})\)/);
		if (paren) return paren[1];
		return trimmed.slice(0, 2).toUpperCase();
	}

	const kbdLayoutFull = $derived(kbdLayouts[kbdLayoutIdx] ?? kbdLayouts[0] ?? 'US');
	const kbdLayout = $derived(formatLayoutShortCode(kbdLayoutFull));

	// Minute-aligned clock (0 Hz between minute boundaries)
	let clockTime = $state('');
	let fullDate = $state('');

	function updateClock(): void {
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

	const activeUser = $derived(users[selectedUserIdx] ?? users[0]);
	const activeSession = $derived(sessions[selectedSessionIdx] ?? sessions[0]);
	const displayedUserName = $derived(
		manualUserMode ? manualUsername.trim() || 'Other user' : activeUser.displayName
	);

	const initials = $derived.by(() => {
		const src = (
			manualUserMode
				? manualUsername.trim() || '?'
				: activeUser.displayName || activeUser.username || 'U'
		).trim();
		const parts = src.split(/\s+/).filter(Boolean);
		if (parts.length >= 2) return (parts[0][0] + parts[parts.length - 1][0]).toUpperCase();
		return src.slice(0, 2).toUpperCase();
	});

	const batIcon = $derived(
		battery.charging
			? 'battery_charging_full'
			: battery.percent >= 85
				? 'battery_full'
				: battery.percent >= 50
					? 'battery_4_bar'
					: battery.percent >= 20
						? 'battery_2_bar'
						: 'battery_alert'
	);

	const sessionMenuItems = $derived<ContextMenuItem[]>(
		sessions.map((s, i) => ({
			id: s.id,
			label: `${s.name}${s.isWayland ? '' : ' (X11)'}`,
			icon: s.isWayland ? 'desktop_windows' : 'window',
			checked: i === selectedSessionIdx,
			action: () => {
				selectedSessionIdx = i;
				announce(activeWindowWidget, `Session selected: ${s.name}`, 'medium');
			}
		}))
	);

	const userMenuItems = $derived<ContextMenuItem[]>([
		...users.map((u, i) => ({
			id: u.username,
			label: u.displayName,
			subtitle: `@${u.username}`,
			icon: 'person',
			checked: !manualUserMode && i === selectedUserIdx,
			action: () => {
				void cancelPendingSession();
				manualUserMode = false;
				manualUsername = '';
				selectedUserIdx = i;
				errorMessage = '';
				infoMessage = '';
				promptText = 'Enter password to sign in';
				announce(activeWindowWidget, `User selected: ${u.displayName}`, 'medium');
			}
		})),
		{ id: 'sep-other-user', label: '', separator: true },
		{
			id: '__other_user__',
			label: 'Other user…',
			icon: 'person_add',
			checked: manualUserMode,
			action: () => toggleManualUser(true)
		}
	]);

	async function hydrateKeyboardLayoutsAsync(): Promise<void> {
		try {
			const raw = await execAsync(['niri', 'msg', '-j', 'keyboard-layouts']);
			const parsed = JSON.parse(raw) as { names?: unknown; current_idx?: unknown };
			if (Array.isArray(parsed?.names)) {
				const names = parsed.names.map((n) => String(n ?? '').trim()).filter(Boolean);
				if (names.length > 0) {
					kbdLayouts = names;
					const idx = Number(parsed.current_idx ?? 0);
					kbdLayoutIdx = Number.isFinite(idx) ? Math.max(0, Math.min(names.length - 1, idx)) : 0;
					return;
				}
			}
		} catch {
			// Fall back to locale1 D-Bus when Niri IPC is unavailable
		}

		try {
			const props = await getAllDbusProperties({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1'
			});
			const list = String(props.X11Layout ?? '')
				.split(',')
				.map((s) => s.trim().toUpperCase())
				.filter(Boolean);
			if (list.length > 0) {
				kbdLayouts = list;
				kbdLayoutIdx = 0;
				return;
			}
		} catch {
			// ignore
		}

		const fallback = await probeKeyboardLayoutAsync();
		if (fallback) {
			kbdLayouts = [fallback];
			kbdLayoutIdx = 0;
		}
	}

	async function cycleKeyboardLayout(): Promise<void> {
		let switchedViaCompositor = false;
		try {
			await execAsync(['niri', 'msg', 'action', 'switch-layout', 'next']);
			switchedViaCompositor = true;
			const raw = await execAsync(['niri', 'msg', '-j', 'keyboard-layouts']);
			const parsed = JSON.parse(raw) as { names?: unknown; current_idx?: unknown };
			if (Array.isArray(parsed?.names)) {
				const names = parsed.names.map((n) => String(n ?? '').trim()).filter(Boolean);
				if (names.length > 0) {
					kbdLayouts = names;
					const idx = Number(parsed.current_idx ?? 0);
					kbdLayoutIdx = Number.isFinite(idx) ? Math.max(0, Math.min(names.length - 1, idx)) : 0;
				}
			}
		} catch {
			// Fallback to cycling configured locale1 layouts locally
		}

		if (!switchedViaCompositor && kbdLayouts.length > 1) {
			kbdLayoutIdx = (kbdLayoutIdx + 1) % kbdLayouts.length;
		}
		announce(activeWindowWidget, `Keyboard layout: ${kbdLayoutFull}`, 'medium');
	}

	async function cancelPendingSession(resetPrompt = true): Promise<void> {
		const hadChallenge = awaitingChallenge;
		awaitingChallenge = false;
		promptType = 'secret';
		showPassword = false;
		infoMessage = '';
		password = '';
		if (resetPrompt) {
			promptText = 'Enter password to sign in';
		}
		try {
			entryWidget?.set_text?.('');
		} catch {
			// ignore
		}
		if (hadChallenge && client) {
			await client.request({ type: 'cancel_session' }).catch(() => {});
		}
	}

	function toggleManualUser(enable?: boolean): void {
		const next = enable !== undefined ? enable : !manualUserMode;
		void cancelPendingSession();
		manualUserMode = next;
		errorMessage = '';
		infoMessage = '';
		if (!next) {
			manualUsername = '';
			try {
				entryWidget?.grab_focus?.();
			} catch {
				// ignore
			}
			announce(activeWindowWidget, `User selected: ${activeUser.displayName}`, 'medium');
		} else {
			announce(activeWindowWidget, 'Enter username manually', 'medium');
			setTimeout(() => {
				try {
					usernameEntryWidget?.grab_focus?.();
				} catch {
					// ignore
				}
			}, 40);
		}
	}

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

	async function handleSubmit(): Promise<void> {
		if (authenticating) return;
		const liveUser = manualUserMode ? usernameEntryWidget?.get_text?.() : undefined;
		const targetUsername = manualUserMode
			? String(typeof liveUser === 'string' && liveUser.length > 0 ? liveUser : manualUsername).trim()
			: activeUser.username;

		if (!awaitingChallenge && (!targetUsername || /[\0\r\n]/.test(targetUsername))) {
			errorMessage = 'Enter a username';
			announce(activeWindowWidget, errorMessage, 'high');
			try {
				usernameEntryWidget?.grab_focus?.();
			} catch {
				// ignore
			}
			return;
		}

		const live = entryWidget?.get_text?.();
		const pw = typeof live === 'string' && live.length > 0 ? live : password;

		if (!pw && !isDemo && (!awaitingChallenge || promptType === 'secret')) {
			errorMessage = promptType === 'visible' ? 'Enter a response' : 'Enter your password';
			announce(activeWindowWidget, errorMessage, 'high');
			return;
		}

		if (isDemo) {
			errorMessage = '';
			infoMessage = '';
			password = '';
			announce(activeWindowWidget, 'Demo sign-in succeeded', 'medium');
			setTimeout(() => app?.quit?.(), 100);
			return;
		}

		if (!client) {
			errorMessage = 'GREETD_SOCK unavailable';
			announce(activeWindowWidget, errorMessage, 'high');
			return;
		}

		authenticating = true;
		errorMessage = '';
		const session = activeSession;
		const continuingChallenge = awaitingChallenge;

		// Clear credential input buffer immediately after capturing for transmission
		password = '';
		try {
			entryWidget?.set_text?.('');
		} catch {
			// ignore
		}

		try {
			let resp = continuingChallenge
				? await client.request({ type: 'post_auth_message_response', response: pw })
				: await client.request({ type: 'create_session', username: targetUsername });
			awaitingChallenge = false;
			let initialResponsePending = !continuingChallenge;

			for (let guard = 0; guard < 16; guard++) {
				if (resp.type === 'success') break;
				if (resp.type === 'error') {
					await client.request({ type: 'cancel_session' }).catch(() => {});
					errorMessage =
						resp.description?.trim() ||
						(resp.error_type === 'auth_error' ? 'Incorrect password' : 'Authentication failed');
					announce(activeWindowWidget, errorMessage, 'high');
					awaitingChallenge = false;
					password = '';
					showPassword = false;
					promptType = 'secret';
					promptText = 'Enter password to sign in';
					infoMessage = '';
					authenticating = false;
					try {
						entryWidget?.set_text?.('');
						entryWidget?.grab_focus?.();
					} catch {
						// ignore
					}
					return;
				}

				if (resp.type === 'auth_message') {
					if (resp.auth_message_type === 'info' || resp.auth_message_type === 'error') {
						if (resp.auth_message) {
							if (resp.auth_message_type === 'error') {
								errorMessage = resp.auth_message;
								announce(activeWindowWidget, resp.auth_message, 'high');
							} else {
								infoMessage = resp.auth_message;
								promptText = resp.auth_message;
								announce(activeWindowWidget, resp.auth_message, 'medium');
							}
						}
						resp = await client.request({ type: 'post_auth_message_response', response: null });
					} else {
						const nextType = resp.auth_message_type === 'visible' ? 'visible' : 'secret';
						if (initialResponsePending) {
							initialResponsePending = false;
							resp = await client.request({ type: 'post_auth_message_response', response: pw });
						} else {
							// Multi-step PAM challenge (2FA OTP, FIDO2 PIN, expired password):
							// keep the greetd session open and prompt the user cleanly!
							awaitingChallenge = true;
							promptType = nextType;
							promptText =
								resp.auth_message?.trim() ||
								(nextType === 'visible' ? 'Enter verification response' : 'Enter credential');
							password = '';
							showPassword = false;
							authenticating = false;
							announce(activeWindowWidget, promptText, 'high');
							try {
								entryWidget?.set_text?.('');
								entryWidget?.grab_focus?.();
							} catch {
								// ignore
							}
							return;
						}
					}
				}
			}

			if (resp.type !== 'success') {
				await client.request({ type: 'cancel_session' }).catch(() => {});
				errorMessage = 'Authentication failed';
				announce(activeWindowWidget, errorMessage, 'high');
				awaitingChallenge = false;
				password = '';
				showPassword = false;
				promptType = 'secret';
				promptText = 'Enter password to sign in';
				infoMessage = '';
				authenticating = false;
				return;
			}

			const cmd = splitExecArgv(session.exec);
			const env: string[] = [
				`XDG_SESSION_TYPE=${session.isWayland ? 'wayland' : 'x11'}`,
				...(session.desktopNames ? [`XDG_CURRENT_DESKTOP=${session.desktopNames}`] : [])
			];
			const startResp = await client.request({ type: 'start_session', cmd, env });
			if (startResp.type !== 'success') {
				await client.request({ type: 'cancel_session' }).catch(() => {});
				errorMessage = startResp.description || 'Failed to start session';
				announce(activeWindowWidget, errorMessage, 'high');
				awaitingChallenge = false;
				promptType = 'secret';
				promptText = 'Enter password to sign in';
				authenticating = false;
				return;
			}

			password = '';
			awaitingChallenge = false;
			await client.close();
			announce(activeWindowWidget, `Starting ${session.name}`, 'medium');
			void execAsync(['niri', 'msg', 'action', 'quit', '--skip-confirmation']).catch(() => {});
			setTimeout(() => app?.quit?.(), 120);
		} catch (err) {
			awaitingChallenge = false;
			promptType = 'secret';
			promptText = 'Enter password to sign in';
			errorMessage = err instanceof Error ? err.message : 'Login error';
			announce(activeWindowWidget, errorMessage, 'high');
			authenticating = false;
		}
	}

	function triggerPower(action: 'suspend' | 'reboot' | 'poweroff'): void {
		if (isDemo) {
			errorMessage = `Preview mode: ${action} is disabled`;
			setTimeout(() => {
				if (errorMessage.includes(action)) errorMessage = '';
			}, 2200);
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
		void triggerLogindPowerAsync(action).catch((err) => {
			errorMessage = err instanceof Error ? err.message : `Failed to ${action}`;
			announce(activeWindowWidget, errorMessage, 'high');
		});
	}

	const focusEntry = setup((widget: any) => {
		entryWidget = widget;
		refreshCapsLock(false);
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

	const attachUsernameEntry = setup((widget: any) => {
		usernameEntryWidget = widget;
		return () => {
			if (usernameEntryWidget === widget) usernameEntryWidget = null;
		};
	});

	function attachGreeterWindow(isActiveMon: boolean) {
		return setup((win: any) => {
			applyA11yToWindow(win);
			greeterWindows.add(win);
			if (isActiveMon) activeWindowWidget = win;
			return () => {
				greeterWindows.delete(win);
				if (activeWindowWidget === win) activeWindowWidget = null;
			};
		});
	}

	onMount(() => {
		updateClock();
		let clockTimer: ReturnType<typeof setTimeout> | null = null;
		const scheduleClock = () => {
			const ms = Math.max(200, 60_000 - (Date.now() % 60_000) + 30);
			clockTimer = setTimeout(() => {
				updateClock();
				scheduleClock();
			}, ms);
		};
		scheduleClock();

		// Async discovery & hardware status hydration
		void Promise.all([
			discoverUsersAsync().then((u) => {
				if (u.length > 0) users = u;
			}),
			discoverSessionsAsync().then((s) => {
				if (s.length > 0) sessions = s;
			}),
			resolveGreeterWallpaperAsync().then((w) => {
				backdropFile = w;
			}),
			probeGreeterBatteryAsync().then((b) => {
				battery = b;
			}),
			probeGreeterNetworkAsync().then((n) => {
				network = n;
			}),
			hydrateKeyboardLayoutsAsync()
		]);

		return () => {
			if (clockTimer !== null) clearTimeout(clockTimer);
			if (awaitingChallenge && client) {
				void client.request({ type: 'cancel_session' }).catch(() => {});
			}
			void client?.close();
		};
	});
</script>

{#each displayEntries as disp (disp.key)}
	{@const isActiveMon = disp.key === resolvedActiveKey}
	<window
		{@attach attachGreeterWindow(isActiveMon)}
		class={['shell-lock-window', 'no-blur', { 'tablet-mode': isTablet }]}
		namespace="shell-greeter"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={isActiveMon ? 'exclusive' : 'on-demand'}
		monitor={disp.monitor}
		decorated={false}
		accessible-role="dialog"
		aria-label="Login screen"
		{@attach shortcut('Escape', () => {
			if (a11yOpen) {
				a11yOpen = false;
				return;
			}
			if (awaitingChallenge) {
				void cancelPendingSession();
				return;
			}
			if (confirmPower) {
				confirmPower = null;
				return;
			}
			if (isDemo) app?.quit?.();
		})}
		onpointerenter={() => (activeMonitorKey = disp.key)}
	>
		<overlay hexpand vexpand>
			<BlurredBackdrop
				file={backdropFile}
				width={disp.width}
				height={disp.height}
				blurRadius={12}
				dim={0.3}
				vignette={true}
			/>

			<box
				type="overlay"
				class="lock-scrim"
				orientation="vertical"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
			>
				<!-- Top Floating Greeter Status Bar -->
				<centerbox class="lock-topbar" hexpand>
					<box type="start" spacing={8} valign="center">
						<box class="lock-pill" spacing={7} valign="center">
							<MatIcon name="login" size={15} class="shell-primary-icon" />
							<label class="lock-pill-text">{hostname}</label>
						</box>
						{#if isDemo && isActiveMon}
							<button
								class="lock-pill lock-preview-chip"
								focusable
								aria-label="Close greeter preview"
								onclick={() => app?.quit?.()}
							>
								<box spacing={6} valign="center">
									<label class="lock-preview-label">Greeter Preview · Esc to close</label>
									<MatIcon name="close" size={14} />
								</box>
							</button>
						{/if}
					</box>

					<box type="end" spacing={8} valign="center">
						<!-- Interactive Keyboard Layout Switcher -->
						<button
							class="lock-pill lock-kbd-btn"
							focusable
							aria-label={`Switch keyboard layout, current ${kbdLayoutFull}`}
							tooltip={`Keyboard: ${kbdLayoutFull} (Click to switch)`}
							onclick={() => void cycleKeyboardLayout()}
						>
							<box spacing={5} valign="center">
								<MatIcon name="language" size={15} class="shell-primary-icon" />
								<label class="lock-pill-text">{kbdLayout}</label>
							</box>
						</button>

						<!-- Login Accessibility Quick Panel Toggle (GNOME 49 parity) -->
						{#if isActiveMon}
							<button
								class="lock-pill lock-kbd-btn"
								class:active={a11yOpen}
								focusable
								aria-expanded={a11yOpen}
								aria-label="Accessibility settings"
								tooltip="Accessibility settings"
								onclick={() => (a11yOpen = !a11yOpen)}
							>
								<box spacing={5} valign="center">
									<MatIcon name="accessibility_new" size={15} class="shell-primary-icon" />
									<label class="lock-pill-text">A11y</label>
								</box>
							</button>
						{/if}

						<!-- OSK Toggle -->
						{#if isActiveMon && showOskBtn}
							<button
								class="lock-pill lock-kbd-btn"
								class:active={Boolean(inputMode?.oskVisible)}
								focusable
								aria-pressed={Boolean(inputMode?.oskVisible)}
								aria-label="Toggle on-screen keyboard"
								tooltip="On-Screen Keyboard"
								onclick={toggleOsk}
							>
								<MatIcon name="keyboard" size={16} class="shell-primary-icon" />
							</button>
						{/if}

						<!-- Battery & Network Status Pill -->
						{#if network.available || battery.present}
							<box class="lock-pill" spacing={10} valign="center">
								{#if network.available}
									<box spacing={4} valign="center" aria-label={`Network: ${network.label}`}>
										<MatIcon name={network.icon} size={15} />
										<label class="lock-pill-sub">{network.label}</label>
									</box>
								{/if}
								{#if battery.present}
									<box spacing={4} valign="center" aria-label={`Battery ${battery.percent} percent`}>
										<MatIcon name={batIcon} size={15} class="shell-primary-icon" />
										<label class="lock-pill-text shell-num">{battery.percent}%</label>
									</box>
								{/if}
							</box>
						{/if}
					</box>
				</centerbox>

				<!-- Center Hero: Clock + Sign-In Card on Active Monitor -->
				<box
					orientation="vertical"
					vexpand
					hexpand
					halign="center"
					valign="center"
					spacing={20}
				>
					<box orientation="vertical" halign="center" spacing={4}>
						<label class="lock-clock shell-num">{clockTime}</label>
						<label class="lock-date">{fullDate}</label>
					</box>

					{#if isActiveMon}
						{#if a11yOpen}
							<box class="lock-auth-card greeter-a11y-card" width-request={372}>
								<A11yQuickPanel
									{inputMode}
									compact={true}
									showHeader={true}
									showBack={true}
									targetWindows={[...greeterWindows]}
									onback={() => (a11yOpen = false)}
									onchange={handleA11yChange}
								/>
							</box>
						{:else}
							<box class="lock-auth-card" orientation="vertical" spacing={14} width-request={384}>
								<centerbox>
									<box type="start" spacing={12} valign="center">
										{#if !manualUserMode && activeUser.avatarPath}
											<box class="lock-avatar-img" valign="center">
												<CoverImage
													file={activeUser.avatarPath}
													width={46}
													height={46}
													radius={23}
													label={`${activeUser.displayName} avatar`}
												/>
											</box>
										{:else}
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
										{/if}
										<box orientation="vertical" spacing={2} valign="center">
											<label xalign={0} class="lock-user-name">{displayedUserName}</label>
											<label xalign={0} class="lock-user-sub" wrap max-width-chars={24}>
												{authenticating ? 'Signing in…' : promptText}
											</label>
										</box>
									</box>

									<box type="end" spacing={5} valign="center">
										<box>
											<ContextMenu
												items={userMenuItems}
												minWidth={210}
												label="Select user"
												onbind={(api) => (userMenu = api)}
											/>
											<button
												class="shell-icon-btn sm"
												class:on={manualUserMode}
												focusable
												aria-label={manualUserMode
													? 'Switch back to saved user list'
													: `Switch user, current ${displayedUserName}`}
												tooltip={users.length > 1
													? 'Switch user or enter another username'
													: manualUserMode
														? 'Back to saved user'
														: 'Other user…'}
												onclick={() => {
													if (users.length > 1) userMenu?.open();
													else toggleManualUser();
												}}
											>
												<MatIcon
													name={manualUserMode ? 'person' : users.length > 1 ? 'switch_account' : 'person_add'}
													size={15}
												/>
											</button>
										</box>

										<box>
											<ContextMenu
												items={sessionMenuItems}
												minWidth={210}
												label="Select desktop session"
												onbind={(api) => (sessionMenu = api)}
											/>
											<button
												class="shell-chip sm"
												focusable
												aria-label={`Desktop session ${activeSession.name}. Activate to change`}
												tooltip={`Session: ${activeSession.name} (Click to choose)`}
												onclick={() => sessionMenu?.open()}
											>
												<box spacing={4} valign="center">
													<label>{activeSession.name}</label>
													{#if sessions.length > 1}
														<MatIcon name="keyboard_arrow_down" size={14} />
													{/if}
												</box>
											</button>
										</box>
									</box>
								</centerbox>

								<!-- Manual Username Input (LDAP / SSSD / hidden accounts) -->
								{#if manualUserMode}
									<box class="lock-input-row" spacing={6} valign="center">
										<MatIcon name="person" size={16} class="shell-muted" />
										<entry
											{@attach attachUsernameEntry}
											{@attach focusOnMount(50)}
											hexpand
											class="lock-entry"
											sensitive={!authenticating && !awaitingChallenge}
											placeholder-text="Username…"
											aria-label="Username"
											text={manualUsername}
											onfocus={() => {
												if (inputMode?.tabletMode) {
													void inputMode.showOsk?.()?.catch(() => {});
												}
											}}
											oninput={(val: string) => {
												manualUsername = val ?? '';
											}}
											onactivate={() => {
												try {
													entryWidget?.grab_focus?.();
												} catch {
													// ignore
												}
											}}
										/>
									</box>
								{/if}

								{#if infoMessage && infoMessage !== promptText}
									<box class="lock-pill" spacing={6} valign="center" accessible-role="status">
										<MatIcon name="info" size={14} class="shell-primary-icon" />
										<label xalign={0} wrap max-width-chars={36} class="lock-pill-sub">
											{infoMessage}
										</label>
									</box>
								{/if}

								<!-- Password Input + Material 3 Shapes + CapsLock + OSK + Visibility + Sign In -->
								<box class="lock-input-row" spacing={5} valign="center">
									<overlay hexpand>
										<entry
											{@attach focusEntry}
											hexpand
											class="lock-entry"
											class:masked-shapes={promptType === 'secret' &&
												!showPassword &&
												password.length > 0}
											visibility={promptType === 'visible' || showPassword}
											placeholder-text={promptType === 'visible' ? 'Response' : 'Password'}
											aria-label={promptType === 'visible' ? 'Authentication response' : 'Password'}
											onfocus={() => {
												if (inputMode?.tabletMode) {
													void inputMode.showOsk?.()?.catch(() => {});
												}
											}}
											onkeydown={() => refreshCapsLock(true)}
											onkeyup={() => refreshCapsLock(true)}
											oninput={(val: string) => {
												refreshCapsLock(false);
												password = val ?? '';
											}}
											onactivate={() => void handleSubmit()}
										/>
										<box type="overlay" hexpand vexpand can-target={false}>
											<PasswordShapes
												count={password.length}
												visible={promptType === 'secret' && !showPassword}
											/>
										</box>
									</overlay>

									{#if capsLockOn}
										<label class="lock-caps-badge" valign="center" xalign={0.5} yalign={0.5}>CAPS</label>
									{/if}

									{#if showOskBtn}
										<button
											class="lock-input-btn"
											class:active={Boolean(inputMode?.oskVisible)}
											focusable
											aria-pressed={Boolean(inputMode?.oskVisible)}
											aria-label="Toggle on-screen keyboard"
											tooltip="On-Screen Keyboard"
											onclick={toggleOsk}
										>
											<MatIcon name="keyboard" size={17} />
										</button>
									{/if}

									{#if promptType === 'secret'}
										<button
											class="lock-input-btn"
											focusable
											aria-pressed={showPassword}
											aria-label={showPassword ? 'Hide password' : 'Show password'}
											tooltip={showPassword ? 'Hide Password' : 'Show Password'}
											onclick={() => (showPassword = !showPassword)}
										>
											<MatIcon name={showPassword ? 'visibility_off' : 'visibility'} size={17} />
										</button>
									{/if}

									<button
										class="lock-submit-btn"
										focusable
										aria-label="Sign in"
										tooltip="Sign In"
										sensitive={!authenticating}
										onclick={() => void handleSubmit()}
									>
										<MatIcon name={authenticating ? 'hourglass_top' : 'arrow_forward'} size={18} />
									</button>
								</box>

								<!-- Footer Row: Manual Username Toggle ("Other user…") & Multi-Step Cancel -->
								<centerbox>
									<box type="start" valign="center">
										<button
											class="shell-chip sm"
											focusable
											aria-pressed={manualUserMode}
											aria-label={manualUserMode ? 'Choose from listed users' : 'Sign in as another user'}
											onclick={() => toggleManualUser()}
										>
											<box spacing={5} valign="center">
												<MatIcon name={manualUserMode ? 'group' : 'person_add'} size={13} />
												<label>{manualUserMode ? 'Listed users' : 'Other user…'}</label>
											</box>
										</button>
									</box>
									<box type="end" valign="center">
										{#if awaitingChallenge}
											<button
												class="shell-chip sm"
												focusable
												aria-label="Cancel multi-step sign in"
												onclick={() => void cancelPendingSession()}
											>
												Cancel
											</button>
										{/if}
									</box>
								</centerbox>

								{#if errorMessage}
									<box
										class="lock-error-pill"
										spacing={6}
										halign="center"
										valign="center"
										accessible-role="alert"
									>
										<MatIcon name="error" size={14} />
										<label class="lock-error-text">{errorMessage}</label>
									</box>
								{/if}
							</box>
						{/if}
					{:else}
						<button
							class="lock-pill lock-kbd-btn"
							focusable
							aria-label="Sign in on this display"
							onclick={() => (activeMonitorKey = disp.key)}
						>
							<box spacing={6} valign="center">
								<MatIcon name="login" size={14} class="shell-primary-icon" />
								<label class="lock-pill-sub">Click here to sign in on this display</label>
							</box>
						</button>
					{/if}
				</box>

				<!-- Bottom Floating Async logind Power Dock -->
				{#if isActiveMon}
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
								focusable
								aria-label="Suspend"
								tooltip="Suspend"
								onclick={() => triggerPower('suspend')}
							>
								<box spacing={6} valign="center">
									<MatIcon name="bedtime" size={16} />
									<label>Suspend</label>
								</box>
							</button>
							<button
								class="lock-power-btn"
								class:armed={confirmPower === 'reboot'}
								focusable
								aria-label="Reboot"
								tooltip="Reboot"
								onclick={() => triggerPower('reboot')}
							>
								<box spacing={6} valign="center">
									<MatIcon name="restart_alt" size={16} />
									<label>Reboot</label>
								</box>
							</button>
							<button
								class="lock-power-btn danger"
								class:armed={confirmPower === 'poweroff'}
								focusable
								aria-label="Shut Down"
								tooltip="Shut Down"
								onclick={() => triggerPower('poweroff')}
							>
								<box spacing={6} valign="center">
									<MatIcon name="power_settings_new" size={16} />
									<label>Shut Down</label>
								</box>
							</button>
						</box>
					</box>
				{/if}
			</box>
		</overlay>
	</window>
{/each}
