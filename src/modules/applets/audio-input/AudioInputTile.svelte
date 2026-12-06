<script lang="ts">
	/**
	 * Uniform Microphone / Audio Input Slider ControlTile
	 * (`src/modules/applets/audio-input/AudioInputTile.svelte`).
	 */
	import type { AudioContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import { ControlTile, truncate } from '#ui';
	import { getAudioInputContext, type AudioInputConfig } from './index.ts';
	import AudioInputPanel from './AudioInputPanel.svelte';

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
		onexpand,
		onOpenPanel
	}: {
		ctx?: ModuleContext<AudioInputConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<AudioInputConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
		onExpand?: () => void;
		onexpand?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioInputContext());
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const externalExpand = $derived(onExpand ?? onexpand ?? onOpenPanel);
	const wheelStep = $derived.by(() => {
		const raw = Number(config?.stepPercent ?? resolvedCtx?.config?.stepPercent);
		return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.min(25, Math.round(raw))) : 5;
	});

	let localPopOpen = $state(false);
	let popoverWidget: PopoverLike | null = null;

	const icon = $derived(audio?.micMuted ? 'mic_off' : 'mic');
	const fullSourceName = $derived(audio?.defaultSource?.name ?? 'Default Microphone');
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
				<AudioInputPanel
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
			iconFilled={!audio.micMuted}
			title="Microphone"
			shortTitle={audio.micMuted ? 'Muted' : `${audio.micVolume}%`}
			subtitle={sourceLabel}
			active={!audio.micMuted}
			expanded={expanded || localPopOpen}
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
			onExpand={handleExpand}
		/>
	</box>
{/if}
