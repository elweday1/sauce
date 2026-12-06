/**
 * Desktop-native Svelte 5 reactive primitives built on `createSubscriber` from `svelte/reactivity`.
 *
 * Inspired by Svelte 5's `MediaQuery` and reactive class patterns, these classes lazily attach
 * GTK/Gio/Gdk signals ONLY while read inside an active Svelte effect/template, and automatically
 * tear down when unobserved (0.0% idle overhead).
 */

import '../runtime/polyfills.js';
import { createSubscriber } from 'svelte/reactivity';
import { getGI } from '../runtime/gi.js';

interface SafeGioSettingsHandle {
	settings: any;
	hasKey(key: string): boolean;
}

function openGioSettingsSafe(schemaId: string): SafeGioSettingsHandle | null {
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
					return Array.isArray(keys) ? keys.includes(key) : true;
				} catch {
					return false;
				}
			}
		};
	} catch {
		return null;
	}
}

function readEnvFlag(names: readonly string[]): boolean | null {
	const GLib = getGI('GLib', '2.0');
	for (const name of names) {
		const raw =
			GLib?.getenv?.(name) ??
			(typeof process !== 'undefined' ? process.env?.[name] : undefined);
		if (raw !== undefined && raw !== null && raw !== '') {
			const v = String(raw).trim().toLowerCase();
			if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true;
			if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false;
		}
	}
	return null;
}

/**
 * Reactive desktop style & accessibility query (GTK4/Libadwaita counterpart to Svelte 5's `MediaQuery`).
 *
 * Exposes live `.prefersDark`, `.reducedMotion`, `.enableAnimations`, `.highContrast`,
 * `.prefersContrast`, `.prefersReducedTransparency`, `.textScalingFactor`, `.direction`,
 * `.isRtl`, `.screenReaderEnabled`, `.animationDurationFactor`, `.themeName`,
 * `.iconThemeName`, and `.fontName` backed by `Adw.StyleManager`, `Gtk.Settings`, and `Gio.Settings`.
 */
export class StyleQuery {
	private _subscribe: () => void;
	private _notify: (() => void) | null = null;
	private _interfaceSettings: SafeGioSettingsHandle | null | undefined = undefined;
	private _a11yInterfaceSettings: SafeGioSettingsHandle | null | undefined = undefined;
	private _a11yAppsSettings: SafeGioSettingsHandle | null | undefined = undefined;
	private _reducedTransparencyOverride: boolean | null = null;
	private _animationDurationFactor = 1.0;

	constructor() {
		this._subscribe = createSubscriber((update) => {
			this._notify = update;
			const cleanups: Array<() => void> = [];
			let hasAdw = false;

			try {
				const mgr = this._adwStyle();
				if (mgr && typeof mgr.connect === 'function') {
					hasAdw = true;
					for (const prop of ['dark', 'high-contrast', 'color-scheme']) {
						try {
							const id = mgr.connect(`notify::${prop}`, () => update());
							cleanups.push(() => mgr.disconnect?.(id));
						} catch {
							// ignore
						}
					}
				}
			} catch {
				// Adw not initialized or unavailable
			}

			try {
				const settings = this._gtkSettings();
				if (settings && typeof settings.connect === 'function') {
					const props = [
						'gtk-enable-animations',
						'gtk-theme-name',
						'gtk-icon-theme-name',
						'gtk-font-name'
					];
					if (!hasAdw) {
						if ('gtk_interface_color_scheme' in settings) {
							props.unshift('gtk-interface-color-scheme');
						} else {
							props.unshift('gtk-application-prefer-dark-theme');
						}
					}
					for (const prop of props) {
						try {
							const id = settings.connect(`notify::${prop}`, () => update());
							cleanups.push(() => settings.disconnect?.(id));
						} catch {
							// ignore missing property on older GTK builds
						}
					}
				}
			} catch {
				// headless / mock environment
			}

			const watchGioKey = (handle: SafeGioSettingsHandle | null, key: string) => {
				if (!handle || !handle.hasKey(key) || typeof handle.settings.connect !== 'function') return;
				try {
					const id = handle.settings.connect(`changed::${key}`, () => update());
					cleanups.push(() => handle.settings.disconnect?.(id));
				} catch {
					// ignore
				}
			};

			const iface = this._getInterfaceSettings();
			watchGioKey(iface, 'text-scaling-factor');
			if (!hasAdw) {
				watchGioKey(iface, 'color-scheme');
			}

			const a11yIface = this._getA11yInterfaceSettings();
			if (!hasAdw) {
				watchGioKey(a11yIface, 'high-contrast');
			}
			watchGioKey(a11yIface, 'reduced-transparency');

			const a11yApps = this._getA11yAppsSettings();
			watchGioKey(a11yApps, 'screen-reader-enabled');

			return () => {
				this._notify = null;
				for (const fn of cleanups) {
					try {
						fn();
					} catch {
						// ignore
					}
				}
			};
		});
	}

	private _gtkSettings(): any {
		try {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk?.Settings?.get_default) return null;
			if (typeof Gtk.is_initialized === 'function' && !Gtk.is_initialized()) return null;
			return Gtk.Settings.get_default() ?? null;
		} catch {
			return null;
		}
	}

	private _adwStyle(): any {
		try {
			const Adw = getGI('Adw', '1');
			if (!Adw?.StyleManager?.get_default) return null;
			// Never lazily instantiate AdwStyleManager when libadwaita was not initialized
			// (plain Gtk.Application): doing so triggers an Adwaita-WARNING whenever
			// gtk-4.0/settings.ini contains gtk-application-prefer-dark-theme.
			if (typeof Adw.is_initialized === 'function' && !Adw.is_initialized()) return null;
			const Gtk = getGI('Gtk', '4.0');
			if (typeof Gtk?.is_initialized === 'function' && !Gtk.is_initialized()) return null;
			return Adw.StyleManager.get_default() ?? null;
		} catch {
			return null;
		}
	}

	private _getInterfaceSettings(): SafeGioSettingsHandle | null {
		if (this._interfaceSettings === undefined) {
			this._interfaceSettings = openGioSettingsSafe('org.gnome.desktop.interface');
		}
		return this._interfaceSettings;
	}

	private _getA11yInterfaceSettings(): SafeGioSettingsHandle | null {
		if (this._a11yInterfaceSettings === undefined) {
			this._a11yInterfaceSettings = openGioSettingsSafe('org.gnome.desktop.a11y.interface');
		}
		return this._a11yInterfaceSettings;
	}

	private _getA11yAppsSettings(): SafeGioSettingsHandle | null {
		if (this._a11yAppsSettings === undefined) {
			this._a11yAppsSettings = openGioSettingsSafe('org.gnome.desktop.a11y.applications');
		}
		return this._a11yAppsSettings;
	}

	get prefersDark(): boolean {
		this._subscribe();
		const adw = this._adwStyle();
		if (adw && typeof adw.get_dark === 'function') return Boolean(adw.get_dark());

		const Gtk = getGI('Gtk', '4.0');
		const gtk = this._gtkSettings();
		if (
			gtk &&
			'gtk_interface_color_scheme' in gtk &&
			Gtk?.InterfaceColorScheme &&
			gtk.gtk_interface_color_scheme !== Gtk.InterfaceColorScheme.UNSUPPORTED &&
			gtk.gtk_interface_color_scheme !== Gtk.InterfaceColorScheme.DEFAULT
		) {
			return gtk.gtk_interface_color_scheme === Gtk.InterfaceColorScheme.DARK;
		}

		const iface = this._getInterfaceSettings();
		if (iface && iface.hasKey('color-scheme')) {
			try {
				const scheme = String(iface.settings.get_string('color-scheme') ?? '');
				if (scheme === 'prefer-dark') return true;
				if (scheme === 'prefer-light') return false;
			} catch {
				// ignore
			}
		}

		// Legacy GTK < 4.20 fallback when neither Adw.StyleManager nor gtk-interface-color-scheme exists
		if (gtk && !('gtk_interface_color_scheme' in gtk) && 'gtk_application_prefer_dark_theme' in gtk) {
			return Boolean(gtk.gtk_application_prefer_dark_theme);
		}

		// Consistent with matchMedia('(prefers-color-scheme: dark)') fallback
		return false;
	}

	get highContrast(): boolean {
		this._subscribe();
		const adw = this._adwStyle();
		if (adw && typeof adw.get_high_contrast === 'function') return Boolean(adw.get_high_contrast());

		const a11yIface = this._getA11yInterfaceSettings();
		if (a11yIface && a11yIface.hasKey('high-contrast')) {
			try {
				return Boolean(a11yIface.settings.get_boolean('high-contrast'));
			} catch {
				// ignore
			}
		}

		return false;
	}

	get prefersContrast(): boolean {
		return this.highContrast;
	}

	get prefersReducedTransparency(): boolean {
		this._subscribe();
		if (this._reducedTransparencyOverride !== null) {
			return this._reducedTransparencyOverride;
		}

		const envFlag = readEnvFlag([
			'SHELL_REDUCED_TRANSPARENCY',
			'REDUCED_TRANSPARENCY',
			'GTK_REDUCED_TRANSPARENCY'
		]);
		if (envFlag !== null) return envFlag;

		const a11yIface = this._getA11yInterfaceSettings();
		if (a11yIface && a11yIface.hasKey('reduced-transparency')) {
			try {
				return Boolean(a11yIface.settings.get_boolean('reduced-transparency'));
			} catch {
				// ignore
			}
		}

		return false;
	}

	set prefersReducedTransparency(value: boolean | null) {
		const next = value === null ? null : Boolean(value);
		if (this._reducedTransparencyOverride === next) return;
		this._reducedTransparencyOverride = next;
		this._notify?.();
	}

	get textScalingFactor(): number {
		this._subscribe();
		const iface = this._getInterfaceSettings();
		if (iface && iface.hasKey('text-scaling-factor')) {
			try {
				const factor = Number(iface.settings.get_double('text-scaling-factor'));
				if (Number.isFinite(factor) && factor > 0) return factor;
			} catch {
				// ignore
			}
		}
		return 1.0;
	}

	get direction(): 'ltr' | 'rtl' {
		this._subscribe();
		try {
			const Gtk = getGI('Gtk', '4.0');
			const dir = Gtk?.Widget?.get_default_direction?.();
			if (dir !== undefined && dir === Gtk?.TextDirection?.RTL) {
				return 'rtl';
			}
		} catch {
			// headless / mock
		}
		return 'ltr';
	}

	get isRtl(): boolean {
		return this.direction === 'rtl';
	}

	get screenReaderEnabled(): boolean {
		this._subscribe();
		const a11yApps = this._getA11yAppsSettings();
		if (a11yApps && a11yApps.hasKey('screen-reader-enabled')) {
			try {
				return Boolean(a11yApps.settings.get_boolean('screen-reader-enabled'));
			} catch {
				// ignore
			}
		}
		return false;
	}

	get animationDurationFactor(): number {
		this._subscribe();
		if (this.reducedMotion) return 0;
		return this._animationDurationFactor;
	}

	set animationDurationFactor(value: number) {
		const clamped = Number.isFinite(value) ? Math.max(0, Math.min(5, value)) : 1.0;
		if (this._animationDurationFactor === clamped) return;
		this._animationDurationFactor = clamped;
		this._notify?.();
	}

	get enableAnimations(): boolean {
		this._subscribe();
		const gtk = this._gtkSettings();
		if (gtk && 'gtk_enable_animations' in gtk) {
			return Boolean(gtk.gtk_enable_animations);
		}
		return true;
	}

	get reducedMotion(): boolean {
		return !this.enableAnimations || this._animationDurationFactor <= 0;
	}

	get themeName(): string {
		this._subscribe();
		return String(this._gtkSettings()?.gtk_theme_name ?? '');
	}

	get iconThemeName(): string {
		this._subscribe();
		return String(this._gtkSettings()?.gtk_icon_theme_name ?? '');
	}

	private _themeTokens: Record<string, unknown> = {};
	private _themeRevision = 0;

	get themeRevision(): number {
		this._subscribe();
		return this._themeRevision;
	}

	/**
	 * Reads any generic dot-delimited design token published by the active theme
	 * (e.g. `desktopStyle.getToken('slider.style', 'pill')`). Reactive via Svelte 5
	 * `createSubscriber` — redraws automatically when the active theme changes.
	 */
	getToken<T>(path: string, fallback: T): T {
		this._subscribe();
		if (!path) return fallback;
		if (path in this._themeTokens) {
			const direct = this._themeTokens[path];
			return direct === undefined || direct === null ? fallback : (direct as T);
		}
		const parts = path.split('.');
		let cur: any = this._themeTokens;
		for (const part of parts) {
			if (cur && typeof cur === 'object' && part in cur) {
				cur = cur[part];
			} else {
				return fallback;
			}
		}
		return cur === undefined || cur === null ? fallback : (cur as T);
	}

	/** Updates the active theme's opaque design token map and notifies all subscribers. */
	setThemeTokens(tokens: Record<string, unknown>): void {
		this._themeTokens = tokens && typeof tokens === 'object' ? tokens : {};
		this._themeRevision += 1;
		this._notify?.();
	}

	get fontName(): string {
		this._subscribe();
		return String(this._gtkSettings()?.gtk_font_name ?? '');
	}
}

/** Shared desktop `StyleQuery` singleton. */
export const desktopStyle = new StyleQuery();

export type GioSettingKind = 'string' | 'boolean' | 'int' | 'double' | 'strv';

/**
 * Two-way reactive bridge to any `Gio.Settings` schema/key using `createSubscriber`.
 *
 * ```ts
 * const colorScheme = new GioSetting<string>('org.gnome.desktop.interface', 'color-scheme', 'string', 'default');
 * // Read: colorScheme.current
 * // Write: colorScheme.current = 'prefer-dark';
 * ```
 */
export class GioSetting<T = string> {
	readonly schemaId: string;
	readonly key: string;
	readonly kind: GioSettingKind;
	private _fallback: T;
	private _settings: any = null;
	private _subscribe: () => void;

	constructor(schemaId: string, key: string, kind: GioSettingKind = 'string', fallback: T) {
		this.schemaId = schemaId;
		this.key = key;
		this.kind = kind;
		this._fallback = fallback;

		this._subscribe = createSubscriber((update) => {
			const settings = this._ensureSettings();
			if (!settings || typeof settings.connect !== 'function') return;
			const id = settings.connect(`changed::${this.key}`, () => update());
			return () => {
				try {
					settings.disconnect?.(id);
				} catch {
					// ignore
				}
			};
		});
	}

	private _ensureSettings(): any {
		if (this._settings !== null) return this._settings;
		try {
			const Gio = getGI('Gio', '2.0');
			if (!Gio?.Settings) return null;
			const source = Gio.SettingsSchemaSource?.get_default?.();
			if (source && !source.lookup(this.schemaId, true)) {
				return null;
			}
			this._settings = new Gio.Settings({ schema_id: this.schemaId });
			return this._settings;
		} catch {
			return null;
		}
	}

	get current(): T {
		this._subscribe();
		const s = this._ensureSettings();
		if (!s) return this._fallback;
		try {
			switch (this.kind) {
				case 'boolean':
					return Boolean(s.get_boolean(this.key)) as unknown as T;
				case 'int':
					return Number(s.get_int(this.key)) as unknown as T;
				case 'double':
					return Number(s.get_double(this.key)) as unknown as T;
				case 'strv':
					return (s.get_strv(this.key) ?? []) as unknown as T;
				case 'string':
				default:
					return String(s.get_string(this.key)) as unknown as T;
			}
		} catch {
			return this._fallback;
		}
	}

	set current(value: T) {
		const s = this._ensureSettings();
		if (!s) {
			this._fallback = value;
			return;
		}
		try {
			switch (this.kind) {
				case 'boolean':
					s.set_boolean(this.key, Boolean(value));
					break;
				case 'int':
					s.set_int(this.key, Math.round(Number(value)));
					break;
				case 'double':
					s.set_double(this.key, Number(value));
					break;
				case 'strv':
					s.set_strv(this.key, Array.isArray(value) ? value.map(String) : []);
					break;
				case 'string':
				default:
					s.set_string(this.key, String(value));
					break;
			}
		} catch {
			// ignore read-only schema key
		}
	}
}

export interface MonitorSnapshot {
	monitor: any;
	connector: string;
	manufacturer: string;
	model: string;
	description: string;
	x: number;
	y: number;
	width: number;
	height: number;
	widthMm: number;
	heightMm: number;
	/** Fractional display scale (`Gdk.Monitor.get_scale()`, falling back to `get_scale_factor()`). */
	scale: number;
	/** Integer scale factor (`Gdk.Monitor.get_scale_factor()`), kept for backward compatibility. */
	scaleFactor: number;
	refreshRateHz: number;
	orientation: 'portrait' | 'landscape';
	/** Stable hardware fingerprint (`${manufacturer}:${model}:${connector}`), never a volatile UUID. */
	edidKey: string;
}

/**
 * Reactive monitor topology & geometry tracker backed by `Gdk.Display.get_monitors()`.
 * Updates automatically when monitors plug/unplug or change resolution, fractional scale, or refresh rate.
 */
export class MonitorQuery {
	private _subscribe: () => void;

	constructor() {
		this._subscribe = createSubscriber((update) => {
			const Gdk = getGI('Gdk', '4.0');
			const display = Gdk?.Display?.get_default?.();
			const list = display?.get_monitors?.();
			if (!list || typeof list.connect !== 'function') return;

			const monHandlers: Array<{ mon: any; ids: number[] }> = [];
			const clearMonHandlers = () => {
				for (const entry of monHandlers) {
					for (const id of entry.ids) {
						try {
							entry.mon.disconnect?.(id);
						} catch {
							// ignore
						}
					}
				}
				monHandlers.length = 0;
			};

			const bindMonitors = () => {
				clearMonHandlers();
				const n = list.get_n_items?.() ?? 0;
				for (let i = 0; i < n; i++) {
					const mon = list.get_item?.(i);
					if (!mon || typeof mon.connect !== 'function') continue;
					const ids: number[] = [];
					for (const sig of [
						'notify::geometry',
						'notify::scale',
						'notify::scale-factor',
						'notify::refresh-rate',
						'notify::description',
						'notify::connector',
						'notify::model',
						'notify::manufacturer',
						'notify::width-mm',
						'notify::height-mm'
					]) {
						try {
							ids.push(mon.connect(sig, () => update()));
						} catch {
							// ignore properties unsupported by older GTK4 versions
						}
					}
					monHandlers.push({ mon, ids });
				}
			};

			bindMonitors();
			const listId = list.connect('items-changed', () => {
				bindMonitors();
				update();
			});

			return () => {
				try {
					list.disconnect?.(listId);
				} catch {
					// ignore
				}
				clearMonHandlers();
			};
		});
	}

	get current(): MonitorSnapshot[] {
		this._subscribe();
		const Gdk = getGI('Gdk', '4.0');
		const list = Gdk?.Display?.get_default?.()?.get_monitors?.();
		if (!list || typeof list.get_n_items !== 'function') return [];
		const n = list.get_n_items();
		const out: MonitorSnapshot[] = [];
		for (let i = 0; i < n; i++) {
			const m = list.get_item(i);
			if (!m) continue;
			const g = m.get_geometry?.() ?? { x: 0, y: 0, width: 0, height: 0 };
			const rateMHz = m.get_refresh_rate?.() ?? 0;
			const connector = String(m.get_connector?.() ?? '');
			const manufacturer = String(m.get_manufacturer?.() ?? '');
			const model = String(m.get_model?.() ?? '');
			const description = String(m.get_description?.() ?? '');
			const width = Number(g.width ?? 0);
			const height = Number(g.height ?? 0);
			const rawScale = m.get_scale?.() ?? m.get_scale_factor?.() ?? 1;
			const scale = Number(rawScale) > 0 ? Number(rawScale) : 1;
			const scaleFactor = Number(m.get_scale_factor?.() ?? Math.round(scale)) || 1;
			out.push({
				monitor: m,
				connector,
				manufacturer,
				model,
				description,
				x: Number(g.x ?? 0),
				y: Number(g.y ?? 0),
				width,
				height,
				widthMm: Number(m.get_width_mm?.() ?? 0),
				heightMm: Number(m.get_height_mm?.() ?? 0),
				scale,
				scaleFactor,
				refreshRateHz: rateMHz > 0 ? Math.round(rateMHz / 1000) : 60,
				orientation: height > width ? 'portrait' : 'landscape',
				edidKey: `${manufacturer}:${model}:${connector}`
			});
		}
		return out;
	}
}

export interface SeatCapabilitiesSnapshot {
	hasTouch: boolean;
	hasStylus: boolean;
	hasPointer: boolean;
	hasKeyboard: boolean;
}

/**
 * Reactive input-seat capabilities query backed by `Gdk.Display.get_default()?.get_default_seat()`.
 * Automatically tracks hotplugged touchscreens, styluses, pointers, and keyboards.
 */
export class SeatCapabilitiesQuery {
	private _subscribe: () => void;

	constructor() {
		this._subscribe = createSubscriber((update) => {
			const Gdk = getGI('Gdk', '4.0');
			const display = Gdk?.Display?.get_default?.();
			if (!display) return;

			const seatHandlers: Array<{ seat: any; ids: number[] }> = [];
			const displayIds: number[] = [];

			const clearSeatHandlers = () => {
				for (const entry of seatHandlers) {
					for (const id of entry.ids) {
						try {
							entry.seat.disconnect?.(id);
						} catch {
							// ignore
						}
					}
				}
				seatHandlers.length = 0;
			};

			const bindDefaultSeat = () => {
				clearSeatHandlers();
				const seat = display.get_default_seat?.();
				if (!seat || typeof seat.connect !== 'function') return;
				const ids: number[] = [];
				for (const sig of ['device-added', 'device-removed', 'tool-added', 'tool-removed']) {
					try {
						ids.push(seat.connect(sig, () => update()));
					} catch {
						// ignore
					}
				}
				seatHandlers.push({ seat, ids });
			};

			bindDefaultSeat();

			if (typeof display.connect === 'function') {
				for (const sig of ['seat-added', 'seat-removed']) {
					try {
						displayIds.push(
							display.connect(sig, () => {
								bindDefaultSeat();
								update();
							})
						);
					} catch {
						// ignore
					}
				}
			}

			return () => {
				for (const id of displayIds) {
					try {
						display.disconnect?.(id);
					} catch {
						// ignore
					}
				}
				clearSeatHandlers();
			};
		});
	}

	private _readCapabilities(): SeatCapabilitiesSnapshot {
		const Gdk = getGI('Gdk', '4.0');
		const seat = Gdk?.Display?.get_default?.()?.get_default_seat?.();
		const caps = Number(seat?.get_capabilities?.() ?? 0);
		const Caps = Gdk?.SeatCapabilities;
		const POINTER = Caps?.POINTER ?? 1;
		const TOUCH = Caps?.TOUCH ?? 2;
		const TABLET_STYLUS = Caps?.TABLET_STYLUS ?? 4;
		const KEYBOARD = Caps?.KEYBOARD ?? 8;
		return {
			hasTouch: (caps & TOUCH) !== 0,
			hasStylus: (caps & TABLET_STYLUS) !== 0,
			hasPointer: (caps & POINTER) !== 0,
			hasKeyboard: (caps & KEYBOARD) !== 0
		};
	}

	get current(): SeatCapabilitiesSnapshot {
		this._subscribe();
		return this._readCapabilities();
	}

	get hasTouch(): boolean {
		return this.current.hasTouch;
	}

	get hasStylus(): boolean {
		return this.current.hasStylus;
	}

	get hasPointer(): boolean {
		return this.current.hasPointer;
	}

	get hasKeyboard(): boolean {
		return this.current.hasKeyboard;
	}
}

/** Shared default-seat `SeatCapabilitiesQuery` singleton. */
export const seatCapabilities = new SeatCapabilitiesQuery();

/**
 * Debounced reactive value box backed by `createSubscriber`.
 * Useful for live search inputs, filter sliders, or high-frequency telemetry.
 */
export class Debounced<T> {
	private _value: T;
	private _pending: T;
	private _delayMs: number;
	private _timer: ReturnType<typeof setTimeout> | null = null;
	private _notify: (() => void) | null = null;
	private _subscribe: () => void;

	constructor(initial: T, delayMs = 150) {
		this._value = initial;
		this._pending = initial;
		this._delayMs = Math.max(0, delayMs);
		this._subscribe = createSubscriber((update) => {
			this._notify = update;
			return () => {
				this._notify = null;
				if (this._timer !== null) {
					clearTimeout(this._timer);
					this._timer = null;
				}
			};
		});
	}

	get current(): T {
		this._subscribe();
		return this._value;
	}

	get pending(): T {
		return this._pending;
	}

	set(next: T): void {
		this._pending = next;
		if (this._timer !== null) {
			clearTimeout(this._timer);
			this._timer = null;
		}
		if (this._delayMs === 0) {
			this.setImmediate(next);
			return;
		}
		this._timer = setTimeout(() => {
			this._timer = null;
			if (this._value !== this._pending) {
				this._value = this._pending;
				this._notify?.();
			}
		}, this._delayMs);
	}

	setImmediate(next: T): void {
		if (this._timer !== null) {
			clearTimeout(this._timer);
			this._timer = null;
		}
		this._pending = next;
		if (this._value !== next) {
			this._value = next;
			this._notify?.();
		}
	}

	dispose(): void {
		if (this._timer !== null) {
			clearTimeout(this._timer);
			this._timer = null;
		}
	}
}
