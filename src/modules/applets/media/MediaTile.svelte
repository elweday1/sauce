<script lang="ts">
	/**
	 * Uniform Media ControlTile (`src/modules/applets/media/MediaTile.svelte`).
	 */
	import type { MediaContract } from '#modules/mpris/types';
	import { animatePopover, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate } from '#ui';
	import { getMediaContext, type MediaConfig } from './index.ts';
	import { normalizeTrackQuery } from './lyrics.ts';
	import MediaPanel from './MediaPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<MediaConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<MediaConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getMediaContext());
	const media = $derived<MediaContract | undefined>(
		resolvedCtx?.useOptional<MediaContract>('media') ?? host?.registry?.useOptional<MediaContract>('media')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

	const isActive = $derived(Boolean(media?.activePlayer));
	const clean = $derived(
		normalizeTrackQuery({
			title: media?.title ?? '',
			artist: media?.artist ?? '',
			album: media?.album ?? ''
		})
	);
	const title = $derived(
		isActive ? truncate(clean.title || media?.activePlayer?.identity || 'Media', 18) : 'Media'
	);
	const subtitle = $derived(
		isActive
			? truncate(clean.artist || media?.activePlayer?.identity || (media?.playing ? 'Playing' : 'Paused'), 20)
			: 'Nothing playing'
	);

	function handleExpand() {
		if (externalExpand) {
			externalExpand();
			return;
		}
		if (localPopOpen && popoverWidget) popoverWidget.popdown?.();
		else localPopOpen = true;
	}

	const attachPop = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (localPopOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if media}
	<box hexpand vexpand>
		{#if localPopOpen && !externalExpand}
			<popover
				{@attach animatePopover()}
				{@attach attachPop}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (localPopOpen = false)}
			>
				<MediaPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					onClose={() => (localPopOpen = false)}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			icon={isActive ? (media.playing ? 'pause' : 'play_arrow') : 'music_note'}
			iconFilled={Boolean(media.playing)}
			{title}
			shortTitle={media.playing ? 'Playing' : 'Media'}
			{subtitle}
			active={Boolean(isActive && media.playing)}
			expanded={expanded || localPopOpen}
			actionTooltip={media.playing ? 'Pause Playback' : 'Play Media'}
			tooltip={`${title} · ${subtitle}`}
			onAction={isActive ? () => void media.playPause() : undefined}
			onExpand={handleExpand}
		/>
	</box>
{/if}
