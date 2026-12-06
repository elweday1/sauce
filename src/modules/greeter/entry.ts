/**
 * Self-Contained Isolated `greetd` Greeter Entrypoint (`src/modules/greeter/entry.ts`).
 *
 * 100% compositor-agnostic & black-box to the shell toolchain:
 * - Reads optional synced theme style from `/var/cache/shell-greeter/style` itself.
 * - Registers the lazy built-in module catalog and boots strictly `--only greeter`
 *   (loading only `greeter` and its optional service enhancements, including whichever
 *   Wayland compositor provider matches the current session).
 * - Under kiosk compositors like `cage`, exiting the greeter exits the compositor automatically;
 *   under full WMs (Niri, Sway, Hyprland), `GreeterView` triggers `compositor.session.quit()`.
 */

import { getEnv, readTextFileSync, setEnv } from '#host/env';
import { bootShellHost } from '../../host/boot.ts';
import { registerModules } from '#modules/catalog';

function applySyncedGreeterStyle(): void {
	if (getEnv('SHELL_THEME_STYLE')) return;
	try {
		const raw = readTextFileSync('/var/cache/shell-greeter/style');
		if (!raw) return;
		const style = raw.replace(/[\r\n]/g, '').trim();
		if (/^[A-Za-z0-9_-]{1,64}$/.test(style)) {
			setEnv('SHELL_THEME_STYLE', style, false);
		}
	} catch {
		// optional synced cache
	}
}

applySyncedGreeterStyle();

void bootShellHost({
	applicationId: 'dev.shell.Greeter',
	enableIpc: false,
	forceCliArgs: ['--only', 'greeter'],
	registerLoaders(loader) {
		registerModules(loader);
	}
});
