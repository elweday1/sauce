/**
 * Generic Desktop Shell Entrypoint (`dist/shell.js`).
 *
 * ZERO module names, ZERO hand-maintained catalogs, ZERO eager imports:
 * registers the build-discovered virtual `#modules/catalog` and hands control to `bootShellHost`.
 * Optional isolated modules own their own `src/modules/<id>/entry.ts` + `manifest.json`.
 */

import desktopPreset from '../presets/desktop.json';
import { bootShellHost } from './host/boot.ts';
import { registerBuiltinModules } from '#modules/catalog';

void bootShellHost({
	applicationId: 'dev.shell.Desktop',
	socketName: 'shell',
	defaultPresetConfig: desktopPreset,
	registerLoaders(loader) {
		registerBuiltinModules(loader);
	}
});
