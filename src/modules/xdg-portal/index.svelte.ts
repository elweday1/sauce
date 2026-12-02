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

import type { CompositorContract } from './deps.types.ts';
import type { BackgroundApp, PortalColorScheme, PortalContract } from './types.ts';
import {
	callDbusMethod,
	createDbusProxy,
	getDbusConnection,
	packVariant,
	unpackVariant,
	watchDbusName,
	type DbusProxy
} from '#gtk/dbus';
import { execAsync, getGI } from '#gtk';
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

interface SafeGioSettings {
	readonly settings: any;
	hasKey(key: string): boolean;
}

function openGioSettingsSafe(schemaId: string): SafeGioSettings | null {
	try {
		const Gio = getGI('Gio', '2.0');
		if (!Gio?.Settings) return null;
		const source = Gio.SettingsSchemaSource?.get_default?.();
		let schema: any = null;
		if (source) {
			schema = source.lookup(schemaId, true);
			if (!schema) return null;
		}
		const settings = schema
			? new Gio.Settings({ settings_schema: schema })
			: new Gio.Settings({ schema_id: schemaId });
		return {
			settings,
			hasKey(key: string): boolean {
				if (schema && typeof schema.has_key === 'function') {
					return Boolean(schema.has_key(key));
				}
				try {
					const keys = settings.list_keys?.();
					return Array.isArray(keys) ? keys.includes(key) : false;
				} catch {
					return false;
				}
			}
		};
	} catch {
		return null;
	}
}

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
		const DesktopAppInfo = getGI('GioUnix', '2.0')?.DesktopAppInfo ?? getGI('Gio', '2.0')?.DesktopAppInfo;
		const info =
			DesktopAppInfo?.new?.(`${appId}.desktop`) ?? DesktopAppInfo?.new?.(appId);
		const display = info?.get_display_name?.() ?? info?.get_name?.();
		if (typeof display === 'string' && display.trim()) {
			return display.trim();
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
	#cancellable: any = null;
	#pickSeq = 0;

	#interfaceSettings: SafeGioSettings | null = null;
	#a11ySettings: SafeGioSettings | null = null;
	#gsettingsConns: Array<{ obj: any; sigId: number }> = [];

	#settingsPortalProxy: DbusProxy | null = null;
	#bgMonitorProxy: DbusProxy | null = null;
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

		const Gio = getGI('Gio', '2.0');
		this.#cancellable = Gio?.Cancellable ? new Gio.Cancellable() : null;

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
			this.#cancellable?.cancel?.();
		} catch {
			// ignore
		}
		this.#cancellable = null;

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
		this.#settingsPortalProxy?.destroy();
		this.#settingsPortalProxy = null;
		this.#bgMonitorProxy?.destroy();
		this.#bgMonitorProxy = null;
	}

	async setColorScheme(scheme: PortalColorScheme): Promise<void> {
		const next = parseColorScheme(scheme);
		this.colorScheme = next;
		if (this.#interfaceSettings?.hasKey('color-scheme')) {
			try {
				this.#interfaceSettings.settings.set_string('color-scheme', next);
			} catch {
				// schema read-only
			}
		}
		this.#ctx.emit('portal:color-scheme', { colorScheme: next });
	}

	async setAccentColor(color: string | null): Promise<void> {
		const normalized = color === null ? null : normalizeHexColor(color);
		this.accentColor = normalized;

		if (this.#interfaceSettings?.hasKey('accent-color')) {
			try {
				if (normalized === null) {
					this.#interfaceSettings.settings.reset?.('accent-color');
				} else {
					// GNOME 47+ `accent-color` is an enum (`blue`, `teal`, ..., `slate`).
					// Map arbitrary CSS hex to the nearest named GNOME accent so portal broadcasts cleanly.
					const named = nearestGnomeAccentName(normalized);
					const wrote = this.#interfaceSettings.settings.set_string?.('accent-color', named);
					if (wrote === false) {
						this.#interfaceSettings.settings.set_string?.('accent-color', normalized);
					}
				}
			} catch {
				// ignore schema enum/write restrictions
			}
		}
		this.#ctx.emit('portal:accent-color', { accentColor: normalized });
	}

	async setHighContrast(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.highContrast = next;
		if (this.#a11ySettings?.hasKey('high-contrast')) {
			try {
				this.#a11ySettings.settings.set_boolean('high-contrast', next);
			} catch {
				// ignore
			}
		}
		this.#ctx.emit('portal:high-contrast', { highContrast: next });
	}

	async setReducedMotion(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.reducedMotion = next;
		if (this.#interfaceSettings?.hasKey('enable-animations')) {
			try {
				this.#interfaceSettings.settings.set_boolean('enable-animations', !next);
			} catch {
				// ignore
			}
		}
		this.#ctx.emit('portal:reduced-motion', { reducedMotion: next });
	}

	async setReducedTransparency(enabled: boolean): Promise<void> {
		const next = Boolean(enabled);
		this.reducedTransparency = next;
		if (this.#a11ySettings?.hasKey('reduced-transparency')) {
			try {
				this.#a11ySettings.settings.set_boolean('reduced-transparency', next);
			} catch {
				// ignore
			}
		}
		this.#ctx.emit('portal:reduced-transparency', { reducedTransparency: next });
	}

	async setTextScale(scale: number): Promise<void> {
		const clamped = Number.isFinite(scale)
			? Math.max(0.5, Math.min(3.0, Math.round(scale * 100) / 100))
			: 1.0;
		this.textScale = clamped;
		if (this.#interfaceSettings?.hasKey('text-scaling-factor')) {
			try {
				this.#interfaceSettings.settings.set_double('text-scaling-factor', clamped);
			} catch {
				// ignore
			}
		}
		this.#ctx.emit('portal:text-scale', { textScale: clamped });
	}

	async killBackgroundApp(appId: string, instance: string): Promise<void> {
		const cleanAppId = appId.trim();
		const cleanInstance = instance.trim();
		if (!cleanAppId) return;

		let stopped = false;

		// 1. Prefer stopping the exact systemd user scope directly over session D-Bus (zero forks!)
		try {
			const units = await callDbusMethod<Array<[string, ...unknown[]]>>({
				bus: 'session',
				name: 'org.freedesktop.systemd1',
				path: '/org/freedesktop/systemd1',
				iface: 'org.freedesktop.systemd1.Manager',
				method: 'ListUnitsByPatterns',
				signature: '(asas)',
				args: [['active', 'activating'], ['*.scope', '*.service']],
				timeoutMs: 3000,
				cancellable: this.#cancellable
			});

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
						await callDbusMethod({
							bus: 'session',
							name: 'org.freedesktop.systemd1',
							path: '/org/freedesktop/systemd1',
							iface: 'org.freedesktop.systemd1.Manager',
							method: 'StopUnit',
							signature: '(ss)',
							args: [unitName, 'replace'],
							timeoutMs: 4000
						});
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
			try {
				await callDbusMethod({
					bus: 'session',
					name: 'org.freedesktop.Flatpak.Development',
					path: '/org/freedesktop/Flatpak/Development',
					iface: 'org.freedesktop.Flatpak.Development',
					method: 'HostCommandSignal',
					signature: '(uub)',
					args: [Number(cleanInstance) || 0, 15, true],
					timeoutMs: 2500
				});
				stopped = true;
			} catch {
				// Not a HostCommand instance; try flatpak kill if installed
			}
		}

		if (!stopped) {
			const GLib = getGI('GLib', '2.0');
			if (GLib?.find_program_in_path?.('flatpak')) {
				try {
					await execAsync(['flatpak', 'kill', cleanAppId]);
					stopped = true;
				} catch {
					// Not a running flatpak app
				}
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

		this.#interfaceSettings = openGioSettingsSafe(GNOME_INTERFACE_SCHEMA);
		this.#a11ySettings = openGioSettingsSafe(GNOME_A11Y_SCHEMA);

		this.#readAllGioSettings();

		const connectKey = (handle: SafeGioSettings | null, key: string, onChange: () => void) => {
			if (!handle || !handle.hasKey(key) || typeof handle.settings.connect !== 'function') return;
			try {
				const sigId = handle.settings.connect(`changed::${key}`, () => {
					if (!this.#started || this.#runSeq !== seq) return;
					onChange();
				});
				this.#gsettingsConns.push({ obj: handle.settings, sigId });
			} catch {
				// ignore
			}
		};

		connectKey(this.#interfaceSettings, 'color-scheme', () => this.#readColorSchemeFromGSettings());
		connectKey(this.#interfaceSettings, 'accent-color', () => this.#readAccentFromGSettings());
		connectKey(this.#interfaceSettings, 'text-scaling-factor', () => this.#readTextScaleFromGSettings());
		connectKey(this.#interfaceSettings, 'enable-animations', () => this.#readReducedMotionFromGSettings());
		connectKey(this.#a11ySettings, 'high-contrast', () => this.#readHighContrastFromGSettings());
		connectKey(this.#a11ySettings, 'reduced-transparency', () =>
			this.#readReducedTransparencyFromGSettings()
		);
	}

	#unbindGioSettings(): void {
		for (const conn of this.#gsettingsConns) {
			try {
				conn.obj.disconnect?.(conn.sigId);
			} catch {
				// ignore
			}
		}
		this.#gsettingsConns = [];
		this.#interfaceSettings = null;
		this.#a11ySettings = null;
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
		if (!this.#interfaceSettings?.hasKey('color-scheme')) return;
		try {
			const val = this.#interfaceSettings.settings.get_string('color-scheme');
			this.colorScheme = parseColorScheme(val);
		} catch {
			// ignore
		}
	}

	#readAccentFromGSettings(): void {
		if (!this.#interfaceSettings?.hasKey('accent-color')) return;
		try {
			const raw = String(this.#interfaceSettings.settings.get_string('accent-color') ?? '').trim();
			const hex = normalizeHexColor(raw);
			if (hex) this.accentColor = hex;
		} catch {
			// ignore
		}
	}

	#readTextScaleFromGSettings(): void {
		if (!this.#interfaceSettings?.hasKey('text-scaling-factor')) return;
		try {
			const val = Number(this.#interfaceSettings.settings.get_double('text-scaling-factor'));
			if (Number.isFinite(val) && val > 0) {
				this.textScale = Math.round(val * 100) / 100;
			}
		} catch {
			// ignore
		}
	}

	#readReducedMotionFromGSettings(): void {
		if (!this.#interfaceSettings?.hasKey('enable-animations')) return;
		try {
			this.reducedMotion = !this.#interfaceSettings.settings.get_boolean('enable-animations');
		} catch {
			// ignore
		}
	}

	#readHighContrastFromGSettings(): void {
		if (!this.#a11ySettings?.hasKey('high-contrast')) return;
		try {
			this.highContrast = Boolean(this.#a11ySettings.settings.get_boolean('high-contrast'));
		} catch {
			// ignore
		}
	}

	#readReducedTransparencyFromGSettings(): void {
		if (!this.#a11ySettings?.hasKey('reduced-transparency')) return;
		try {
			this.reducedTransparency = Boolean(
				this.#a11ySettings.settings.get_boolean('reduced-transparency')
			);
		} catch {
			// ignore
		}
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
					this.#settingsPortalProxy?.destroy();
					this.#settingsPortalProxy = null;
					this.#bgMonitorProxy?.destroy();
					this.#bgMonitorProxy = null;
					this.backgroundApps = [];
				}
			},
			'session'
		);
	}

	#connectPortalProxies(seq: number): void {
		// 1. org.freedesktop.portal.Settings
		this.#settingsPortalProxy?.destroy();
		const settingsProxy = createDbusProxy({
			bus: 'session',
			name: PORTAL_BUS_NAME,
			path: PORTAL_OBJECT_PATH,
			iface: PORTAL_SETTINGS_IFACE
		});
		this.#settingsPortalProxy = settingsProxy;

		settingsProxy.onSignal('SettingChanged', (namespace: unknown, key: unknown, value: unknown) => {
			if (!this.#started || this.#runSeq !== seq) return;
			this.#applyPortalSetting(String(namespace ?? ''), String(key ?? ''), value);
		});

		void settingsProxy
			.call<Record<string, Record<string, any>>>(
				'ReadAll',
				'(as)',
				[['org.freedesktop.appearance', GNOME_INTERFACE_SCHEMA, GNOME_A11Y_SCHEMA]],
				2500,
				this.#cancellable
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
		this.#bgMonitorProxy?.destroy();
		const bgProxy = createDbusProxy({
			bus: 'session',
			name: PORTAL_BUS_NAME,
			path: PORTAL_OBJECT_PATH,
			iface: PORTAL_BG_MONITOR_IFACE
		});
		this.#bgMonitorProxy = bgProxy;

		bgProxy.onPropertiesChanged((changed) => {
			if (!this.#started || this.#runSeq !== seq) return;
			if ('BackgroundApps' in changed) {
				this.backgroundApps = parseBackgroundAppsList(changed.BackgroundApps);
				this.#ctx.emit('portal:background-apps', { count: this.backgroundApps.length });
			}
		});

		void bgProxy
			.get<unknown>('BackgroundApps', this.#cancellable)
			.then((apps) => {
				if (!this.#started || this.#runSeq !== seq || this.#bgMonitorProxy !== bgProxy) return;
				this.backgroundApps = parseBackgroundAppsList(apps);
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
		const conn = getDbusConnection('session');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) {
			return Promise.resolve({ handled: false, hex: null });
		}

		const uniqueName: string = conn.get_unique_name?.() ?? '';
		const senderSegment = uniqueName.replace(/^:/, '').replace(/\./g, '_');
		const token = `shell_pick_${Date.now()}_${++this.#pickSeq}`;
		const expectedHandle = senderSegment
			? `/org/freedesktop/portal/desktop/request/${senderSegment}/${token}`
			: null;

		return new Promise<{ handled: boolean; hex: string | null }>((resolve) => {
			let settled = false;
			let subId: number | null = null;
			let activeHandle: string | null = expectedHandle;

			const unsubscribe = () => {
				if (subId !== null) {
					try {
						conn.signal_unsubscribe(subId);
					} catch {
						// ignore
					}
					subId = null;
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

			const subscribeRequestPath = (reqPath: string) => {
				unsubscribe();
				activeHandle = reqPath;
				subId = conn.signal_subscribe(
					PORTAL_BUS_NAME,
					PORTAL_REQUEST_IFACE,
					'Response',
					reqPath,
					null,
					Gio.DBusSignalFlags?.NONE ?? 0,
					(_c: any, _sender: string, _path: string, _iface: string, _sig: string, params: any) => {
						const unpacked = unpackVariant(params);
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
			};

			if (expectedHandle) {
				subscribeRequestPath(expectedHandle);
			}

			callDbusMethod<string>({
				bus: 'session',
				name: PORTAL_BUS_NAME,
				path: PORTAL_OBJECT_PATH,
				iface: PORTAL_SCREENSHOT_IFACE,
				method: 'PickColor',
				signature: '(sa{sv})',
				args: ['', { handle_token: packVariant('s', token) }],
				timeoutMs: 10_000,
				cancellable: this.#cancellable
			})
				.then((returnedHandle) => {
					if (settled) return;
					if (typeof returnedHandle === 'string' && returnedHandle.startsWith('/')) {
						if (returnedHandle !== activeHandle) {
							subscribeRequestPath(returnedHandle);
						}
					} else if (!activeHandle) {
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
		const conn = getDbusConnection('session');
		const Gio = getGI('Gio', '2.0');
		if (!conn || !Gio) {
			return Promise.resolve(null);
		}

		const uniqueName: string = conn.get_unique_name?.() ?? '';
		const senderSegment = uniqueName.replace(/^:/, '').replace(/\./g, '_');
		const token = `shell_shot_${Date.now()}_${++this.#pickSeq}`;
		const expectedHandle = senderSegment
			? `/org/freedesktop/portal/desktop/request/${senderSegment}/${token}`
			: null;

		const decodeFileUri = (uri: string): string | null => {
			if (!uri) return null;
			try {
				const path = Gio.File?.new_for_uri?.(uri)?.get_path?.();
				if (path) return String(path);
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
			let subId: number | null = null;
			let activeHandle: string | null = expectedHandle;

			const unsubscribe = () => {
				if (subId !== null) {
					try {
						conn.signal_unsubscribe(subId);
					} catch {
						// ignore
					}
					subId = null;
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

			const subscribeRequestPath = (reqPath: string) => {
				unsubscribe();
				activeHandle = reqPath;
				subId = conn.signal_subscribe(
					PORTAL_BUS_NAME,
					PORTAL_REQUEST_IFACE,
					'Response',
					reqPath,
					null,
					Gio.DBusSignalFlags?.NONE ?? 0,
					(_c: any, _sender: string, _path: string, _iface: string, _sig: string, params: any) => {
						const unpacked = unpackVariant(params);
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
			};

			if (expectedHandle) {
				subscribeRequestPath(expectedHandle);
			}

			callDbusMethod<string>({
				bus: 'session',
				name: PORTAL_BUS_NAME,
				path: PORTAL_OBJECT_PATH,
				iface: PORTAL_SCREENSHOT_IFACE,
				method: 'Screenshot',
				signature: '(sa{sv})',
				args: [
					'',
					{
						handle_token: packVariant('s', token),
						interactive: packVariant('b', interactive),
						modal: packVariant('b', true)
					}
				],
				timeoutMs: 10_000,
				cancellable: this.#cancellable
			})
				.then((returnedHandle) => {
					if (settled) return;
					if (typeof returnedHandle === 'string' && returnedHandle.startsWith('/')) {
						if (returnedHandle !== activeHandle) {
							subscribeRequestPath(returnedHandle);
						}
					} else if (!activeHandle) {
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
		const owned = await callDbusMethod<boolean>({
			bus: 'session',
			name: 'org.freedesktop.DBus',
			path: '/org/freedesktop/DBus',
			iface: 'org.freedesktop.DBus',
			method: 'NameHasOwner',
			signature: '(s)',
			args: [PORTAL_BUS_NAME],
			timeoutMs: 1200
		});
		if (owned) return true;
	} catch {
		// fall through to GSettings schema check
	}
	return openGioSettingsSafe(GNOME_INTERFACE_SCHEMA) !== null;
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
