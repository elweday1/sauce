<script lang="ts">
	/**
	 * Uniform Audio Slider ControlTile (`src/modules/applets/audio/AudioTile.svelte`).
	 */
	import { useConfigRev } from './config-rev.svelte.ts';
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
	const cfgRev = useConfigRev(() => resolvedCtx);
	const wheelStep = $derived.by(() => {
		void cfgRev.value;
		const raw = Number(config?.stepPercent ?? resolvedCtx?.config?.stepPercent);
		return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(25, Math.round(raw))) : 5;
	});

	let localPopOpen = $state(false);
	let popoverWidget: PopoverLike | null = null;

	const icon = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const fullSinkName = $derived(audio?.defaultSink?.name ?? 'Audio Output');
	const sinkLabel = $derived(
		audio ? truncate(fullSinkName, span >= 6 ? 28 : 18) : 'Unavailable'
	);
	const isOverdrive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));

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
					active={localPopOpen}
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<ControlTile
			{span}
			{rowSpan}
			{icon}
			iconFilled={!audio.muted}
			title={fullSinkName}
			shortTitle={audio.muted ? 'Mute' : `${audio.volume}%`}
			subtitle={sinkLabel}
			active={!audio.muted}
			expanded={expanded || localPopOpen}
			actionTooltip={audio.muted ? 'Unmute Audio' : 'Mute Audio'}
			tooltip={`Audio: ${audio.muted ? 'Muted' : `${audio.volume}%${isOverdrive ? ' (Overdrive)' : ''}`} · ${fullSinkName}${audio.monoAudio ? ' · Mono' : ''}`}
			slider={{
				value: audio.volume,
				min: 0,
				max: 150,
				step: 1,
				wheelStep,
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
