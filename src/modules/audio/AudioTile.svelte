<script lang="ts">
	/**
	 * Uniform Audio Slider ControlTile (`src/modules/audio/AudioTile.svelte`).
	 */
	import type { AudioContract } from './deps.types.ts';
	import type { ModuleContext } from '#host/types';
	import { ControlTile, truncate, useCapability, useConfigRev, type CapabilityHostLike } from '#ui';
	import { audioVolumeIcon, getAudioContext, type AudioConfig } from './index.ts';
	import AudioPanel from './AudioPanel.svelte';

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
		host?: CapabilityHostLike | null;
		config?: Partial<AudioConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioContext());
	const audioCap = useCapability<AudioContract>(() => resolvedCtx, () => host, 'audio');
	const audio = $derived(audioCap.value);
	const externalExpand = $derived(onExpand ?? onOpenPanel);
	const cfgRev = useConfigRev(() => resolvedCtx);
	const wheelStep = $derived.by(() => {
		void cfgRev.value;
		const raw = Number(config?.stepPercent ?? resolvedCtx?.config?.stepPercent);
		return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(25, Math.round(raw))) : 5;
	});

	const icon = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const fullSinkName = $derived(audio?.defaultSink?.name ?? 'Audio Output');
	const sinkLabel = $derived(audio ? truncate(fullSinkName, span >= 6 ? 28 : 18) : 'Unavailable');
	const isOverdrive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));
</script>

{#if audio}
	<ControlTile
		{span}
		{rowSpan}
		{icon}
		iconFilled={!audio.muted}
		title={fullSinkName}
		shortTitle={audio.muted ? 'Mute' : `${audio.volume}%`}
		subtitle={sinkLabel}
		active={!audio.muted}
		{expanded}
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
		onExpand={externalExpand}
	>
		{#snippet panel(close)}
			<AudioPanel ctx={resolvedCtx} {host} {config} presentation="popover" active onClose={close} />
		{/snippet}
	</ControlTile>
{/if}
