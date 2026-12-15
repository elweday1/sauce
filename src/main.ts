/**
 * Generic Module-Free Desktop Shell Core Entrypoint (`dist/shell.js`).
 *
 * ZERO built-in module catalog, ZERO hardcoded module names, ZERO eager imports:
 * discovers and runtime-compiles drop-in userspace modules across configured module roots
 * (`~/.config/shell/modules`, `~/.local/share/sauce/modules`, `/usr/share/sauce/modules`, `dist/modules`).
 */

import desktopPreset from '../presets/desktop.json';
import { bootShellHost } from './host/boot.ts';

void bootShellHost({
	applicationId: 'dev.shell.Desktop',
	socketName: 'shell',
	defaultPresetConfig: desktopPreset
});
