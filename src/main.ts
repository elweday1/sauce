import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import GioUnix from 'gi://GioUnix?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import PangoCairo from 'gi://PangoCairo?version=1.0';
import GdkPixbuf from 'gi://GdkPixbuf?version=2.0';
import Graphene from 'gi://Graphene?version=1.0';
import Gtk4LayerShell from 'gi://Gtk4LayerShell?version=1.0';
import Gtk4SessionLock from 'gi://Gtk4SessionLock?version=1.0';
import Soup from 'gi://Soup?version=3.0';
import { registerGINamespace, runApp } from 'svelte-gjs';
import { loadShellConfig } from './lib/theme.js';
import App from './App.svelte';
import GreeterApp from './GreeterApp.svelte';

registerGINamespace('Gtk', Gtk);
registerGINamespace('Gdk', Gdk);
registerGINamespace('GLib', GLib);
registerGINamespace('Gio', Gio);
registerGINamespace('GioUnix', GioUnix);
registerGINamespace('Pango', Pango);
registerGINamespace('PangoCairo', PangoCairo);
registerGINamespace('GdkPixbuf', GdkPixbuf);
registerGINamespace('Graphene', Graphene);
registerGINamespace('Gtk4LayerShell', Gtk4LayerShell);
registerGINamespace('Gtk4SessionLock', Gtk4SessionLock);
registerGINamespace('Soup', Soup);

const config = loadShellConfig();

const argv = (globalThis as any).ARGV ?? [];
const autoQuitArg = argv.find((a: string) => a.startsWith('--auto-quit='));
const autoQuitMs = autoQuitArg ? Number(autoQuitArg.split('=')[1]) : undefined;

const programDir = (() => {
	try {
		const prog = (globalThis as any).imports?.system?.programPath;
		return prog ? GLib.path_get_dirname(prog) : '';
	} catch {
		return '';
	}
})();
const bundledFontsDir = programDir ? `${GLib.path_get_dirname(programDir)}/assets/fonts` : '';

const isGreeterMode =
	GLib.getenv('SHELL_GREETER') === '1' ||
	GLib.getenv('SHELL_GREETER_DEMO') === '1' ||
	argv.includes('--greeter');

runApp(isGreeterMode ? GreeterApp : App, {
	applicationId: isGreeterMode ? 'dev.shell.Greeter' : 'dev.shell.Desktop',
	flags: Gio.ApplicationFlags.NON_UNIQUE,
	layerShell: true,
	blur: config.blurEnabled,
	blurRadius: 13,
	popoverBlurRadius: 16,
	fontDirs: bundledFontsDir ? [bundledFontsDir] : [],
	props: isGreeterMode ? {} : { config },
	argv: argv.filter((a: string) => !a.startsWith('--auto-quit=') && a !== '--greeter'),
	autoQuitMs,
	transformError(err) {
		const message = err instanceof Error ? err.message : String(err);
		console.error('[shell] Boundary caught render error:', err);
		return { message };
	}
});
