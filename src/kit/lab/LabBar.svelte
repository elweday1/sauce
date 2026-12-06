<script lang="ts">
	/**
	 * Specialized LayerShell Bar Supporting Both Wayland-Principled Popover Modes (`src/kit/lab/LabBar.svelte`):
	 *
	 * 1. `xdg_popup`: Native GTK4 `<popover>` via `zwlr_layer_surface_v1::get_popup` with locked outer
	 *    width, shadow-compensated offset, native click-outside `autohide`, and `cascade-popdown`.
	 * 2. `Corner Layer`: Persistent, independent corner/edge-anchored `LayerSurface` panels
	 *    (HyprPanel / SwayNC pattern) without fullscreen overlays or scrim grabs, with nested `KitSelect`s
	 *    still using native `xdg_popup`.
	 */
	import { blurTarget } from '#ui/theme';
	import type { AnchorPlacement } from '../anchoring.ts';
	import KitButton from '../KitButton.svelte';
	import KitCanvas from '../KitCanvas.svelte';
	import KitGauge from '../KitGauge.svelte';
	import KitIcon from '../KitIcon.svelte';
	import KitInput from '../KitInput.svelte';
	import KitPopover from '../KitPopover.svelte';
	import KitRow from '../KitRow.svelte';
	import KitSegmented from '../KitSegmented.svelte';
	import KitSelect from '../KitSelect.svelte';
	import KitSlider from '../KitSlider.svelte';
	import KitTile from '../KitTile.svelte';
	import LayerSurface from '../LayerSurface.svelte';
	import type { KitCanvasDrawContext } from '../types.ts';
	import { labState } from './lab-state.svelte.ts';
	import { POPUP_ANIM_PRESETS } from './niri-popup-anim.ts';

	const activeAnimMeta = $derived(
		POPUP_ANIM_PRESETS.find((p) => p.id === labState.popupAnim) ?? POPUP_ANIM_PRESETS[1]
	);

	let leftTrigger: any = $state(null);
	let centerTrigger: any = $state(null);
	let rightTrigger: any = $state(null);

	const isVertical = $derived(labState.barEdge === 'left' || labState.barEdge === 'right');

	const barAnchorStr = $derived.by(() => {
		switch (labState.barEdge) {
			case 'top':
				return 'top left right';
			case 'bottom':
				return 'bottom left right';
			case 'left':
				return 'left top bottom';
			case 'right':
				return 'right top bottom';
		}
	});

	const leftPlacement = $derived<AnchorPlacement>(
		labState.barEdge === 'top'
			? 'bottom-start'
			: labState.barEdge === 'bottom'
				? 'top-start'
				: labState.barEdge === 'left'
					? 'right-start'
					: 'left-start'
	);

	const centerPlacement = $derived<AnchorPlacement>(
		labState.barEdge === 'top'
			? 'bottom'
			: labState.barEdge === 'bottom'
				? 'top'
				: labState.barEdge === 'left'
					? 'right'
					: 'left'
	);

	const rightPlacement = $derived<AnchorPlacement>(
		labState.barEdge === 'top'
			? 'bottom-end'
			: labState.barEdge === 'bottom'
				? 'top-end'
				: labState.barEdge === 'left'
					? 'right-end'
					: 'left-end'
	);

	const cornerLeftAnchor = $derived(
		labState.barEdge === 'bottom'
			? 'bottom left'
			: labState.barEdge === 'top'
				? 'top left'
				: labState.barEdge === 'left'
					? 'left top'
					: 'right top'
	);

	const cornerCenterAnchor = $derived(
		labState.barEdge === 'bottom'
			? 'bottom'
			: labState.barEdge === 'top'
				? 'top'
				: labState.barEdge === 'left'
					? 'left'
					: 'right'
	);

	const cornerRightAnchor = $derived(
		labState.barEdge === 'bottom'
			? 'bottom right'
			: labState.barEdge === 'top'
				? 'top right'
				: labState.barEdge === 'left'
					? 'left bottom'
					: 'right bottom'
	);

	const cornerMargins = $derived({
		top: labState.barEdge === 'top' ? 68 : 14,
		bottom: labState.barEdge === 'bottom' ? 68 : 14,
		left: labState.barEdge === 'left' ? 76 : 14,
		right: labState.barEdge === 'right' ? 76 : 14
	});

	const blurRadiusToken = $derived(labState.appliedTheme.blurEnabled ? 'bar' : 0);

	const TRACKS = [
		{ value: '0' as const, label: 'Midnight Telemetry', artist: 'Lamina Synth · FLAC', icon: 'album' },
		{ value: '1' as const, label: 'OKLCH Drift (Dub Mix)', artist: 'Sauce Audio Lab', icon: 'music_note' },
		{ value: '2' as const, label: 'Zero Frame Drops', artist: 'Wayland Collective', icon: 'graphic_eq' }
	];

	const activeTrack = $derived(TRACKS.find((t) => t.value === labState.mediaTrackIdx) ?? TRACKS[0]);

	const filteredNotifications = $derived.by(() => {
		const q = labState.notifQuery.trim().toLowerCase();
		return labState.notifications.filter((n) => {
			if (labState.notifFilter === 'unread' && !n.unread) return false;
			if (labState.notifFilter === 'alerts' && !n.urgent) return false;
			if (!q) return true;
			return (
				n.app.toLowerCase().includes(q) ||
				n.title.toLowerCase().includes(q) ||
				n.body.toLowerCase().includes(q)
			);
		});
	});

	const unreadCount = $derived(labState.notifications.filter((n) => n.unread).length);

	function toggleBarPanel(which: 'left' | 'center' | 'right'): void {
		if (labState.panelMode === 'corner') {
			labState.openCornerPanel(which);
			return;
		}
		if (which === 'left') labState.leftPopoverOpen = !labState.leftPopoverOpen;
		else if (which === 'center') labState.centerPopoverOpen = !labState.centerPopoverOpen;
		else labState.rightPopoverOpen = !labState.rightPopoverOpen;
	}

	function drawMiniVu(ctx: KitCanvasDrawContext): void {
		const { cr, width, height, elapsed, palette } = ctx;
		const [pr, pg, pb] = palette.primary;
		const [fgR, fgG, fgB] = palette.fg;
		const bars = 6;
		const gap = 3;
		const bw = Math.max(2, (width - gap * (bars - 1)) / bars);
		const amp = labState.muted || !labState.mediaPlaying
			? 0.08
			: (labState.volume / 100) * (1 + labState.audioBoost * 0.3);

		for (let i = 0; i < bars; i++) {
			const x = i * (bw + gap);
			const wave = 0.5 + 0.5 * Math.sin(elapsed * 5.8 + i * 0.95);
			const frac = labState.muted || !labState.mediaPlaying
				? 0.14
				: Math.min(1, Math.max(0.14, 0.16 + 0.84 * wave * amp));
			const h = Math.max(3, height * frac);
			cr.setSourceRGBA(labState.muted ? fgR : pr, labState.muted ? fgG : pg, labState.muted ? fgB : pb, labState.muted ? 0.35 : 0.95);
			cr.rectangle(x, height - h, bw, h);
			cr.fill();
		}
	}

	function drawMediaDeckSpectrum(ctx: KitCanvasDrawContext): void {
		const { cr, width, height, elapsed, palette } = ctx;
		const [pr, pg, pb] = palette.primary;
		const [sr, sg, sb] = palette.secondary;
		const bars = 18;
		const gap = 4;
		const bw = Math.max(3, (width - gap * (bars - 1)) / bars);
		const gain = labState.muted || !labState.mediaPlaying ? 0.1 : labState.volume / 100;

		for (let i = 0; i < bars; i++) {
			const t = i / (bars - 1);
			const wave = 0.5 + 0.5 * Math.sin(elapsed * 6.2 + i * 0.6);
			const h = Math.max(4, height * Math.min(0.95, (0.14 + wave * 0.82) * gain));
			cr.setSourceRGBA(pr + (sr - pr) * t, pg + (sg - pg) * t, pb + (sb - pb) * t, 0.9);
			cr.rectangle(i * (bw + gap), height - h, bw, h);
			cr.fill();
		}
	}

	function fmtTime(sec: number): string {
		const m = Math.floor(sec / 60);
		const s = Math.floor(sec % 60);
		return `${m}:${s < 10 ? '0' : ''}${s}`;
	}
</script>

{#snippet controlCenterBody()}
	<box orientation="vertical" spacing={10} hexpand={true}>
		<box orientation="horizontal" spacing={8} valign="center">
			<KitIcon name="dashboard" size={18} filled={true} />
			<label label="Bento Control Center" class="kit-section-heading" hexpand={true} xalign={0} />
			<box class="kit-badge accent">
				<label label={labState.appliedTheme.id.toUpperCase()} class="kit-mono" />
			</box>
		</box>

		<!-- 2x3 Interactive Grid of KitTiles + Right-Click Context Menus -->
		<grid column-spacing={8} row-spacing={8}>
			<KitTile
				col={0}
				row={0}
				colspan={2}
				icon={labState.wifiEnabled ? 'wifi' : 'wifi_off'}
				title="Wi-Fi · {labState.wifiEnabled ? labState.wifiSsid : 'Disconnected'}"
				subtitle={labState.wifiEnabled ? 'Right-click tile or click chevron to configure' : 'Disabled'}
				active={labState.wifiEnabled}
				expandable={true}
				bind:expanded={labState.wifiExpanded}
				menuItems={[
					{
						id: 'wifi-toggle',
						label: labState.wifiEnabled ? 'Disconnect Wi-Fi' : 'Enable Wi-Fi',
						icon: 'wifi',
						onSelect: () => (labState.wifiEnabled = !labState.wifiEnabled)
					},
					{
						id: 'wifi-diag',
						label: 'Copy Diagnostics',
						icon: 'content_copy',
						shortcut: 'Ctrl+C',
						onSelect: () => labState.showToast('Copied Wi-Fi diagnostics')
					}
				]}
				onclick={() => (labState.wifiEnabled = !labState.wifiEnabled)}
			>
				<KitSelect
					bind:value={labState.wifiSsid}
					options={[
						{ value: 'Sauce-5G', label: 'Sauce-5G (Wi-Fi 6E)', icon: 'wifi' },
						{ value: 'Studio-Mesh', label: 'Studio-Mesh (Lab)', icon: 'router' },
						{ value: 'Guest-Net', label: 'Guest-Net (2.4 GHz)', icon: 'public' }
					]}
				/>
				<KitInput
					bind:value={labState.wifiPassword}
					type="password"
					placeholder="Network passphrase (optional)"
					clearable={true}
					onenter={() => {
						labState.wifiExpanded = false;
						labState.showToast(`Joined ${labState.wifiSsid}`);
					}}
				/>
			</KitTile>

			<KitTile
				col={0}
				row={1}
				icon={labState.btEnabled ? 'bluetooth_connected' : 'bluetooth_disabled'}
				title="Bluetooth"
				subtitle={labState.btEnabled ? '2 devices' : 'Off'}
				active={labState.btEnabled}
				onclick={() => (labState.btEnabled = !labState.btEnabled)}
			/>

			<KitTile
				col={1}
				row={1}
				icon={labState.dnd ? 'do_not_disturb_on' : 'notifications'}
				title="Quiet Hours"
				subtitle={labState.dnd ? 'DND On' : 'Alerts Active'}
				active={labState.dnd}
				onclick={() => (labState.dnd = !labState.dnd)}
			/>

			<KitTile
				col={0}
				row={2}
				colspan={2}
				icon={labState.nightLight ? 'bedtime' : 'light_mode'}
				title="Night Light Warmth"
				subtitle={labState.nightLight ? 'Warm 4200K active' : 'Daylight 6500K'}
				active={labState.nightLight}
				onclick={() => (labState.nightLight = !labState.nightLight)}
			/>
		</grid>

		<!-- Audio & Brightness Sliders -->
		<box class="kit-surface" orientation="vertical" spacing={8}>
			<box orientation="horizontal" spacing={8} valign="center">
				<KitButton
					size="sm"
					variant="ghost"
					icon={labState.muted ? 'volume_off' : 'volume_up'}
					onclick={() => (labState.muted = !labState.muted)}
				/>
				<KitSlider bind:value={labState.volume} step={2} label="Master volume" />
				<label label="{labState.muted ? 'Mute' : `${labState.volume}%`}" class="kit-mono kit-muted" width-request={36} xalign={1} />
			</box>
			<box orientation="horizontal" spacing={8} valign="center">
				<KitButton
					size="sm"
					variant="ghost"
					icon="brightness_6"
					onclick={() => (labState.brightness = 80)}
				/>
				<KitSlider bind:value={labState.brightness} step={2} label="Display brightness" />
				<label label="{labState.brightness}%" class="kit-mono kit-muted" width-request={36} xalign={1} />
			</box>
		</box>

		<!-- Nested KitSelect Cascade Test -->
		<KitRow title="Audio Output" icon="headphones">
			{#snippet suffix()}
				<KitSelect
					reduceMotion={labState.appliedTheme.instant}
					bind:value={labState.audioSink}
					options={[
						{ value: 'headphones', label: 'Studio Cans', description: 'USB-C DAC 24-bit/96kHz', icon: 'headphones' },
						{ value: 'speakers', label: 'Desk Monitors', description: 'Balanced Analog Out', icon: 'speaker' },
						{ value: 'hdmi', label: 'DP-1 Audio', description: 'Ultrawide HDMI', icon: 'tv' }
					]}
				/>
			{/snippet}
		</KitRow>

		<KitRow title="Power Profile" icon="bolt">
			{#snippet suffix()}
				<KitSelect
					reduceMotion={labState.appliedTheme.instant}
					bind:value={labState.powerProfile}
					options={[
						{ value: 'saver', label: 'Power Saver', icon: 'battery_saver' },
						{ value: 'balanced', label: 'Balanced', icon: 'balance' },
						{ value: 'performance', label: 'Performance', icon: 'speed' }
					]}
				/>
			{/snippet}
		</KitRow>

		<!-- Live Telemetry Gauges -->
		<box class="kit-surface" orientation="horizontal" spacing={10} halign="center">
			<KitGauge value={labState.cpuLoad} label="CPU" size={64} reduceMotion={labState.appliedTheme.instant} />
			<KitGauge value={labState.gpuLoad} label="GPU" size={64} reduceMotion={labState.appliedTheme.instant} />
			<KitGauge value={labState.ramLoad} label="RAM" size={64} reduceMotion={labState.appliedTheme.instant} />
		</box>
	</box>
{/snippet}

{#snippet mediaDeckBody()}
	<box orientation="vertical" spacing={10} hexpand={true}>
		<box orientation="horizontal" spacing={10} valign="center">
			<box class="kit-badge accent">
				<KitIcon name="album" size={16} />
			</box>
			<box orientation="vertical" spacing={1} hexpand={true}>
				<label label={activeTrack.label} class="kit-section-heading" xalign={0} ellipsize="end" />
				<label label={activeTrack.artist} class="kit-row-subtitle" xalign={0} ellipsize="end" />
			</box>
			<KitSelect
				bind:value={labState.mediaTrackIdx}
				options={TRACKS}
				reduceMotion={labState.appliedTheme.instant}
			/>
		</box>

		<box class="kit-canvas-frame" orientation="vertical" spacing={6}>
			<KitCanvas
				height={54}
				paused={labState.canvasPaused || !labState.mediaPlaying}
				label="Media spectrum"
				onDraw={drawMediaDeckSpectrum}
			/>
		</box>

		<!-- Scrubber + Transport -->
		<box orientation="horizontal" spacing={8} valign="center">
			<label label={fmtTime(labState.mediaProgress)} class="kit-mono kit-muted" />
			<KitSlider bind:value={labState.mediaProgress} max={148} step={1} label="Seek" />
			<label label="2:28" class="kit-mono kit-muted" />
		</box>

		<box orientation="horizontal" spacing={8} halign="center" valign="center">
			<KitButton size="sm" variant="ghost" icon="shuffle" onclick={() => labState.triggerAudioBurst()} />
			<KitButton
				size="sm"
				variant="ghost"
				icon="skip_previous"
				onclick={() => (labState.mediaTrackIdx = labState.mediaTrackIdx === '0' ? '2' : '0')}
			/>
			<KitButton
				variant="primary"
				icon={labState.mediaPlaying ? 'pause' : 'play_arrow'}
				label={labState.mediaPlaying ? 'Pause' : 'Play'}
				onclick={() => (labState.mediaPlaying = !labState.mediaPlaying)}
			/>
			<KitButton
				size="sm"
				variant="ghost"
				icon="skip_next"
				onclick={() => (labState.mediaTrackIdx = labState.mediaTrackIdx === '2' ? '0' : '2')}
			/>
			<KitButton size="sm" variant="ghost" icon="bolt" onclick={() => labState.triggerAudioBurst()} />
		</box>

		<!-- Per-App Mixer Streams -->
		<box class="kit-surface" orientation="vertical" spacing={8}>
			<label label="PER-APP MIXER STREAMS" class="kit-group-title" xalign={0} />
			<box orientation="horizontal" spacing={8} valign="center">
				<KitIcon name="music_note" size={15} />
				<label label="Spotify" width-request={64} xalign={0} />
				<KitSlider bind:value={labState.appSpotify} label="Spotify volume" />
				<label label="{labState.appSpotify}%" class="kit-mono kit-muted" width-request={34} xalign={1} />
			</box>
			<box orientation="horizontal" spacing={8} valign="center">
				<KitIcon name="public" size={15} />
				<label label="Browser" width-request={64} xalign={0} />
				<KitSlider bind:value={labState.appBrowser} label="Browser volume" />
				<label label="{labState.appBrowser}%" class="kit-mono kit-muted" width-request={34} xalign={1} />
			</box>
			<box orientation="horizontal" spacing={8} valign="center">
				<KitIcon name="headset_mic" size={15} />
				<label label="Discord" width-request={64} xalign={0} />
				<KitSlider bind:value={labState.appDiscord} label="Discord volume" />
				<label label="{labState.appDiscord}%" class="kit-mono kit-muted" width-request={34} xalign={1} />
			</box>
		</box>
	</box>
{/snippet}

{#snippet notificationsBody()}
	<box orientation="vertical" spacing={10} hexpand={true}>
		<box orientation="horizontal" spacing={8} valign="center">
			<KitIcon name="notifications_active" size={18} />
			<label label="Notification Center" class="kit-section-heading" hexpand={true} xalign={0} />
			{#if unreadCount > 0}
				<box class="kit-badge accent">
					<label label="{unreadCount} new" />
				</box>
			{/if}
			<KitButton
				size="sm"
				variant="ghost"
				icon="clear_all"
				label="Clear"
				disabled={labState.notifications.length === 0}
				onclick={() => labState.clearAllNotifications()}
			/>
		</box>

		<KitInput
			bind:value={labState.notifQuery}
			type="search"
			placeholder="Filter notifications…"
			clearable={true}
		/>

		<KitSegmented
			bind:value={labState.notifFilter}
			options={[
				{ value: 'all', label: 'All' },
				{ value: 'unread', label: 'Unread' },
				{ value: 'alerts', label: 'Alerts' }
			]}
		/>

		{#if filteredNotifications.length === 0}
			<box class="kit-surface" orientation="vertical" spacing={8} halign="center">
				<label label="No notifications match filter" class="kit-row-subtitle" />
				<KitButton
					size="sm"
					label="Restore Sample Inbox"
					icon="refresh"
					onclick={() => labState.resetNotifications()}
				/>
			</box>
		{:else}
			{#each filteredNotifications as notif (notif.id)}
				<box class="kit-surface" orientation="vertical" spacing={6}>
					<box orientation="horizontal" spacing={8} valign="center">
						<KitIcon name={notif.icon} size={17} />
						<label label={notif.app} class="kit-badge" />
						<label label={notif.time} class="kit-mono kit-muted" hexpand={true} xalign={1} />
						<KitButton
							size="sm"
							variant="ghost"
							icon="close"
							onclick={() => labState.dismissNotification(notif.id)}
						/>
					</box>
					<label label={notif.title} class="kit-row-title" xalign={0} wrap={true} />
					<label label={notif.body} class="kit-row-subtitle" xalign={0} wrap={true} />
					{#if notif.app === 'Messages'}
						<box orientation="horizontal" spacing={6} valign="center">
							<KitInput
								bind:value={notif.replyDraft}
								placeholder="Quick reply…"
								onenter={(txt) => {
									if (!txt.trim()) return;
									labState.showToast(`Sent reply: "${txt.trim()}"`, { icon: 'send' });
									notif.replyDraft = '';
									notif.unread = false;
								}}
							/>
							<KitButton
								size="sm"
								variant="primary"
								icon="send"
								onclick={() => {
									if (!notif.replyDraft.trim()) return;
									labState.showToast(`Sent reply: "${notif.replyDraft.trim()}"`, { icon: 'send' });
									notif.replyDraft = '';
									notif.unread = false;
								}}
							/>
						</box>
					{/if}
				</box>
			{/each}
		{/if}
	</box>
{/snippet}

<LayerSurface
	namespace="sauce-kit-lab-bar"
	class={labState.highContrast ? 'high-contrast' : ''}
	layer="top"
	anchor={barAnchorStr}
	exclusivity="exclusive"
	exclusiveEdge={labState.barEdge}
	keymode="on-demand"
	hostPopovers={true}
	marginTop={6}
	marginBottom={6}
	marginLeft={8}
	marginRight={8}
	blur={labState.appliedTheme.blurEnabled}
	reduceMotion={labState.appliedTheme.instant}
>
	<centerbox
		class="kit-bar-surface"
		orientation={isVertical ? 'vertical' : 'horizontal'}
		hexpand={!isVertical}
		vexpand={isVertical}
		height-request={isVertical ? undefined : 46}
		width-request={isVertical ? 54 : undefined}
		{@attach labState.appliedTheme.blurEnabled ? blurTarget(blurRadiusToken) : () => {}}
	>
		<!-- START: Bento Control Center Trigger -->
		<box type="start" orientation={isVertical ? 'vertical' : 'horizontal'} spacing={6} valign="center" halign="center">
			<KitButton
				size="sm"
				icon="dashboard"
				label={isVertical ? undefined : 'Control Center'}
				active={labState.leftPopoverOpen}
				onWidgetRef={(w) => (leftTrigger = w)}
				onclick={() => toggleBarPanel('left')}
			/>
			{#if labState.panelMode === 'xdg'}
				<KitPopover
					bind:open={labState.leftPopoverOpen}
					anchorWidget={leftTrigger}
					placement={leftPlacement}
					offsetPx={12}
					blur={labState.appliedTheme.blurEnabled}
					reduceMotion={labState.appliedTheme.instant}
					highContrast={labState.highContrast}
					width={408}
					maxHeight={620}
				>
					{@render controlCenterBody()}
				</KitPopover>
			{/if}

			{#if !isVertical}
				<box class="kit-badge accent" valign="center">
					<label label="KIT · {labState.appliedTheme.id}" />
				</box>
			{/if}
		</box>

		<!-- CENTER: Media & Audio Mixer Deck Trigger -->
		<box type="center" orientation={isVertical ? 'vertical' : 'horizontal'} spacing={8} valign="center" halign="center">
			<box class="kit-canvas-frame" valign="center" halign="center">
				<KitCanvas
					width={isVertical ? 34 : 52}
					height={20}
					paused={labState.canvasPaused}
					label="Mini audio level meter"
					onDraw={drawMiniVu}
					onFps={(fps) => (labState.barCanvasFps = fps)}
				/>
			</box>

			<KitButton
				size="sm"
				icon={labState.mediaPlaying ? 'graphic_eq' : 'pause'}
				label={isVertical ? undefined : `${activeTrack.label} · ${labState.volume}%`}
				active={labState.centerPopoverOpen}
				onWidgetRef={(w) => (centerTrigger = w)}
				onclick={() => toggleBarPanel('center')}
			/>
			{#if labState.panelMode === 'xdg'}
				<KitPopover
					bind:open={labState.centerPopoverOpen}
					anchorWidget={centerTrigger}
					placement={centerPlacement}
					offsetPx={12}
					blur={labState.appliedTheme.blurEnabled}
					reduceMotion={labState.appliedTheme.instant}
					highContrast={labState.highContrast}
					width={368}
					maxHeight={560}
				>
					{@render mediaDeckBody()}
				</KitPopover>
			{/if}
		</box>

		<!-- END: Live Mode Toggles + Notifications Trigger -->
		<box type="end" orientation={isVertical ? 'vertical' : 'horizontal'} spacing={6} valign="center" halign="center">
			{#if !isVertical}
				<KitButton
					size="sm"
					variant="ghost"
					icon={labState.panelMode === 'xdg' ? 'picture_in_picture_alt' : 'dock_to_bottom'}
					label={labState.panelMode === 'xdg' ? 'xdg_popup' : 'Corner Layer'}
					onclick={() => labState.setPanelMode(labState.panelMode === 'xdg' ? 'corner' : 'xdg')}
				/>
				<KitButton
					size="sm"
					variant="ghost"
					icon="auto_awesome"
					label="Anim: {activeAnimMeta.shortLabel}"
					onclick={() => labState.cyclePopupAnim()}
				/>
				<KitButton
					size="sm"
					variant="ghost"
					icon={labState.appliedTheme.instant ? 'bolt' : 'animation'}
					label={labState.appliedTheme.instant ? '0ms' : 'smooth'}
					onclick={() =>
						labState.setMotion(labState.motionMode === 'instant' ? 'smooth' : 'instant')}
				/>
				<KitButton
					size="sm"
					variant="ghost"
					icon={labState.mode === 'dark' ? 'dark_mode' : 'light_mode'}
					label={labState.mode === 'dark' ? 'Dark' : 'Light'}
					onclick={() =>
						labState.setMode(labState.mode === 'dark' ? 'light' : 'dark')}
				/>
			{/if}

			<KitButton
				size="sm"
				icon="notifications"
				label={isVertical ? undefined : `Inbox (${labState.notifications.length})`}
				active={labState.rightPopoverOpen}
				onWidgetRef={(w) => (rightTrigger = w)}
				onclick={() => toggleBarPanel('right')}
			/>
			{#if labState.panelMode === 'xdg'}
				<KitPopover
					bind:open={labState.rightPopoverOpen}
					anchorWidget={rightTrigger}
					placement={rightPlacement}
					offsetPx={12}
					blur={labState.appliedTheme.blurEnabled}
					reduceMotion={labState.appliedTheme.instant}
					highContrast={labState.highContrast}
					width={368}
					maxHeight={560}
				>
					{@render notificationsBody()}
				</KitPopover>
			{/if}
		</box>
	</centerbox>
</LayerSurface>

{#if labState.panelMode === 'corner'}
	<LayerSurface
		namespace="sauce-kit-panel-left"
		layer="top"
		anchor={cornerLeftAnchor}
		exclusivity="ignore"
		keymode="on-demand"
		resizable={false}
		marginTop={cornerMargins.top}
		marginBottom={cornerMargins.bottom}
		marginLeft={cornerMargins.left}
		marginRight={cornerMargins.right}
		blur={labState.appliedTheme.blurEnabled}
		reduceMotion={labState.appliedTheme.instant}
		open={labState.leftPopoverOpen}
		onEscape={() => (labState.leftPopoverOpen = false)}
	>
		<box
			orientation="vertical"
			spacing={0}
			width-request={408}
			class="kit-popover-card {labState.highContrast ? 'high-contrast' : ''}"
			{@attach labState.appliedTheme.blurEnabled ? blurTarget('popover') : () => {}}
		>
			<scrolledwindow
				hexpand={true}
				propagate-natural-width={false}
				propagate-natural-height={true}
				max-content-height={620}
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
			>
				{@render controlCenterBody()}
			</scrolledwindow>
		</box>
	</LayerSurface>

	<LayerSurface
		namespace="sauce-kit-panel-center"
		layer="top"
		anchor={cornerCenterAnchor}
		exclusivity="ignore"
		keymode="on-demand"
		resizable={false}
		marginTop={cornerMargins.top}
		marginBottom={cornerMargins.bottom}
		marginLeft={cornerMargins.left}
		marginRight={cornerMargins.right}
		blur={labState.appliedTheme.blurEnabled}
		reduceMotion={labState.appliedTheme.instant}
		open={labState.centerPopoverOpen}
		onEscape={() => (labState.centerPopoverOpen = false)}
	>
		<box
			orientation="vertical"
			spacing={0}
			width-request={368}
			class="kit-popover-card {labState.highContrast ? 'high-contrast' : ''}"
			{@attach labState.appliedTheme.blurEnabled ? blurTarget('popover') : () => {}}
		>
			<scrolledwindow
				hexpand={true}
				propagate-natural-width={false}
				propagate-natural-height={true}
				max-content-height={560}
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
			>
				{@render mediaDeckBody()}
			</scrolledwindow>
		</box>
	</LayerSurface>

	<LayerSurface
		namespace="sauce-kit-panel-right"
		layer="top"
		anchor={cornerRightAnchor}
		exclusivity="ignore"
		keymode="on-demand"
		resizable={false}
		marginTop={cornerMargins.top}
		marginBottom={cornerMargins.bottom}
		marginLeft={cornerMargins.left}
		marginRight={cornerMargins.right}
		blur={labState.appliedTheme.blurEnabled}
		reduceMotion={labState.appliedTheme.instant}
		open={labState.rightPopoverOpen}
		onEscape={() => (labState.rightPopoverOpen = false)}
	>
		<box
			orientation="vertical"
			spacing={0}
			width-request={368}
			class="kit-popover-card {labState.highContrast ? 'high-contrast' : ''}"
			{@attach labState.appliedTheme.blurEnabled ? blurTarget('popover') : () => {}}
		>
			<scrolledwindow
				hexpand={true}
				propagate-natural-width={false}
				propagate-natural-height={true}
				max-content-height={560}
				hscrollbar-policy="never"
				vscrollbar-policy="automatic"
			>
				{@render notificationsBody()}
			</scrolledwindow>
		</box>
	</LayerSurface>
{/if}
