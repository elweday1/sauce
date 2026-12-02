/**
 * Safe GObject Introspection (GI) namespace loader.
 *
 * Works seamlessly in GJS (using `imports.gi` / ESM `gi://` modules) while allowing
 * dependency injection for headless unit testing under Node.js.
 */

export interface GINamespaces {
	Gtk: any;
	Gdk: any;
	GLib: any;
	Gio: any;
	GObject: any;
	Pango: any;
	Adw?: any;
	Gtk4LayerShell?: any;
	[namespace: string]: any;
}

const loadedNamespaces = new Map<string, any>();

/**
 * Returns true if running inside GNOME JavaScript (GJS).
 */
export function isGjsEnvironment(): boolean {
	return typeof (globalThis as Record<string, any>).imports?.gi !== 'undefined';
}

/**
 * Registers a GI namespace module manually (useful for custom libraries, `gi://` ESM imports,
 * or mock namespaces in tests).
 */
export function registerGINamespace(name: string, module: any): void {
	loadedNamespaces.set(name, module);
}

/**
 * Clears all manually registered / cached namespaces (primarily for testing).
 */
export function resetGINamespaces(): void {
	loadedNamespaces.clear();
}

/**
 * Synchronously loads a GI namespace in GJS (e.g. `getGI('Gtk', '4.0')`, `getGI('Adw', '1')`).
 * Returns `null` if unavailable (e.g. optional library not installed or running in Node).
 */
export function getGI(name: string, version?: string): any | null {
	if (loadedNamespaces.has(name)) {
		return loadedNamespaces.get(name);
	}

	const importsObj = (globalThis as Record<string, any>).imports;
	if (!importsObj?.gi) {
		return null;
	}

	try {
		if (version && !importsObj.gi.versions[name]) {
			importsObj.gi.versions[name] = version;
		}
		const mod = importsObj.gi[name];
		if (mod) {
			loadedNamespaces.set(name, mod);
			return mod;
		}
	} catch {
		// Namespace or version not installed on this system
	}

	return null;
}

/**
 * Loads a GI namespace and throws a descriptive error if it is not available.
 */
export function requireGI(name: string, version?: string): any {
	const mod = getGI(name, version);
	if (!mod) {
		throw new Error(
			`[svelte-gjs] GI namespace "${name}"${version ? ` (version ${version})` : ''} is not available. ` +
				`Ensure GJS and the corresponding GIR typelib are installed.`
		);
	}
	return mod;
}

/**
 * Preloads the standard GTK4 + GLib + Gio + GObject + Gdk + Pango namespaces (and optionally Adw & Gtk4LayerShell).
 */
export function getCoreGI(): GINamespaces {
	const Gtk = getGI('Gtk', '4.0');
	const Gdk = getGI('Gdk', '4.0');
	const GLib = getGI('GLib', '2.0');
	const Gio = getGI('Gio', '2.0');
	const GObject = getGI('GObject', '2.0');
	const Pango = getGI('Pango', '1.0');
	const Adw = getGI('Adw', '1');
	const Gtk4LayerShell = getGI('Gtk4LayerShell', '1.0');

	return { Gtk, Gdk, GLib, Gio, GObject, Pango, Adw, Gtk4LayerShell };
}
