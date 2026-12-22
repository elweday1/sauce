<script lang="ts">
	/**
	 * Shared Inline Audio Endpoint Route Selector (`src/modules/audio/AudioRouteWell.svelte`).
	 *
	 * Used by `AudioPanel` (routing playback streams to sinks) and `AudioInputPanel`
	 * (routing recording apps to input sources).
	 */
	import { scaleDuration } from '#ui/motion';
	import { MatIcon } from '#ui';
	import type { AudioEndpoint } from './deps.types.ts';

	let {
		open,
		endpoints,
		selectedId,
		headingLabel,
		accessibleLabel,
		actionPrefix,
		maxChars,
		showDefaultTag = false,
		checkIcon = 'check',
		wellClass = 'shell-card well compact audio-route-well',
		marginX = 0,
		resolveIcon,
		onSelect
	}: {
		open: boolean;
		endpoints: readonly AudioEndpoint[];
		selectedId: number | string | undefined;
		headingLabel: string;
		accessibleLabel: string;
		actionPrefix: string;
		maxChars?: number;
		showDefaultTag?: boolean;
		checkIcon?: 'check' | 'check_circle';
		wellClass?: string;
		marginX?: number;
		resolveIcon: (ep: AudioEndpoint) => string;
		onSelect: (ep: AudioEndpoint) => void;
	} = $props();
</script>

<revealer
	reveal-child={open}
	transition-type="slide-down"
	transition-duration={scaleDuration(180)}
>
	<box
		class={wellClass}
		orientation="vertical"
		spacing={3}
		margin-start={marginX || undefined}
		margin-end={marginX || undefined}
		accessible-role="listbox"
		aria-label={accessibleLabel}
	>
		<label xalign={0} class="shell-section-label">{headingLabel}</label>
		{#each endpoints as ep (ep.id)}
			{@const isRouted = selectedId !== undefined && selectedId === ep.id}
			<button
				class="shell-list-btn"
				class:selected={isRouted}
				focusable
				role="option"
				aria-selected={isRouted}
				aria-label={`${actionPrefix} ${ep.name}`}
				tooltip={ep.name}
				onclick={() => onSelect(ep)}
			>
				<centerbox>
					<box type="start" spacing={6} valign="center" margin-end={8}>
						<MatIcon
							name={resolveIcon(ep)}
							size={14}
							class={isRouted ? 'shell-primary-icon' : 'shell-muted'}
						/>
						<label xalign={0} ellipsize="end" width-chars={1} max-width-chars={maxChars}>
							{ep.name}
						</label>
					</box>
					<box type="end" spacing={4} valign="center">
						{#if showDefaultTag && ep.isDefault}
							<label class="shell-pop-sub">Default</label>
						{/if}
						{#if isRouted}
							<MatIcon name={checkIcon} size={checkIcon === 'check' ? 15 : 14} class="shell-primary-icon" />
						{/if}
					</box>
				</centerbox>
			</button>
		{/each}
	</box>
</revealer>
