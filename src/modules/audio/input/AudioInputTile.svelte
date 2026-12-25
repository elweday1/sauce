<script lang="ts">
	/**
	 * Uniform Microphone / Audio Input Slider ControlTile (`src/modules/audio/input/AudioInputTile.svelte`).
	 */
	import type { AudioContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, truncate, useCapability, type CapabilityHostLike } from '#ui';
	import { configRevision, getAudioInputContext, resolveMicStepPercent, type AudioInputConfig } from './audio-input.ts';
	import AudioInputPanel from './AudioInputPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		rowSpan = 1,
		expanded = false,
		onExpand,
		onexpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<AudioInputConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<AudioInputConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioInputContext());
	const audioCap = useCapability<AudioContract>(() => resolvedCtx, () => host, 'audio');
	const audio = $derived(audioCap.value);
	const externalExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const wheelStep = $derived.by(() => {
		void configRevision();
		return resolveMicStepPercent(config, resolvedCtx?.config);
	});
	const fullSourceName = $derived(audio?.defaultSource?.name ?? 'Default Microphone');
	const sourceLabel = $derived(audio ? truncate(audio.defaultSource?.name ?? 'Microphone', 18) : 'Unavailable');
</script>

{#if audio}
	<ControlTile
		{span}
		{rowSpan}
		icon={audio.micMuted ? 'mic_off' : 'mic'}
		iconFilled={!audio.micMuted}
		title="Microphone"
		shortTitle={audio.micMuted ? 'Muted' : `${audio.micVolume}%`}
		subtitle={sourceLabel}
		active={!audio.micMuted}
		{expanded}
		actionTooltip={audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
		tooltip={`Microphone: ${audio.micMuted ? 'Muted' : `${audio.micVolume}%`} · ${fullSourceName}${audio.noiseSuppression ? ' · Noise Suppression' : ''}`}
		slider={{
			value: audio.micVolume,
			min: 0,
			max: 100,
			step: 1,
			wheelStep,
			muted: audio.micMuted,
			valueLabel: audio.micMuted ? 'Muted' : `${audio.micVolume}%`,
			oninput: (v) => void audio.setMicVolume(v)
		}}
		onAction={() => void audio.toggleMicMute()}
		onExpand={externalExpand}
	>
		{#snippet panel(close)}
			<AudioInputPanel ctx={resolvedCtx} {host} {config} presentation="popover" onClose={close} />
		{/snippet}
	</ControlTile>
{/if}
