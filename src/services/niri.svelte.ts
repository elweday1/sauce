/**
 * Real-time Niri Wayland compositor service over direct `$NIRI_SOCKET` Unix domain socket IPC:
 * - Zero `niri msg` subprocess forks: native `Gio.SocketClient` JSON-line requests & persistent `EventStream`
 * - Tracks workspaces, windows, focused window, outputs, overview, keyboard layouts, and live fullscreen state
 * - Resolves real `.desktop` app icons & display names via `Gio.DesktopAppInfo` + `Gtk.IconTheme`
 * - Automatic reconnect on stream EOF and clean `refresh()` hook for suspend/resume & monitor hotplug
 */

import { execAsync, getGI } from 'svelte-gjs';
import { osd } from './osd.svelte.ts';

export interface NiriWorkspace {
	id: number;
	idx: number;
	name: string | null;
	output: string | null;
	is_urgent: boolean;
	is_active: boolean;
	is_focused: boolean;
	active_window_id: number | null;
}

export interface NiriWindowLayout {
	pos_in_scrolling_layout?: [number, number] | null;
	tile_size?: [number, number];
	window_size?: [number, number];
}

export interface NiriWindow {
	id: number;
	title: string;
	app_id: string;
	pid?: number;
	workspace_id: number | null;
	is_focused: boolean;
	is_floating: boolean;
	is_urgent: boolean;
	layout?: NiriWindowLayout;
	focus_timestamp?: { secs: number; nanos: number } | null;
}

export interface NiriOutputLogical {
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	transform: string;
}

export interface NiriOutputInfo {
	name: string;
	make?: string;
	model?: string;
	logical?: NiriOutputLogical | null;
}

export interface AppInfoResolved {
	displayName: string;
	iconName: string | null;
	desktopId: string | null;
}

export interface NiriState {
	workspaces: NiriWorkspace[];
	windows: NiriWindow[];
	focusedWindow: NiriWindow | null;
	overviewOpen: boolean;
	keyboardLayouts: string[];
	currentLayoutIdx: number;
}

function shortLayoutCode(name: string): string {
	if (!name) return '';
	const low = name.toLowerCase();
	if (low.includes('arabic')) return 'AR';
	if (low.includes('english')) return 'EN';
	if (low.includes('french')) return 'FR';
	if (low.includes('german')) return 'DE';
	if (low.includes('spanish')) return 'ES';
	if (low.includes('russian')) return 'RU';
	if (low.includes('japanese')) return 'JP';
	if (low.includes('korean')) return 'KR';
	if (low.includes('chinese')) return 'ZH';
	return name.slice(0, 2).toUpperCase();
}

const appInfoCache = new Map<string, AppInfoResolved>();
let cachedAllApps: any[] | null = null;

/**
 * Resolves a Wayland `app_id` to a human-readable app name and verified GTK IconTheme icon name.
 */
export function resolveAppInfo(appId: string | null | undefined): AppInfoResolved {
	if (!appId) return { displayName: '', iconName: null, desktopId: null };
	const cached = appInfoCache.get(appId);
	if (cached) return cached;

	const Gio = getGI('Gio', '2.0');
	const GioUnix = getGI('GioUnix', '2.0');
	const DesktopAppInfo = GioUnix?.DesktopAppInfo ?? Gio?.DesktopAppInfo;
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const theme = Gtk && Gdk ? Gtk.IconTheme.get_for_display(Gdk.Display.get_default()) : null;

	const hasThemeIcon = (name: string | null | undefined): string | null => {
		if (!name || !theme) return null;
		return theme.has_icon(name) ? name : null;
	};

	let displayName = appId.split('.').pop() ?? appId;
	displayName = displayName.charAt(0).toUpperCase() + displayName.slice(1);
	let iconName: string | null = null;
	let desktopId: string | null = null;

	if (DesktopAppInfo) {
		const candidates = [
			`${appId}.desktop`,
			`${appId.toLowerCase()}.desktop`,
			`${appId.split('.').pop()?.toLowerCase()}.desktop`
		];
		let info: any = null;
		for (const cid of candidates) {
			try {
				info = DesktopAppInfo.new(cid);
				if (info) break;
			} catch {
				// try next
			}
		}
		if (!info && typeof Gio.AppInfo?.get_all === 'function') {
			const lower = appId.toLowerCase();
			try {
				if (cachedAllApps === null) {
					cachedAllApps = Gio.AppInfo.get_all() ?? [];
				}
				for (const item of cachedAllApps ?? []) {
					const id = (item.get_id?.() ?? '').toLowerCase();
					const wm = (item.get_startup_wm_class?.() ?? '').toLowerCase();
					if (id === `${lower}.desktop` || id.includes(lower) || (wm && wm === lower)) {
						info = item;
						break;
					}
				}
			} catch {
				// ignore
			}
		}

		if (info) {
			desktopId = info.get_id?.() ?? null;
			displayName = info.get_display_name?.() || info.get_name?.() || displayName;
			const gicon = info.get_icon?.();
			const iconStr = gicon?.to_string?.() ?? '';
			if (iconStr) {
				iconName = hasThemeIcon(iconStr) ?? (iconStr.startsWith('/') ? iconStr : null);
			}
		}
	}

	if (!iconName) {
		iconName =
			hasThemeIcon(appId) ??
			hasThemeIcon(appId.toLowerCase()) ??
			hasThemeIcon(appId.split('.').pop()?.toLowerCase());
	}

	const resolved = { displayName, iconName, desktopId };
	appInfoCache.set(appId, resolved);
	return resolved;
}

function sortWorkspaces(list: NiriWorkspace[]): NiriWorkspace[] {
	return [...list].sort((a, b) => a.idx - b.idx);
}

function applyNiriEvent(line: string, prev: NiriState): NiriState {
	let ev: Record<string, any>;
	try {
		ev = JSON.parse(line);
	} catch {
		return prev;
	}

	if (ev.WorkspacesChanged?.workspaces) {
		return {
			...prev,
			workspaces: sortWorkspaces(ev.WorkspacesChanged.workspaces)
		};
	}

	if (ev.WorkspaceActivated) {
		const { id, focused } = ev.WorkspaceActivated;
		const target = prev.workspaces.find((w) => w.id === id);
		return {
			...prev,
			workspaces: prev.workspaces.map((ws) => ({
				...ws,
				is_active:
					ws.id === id
						? true
						: target && ws.output === target.output
							? false
							: ws.is_active,
				is_focused: focused ? ws.id === id : ws.is_focused
			}))
		};
	}

	if (ev.WorkspaceUrgencyChanged) {
		const { id, urgent } = ev.WorkspaceUrgencyChanged;
		return {
			...prev,
			workspaces: prev.workspaces.map((ws) => (ws.id === id ? { ...ws, is_urgent: urgent } : ws))
		};
	}

	if (ev.WindowsChanged?.windows) {
		const windows: NiriWindow[] = ev.WindowsChanged.windows;
		const focusedWindow = windows.find((w) => w.is_focused) ?? null;
		return { ...prev, windows, focusedWindow };
	}

	if (ev.WindowOpenedOrChanged?.window) {
		const win: NiriWindow = ev.WindowOpenedOrChanged.window;
		const exists = prev.windows.some((w) => w.id === win.id);
		const windows = exists
			? prev.windows.map((w) =>
					w.id === win.id ? win : win.is_focused ? { ...w, is_focused: false } : w
				)
			: [...prev.windows.map((w) => (win.is_focused ? { ...w, is_focused: false } : w)), win];
		const focusedWindow = win.is_focused
			? win
			: (windows.find((w) => w.is_focused) ?? prev.focusedWindow);
		return { ...prev, windows, focusedWindow };
	}

	if (ev.WindowClosed) {
		const { id } = ev.WindowClosed;
		const windows = prev.windows.filter((w) => w.id !== id);
		const focusedWindow =
			prev.focusedWindow?.id === id
				? (windows.find((w) => w.is_focused) ?? null)
				: prev.focusedWindow;
		return { ...prev, windows, focusedWindow };
	}

	if (ev.WindowFocusChanged) {
		const { id } = ev.WindowFocusChanged;
		const windows = prev.windows.map((w) => ({ ...w, is_focused: w.id === id }));
		const focusedWindow = id != null ? (windows.find((w) => w.id === id) ?? null) : null;
		return { ...prev, windows, focusedWindow };
	}

	if (ev.WindowLayoutsChanged?.changes) {
		const changeMap = new Map<number, NiriWindowLayout>();
		for (const [winId, layout] of ev.WindowLayoutsChanged.changes) {
			changeMap.set(Number(winId), layout);
		}
		if (changeMap.size > 0) {
			const windows = prev.windows.map((w) =>
				changeMap.has(w.id) ? { ...w, layout: changeMap.get(w.id) } : w
			);
			const focusedWindow =
				prev.focusedWindow && changeMap.has(prev.focusedWindow.id)
					? { ...prev.focusedWindow, layout: changeMap.get(prev.focusedWindow.id) }
					: prev.focusedWindow;
			return { ...prev, windows, focusedWindow };
		}
	}

	if (ev.OverviewOpenedOrClosed) {
		return { ...prev, overviewOpen: Boolean(ev.OverviewOpenedOrClosed.is_open) };
	}

	if (ev.KeyboardLayoutsChanged?.keyboard_layouts) {
		const kl = ev.KeyboardLayoutsChanged.keyboard_layouts;
		return {
			...prev,
			keyboardLayouts: Array.isArray(kl.names) ? kl.names : prev.keyboardLayouts,
			currentLayoutIdx: typeof kl.current_idx === 'number' ? kl.current_idx : prev.currentLayoutIdx
		};
	}

	if (ev.KeyboardLayoutSwitched) {
		return {
			...prev,
			currentLayoutIdx: Number(ev.KeyboardLayoutSwitched.idx ?? 0)
		};
	}

	return prev;
}

const initialState: NiriState = {
	workspaces: [],
	windows: [],
	focusedWindow: null,
	overviewOpen: false,
	keyboardLayouts: [],
	currentLayoutIdx: 0
};

export function formatLayoutShortCode(name: string): string {
	const low = (name || '').trim().toLowerCase();
	if (!low) return 'US';
	if (low.includes('arabic') || low.startsWith('ar')) return 'AR';
	if (low.includes('english') || low.includes('us')) return 'EN';
	if (low.includes('french') || low.startsWith('fr')) return 'FR';
	if (low.includes('german') || low.startsWith('de')) return 'DE';
	if (low.includes('spanish') || low.startsWith('es')) return 'ES';
	if (low.includes('russian') || low.startsWith('ru')) return 'RU';
	if (low.includes('japanese') || low.startsWith('jp')) return 'JP';
	if (low.includes('korean') || low.startsWith('kr')) return 'KR';
	if (low.includes('turkish') || low.startsWith('tr')) return 'TR';
	return low.slice(0, 2).toUpperCase();
}

export type CompositorBackend = 'niri' | 'hyprland' | 'sway' | 'generic';

function getNiriSocketPath(): string | null {
	const GLib = getGI('GLib', '2.0');
	const sock = GLib?.getenv?.('NIRI_SOCKET');
	return sock && String(sock).trim() ? String(sock).trim() : null;
}

function detectCompositor(): CompositorBackend {
	const GLib = getGI('GLib', '2.0');
	if (getNiriSocketPath()) return 'niri';
	if (GLib?.getenv?.('HYPRLAND_INSTANCE_SIGNATURE')) return 'hyprland';
	if (GLib?.getenv?.('SWAYSOCK')) return 'sway';
	if (GLib?.find_program_in_path?.('niri')) return 'niri';
	return 'generic';
}

/**
 * Sends a single JSON-line IPC request directly over `$NIRI_SOCKET` (~0.2ms, zero process fork).
 */
export function sendNiriSocketRequest(payload: unknown): Promise<any> {
	return new Promise((resolve, reject) => {
		const sockPath = getNiriSocketPath();
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!sockPath || !Gio?.SocketClient || !Gio?.UnixSocketAddress) {
			reject(new Error('NIRI_SOCKET unavailable'));
			return;
		}
		try {
			const client = new Gio.SocketClient();
			const addr = Gio.UnixSocketAddress.new(sockPath);
			client.connect_async(addr, null, (_c: any, res: any) => {
				let conn: any = null;
				try {
					conn = client.connect_finish(res);
					const out = conn.get_output_stream();
					out.write_all(JSON.stringify(payload) + '\n', null);
					out.flush(null);
					const din = new Gio.DataInputStream({ base_stream: conn.get_input_stream() });
					din.read_line_async(GLib?.PRIORITY_DEFAULT ?? 0, null, (_s: any, lineRes: any) => {
						try {
							const [bytes] = din.read_line_finish_utf8(lineRes);
							try {
								conn.close(null);
							} catch {
								// ignore
							}
							if (!bytes) {
								reject(new Error('Empty Niri IPC reply'));
								return;
							}
							const parsed = JSON.parse(bytes);
							if (parsed?.Err !== undefined) {
								reject(new Error(String(parsed.Err)));
							} else {
								resolve(parsed?.Ok ?? parsed);
							}
						} catch (err) {
							try {
								conn?.close?.(null);
							} catch {
								// ignore
							}
							reject(err);
						}
					});
				} catch (err) {
					try {
						conn?.close?.(null);
					} catch {
						// ignore
					}
					reject(err);
				}
			});
		} catch (err) {
			reject(err);
		}
	});
}

export class NiriService {
	readonly backend: CompositorBackend = detectCompositor();
	#liveState = $state<NiriState>({ ...initialState });
	#outputs = $state<Record<string, NiriOutputInfo>>({});
	#snapshotFocusedOutput = $state<string>('');
	#streamConn: any = null;
	#streamCancellable: any = null;
	#reconnectTimer: ReturnType<typeof setTimeout> | null = null;
	#disposed = false;

	constructor() {
		if (this.backend !== 'niri') return;
		this.refresh();
		this.#connectEventStream();
	}

	#connectEventStream(): void {
		if (this.#disposed || this.backend !== 'niri') return;
		const sockPath = getNiriSocketPath();
		const Gio = getGI('Gio', '2.0');
		const GLib = getGI('GLib', '2.0');
		if (!sockPath || !Gio?.SocketClient || !Gio?.UnixSocketAddress) return;

		this.#closeEventStream();
		const cancellable = new Gio.Cancellable();
		this.#streamCancellable = cancellable;

		try {
			const client = new Gio.SocketClient();
			const addr = Gio.UnixSocketAddress.new(sockPath);
			client.connect_async(addr, cancellable, (_c: any, res: any) => {
				if (this.#disposed || cancellable.is_cancelled()) return;
				try {
					const conn = client.connect_finish(res);
					this.#streamConn = conn;
					const out = conn.get_output_stream();
					out.write_all('"EventStream"\n', null);
					out.flush(null);
					const din = new Gio.DataInputStream({ base_stream: conn.get_input_stream() });
					let gotHandshake = false;

					const readNext = () => {
						if (this.#disposed || cancellable.is_cancelled()) return;
						din.read_line_async(GLib?.PRIORITY_DEFAULT ?? 0, cancellable, (_s: any, lineRes: any) => {
							if (this.#disposed || cancellable.is_cancelled()) return;
							try {
								const [line] = din.read_line_finish_utf8(lineRes);
								if (line === null || line === undefined) {
									this.#scheduleStreamReconnect();
									return;
								}
								if (!gotHandshake) {
									gotHandshake = true;
									if (line.includes('"Handled"')) {
										readNext();
										return;
									}
								}
								const prevLayoutIdx = this.#liveState.currentLayoutIdx;
								const nextState = applyNiriEvent(line, this.#liveState);
								this.#liveState = nextState;
								if (
									nextState.keyboardLayouts.length > 1 &&
									nextState.currentLayoutIdx !== prevLayoutIdx &&
									line.includes('KeyboardLayoutSwitched')
								) {
									const full = nextState.keyboardLayouts[nextState.currentLayoutIdx] ?? '';
									const code = formatLayoutShortCode(full);
									osd.showKeyboardLayout(code, full);
								}
								readNext();
							} catch {
								this.#scheduleStreamReconnect();
							}
						});
					};
					readNext();
				} catch {
					this.#scheduleStreamReconnect();
				}
			});
		} catch {
			this.#scheduleStreamReconnect();
		}
	}

	#closeEventStream(): void {
		if (this.#reconnectTimer !== null) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = null;
		}
		try {
			this.#streamCancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#streamCancellable = null;
		try {
			this.#streamConn?.close?.(null);
		} catch {
			// ignore
		}
		this.#streamConn = null;
	}

	#scheduleStreamReconnect(): void {
		if (this.#disposed || this.#reconnectTimer !== null) return;
		this.#closeEventStream();
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = null;
			this.refresh();
			this.#connectEventStream();
		}, 1200);
	}

	/** Refreshes full compositor snapshot (workspaces, windows, focused window, outputs, layouts). */
	refresh(): void {
		if (this.backend !== 'niri') return;
		Promise.all([
			sendNiriSocketRequest('Workspaces').catch(() => null),
			sendNiriSocketRequest('Windows').catch(() => null),
			sendNiriSocketRequest('FocusedWindow').catch(() => null),
			sendNiriSocketRequest('KeyboardLayouts').catch(() => null),
			sendNiriSocketRequest('FocusedOutput').catch(() => null),
			sendNiriSocketRequest('Outputs').catch(() => null)
		]).then(([wsRes, winsRes, fwRes, klRes, outRes, outputsRes]) => {
			let next = this.#liveState;
			if (Array.isArray(wsRes?.Workspaces)) {
				next = { ...next, workspaces: sortWorkspaces(wsRes.Workspaces) };
			}
			if (Array.isArray(winsRes?.Windows)) {
				next = { ...next, windows: winsRes.Windows };
			}
			if (fwRes && 'FocusedWindow' in fwRes) {
				next = { ...next, focusedWindow: fwRes.FocusedWindow ?? null };
			}
			if (Array.isArray(klRes?.KeyboardLayouts?.names)) {
				next = {
					...next,
					keyboardLayouts: klRes.KeyboardLayouts.names,
					currentLayoutIdx: Number(klRes.KeyboardLayouts.current_idx ?? 0)
				};
			}
			this.#liveState = next;
			if (typeof outRes?.FocusedOutput?.name === 'string') {
				this.#snapshotFocusedOutput = outRes.FocusedOutput.name;
			}
			if (outputsRes?.Outputs && typeof outputsRes.Outputs === 'object') {
				this.#outputs = outputsRes.Outputs;
			}
		});
	}

	/** Sends a Niri Action directly over `$NIRI_SOCKET` with CLI fallback only if needed. */
	#action(actionPayload: Record<string, unknown>, fallbackCliArgs?: string[]): Promise<void> {
		if (this.backend !== 'niri') return Promise.resolve();
		return sendNiriSocketRequest({ Action: actionPayload })
			.then(() => {})
			.catch(() => {
				if (fallbackCliArgs) {
					return execAsync(['niri', 'msg', 'action', ...fallbackCliArgs])
						.then(() => {})
						.catch(() => {});
				}
			});
	}

	get workspaces(): NiriWorkspace[] {
		return this.#liveState.workspaces;
	}

	get windows(): NiriWindow[] {
		return this.#liveState.windows;
	}

	get focusedWindow(): NiriWindow | null {
		return this.#liveState.focusedWindow;
	}

	get outputs(): Record<string, NiriOutputInfo> {
		return this.#outputs;
	}

	get focusedOutput(): string {
		const focusedWs = this.workspaces.find((w) => w.is_focused) ?? this.workspaces.find((w) => w.is_active);
		return focusedWs?.output ?? this.#snapshotFocusedOutput;
	}

	/**
	 * True when the focused non-floating window occupies the full logical dimensions of its output
	 * (including the top bar exclusive zone -> native Wayland fullscreen).
	 */
	get isFullscreen(): boolean {
		const fw = this.focusedWindow;
		if (!fw || fw.is_floating) return false;
		const sz = fw.layout?.window_size ?? fw.layout?.tile_size;
		if (!sz || sz.length < 2) return false;
		const ws = this.workspaces.find((w) => w.id === fw.workspace_id);
		const outName = ws?.output ?? this.focusedOutput;
		const logical = outName ? this.#outputs[outName]?.logical : null;
		if (!logical) return false;
		return sz[0] >= logical.width - 2 && sz[1] >= logical.height - 2;
	}

	get overviewOpen(): boolean {
		return this.#liveState.overviewOpen;
	}

	get keyboardLayouts(): string[] {
		return this.#liveState.keyboardLayouts;
	}

	get currentLayoutIdx(): number {
		return this.#liveState.currentLayoutIdx;
	}

	get currentLayoutName(): string {
		const list = this.keyboardLayouts;
		return list[this.currentLayoutIdx] ?? list[0] ?? '';
	}

	get currentLayoutShort(): string {
		return shortLayoutCode(this.currentLayoutName);
	}

	workspacesForOutput(connector?: string | null): NiriWorkspace[] {
		if (!connector) return this.workspaces;
		const matched = this.workspaces.filter((w) => w.output === connector);
		return matched.length > 0 ? matched : this.workspaces;
	}

	switchKeyboardLayout() {
		this.switchLayout('next');
	}

	switchLayout(target: 'next' | 'prev' | number = 'next') {
		if (this.backend === 'niri') {
			if (typeof target === 'number') {
				void this.#action({ SwitchLayout: { layout: { Index: target } } }, ['switch-layout', String(target)]);
			} else if (target === 'prev') {
				void this.#action({ SwitchLayout: { layout: 'Prev' } }, ['switch-layout', 'prev']);
			} else {
				void this.#action({ SwitchLayout: { layout: 'Next' } }, ['switch-layout', 'next']);
			}
		} else if (this.backend === 'hyprland') {
			execAsync(['hyprctl', 'switchxkblayout', 'all', String(target)]).catch(() => {});
		}
	}

	powerOffMonitors() {
		if (this.backend === 'niri') {
			void this.#action({ PowerOffMonitors: {} }, ['power-off-monitors']);
		} else if (this.backend === 'hyprland') {
			execAsync(['hyprctl', 'dispatch', 'dpms', 'off']).catch(() => {});
		} else if (this.backend === 'sway') {
			execAsync(['swaymsg', 'output', '*', 'dpms', 'off']).catch(() => {});
		}
	}

	powerOnMonitors() {
		if (this.backend === 'niri') {
			void this.#action({ PowerOnMonitors: {} }, ['power-on-monitors']);
		} else if (this.backend === 'hyprland') {
			execAsync(['hyprctl', 'dispatch', 'dpms', 'on']).catch(() => {});
		} else if (this.backend === 'sway') {
			execAsync(['swaymsg', 'output', '*', 'dpms', 'on']).catch(() => {});
		}
	}

	doScreenTransition() {
		if (this.backend === 'niri') {
			void this.#action({ DoScreenTransition: { delay_ms: null } }, ['do-screen-transition']);
		}
	}

	focusWorkspace(idx: number) {
		if (this.backend === 'niri') {
			void this.#action(
				{ FocusWorkspace: { reference: { Index: idx } } },
				['focus-workspace', String(idx)]
			);
		} else if (this.backend === 'hyprland') {
			execAsync(['hyprctl', 'dispatch', 'workspace', String(idx)]).catch(() => {});
		} else if (this.backend === 'sway') {
			execAsync(['swaymsg', 'workspace', 'number', String(idx)]).catch(() => {});
		}
	}

	focusWorkspaceDelta(delta: number) {
		if (this.backend === 'niri') {
			if (delta > 0) void this.#action({ FocusWorkspaceDown: {} }, ['focus-workspace-down']);
			else void this.#action({ FocusWorkspaceUp: {} }, ['focus-workspace-up']);
		}
	}

	toggleOverview() {
		if (this.backend === 'niri') {
			void this.#action({ ToggleOverview: {} }, ['toggle-overview']);
		}
	}

	focusWindow(id: number) {
		if (this.backend === 'niri') {
			void this.#action({ FocusWindow: { id } }, ['focus-window', '--id', String(id)]);
		}
	}

	closeWindowById(id: number) {
		if (this.backend === 'niri') {
			void this.#action({ CloseWindow: { id } }, ['close-window', '--id', String(id)]);
		}
	}

	#runFocusedAction(
		actionPayload: Record<string, unknown>,
		fallbackCliAction: string,
		windowId?: number
	) {
		if (this.backend !== 'niri') return;
		if (windowId !== undefined && this.focusedWindow?.id !== windowId) {
			void this.#action({ FocusWindow: { id: windowId } }, ['focus-window', '--id', String(windowId)])
				.then(() => this.#action(actionPayload, [fallbackCliAction]));
		} else {
			void this.#action(actionPayload, [fallbackCliAction]);
		}
	}

	centerColumn(windowId?: number) {
		this.#runFocusedAction({ CenterColumn: {} }, 'center-column', windowId);
	}

	centerWindow(windowId?: number) {
		if (this.backend !== 'niri') return;
		const args = windowId !== undefined ? ['center-window', '--id', String(windowId)] : ['center-window'];
		void this.#action({ CenterWindow: { id: windowId ?? null } }, args);
	}

	centerVisibleColumns() {
		if (this.backend === 'niri') {
			void this.#action({ CenterVisibleColumns: {} }, ['center-visible-columns']);
		}
	}

	closeFocusedWindow() {
		if (this.backend === 'niri') {
			void this.#action({ CloseWindow: { id: null } }, ['close-window']);
		}
	}

	closeWindows(ids: readonly number[]) {
		if (this.backend !== 'niri') return;
		for (const id of ids) {
			void this.#action({ CloseWindow: { id } }, ['close-window', '--id', String(id)]);
		}
	}

	toggleFloating(windowId?: number) {
		if (this.backend !== 'niri') return;
		const args = windowId !== undefined
			? ['toggle-window-floating', '--id', String(windowId)]
			: ['toggle-window-floating'];
		void this.#action({ ToggleWindowFloating: { id: windowId ?? null } }, args);
	}

	toggleFullscreen(windowId?: number) {
		if (this.backend !== 'niri') return;
		const args = windowId !== undefined
			? ['fullscreen-window', '--id', String(windowId)]
			: ['fullscreen-window'];
		void this.#action({ FullscreenWindow: { id: windowId ?? null } }, args);
	}

	toggleWindowedFullscreen(windowId?: number) {
		if (this.backend !== 'niri') return;
		const args = windowId !== undefined
			? ['toggle-windowed-fullscreen', '--id', String(windowId)]
			: ['toggle-windowed-fullscreen'];
		void this.#action({ ToggleWindowedFullscreen: { id: windowId ?? null } }, args);
	}

	maximizeColumn(windowId?: number) {
		this.#runFocusedAction({ MaximizeColumn: {} }, 'maximize-column', windowId);
	}

	expandColumnToAvailableWidth(windowId?: number) {
		this.#runFocusedAction({ ExpandColumnToAvailableWidth: {} }, 'expand-column-to-available-width', windowId);
	}

	switchPresetColumnWidth(windowId?: number) {
		this.#runFocusedAction({ SwitchPresetColumnWidth: {} }, 'switch-preset-column-width', windowId);
	}

	toggleColumnTabbedDisplay(windowId?: number) {
		this.#runFocusedAction({ ToggleColumnTabbedDisplay: {} }, 'toggle-column-tabbed-display', windowId);
	}

	consumeOrExpelWindowLeft(windowId?: number) {
		this.#runFocusedAction({ ConsumeOrExpelWindowLeft: { id: null } }, 'consume-or-expel-window-left', windowId);
	}

	consumeOrExpelWindowRight(windowId?: number) {
		this.#runFocusedAction({ ConsumeOrExpelWindowRight: { id: null } }, 'consume-or-expel-window-right', windowId);
	}

	moveWindowToWorkspace(idx: number, windowId?: number, followFocus = false) {
		if (this.backend !== 'niri') return;
		const args =
			windowId !== undefined
				? ['move-window-to-workspace', '--window-id', String(windowId), '--focus', followFocus ? 'true' : 'false', String(idx)]
				: ['move-window-to-workspace', String(idx)];
		void this.#action(
			{
				MoveWindowToWorkspace: {
					window_id: windowId ?? null,
					reference: { Index: idx },
					focus: followFocus
				}
			},
			args
		);
	}

	moveWindowsToWorkspace(windowIds: readonly number[], idx: number) {
		if (this.backend !== 'niri') return;
		for (const id of windowIds) {
			this.moveWindowToWorkspace(idx, id, false);
		}
	}

	moveWorkspaceUp(idx?: number) {
		if (this.backend !== 'niri') return;
		if (idx !== undefined) {
			void this.#action({ FocusWorkspace: { reference: { Index: idx } } }, ['focus-workspace', String(idx)])
				.then(() => this.#action({ MoveWorkspaceUp: {} }, ['move-workspace-up']));
		} else {
			void this.#action({ MoveWorkspaceUp: {} }, ['move-workspace-up']);
		}
	}

	moveWorkspaceDown(idx?: number) {
		if (this.backend !== 'niri') return;
		if (idx !== undefined) {
			void this.#action({ FocusWorkspace: { reference: { Index: idx } } }, ['focus-workspace', String(idx)])
				.then(() => this.#action({ MoveWorkspaceDown: {} }, ['move-workspace-down']));
		} else {
			void this.#action({ MoveWorkspaceDown: {} }, ['move-workspace-down']);
		}
	}

	setDynamicCastWindow(windowId?: number) {
		if (this.backend !== 'niri') return;
		const args = windowId !== undefined
			? ['set-dynamic-cast-window', '--id', String(windowId)]
			: ['set-dynamic-cast-window'];
		void this.#action({ SetDynamicCastWindow: { id: windowId ?? null } }, args);
	}

	clearDynamicCastTarget() {
		if (this.backend === 'niri') {
			void this.#action({ ClearDynamicCastTarget: {} }, ['clear-dynamic-cast-target']);
		}
	}

	focusWindowPrevious() {
		if (this.backend === 'niri') {
			void this.#action({ FocusWindowPrevious: {} }, ['focus-window-previous']);
		}
	}

	switchFocusBetweenFloatingAndTiling() {
		if (this.backend === 'niri') {
			void this.#action(
				{ SwitchFocusBetweenFloatingAndTiling: {} },
				['switch-focus-between-floating-and-tiling']
			);
		}
	}

	showHotkeyOverlay() {
		if (this.backend === 'niri') {
			void this.#action({ ShowHotkeyOverlay: {} }, ['show-hotkey-overlay']);
		}
	}

	reloadConfig() {
		if (this.backend === 'niri') {
			void this.#action({ LoadConfigFile: {} }, ['load-config-file']);
		}
	}

	screenshotWindow() {
		if (this.backend === 'niri') {
			void this.#action({ ScreenshotWindow: { id: null, write_to_disk: true } }, ['screenshot-window']);
		}
	}

	screenshotScreen() {
		if (this.backend === 'niri') {
			void this.#action(
				{ ScreenshotScreen: { write_to_disk: true, show_pointer: true } },
				['screenshot-screen']
			);
		}
	}

	launchApp(appId: string) {
		if (!appId) return;
		const info = resolveAppInfo(appId);
		const Gio = getGI('Gio', '2.0');
		const GioUnix = getGI('GioUnix', '2.0');
		const DesktopAppInfo = GioUnix?.DesktopAppInfo ?? Gio?.DesktopAppInfo;
		if (DesktopAppInfo && info.desktopId) {
			try {
				const appInfo = DesktopAppInfo.new(info.desktopId);
				if (appInfo?.launch?.([], null)) return;
			} catch {
				// fallback below
			}
		}
		execAsync(['gtk-launch', info.desktopId ?? appId]).catch(() => {
			execAsync([appId]).catch(() => {});
		});
	}

	toggleLauncher() {
		execAsync(['vicinae', 'toggle']).catch(() => {});
	}
}

export const niri = new NiriService();
