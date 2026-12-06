<script lang="ts">
	/**
	 * Sauce Kit Complex Multi-Pane Workbench (`src/kit/lab/LabWindow.svelte`).
	 *
	 * Replaces the simple list demo with a full Libadwaita-style split desktop shell workbench:
	 * 1. Command Palette (Spotlight fuzzy search + dual-pane inspector + context menus)
	 * 2. Display Studio (interactive draggable 2D Cairo monitor arranger + inspector)
	 * 3. Telemetry & Shader (3 spring gauges, live sparklines, interactive 2D XY pad + 60fps spectrum)
	 * 4. Inputs & Edge Cases (text/search/password/validation inputs, Cairo spring switches,
	 *    searchable select, right-click menus, 360px cropping/RTL/CJK/self-healing icons)
	 * 5. Theme & Layer Studio (5 real OKLCH themes, polarity, 0ms motion, backdrop toggle, bar edge)
	 */
	import { dragGesture } from '#ui/gestures';
	import { quitApp, ref, setup, SignalScope } from '#ui/surface';
	import { desktopStyle, sampleWidgetPalette } from '#ui/theme';
	import KitButton from '../KitButton.svelte';
	import KitCanvas from '../KitCanvas.svelte';
	import KitContextMenu from '../KitContextMenu.svelte';
	import KitGauge from '../KitGauge.svelte';
	import KitGroup from '../KitGroup.svelte';
	import KitIcon from '../KitIcon.svelte';
	import KitInput from '../KitInput.svelte';
	import KitPopover from '../KitPopover.svelte';
	import KitRow from '../KitRow.svelte';
	import KitSegmented from '../KitSegmented.svelte';
	import KitSelect from '../KitSelect.svelte';
	import KitSlider from '../KitSlider.svelte';
	import KitSparkline from '../KitSparkline.svelte';
	import KitSwitch from '../KitSwitch.svelte';
	import KitTabs from '../KitTabs.svelte';
	import KitToast from '../KitToast.svelte';
	import PopoverHost from '../PopoverHost.svelte';
	import type { KitCanvasDrawContext, KitMenuItem, KitTabItem } from '../types.ts';
	import LabDisplayArranger from './LabDisplayArranger.svelte';
	import { labState, type BarEdge, type LabTabId, type PopupAnimPreset } from './lab-state.svelte.ts';
	import { POPUP_ANIM_PRESETS } from './niri-popup-anim.ts';
	import { LAB_THEME_OPTIONS, type LabThemeId } from './theme-loader.ts';

	interface PaletteCmd {
		id: string;
		category: 'system' | 'layout' | 'media';
		title: string;
		subtitle: string;
		icon: string;
		shortcut: string;
		action: () => void;
	}

	const COMMANDS: PaletteCmd[] = [
		{
			id: 'cmd-toggle-blur',
			category: 'system',
			title: 'Toggle Demo Wallpaper Backdrop',
			subtitle: 'Switch the 0%-CPU background LayerSurface behind frosted glass bars and popovers',
			icon: 'wallpaper',
			shortcut: 'Super+W',
			action: () => {
				labState.wallpaperEnabled = !labState.wallpaperEnabled;
				labState.showToast(`Backdrop ${labState.wallpaperEnabled ? 'enabled' : 'disabled'}`);
			}
		},
		{
			id: 'cmd-cycle-theme',
			category: 'system',
			title: 'Cycle Theme Preset (Liquid Glass -> Brutalist)',
			subtitle: 'Recompiles live OKLCH tokens across CSS + Cairo widgets immediately',
			icon: 'palette',
			shortcut: 'Ctrl+T',
			action: () => {
				const order: LabThemeId[] = ['glass', 'minimal', 'brutalist', 'expressive', 'adwaita', 'editorial', 'phosphor'];
				const next = order[(order.indexOf(labState.themeId) + 1) % order.length];
				labState.setTheme(next);
				labState.showToast(`Theme -> ${labState.appliedTheme.label}`);
			}
		},
		{
			id: 'cmd-dock-top',
			category: 'layout',
			title: 'Dock LayerBar to Bottom / Top Edge',
			subtitle: 'Relocates Gtk4LayerShell exclusive edge anchors dynamically without restart',
			icon: 'dock_to_bottom',
			shortcut: 'Super+B',
			action: () => {
				const next: BarEdge = labState.barEdge === 'bottom' ? 'top' : 'bottom';
				labState.setBarEdge(next);
				labState.showToast(`Bar docked to ${next}`);
			}
		},
		{
			id: 'cmd-open-cc',
			category: 'layout',
			title: 'Open Bento Control Center Popover',
			subtitle: 'Summons native xdg_popup panel with Bento tiles and nested KitSelect cascades',
			icon: 'dashboard',
			shortcut: 'Super+A',
			action: () => (labState.leftPopoverOpen = true)
		},
		{
			id: 'cmd-audio-burst',
			category: 'media',
			title: 'Trigger Audio Spectrum Impulse Burst',
			subtitle: 'Drives 60fps Cairo visualizer envelope without affecting idle CPU',
			icon: 'graphic_eq',
			shortcut: 'Space',
			action: () => {
				labState.triggerAudioBurst();
				labState.showToast('Spectrum impulse fired', { icon: 'graphic_eq' });
			}
		},
		{
			id: 'cmd-clear-notifs',
			category: 'system',
			title: 'Clear Notifications (Undoable)',
			subtitle: 'Demonstrates overlay toast with instant undo rollback',
			icon: 'clear_all',
			shortcut: 'Super+Shift+C',
			action: () => labState.clearAllNotifications()
		}
	];

	const NAV_TABS: Array<KitTabItem<LabTabId>> = [
		{ id: 'palette', label: 'Command Palette', icon: 'terminal', badge: COMMANDS.length },
		{ id: 'displays', label: 'Display Studio', icon: 'monitor', badge: 3 },
		{ id: 'telemetry', label: 'Telemetry & Shader', icon: 'monitoring' },
		{ id: 'controls', label: 'Inputs & Edge Cases', icon: 'tune' },
		{ id: 'studio', label: 'Theme & LayerBar', icon: 'layers' }
	];

	let winPopOpenA = $state(false);
	let winTriggerA: any = $state(null);
	let ctxCardRef: any = $state(null);
	let ctxStatus = $state('Right-click anywhere inside this card');
	let xyPadArea: any = null;
	let rowExpanded = $state(false);
	let mediaPlayingLocal = $state(true);

	const isDark = $derived(labState.mode === 'dark');
	const isInstant = $derived(labState.motionMode === 'instant');

	const filteredCommands = $derived.by(() => {
		const q = labState.paletteQuery.trim().toLowerCase();
		return COMMANDS.filter((c) => {
			if (labState.paletteCategory !== 'all' && c.category !== labState.paletteCategory) return false;
			if (!q) return true;
			return (
				c.title.toLowerCase().includes(q) ||
				c.subtitle.toLowerCase().includes(q) ||
				c.shortcut.toLowerCase().includes(q)
			);
		});
	});

	const selectedCmd = $derived(
		COMMANDS.find((c) => c.id === labState.selectedCommandId) ?? filteredCommands[0] ?? COMMANDS[0]
	);

	const selectedMonitor = $derived(
		labState.monitors.find((m) => m.id === labState.selectedMonitorId) ?? labState.monitors[0]
	);

	const portError = $derived.by(() => {
		const raw = labState.inputPort.trim();
		if (!raw) return 'Port number is required (1–65535)';
		const n = Number(raw);
		if (!Number.isInteger(n) || n < 1 || n > 65535) {
			return 'Enter a valid TCP port between 1 and 65535';
		}
		return undefined;
	});

	const passwordStrength = $derived.by(() => {
		const len = labState.inputPassword.length;
		if (len === 0) return 'Empty';
		if (len < 6) return 'Weak';
		if (len < 12) return 'Good';
		return 'Strong';
	});

	const ctxMenuItems: KitMenuItem[] = [
		{ id: 'sec1', section: 'CONTEXT ACTIONS' },
		{
			id: 'ctx-copy',
			label: 'Copy Widget Tree',
			icon: 'content_copy',
			shortcut: 'Ctrl+C',
			onSelect: () => {
				ctxStatus = 'Executed: Copy Widget Tree';
				labState.showToast('Copied widget tree metadata');
			}
		},
		{
			id: 'ctx-pin',
			label: 'Pin Above Windows',
			icon: 'push_pin',
			checked: true,
			onSelect: () => (ctxStatus = 'Executed: Toggled Pin')
		},
		{ id: 'sep1', separator: true },
		{
			id: 'ctx-reset',
			label: 'Reset State',
			icon: 'restart_alt',
			danger: true,
			onSelect: () => {
				ctxStatus = 'State reset clean';
				labState.showToast('Reset state', { icon: 'restart_alt' });
			}
		}
	];

	function updateSelectedMonitor(patch: Partial<typeof selectedMonitor>): void {
		const id = selectedMonitor.id;
		labState.monitors = labState.monitors.map((m) => (m.id === id ? { ...m, ...patch } : m));
	}

	function drawSpectrumAndWave(ctx: KitCanvasDrawContext): void {
		const { cr, width, height, elapsed, dt, palette } = ctx;
		const [pr, pg, pb] = palette.primary;
		const [sr, sg, sb] = palette.secondary;
		const [fgR, fgG, fgB] = palette.fg;

		if (labState.audioBoost > 0) {
			labState.audioBoost = Math.max(0, labState.audioBoost - dt * 1.4);
		}

		cr.setSourceRGBA(fgR, fgG, fgB, 0.08);
		cr.setLineWidth(1);
		cr.moveTo(0, height * 0.5);
		cr.lineTo(width, height * 0.5);
		cr.stroke();

		const bars = 28;
		const gap = 4;
		const bw = Math.max(3, (width - gap * (bars - 1)) / bars);
		const gain = labState.muted ? 0.06 : (labState.volume / 100) * (1 + labState.audioBoost * 0.5);
		const freq = 2.5 + labState.xyX * 8;
		const harmonic = 0.2 + labState.xyY * 0.8;

		for (let i = 0; i < bars; i++) {
			const x = i * (bw + gap);
			const n1 = Math.sin(elapsed * freq + i * 0.44);
			const n2 = Math.cos(elapsed * (freq * 0.7) - i * 0.9) * harmonic;
			const norm = 0.48 + 0.32 * n1 + 0.2 * n2;
			const frac = labState.muted ? 0.08 : Math.min(0.95, Math.max(0.08, (0.1 + norm * 0.85) * gain));
			const h = Math.max(4, height * frac);
			const mix = i / (bars - 1);
			cr.setSourceRGBA(pr + (sr - pr) * mix, pg + (sg - pg) * mix, pb + (sb - pb) * mix, labState.muted ? 0.3 : 0.9);
			cr.rectangle(x, height - h, bw, h);
			cr.fill();
		}

		cr.setSourceRGBA(fgR, fgG, fgB, labState.muted ? 0.25 : 0.78);
		cr.setLineWidth(1.8);
		const samples = 56;
		for (let i = 0; i <= samples; i++) {
			const t = i / samples;
			const px = t * width;
			const env = Math.sin(t * Math.PI);
			const wave =
				Math.sin(t * (10 + labState.xyX * 18) + elapsed * 7.2) * 0.6 +
				Math.sin(t * 27 - elapsed * 10.5) * 0.4 * harmonic;
			const ampPx = labState.muted ? 1 : Math.min(height * 0.38, height * 0.34 * gain * env);
			const py = height * 0.42 + wave * ampPx;
			if (i === 0) cr.moveTo(px, py);
			else cr.lineTo(px, py);
		}
		cr.stroke();
	}

	function drawXyPad(w: any, cr: any, width: number, height: number): void {
		const pal = sampleWidgetPalette(w);
		const [fgR, fgG, fgB] = pal.fg;
		const [pr, pg, pb] = pal.primary;
		const [sr, sg, sb] = pal.secondary;

		cr.save();
		cr.setSourceRGBA(fgR, fgG, fgB, 0.1);
		cr.setLineWidth(1);
		cr.moveTo(width * 0.5, 0);
		cr.lineTo(width * 0.5, height);
		cr.moveTo(0, height * 0.5);
		cr.lineTo(width, height * 0.5);
		cr.stroke();

		const px = Math.max(10, Math.min(width - 10, labState.xyX * width));
		const py = Math.max(10, Math.min(height - 10, labState.xyY * height));

		// Crosshair guides
		cr.setSourceRGBA(pr, pg, pb, 0.36);
		cr.moveTo(px, 0);
		cr.lineTo(px, height);
		cr.moveTo(0, py);
		cr.lineTo(width, py);
		cr.stroke();

		// Glow + Puck
		cr.arc(px, py, 16, 0, Math.PI * 2);
		cr.setSourceRGBA(sr, sg, sb, 0.24);
		cr.fill();

		cr.arc(px, py, 7, 0, Math.PI * 2);
		cr.setSourceRGBA(pr, pg, pb, 0.98);
		cr.fill();

		const mono = desktopStyle.getToken<string>('typography.mono', 'JetBrains Mono');
		cr.selectFontFace(mono, 0, 1);
		cr.setFontSize(10.5);
		cr.setSourceRGBA(fgR, fgG, fgB, 0.78);
		cr.moveTo(8, 16);
		cr.showText(`FREQ ${(labState.xyX * 100).toFixed(0)}% · HARM ${(labState.xyY * 100).toFixed(0)}%`);
		cr.restore();
	}

	function updateXyFromCoords(nx: number, ny: number): void {
		const cw = Math.max(40, Number(xyPadArea?.get_width?.() ?? 200));
		const ch = Math.max(40, Number(xyPadArea?.get_height?.() ?? 160));
		labState.xyX = Math.max(0.05, Math.min(0.95, nx / cw));
		labState.xyY = Math.max(0.05, Math.min(0.95, ny / ch));
		xyPadArea?.queue_draw?.();
	}

	function attachXyPad() {
		return setup((w: any) => {
			xyPadArea = w;

			w.set_draw_func?.((widget: any, cr: any, width: number, height: number) => {
				drawXyPad(widget, cr, width, height);
			});

			return () => {
				if (xyPadArea === w) xyPadArea = null;
			};
		});
	}

	// Update live sparklines cleanly ONLY when Telemetry tab is active (0% idle CPU elsewhere)
	$effect(() => {
		if (labState.activeTab !== 'telemetry') return;
		const timerId = setInterval(() => {
			labState.pushTelemetrySample();
		}, 1100);
		return () => clearInterval(timerId);
	});

	function attachQuitOnClose() {
		return setup((win: any) => {
			const scope = new SignalScope();
			scope.connect(win, 'close-request', () => {
				try {
					quitApp();
				} catch {
					// ignore
				}
				return false;
			});
			return () => scope.dispose();
		});
	}
</script>

<window
	class="kit-window {labState.appliedTheme.instant ? 'reduce-motion' : ''} {labState.highContrast ? 'high-contrast' : ''}"
	title="Sauce Kit — Complex Shell Workbench"
	default-width={1080}
	default-height={760}
	{@attach attachQuitOnClose()}
>
	<PopoverHost reduceMotion={labState.appliedTheme.instant}>
		<overlay hexpand={true} vexpand={true}>
			<box type="child" orientation="horizontal" spacing={0} hexpand={true} vexpand={true}>
				<!-- LEFT NAVIGATION SIDEBAR -->
				<box orientation="vertical" spacing={12} width-request={232} vexpand={true} class="kit-sidebar">
					<box orientation="horizontal" spacing={8} valign="center">
						<KitIcon name="widgets" size={22} filled={true} />
						<box orientation="vertical" spacing={1} hexpand={true}>
							<label label="Sauce Kit" class="kit-section-heading" xalign={0} />
							<label label="{labState.appliedTheme.label} · {labState.mode}" class="kit-row-subtitle" xalign={0} ellipsize="end" />
						</box>
					</box>

					<KitTabs
						items={NAV_TABS}
						bind:value={labState.activeTab}
						orientation="vertical"
					/>

					<box vexpand={true} />

					<box class="kit-surface" orientation="vertical" spacing={6}>
						<box orientation="horizontal" spacing={6} valign="center">
							<label label="Bar Edge" class="kit-row-subtitle" hexpand={true} xalign={0} />
							<box class="kit-badge accent">
								<label label={labState.barEdge.toUpperCase()} class="kit-mono" />
							</box>
						</box>
						<box orientation="horizontal" spacing={6} valign="center">
							<label label="Spectrum FPS" class="kit-row-subtitle" hexpand={true} xalign={0} />
							<box class="kit-badge">
								<label label="{labState.canvasFps} fps" class="kit-mono" />
							</box>
						</box>
						<KitButton
							size="sm"
							icon="campaign"
							label="Trigger Undo Toast"
							onclick={() =>
								labState.showToast('Sample workspace snapshot saved', {
									icon: 'save',
									actionLabel: 'Undo',
									onAction: () => labState.dismissToast()
								})}
						/>
					</box>
				</box>

				<!-- RIGHT CONTENT PANE -->
				<scrolledwindow
					hexpand={true}
					vexpand={true}
					hscrollbar-policy="never"
					vscrollbar-policy="automatic"
				>
					<box
						orientation="vertical"
						spacing={16}
						margin-start={20}
						margin-end={20}
						margin-top={18}
						margin-bottom={72}
					>
						{#if labState.activeTab === 'palette'}
							<KitGroup
								title="SPOTLIGHT COMMAND PALETTE"
								description="Real Launcher-style fuzzy filter input, category segments, searchable scope select, and dual-pane command inspector."
							>
								<box orientation="vertical" spacing={10} padding={8}>
									<KitInput
										bind:value={labState.paletteQuery}
										type="search"
										placeholder="Search compositor actions, themes, layouts…"
										shortcutHint="Ctrl+K"
										clearable={true}
										onenter={() => selectedCmd?.action()}
									/>

									<box orientation="horizontal" spacing={10} valign="center">
										<KitSegmented
											bind:value={labState.paletteCategory}
											options={[
												{ value: 'all', label: 'All' },
												{ value: 'system', label: 'System' },
												{ value: 'layout', label: 'Layout' },
												{ value: 'media', label: 'Media' }
											]}
										/>
										<box hexpand={true} />
										<KitSelect
											bind:value={labState.paletteScope}
											reduceMotion={labState.appliedTheme.instant}
											options={[
												{ value: 'all', label: 'Scope: Everywhere', icon: 'apps' },
												{ value: 'compositor', label: 'Compositor', icon: 'layers' },
												{ value: 'theme', label: 'Theme Engine', icon: 'palette' },
												{ value: 'audio', label: 'PipeWire Audio', icon: 'volume_up' }
											]}
										/>
									</box>

									<box orientation="horizontal" spacing={12} hexpand={true}>
										<!-- Command List -->
										<box orientation="vertical" spacing={4} hexpand={true} class="kit-surface">
											{#if filteredCommands.length === 0}
												<label label="No commands match query" class="kit-row-subtitle" margin-y={16} xalign={0.5} />
											{:else}
												{#each filteredCommands as cmd (cmd.id)}
													<KitRow
														icon={cmd.icon}
														title={cmd.title}
														subtitle={cmd.subtitle}
														badge={cmd.shortcut}
														clickable={true}
														onclick={() => (labState.selectedCommandId = cmd.id)}
													/>
												{/each}
											{/if}
										</box>

										<!-- Detail Inspector -->
										<box orientation="vertical" spacing={10} width-request={270} class="kit-detail-pane">
											<box orientation="horizontal" spacing={8} valign="center">
												<KitIcon name={selectedCmd.icon} size={22} filled={true} />
												<label label={selectedCmd.category.toUpperCase()} class="kit-badge accent" />
												<box hexpand={true} />
												<box class="kit-kbd">
													<label label={selectedCmd.shortcut} class="kit-mono" />
												</box>
											</box>
											<label label={selectedCmd.title} class="kit-section-heading" xalign={0} wrap={true} />
											<label label={selectedCmd.subtitle} class="kit-row-subtitle" xalign={0} wrap={true} />
											<box vexpand={true} />
											<KitButton
												variant="primary"
												icon="play_arrow"
												label="Run Action"
												onclick={() => selectedCmd.action()}
											/>
											<KitButton
												variant="default"
												icon="content_copy"
												label="Copy Command ID"
												onclick={() => labState.showToast(`Copied "${selectedCmd.id}"`)}
											/>
										</box>
									</box>
								</box>
							</KitGroup>
						{:else if labState.activeTab === 'displays'}
							<KitGroup
								title="DISPLAY ARRANGEMENT STUDIO"
								description="Click a monitor to inspect it or drag across the magnetic grid to arrange physical outputs."
							>
								<box orientation="vertical" spacing={12} padding={8}>
									<LabDisplayArranger />

									<box class="kit-surface" orientation="vertical" spacing={10}>
										<box orientation="horizontal" spacing={8} valign="center">
											<KitIcon name="monitor" size={20} filled={true} />
											<label label={selectedMonitor.name} class="kit-section-heading" hexpand={true} xalign={0} />
											<box class="kit-badge">
												<label label="({selectedMonitor.x}, {selectedMonitor.y})" class="kit-mono" />
											</box>
										</box>

										<KitRow title="Fractional Scale & Refresh" subtitle="High-DPI UI scale and VSync panel refresh rate" icon="aspect_ratio">
											{#snippet suffix()}
												<box orientation="horizontal" spacing={8}>
													<KitSelect
														value={selectedMonitor.scale}
														options={[
															{ value: '1', label: '100% (1x)' },
															{ value: '1.25', label: '125% (1.25x)' },
															{ value: '1.5', label: '150% (1.5x)' },
															{ value: '2', label: '200% (2x)' }
														]}
														onchange={(v) => updateSelectedMonitor({ scale: v })}
													/>
													<KitSelect
														value={selectedMonitor.refreshHz}
														options={[
															{ value: '60', label: '60 Hz' },
															{ value: '120', label: '120 Hz' },
															{ value: '144', label: '144 Hz' },
															{ value: '180', label: '180 Hz' }
														]}
														onchange={(v) => updateSelectedMonitor({ refreshHz: v })}
													/>
												</box>
											{/snippet}
										</KitRow>

										<KitRow title="Transform / Rotation" subtitle="Matches Sauce Settings monitor orientation controls" icon="screen_rotation">
											{#snippet suffix()}
												<KitSegmented
													value={selectedMonitor.rotation}
													options={[
														{ value: '0', label: '0°' },
														{ value: '90', label: '90°' },
														{ value: '180', label: '180°' },
														{ value: '270', label: '270°' }
													]}
													onchange={(v) => updateSelectedMonitor({ rotation: v })}
												/>
											{/snippet}
										</KitRow>

										<KitRow title="Adaptive Sync (VRR)" subtitle="Variable refresh rate for zero-stutter frames" icon="speed">
											{#snippet suffix()}
												<KitSwitch
													checked={selectedMonitor.vrr}
													label="Enable VRR"
													onchange={(v) => updateSelectedMonitor({ vrr: v })}
												/>
											{/snippet}
										</KitRow>

										<KitRow title="Backlight Brightness" icon="brightness_high">
											{#snippet suffix()}
												<box orientation="horizontal" spacing={8} width-request={240} valign="center">
													<KitSlider
														value={selectedMonitor.brightness}
														onchange={(v) => updateSelectedMonitor({ brightness: v })}
														label="Monitor brightness"
													/>
													<label label="{selectedMonitor.brightness}%" class="kit-mono kit-muted" width-request={36} xalign={1} />
												</box>
											{/snippet}
										</KitRow>

										<box orientation="horizontal" spacing={8} halign="end">
											<KitButton
												variant="primary"
												icon="check"
												label="Apply Output Layout"
												onclick={() =>
													labState.showToast(`Applied ${selectedMonitor.id} (${selectedMonitor.scale}x @ ${selectedMonitor.refreshHz}Hz)`)}
											/>
										</box>
									</box>
								</box>
							</KitGroup>
						{:else if labState.activeTab === 'telemetry'}
							<KitGroup
								title="SYSTEM TELEMETRY & INTERACTIVE SHADER CANVAS"
								description="Spring-animated Cairo gauges, theme-adaptive Bezier sparklines, and live 2D XY pad driving a 60fps spectrum."
							>
								<box orientation="vertical" spacing={12} padding={8}>
									<!-- Top Strip: 3 Circular Gauges + 2 Sparklines -->
									<box orientation="horizontal" spacing={12} hexpand={true}>
										<box class="kit-surface" orientation="horizontal" spacing={14} valign="center">
											<KitGauge value={labState.cpuLoad} label="CPU" sublabel="4.4 GHz" size={86} />
											<KitGauge value={labState.gpuLoad} label="GPU" sublabel="Vulkan" size={86} />
											<KitGauge value={labState.ramLoad} label="RAM" sublabel="18.6 / 32G" size={86} />
										</box>
										<box orientation="vertical" spacing={8} hexpand={true}>
											<KitSparkline values={labState.cpuHistory} label="CPU Utilization" height={42} />
											<KitSparkline values={labState.gpuHistory} label="GPU Render Load" height={42} />
										</box>
									</box>

									<!-- Interactive 2D XY Pad + Reactive Visualizer -->
									<box orientation="horizontal" spacing={12} hexpand={true}>
										<box orientation="vertical" spacing={6} width-request={240} class="kit-surface">
											<label label="2D XY Shader Warp Pad" class="kit-row-title" xalign={0} />
											<box class="kit-canvas-frame">
												<drawingarea
													height-request={150}
													width-request={210}
													cursor="crosshair"
													{@attach attachXyPad()}
													{@attach dragGesture({
														onStart: (sx, sy) => updateXyFromCoords(sx, sy),
														onMove: (_dx, _dy, x, y) => updateXyFromCoords(x, y)
													})}
												/>
											</box>
										</box>

										<box orientation="vertical" spacing={8} hexpand={true} class="kit-surface">
											<box orientation="horizontal" spacing={8} valign="center">
												<label label="VSync Spectrum & Oscilloscope" class="kit-row-title" hexpand={true} xalign={0} />
												<KitButton size="sm" icon="bolt" label="Burst" onclick={() => labState.triggerAudioBurst()} />
												<KitButton
													size="sm"
													active={labState.canvasPaused}
													icon={labState.canvasPaused ? 'play_arrow' : 'pause'}
													label={labState.canvasPaused ? 'Resume' : 'Pause'}
													onclick={() => (labState.canvasPaused = !labState.canvasPaused)}
												/>
											</box>
											<box class="kit-canvas-frame" vexpand={true}>
												<KitCanvas
													height={120}
													paused={labState.canvasPaused}
													label="28-bar reactive spectrum"
													onDraw={drawSpectrumAndWave}
													onFps={(fps) => (labState.canvasFps = fps)}
												/>
											</box>
										</box>
									</box>
								</box>
							</KitGroup>
						{:else if labState.activeTab === 'controls'}
							<KitGroup
								title="INPUTS, SEARCHABLE SELECTS, CONTEXT MENUS & EDGE TORTURE"
								description="Rich form controls, Cairo spring switches, native right-click popovers, and narrow 360px RTL/CJK/cropping guards."
							>
								<box orientation="vertical" spacing={12} padding={8}>
									<box orientation="horizontal" spacing={12} hexpand={true}>
										<!-- Left Form Inputs Column -->
										<box orientation="vertical" spacing={10} hexpand={true} class="kit-surface">
											<label label="Text, Password & Validated Inputs" class="kit-section-heading" xalign={0} />

											<KitInput
												bind:value={labState.inputText}
												icon="edit"
												placeholder="Workspace identifier…"
												hint="Press Enter to trigger toast feedback"
												clearable={true}
												onenter={(v) => labState.showToast(`Saved "${v}"`)}
											/>

											<KitInput
												bind:value={labState.inputPassword}
												type="password"
												placeholder="Authentication secret…"
												hint="Password strength: {passwordStrength} · eye toggle keeps cursor intact"
											/>

											<KitInput
												bind:value={labState.inputPort}
												icon="lan"
												placeholder="Listening port (1–65535)"
												error={portError}
											/>

											<KitRow title="Searchable 8-Item Select" subtitle="Type inside popover to filter dynamically" icon="manage_search">
												{#snippet suffix()}
													<KitSelect
														bind:value={labState.paletteScope}
														searchable={true}
														reduceMotion={labState.appliedTheme.instant}
														options={[
															{ value: 'all', label: 'All Subsystems', icon: 'apps' },
															{ value: 'compositor', label: 'Niri Wayland Compositor', icon: 'layers' },
															{ value: 'theme', label: 'OKLCH Theme Engine', icon: 'palette' },
															{ value: 'audio', label: 'PipeWire Mixer', icon: 'volume_up' },
															{ value: 'network', label: 'NetworkManager Wi-Fi', icon: 'wifi' },
															{ value: 'bluetooth', label: 'BlueZ Agent', icon: 'bluetooth' },
															{ value: 'displays', label: 'Display Outputs', icon: 'monitor' },
															{ value: 'lockscreen', label: 'PAM Lock & Greeter', icon: 'lock' }
														]}
													/>
												{/snippet}
											</KitRow>
										</box>

										<!-- Right Switches, Context Menu & Cropping Column -->
										<box orientation="vertical" spacing={10} width-request={360} class="kit-surface">
											<box orientation="horizontal" spacing={8} valign="center">
												<label label="Cairo Spring Switches" class="kit-section-heading" hexpand={true} xalign={0} />
												<KitSwitch bind:checked={labState.muted} label="Mute toggle" />
												<KitSwitch bind:checked={labState.dnd} label="DND toggle" />
												<KitSwitch checked={true} disabled={true} label="Disabled switch" />
											</box>

											<!-- Right-click context menu card -->
											<box
												class="kit-canvas-frame"
												orientation="vertical"
												spacing={4}
												{@attach ref((w) => (ctxCardRef = w))}
											>
												<label label="Right-Click Context Menu Target" class="kit-row-title" xalign={0} />
												<label label={ctxStatus} class="kit-mono kit-row-subtitle" xalign={0} />
												<KitContextMenu items={ctxMenuItems} targetWidget={ctxCardRef} />
											</box>

											<!-- Constrained 360px RTL / CJK / 90° Badge & Broken Icon -->
											<KitRow
												icon="broken_nonexistent_notification_icon_xyz"
												title="Auto-Recovered Icon + مرحباً بك في إعدادات لوحة المفاتيح"
												subtitle="日本語テスト · 한국어 · Narrow crop guard 🔥"
												badge="90°"
												wrapSubtitle={true}
											/>

											<box orientation="horizontal" spacing={6} valign="center">
												<label label="1:39" class="kit-mono kit-muted" />
												<KitButton size="sm" variant="ghost" icon="skip_previous" />
												<KitButton
													variant="primary"
													icon={mediaPlayingLocal ? 'pause' : 'play_arrow'}
													onclick={() => (mediaPlayingLocal = !mediaPlayingLocal)}
												/>
												<KitButton size="sm" variant="ghost" icon="skip_next" />
												<box hexpand={true} />
												<KitButton
													size="sm"
													label="In-Window Popover"
													onWidgetRef={(w) => (winTriggerA = w)}
													onclick={() => (winPopOpenA = !winPopOpenA)}
												/>
												<KitPopover
													bind:open={winPopOpenA}
													anchorWidget={winTriggerA}
													placement="top-end"
													reduceMotion={labState.appliedTheme.instant}
													highContrast={labState.highContrast}
													width={320}
												>
													<box orientation="vertical" spacing={8} hexpand={true}>
														<label label="Native In-Window Popover" class="kit-section-heading" xalign={0} />
														<label
															label="Uses Gtk.Popover autohide — clicks outside or Escape close cleanly."
															class="kit-row-subtitle"
															wrap={true}
															xalign={0}
														/>
														<KitRow title="Mute Audio" icon="volume_off">
															{#snippet suffix()}
																<KitSwitch bind:checked={labState.muted} label="Popover switch" />
															{/snippet}
														</KitRow>
													</box>
												</KitPopover>
											</box>
										</box>
									</box>
								</box>
							</KitGroup>
						{:else}
							<KitGroup
								title="THEME PRESETS, POLARITY & LAYERSHELL CONTROL"
								description="Compiles all 5 Sauce manifests live, controls 0ms motion, demo blur wallpaper, and LayerBar screen edge."
							>
								<KitRow title="Theme Preset" subtitle="Compiled via resolveThemeAxes + compileThemeManifestCss" icon="palette">
									{#snippet suffix()}
										<KitSelect
											value={labState.themeId}
											reduceMotion={labState.appliedTheme.instant}
											options={LAB_THEME_OPTIONS.map((t) => ({
												value: t.value,
												label: t.label,
												description: t.blurDefault ? 'Translucent glass + Wayland blur' : 'Crisp zero-blur surface'
											}))}
											onchange={(v: LabThemeId) => labState.setTheme(v)}
										/>
									{/snippet}
								</KitRow>

								<KitRow title="Surface Polarity & Motion" subtitle="Instant mode snaps all CSS & spring animations to 0ms" icon="bolt">
									{#snippet suffix()}
										<box orientation="horizontal" spacing={8} valign="center">
											<label label="Dark" class="kit-row-subtitle" />
											<KitSwitch
												checked={isDark}
												label="Dark theme polarity"
												onchange={(next) => labState.setMode(next ? 'dark' : 'light')}
											/>
											<label label="0ms" class="kit-row-subtitle" />
											<KitSwitch
												checked={isInstant}
												label="Immediate 0ms motion"
												onchange={(next) => labState.setMotion(next ? 'instant' : 'smooth')}
											/>
										</box>
									{/snippet}
								</KitRow>

								<KitRow
									title="Compositor Popup Animation"
									subtitle="Live Niri popup-open / popup-close GLSL shaders & springs"
									icon="animation"
								>
									{#snippet suffix()}
										<KitSegmented
											value={labState.popupAnim}
											options={POPUP_ANIM_PRESETS.map((p) => ({
												value: p.id,
												label: p.shortLabel
											}))}
											onchange={(next: PopupAnimPreset) => labState.setPopupAnim(next)}
										/>
									{/snippet}
								</KitRow>

								<KitRow title="High Contrast (WCAG AAA)" subtitle="Solid surfaces, 2px borders, and maximum contrast across all controls" icon="contrast">
									{#snippet suffix()}
										<KitSwitch
											checked={labState.highContrast}
											label="High contrast mode"
											onchange={(next) => labState.setHighContrast(next)}
										/>
									{/snippet}
								</KitRow>

								<KitRow title="Demo Wallpaper Backdrop" subtitle="Toggle background LayerSurface behind frosted bars & popovers" icon="wallpaper">
									{#snippet suffix()}
										<KitSwitch
											bind:checked={labState.wallpaperEnabled}
											label="Demo wallpaper backdrop"
										/>
									{/snippet}
								</KitRow>

								<KitRow title="LayerBar Screen Edge" subtitle="Relocates the live LayerSurface panel to any monitor edge" icon="dock_to_right">
									{#snippet suffix()}
										<KitSegmented
											value={labState.barEdge}
											options={[
												{ value: 'top', label: 'Top' },
												{ value: 'bottom', label: 'Bottom' },
												{ value: 'left', label: 'Left' },
												{ value: 'right', label: 'Right' }
											]}
											onchange={(edge: BarEdge) => labState.setBarEdge(edge)}
										/>
									{/snippet}
								</KitRow>

								<KitRow
									expandable={true}
									bind:expanded={rowExpanded}
									icon="info"
									title="Expandable Inspector Details"
									subtitle="Bundle telemetry: {labState.appliedTheme.cssBytes} B compiled OKLCH CSS"
								>
									<label
										label="Click-outside, nested KitSelect cascades, frosted ext-background-effect-v1 blur, and directional animatePopover springs are all active."
										class="kit-row-subtitle"
										xalign={0}
										wrap={true}
									/>
								</KitRow>
							</KitGroup>
						{/if}
					</box>
				</scrolledwindow>
			</box>

			<!-- Floating Overlay Toast -->
			<KitToast
				visible={labState.toastVisible}
				message={labState.toastMessage}
				icon={labState.toastIcon}
				actionLabel={labState.toastActionLabel}
				onAction={() => labState.toastActionFn?.()}
				onDismiss={() => labState.dismissToast()}
			/>
		</overlay>
	</PopoverHost>
</window>
