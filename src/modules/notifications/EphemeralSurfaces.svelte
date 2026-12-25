<script lang="ts">
	/* global AbortController */
	/**
	 * Unified Ephemeral Surfaces (`src/modules/notifications/EphemeralSurfaces.svelte`).
	 *
	 * Renders all event-driven transient & modal UI primitives owned by the `notifications` UI Host:
	 * 1. `toast` — unified bottom-center pill (meters, toggles, media, action/undo feedback).
	 * 2. `flash` — hearing-accessibility screen-edge flash.
	 * 3. `preview` — true-aspect-ratio draggable preview card (screenshots, downloads, USB drives).
	 * 4. `prompt` — persistent exclusive-keyboard modal (Polkit auth, Bluetooth PIN).
	 */
	import { untrack } from 'svelte';
	import { announce } from '#ui/a11y';
	import { nativeDragSource } from '#ui/gestures';
	import { getImageSize, loadImage, releaseImage, type ImageHandle } from '#ui/image';
	import { onFrame } from '#ui/motion';
	import { ref, setWidgetCursor, setup, SignalScope } from '#ui/surface';
	import { blurTarget, liquidMeterBar } from '#ui/theme';
	import {
		AudioVisualizer,
		CoverImage,
		createModalTransition,
		LayerSurface,
		MatIcon,
		OverlayShell,
		passthroughInputRegion,
		probeImageFileSize,
		registerLayer,
		resolveLayer,
		resolveLayerTransitionOptions,
		useMonitorMetrics
	} from '#ui';
	import { ephemeralStore, type PreviewPayload, type PromptPayload } from './ephemeral-store.svelte.ts';

	let {
		monitor = null,
		isTablet = false
	}: {
		monitor?: any;
		isTablet?: boolean;
	} = $props();

	const osdPillSpec = $derived(resolveLayer('osd.pill'));
	const osdPillMotion = $derived(
		resolveLayerTransitionOptions(osdPillSpec, 220, 220, {
			fromY: 20,
			exitY: 16,
			enterDurationSec: 0.38,
			enterBounce: 0.14,
			exitDurationSec: 0.2
		})
	);
	const osdPreviewSpec = $derived(resolveLayer('osd.preview'));
	const osdPreviewMotion = $derived(
		resolveLayerTransitionOptions(osdPreviewSpec, 200, 240, {
			fromX: 28,
			exitX: 28,
			enterDurationSec: 0.34,
			enterBounce: 0.12,
			exitDurationSec: 0.23
		})
	);

	const monMetrics = useMonitorMetrics({ getMonitor: () => monitor, fallbackWidth: 1280 });
	const promptWidth = $derived(monMetrics.dialogWidth(410, 260, 24));

	// Register all OSD/ephemeral layers with Settings → Layers on mount (visible even when idle).
	$effect(() => {
		const offPill = registerLayer('osd.pill', {
			label: 'OSD Pill',
			description: 'Unified transient pill for volume, brightness, toggles, media, and feedback',
			icon: 'tune',
			group: 'OSDs',
			ownerModuleId: 'notifications',
			supportsTimeout: true,
			defaults: {
				layer: 'overlay',
				anchor: ['bottom'],
				margin: { top: 0, right: 0, bottom: 58, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'passthrough',
				transition: 'auto',
				durationMs: 180,
				timeoutMs: 2200
			}
		});
		const offFlash = registerLayer('osd.flash', {
			label: 'Visual Alert Flash',
			description: 'Screen-edge flash for hearing-accessibility alerts',
			icon: 'flash_on',
			group: 'OSDs',
			ownerModuleId: 'notifications',
			defaults: {
				layer: 'overlay',
				anchor: ['top', 'bottom', 'left', 'right'],
				margin: { top: 0, right: 0, bottom: 0, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'passthrough',
				transition: 'fade',
				durationMs: 180
			}
		});
		const offPreview = registerLayer('osd.preview', {
			label: 'Floating Preview Card',
			description: 'Draggable preview card for screenshots, downloads, and connected devices',
			icon: 'preview',
			group: 'OSDs',
			ownerModuleId: 'notifications',
			supportsTimeout: true,
			defaults: {
				layer: 'top',
				anchor: ['bottom', 'right'],
				margin: { top: 0, right: 20, bottom: 20, left: 0 },
				exclusivity: 'ignore',
				keymode: 'none',
				inputMode: 'full',
				transition: 'slide',
				durationMs: 200,
				timeoutMs: 5500
			}
		});
		return () => {
			offPill();
			offFlash();
			offPreview();
		};
	});

	let meterWinCleanups: Array<() => void> = [];
	function handleMeterWinBind(w: any | null): void {
		for (const fn of meterWinCleanups) fn();
		meterWinCleanups = [];
		if (!w) return;
		for (const attach of [osdTransition.attachWindow, attachMeterWinRef]) {
			const ret = attach({ widget: w } as any);
			if (typeof ret === 'function') meterWinCleanups.push(ret);
		}
	}

	let cardWinCleanups: Array<() => void> = [];
	function handleCardWinBind(w: any | null): void {
		for (const fn of cardWinCleanups) fn();
		cardWinCleanups = [];
		if (!w) return;
		for (const attach of [cardTransition.attachWindow, attachCardWinRef]) {
			const ret = attach({ widget: w } as any);
			if (typeof ret === 'function') cardWinCleanups.push(ret);
		}
		announce(w, `${renderedCard?.title ?? ''}${renderedCard?.detail ? `. ${renderedCard.detail}` : ''}`, 'medium');
	}

	/* === 1. Unified Toast / OSD Capsule Lifecycle === */
	let meterMounted = $state(false);
	let meterReveal = $state(false);
	let meterExiting = $state(false);
	let meterWin: any = null;
	let lastMeterAnnouncedSeq = 0;

	/* Smooth tail-scrolling helper for live transcript OSD (`kind: 'live'`) */
	let liveScrollWidget: any = null;
	let stopLiveScroll: (() => void) | null = null;
	let liveScrollIdleTicks = 0;

	function splitLiveTranscript(raw: string): { prefix: string; tail: string } {
		const trimmed = raw.trim();
		if (!trimmed) return { prefix: '', tail: '' };
		const words = trimmed.split(/\s+/);
		if (words.length <= 2) return { prefix: '', tail: trimmed };
		return {
			prefix: `${words.slice(0, -2).join(' ')} `,
			tail: words.slice(-2).join(' ')
		};
	}

	function shapeLiveBands(bands?: readonly number[]): number[] | undefined {
		if (!bands || bands.length < 7) return undefined;
		const raw = [
			bands[1] ?? 0,
			bands[2] ?? 0,
			Math.max(bands[3] ?? 0, bands[4] ?? 0),
			bands[5] ?? 0,
			bands[6] ?? 0
		];
		const env = [0.74, 0.92, 1.0, 0.92, 0.74];
		return raw.map((v, i) => Math.max(0, Math.min(1, v * env[i]!)));
	}

	function ensureLiveScrollLoop() {
		liveScrollIdleTicks = 0;
		if (stopLiveScroll || !liveScrollWidget) return;
		stopLiveScroll = onFrame(liveScrollWidget, () => {
			if (!meterMounted || ephemeralStore.activeToast.kind !== 'live' || !liveScrollWidget) {
				stopLiveScroll = null;
				return false;
			}
			const hadj = liveScrollWidget.get_hadjustment?.();
			if (!hadj) {
				stopLiveScroll = null;
				return false;
			}
			const maxScroll = Math.max(
				0,
				Number(hadj.get_upper?.() ?? 0) - Number(hadj.get_page_size?.() ?? 0)
			);
			const cur = Number(hadj.get_value?.() ?? 0);
			if (maxScroll > 0.5) {
				const diff = maxScroll - cur;
				if (Math.abs(diff) > 0.4) {
					hadj.set_value(cur + diff * 0.42);
					liveScrollIdleTicks = 0;
					return true;
				}
				if (cur !== maxScroll) hadj.set_value(maxScroll);
			} else if (cur > 0.5) {
				hadj.set_value(0);
			}
			liveScrollIdleTicks += 1;
			if (liveScrollIdleTicks >= 8) {
				stopLiveScroll = null;
				return false;
			}
			return true;
		});
	}

	const attachLiveScroll = setup((w: any) => {
		liveScrollWidget = w;
		ensureLiveScrollLoop();
		return () => {
			stopLiveScroll?.();
			stopLiveScroll = null;
			if (liveScrollWidget === w) liveScrollWidget = null;
		};
	});

	$effect(() => {
		const isLive = meterMounted && ephemeralStore.activeToast.kind === 'live';
		void ephemeralStore.activeToast.title;
		void ephemeralStore.activeToast.displayText;
		if (isLive) {
			ensureLiveScrollLoop();
		} else {
			stopLiveScroll?.();
			stopLiveScroll = null;
		}
	});

	const osdTransition = createModalTransition(
		{
			getOpen: () => ephemeralStore.toastVisible,
			setWindowVisible: (v) => {
				meterMounted = v;
			},
			getWindowVisible: () => meterMounted,
			setEntered: (v) => {
				meterReveal = v;
			},
			setClosing: (v) => {
				meterExiting = v;
			},
			getClosing: () => meterExiting
		},
		{
			get enterDurationMs() { return osdPillMotion.enterDurationMs; },
			get exitDurationMs() { return osdPillMotion.exitDurationMs; },
			blurFadeMs: 175,
			get spring() { return osdPillMotion.spring as any; }
		}
	);

	const o = $derived(ephemeralStore.activeToast);
	const isOverdrive = $derived((o.maxValue ?? 100) > 100);
	const meterFraction = $derived(Math.max(0, Math.min(1, o.value / Math.max(1, o.maxValue || 100))));
	const meterSpokenText = $derived(
		o.announceText ||
			(o.kind === 'meter'
				? `${o.title} ${o.displayText ?? `${o.value}%`}`
				: o.body
					? `${o.title}. ${o.body}`
					: o.displayText || o.title)
	);

	$effect(() => {
		const vis = ephemeralStore.toastVisible;
		void ephemeralStore.toastSeq;
		untrack(() => {
			if (vis && meterMounted && meterReveal && !meterExiting) return;
			osdTransition.syncOpen(vis);
		});
	});

	$effect(() => {
		const seq = ephemeralStore.toastSeq;
		const vis = ephemeralStore.toastVisible;
		const text = meterSpokenText;
		if (vis && meterWin && seq !== lastMeterAnnouncedSeq) {
			lastMeterAnnouncedSeq = seq;
			announce(meterWin, text, o.level === 'error' ? 'high' : 'medium');
		}
	});

	const attachMeterWinRef = ref((win: any) => {
		meterWin = win;
	});

	/* === 2. Draggable Preview Card Lifecycle === */
	let renderedCard = $state<PreviewPayload | null>(null);
	let cardMounted = $state(false);
	let cardEntered = $state(false);
	let cardExiting = $state(false);
	let cardDragging = false;

	let cardExitRafStop: (() => void) | null = null;
	let cardExitStartMs = 0;
	let cardMarginRight = $state(18);
	let cardMarginBottom = $state(18);

	function stopCardExitGlide(): void {
		cardExitRafStop?.();
		cardExitRafStop = null;
	}

	function resetCardMargins(): void {
		stopCardExitGlide();
		cardMarginRight = 18;
		cardMarginBottom = 18;
	}

	function startCardExitGlide(): void {
		stopCardExitGlide();
		if (!cardWin || !ephemeralStore.recentsOrigin?.rect) return;
		const win = cardWin;
		const target = ephemeralStore.recentsOrigin.rect;
		const monGeo = typeof monitor?.get_geometry === 'function' ? monitor.get_geometry() : null;
		const monW = Number(monGeo?.width ?? 0) || 1706;
		const cardWVal = Number(win.get_width?.() ?? 0) || 320;
		const startRight = 18;
		const startCenterX = monW - startRight - cardWVal / 2;
		const targetCenterX = target.x + target.width / 2;
		const deltaRight = Math.max(0, Math.min(monW - cardWVal - 24, startCenterX - targetCenterX));
		if (deltaRight < 24) return;

		const durationMs = 230;
		cardExitStartMs = Date.now();
		cardExitRafStop = onFrame(win, () => {
			if (!cardWin || !cardExiting) {
				cardExitRafStop = null;
				return false;
			}
			const t = Math.min(1, (Date.now() - cardExitStartMs) / durationMs);
			// Cubic ease-in-out glide straight toward the Recents dock icon.
			const eased = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
			cardMarginRight = Math.round(startRight + deltaRight * eased);
			cardMarginBottom = Math.round(18 + 6 * Math.sin(t * Math.PI));
			if (t >= 1) {
				cardExitRafStop = null;
				return false;
			}
			return true;
		});
	}

	const cardTransition = createModalTransition(
		{
			getOpen: () => Boolean(ephemeralStore.card),
			setWindowVisible: (v) => {
				cardMounted = v;
				if (!v) resetCardMargins();
			},
			getWindowVisible: () => cardMounted,
			setEntered: (v) => {
				cardEntered = v;
			},
			setClosing: (v) => {
				cardExiting = v;
				if (v) startCardExitGlide();
				else resetCardMargins();
			},
			getClosing: () => cardExiting
		},
		{
			get enterDurationMs() { return osdPreviewMotion.enterDurationMs; },
			get exitDurationMs() { return osdPreviewMotion.exitDurationMs; },
			get spring() { return osdPreviewMotion.spring as any; },
			onHidden: () => {
				stopCardExitGlide();
				if (!ephemeralStore.card) renderedCard = null;
			}
		}
	);

	$effect(() => {
		const next = ephemeralStore.card;
		untrack(() => {
			if (next) renderedCard = next;
			cardTransition.syncOpen(Boolean(next));
		});
	});

	let renderedPrompt = $state<PromptPayload | null>(null);

	$effect(() => {
		const next = ephemeralStore.prompt;
		untrack(() => {
			if (next) renderedPrompt = next;
		});
	});

	$effect(() => {
		return () => {
			osdTransition.dispose();
			cardTransition.dispose();
		};
	});

	const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|svg|avif|heif|heic|ico|tiff?)$/i;
	const imageSizeCache = new Map<string, { w: number; h: number }>();
	const imageStatusCache = new Map<string, 'ok' | 'failed'>();
	let probedSizeState = $state<{ path: string; w: number; h: number } | null>(null);
	let imageStatusState = $state<{ path: string; status: 'ok' | 'failed' } | null>(null);
	let cardWin: any = null;

	function cacheProbedImageSize(path: string, dims: { w: number; h: number }): void {
		if (imageSizeCache.size >= 32) {
			const oldest = imageSizeCache.keys().next().value;
			if (oldest !== undefined) imageSizeCache.delete(oldest);
		}
		imageSizeCache.set(path, dims);
		probedSizeState = { path, ...dims };
	}

	function cacheImageStatus(path: string, status: 'ok' | 'failed'): void {
		if (imageStatusCache.size >= 32) {
			const oldest = imageStatusCache.keys().next().value;
			if (oldest !== undefined) imageStatusCache.delete(oldest);
		}
		imageStatusCache.set(path, status);
		imageStatusState = { path, status };
	}

	function mediaBasename(filePath: string, fallback: string): string {
		const clean = filePath.replace(/\/+$/, '');
		const last = clean.split('/').pop();
		return last && last.trim() ? last.trim() : fallback;
	}

	$effect(() => {
		const path = renderedCard?.media?.path;
		if (!path) return;
		if (!IMAGE_EXT_RE.test(path)) {
			if (imageStatusCache.get(path) !== 'failed') {
				cacheImageStatus(path, 'failed');
			}
			return;
		}
		const needsHeaderProbe = !imageSizeCache.has(path);
		const needsImageLoad = !imageStatusCache.has(path);
		if (!needsHeaderProbe && !needsImageLoad) return;
		const controller = new AbortController();
		void (async () => {
			if (needsHeaderProbe) {
				try {
					const headerSize = await probeImageFileSize(path, controller.signal);
					if (controller.signal.aborted) return;
					if (headerSize && headerSize.width > 0 && headerSize.height > 0) {
						cacheProbedImageSize(path, { w: headerSize.width, h: headerSize.height });
					}
				} catch {
					// ignore header probe failures; full load handles status
				}
			}
			if (!needsImageLoad || controller.signal.aborted) return;
			let img: ImageHandle | null = null;
			try {
				img = await loadImage(path, { signal: controller.signal });
				if (controller.signal.aborted) return;
				const { width, height } = getImageSize(img);
				if (width > 0 && height > 0) {
					cacheProbedImageSize(path, { w: width, h: height });
					cacheImageStatus(path, 'ok');
				} else {
					cacheImageStatus(path, 'failed');
				}
			} catch {
				if (!controller.signal.aborted) {
					cacheImageStatus(path, 'failed');
				}
			} finally {
				if (img) releaseImage(img);
			}
		})();
		return () => controller.abort();
	});

	const currentImageStatus = $derived.by<'pending' | 'ok' | 'failed'>(() => {
		const path = renderedCard?.media?.path;
		if (!path) return 'failed';
		const cached = imageStatusCache.get(path);
		if (cached) return cached;
		if (imageStatusState?.path === path) return imageStatusState.status;
		return IMAGE_EXT_RE.test(path) ? 'pending' : 'failed';
	});

	const showVisualThumb = $derived(
		Boolean(renderedCard?.media?.path && currentImageStatus === 'ok')
	);

	const cardMetrics = $derived.by(() => {
		const path = renderedCard?.media?.path;
		if (!path || !showVisualThumb) return { natW: 0, natH: 0, boxW: 244, boxH: 48 };
		const probed =
			imageSizeCache.get(path) ??
			(probedSizeState?.path === path ? { w: probedSizeState.w, h: probedSizeState.h } : { w: 16, h: 9 });
		const { w: natW, h: natH } = probed;
		const maxW = 248;
		const maxH = 148;
		const minW = 164;
		const minH = 84;
		const ratio = natW / Math.max(1, natH);
		let boxW = maxW;
		let boxH = Math.round(boxW / ratio);
		if (boxH > maxH) {
			boxH = maxH;
			boxW = Math.round(boxH * ratio);
		}
		boxW = Math.max(minW, Math.min(maxW, boxW));
		boxH = Math.max(minH, Math.min(maxH, boxH));
		return { natW, natH, boxW, boxH };
	});

	const cardW = $derived(
		Math.max(256, Math.min(280, (showVisualThumb ? cardMetrics.boxW : 244) + 26))
	);
	const cardInnerW = $derived(Math.min(showVisualThumb ? cardMetrics.boxW : 244, cardW - 28));

	const attachCardWinRef = ref((win: any) => {
		cardWin = win;
	});

	$effect(() => {
		void renderedCard;
		void showVisualThumb;
		void cardMetrics.boxW;
		void cardMetrics.boxH;
		if (cardWin) {
			try {
				cardWin.set_default_size?.(1, 1);
				cardWin.queue_resize?.();
			} catch {
				// ignore mock
			}
		}
	});

	function attachGrabCursor() {
		return setup((widget: any) => {
			setWidgetCursor(widget, 'grab');
		});
	}

	const attachPassthrough = passthroughInputRegion();

	/* === 4. Persistent Exclusive-Keyboard Prompt Modal (`prompt`) === */
	let promptInputValue = $state('');
	let promptEntryWidget: any = null;
	let lastPromptId = '';

	$effect(() => {
		const p = ephemeralStore.prompt;
		untrack(() => {
			const id = p?.id ?? '';
			if (id !== lastPromptId) {
				lastPromptId = id;
				promptInputValue = '';
			}
		});
	});

	function submitActivePrompt(): void {
		const val = promptEntryWidget?.get_text?.() ?? promptInputValue;
		promptInputValue = '';
		try {
			promptEntryWidget?.set_text?.('');
		} catch {
			// ignore
		}
		ephemeralStore.submitPrompt(val);
	}
</script>

<!-- 1. Unified Ephemeral Toast / OSD Pill (`toast`) -->
{#if meterMounted && !(o.kind === 'feedback' && renderedCard)}
	<LayerSurface
		id="osd.pill"
		namespace="shell-osd"
		windowClass={['shell-osd-window', { 'tablet-mode': isTablet }]}
		inputModeOverride={o.interactive ? 'full' : 'passthrough'}
		defaults={{
			layer: 'overlay',
			anchor: ['bottom'],
			margin: { top: 0, right: 0, bottom: 58, left: 0 },
			exclusivity: 'ignore',
			keymode: 'none',
			inputMode: 'passthrough'
		}}
		{monitor}
		decorated={false}
		onWindowBind={handleMeterWinBind}
	>
		<overlay class="osd-root">
			<box type="child" class="osd-viewport" height-request={124} valign="end" halign="center">
				<fixed class="osd-fixed-stage" overflow="visible" valign="end" halign="center" {@attach osdTransition.attachStage}>
					<box
						class="osd-window-pad"
						class:revealed={meterReveal}
						class:exiting={meterExiting}
						{@attach osdTransition.attachDialog}
					>
					{#if o.kind === 'media'}
						<overlay
							class="osd-media-capsule"
							class:exiting={meterExiting}
							overflow="hidden"
							{@attach blurTarget('popover')}
							width-request={284}
							height-request={58}
							accessible-role="status"
							aria-label={meterSpokenText}
						>
							{#if o.artPath}
								<CoverImage
									type="child"
									file={o.artPath}
									width={296}
									height={62}
									radius={0}
									blur={18}
									scrim="full"
									hexpand
									vexpand
								/>
							{:else}
								<box type="child" class="shell-surface-chrome osd-media-fallback-bg" hexpand vexpand />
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
										overflow="hidden"
										width-request={40}
										height-request={40}
										hexpand={false}
										vexpand={false}
										valign="center"
									>
										<CoverImage file={o.artPath} width={40} height={40} radius={0} />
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
										{o.title}
									</label>
									{#if o.body}
										<label
											xalign={0}
											class="osd-media-sub"
											ellipsize="end"
											width-chars={1}
											max-width-chars={25}
										>
											{o.body}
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
							class="shell-surface-chrome osd-meter-pill"
							class:danger={o.danger}
							class:exiting={meterExiting}
							{@attach blurTarget('pill')}
							spacing={11}
							valign="center"
							width-request={284}
							accessible-role="status"
							aria-label={meterSpokenText}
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
								aria-label={o.title}
								aria-valuenow={o.value}
								aria-valuemin={0}
								aria-valuemax={o.maxValue}
								{@attach liquidMeterBar({
									getFraction: () => meterFraction,
									getDanger: () => Boolean(o.danger),
									getOverdriveRatio: () =>
										isOverdrive ? 100 / Math.max(101, o.maxValue) : null
								})}
							/>
							<label width-request={38} xalign={1} class="osd-value shell-num">
								{o.displayText ?? `${o.value}%`}
							</label>
						</box>
					{:else if o.kind === 'feedback'}
						<box
							class={['shell-surface-chrome', 'osd-meter-pill', 'osd-feedback-pill', o.level, { exiting: meterExiting }]}
							spacing={10}
							valign="center"
							width-request={284}
							{@attach blurTarget('pill')}
						>
							<button
								class="ui-toast-hit"
								hexpand
								focusable={o.interactive}
								aria-label={`${o.title}${o.body ? `. ${o.body}` : ''}. Dismiss`}
								onclick={() => ephemeralStore.dismissToast()}
							>
								<box spacing={10} valign="center">
									<MatIcon
										name={o.icon}
										size={18}
										class={o.level === 'error'
											? 'shell-danger-icon'
											: o.level === 'warn'
												? 'shell-warn-icon'
												: o.level === 'success'
													? 'shell-good-icon'
													: 'shell-primary-icon'}
									/>
									<box orientation="vertical" spacing={1}>
										<label xalign={0} class="ui-toast-title" ellipsize="end" width-chars={1} max-width-chars={24}>{o.title}</label>
										{#if o.body}
											<label xalign={0} class="ui-toast-body" ellipsize="end" width-chars={1} max-width-chars={28}>
												{o.body}
											</label>
										{/if}
									</box>
								</box>
							</button>
							{#if o.action}
								<button
									class="ui-toast-action"
									focusable
									onclick={() => {
										o.action?.onActivate();
										ephemeralStore.dismissToast();
									}}
								>
									<label>{o.action.label}</label>
								</button>
							{/if}
						</box>
					{:else if o.kind === 'live'}
						{@const rawLiveText = o.title || o.displayText || ''}
						{@const hasText = Boolean(rawLiveText.trim())}
						{@const parts = splitLiveTranscript(rawLiveText)}
						{@const liveText = rawLiveText || o.placeholder || 'Listening'}
						{@const isLiveError = o.level === 'error' || Boolean(o.danger)}
						<box
							class={['shell-surface-chrome', 'osd-meter-pill', 'osd-live-pill', o.level, { active: Boolean(o.active), danger: o.danger, exiting: meterExiting }]}
							{@attach blurTarget('pill')}
							spacing={12}
							width-request={348}
							valign="center"
							can-target={false}
							accessible-role="status"
							aria-label={liveText}
						>
							<AudioVisualizer
								class="osd-live-vis"
								active={Boolean(o.active)}
								levels={shapeLiveBands(o.bands)}
								barCount={5}
								width={30}
								height={20}
								tone={isLiveError ? 'error' : o.level === 'success' ? 'success' : 'accent'}
							/>
							<scrolledwindow
								class="osd-live-scroll"
								hscrollbar-policy="external"
								vscrollbar-policy="never"
								kinetic-scrolling={false}
								hexpand
								valign="center"
								height-request={22}
								can-target={false}
								{@attach attachLiveScroll}
							>
								{#if hasText}
									<box class="osd-live-line" spacing={0} valign="center" can-target={false}>
										{#if parts.prefix}
											<label
												class="osd-live-prefix"
												xalign={0}
												valign="center"
												single-line-mode={true}
											>
												{parts.prefix}
											</label>
										{/if}
										<label
											class="osd-live-tail"
											class:error={isLiveError}
											xalign={0}
											valign="center"
											single-line-mode={true}
										>
											{parts.tail}
										</label>
									</box>
								{:else}
									<label
										class="osd-live-placeholder"
										class:error={isLiveError}
										xalign={0}
										valign="center"
										single-line-mode={true}
									>
										{o.placeholder || 'Listening'}
									</label>
								{/if}
							</scrolledwindow>
							{#if o.level === 'success'}
								<MatIcon name="check" size={16} class="shell-good-icon osd-live-trail-icon" />
							{:else if isLiveError}
								<MatIcon name="mic_off" size={16} class="shell-danger-icon osd-live-trail-icon" />
							{/if}
						</box>
					{:else}
						<box
							class="shell-surface-chrome osd-meter-pill"
							class:danger={o.danger}
							class:exiting={meterExiting}
							{@attach blurTarget('pill')}
							spacing={10}
							valign="center"
							width-request={284}
							accessible-role="status"
							aria-label={meterSpokenText}
						>
							<MatIcon
								name={o.icon}
								size={18}
								class={o.danger ? 'shell-danger-icon' : 'shell-primary-icon'}
							/>
							<label class="osd-label" hexpand xalign={0} ellipsize="end" width-chars={1} max-width-chars={24}>{o.displayText || o.title}</label>
						</box>
					{/if}
					</box>
				</fixed>
			</box>
		</overlay>
	</LayerSurface>
{/if}

<!-- 2. Visual Alert Flash (`flash`) -->
{#if ephemeralStore.flashActive}
	<LayerSurface
		id="osd.flash"
		namespace="shell-visual-flash"
		windowClass="shell-visual-flash-window no-blur"
		defaults={{
			layer: 'overlay',
			anchor: ['top', 'bottom', 'left', 'right'],
			margin: { top: 0, right: 0, bottom: 0, left: 0 },
			exclusivity: 'ignore',
			keymode: 'none',
			inputMode: 'passthrough'
		}}
		{monitor}
		decorated={false}
		canTarget={false}
	>
		<box
			class="osd-visual-flash-border"
			class:danger={ephemeralStore.flashTone === 'danger'}
			hexpand
			vexpand
			can-target={false}
			accessible-role="alert"
			aria-label="Visual notification alert"
		/>
	</LayerSurface>
{/if}

<!-- 3. Rich Floating Draggable Preview Card (`preview`) -->
{#if cardMounted && renderedCard}
	{@const card = renderedCard}
	{@const primaryAction = card.actions?.find((a) => a.primary) ?? card.actions?.[0] ?? null}
	{@const secondaryActions = (card.actions ?? []).filter((a) => a !== primaryAction)}
	<LayerSurface
		id="osd.preview"
		namespace="shell-capture-thumb"
		windowClass={['shell-ui-card-window', { 'tablet-mode': isTablet }]}
		defaults={{
			layer: 'top',
			anchor: ['bottom', 'right'],
			margin: { top: 0, right: cardMarginRight, bottom: cardMarginBottom, left: 0 },
			exclusivity: 'ignore',
			keymode: 'none',
			inputMode: 'full'
		}}
		resizable={false}
		{monitor}
		decorated={false}
		onWindowBind={handleCardWinBind}
	>
		<overlay class="osd-root">
			<box
				type="child"
				class="ui-card-viewport"
				halign="end"
				valign="end"
				hexpand={false}
				vexpand={false}
			>
				<fixed
					class="ui-card-stage"
					overflow="visible"
					valign="end"
					halign="end"
					{@attach cardTransition.attachStage}
				>
					<box
						class={['ui-card-pad', { entered: cardEntered, exiting: cardExiting }]}
						{@attach cardTransition.attachDialog}
					>
						<box
							class={['ui-card', { entered: cardEntered, exiting: cardExiting }]}
							orientation="vertical"
							spacing={8}
							width-request={cardW}
							hexpand={false}
							{@attach blurTarget('modal')}
							onpointerenter={() => ephemeralStore.setCardHovered(true)}
							onpointerleave={() => {
								if (!cardDragging) ephemeralStore.setCardHovered(false);
							}}
						>
				<centerbox class="ui-card-header" hexpand>
					<box type="start" spacing={7} valign="center" hexpand>
						<MatIcon
							name={typeof card.icon === 'string' && card.icon ? card.icon : 'check_circle'}
							size={15}
							class={typeof card.icon === 'string' && card.icon ? 'shell-primary-icon' : 'shell-good-icon'}
							filled
						/>
						<label xalign={0} class="ui-card-title" ellipsize="end" width-chars={1} max-width-chars={20} hexpand>
							{card.title}
						</label>
						{#if showVisualThumb && cardMetrics.natW > 16 && cardMetrics.natH > 16}
							<label class="ui-card-dims shell-num">
								{cardMetrics.natW} × {cardMetrics.natH}
							</label>
						{/if}
					</box>
					<box type="end" spacing={2} valign="center">
						{#if card.persistent}
							<button
								class="ui-card-close"
								width-request={24}
								height-request={24}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label="Shelve to Recents"
								tooltip="Shelve to Recents"
								onclick={() => ephemeralStore.shelveCard()}
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="south_west" size={14} />
								</box>
							</button>
						{:else}
							<button
								class={['ui-card-close', { active: ephemeralStore.cardPinned }]}
								width-request={24}
								height-request={24}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label={ephemeralStore.cardPinned ? 'Unpin preview card' : 'Pin preview card'}
								tooltip={ephemeralStore.cardPinned ? 'Unpin' : 'Keep open'}
								onclick={() => ephemeralStore.toggleCardPinned()}
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="keep" size={13} filled={ephemeralStore.cardPinned} />
								</box>
							</button>
							<button
								class="ui-card-close"
								width-request={24}
								height-request={24}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								aria-label="Dismiss preview card"
								tooltip="Dismiss"
								onclick={() => ephemeralStore.dismissCard()}
							>
								<box hexpand vexpand halign="center" valign="center">
									<MatIcon name="close" size={14} />
								</box>
							</button>
						{/if}
					</box>
				</centerbox>

				{#if typeof card.progress === 'number'}
					<box class="ui-card-progress-track" hexpand overflow="hidden">
						{#if card.progress < 0}
							<box class="ui-card-progress-indeterminate" hexpand />
						{:else}
							<box
								class="ui-card-progress-fill"
								width-request={Math.max(4, Math.round(Math.max(0, Math.min(1, card.progress)) * cardInnerW))}
							/>
						{/if}
					</box>
				{/if}

				{#if card.media?.path}
					{@const mediaPath = card.media.path}
					{@const canDrag = card.media.draggable !== false}
					{@const dragAttach = nativeDragSource({
						action: 'copy',
						getFiles: () => (canDrag ? [mediaPath] : []),
						iconName: showVisualThumb ? 'image-x-generic' : 'text-x-generic',
						onDragBegin: () => {
							cardDragging = true;
							ephemeralStore.setCardHovered(true);
						},
						onDragEnd: () => {
							cardDragging = false;
							ephemeralStore.setCardHovered(false);
						}
					})}
					{#if showVisualThumb}
						<box
							class="ui-card-drag-frame"
							overflow="hidden"
							width-request={cardInnerW}
							height-request={cardMetrics.boxH}
							hexpand={false}
							vexpand={false}
							halign="center"
							tooltip={card.media.tooltip || 'Drag into any app'}
							{@attach attachGrabCursor()}
							{@attach dragAttach}
						>
							<overlay hexpand vexpand>
								<CoverImage
									file={mediaPath}
									width={cardInnerW}
									height={cardMetrics.boxH}
									radius={0}
									scrim="none"
									label={card.title}
								/>
								{#if canDrag}
									<box
										type="overlay"
										class="ui-card-drag-hint"
										halign="end"
										valign="end"
										can-target={false}
										spacing={4}
									>
										<MatIcon name="drag_indicator" size={12} />
										<label>Drag</label>
									</box>
								{/if}
							</overlay>
						</box>
					{:else}
						<box
							class="ui-card-drag-frame ui-card-file-chip"
							orientation="horizontal"
							spacing={8}
							width-request={cardInnerW}
							height-request={48}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
							tooltip={card.media.tooltip || 'Drag into any app'}
							{@attach attachGrabCursor()}
							{@attach dragAttach}
						>
							<MatIcon name="draft" size={18} class="shell-primary-icon" />
							<label
								xalign={0}
								class="ui-card-file-name"
								ellipsize="middle"
								width-chars={1}
								max-width-chars={20}
								hexpand
							>
								{mediaBasename(mediaPath, card.title)}
							</label>
							{#if canDrag}
								<box class="ui-card-drag-hint" can-target={false} spacing={4} valign="center">
									<MatIcon name="drag_indicator" size={12} />
									<label>Drag</label>
								</box>
							{/if}
						</box>
					{/if}
				{/if}

				{#if card.statusNote || card.detail}
					<label xalign={0} class="ui-card-status" ellipsize="end" width-chars={1} max-width-chars={30}>
						{card.statusNote || card.detail}
					</label>
				{/if}

			{#if primaryAction || secondaryActions.length > 0}
				<centerbox class="ui-card-actions" hexpand>
					{#if primaryAction}
						<button
							type="start"
							class="ui-card-primary"
							hexpand={false}
							vexpand={false}
							valign="center"
							focusable
							aria-label={primaryAction.label}
							tooltip={primaryAction.tooltip || primaryAction.label}
							onclick={() => void primaryAction.onActivate()}
						>
							<box spacing={6} valign="center">
								<MatIcon name={primaryAction.icon} size={14} />
								<label>{primaryAction.label}</label>
							</box>
						</button>
					{/if}

					{#if secondaryActions.length > 0}
						<box type="end" spacing={6} valign="center">
							{#each secondaryActions as act (act.id)}
								<button
									class="ui-card-icon-btn"
									width-request={32}
									height-request={32}
									hexpand={false}
									vexpand={false}
									valign="center"
									focusable
									aria-label={act.label}
									tooltip={act.tooltip || act.label}
									onclick={() => void act.onActivate()}
								>
									<box hexpand vexpand halign="center" valign="center">
										<MatIcon name={act.icon} size={15} />
									</box>
								</button>
							{/each}
						</box>
					{/if}
				</centerbox>
			{/if}
					</box>
				</box>
				</fixed>
			</box>
		</overlay>
	</LayerSurface>
{/if}

<!-- 4. Persistent Notification-Style Prompt (`prompt` — Polkit auth, Bluetooth PIN) -->
<OverlayShell
	open={Boolean(ephemeralStore.prompt)}
	onClose={() => {
		if (!ephemeralStore.prompt?.busy) ephemeralStore.dismissPrompt('dismissed');
	}}
	namespace="shell-notifications"
	ariaLabel={renderedPrompt?.title || 'Authentication required'}
	{monitor}
	windowClass="shell-notif-popups-window np-prompt-pad"
	dismissOnBackdrop={false}
	dialogClass="np-card solo"
	dialogWidth={Math.max(260, promptWidth - 54)}
	halign="end"
	valign="start"
	stageMarginTop={40}
	spacing={0}
	autoFocus={true}
	restoreFocus={false}
	enterDurationMs={190}
	exitDurationMs={170}
	spring={{
		fromX: 24,
		exitX: 16,
		enterDurationSec: 0.32,
		enterBounce: 0.2,
		exitDurationSec: 0.17
	}}
	onHidden={() => {
		if (!ephemeralStore.prompt) renderedPrompt = null;
	}}
	onWindowBind={(w) => {
		if (w && renderedPrompt) {
			announce(w, `${renderedPrompt.title}${renderedPrompt.message ? `. ${renderedPrompt.message}` : ''}`, 'high');
		}
	}}
	onDialogBind={(w) => w?.set_margin_end?.(26)}
>
	{#snippet children()}
		{#if renderedPrompt}
			{@const p = renderedPrompt}
			<box class="np-body-pad" orientation="vertical" spacing={9}>
				<box spacing={10} valign="start">
					<box spacing={11} valign="start" hexpand>
						<box
							class="np-avatar tinted"
							width-request={36}
							height-request={36}
							hexpand={false}
							vexpand={false}
							halign="start"
							valign="start"
						>
							<box hexpand vexpand halign="center" valign="center">
								<MatIcon name={p.icon || 'shield_lock'} size={18} class="shell-primary-icon" />
							</box>
						</box>

						<box orientation="vertical" spacing={3} hexpand valign="center">
							<box spacing={5} valign="center">
								<label xalign={0} ellipsize="end" max-width-chars={22} class="np-app">
									{p.identityLabel || 'Authentication'}
								</label>
								<label class="np-paused-pill">REQUIRED</label>
							</box>

							<label xalign={0} wrap={true} max-width-chars={32} class="np-summary">
								{p.title}
							</label>

							{#if p.message}
								<label xalign={0} wrap={true} max-width-chars={34} class="np-body">
									{p.message}
								</label>
							{/if}

							{#if p.detail}
								<label xalign={0} wrap={true} max-width-chars={34} class="np-time">
									{p.detail}
								</label>
							{/if}
						</box>
					</box>

					<button
						class="np-close-btn"
						width-request={26}
						height-request={26}
						hexpand={false}
						vexpand={false}
						valign="start"
						focusable
						disabled={Boolean(p.busy)}
						aria-label={p.cancelLabel || 'Cancel'}
						tooltip="Cancel (Esc)"
						onclick={() => ephemeralStore.dismissPrompt('dismissed')}
					>
						<MatIcon name="close" size={13} />
					</button>
				</box>

				{#if p.status}
					<label
						xalign={0}
						wrap={true}
						max-width-chars={38}
						class={[
							'np-body',
							p.statusTone === 'error'
								? 'shell-danger-icon'
								: p.statusTone === 'warn'
									? 'shell-warn-icon'
									: p.statusTone === 'success'
										? 'shell-good-icon'
										: ''
						]}
					>
						{p.status}
					</label>
				{/if}

				{#if p.input}
					<box class="np-reply-row" spacing={6} valign="center">
						<entry
							class="np-reply-input"
							visibility={p.input.kind !== 'password'}
							placeholder-text={p.input.placeholder || (p.input.kind === 'password' ? 'Password…' : 'Enter value…')}
							sensitive={!p.busy}
							hexpand
							aria-label={p.input.label || p.title}
							{@attach setup((w: any) => {
								promptEntryWidget = w;
								const scope = new SignalScope();
								scope.connect(w, 'changed', () => {
									promptInputValue = w.get_text?.() ?? '';
								});
								scope.connect(w, 'activate', () => {
									if (!ephemeralStore.prompt?.busy) submitActivePrompt();
								});
								queueMicrotask(() => {
									try {
										w.grab_focus?.();
									} catch {
										// ignore
									}
								});
								return () => {
									scope.dispose();
									if (promptEntryWidget === w) promptEntryWidget = null;
								};
							})}
						/>
						{#if p.onSubmit}
							<button
								class="np-reply-send"
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								valign="center"
								focusable
								disabled={Boolean(p.busy)}
								aria-label={p.submitLabel || 'Authenticate'}
								tooltip={p.submitLabel || 'Authenticate'}
								onclick={() => submitActivePrompt()}
							>
								<MatIcon name={p.busy ? 'hourglass_top' : 'arrow_forward'} size={15} />
							</button>
						{/if}
					</box>
				{/if}

				{#if p.actions && p.actions.length > 0}
					<box spacing={6} homogeneous={true}>
						{#each p.actions as act (act.id)}
							<button
								class={['np-action-btn', { primary: Boolean(act.primary) }]}
								focusable
								disabled={Boolean(p.busy)}
								aria-label={act.label}
								onclick={() => void act.onActivate()}
							>
								<label>{act.label}</label>
							</button>
						{/each}
					</box>
				{/if}
			</box>
		{/if}
	{/snippet}
</OverlayShell>
