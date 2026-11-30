/**
 * Built-In Shell Hooks (`src/hooks.ts`).
 *
 * Every default automation lives cleanly in one place as a composable hook on `shellHooks`:
 * - `fullscreen-auto-dnd`     : silences non-critical notification popups while a Niri window is fullscreen
 * - `resume-resync`           : immediately refreshes Niri, Wi-Fi/BT/audio, displays, weather, prayer & z13ctl on wake
 * - `monitor-hotplug-resync`  : refreshes Niri outputs and display settings when monitors connect/disconnect
 */

import { shellHooks } from './services/hooks.svelte.ts';
import { notifications } from './services/notifications.svelte.ts';
import { niri } from './services/niri.svelte.ts';
import { control } from './services/control.svelte.ts';
import { displays } from './services/displays.svelte.ts';
import { weather } from './services/weather.svelte.ts';
import { prayer } from './services/prayer.svelte.ts';
import { z13 } from './services/z13ctl.svelte.ts';
import { batteryService } from './services/battery.svelte.ts';
import { syncSystemThemeFiles } from './services/theme-sync.svelte.ts';

export function registerDefaultShellHooks(extraOnResume?: () => void): () => void {
	const disposers: Array<() => void> = [
		// 1. Suppress non-critical popups automatically during fullscreen apps (videos, games, presentations)
		shellHooks.on(
			'fullscreen',
			({ active }) => {
				notifications.setQuietSuppressed(active);
			},
			'fullscreen-auto-dnd'
		),

		// 2. Re-sync all hardware, network, compositor, and clock/weather state cleanly on wake from sleep
		shellHooks.on(
			'resume',
			() => {
				niri.refresh();
				displays.refresh();
				control.refreshDetails();
				weather.refresh();
				prayer.refresh();
				void batteryService.refreshPeripherals();
				if (z13.available) void z13.refresh();
				extraOnResume?.();
			},
			'resume-resync'
		),

		// 3. Re-sync compositor outputs and display state whenever an external monitor is plugged/unplugged
		shellHooks.on(
			'monitor-hotplug',
			() => {
				niri.refresh();
				displays.refresh();
			},
			'monitor-hotplug-resync'
		),

		// 4. Sync GTK3/GTK4, Niri border colors, terminals & portal color-scheme when CSS skin changes
		shellHooks.on(
			'theme-changed',
			(payload) => {
				syncSystemThemeFiles(payload);
			},
			'system-theme-sync'
		)
	];

	return () => {
		for (const off of disposers) off();
		notifications.setQuietSuppressed(false);
	};
}
