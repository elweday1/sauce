<script lang="ts">
	import { onMount } from 'svelte';
	import { MonitorQuery, getGI, shortcut } from 'svelte-gjs';
	import type { ShellConfig } from './lib/theme.js';
	import { startShellIpc } from './ipc/runtime.js';
	import { popouts } from './services/popouts.svelte.ts';
	import { tabletService } from './services/tablet.svelte.ts';
	import { udisks } from './services/udisks.svelte.ts';
	import { barSwipeDown } from './lib/gestures.js';
	import { lockService } from './services/lock.svelte.ts';
	import { logind } from './services/logind.svelte.ts';
	import { idleService } from './services/idle.svelte.ts';
	import { polkit } from './services/polkit.svelte.ts';
	import { themeService } from './services/theme.svelte.ts';
	import { niri } from './services/niri.svelte.ts';
	import { shellConfig } from './services/config.svelte.ts';
	import { barLayout } from './services/bar-layout.svelte.ts';
	import { shellHooks } from './services/hooks.svelte.ts';
	import { registerDefaultShellHooks } from './hooks.js';

	import BarWidgetSlot from './components/BarWidgetSlot.svelte';
	import WallpaperBackdrop from './components/WallpaperBackdrop.svelte';
	import OverviewBackdrop from './components/OverviewBackdrop.svelte';
	import OsdOverlay from './components/OsdOverlay.svelte';
	import ToastOverlay from './components/ToastOverlay.svelte';
	import NotificationPopups from './components/NotificationPopups.svelte';
	import PowerMenuOverlay from './components/PowerMenuOverlay.svelte';
	import PolkitOverlay from './components/PolkitOverlay.svelte';
	import CaptureToolbar from './components/CaptureToolbar.svelte';
	import WallpaperOverlay from './components/WallpaperOverlay.svelte';
	import LockScreen from './components/LockScreen.svelte';
	import { ContextMenu, MatIcon, ShellBoundary, type ContextMenuApi } from './shell/index.js';

	let hiddenPillsMenu: ContextMenuApi | null = null;

	let { app, config }: { app: any; config: ShellConfig } = $props();

	const monitorQuery = new MonitorQuery();
	const monitorSnapshots = $derived(monitorQuery.current);
	const targetMonitors = $derived(
		monitorSnapshots.length > 0 ? monitorSnapshots.map((m) => m.monitor) : [null]
	);
	const activeMonitor = $derived.by(() => {
		const out = niri.focusedOutput;
		if (out && monitorSnapshots.length > 1) {
			const match = monitorSnapshots.find((m) => m.connector === out);
			if (match) return match.monitor;
		}
		return targetMonitors[0];
	});
	const autoOpenCc = Boolean(
		getGI('GLib', '2.0')?.getenv?.('SHELL_OPEN_CC') ||
			getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_OPEN_CC')
	);

	// Emit typed shell hooks reactively on fullscreen transitions & monitor hotplug
	let prevFullscreen: boolean | null = null;
	$effect(() => {
		const fs = niri.isFullscreen;
		if (prevFullscreen !== null && prevFullscreen !== fs) {
			shellHooks.emit('fullscreen', {
				active: fs,
				appId: niri.focusedWindow?.app_id ?? '',
				title: niri.focusedWindow?.title ?? ''
			});
		}
		prevFullscreen = fs;
	});

	let prevConnectorsKey: string | null = null;
	$effect(() => {
		const connectors = monitorSnapshots.map((m) => m.connector).filter(Boolean).sort();
		const key = connectors.join(',');
		if (prevConnectorsKey !== null && prevConnectorsKey !== key) {
			shellHooks.emit('monitor-hotplug', { connectors, count: connectors.length });
		}
		prevConnectorsKey = key;
	});

	onMount(() => {
		shellConfig.start();
		const applyRuntimeConfig = (cfg: typeof shellConfig.current) => {
			idleService.applyKdlConfig(cfg.idle);
			logind.setLockBeforeSuspend(cfg.idle.lockBeforeSuspend);
		};
		applyRuntimeConfig(shellConfig.current);
		const offConfig = shellConfig.onChange(applyRuntimeConfig);

		themeService.start();
		const unregisterHooks = registerDefaultShellHooks();
		const ipc = startShellIpc(app);
		lockService.initLogindIntegration();
		polkit.start();
		idleService.start();
		udisks.start();
		return () => {
			offConfig();
			unregisterHooks();
			idleService.stop();
			udisks.stop();
			tabletService.stop();
			polkit.stop();
			logind.stop();
			ipc.stop();
			themeService.stop();
			shellConfig.stop();
		};
	});
</script>

{#each targetMonitors as monitor, i (monitorSnapshots[i]?.connector ?? i)}
	{@const monitorConnector = monitorSnapshots[i]?.connector ?? null}
	{#if popouts.barVisible}
		<window
			class="dms-bar-window"
			class:tablet-mode={tabletService.tabletMode}
			namespace="shell-bar"
			layer="top"
			anchor="top left right"
			layer-margin-top={config.spacing}
			layer-margin-left={config.spacing}
			layer-margin-right={config.spacing}
			exclusivity="exclusive"
			keymode="on-demand"
			{monitor}
			decorated={false}
			{@attach shortcut('<Control>q', () => app?.quit?.())}
		>
			<centerbox
				class="dms-bar-surface"
				hexpand
				{@attach barSwipeDown({
					onZone: (zone) => {
						if (zone === 'left') popouts.open('notifications');
						else if (zone === 'center') popouts.open('dash');
						else popouts.open('control-center');
					}
				})}
			>
				<!-- Composable Svelte Top Bar (edit DEFAULT_BAR_LAYOUT in bar-layout.svelte.ts or toggle Bar Edit Mode) -->
				<box type="start" spacing={config.spacing} valign="center">
					{#each barLayout.layout.start as id, idx (id)}
						<BarWidgetSlot
							{id}
							section="start"
							index={idx}
							sectionLength={barLayout.layout.start.length}
							{monitorConnector}
							multiMonitor={targetMonitors.length > 1}
							autoOpenCc={autoOpenCc && i === 0}
						/>
					{/each}
				</box>

				<box type="center" spacing={config.spacing} valign="center">
					{#each barLayout.layout.center as id, idx (id)}
						<BarWidgetSlot
							{id}
							section="center"
							index={idx}
							sectionLength={barLayout.layout.center.length}
							{monitorConnector}
							multiMonitor={targetMonitors.length > 1}
							autoOpenCc={autoOpenCc && i === 0}
						/>
					{/each}
					{#if barLayout.editMode}
						<box class="bar-edit-controls" spacing={4} valign="center">
							{#if barLayout.hiddenWidgets.length > 0}
								<button
									class="dms-chip sm"
									tooltip="Restore hidden bar pills"
									onclick={() => hiddenPillsMenu?.open()}
								>
									<box spacing={3} valign="center">
										<MatIcon name="add" size={13} />
										<label>Hidden ({barLayout.hiddenWidgets.length})</label>
									</box>
									<ContextMenu
										items={barLayout.hiddenWidgets.map((m) => ({
											id: `show-${m.id}`,
											label: `Show ${m.label}`,
											icon: m.icon,
											action: () => barLayout.showWidget(m.id)
										}))}
										onbind={(api) => (hiddenPillsMenu = api)}
									/>
								</button>
							{/if}
							<button
								class="dms-icon-btn sm"
								disabled={!barLayout.canUndo}
								tooltip="Undo bar change"
								onclick={() => barLayout.undo()}
							>
								<MatIcon name="undo" size={14} />
							</button>
							<button
								class="dms-icon-btn sm"
								tooltip="Reset bar layout"
								onclick={() => barLayout.reset()}
							>
								<MatIcon name="restart_alt" size={14} />
							</button>
							<button
								class="dms-chip sm on"
								tooltip="Finish bar customization"
								onclick={() => barLayout.toggleEditMode(false)}
							>
								Done
							</button>
						</box>
					{/if}
				</box>

				<box type="end" spacing={config.spacing} valign="center">
					{#each barLayout.layout.end as id, idx (id)}
						<BarWidgetSlot
							{id}
							section="end"
							index={idx}
							sectionLength={barLayout.layout.end.length}
							{monitorConnector}
							multiMonitor={targetMonitors.length > 1}
							autoOpenCc={autoOpenCc && i === 0}
						/>
					{/each}
				</box>
			</centerbox>
		</window>
	{/if}
	<ShellBoundary name="Wallpaper" variant="overlay"><WallpaperBackdrop {monitor} /></ShellBoundary>
	<ShellBoundary name="Overview" variant="overlay"><OverviewBackdrop {monitor} /></ShellBoundary>
{/each}

<!-- Native Shell Overlays: Popups, Toasts, OSD, Power Menu, Polkit & Session Lockscreen -->
<ShellBoundary name="NotificationPopups" variant="overlay"><NotificationPopups monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="ToastOverlay" variant="overlay"><ToastOverlay monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="OsdOverlay" variant="overlay"><OsdOverlay monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="PowerMenuOverlay" variant="overlay"><PowerMenuOverlay monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="PolkitOverlay" variant="overlay"><PolkitOverlay monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="CaptureToolbar" variant="overlay"><CaptureToolbar monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="WallpaperOverlay" variant="overlay"><WallpaperOverlay monitor={activeMonitor} /></ShellBoundary>
<ShellBoundary name="LockScreen" variant="overlay"><LockScreen /></ShellBoundary>
