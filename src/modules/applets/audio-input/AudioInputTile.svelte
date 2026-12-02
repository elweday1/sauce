<script lang="ts">
	/**
	 * Uniform Microphone / Audio Input Slider ControlTile
	 * (`src/modules/applets/audio-input/AudioInputTile.svelte`).
	 */
	import type { AudioContract } from '#modules/pipewire/types';
	import { animatePopover, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import { ControlTile, truncate } from '#ui';
	import { getAudioInputContext, type AudioInputConfig } from './index.ts';
	import AudioInputPanel from './AudioInputPanel.svelte';

	let {
		ctx,
		host,
		config,
		span = 4,
		expanded = false,
		onExpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<AudioInputConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<AudioInputConfig>;
		span?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioInputContext());
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const externalExpand = $derived(onExpand ?? onOpenPanel);

	let localPopOpen = $state(false);
	let popoverWidget: any = null;

	const icon = $derived(audio?.micMuted ? 'mic_off' : 'mic');
	const sourceLabel = $derived(
		audio ? truncate(audio.defaultSource?.name ?? 'Microphone', 18) : 'Unavailable'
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
				<AudioInputPanel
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
			{icon}
			iconFilled={!audio.micMuted}
			title={sourceLabel}
			shortTitle={audio.micMuted ? 'Muted' : `${audio.micVolume}%`}
			subtitle={sourceLabel}
			active={!audio.micMuted}
			expanded={expanded || localPopOpen}
			actionTooltip={audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone'}
			tooltip={`Microphone: ${audio.micMuted ? 'Muted' : `${audio.micVolume}%`} · ${sourceLabel}`}
			slider={{
				value: audio.micVolume,
				min: 0,
				max: 100,
				step: 1,
				wheelStep: 5,
				muted: audio.micMuted,
				valueLabel: audio.micMuted ? 'Muted' : `${audio.micVolume}%`,
				oninput: (v) => void audio.setMicVolume(v)
			}}
			onAction={() => void audio.toggleMicMute()}
			onExpand={handleExpand}
		/>
	</box>
{/if}
