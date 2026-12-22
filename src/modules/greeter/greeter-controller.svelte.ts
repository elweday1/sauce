/**
 * Headless `greetd` Boot Greeter Controller (`src/modules/greeter/greeter-controller.svelte.ts`).
 *
 * Implements `LockSessionProvider` so `lock` hosts 100% of the visual auth surface while
 * `greeter` stays purely headless (async `greetd` IPC, session/user/hardware discovery,
 * `logind` D-Bus power) and registers only its Compositor/Session Chooser & Account widgets.
 */

import { getAllProps } from '#sys/dbus';
import { env } from '#sys/desktop';
import { announce } from '#ui/a11y';
import { MonitorQuery } from '#ui/surface';
import type { ModuleContext } from '#host';
import {
	getSharedWmBusClient,
	type A11ySettingsState,
	type AuthScreenMonitor,
	type LockSessionProvider
} from '#ui';
import type { CompositorContract, InputModeContract, PortalContract } from './deps.types.ts';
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

const EMPTY_SESSION: GreeterSession = {
	id: 'default',
	name: 'No session found',
	exec: '',
	desktopNames: '',
	isWayland: true
};

function formatLayoutShortCode(raw: string): string {
	const trimmed = (raw || '').trim();
	if (!trimmed) return 'US';
	const paren = trimmed.match(/\(([A-Z]{2,3})\)/);
	if (paren) return paren[1];
	return trimmed.slice(0, 2).toUpperCase();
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

export class GreeterController implements LockSessionProvider {
	readonly id = 'greeter';
	readonly namespace = 'shell-greeter';
	readonly ariaLabel = 'Login screen';
	readonly inactivePrompt = 'Click here to sign in';
	readonly previewLabel = 'Greeter Preview · Esc';
	readonly submitLabel = 'Sign in';

	#ctx: ModuleContext | null = null;
	#app: any = null;
	#monitorQuery: MonitorQuery | null = null;
	#client: AsyncGreetdClient | null = null;
	#disposed = false;
	#offApplied: (() => void) | null = null;
	#offChanged: (() => void) | null = null;

	#entryWidget: any = null;
	#usernameEntryWidget: any = null;
	#activeWindowWidget: any = null;
	#windows = new Set<any>();

	#confirmPowerTimer: ReturnType<typeof setTimeout> | null = null;
	#powerNoticeTimer: ReturnType<typeof setTimeout> | null = null;
	#quitTimer: ReturnType<typeof setTimeout> | null = null;

	readonly hostname = env.host || 'linux';
	readonly isPreview = env.get('SHELL_GREETER_DEMO') === '1' || !String(env.get('GREETD_SOCK') ?? '').trim();

	active = $state(false);
	users = $state<GreeterUser[]>([
		{
			username: env.user || 'user',
			displayName: env.user || 'user',
			avatarPath: null
		}
	]);
	sessions = $state<GreeterSession[]>([]);
	selectedUserIdx = $state(0);
	selectedSessionIdx = $state(0);
	backdropFile = $state('');
	battery = $state<GreeterBatterySnapshot>({ present: false, percent: 0, charging: false });
	network = $state<GreeterNetworkSnapshot>({
		available: false,
		online: false,
		label: '',
		icon: 'wifi_off'
	});
	fallbackKbdLayouts = $state<string[]>(['US']);
	fallbackKbdIdx = $state(0);

	#activeMonitorKey = $state('');
	manualUserMode = $state(false);
	manualUsername = $state('');
	awaitingSecondFactor = $state(false);
	infoMessage = $state('');
	passwordValue = $state('');
	showPassword = $state(false);
	promptStyle = $state<'secret' | 'visible'>('secret');
	promptLabel = $state('Enter Password');
	authenticating = $state(false);
	errorMessage = $state('');
	errorSeq = $state(0);
	a11yOpen = $state(false);
	sessionPickerOpen = $state(false);
	userPickerOpen = $state(false);
	confirmPower = $state<'suspend' | 'reboot' | 'poweroff' | null>(null);
	powerNotice = $state('');
	sleeping = $state(false);
	defaultSessionPref = $state('');
	showHostname = $state(true);
	showPowerActions = $state(true);

	get compositor(): CompositorContract | undefined {
		return getSharedWmBusClient(this.#ctx) as unknown as CompositorContract | undefined;
	}

	get inputMode(): InputModeContract | undefined {
		return this.#ctx?.useOptional<InputModeContract>('input-mode');
	}

	get portal(): PortalContract | undefined {
		return this.#ctx?.useOptional<PortalContract>('portal');
	}

	get monitors(): readonly AuthScreenMonitor[] {
		const snaps = this.#monitorQuery?.current ?? [];
		if (snaps.length > 0) {
			return snaps.map((s, idx) => ({
				key: s.edidKey || s.connector || `mon-${idx}`,
				monitor: s.monitor,
				width: s.width || 1707,
				height: s.height || 1067,
				wallpaperPath: this.backdropFile
			}));
		}
		return [
			{
				key: 'default-0',
				monitor: null,
				width: 1707,
				height: 1067,
				wallpaperPath: this.backdropFile
			}
		];
	}

	get activeMonitorKey(): string {
		const list = this.monitors;
		return list.some((m) => m.key === this.#activeMonitorKey)
			? this.#activeMonitorKey
			: list[0]?.key ?? 'default-0';
	}

	get activeUser(): GreeterUser {
		return this.users[this.selectedUserIdx] ?? this.users[0];
	}

	get activeSession(): GreeterSession {
		return this.sessions[this.selectedSessionIdx] ?? this.sessions[0] ?? EMPTY_SESSION;
	}

	get displayName(): string {
		return this.manualUserMode
			? this.manualUsername.trim() || 'Other user'
			: this.activeUser.displayName;
	}

	get avatarPath(): string | null {
		return this.manualUserMode ? null : this.activeUser.avatarPath;
	}

	get identityAriaLabel(): string {
		return this.manualUserMode
			? 'Switch back to saved user list'
			: `Switch user, current ${this.displayName}`;
	}

	get identityTooltip(): string {
		return this.users.length > 1
			? 'Switch user or enter another username'
			: this.manualUserMode
				? 'Back to saved user'
				: 'Other user…';
	}

	get kbdFullName(): string {
		const compKbd = this.compositor?.keyboardLayouts ?? null;
		const names = compKbd && compKbd.names.length > 0 ? compKbd.names : this.fallbackKbdLayouts;
		const idx = compKbd && compKbd.names.length > 0 ? compKbd.currentIdx : this.fallbackKbdIdx;
		return names[idx] ?? names[0] ?? 'US';
	}

	get kbdShortCode(): string {
		return formatLayoutShortCode(this.kbdFullName);
	}

	get netIcon(): string {
		return this.network.available ? this.network.icon : '';
	}

	get netTooltip(): string {
		return this.network.label;
	}

	get batIcon(): string {
		if (!this.battery.present) return '';
		if (this.battery.charging) return 'battery_charging_full';
		if (this.battery.percent >= 85) return 'battery_full';
		if (this.battery.percent >= 50) return 'battery_4_bar';
		if (this.battery.percent >= 20) return 'battery_2_bar';
		return 'battery_alert';
	}

	get batPercent(): number | null {
		return this.battery.present ? this.battery.percent : null;
	}

	get batTooltip(): string {
		if (!this.battery.present) return '';
		const pct = Math.round(this.battery.percent);
		return this.battery.charging ? `Battery: ${pct}% · Charging` : `Battery: ${pct}%`;
	}

	get statusLine(): string {
		if (this.authenticating) return 'Signing in…';
		if (this.infoMessage && this.infoMessage !== this.promptLabel) return this.infoMessage;
		return '';
	}

	setApp(app: any): void {
		this.#app = app ?? null;
	}

	attachUsernameEntry(widget: any): () => void {
		this.#usernameEntryWidget = widget;
		return () => {
			if (this.#usernameEntryWidget === widget) this.#usernameEntryWidget = null;
		};
	}

	start(ctx: ModuleContext): void {
		this.#disposed = false;
		this.#ctx = ctx;
		this.#monitorQuery = new MonitorQuery();
		const sockPath = String(env.get('GREETD_SOCK') ?? '').trim();
		this.#client = sockPath && !this.isPreview ? new AsyncGreetdClient(sockPath) : null;

		this.#syncSettings(ctx);
		this.#offApplied = ctx.on?.('host:config-applied', () => this.#syncSettings(ctx)) ?? null;
		this.#offChanged =
			ctx.on?.('host:setting-changed', (ev: { moduleId?: string; key?: string; value?: unknown }) => {
				if (ev?.moduleId !== 'greeter') return;
				if (ev.key === 'defaultSession') {
					const next = typeof ev.value === 'string' ? ev.value.trim() : '';
					this.defaultSessionPref = next;
					const idx = findPreferredSessionIdx(this.sessions, next);
					if (idx >= 0) this.selectedSessionIdx = idx;
				} else if (ev.key === 'showHostname') {
					this.showHostname = ev.value !== false;
				} else if (ev.key === 'showPowerActions') {
					this.showPowerActions = ev.value !== false;
				}
			}) ?? null;

		this.active = true;

		void Promise.all([
			discoverUsersAsync().then((u) => {
				if (this.#disposed || u.length === 0) return;
				this.users = u;
				if (this.selectedUserIdx >= u.length) this.selectedUserIdx = 0;
			}),
			discoverSessionsAsync().then((s) => {
				if (this.#disposed || s.length === 0) return;
				this.sessions = s;
				const prefIdx = findPreferredSessionIdx(s, this.defaultSessionPref || 'sauce-compositor');
				this.selectedSessionIdx = prefIdx >= 0 ? prefIdx : Math.min(this.selectedSessionIdx, s.length - 1);
			}),
			resolveGreeterWallpaperAsync().then((w) => {
				if (!this.#disposed) this.backdropFile = w;
			}),
			probeGreeterBatteryAsync().then((b) => {
				if (!this.#disposed) this.battery = b;
			}),
			probeGreeterNetworkAsync().then((n) => {
				if (!this.#disposed) this.network = n;
			}),
			this.#hydrateKeyboardLayoutsAsync()
		]);
	}

	stop(): void {
		this.#disposed = true;
		this.active = false;
		this.#offApplied?.();
		this.#offApplied = null;
		this.#offChanged?.();
		this.#offChanged = null;
		if (this.#confirmPowerTimer !== null) {
			clearTimeout(this.#confirmPowerTimer);
			this.#confirmPowerTimer = null;
		}
		if (this.#powerNoticeTimer !== null) {
			clearTimeout(this.#powerNoticeTimer);
			this.#powerNoticeTimer = null;
		}
		if (this.#quitTimer !== null) {
			clearTimeout(this.#quitTimer);
			this.#quitTimer = null;
		}
		if (this.awaitingSecondFactor && this.#client) {
			void this.#client.request({ type: 'cancel_session' }).catch(() => {});
		}
		void this.#client?.close();
		this.#client = null;
		this.#ctx = null;
	}

	#syncSettings(c?: ModuleContext | null): void {
		const cfg = (c?.config ?? {}) as Record<string, unknown>;
		this.defaultSessionPref = typeof cfg.defaultSession === 'string' ? cfg.defaultSession.trim() : '';
		this.showHostname = cfg.showHostname !== false;
		this.showPowerActions = cfg.showPowerActions !== false;
	}

	async #hydrateKeyboardLayoutsAsync(): Promise<void> {
		try {
			const props = await getAllProps({
				bus: 'system',
				name: 'org.freedesktop.locale1',
				path: '/org/freedesktop/locale1',
				iface: 'org.freedesktop.locale1'
			});
			if (this.#disposed) return;
			const list = String(props.X11Layout ?? '')
				.split(',')
				.map((s) => s.trim().toUpperCase())
				.filter(Boolean);
			if (list.length > 0) {
				this.fallbackKbdLayouts = list;
				this.fallbackKbdIdx = 0;
			}
		} catch {
			// keep default ['US']
		}
	}

	clearError(): void {
		this.errorMessage = '';
	}

	focusPasswordEntry(): void {
		try {
			this.#entryWidget?.grab_focus?.();
		} catch {
			// ignore
		}
	}

	focusUsernameEntry(): void {
		try {
			this.#usernameEntryWidget?.grab_focus?.();
		} catch {
			// ignore
		}
	}

	setError(msg: string, focusTarget: 'password' | 'username' | 'none' = 'password'): void {
		this.errorMessage = msg;
		this.errorSeq += 1;
		announce(this.#activeWindowWidget, msg, 'high');
		if (focusTarget === 'username') this.focusUsernameEntry();
		else if (focusTarget === 'password') this.focusPasswordEntry();
	}

	selectSession(idx: number): void {
		if (this.authenticating) return;
		const s = this.sessions[idx];
		if (!s) return;
		this.selectedSessionIdx = idx;
		this.sessionPickerOpen = false;
		announce(this.#activeWindowWidget, `Session selected: ${s.name}`, 'medium');
		this.focusPasswordEntry();
	}

	selectUser(idx: number): void {
		if (this.authenticating) return;
		const u = this.users[idx];
		if (!u) return;
		void this.cancelPendingSession();
		this.manualUserMode = false;
		this.manualUsername = '';
		this.selectedUserIdx = idx;
		this.userPickerOpen = false;
		this.clearError();
		this.infoMessage = '';
		this.promptLabel = 'Enter Password';
		announce(this.#activeWindowWidget, `User selected: ${u.displayName}`, 'medium');
		this.focusPasswordEntry();
	}

	async cancelPendingSession(resetPrompt = true): Promise<void> {
		const hadChallenge = this.awaitingSecondFactor;
		this.awaitingSecondFactor = false;
		this.promptStyle = 'secret';
		this.showPassword = false;
		this.infoMessage = '';
		this.passwordValue = '';
		if (resetPrompt) this.promptLabel = 'Enter Password';
		try {
			this.#entryWidget?.set_text?.('');
		} catch {
			// ignore
		}
		if (hadChallenge && this.#client) {
			await this.#client.request({ type: 'cancel_session' }).catch(() => {});
		}
	}

	toggleManualUser(enable?: boolean): void {
		if (this.authenticating) return;
		const next = enable !== undefined ? enable : !this.manualUserMode;
		void this.cancelPendingSession();
		this.manualUserMode = next;
		this.clearError();
		this.infoMessage = '';
		if (!next) {
			this.manualUsername = '';
			this.focusPasswordEntry();
			announce(this.#activeWindowWidget, `User selected: ${this.activeUser.displayName}`, 'medium');
		} else {
			announce(this.#activeWindowWidget, 'Enter username manually', 'medium');
			this.focusUsernameEntry();
		}
	}

	onSelectMonitor(mon: AuthScreenMonitor): void {
		this.#activeMonitorKey = mon.key;
	}

	onClosePreview(): void {
		this.#app?.quit?.();
	}

	onIdentityClick = (): void => {
		if (this.authenticating) return;
		this.a11yOpen = false;
		this.sessionPickerOpen = false;
		if (this.users.length > 1) {
			this.userPickerOpen = !this.userPickerOpen;
		} else {
			this.toggleManualUser();
		}
	};

	onSwitchKbd(): void {
		const kl = this.compositor?.keyboardLayouts;
		if (kl && kl.names.length > 1) {
			void kl.switchNext().catch(() => {});
		} else if (this.fallbackKbdLayouts.length > 1) {
			this.fallbackKbdIdx = (this.fallbackKbdIdx + 1) % this.fallbackKbdLayouts.length;
		}
		announce(this.#activeWindowWidget, `Keyboard layout: ${this.kbdFullName}`, 'medium');
	}

	onToggleA11y(): void {
		this.sessionPickerOpen = false;
		this.userPickerOpen = false;
		this.a11yOpen = !this.a11yOpen;
	}

	onCloseA11y(): void {
		this.a11yOpen = false;
	}

	onA11yChange(state: A11ySettingsState): void {
		const p = this.portal;
		if (!p) return;
		void p.setHighContrast?.(state.highContrast)?.catch(() => {});
		void p.setReducedMotion?.(state.reduceMotion)?.catch(() => {});
		void p.setReducedTransparency?.(state.reduceTransparency)?.catch(() => {});
		void p.setTextScale?.(state.textScale)?.catch(() => {});
	}

	onPasswordInput(val: string): void {
		if (val.length > 0 && this.errorMessage) this.clearError();
		this.passwordValue = val;
	}

	onToggleShowPassword(): void {
		this.showPassword = !this.showPassword;
	}

	async onSubmit(liveText?: string): Promise<void> {
		if (this.authenticating) return;
		const liveUser = this.manualUserMode ? this.#usernameEntryWidget?.get_text?.() : undefined;
		const targetUsername = this.manualUserMode
			? String(typeof liveUser === 'string' && liveUser.length > 0 ? liveUser : this.manualUsername).trim()
			: this.activeUser.username;

		if (!this.awaitingSecondFactor && (!targetUsername || /[\0\r\n]/.test(targetUsername))) {
			this.setError('Enter a username', 'username');
			return;
		}

		const live = liveText ?? this.#entryWidget?.get_text?.();
		const pw = typeof live === 'string' && live.length > 0 ? live : this.passwordValue;

		if (!pw && !this.isPreview && (!this.awaitingSecondFactor || this.promptStyle === 'secret')) {
			this.setError(this.promptStyle === 'visible' ? 'Enter a response' : 'Enter your password', 'password');
			return;
		}

		if (this.isPreview) {
			this.clearError();
			this.infoMessage = '';
			this.passwordValue = '';
			announce(this.#activeWindowWidget, 'Demo sign-in succeeded', 'medium');
			if (this.#quitTimer !== null) clearTimeout(this.#quitTimer);
			this.#quitTimer = setTimeout(() => {
				this.#quitTimer = null;
				this.#app?.quit?.();
			}, 100);
			return;
		}

		if (!this.#client) {
			this.setError('GREETD_SOCK unavailable', 'none');
			return;
		}

		this.authenticating = true;
		this.errorMessage = '';
		const session = this.activeSession;
		const continuingChallenge = this.awaitingSecondFactor;

		this.passwordValue = '';
		try {
			this.#entryWidget?.set_text?.('');
		} catch {
			// ignore
		}

		try {
			let resp = continuingChallenge
				? await this.#client.request({ type: 'post_auth_message_response', response: pw })
				: await this.#client.request({ type: 'create_session', username: targetUsername });
			this.awaitingSecondFactor = false;
			let initialResponsePending = !continuingChallenge;

			for (let guard = 0; guard < 16; guard++) {
				if (resp.type === 'success') break;
				if (resp.type === 'error') {
					await this.#client.request({ type: 'cancel_session' }).catch(() => {});
					this.awaitingSecondFactor = false;
					this.passwordValue = '';
					this.showPassword = false;
					this.promptStyle = 'secret';
					this.promptLabel = 'Enter Password';
					this.infoMessage = '';
					this.authenticating = false;
					try {
						this.#entryWidget?.set_text?.('');
					} catch {
						// ignore
					}
					this.setError(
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
								this.setError(resp.auth_message, 'none');
							} else {
								this.infoMessage = resp.auth_message;
								this.promptLabel = resp.auth_message;
								announce(this.#activeWindowWidget, resp.auth_message, 'medium');
							}
						}
						resp = await this.#client.request({ type: 'post_auth_message_response', response: null });
					} else {
						const nextType = resp.auth_message_type === 'visible' ? 'visible' : 'secret';
						if (initialResponsePending) {
							initialResponsePending = false;
							resp = await this.#client.request({ type: 'post_auth_message_response', response: pw });
						} else {
							this.awaitingSecondFactor = true;
							this.promptStyle = nextType;
							this.promptLabel =
								resp.auth_message?.trim() ||
								(nextType === 'visible' ? 'Enter verification response' : 'Enter credential');
							this.passwordValue = '';
							this.showPassword = false;
							this.authenticating = false;
							announce(this.#activeWindowWidget, this.promptLabel, 'high');
							try {
								this.#entryWidget?.set_text?.('');
								this.#entryWidget?.grab_focus?.();
							} catch {
								// ignore
							}
							return;
						}
					}
				}
			}

			if (resp.type !== 'success') {
				await this.#client.request({ type: 'cancel_session' }).catch(() => {});
				this.awaitingSecondFactor = false;
				this.passwordValue = '';
				this.showPassword = false;
				this.promptStyle = 'secret';
				this.promptLabel = 'Enter Password';
				this.infoMessage = '';
				this.authenticating = false;
				this.setError('Authentication failed', 'password');
				return;
			}

			const cmd = session.exec ? splitExecArgv(session.exec) : [];
			if (cmd.length === 0) {
				await this.#client.request({ type: 'cancel_session' }).catch(() => {});
				this.awaitingSecondFactor = false;
				this.authenticating = false;
				this.setError('No desktop session available in /usr/share/wayland-sessions', 'password');
				return;
			}

			const sessionEnv: string[] = [
				`XDG_SESSION_TYPE=${session.isWayland ? 'wayland' : 'x11'}`,
				...(session.desktopNames ? [`XDG_CURRENT_DESKTOP=${session.desktopNames}`] : [])
			];
			const startResp = await this.#client.request({ type: 'start_session', cmd, env: sessionEnv });
			if (startResp.type !== 'success') {
				await this.#client.request({ type: 'cancel_session' }).catch(() => {});
				this.awaitingSecondFactor = false;
				this.promptStyle = 'secret';
				this.promptLabel = 'Enter Password';
				this.authenticating = false;
				this.setError(startResp.description || 'Failed to start session', 'password');
				return;
			}

			this.passwordValue = '';
			this.awaitingSecondFactor = false;
			await this.#client.close();
			announce(this.#activeWindowWidget, `Starting ${session.name}`, 'medium');
			if (this.compositor?.session?.quit) {
				void this.compositor.session.quit().catch(() => {});
			}
			if (this.#quitTimer !== null) clearTimeout(this.#quitTimer);
			this.#quitTimer = setTimeout(() => {
				this.#quitTimer = null;
				this.#app?.quit?.();
			}, 120);
		} catch (err) {
			this.awaitingSecondFactor = false;
			this.promptStyle = 'secret';
			this.promptLabel = 'Enter Password';
			this.authenticating = false;
			this.setError(err instanceof Error ? err.message : 'Login error', 'password');
		}
	}

	onPowerAction(action: 'suspend' | 'reboot' | 'poweroff'): void {
		const label = action === 'suspend' ? 'Sleep' : action === 'reboot' ? 'Reboot' : 'Shut Down';
		if (this.isPreview) {
			this.powerNotice = `Preview mode: "${label}" is disabled`;
			if (this.#powerNoticeTimer !== null) clearTimeout(this.#powerNoticeTimer);
			this.#powerNoticeTimer = setTimeout(() => {
				this.#powerNoticeTimer = null;
				if (this.powerNotice.includes(label)) this.powerNotice = '';
			}, 2200);
			return;
		}
		if (action === 'suspend') {
			if (this.sleeping) return;
			this.confirmPower = null;
			this.a11yOpen = false;
			this.sessionPickerOpen = false;
			this.userPickerOpen = false;
			this.sleeping = true;
			setTimeout(() => {
				void triggerLogindPowerAsync('suspend')
					.then(() => {
						setTimeout(() => {
							this.sleeping = false;
						}, 1500);
					})
					.catch((err) => {
						this.sleeping = false;
						this.setError(err instanceof Error ? err.message : 'Failed to enter sleep', 'none');
					});
			}, 260);
			return;
		}
		if (this.confirmPower !== action) {
			this.confirmPower = action;
			announce(this.#activeWindowWidget, `Activate ${label} again to confirm`, 'high');
			if (this.#confirmPowerTimer !== null) clearTimeout(this.#confirmPowerTimer);
			this.#confirmPowerTimer = setTimeout(() => {
				this.#confirmPowerTimer = null;
				if (this.confirmPower === action) this.confirmPower = null;
			}, 4500);
			return;
		}
		if (this.#confirmPowerTimer !== null) {
			clearTimeout(this.#confirmPowerTimer);
			this.#confirmPowerTimer = null;
		}
		this.confirmPower = null;
		void triggerLogindPowerAsync(action).catch((err) => {
			this.setError(err instanceof Error ? err.message : `Failed to ${label.toLowerCase()}`, 'none');
		});
	}

	onScrimClick = (): void => {
		if (this.sessionPickerOpen) this.sessionPickerOpen = false;
		if (this.userPickerOpen) this.userPickerOpen = false;
		if (this.confirmPower) this.confirmPower = null;
	};

	onEscape(): void {
		if (this.sessionPickerOpen) {
			this.sessionPickerOpen = false;
			this.focusPasswordEntry();
			return;
		}
		if (this.userPickerOpen) {
			this.userPickerOpen = false;
			this.focusPasswordEntry();
			return;
		}
		if (this.a11yOpen) {
			this.a11yOpen = false;
			this.focusPasswordEntry();
			return;
		}
		if (this.awaitingSecondFactor) {
			void this.cancelPendingSession();
			this.focusPasswordEntry();
			return;
		}
		if (this.confirmPower) {
			this.confirmPower = null;
			return;
		}
		if (this.isPreview) this.#app?.quit?.();
	}

	onWindowAttach(win: any, _mon: AuthScreenMonitor, isFocused: boolean): () => void {
		this.#windows.add(win);
		if (isFocused) this.#activeWindowWidget = win;
		return () => {
			this.#windows.delete(win);
			if (this.#activeWindowWidget === win) this.#activeWindowWidget = null;
		};
	}

	onEntryAttach(wgt: any): () => void {
		this.#entryWidget = wgt;
		return () => {
			if (this.#entryWidget === wgt) this.#entryWidget = null;
		};
	}

	getTargetWindows(): any[] {
		return [...this.#windows];
	}
}

export const greeterController = new GreeterController();
