<script lang="ts">
	/**
	 * Uniform Audio Bar Pill (`src/modules/applets/audio/AudioPill.svelte`).
	 *
	 * - Semantic `<button>` pill showing volume icon, percentage, overdrive/mono indicators.
	 * - Scroll wheel adjusts volume, middle-click toggles mute, click opens `AudioPanel`,
	 *   right-click / touch `longPress` opens lazy `ContextMenu`.
	 */
	import { useConfigRev } from './config-rev.svelte.ts';
	import type { AudioContract } from './deps.types.ts';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import { hasBinary } from '#host';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		audioVolumeIcon,
		getAudioContext,
		resolveEndpointIcon,
		type AudioConfig
	} from './index.ts';
	import AudioPanel from './AudioPanel.svelte';

	interface PopoverLike {
		popup?: () => void;
		popdown?: () => void;
	}

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<AudioConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<AudioConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getAudioContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const mergedConfig = $derived.by<AudioConfig>(() => {
		void cfgRev.value;
		return {
			stepPercent: 5,
			showPercent: true,
			...(resolvedCtx?.config ?? {}),
			...(config ?? {})
		};
	});
	const audio = $derived<AudioContract | undefined>(
		resolvedCtx?.useOptional<AudioContract>('audio') ?? host?.registry?.useOptional<AudioContract>('audio')
	);
	const hasPactl = hasBinary('pactl');

	let popOpen = $state(false);
	let popoverWidget: PopoverLike | null = null;
	let ctxMenu: ContextMenuApi | null = null;

	const iconName = $derived(audio ? audioVolumeIcon(audio.volume, audio.muted) : 'volume_off');
	const isOverdrive = $derived(Boolean(audio && !audio.muted && audio.volume > 100));
	const step = $derived(mergedConfig.stepPercent ?? 5);

	const ariaLabel = $derived.by(() => {
		if (!audio) return 'Audio unavailable';
		const sink = audio.defaultSink?.name ? `, ${audio.defaultSink.name}` : '';
		const vol = audio.muted ? 'Muted' : `${audio.volume}%`;
		const extras = [
			audio.monoAudio ? 'Mono audio on' : '',
			audio.micMuted ? 'Microphone muted' : '',
			isOverdrive ? 'Overdrive active' : ''
		]
			.filter(Boolean)
			.join(', ');
		return `Volume ${vol}${sink}${extras ? `, ${extras}` : ''}`;
	});

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!audio) return [];
		return [
			{ id: 'hdr', label: truncate(audio.defaultSink?.name ?? 'Audio Output', 24), section: true },
			{
				id: 'mute',
				label: audio.muted ? 'Unmute Output' : 'Mute Output',
				icon: audio.muted ? 'volume_up' : 'volume_off',
				checked: audio.muted,
				action: () => void audio.toggleMute()
			},
			{
				id: 'mic-mute',
				label: audio.micMuted ? 'Unmute Microphone' : 'Mute Microphone',
				icon: audio.micMuted ? 'mic' : 'mic_off',
				checked: audio.micMuted,
				action: () => void audio.toggleMicMute()
			},
			{ id: 'sep1', label: '', separator: true },
			...(audio.nativeHelperAvailable || hasPactl
				? [
						{
							id: 'mono',
							label: 'Mono Audio',
							icon: 'hearing',
							checked: audio.monoAudio,
							action: () => void audio.setMonoAudio(!audio.monoAudio)
						} satisfies ContextMenuItem
					]
				: []),
			{
				id: 'overdrive',
				label: 'Overdrive (>100%)',
				icon: 'warning',
				checked: audio.overdriveEnabled,
				action: () => void audio.setOverdrive(!audio.overdriveEnabled)
			},
			...(audio.sinks.length > 1
				? [
						{ id: 'sep2', label: '', separator: true } satisfies ContextMenuItem,
						{ id: 'hdr-sinks', label: 'Output Device', section: true } satisfies ContextMenuItem,
						...audio.sinks.slice(0, 5).map(
							(sink): ContextMenuItem => ({
								id: `sink-${String(sink.id)}`,
								label: truncate(sink.name, 24),
								icon: resolveEndpointIcon(sink, 'sink'),
								checked: sink.isDefault,
								action: () => void audio.setDefaultSink(sink.id)
							})
						)
					]
				: [])
		];
	});

	function handleClick() {
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: PopoverLike) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

{#if audio}
	<button
		class="shell-pill audio-pill"
		class:warn={isOverdrive}
		class:muted={audio.muted}
		class:active={popOpen}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={popOpen}
		aria-haspopup={true}
		tooltip={`${ariaLabel} · Scroll: Volume · Middle-click: Mute`}
		onmiddleclick={() => {
			if (audio) void audio.toggleMute();
		}}
		{@attach contextMenuTrigger(() => ctxMenu)}
		onclick={handleClick}
		onscroll={({ dy }: { dy: number }) => {
			if (dy < 0) void audio.adjustVolume(step);
			else if (dy > 0) void audio.adjustVolume(-step);
		}}
	>
		<ContextMenu label="Audio quick actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

		{#if popOpen}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<AudioPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					active={popOpen}
					onClose={closePopover}
				/>
			</popover>
		{/if}

		<box spacing={4} valign="center">
			<MatIcon
				name={iconName}
				size={15}
				class={audio.muted ? 'shell-muted' : isOverdrive ? 'shell-warn-icon' : 'shell-primary-icon'}
			/>
			{#if mergedConfig.showPercent}
				<label class="shell-num audio-pill-pct" class:shell-muted={audio.muted}>
					{audio.muted ? 'Muted' : `${audio.volume}%`}
				</label>
			{/if}
			{#if isOverdrive}
				<MatIcon name="warning" size={12} class="shell-warn-icon" />
			{/if}
			{#if audio.monoAudio}
				<label class="shell-badge audio-mono-tag">M</label>
			{/if}
		</box>
	</button>
{/if}
