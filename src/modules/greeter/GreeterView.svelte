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
	import { getAllProps } from '#sys/dbus';
	import { env } from '#sys/desktop';
	import { announce, focusOnMount } from '#ui/a11y';
	import { MonitorQuery, setup } from '#ui/surface';
	import { liquidGlassBackdrop } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import type { CompositorContract } from './deps.types.ts';
	import type { InputModeContract } from './deps.types.ts';
	import type { PortalContract } from './deps.types.ts';
	import {
		AuthScreen,
		getA11yStore,
		getSharedWmBusClient,
		MatIcon,
		type A11ySettingsState,
		type AuthScreenMonitor
	} from '#ui';
	import {
		AsyncGreetdClient,
		discoverSessionsAsync,
		discoverUsersAsync,
		probeGreeterBatteryAsync,
		probeGreeterNetworkAsync,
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
	const compositor = $derived(
		getSharedWmBusClient(activeCtx) as unknown as CompositorContract | undefined
	);
	const inputMode = $derived(activeCtx?.useOptional<InputModeContract>('input-mode'));
	const portal = $derived(activeCtx?.useOptional<PortalContract>('portal'));

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const showOskBtn = $derived(
		Boolean(inputMode && (inputMode.oskAvailable || inputMode.tabletMode || inputMode.hasTouch))
	);

	const monitorQuery = new MonitorQuery();
	const snapshots = $derived(monitorQuery.current);
	const displayEntries = $derived(
		snapshots.length > 0
			? snapshots.map((s, idx) => ({
					key: s.edidKey || s.connector || `mon-${idx}`,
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

	const sockPath = String(env.get('GREETD_SOCK') ?? '').trim();
	const isDemo = env.get('SHELL_GREETER_DEMO') === '1' || !sockPath;
	const hostname = env.host || 'linux';
	const client = sockPath && !isDemo ? new AsyncGreetdClient(sockPath) : null;
	const initialUser = env.user || 'user';

	let users = $state<GreeterUser[]>([
		{
			username: initialUser,
			displayName: initialUser,
			avatarPath: null
		}
	]);
	const EMPTY_SESSION: GreeterSession = {
		id: 'default',
		name: 'No session found',
		exec: '',
		desktopNames: '',
		isWayland: true
	};
	let sessions = $state<GreeterSession[]>([]);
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
	let fallbackKbdLayouts = $state<string[]>(['US']);
	let fallbackKbdIdx = $state(0);

	let manualUserMode = $state(false);
	let manualUsername = $state('');
	let awaitingChallenge = $state(false);
	let infoMessage = $state('');

	let password = $state('');
	let showPassword = $state(false);
	let promptType = $state<'secret' | 'visible'>('secret');
	let promptText = $state('Enter password…');
	let authenticating = $state(false);
	let errorMessage = $state('');
	let errorSeq = $state(0);
	let a11yOpen = $state(false);
	let sessionPickerOpen = $state(false);
	let userPickerOpen = $state(false);
	let confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);
	let powerNotice = $state('');
	let defaultSessionPref = $state('');
	let showHostname = $state(true);
	let showPowerActions = $state(true);

	let confirmPowerTimer: ReturnType<typeof setTimeout> | null = null;
	let powerNoticeTimer: ReturnType<typeof setTimeout> | null = null;
	let quitTimer: ReturnType<typeof setTimeout> | null = null;

	let entryWidget: any = null;
	let usernameEntryWidget: any = null;
	let activeWindowWidget: any = null;
	const greeterWindows = new Set<any>();

	function syncGreeterSettings(c?: ModuleContext | null): void {
		const cfg = (c?.config ?? {}) as Record<string, unknown>;
		defaultSessionPref = typeof cfg.defaultSession === 'string' ? cfg.defaultSession.trim() : '';
		showHostname = cfg.showHostname !== false;
		showPowerActions = cfg.showPowerActions !== false;
	}

	function findPreferredSessionIdx(list: readonly GreeterSession[], pref: string): number {
		const needle = pref.trim();
		if (!needle || list.length === 0) return -1;
		const lower = needle.toLowerCase();
		return list.findIndex((s) => {
			if (s.id === needle || s.exec === needle || s.name.toLowerCase() === lower) return true;
			const argv0 = splitExecArgv(s.exec)[0] ?? '';
			return argv0 === needle || argv0.split('/').pop() === needle;
		});
	}

	$effect(() => {
		const c = activeCtx;
		syncGreeterSettings(c);
		if (!c?.on) return;
		const offApplied = c.on('host:config-applied', () => syncGreeterSettings(c));
		const offChanged = c.on('host:setting-changed', (ev: { moduleId?: string; key?: string; value?: unknown }) => {
			if (ev?.moduleId !== 'greeter') return;
			if (ev.key === 'defaultSession') {
				const next = typeof ev.value === 'string' ? ev.value.trim() : '';
				defaultSessionPref = next;
				const idx = findPreferredSessionIdx(sessions, next);
				if (idx >= 0) selectedSessionIdx = idx;
			} else if (ev.key === 'showHostname') {
				showHostname = ev.value !== false;
			} else if (ev.key === 'showPowerActions') {
				showPowerActions = ev.value !== false;
			}
		});
		return () => {
			offApplied?.();
			offChanged?.();
		};
	});

	const screenMonitors = $derived<AuthScreenMonitor[]>(
		displayEntries.map((d) => ({
			key: d.key,
			monitor: d.monitor,
			width: d.width,
			height: d.height,
			wallpaperPath: backdropFile
		}))
	);

	function formatLayoutShortCode(raw: string): string {
		const trimmed = (raw || '').trim();
		if (!trimmed) return 'US';
		const paren = trimmed.match(/\(([A-Z]{2,3})\)/);
		if (paren) return paren[1];
		return trimmed.slice(0, 2).toUpperCase();
	}

	const compKbd = $derived(compositor?.keyboardLayouts ?? null);
	const kbdLayouts = $derived(
		compKbd && compKbd.names.length > 0 ? compKbd.names : fallbackKbdLayouts
	);
	const kbdLayoutIdx = $derived(
		compKbd && compKbd.names.length > 0 ? compKbd.currentIdx : fallbackKbdIdx
	);
	const kbdLayoutFull = $derived(kbdLayouts[kbdLayoutIdx] ?? kbdLayouts[0] ?? 'US');
	const kbdLayout = $derived(formatLayoutShortCode(kbdLayoutFull));

	const activeUser = $derived(users[selectedUserIdx] ?? users[0]);
	const activeSession = $derived(sessions[selectedSessionIdx] ?? sessions[0] ?? EMPTY_SESSION);
	const displayedUserName = $derived(
		manualUserMode ? manualUsername.trim() || 'Other user' : activeUser.displayName
	);
	const activeStatusLine = $derived.by(() => {
		if (authenticating) return 'Signing in…';
		if (infoMessage && infoMessage !== promptText) return infoMessage;
		return '';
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

	function clearError(): void {
		errorMessage = '';
	}

	function focusPasswordEntry(): void {
		try {
			entryWidget?.grab_focus?.();
		} catch {
			// ignore
		}
	}

	function focusUsernameEntry(): void {
		try {
			usernameEntryWidget?.grab_focus?.();
		} catch {
			// ignore
		}
	}

	function setError(msg: string, focusTarget: 'password' | 'username' | 'none' = 'password'): void {
		errorMessage = msg;
		errorSeq += 1;
		announce(activeWindowWidget, msg, 'high');
		if (focusTarget === 'username') focusUsernameEntry();
		else if (focusTarget === 'password') focusPasswordEntry();
	}

	function selectSession(idx: number): void {
		if (authenticating) return;
		const s = sessions[idx];
		if (!s) return;
		selectedSessionIdx = idx;
		sessionPickerOpen = false;
		announce(activeWindowWidget, `Session selected: ${s.name}`, 'medium');
		focusPasswordEntry();
	}

	function selectUser(idx: number): void {
		if (authenticating) return;
		const u = users[idx];
		if (!u) return;
		void cancelPendingSession();
		manualUserMode = false;
		manualUsername = '';
		selectedUserIdx = idx;
		userPickerOpen = false;
		clearError();
		infoMessage = '';
		promptText = 'Enter password…';
		announce(activeWindowWidget, `User selected: ${u.displayName}`, 'medium');
		focusPasswordEntry();
	}

	async function hydrateKeyboardLayoutsAsync(isDisposed: () => boolean): Promise<void> {
		try {
			const props = await getAllProps({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1'
			});
			if (isDisposed()) return;
			const list = String(props.X11Layout ?? '')
				.split(',')
				.map((s) => s.trim().toUpperCase())
				.filter(Boolean);
			if (list.length > 0) {
				fallbackKbdLayouts = list;
				fallbackKbdIdx = 0;
			}
		} catch {
			// locale1 unavailable; keep default ['US'] fallback
		}
	}

	async function cycleKeyboardLayout(): Promise<void> {
		const kl = compositor?.keyboardLayouts;
		if (kl && kl.names.length > 1) {
			try {
				await kl.switchNext();
			} catch {
				// ignore if compositor/IME cannot switch layout
			}
		} else if (fallbackKbdLayouts.length > 1) {
			fallbackKbdIdx = (fallbackKbdIdx + 1) % fallbackKbdLayouts.length;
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
			promptText = 'Enter password…';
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
		if (authenticating) return;
		const next = enable !== undefined ? enable : !manualUserMode;
		void cancelPendingSession();
		manualUserMode = next;
		clearError();
		infoMessage = '';
		if (!next) {
			manualUsername = '';
			focusPasswordEntry();
			announce(activeWindowWidget, `User selected: ${activeUser.displayName}`, 'medium');
		} else {
			announce(activeWindowWidget, 'Enter username manually', 'medium');
			focusUsernameEntry();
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
			setError('Enter a username', 'username');
			return;
		}

		const live = entryWidget?.get_text?.();
		const pw = typeof live === 'string' && live.length > 0 ? live : password;

		if (!pw && !isDemo && (!awaitingChallenge || promptType === 'secret')) {
			setError(promptType === 'visible' ? 'Enter a response' : 'Enter your password', 'password');
			return;
		}

		if (isDemo) {
			clearError();
			infoMessage = '';
			password = '';
			announce(activeWindowWidget, 'Demo sign-in succeeded', 'medium');
			if (quitTimer !== null) clearTimeout(quitTimer);
			quitTimer = setTimeout(() => {
				quitTimer = null;
				app?.quit?.();
			}, 100);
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
					awaitingChallenge = false;
					password = '';
					showPassword = false;
					promptType = 'secret';
					promptText = 'Enter password…';
					infoMessage = '';
					authenticating = false;
					try {
						entryWidget?.set_text?.('');
					} catch {
						// ignore
					}
					setError(
						resp.description?.trim() ||
							(resp.error_type === 'auth_error' ? 'Incorrect password' : 'Authentication failed'),
						'password'
					);
					return;
				}

				if (resp.type === 'auth_message') {
					if (resp.auth_message_type === 'info' || resp.auth_message_type === 'error') {
						if (resp.auth_message) {
							if (resp.auth_message_type === 'error') {
								setError(resp.auth_message, 'none');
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
				awaitingChallenge = false;
				password = '';
				showPassword = false;
				promptType = 'secret';
				promptText = 'Enter password…';
				infoMessage = '';
				authenticating = false;
				try {
					entryWidget?.set_text?.('');
				} catch {
					// ignore
				}
				setError('Authentication failed', 'password');
				return;
			}

			const cmd = session.exec ? splitExecArgv(session.exec) : [];
			if (cmd.length === 0) {
				await client.request({ type: 'cancel_session' }).catch(() => {});
				awaitingChallenge = false;
				authenticating = false;
				setError('No desktop session available in /usr/share/wayland-sessions', 'password');
				return;
			}

			const env: string[] = [
				`XDG_SESSION_TYPE=${session.isWayland ? 'wayland' : 'x11'}`,
				...(session.desktopNames ? [`XDG_CURRENT_DESKTOP=${session.desktopNames}`] : [])
			];
			const startResp = await client.request({ type: 'start_session', cmd, env });
			if (startResp.type !== 'success') {
				await client.request({ type: 'cancel_session' }).catch(() => {});
				awaitingChallenge = false;
				promptType = 'secret';
				promptText = 'Enter password…';
				authenticating = false;
				setError(startResp.description || 'Failed to start session', 'password');
				return;
			}

			password = '';
			awaitingChallenge = false;
			await client.close();
			announce(activeWindowWidget, `Starting ${session.name}`, 'medium');
			if (compositor?.session?.quit) {
				void compositor.session.quit().catch(() => {});
			}
			if (quitTimer !== null) clearTimeout(quitTimer);
			quitTimer = setTimeout(() => {
				quitTimer = null;
				app?.quit?.();
			}, 120);
		} catch (err) {
			awaitingChallenge = false;
			promptType = 'secret';
			promptText = 'Enter password…';
			authenticating = false;
			setError(err instanceof Error ? err.message : 'Login error', 'password');
		}
	}

	function triggerPower(action: 'suspend' | 'reboot' | 'poweroff'): void {
		if (isDemo) {
			powerNotice = `Preview mode: "${action}" is disabled`;
			if (powerNoticeTimer !== null) clearTimeout(powerNoticeTimer);
			powerNoticeTimer = setTimeout(() => {
				powerNoticeTimer = null;
				if (powerNotice.includes(action)) powerNotice = '';
			}, 2200);
			return;
		}
		if (confirmPower !== action) {
			confirmPower = action;
			announce(activeWindowWidget, `Activate ${action} again to confirm`, 'high');
			if (confirmPowerTimer !== null) clearTimeout(confirmPowerTimer);
			confirmPowerTimer = setTimeout(() => {
				confirmPowerTimer = null;
				if (confirmPower === action) confirmPower = null;
			}, 4500);
			return;
		}
		if (confirmPowerTimer !== null) {
			clearTimeout(confirmPowerTimer);
			confirmPowerTimer = null;
		}
		confirmPower = null;
		void triggerLogindPowerAsync(action).catch((err) => {
			setError(err instanceof Error ? err.message : `Failed to ${action}`, 'none');
		});
	}

	const attachUsernameEntry = setup((widget: any) => {
		usernameEntryWidget = widget;
		return () => {
			if (usernameEntryWidget === widget) usernameEntryWidget = null;
		};
	});

	function handleEscape(): void {
		if (sessionPickerOpen) {
			sessionPickerOpen = false;
			focusPasswordEntry();
			return;
		}
		if (userPickerOpen) {
			userPickerOpen = false;
			focusPasswordEntry();
			return;
		}
		if (a11yOpen) {
			a11yOpen = false;
			focusPasswordEntry();
			return;
		}
		if (awaitingChallenge) {
			void cancelPendingSession();
			focusPasswordEntry();
			return;
		}
		if (confirmPower) {
			confirmPower = null;
			return;
		}
		if (isDemo) app?.quit?.();
	}

	onMount(() => {
		let disposed = false;

		// Async discovery & hardware status hydration
		void Promise.all([
			discoverUsersAsync().then((u) => {
				if (disposed || u.length === 0) return;
				users = u;
				if (selectedUserIdx >= u.length) selectedUserIdx = 0;
			}),
			discoverSessionsAsync().then((s) => {
				if (disposed || s.length === 0) return;
				sessions = s;
				const prefIdx = findPreferredSessionIdx(s, defaultSessionPref);
				selectedSessionIdx = prefIdx >= 0 ? prefIdx : Math.min(selectedSessionIdx, s.length - 1);
			}),
			resolveGreeterWallpaperAsync().then((w) => {
				if (!disposed) backdropFile = w;
			}),
			probeGreeterBatteryAsync().then((b) => {
				if (!disposed) battery = b;
			}),
			probeGreeterNetworkAsync().then((n) => {
				if (!disposed) network = n;
			}),
			hydrateKeyboardLayoutsAsync(() => disposed)
		]);

		return () => {
			disposed = true;
			if (confirmPowerTimer !== null) {
				clearTimeout(confirmPowerTimer);
				confirmPowerTimer = null;
			}
			if (powerNoticeTimer !== null) {
				clearTimeout(powerNoticeTimer);
				powerNoticeTimer = null;
			}
			if (quitTimer !== null) {
				clearTimeout(quitTimer);
				quitTimer = null;
			}
			if (awaitingChallenge && client) {
				void client.request({ type: 'cancel_session' }).catch(() => {});
			}
			void client?.close();
		};
	});
</script>

<AuthScreen
	monitors={screenMonitors}
	activeMonitorKey={resolvedActiveKey}
	onSelectMonitor={(mon) => (activeMonitorKey = mon.key)}
	namespace="shell-greeter"
	ariaLabel="Login screen"
	inactivePrompt="Click here to sign in"
	inactiveIcon="lock"
	leadIcon="lock"
	isPreview={isDemo}
	previewLabel="Greeter Preview · Esc"
	onClosePreview={() => app?.quit?.()}
	{isTablet}
	displayName={displayedUserName}
	avatarPath={manualUserMode ? null : activeUser.avatarPath}
	kbdShortCode={kbdLayout}
	kbdFullName={kbdLayoutFull}
	onSwitchKbd={() => void cycleKeyboardLayout()}
	netIcon={network.available ? network.icon : ''}
	netTooltip={network.label}
	batIcon={battery.present ? batIcon : ''}
	batPercent={battery.present ? battery.percent : null}
	{a11yOpen}
	onToggleA11y={() => {
		sessionPickerOpen = false;
		userPickerOpen = false;
		a11yOpen = !a11yOpen;
	}}
	onCloseA11y={() => (a11yOpen = false)}
	onA11yChange={handleA11yChange}
	{inputMode}
	{showOskBtn}
	onToggleOsk={toggleOsk}
	promptStyle={promptType}
	promptLabel={promptText || (promptType === 'visible' ? 'Response' : 'Enter password…')}
	awaitingSecondFactor={awaitingChallenge}
	passwordValue={password}
	{showPassword}
	onPasswordInput={(val) => {
		if (val.length > 0 && errorMessage) clearError();
		password = val;
	}}
	onToggleShowPassword={() => (showPassword = !showPassword)}
	onSubmit={() => void handleSubmit()}
	submitLabel="Sign in"
	{authenticating}
	{errorMessage}
	{errorSeq}
	statusLine={activeStatusLine}
	{showPowerActions}
	showDisplayOff={false}
	{confirmPower}
	{powerNotice}
	onPowerAction={triggerPower}
	onEscape={handleEscape}
	onWindowAttach={(win, _mon, isFocused) => {
		greeterWindows.add(win);
		if (isFocused) activeWindowWidget = win;
		return () => {
			greeterWindows.delete(win);
			if (activeWindowWidget === win) activeWindowWidget = null;
		};
	}}
	onEntryAttach={(wgt) => {
		entryWidget = wgt;
		return () => {
			if (entryWidget === wgt) entryWidget = null;
		};
	}}
	getTargetWindows={() => [...greeterWindows]}
>
	{#snippet topStart({ stage, texture })}
		<box spacing={6} valign="center">
			<!-- Optional Hostname Liquid Glass Pill -->
			{#if showHostname && hostname}
				<overlay
					class="lock-glass-host lock-glass-pill"
					hexpand={false}
					vexpand={false}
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
						class="lock-pill compact"
						spacing={5}
						valign="center"
						tooltip={`Host: ${hostname}`}
					>
						<MatIcon name="computer" size={14} class="shell-muted" />
						<label class="lock-pill-sub">{hostname}</label>
					</box>
				</overlay>
			{/if}

			<!-- Session Picker Liquid Glass Pill -->
			{#if sessions.length > 0}
				<overlay
					class="lock-glass-host lock-glass-pill"
					hexpand={false}
					vexpand={false}
					valign="center"
					{@attach liquidGlassBackdrop({
						getStage: () => stage,
						getTexture: () => texture,
						radius: 999,
						surface: 'pill'
					})}
				>
					<button
						type="overlay"
						class="lock-pill lock-kbd-btn"
						class:active={sessionPickerOpen}
						sensitive={!authenticating}
						focusable
						aria-expanded={sessionPickerOpen}
						aria-label={`Desktop session ${activeSession.name}. Activate to change`}
						tooltip={`Session: ${activeSession.name} (${hostname})`}
						onclick={() => {
							a11yOpen = false;
							userPickerOpen = false;
							sessionPickerOpen = !sessionPickerOpen;
						}}
					>
						<box spacing={5} valign="center">
							<MatIcon name="desktop_windows" size={14} class="shell-primary-icon" />
							<label class="lock-pill-text">{activeSession.name}</label>
							{#if sessions.length > 1}
								<MatIcon name={sessionPickerOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down'} size={14} />
							{/if}
						</box>
					</button>
				</overlay>
			{/if}

			<!-- Compact User Switcher Pill in top bar -->
			<overlay
				class="lock-glass-host lock-glass-circle"
				hexpand={false}
				vexpand={false}
				valign="center"
				{@attach liquidGlassBackdrop({
					getStage: () => stage,
					getTexture: () => texture,
					radius: 999,
					surface: 'pill'
				})}
			>
				<button
					type="overlay"
					class="lock-circle-btn"
					class:active={manualUserMode || userPickerOpen}
					sensitive={!authenticating}
					width-request={isTablet ? 44 : 32}
					height-request={isTablet ? 44 : 32}
					focusable
					aria-expanded={users.length > 1 ? userPickerOpen : undefined}
					aria-label={manualUserMode
						? 'Switch back to saved user list'
						: `Switch user, current ${displayedUserName}`}
					tooltip={users.length > 1
						? 'Switch user or enter another username'
						: manualUserMode
							? 'Back to saved user'
							: 'Other user…'}
					onclick={() => {
						a11yOpen = false;
						sessionPickerOpen = false;
						if (users.length > 1) {
							userPickerOpen = !userPickerOpen;
						} else {
							toggleManualUser();
						}
					}}
				>
					<MatIcon
						name={manualUserMode ? 'group' : users.length > 1 ? 'switch_account' : 'person_add'}
						size={16}
					/>
				</button>
			</overlay>
		</box>
	{/snippet}

	{#snippet beforeCapsule({ stage, texture })}
		{#if manualUserMode}
			<overlay
				class="lock-auth-glass lock-glass-host lock-glass-pill"
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
				{@attach liquidGlassBackdrop({
					getStage: () => stage,
					getTexture: () => texture,
					radius: 999,
					surface: 'modal'
				})}
			>
				<box
					type="overlay"
					class="lock-auth-capsule"
					class:has-error={Boolean(errorMessage) && !manualUsername.trim()}
					width-request={396}
					spacing={6}
					halign="center"
					valign="center"
				>
					<box class="lock-input-lead" valign="center" can-target={false}>
						<MatIcon name="person" size={16} class="lock-input-icon" />
					</box>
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
							const next = val ?? '';
							if (next.length > 0 && errorMessage) clearError();
							manualUsername = next;
						}}
						onactivate={focusPasswordEntry}
					/>
				</box>
			</overlay>
		{/if}
	{/snippet}

	{#snippet afterAuth({ stage, texture })}
		{#if sessionPickerOpen && sessions.length > 0}
			<overlay
				class="lock-a11y-card lock-glass-host lock-glass-modal"
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
				{@attach liquidGlassBackdrop({
					getStage: () => stage,
					getTexture: () => texture,
					radius: 26,
					surface: 'modal'
				})}
			>
				<box
					type="overlay"
					class="lock-a11y-inner"
					orientation="vertical"
					spacing={4}
					width-request={340}
					accessible-role="menu"
					aria-label="Select desktop session"
				>
					<label xalign={0} class="lock-picker-title">DESKTOP SESSION</label>
					{#each sessions as s, idx (s.id)}
						<button
							class="shell-list-btn shell-ctx-item lock-picker-row"
							class:selected={idx === selectedSessionIdx}
							focusable
							accessible-role="menu-item-radio"
							aria-checked={idx === selectedSessionIdx}
							aria-label={`${s.name}${s.isWayland ? '' : ' (X11)'}`}
							onclick={() => selectSession(idx)}
						>
							<box hexpand spacing={10} valign="center">
								<MatIcon
									name={s.isWayland ? 'desktop_windows' : 'window'}
									size={16}
									class={idx === selectedSessionIdx ? 'shell-primary-icon' : 'shell-muted'}
								/>
								<label hexpand xalign={0} class="lock-pill-text">
									{s.name}
								</label>
								{#if !s.isWayland}
									<label class="lock-picker-badge">X11</label>
								{/if}
								{#if idx === selectedSessionIdx}
									<MatIcon name="check" size={16} class="shell-primary-icon" />
								{/if}
							</box>
						</button>
					{/each}
				</box>
			</overlay>
		{:else if userPickerOpen && users.length > 0}
			<overlay
				class="lock-a11y-card lock-glass-host lock-glass-modal"
				hexpand={false}
				vexpand={false}
				halign="center"
				valign="center"
				{@attach liquidGlassBackdrop({
					getStage: () => stage,
					getTexture: () => texture,
					radius: 26,
					surface: 'modal'
				})}
			>
				<box
					type="overlay"
					class="lock-a11y-inner"
					orientation="vertical"
					spacing={4}
					width-request={340}
					accessible-role="menu"
					aria-label="Select user"
				>
					<label xalign={0} class="lock-picker-title">SWITCH ACCOUNT</label>
					{#each users as u, idx (u.username)}
						<button
							class="shell-list-btn shell-ctx-item lock-picker-row"
							class:selected={!manualUserMode && idx === selectedUserIdx}
							focusable
							accessible-role="menu-item-radio"
							aria-checked={!manualUserMode && idx === selectedUserIdx}
							aria-label={u.displayName}
							onclick={() => selectUser(idx)}
						>
							<box hexpand spacing={10} valign="center">
								<MatIcon
									name="person"
									size={16}
									class={!manualUserMode && idx === selectedUserIdx ? 'shell-primary-icon' : 'shell-muted'}
								/>
								<label hexpand xalign={0} class="lock-pill-text">{u.displayName}</label>
								<label class="lock-pill-sub">@{u.username}</label>
								{#if !manualUserMode && idx === selectedUserIdx}
									<MatIcon name="check" size={16} class="shell-primary-icon" />
								{/if}
							</box>
						</button>
					{/each}
					<button
						class="shell-list-btn shell-ctx-item lock-picker-row"
						class:selected={manualUserMode}
						focusable
						accessible-role="menu-item"
						aria-label="Other user"
						onclick={() => {
							userPickerOpen = false;
							toggleManualUser(true);
						}}
					>
						<box hexpand spacing={10} valign="center">
							<MatIcon
								name="person_add"
								size={16}
								class={manualUserMode ? 'shell-primary-icon' : 'shell-muted'}
							/>
							<label hexpand xalign={0} class="lock-pill-text">Other user…</label>
						</box>
					</button>
				</box>
			</overlay>
		{:else if awaitingChallenge}
			<overlay
				class="lock-glass-host lock-glass-pill"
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
				<button
					type="overlay"
					class="lock-pill lock-kbd-btn"
					focusable
					aria-label="Cancel multi-step sign in"
					onclick={() => void cancelPendingSession()}
				>
					<label class="lock-pill-text">Cancel</label>
				</button>
			</overlay>
		{/if}
	{/snippet}
</AuthScreen>
