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
	import { announce, shortcut } from '#ui/a11y';
	import { nativeDragSource } from '#ui/gestures';
	import { getImageSize, loadImage, releaseImage, type ImageHandle } from '#ui/image';
	import { isReducedMotion, onFrame, scaleDuration } from '#ui/motion';
	import { setWidgetCursor, setup, SignalScope } from '#ui/surface';
	import { blurTarget, liquidMeterBar } from '#ui/theme';
	import { applyA11yToWindow, CoverImage, MatIcon, passthroughInputRegion } from '#ui';
	import { ephemeralStore, type PreviewPayload } from './ephemeral-store.svelte.ts';

	let {
		monitor = null,
		isTablet = false
	}: {
		monitor?: any;
		isTablet?: boolean;
	} = $props();

	/* === 1. Unified Toast / OSD Capsule Lifecycle === */
	let meterMounted = $state(false);
	let meterReveal = $state(false);
	let meterExiting = $state(false);
	let meterExitTimer: ReturnType<typeof setTimeout> | null = null;
	let meterWin: any = null;
	let lastMeterAnnouncedSeq = 0;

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
			if (vis) {
				if (meterExitTimer !== null) {
					clearTimeout(meterExitTimer);
					meterExitTimer = null;
				}
				meterExiting = false;
				if (!meterMounted) {
					meterReveal = isReducedMotion();
					meterMounted = true;
				} else if (!meterReveal) {
					meterReveal = true;
				}
			} else if (meterMounted) {
				const exitMs = scaleDuration(220);
				if (isReducedMotion() || exitMs <= 0) {
					if (meterExitTimer !== null) {
						clearTimeout(meterExitTimer);
						meterExitTimer = null;
					}
					meterReveal = false;
					meterExiting = false;
					meterMounted = false;
				} else {
					meterExiting = true;
					meterReveal = false;
					if (meterExitTimer === null) {
						meterExitTimer = setTimeout(() => {
							meterExitTimer = null;
							if (!ephemeralStore.toastVisible) {
								meterExiting = false;
								meterMounted = false;
							}
						}, exitMs);
					}
				}
			}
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

	const attachMeterWindow = setup((win: any) => {
		meterWin = win;
		applyA11yToWindow(win);
		const scope = new SignalScope();
		let stopFrame: (() => void) | null = null;
		let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
		let started = false;

		const clearHandles = () => {
			if (stopFrame !== null) {
				const stop = stopFrame;
				stopFrame = null;
				try {
					stop();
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
			if (ephemeralStore.toastVisible) meterReveal = true;
		};

		const scheduleReveal = () => {
			if (started || !ephemeralStore.meterVisible) return;
			started = true;
			if (isReducedMotion()) {
				openIfVisible();
				return;
			}
			let frames = 0;
			win.queue_draw?.();
			stopFrame = onFrame(win, () => {
				frames += 1;
				if (frames >= 2) {
					stopFrame = null;
					openIfVisible();
					return false;
				}
				win.queue_draw?.();
				return true;
			});
			fallbackTimer = setTimeout(openIfVisible, 45);
		};

		scope.connect(win, 'map', scheduleReveal);
		if (win.get_mapped?.()) scheduleReveal();
		scope.add(clearHandles);

		return () => {
			scope.dispose();
			if (meterWin === win) meterWin = null;
		};
	});

	/* === 2. Draggable Preview Card Lifecycle === */
	let renderedCard = $state<PreviewPayload | null>(null);
	let cardExiting = $state(false);
	let cardExitTimer: ReturnType<typeof setTimeout> | null = null;
	let cardDragging = false;

	$effect(() => {
		const next = ephemeralStore.card;
		untrack(() => {
			if (next) {
				if (cardExitTimer !== null) {
					clearTimeout(cardExitTimer);
					cardExitTimer = null;
				}
				cardExiting = false;
				renderedCard = next;
			} else if (renderedCard) {
				const exitMs = scaleDuration(145);
				if (isReducedMotion() || exitMs <= 0) {
					if (cardExitTimer !== null) {
						clearTimeout(cardExitTimer);
						cardExitTimer = null;
					}
					cardExiting = false;
					renderedCard = null;
				} else {
					cardExiting = true;
					if (cardExitTimer === null) {
						cardExitTimer = setTimeout(() => {
							cardExitTimer = null;
							if (!ephemeralStore.card) {
								cardExiting = false;
								renderedCard = null;
							}
						}, exitMs);
					}
				}
			}
		});
	});

	$effect(() => {
		return () => {
			if (meterExitTimer !== null) clearTimeout(meterExitTimer);
			if (cardExitTimer !== null) clearTimeout(cardExitTimer);
		};
	});

	const imageSizeCache = new Map<string, { w: number; h: number }>();
	let probedSizeState = $state<{ path: string; w: number; h: number } | null>(null);

	$effect(() => {
		const path = renderedCard?.media?.path;
		if (!path || imageSizeCache.has(path)) return;
		const controller = new AbortController();
		void (async () => {
			let img: ImageHandle | null = null;
			try {
				img = await loadImage(path, { signal: controller.signal });
				if (controller.signal.aborted) return;
				const { width, height } = getImageSize(img);
				const dims = width > 0 && height > 0 ? { w: width, h: height } : { w: 16, h: 9 };
				if (imageSizeCache.size >= 32) {
					const oldest = imageSizeCache.keys().next().value;
					if (oldest !== undefined) imageSizeCache.delete(oldest);
				}
				imageSizeCache.set(path, dims);
				probedSizeState = { path, ...dims };
			} catch {
				// fallback dimensions remain { w: 16, h: 9 }
			} finally {
				if (img) releaseImage(img);
			}
		})();
		return () => controller.abort();
	});

	const cardMetrics = $derived.by(() => {
		const path = renderedCard?.media?.path;
		if (!path) return { natW: 0, natH: 0, boxW: 240, boxH: 135 };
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
	<window
		{@attach attachMeterWindow}
		{@attach o.interactive ? setup(() => {}) : attachPassthrough}
		class={['shell-osd-window', { 'tablet-mode': isTablet }]}
		namespace="shell-osd"
		layer="overlay"
		anchor="bottom"
		layer-margin-bottom={86}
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
				reveal-child={meterReveal}
				valign="end"
				halign="center"
			>
				<box class="osd-window-pad" class:revealed={meterReveal} class:exiting={meterExiting}>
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
							class="osd-meter-pill"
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
							class={['osd-meter-pill', 'osd-feedback-pill', o.level, { exiting: meterExiting }]}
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
					{:else}
						<box
							class="osd-meter-pill"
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
			</revealer>
		</box>
	</window>
{/if}

<!-- 2. Visual Alert Flash (`flash`) -->
{#if ephemeralStore.flashActive}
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
			class:danger={ephemeralStore.flashTone === 'danger'}
			hexpand
			vexpand
			can-target={false}
			accessible-role="alert"
			aria-label="Visual notification alert"
		/>
	</window>
{/if}

<!-- 3. Rich Floating Draggable Preview Card (`preview`) -->
{#if renderedCard}
	{@const card = renderedCard}
	{@const primaryAction = card.actions?.find((a) => a.primary) ?? card.actions?.[0] ?? null}
	{@const secondaryActions = (card.actions ?? []).filter((a) => a !== primaryAction)}
	<window
		class={['shell-ui-card-window', { 'tablet-mode': isTablet }]}
		namespace="shell-capture-thumb"
		layer="overlay"
		anchor="bottom right"
		layer-margin-bottom={22}
		layer-margin-right={22}
		exclusivity="ignore"
		keymode="none"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => {
			applyA11yToWindow(w);
			announce(w, `${card.title}${card.detail ? `. ${card.detail}` : ''}`, 'medium');
		})}
	>
		<box
			class={['ui-card', { exiting: cardExiting }]}
			orientation="vertical"
			spacing={8}
			width-request={Math.max(244, cardMetrics.boxW + 22)}
			{@attach blurTarget('modal')}
			onpointerenter={() => ephemeralStore.setCardHovered(true)}
			onpointerleave={() => {
				if (!cardDragging) ephemeralStore.setCardHovered(false);
			}}
		>
			<centerbox class="ui-card-header" hexpand>
				<box type="start" spacing={7} valign="center">
					<MatIcon
						name={typeof card.icon === 'string' && card.icon ? card.icon : 'check_circle'}
						size={15}
						class={typeof card.icon === 'string' && card.icon ? 'shell-primary-icon' : 'shell-good-icon'}
						filled
					/>
					<label xalign={0} class="ui-card-title">{card.title}</label>
					{#if cardMetrics.natW > 16 && cardMetrics.natH > 16}
						<label class="ui-card-dims shell-num">
							{cardMetrics.natW} × {cardMetrics.natH}
						</label>
					{/if}
				</box>
				<button
					type="end"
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
			</centerbox>

			{#if card.media?.path}
				{@const mediaPath = card.media.path}
				{@const canDrag = card.media.draggable !== false}
				<box
					class="ui-card-drag-frame"
					overflow="hidden"
					width-request={cardMetrics.boxW}
					height-request={cardMetrics.boxH}
					hexpand={false}
					vexpand={false}
					halign="center"
					tooltip={card.media.tooltip || 'Drag into any app'}
					{@attach attachGrabCursor()}
					{@attach nativeDragSource({
						action: 'copy',
						getFiles: () => (canDrag ? [mediaPath] : []),
						iconName: 'image-x-generic',
						onDragBegin: () => {
							cardDragging = true;
							ephemeralStore.setCardHovered(true);
						},
						onDragEnd: () => {
							cardDragging = false;
							ephemeralStore.setCardHovered(false);
						}
					})}
				>
					<overlay hexpand vexpand>
						<CoverImage
							file={mediaPath}
							width={cardMetrics.boxW}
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
			{/if}

			{#if card.statusNote || card.detail}
				<label xalign={0} class="ui-card-status" ellipsize="end" max-width-chars={38}>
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
	</window>
{/if}

<!-- 4. Persistent Notification-Style Prompt (`prompt` — Polkit auth, Bluetooth PIN) -->
{#if ephemeralStore.prompt}
	{@const p = ephemeralStore.prompt}
	<window
		class={['shell-notif-popups-window', { 'tablet-mode': isTablet }]}
		namespace="shell-notifications"
		layer="overlay"
		anchor="top right"
		layer-margin-top={20}
		layer-margin-right={0}
		exclusivity="ignore"
		keymode="exclusive"
		{monitor}
		decorated={false}
		{@attach setup((w: any) => {
			applyA11yToWindow(w);
			announce(w, `${p.title}${p.message ? `. ${p.message}` : ''}`, 'high');
		})}
		{@attach shortcut('Escape', () => ephemeralStore.dismissPrompt('dismissed'))}
	>
		<box class="np-window-pad np-stack-unfurled" orientation="vertical" width-request={410}>
			<box
				class="np-card solo"
				orientation="vertical"
				{@attach blurTarget('popover')}
				accessible-role="alert-dialog"
				aria-label={p.title}
			>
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
			</box>
		</box>
	</window>
{/if}
