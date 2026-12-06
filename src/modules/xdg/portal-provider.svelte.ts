/**
 * XDG Desktop Portal, System Appearance/A11y Sync & Background Apps Provider (`xdg-portal`).
 *
 * Implements {@link PortalContract}:
 * - Zero-fork system appearance & accessibility sync via `Gio.Settings` directly on
 *   `org.gnome.desktop.interface` (`color-scheme`, `accent-color`, `text-scaling-factor`,
 *   `enable-animations`) and `org.gnome.desktop.a11y.interface` (`high-contrast`,
 *   `reduced-transparency`), so `xdg-desktop-portal-gtk` immediately broadcasts updates to
 *   GTK4, Qt6, Flatpak, Firefox, and Electron apps.
 * - Observes incoming `org.freedesktop.portal.Settings` `SettingChanged` signals so external
 *   portal changes stay synchronized in real time.
 * - GNOME 48 Background Apps Monitor via `org.freedesktop.background.Monitor` (`BackgroundApps`
 *   on `/org/freedesktop/portal/desktop`) with `killBackgroundApp()` via systemd user scope
 *   stop / Flatpak termination.
 * - Async `org.freedesktop.portal.Screenshot.PickColor` with race-free `Request.Response`
 *   subscription and fallback to optional `'compositor'` provider `colorPicker`.
 * - ZERO import-time or constructor side effects; every signal & proxy releases in `stop()`.
 */

import type { CompositorContract } from './portal-deps.types.ts';
import type { BackgroundApp, PortalColorScheme, PortalContract } from './types.ts';
import {
	call,
	createDbusClient,
	hasDbusBus,
	packVariant,
	subscribeDbusSignal,
	t,
	unpackVariant,
	watchDbusName,
	type DbusClient
} from '#sys/dbus';
import { apps, settings } from '#sys/desktop';
import { exec, which } from '#sys/process';
import type { ModuleBehavior, ModuleContext } from '#host';

const PORTAL_BUS_NAME = 'org.freedesktop.portal.Desktop';
const PORTAL_OBJECT_PATH = '/org/freedesktop/portal/desktop';
const PORTAL_SETTINGS_IFACE = 'org.freedesktop.portal.Settings';
const PORTAL_BG_MONITOR_IFACE = 'org.freedesktop.background.Monitor';
const PORTAL_SCREENSHOT_IFACE = 'org.freedesktop.portal.Screenshot';
const PORTAL_REQUEST_IFACE = 'org.freedesktop.portal.Request';

const GNOME_INTERFACE_SCHEMA = 'org.gnome.desktop.interface';
const GNOME_A11Y_SCHEMA = 'org.gnome.desktop.a11y.interface';

/** Canonical GNOME 47+ / Libadwaita named accent colors -> sRGB hex. */
const GNOME_ACCENT_HEX: Record<string, string> = {
	blue: '#3584e4',
	teal: '#2190a4',
	green: '#3a944a',
	yellow: '#c88800',
	orange: '#ed5b00',
	red: '#e62d42',
	pink: '#d56199',
	purple: '#9141ac',
	slate: '#6f8396'
};

function normalizeHexColor(raw: string | null | undefined): string | null {
	if (!raw) return null;
	const trimmed = raw.trim().toLowerCase();
	if (trimmed in GNOME_ACCENT_HEX) {
		return GNOME_ACCENT_HEX[trimmed];
	}
	const m3 = trimmed.match(/^#?([0-9a-f]{3})$/);
	if (m3) {
		const [r, g, b] = m3[1].split('');
		return `#${r}${r}${g}${g}${b}${b}`;
	}
	const m6 = trimmed.match(/^#?([0-9a-f]{6})$/);
	if (m6) {
		return `#${m6[1]}`;
	}
	return null;
}

function rgbFloatsToHex(r: number, g: number, b: number): string | null {
	// Per org.freedesktop.portal.Settings spec: out-of-range RGB values represent an unset color
	if (
		![r, g, b].every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1)
	) {
		return null;
	}
	const toByte = (v: number) =>
		Math.max(0, Math.min(255, Math.round(v * 255)))
			.toString(16)
			.padStart(2, '0');
	return `#${toByte(r)}${toByte(g)}${toByte(b)}`;
}

function hexToRgbBytes(hex: string): [number, number, number] {
	const clean = hex.replace(/^#/, '');
	return [
		parseInt(clean.slice(0, 2), 16),
		parseInt(clean.slice(2, 4), 16),
		parseInt(clean.slice(4, 6), 16)
	];
}

function nearestGnomeAccentName(hex: string): string {
	const [r, g, b] = hexToRgbBytes(hex);
	let bestName = 'blue';
	let bestDist = Infinity;
	for (const [name, presetHex] of Object.entries(GNOME_ACCENT_HEX)) {
		const [pr, pg, pb] = hexToRgbBytes(presetHex);
		const dist = (r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2;
		if (dist < bestDist) {
			bestDist = dist;
			bestName = name;
		}
	}
	return bestName;
}

function parseColorScheme(raw: unknown): PortalColorScheme {
	if (typeof raw === 'number') {
		if (raw === 1) return 'prefer-dark';
		if (raw === 2) return 'prefer-light';
		return 'default';
	}
	const s = String(raw ?? '').trim().toLowerCase();
	if (s === 'prefer-dark' || s === 'dark') return 'prefer-dark';
	if (s === 'prefer-light' || s === 'light') return 'prefer-light';
	return 'default';
}

function resolveAppDisplayName(appId: string, providedName?: unknown): string {
	if (typeof providedName === 'string' && providedName.trim()) {
		return providedName.trim();
	}
	try {
		const info = apps.find(`${appId}.desktop`) ?? apps.find(appId);
		if (info?.name?.trim()) {
			return info.name.trim();
		}
	} catch {
		// fall back to last reverse-DNS segment
	}
	const parts = appId.split('.');
	return parts[parts.length - 1] || appId;
}

function parseBackgroundAppsList(raw: unknown): BackgroundApp[] {
	const out: BackgroundApp[] = [];
	const seen = new Set<string>();

	const pushEntry = (appIdRaw: unknown, dict: Record<string, any>) => {
		const appId = String(appIdRaw ?? '').trim();
		if (!appId) return;
		const instance = String(dict.instance ?? '').trim();
		const dedupKey = `${appId}::${instance}`;
		if (seen.has(dedupKey)) return;
		seen.add(dedupKey);

		const message =
			typeof dict.message === 'string' && dict.message.trim()
				? dict.message.trim()
				: undefined;
		out.push({
			appId,
			name: resolveAppDisplayName(appId, dict.name),
			instance,
			message
		});
	};

	if (Array.isArray(raw)) {
		for (const item of raw) {
			if (!item || typeof item !== 'object') continue;
			const dict = item as Record<string, any>;
			pushEntry(dict.app_id ?? dict.appId, dict);
		}
	} else if (raw && typeof raw === 'object') {
		// Support `a{sa{sv}}` map keyed by app_id as well as `aa{sv}`
		for (const [appIdKey, val] of Object.entries(raw as Record<string, any>)) {
			const dict = val && typeof val === 'object' ? (val as Record<string, any>) : {};
			pushEntry(dict.app_id ?? dict.appId ?? appIdKey, dict);
		}
	}

	out.sort((a, b) => a.name.localeCompare(b.name));
	return out;
}

function systemdEscapeSegment(value: string): string {
	return value.replace(/[^A-Za-z0-9:_./]/g, (ch) => {
		const hex = ch.charCodeAt(0).toString(16).padStart(2, '0');
		return `\\x${hex}`;
	});
}

class XdgPortalProvider implements PortalContract {
	readonly id = 'xdg-portal';
	readonly apiVersion = 1 as const;

	colorScheme = $state<PortalColorScheme>('default');
	accentColor = $state<string | null>(null);
	highContrast = $state(false);
	reducedMotion = $state(false);
	reducedTransparency = $state(false);
	textScale = $state(1.0);
	backgroundApps = $state.raw<BackgroundApp[]>([]);

	readonly #ctx: ModuleContext;

	#started = false;
	#runSeq = 0;
	#abortController: AbortController | null = null;
	#pickSeq = 0;

	#settingsUnsubs: Array<() => void> = [];

	#settingsPortalClient: DbusClient | null = null;
	#bgMonitorClient: DbusClient | null = null;
	#unwatchPortal: (() => void) | null = null;
	#unsubThemeChanged: (() => void) | null = null;
	#activePickCleanups = new Set<() => void>();

	constructor(ctx: ModuleContext) {
		this.#ctx = ctx;
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;
		const seq = ++this.#runSeq;

		this.#abortController = new AbortController();

		this.#bindGioSettings(seq);
		this.#setupPortalWatchers(seq);
		this.#unsubThemeChanged = this.#ctx.on('host:theme-changed', (ev) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if (typeof ev.isLight === 'boolean') {
				const nextScheme: PortalColorScheme = ev.isLight ? 'prefer-light' : 'prefer-dark';
				if (this.colorScheme !== nextScheme) {
					void this.setColorScheme(nextScheme);
				}
			}
			const nextAccent = normalizeHexColor(ev.primary ?? ev.palette?.primary);
			if (nextAccent && this.accentColor !== nextAccent) {
				void this.setAccentColor(nextAccent);
			}
		});
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#runSeq++;

		try {
			this.#abortController?.abort();
		} catch {
			// ignore
		}
		this.#abortController = null;

		for (const cleanup of [...this.#activePickCleanups]) {
			try {
				cleanup();
			} catch {
				// ignore
			}
		}
		this.#activePickCleanups.clear();

		this.#unbindGioSettings();

		this.#unsubThemeChanged?.();
		this.#unsubThemeChanged = null;

		this.#unwatchPortal?.();
		this.#unwatchPortal = null;
		this.#settingsPortalClient?.dispose();
		this.#settingsPortalClient = null;
		this.#bgMonitorClient?.dispose();
		this.#bgMonitorClient = null;
	}

	async setColorScheme(scheme: PortalColorScheme): Promise<void> {
		const next = parseColorScheme(scheme);
		this.colorScheme = next;
		settings.set(GNOME_INTERFACE_SCHEMA, 'color-scheme', next);
		this.#ctx.emit('portal:color-scheme', { colorScheme: next });
	}

	async setAccentColor(color: string | null): Promise<void> {
		const normalized = color === null ? null : normalizeHexColor(color);
		this.accentColor = normalized;

		if (normalized === null) {
			settings.reset?.(GNOME_INTERFACE_SCHEMA, 'accent-color');
		} else {
			// GNOME 47+ `accent-color` is an enum (`blue`, `teal`, ..., `slate`).
			// Map arbitrary CSS hex to the nearest named GNOME accent so portal broadcasts cleanly.
			const named = nearestGnomeAccentName(normalized);
			const wrote = settings.set(GNOME_INTERFACE_SCHEMA, 'accent-color', named);
			if (!wrote) {
				settings.set(GNOME_INTERFACE_SCHEMA, 'accent-color', normalized);
			}
		}
		this.#ctx.emit('portal:accent-color', { accentColor: normalized });
	}

	async setHighContrast(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.highContrast = next;
		settings.set(GNOME_A11Y_SCHEMA, 'high-contrast', next);
		this.#ctx.emit('portal:high-contrast', { highContrast: next });
	}

	async setReducedMotion(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.reducedMotion = next;
		settings.set(GNOME_INTERFACE_SCHEMA, 'enable-animations', !next);
		this.#ctx.emit('portal:reduced-motion', { reducedMotion: next });
	}

	async setReducedTransparency(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.reducedTransparency = next;
		settings.set(GNOME_A11Y_SCHEMA, 'reduced-transparency', next);
		this.#ctx.emit('portal:reduced-transparency', { reducedTransparency: next });
	}

	async setTextScale(scale: number): Promise<void> {
		const clamped = Number.isFinite(scale)
			? Math.max(0.5, Math.min(3.0, Math.round(scale * 100) / 100))
			: 1.0;
		this.textScale = clamped;
		settings.set(GNOME_INTERFACE_SCHEMA, 'text-scaling-factor', clamped);
		this.#ctx.emit('portal:text-scale', { textScale: clamped });
	}

	async killBackgroundApp(appId: string, instance: string): Promise<void> {
		const cleanAppId = appId.trim();
		const cleanInstance = instance.trim();
		if (!cleanAppId) return;

		let stopped = false;

		// 1. Prefer stopping the exact systemd user scope directly over session D-Bus (zero forks!)
		try {
			const units = await call<Array<[string, ...unknown[]]>>(
				{
					bus: 'session',
					name: 'org.freedesktop.systemd1',
					path: '/org/freedesktop/systemd1',
					iface: 'org.freedesktop.systemd1.Manager'
				},
				'ListUnitsByPatterns',
				[['active', 'activating'], ['*.scope', '*.service']],
				[t.array(t.str), t.array(t.str)],
				this.#abortController?.signal
			);

			if (Array.isArray(units)) {
				const escapedApp = systemdEscapeSegment(cleanAppId).toLowerCase();
				const rawAppLower = cleanAppId.toLowerCase();
				const instLower = cleanInstance.toLowerCase();

				const matchingUnits = units
					.map((u) => (Array.isArray(u) ? String(u[0] ?? '') : ''))
					.filter((name) => {
						if (!name) return false;
						const lower = name.toLowerCase();
						if (
							instLower &&
							lower.includes(instLower) &&
							(lower.includes('flatpak') || lower.includes(rawAppLower) || lower.includes(escapedApp))
						) {
							return true;
						}
						if (!instLower && (lower.includes(rawAppLower) || lower.includes(escapedApp))) {
							return lower.startsWith('app-');
						}
						return false;
					});

				for (const unitName of matchingUnits) {
					try {
						await call(
							{
								bus: 'session',
								name: 'org.freedesktop.systemd1',
								path: '/org/freedesktop/systemd1',
								iface: 'org.freedesktop.systemd1.Manager'
							},
							'StopUnit',
							[unitName, 'replace'],
							[t.str, t.str],
							this.#abortController?.signal
						);
						stopped = true;
					} catch {
						// Try next matching unit
					}
				}
			}
		} catch {
			// systemd user session unavailable
		}

		// 2. Fallback: Flatpak Development / CLI kill for sandboxed apps
		if (!stopped) {
			const pid = Number(cleanInstance);
			if (Number.isInteger(pid) && pid > 0) {
				try {
					await call(
						{
							bus: 'session',
							name: 'org.freedesktop.Flatpak.Development',
							path: '/org/freedesktop/Flatpak/Development',
							iface: 'org.freedesktop.Flatpak.Development'
						},
						'HostCommandSignal',
						[pid, 15, true],
						[t.u32, t.u32, t.bool],
						this.#abortController?.signal
					);
					stopped = true;
				} catch {
					// Not a HostCommand instance; try flatpak kill if installed
				}
			}
		}

		if (!stopped && which('flatpak')) {
			try {
				const res = await exec(['flatpak', 'kill', cleanAppId], {
					signal: this.#abortController?.signal
				});
				if (res.ok) stopped = true;
			} catch {
				// Not a running flatpak app
			}
		}

		if (stopped) {
			this.backgroundApps = this.backgroundApps.filter(
				(a) => !(a.appId === cleanAppId && (!cleanInstance || a.instance === cleanInstance))
			);
		}
	}

	async pickColor(): Promise<string | null> {
		const portalResult = await this.#pickColorViaPortal();
		if (portalResult.handled) {
			return portalResult.hex;
		}
		const compositor = this.#ctx.useOptional<CompositorContract>('compositor');
		if (compositor?.colorPicker?.pickColor) {
			try {
				return await compositor.colorPicker.pickColor();
			} catch {
				return null;
			}
		}
		return null;
	}

	async screenshot(options?: { interactive?: boolean }): Promise<string | null> {
		return this.#screenshotViaPortal(options?.interactive ?? true);
	}

	// -------------------------------------------------------------------------
	// Gio.Settings Direct Sync (Zero Forks)
	// -------------------------------------------------------------------------

	#bindGioSettings(seq: number): void {
		this.#unbindGioSettings();

		this.#readAllGioSettings();

		const watchKey = (schema: string, key: string, onChange: () => void) => {
			const unsub = settings.watch(schema, key, () => {
				if (!this.#started || this.#runSeq !== seq) return;
				onChange();
			});
			this.#settingsUnsubs.push(unsub);
		};

		watchKey(GNOME_INTERFACE_SCHEMA, 'color-scheme', () => this.#readColorSchemeFromGSettings());
		watchKey(GNOME_INTERFACE_SCHEMA, 'accent-color', () => this.#readAccentFromGSettings());
		watchKey(GNOME_INTERFACE_SCHEMA, 'text-scaling-factor', () => this.#readTextScaleFromGSettings());
		watchKey(GNOME_INTERFACE_SCHEMA, 'enable-animations', () => this.#readReducedMotionFromGSettings());
		watchKey(GNOME_A11Y_SCHEMA, 'high-contrast', () => this.#readHighContrastFromGSettings());
		watchKey(GNOME_A11Y_SCHEMA, 'reduced-transparency', () =>
			this.#readReducedTransparencyFromGSettings()
		);
	}

	#unbindGioSettings(): void {
		for (const unsub of this.#settingsUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#settingsUnsubs = [];
	}

	#readAllGioSettings(): void {
		this.#readColorSchemeFromGSettings();
		this.#readAccentFromGSettings();
		this.#readTextScaleFromGSettings();
		this.#readReducedMotionFromGSettings();
		this.#readHighContrastFromGSettings();
		this.#readReducedTransparencyFromGSettings();
	}

	#readColorSchemeFromGSettings(): void {
		const val = settings.get<string>(GNOME_INTERFACE_SCHEMA, 'color-scheme');
		if (val !== undefined) this.colorScheme = parseColorScheme(val);
	}

	#readAccentFromGSettings(): void {
		const raw = settings.get<string>(GNOME_INTERFACE_SCHEMA, 'accent-color');
		if (raw === undefined) return;
		const hex = normalizeHexColor(String(raw).trim());
		if (hex) this.accentColor = hex;
	}

	#readTextScaleFromGSettings(): void {
		const raw = settings.get<number>(GNOME_INTERFACE_SCHEMA, 'text-scaling-factor');
		if (raw === undefined) return;
		const val = Number(raw);
		if (Number.isFinite(val) && val > 0) {
			this.textScale = Math.round(val * 100) / 100;
		}
	}

	#readReducedMotionFromGSettings(): void {
		const raw = settings.get<boolean>(GNOME_INTERFACE_SCHEMA, 'enable-animations');
		if (raw !== undefined) this.reducedMotion = !raw;
	}

	#readHighContrastFromGSettings(): void {
		const raw = settings.get<boolean>(GNOME_A11Y_SCHEMA, 'high-contrast');
		if (raw !== undefined) this.highContrast = Boolean(raw);
	}

	#readReducedTransparencyFromGSettings(): void {
		const raw = settings.get<boolean>(GNOME_A11Y_SCHEMA, 'reduced-transparency');
		if (raw !== undefined) this.reducedTransparency = Boolean(raw);
	}

	// -------------------------------------------------------------------------
	// XDG Portal Settings Observer & GNOME 48 Background Apps Monitor
	// -------------------------------------------------------------------------

	#setupPortalWatchers(seq: number): void {
		this.#unwatchPortal = watchDbusName(
			PORTAL_BUS_NAME,
			{
				onAppeared: () => {
					if (this.#started && this.#runSeq === seq) {
						this.#connectPortalProxies(seq);
					}
				},
				onVanished: () => {
					if (!this.#started || this.#runSeq !== seq) return;
					for (const cleanup of [...this.#activePickCleanups]) {
						try {
							cleanup();
						} catch {
							// ignore
						}
					}
					this.#activePickCleanups.clear();
					this.#settingsPortalClient?.dispose();
					this.#settingsPortalClient = null;
					this.#bgMonitorClient?.dispose();
					this.#bgMonitorClient = null;
					this.backgroundApps = [];
				}
			},
			'session'
		);
	}

	#connectPortalProxies(seq: number): void {
		// 1. org.freedesktop.portal.Settings
		this.#settingsPortalClient?.dispose();
		const settingsClient = createDbusClient({
			bus: 'session',
			name: PORTAL_BUS_NAME,
			path: PORTAL_OBJECT_PATH,
			iface: PORTAL_SETTINGS_IFACE
		});
		this.#settingsPortalClient = settingsClient;

		settingsClient.watchSignal('SettingChanged', (namespace: unknown, key: unknown, value: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			this.#applyPortalSetting(String(namespace ?? ''), String(key ?? ''), value);
		});

		void call<Record<string, Record<string, any>>>(
			{
				bus: 'session',
				name: PORTAL_BUS_NAME,
				path: PORTAL_OBJECT_PATH,
				iface: PORTAL_SETTINGS_IFACE
			},
			'ReadAll',
			[['org.freedesktop.appearance', GNOME_INTERFACE_SCHEMA, GNOME_A11Y_SCHEMA]],
			[t.array(t.str)],
			this.#abortController?.signal
		)
			.then((all) => {
				if (!this.#started || this.#runSeq !== seq || !all || typeof all !== 'object') return;
				for (const [ns, entries] of Object.entries(all)) {
					if (!entries || typeof entries !== 'object') continue;
					for (const [k, v] of Object.entries(entries)) {
						this.#applyPortalSetting(ns, k, v);
					}
				}
			})
			.catch(() => {
				// Older portal version without ReadAll
			});

		// 2. GNOME 48 Background Apps Monitor (`org.freedesktop.background.Monitor`)
		this.#bgMonitorClient?.dispose();
		const bgClient = createDbusClient({
			bus: 'session',
			name: PORTAL_BUS_NAME,
			path: PORTAL_OBJECT_PATH,
			iface: PORTAL_BG_MONITOR_IFACE
		});
		this.#bgMonitorClient = bgClient;

		bgClient.watchProps((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('BackgroundApps' in changed) {
				this.backgroundApps = parseBackgroundAppsList(changed.BackgroundApps);
				this.#ctx.emit('portal:background-apps', { count: this.backgroundApps.length });
			}
		});

		void bgClient
			.getProp('BackgroundApps', this.#abortController?.signal)
			.then((appsList) => {
				if (!this.#started || this.#runSeq !== seq || this.#bgMonitorClient !== bgClient) return;
				this.backgroundApps = parseBackgroundAppsList(appsList);
			})
			.catch(() => {
				// Background Monitor interface not exposed by current xdg-desktop-portal build
			});
	}

	#applyPortalSetting(namespace: string, key: string, value: unknown): void {
		const v = unpackVariant(value);
		if (namespace === 'org.freedesktop.appearance') {
			if (key === 'color-scheme') {
				const next = parseColorScheme(v);
				if (this.colorScheme !== next) {
					this.colorScheme = next;
					this.#ctx.emit('portal:color-scheme', { colorScheme: next });
				}
			} else if (key === 'accent-color' && Array.isArray(v) && v.length >= 3) {
				const hex = rgbFloatsToHex(Number(v[0]), Number(v[1]), Number(v[2]));
				if (this.accentColor !== hex) {
					this.accentColor = hex;
					this.#ctx.emit('portal:accent-color', { accentColor: hex });
				}
			} else if (key === 'contrast') {
				const next = Number(v) === 1;
				if (this.highContrast !== next) {
					this.highContrast = next;
					this.#ctx.emit('portal:high-contrast', { highContrast: next });
				}
			} else if (key === 'reduced-motion') {
				const next = Number(v) === 1;
				if (this.reducedMotion !== next) {
					this.reducedMotion = next;
					this.#ctx.emit('portal:reduced-motion', { reducedMotion: next });
				}
			}
		} else if (namespace === GNOME_INTERFACE_SCHEMA) {
			if (key === 'color-scheme') {
				this.colorScheme = parseColorScheme(v);
			} else if (key === 'text-scaling-factor') {
				const num = Number(v);
				if (Number.isFinite(num) && num > 0) this.textScale = Math.round(num * 100) / 100;
			} else if (key === 'enable-animations') {
				this.reducedMotion = !v;
			}
		} else if (namespace === GNOME_A11Y_SCHEMA) {
			if (key === 'high-contrast') {
				this.highContrast = Boolean(v);
			} else if (key === 'reduced-transparency') {
				this.reducedTransparency = Boolean(v);
			}
		}
	}

	// -------------------------------------------------------------------------
	// Portal Screenshot.PickColor (Race-Free Request.Response Subscription)
	// -------------------------------------------------------------------------

	#pickColorViaPortal(): Promise<{ handled: boolean; hex: string | null }> {
		if (!hasDbusBus('session')) {
			return Promise.resolve({ handled: false, hex: null });
		}

		const token = `shell_pick_${Date.now()}_${++this.#pickSeq}`;

		return new Promise<{ handled: boolean; hex: string | null }>((resolve) => {
			let settled = false;
			let activeHandle: string | null = null;
			let unsub: (() => void) | null = null;

			const unsubscribe = () => {
				if (unsub) {
					try {
						unsub();
					} catch {
						// ignore
					}
					unsub = null;
				}
			};

			const finish = (handled: boolean, hex: string | null) => {
				if (settled) return;
				settled = true;
				unsubscribe();
				this.#activePickCleanups.delete(abortCleanup);
				resolve({ handled, hex });
			};

			const abortCleanup = () => finish(true, null);
			this.#activePickCleanups.add(abortCleanup);

			unsub = subscribeDbusSignal(
				'session',
				{
					sender: PORTAL_BUS_NAME,
					interfaceName: PORTAL_REQUEST_IFACE,
					member: 'Response'
				},
				(unpacked, meta) => {
					if (activeHandle ? meta.path !== activeHandle : !meta.path.endsWith(`/${token}`)) {
						return;
					}
					const [code, results] = Array.isArray(unpacked) ? unpacked : [2, {}];
					const responseCode = Number(code);
					if (responseCode === 0 && results && typeof results === 'object') {
						const color = results.color;
						if (Array.isArray(color) && color.length >= 3) {
							const hex = rgbFloatsToHex(Number(color[0]), Number(color[1]), Number(color[2]));
							finish(true, hex);
							return;
						}
						finish(true, null);
					} else if (responseCode === 1) {
						// User explicitly cancelled
						finish(true, null);
					} else {
						// Portal backend error -> allow compositor fallback
						finish(false, null);
					}
				}
			);

			const sig = this.#abortController
				? AbortSignal.any([this.#abortController.signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000);

			call<string>(
				{
					bus: 'session',
					name: PORTAL_BUS_NAME,
					path: PORTAL_OBJECT_PATH,
					iface: PORTAL_SCREENSHOT_IFACE
				},
				'PickColor',
				['', { handle_token: packVariant('s', token) }],
				[t.str, t.dict(t.variant)],
				sig
			)
				.then((returnedHandle) => {
					if (settled) return;
					if (typeof returnedHandle === 'string' && returnedHandle.startsWith('/')) {
						activeHandle = returnedHandle;
					} else {
						finish(false, null);
					}
				})
				.catch(() => {
					finish(false, null);
				});
		});
	}

	// -------------------------------------------------------------------------
	// Portal Screenshot.Screenshot (Compositor-Agnostic Wayland Capture)
	// -------------------------------------------------------------------------

	#screenshotViaPortal(interactive: boolean): Promise<string | null> {
		if (!hasDbusBus('session')) {
			return Promise.resolve(null);
		}

		const token = `shell_shot_${Date.now()}_${++this.#pickSeq}`;

		const decodeFileUri = (uri: string): string | null => {
			if (!uri) return null;
			try {
				const parsed = new URL(uri);
				if (parsed.protocol === 'file:') {
					return decodeURIComponent(parsed.pathname);
				}
			} catch {
				// fall through
			}
			if (uri.startsWith('file://')) {
				try {
					return decodeURIComponent(uri.slice('file://'.length));
				} catch {
					return uri.slice('file://'.length);
				}
			}
			return null;
		};

		return new Promise<string | null>((resolve) => {
			let settled = false;
			let activeHandle: string | null = null;
			let unsub: (() => void) | null = null;

			const unsubscribe = () => {
				if (unsub) {
					try {
						unsub();
					} catch {
						// ignore
					}
					unsub = null;
				}
			};

			const finish = (path: string | null) => {
				if (settled) return;
				settled = true;
				unsubscribe();
				this.#activePickCleanups.delete(abortCleanup);
				resolve(path);
			};

			const abortCleanup = () => finish(null);
			this.#activePickCleanups.add(abortCleanup);

			unsub = subscribeDbusSignal(
				'session',
				{
					sender: PORTAL_BUS_NAME,
					interfaceName: PORTAL_REQUEST_IFACE,
					member: 'Response'
				},
				(unpacked, meta) => {
					if (activeHandle ? meta.path !== activeHandle : !meta.path.endsWith(`/${token}`)) {
						return;
					}
					const [code, results] = Array.isArray(unpacked) ? unpacked : [2, {}];
					const responseCode = Number(code);
					if (responseCode === 0 && results && typeof results === 'object') {
						const uri = typeof results.uri === 'string' ? results.uri : '';
						finish(decodeFileUri(uri));
					} else {
						finish(null);
					}
				}
			);

			const sig = this.#abortController
				? AbortSignal.any([this.#abortController.signal, AbortSignal.timeout(10_000)])
				: AbortSignal.timeout(10_000);

			call<string>(
				{
					bus: 'session',
					name: PORTAL_BUS_NAME,
					path: PORTAL_OBJECT_PATH,
					iface: PORTAL_SCREENSHOT_IFACE
				},
				'Screenshot',
				[
					'',
					{
						handle_token: packVariant('s', token),
						interactive: packVariant('b', interactive),
						modal: packVariant('b', true)
					}
				],
				[t.str, t.dict(t.variant)],
				sig
			)
				.then((returnedHandle) => {
					if (settled) return;
					if (typeof returnedHandle === 'string' && returnedHandle.startsWith('/')) {
						activeHandle = returnedHandle;
					} else {
						finish(null);
					}
				})
				.catch(() => {
					finish(null);
				});
		});
	}
}

async function probePortalAvailable(): Promise<boolean> {
	try {
		const owned = await call<boolean>(
			{
				bus: 'session',
				name: 'org.freedesktop.DBus',
				path: '/org/freedesktop/DBus',
				iface: 'org.freedesktop.DBus'
			},
			'NameHasOwner',
			[PORTAL_BUS_NAME],
			[t.str],
			AbortSignal.timeout(1200)
		);
		if (owned) return true;
	} catch {
		// fall through to GSettings schema check
	}
	return settings.get(GNOME_INTERFACE_SCHEMA, 'color-scheme') !== undefined;
}

export const xdgPortalModule: ModuleBehavior = {
	probe: probePortalAvailable,
	async start(ctx: ModuleContext) {
		const instance = new XdgPortalProvider(ctx);
		await instance.start();
		ctx.provide<PortalContract>('portal', instance);
		return () => instance.stop();
	}
};

export default xdgPortalModule;
