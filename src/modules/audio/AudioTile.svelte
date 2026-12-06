<script lang="ts">
	/**
	 * Uniform Audio Slider ControlTile (`src/modules/applets/audio/AudioTile.svelte`).
	 */
	import type { AudioContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate } from '#ui';
	import { audioVolumeIcon, getAudioContext, type AudioConfig } from './index.ts';
	import AudioPanel from './AudioPanel.svelte';

	interface PopoverLike {
		popup?: () => void;
		popdown?: () => void;
	}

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
		ctx?: ModuleContext<AudioConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<AudioConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioContext());
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: PopoverLike | null = null;

	const icon = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const sinkLabel = $derived(
		audio ? truncate(audio.defaultSink?.name ?? 'Audio Output', 18) : 'Unavailable'
	);

	function handleExpand() {
		if (externalExpand) {
			externalExpand();
			return;
		}
		if (localPopOpen && popoverWidget) popoverWidget.popdown?.();
		else localPopOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else localPopOpen = false;
	}

	const attachPop = setup((widget: PopoverLike) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (localPopOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if audio}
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
				<AudioPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			{rowSpan}
			{icon}
			iconFilled={!audio.muted}
			title={sinkLabel}
			shortTitle={audio.muted ? 'Mute' : `${audio.volume}%`}
			subtitle={sinkLabel}
			active={!audio.muted}
			expanded={expanded || localPopOpen}
			actionTooltip={audio.muted ? 'Unmute Audio' : 'Mute Audio'}
			tooltip={`Audio: ${audio.muted ? 'Muted' : `${audio.volume}%`} · ${audio.defaultSink?.name ?? 'Audio Output'}${audio.monoAudio ? ' · Mono' : ''}`}
			slider={{
				value: audio.volume,
				min: 0,
				max: 150,
				step: 1,
				wheelStep: 5,
				stickyDetent: 100,
				detentPullPx: 14,
				muted: audio.muted,
				valueLabel: audio.muted ? 'Muted' : `${audio.volume}%`,
				oninput: (v) => void audio.setVolume(v)
			}}
			onAction={() => void audio.toggleMute()}
			onExpand={handleExpand}
		/>
	</box>
{/if}
