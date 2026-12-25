<script lang="ts">
	/**
	 * Uniform Media ControlTile (`src/modules/media/MediaTile.svelte`).
	 */
	import type { MediaContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import {
		ControlTile,
		CoverImage,
		dismissPopover,
		MatIcon,
		PillPopover,
		truncate,
		useCapability,
		type CapabilityHostLike
	} from '#ui';
	import { getMediaContext, type MediaConfig } from './index.ts';
	import { normalizeTrackQuery } from './lyrics.ts';
	import MediaPanel from './MediaPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		rowSpan = 1,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<MediaConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<MediaConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getMediaContext());
	const mediaCap = useCapability<MediaContract>(() => resolvedCtx, () => host, 'media');
	const media = $derived(mediaCap.value);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

	const isActive = $derived(Boolean(media?.activePlayer));
	const is2D = $derived(rowSpan >= 2 && span >= 2);
	const isCompactSquare = $derived(is2D && span <= 2);
	const hasArt = $derived(Boolean(isActive && media?.artLocalPath));
	const clean = $derived(
		normalizeTrackQuery({
			title: media?.title ?? '',
			artist: media?.artist ?? '',
			album: media?.album ?? ''
		})
	);
	const title = $derived(
		isActive
			? truncate(
					clean.title || media?.activePlayer?.identity || 'Media',
					isCompactSquare ? 14 : span === 3 ? 18 : is2D ? 28 : 18
				)
			: 'Media'
	);
	const subtitle = $derived(
		isActive
			? truncate(
					clean.artist || media?.activePlayer?.identity || (media?.playing ? 'Playing' : 'Paused'),
					isCompactSquare ? 14 : span === 3 ? 16 : is2D ? 26 : 20
				)
			: 'Nothing playing'
	);
	const playerIdentity = $derived(truncate(media?.activePlayer?.identity || 'Media Player', 14));

	const closePopover = () => dismissPopover(popoverWidget, () => (localPopOpen = false));
	function handle2DExpand() {
		if (externalExpand) externalExpand();
		else if (localPopOpen && popoverWidget) dismissPopover(popoverWidget);
		else localPopOpen = true;
	}
</script>

{#snippet mediaPanel(close: () => void)}
	<MediaPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={close} />
{/snippet}

{#if media}
	{#if is2D}
		{@const pad = isCompactSquare ? 7 : 10}
		{@const navSz = isCompactSquare ? 24 : 28}
		{@const playSz = isCompactSquare ? 26 : 30}
		<box hexpand vexpand>
			{#if !externalExpand}
				<PillPopover bind:open={localPopOpen} class="media-popover media-applet-popover" onbind={(w) => (popoverWidget = w)}>
					{@render mediaPanel(closePopover)}
				</PillPopover>
			{/if}

			<overlay
				class="tile media-tile-2d tile-tall"
				class:has-art={hasArt}
				overflow="hidden"
				vexpand
				valign="fill"
				hexpand
				tooltip={`${title} · ${subtitle}`}
			>
				{#if hasArt}
					<CoverImage
						type="child"
						file={media.artLocalPath}
						scrim="bottom"
						hexpand
						vexpand
						width={Math.max(48, span * 40)}
						height={Math.max(48, rowSpan * 40)}
						label={`${title} album art`}
					/>
				{:else}
					<box type="child" hexpand vexpand valign="fill" halign="fill" class="media-tile-2d-fallback">
						<MatIcon name="music_note" size={32} center class="media-tile-2d-idle-icon" />
					</box>
				{/if}

				<button
					type="overlay"
					class="media-tile-2d-backdrop"
					vexpand
					valign="fill"
					hexpand
					focusable
					cursor="pointer"
					aria-expanded={expanded || localPopOpen}
					aria-label={`${title} — open media player`}
					onclick={handle2DExpand}
				/>

				<box
					type="overlay"
					hexpand
					vexpand={false}
					halign="fill"
					valign="start"
					margin-top={isCompactSquare ? 6 : 8}
					margin-start={isCompactSquare ? 8 : 10}
					margin-end={isCompactSquare ? 6 : 8}
					spacing={6}
					can-target={false}
				>
					{#if !isCompactSquare}
						<box class="media-tile-2d-badge" class:on-art={hasArt} spacing={5} valign="center">
							<MatIcon name="music_note" size={12} filled={Boolean(media.playing)} />
							<label class="media-tile-2d-source" ellipsize="end" max-width-chars={14}>{playerIdentity}</label>
						</box>
					{/if}
					<box hexpand />
					<box class="media-tile-2d-chevron-pill" class:on-art={hasArt} valign="center" halign="center">
						<MatIcon name="chevron_right" size={14} center />
					</box>
				</box>

				<box
					type="overlay"
					orientation="vertical"
					hexpand
					vexpand={false}
					valign="end"
					margin-bottom={pad}
					margin-start={pad}
					margin-end={pad}
					spacing={isCompactSquare ? 4 : 6}
					can-target={false}
				>
					<box orientation="vertical" spacing={1} hexpand halign="fill" can-target={false}>
						<label xalign={0.5} halign="center" class="media-tile-2d-title" class:on-art={hasArt} ellipsize="end" width-chars={1}>
							{title}
						</label>
						<label xalign={0.5} halign="center" class="media-tile-2d-artist" class:on-art={hasArt} ellipsize="end" width-chars={1}>
							{subtitle}
						</label>
					</box>
					<box spacing={isCompactSquare ? 4 : 10} halign="center" valign="center" can-target={true}>
						<button
							class="media-tile-2d-btn"
							class:on-art={hasArt}
							width-request={navSz}
							height-request={navSz}
							focusable
							sensitive={Boolean(isActive && media.canPrev)}
							aria-label="Previous track"
							tooltip="Previous"
							onclick={() => void media.prev()}
						>
							<MatIcon name="skip_previous" size={isCompactSquare ? 14 : 16} center />
						</button>
						<button
							class="media-tile-2d-play shell-btn-primary"
							class:on={Boolean(isActive && media.playing)}
							width-request={playSz}
							height-request={playSz}
							focusable
							sensitive={isActive}
							aria-label={media.playing ? 'Pause playback' : 'Play playback'}
							tooltip={media.playing ? 'Pause' : 'Play'}
							onclick={() => void media.playPause()}
						>
							<MatIcon name={media.playing ? 'pause' : 'play_arrow'} size={isCompactSquare ? 15 : 17} filled center />
						</button>
						<button
							class="media-tile-2d-btn"
							class:on-art={hasArt}
							width-request={navSz}
							height-request={navSz}
							focusable
							sensitive={Boolean(isActive && media.canNext)}
							aria-label="Next track"
							tooltip="Next"
							onclick={() => void media.next()}
						>
							<MatIcon name="skip_next" size={isCompactSquare ? 14 : 16} center />
						</button>
					</box>
				</box>
			</overlay>
		</box>
	{:else}
		<ControlTile
			{span}
			{rowSpan}
			icon={isActive ? (media.playing ? 'pause' : 'play_arrow') : 'music_note'}
			iconFilled={Boolean(media.playing)}
			{title}
			shortTitle={media.playing ? 'Playing' : 'Media'}
			{subtitle}
			active={Boolean(isActive && media.playing)}
			{expanded}
			actionTooltip={media.playing ? 'Pause Playback' : 'Play Media'}
			tooltip={`${title} · ${subtitle}`}
			popoverClass="media-popover media-applet-popover"
			onAction={isActive ? () => void media.playPause() : undefined}
			onExpand={externalExpand}
			panel={mediaPanel}
		/>
	{/if}
{/if}
