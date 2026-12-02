/**
 * Self-Contained Isolated `greetd` Greeter Entrypoint (`src/modules/greeter/entry.ts`).
 *
 * 100% black-box to the shell toolchain:
 * - Reads optional synced theme style from `/var/cache/shell-greeter/style` itself.
 * - Registers the lazy built-in module catalog and boots strictly `--only greeter`
 *   (loading only `greeter` and its optional service enhancements).
 * - Exits the greeter Wayland compositor cleanly when login completes (unless `SHELL_GREETER_DEMO=1`).
 */

import Gio from 'gi://Gio?version=2.0';
import GLib from 'gi://GLib?version=2.0';
import { bootShellHost } from '../../host/boot.ts';
import { registerBuiltinModules } from '#modules/catalog';

function applySyncedGreeterStyle(): void {
	if (GLib.getenv('SHELL_THEME_STYLE')) return;
	try {
		const [ok, bytes] = GLib.file_get_contents('/var/cache/shell-greeter/style');
		if (!ok || !bytes) return;
		const style = new TextDecoder().decode(bytes).replace(/[\r\n]/g, '').trim();
		if (/^[A-Za-z0-9_-]{1,64}$/.test(style)) {
			GLib.setenv('SHELL_THEME_STYLE', style, false);
		}
	} catch {
		// optional synced cache
	}
}

function quitGreeterCompositorIfNeeded(): void {
	if (GLib.getenv('SHELL_GREETER_DEMO') === '1') return;
	if (!GLib.getenv('NIRI_SOCKET')) return;
	try {
		const proc = Gio.Subprocess.new(
			['/usr/bin/niri', 'msg', 'action', 'quit', '--skip-confirmation'],
			Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE
		);
		proc.wait(null);
	} catch {
		// ignore if compositor already exited
	}
}

applySyncedGreeterStyle();

void bootShellHost({
	applicationId: 'dev.shell.Greeter',
	enableIpc: false,
	forceCliArgs: ['--only', 'greeter'],
	registerLoaders(loader) {
		registerBuiltinModules(loader);
	}
}).finally(() => {
	quitGreeterCompositorIfNeeded();
});
