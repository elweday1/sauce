<script lang="ts">
	/**
	 * Reactive Accessible OSD Overlay (`src/modules/osd/OsdOverlay.svelte`).
	 *
	 * - Subscribes reactively to optional `'audio'`, `'brightness'`,
	 *   `'hardware'` (keyboard backlight & power profile), and `'compositor'`
	 *   (keyboard layout) providers — skipping initial hydration snapshots so boot stays quiet.
	 * - Also triggered via `osd show <icon> <label> [value]` IPC and `'osd:show'` host bus events.
	 * - Announces live changes to Orca / AT-SPI2 via `announce(widget, text, 'medium')`.
	 */
	import { untrack } from 'svelte';
	import {
		announce,
		blurTarget,
		getGI,
		isReducedMotion,
		liquidMeterBar,
		scaleDuration,
		setup,
		SignalScope
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import { applyA11yToWindow, CoverImage, MatIcon, passthroughInputRegion } from '#ui';
	import { osdStore } from './state.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const audio = $derived(osdStore.getAudio(ctx));
	const brightness = $derived(osdStore.getBrightness(ctx));
	const hardware = $derived(osdStore.getHardware(ctx));
	const compositor = $derived(osdStore.getCompositor(ctx));
	const media = $derived(osdStore.getMedia(ctx));
	const network = $derived(osdStore.getNetwork(ctx));
	const inputMode = $derived(osdStore.getInputMode(ctx));

	let osdWidget: any = null;
	let lastAnnouncedSeq = 0;

	// Smooth 180Hz reveal & exit transition lifecycle (mounts closed, opens after Wayland `'map'` + frame tick)
	let mounted = $state(false);
	let revealOpen = $state(false);
	let exiting = $state(false);
	let exitTimer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		const vis = osdStore.visible;
		void osdStore.seq;
		untrack(() => {
			if (vis) {
				if (exitTimer !== null) {
					clearTimeout(exitTimer);
					exitTimer = null;
				}
				exiting = false;
				if (!mounted) {
					// Start closed so `<revealer>` glides cleanly up AFTER `'map'` + 2 frame ticks
					revealOpen = isReducedMotion();
					mounted = true;
				} else if (!revealOpen) {
					// Interruptible mid-flight reversal if triggered again while sliding out
					revealOpen = true;
				}
			} else if (mounted) {
				const exitMs = scaleDuration(220);
				if (isReducedMotion() || exitMs <= 0) {
					if (exitTimer !== null) {
						clearTimeout(exitTimer);
						exitTimer = null;
					}
					revealOpen = false;
					exiting = false;
					mounted = false;
				} else {
					exiting = true;
					revealOpen = false;
					if (exitTimer === null) {
						exitTimer = setTimeout(() => {
							exitTimer = null;
							if (!osdStore.visible) {
								exiting = false;
								mounted = false;
							}
						}, exitMs);
					}
				}
			}
		});
	});

	$effect(() => {
		return () => {
			if (exitTimer !== null) {
				clearTimeout(exitTimer);
				exitTimer = null;
			}
		};
	});

	// Track previous snapshots to fire OSD strictly on genuine changes (never on initial boot!)
	let prevVol: { volume: number; muted: boolean } | null = null;
	let prevSinkId: string | number | null | undefined = undefined;
	let prevMic: { volume: number; muted: boolean } | null = null;
	let prevBrightness: number | null = null;
	let prevKbdLevel: number | null = null;
	let prevProfile: string | null = null;
	let prevLayout: { idx: number; name: string } | null = null;
	let prevMedia: { playing: boolean; title: string; artist: string } | null = null;
	let prevAirplane: boolean | null = null;
	let prevTablet: boolean | null = null;
	let prevTouchpad: boolean | null = null;

	$effect(() => {
		if (!audio) {
			prevVol = null;
			return;
		}
		const vol = audio.volume;
		const muted = audio.muted;
		const overdrive = audio.overdriveEnabled || vol > 100;
		untrack(() => {
			if (prevVol !== null && (prevVol.volume !== vol || prevVol.muted !== muted)) {
				osdStore.showVolume(vol, muted, overdrive);
			}
			prevVol = { volume: vol, muted };
		});
	});

	$effect(() => {
		if (!audio) {
			prevSinkId = undefined;
			return;
		}
		const sink = audio.defaultSink;
		const id = sink?.id ?? null;
		untrack(() => {
			if (prevSinkId !== undefined && id !== null && prevSinkId !== id && sink?.name) {
				const icon = sink.isBluetooth
					? 'headphones'
					: /headphone|headset/i.test(sink.name)
						? 'headphones'
						: /hdmi|displayport/i.test(sink.name)
							? 'tv'
							: 'speaker';
				osdStore.showAudioOutput(sink.name, icon);
			}
			prevSinkId = id;
		});
	});

	$effect(() => {
		if (!audio) {
			prevMic = null;
			return;
		}
		const micVol = audio.micVolume;
		const micMuted = audio.micMuted;
		untrack(() => {
			if (prevMic !== null && (prevMic.volume !== micVol || prevMic.muted !== micMuted)) {
				osdStore.showMic(micVol, micMuted);
			}
			prevMic = { volume: micVol, muted: micMuted };
		});
	});

	$effect(() => {
		if (!brightness) {
			prevBrightness = null;
			return;
		}
		const pct = brightness.primaryPercent;
		untrack(() => {
			if (prevBrightness !== null && prevBrightness !== pct) {
				osdStore.showBrightness(pct);
			}
			prevBrightness = pct;
		});
	});

	$effect(() => {
		const kbd = hardware?.keyboardBacklight;
		if (!kbd || !kbd.supported) {
			prevKbdLevel = null;
			return;
		}
		const lvl = kbd.level;
		const max = kbd.max;
		untrack(() => {
			if (prevKbdLevel !== null && prevKbdLevel !== lvl) {
				osdStore.showKbdBacklight(lvl, max);
			}
			prevKbdLevel = lvl;
		});
	});

	$effect(() => {
		const pp = hardware?.powerProfiles;
		if (!pp) {
			prevProfile = null;
			return;
		}
		const active = pp.active;
		untrack(() => {
			if (prevProfile !== null && prevProfile !== active) {
				osdStore.showPowerProfile(active);
			}
			prevProfile = active;
		});
	});

	$effect(() => {
		const kl = compositor?.keyboardLayouts;
		if (!kl) {
			prevLayout = null;
			return;
		}
		const idx = kl.currentIdx;
		const name = kl.currentName;
		untrack(() => {
			if (prevLayout !== null && (prevLayout.idx !== idx || prevLayout.name !== name)) {
				osdStore.showKeyboardLayout(name || `#${idx + 1}`);
			}
			prevLayout = { idx, name };
		});
	});

	$effect(() => {
		if (!media || !media.activePlayer) {
			prevMedia = null;
			return;
		}
		const playing = media.playing;
		const title = media.title || media.activePlayer.identity || '';
		const artist = media.artist || '';
		const art = media.artLocalPath ?? null;
		untrack(() => {
			if (
				prevMedia !== null &&
				(prevMedia.playing !== playing || (playing && prevMedia.title !== title && Boolean(title)))
			) {
				osdStore.showMedia(title || 'Media', playing, artist, art);
			}
			prevMedia = { playing, title, artist };
		});
	});

	$effect(() => {
		if (!network) {
			prevAirplane = null;
			return;
		}
		const ap = network.airplaneMode;
		untrack(() => {
			if (prevAirplane !== null && prevAirplane !== ap) {
				osdStore.showAirplaneMode(ap);
			}
			prevAirplane = ap;
		});
	});

	$effect(() => {
		if (!inputMode) {
			prevTablet = null;
			return;
		}
		const tablet = inputMode.tabletMode;
		untrack(() => {
			if (prevTablet !== null && prevTablet !== tablet) {
				osdStore.show({
					kind: 'info',
					icon: tablet ? 'tablet_mac' : 'laptop_mac',
					label: 'Touch Mode',
					value: 100,
					displayText: tablet ? 'Tablet' : 'Desktop',
					announceText: tablet ? 'Tablet mode enabled' : 'Desktop mode enabled'
				});
			}
			prevTablet = tablet;
		});
	});

	$effect(() => {
		const tp = compositor?.touchpadEnabled ?? inputMode?.touchpadEnabled;
		if (tp === undefined) {
			prevTouchpad = null;
			return;
		}
		untrack(() => {
			if (prevTouchpad !== null && prevTouchpad !== tp) {
				osdStore.showTouchpad(tp);
			}
			prevTouchpad = tp;
		});
	});

	const o = $derived(osdStore.current);
	const isOverdrive = $derived(o.kind === 'meter' && (o.maxValue ?? 100) > 100);
	const fraction = $derived(
		Math.max(0, Math.min(1, o.value / (o.maxValue && o.maxValue > 0 ? o.maxValue : 100)))
	);

	const spokenText = $derived(
		o.announceText ||
			(o.kind === 'meter'
				? `${o.label}: ${o.displayText ?? `${o.value} percent`}`
				: `${o.label}${o.displayText && o.displayText !== o.label ? `: ${o.displayText}` : ''}`)
	);

	const attachWindow = setup((win: any) => {
		osdWidget = win;
		applyA11yToWindow(win);
		if (osdStore.visible && osdStore.seq !== lastAnnouncedSeq) {
			lastAnnouncedSeq = osdStore.seq;
			announce(win, spokenText, 'medium');
		}

		const GLib = getGI('GLib', '2.0');
		const scope = new SignalScope();
		let tickId: number | null = null;
		let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
		let started = false;

		const clearHandles = () => {
			if (tickId !== null) {
				const id = tickId;
				tickId = null;
				try {
					win.remove_tick_callback?.(id);
				} catch {
					// ignore
				}
			}
			if (fallbackTimer !== null) {
				clearTimeout(fallbackTimer);
				fallbackTimer = null;
			}
		};

		const openIfVisible = () => {
			clearHandles();
			if (osdStore.visible) {
				revealOpen = true;
			}
		};

		const scheduleReveal = () => {
			if (started) return;
			started = true;
			if (isReducedMotion()) {
				openIfVisible();
				return;
			}
			if (typeof win.add_tick_callback === 'function') {
				let frames = 0;
				win.queue_draw?.();
				tickId = win.add_tick_callback(() => {
					frames += 1;
					if (frames >= 2) {
						tickId = null;
						openIfVisible();
						return GLib?.SOURCE_REMOVE ?? false;
					}
					win.queue_draw?.();
					return GLib?.SOURCE_CONTINUE ?? true;
				});
			}
			fallbackTimer = setTimeout(openIfVisible, 45);
		};

		scope.connect(win, 'map', scheduleReveal);
		if (win.get_mapped?.()) scheduleReveal();
		scope.add(clearHandles);

		return () => {
			scope.dispose();
			if (osdWidget === win) osdWidget = null;
		};
	});

	$effect(() => {
		const seq = osdStore.seq;
		const vis = osdStore.visible;
		const text = spokenText;
		if (vis && osdWidget && seq !== lastAnnouncedSeq) {
			lastAnnouncedSeq = seq;
			announce(osdWidget, text, 'medium');
		}
	});
	const attachPassthrough = passthroughInputRegion();
</script>

{#if mounted}
	<window
		{@attach attachWindow}
		{@attach attachPassthrough}
		class="shell-osd-window"
		namespace="shell-osd"
		layer="overlay"
		anchor="bottom"
		layer-margin-bottom={36}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
	>
		<box class="osd-viewport" height-request={94} valign="end" halign="center">
		<revealer
			class="osd-revealer"
			transition-type="slide-up"
			transition-duration={scaleDuration(210)}
			reveal-child={revealOpen}
			valign="end"
			halign="center"
		>
			<box class="osd-window-pad" class:revealed={revealOpen} class:exiting>
				{#if o.kind === 'media'}
					<overlay
						class="osd-media-capsule"
						class:exiting
						{@attach blurTarget('popover')}
						width-request={296}
						height-request={62}
						accessible-role="status"
						aria-label={spokenText}
					>
						{#if o.artPath}
							<CoverImage
								type="child"
								file={o.artPath}
								width={296}
								height={62}
								radius={16}
								blur={18}
								scrim="full"
								hexpand
								vexpand
							/>
						{:else}
							<box type="child" class="osd-media-fallback-bg" hexpand vexpand />
						{/if}

						<box
							type="overlay"
							class="osd-media-scrim"
							class:has-art={Boolean(o.artPath)}
							spacing={11}
							valign="center"
							hexpand
							vexpand
						>
							{#if o.artPath}
								<box
									class="osd-media-art"
									width-request={40}
									height-request={40}
									hexpand={false}
									vexpand={false}
									valign="center"
								>
									<CoverImage file={o.artPath} width={40} height={40} radius={9} />
								</box>
							{:else}
								<box
									class="osd-media-glyph"
									width-request={36}
									height-request={36}
									hexpand={false}
									vexpand={false}
									valign="center"
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name="music_note" size={18} />
									</box>
								</box>
							{/if}

							<box orientation="vertical" spacing={1} hexpand valign="center">
								<label
									xalign={0}
									class="osd-media-title"
									ellipsize="end"
									width-chars={1}
									max-width-chars={21}
								>
									{o.label}
								</label>
								{#if o.subtitle}
									<label
										xalign={0}
										class="osd-media-sub"
										ellipsize="end"
										width-chars={1}
										max-width-chars={25}
									>
										{o.subtitle}
									</label>
								{/if}
							</box>

							<box
								class="osd-media-glyph"
								class:paused={o.muted}
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								valign="center"
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name={o.icon} size={18} filled />
								</box>
							</box>
						</box>
					</overlay>
				{:else if o.kind === 'meter'}
					<box
						class="osd-meter-pill"
						class:danger={o.danger}
						class:exiting
						{@attach blurTarget('pill')}
						spacing={11}
						valign="center"
						width-request={248}
						accessible-role="status"
						aria-label={spokenText}
					>
						<MatIcon
							name={o.icon}
							size={18}
							class={o.danger ? 'shell-danger-icon' : 'shell-primary-icon'}
						/>
						<box
							class="osd-liquid-meter-host"
							class:danger={o.danger}
							hexpand
							valign="center"
							accessible-role="meter"
							aria-label={o.label}
							aria-valuenow={o.value}
							aria-valuemin={0}
							aria-valuemax={o.maxValue ?? 100}
							{@attach liquidMeterBar({
								getFraction: () => fraction,
								getDanger: () => Boolean(o.danger),
								getOverdriveRatio: () =>
									isOverdrive ? 100 / Math.max(101, o.maxValue ?? 150) : null
							})}
						/>
						<label width-request={38} xalign={1} class="osd-value shell-num">
							{o.displayText ?? `${o.value}%`}
						</label>
					</box>
				{:else}
					<box
						class="osd-meter-pill"
						class:danger={o.danger}
						class:exiting
						{@attach blurTarget('pill')}
						spacing={9}
						valign="center"
						accessible-role="status"
						aria-label={spokenText}
					>
						<MatIcon
							name={o.icon}
							size={18}
							class={o.danger ? 'shell-danger-icon' : 'shell-primary-icon'}
						/>
						<label class="osd-label">{o.displayText || o.label}</label>
					</box>
				{/if}
			</box>
		</revealer>
		</box>
	</window>
{/if}

{#if osdStore.flashActive}
	<window
		{@attach attachPassthrough}
		class="shell-visual-flash-window no-blur"
		namespace="shell-visual-flash"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
		can-target={false}
	>
		<box
			class="osd-visual-flash-border"
			class:danger={osdStore.flashTone === 'danger'}
			hexpand
			vexpand
			can-target={false}
			accessible-role="alert"
			aria-label="Visual notification alert"
		/>
	</window>
{/if}
