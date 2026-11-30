<script lang="ts">
	import { execAsync } from 'svelte-gjs';
	import { ContextMenu, MatIcon, type ContextMenuApi, type ContextMenuItem } from '../shell/index.js';
	import { niri } from '../services/niri.svelte.ts';
	import { control } from '../services/control.svelte.ts';
	import { wallpaper } from '../services/wallpaper.svelte.ts';
	import { lockService } from '../services/lock.svelte.ts';
	import { shellConfig } from '../services/config.svelte.ts';
	import { barLayout } from '../services/bar-layout.svelte.ts';

	let ctxMenu: ContextMenuApi | null = null;

	function launchConfiguredAppLauncher() {
		const cmd = shellConfig.current.launcher.command;
		if (Array.isArray(cmd) && cmd.length > 0) {
			execAsync(cmd).catch(() => niri.toggleLauncher());
		} else {
			niri.toggleLauncher();
		}
	}

	const ctxItems: ContextMenuItem[] = [
		{ id: 'hdr-nav', label: 'Navigation', section: true },
		{ id: 'apps', label: 'App Launcher', icon: 'apps', action: launchConfiguredAppLauncher },
		{ id: 'overview', label: 'Niri Overview', icon: 'view_carousel', action: () => niri.toggleOverview() },
		{ id: 'sep1', label: '', separator: true },
		{ id: 'hdr-tools', label: 'Quick Tools', section: true },
		{ id: 'wall-next', label: 'Next Wallpaper', icon: 'wallpaper', action: () => wallpaper.nextWallpaper() },
		{ id: 'shot', label: 'Screenshot', icon: 'screenshot_region', action: () => control.takeScreenshot() },
		{ id: 'color', label: 'Color Picker', icon: 'colorize', action: () => control.openColorPicker() },
		{ id: 'clip', label: 'Clipboard History', icon: 'content_paste', action: () => control.openClipboard() },
		{ id: 'note', label: 'Notepad', icon: 'edit_note', action: () => control.openNotepad() },
		{ id: 'bar-edit', label: 'Customize Top Bar', icon: 'view_week', action: () => barLayout.toggleEditMode() },
		{ id: 'sep2', label: '', separator: true },
		{ id: 'lock-preview', label: 'Preview Lockscreen', icon: 'visibility', action: () => lockService.openPreview() },
		{ id: 'lock', label: 'Lock Screen', icon: 'lock', action: () => control.lockSession() },
		{ id: 'power', label: 'Power Menu', icon: 'power_settings_new', danger: true, action: () => control.openPowerMenu() }
	];
</script>

<button
	class="dms-pill icon-only"
	class:active={niri.overviewOpen}
	tooltip="App Launcher (Right-click: Menu)"
	onclick={launchConfiguredAppLauncher}
	onrightclick={() => ctxMenu?.open()}
>
	<MatIcon name="apps" size={18} />
	<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />
</button>
