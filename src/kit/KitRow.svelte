<script lang="ts">
	/**
	 * Libadwaita ActionRow / ExpanderRow Ergonomic Primitive (`src/kit/KitRow.svelte`).
	 *
	 * - Enforces proper `hexpand`, `xalign={0}`, and ellipsizing/wrapping so long labels, RTL text,
	 *   and CJK+emoji strings never clip vertically or blow out parent popover widths.
	 */
	import type { Snippet } from 'svelte';
	import { clickGesture } from '#ui/gestures';
	import { isReducedMotion } from '#ui/motion';
	import KitIcon from './KitIcon.svelte';

	let {
		title,
		subtitle,
		icon,
		badge,
		expandable = false,
		expanded = $bindable(false),
		wrapSubtitle = false,
		clickable = false,
		class: className = '',
		onclick,
		suffix,
		children
	}: {
		title: string;
		subtitle?: string;
		icon?: string;
		badge?: string;
		expandable?: boolean;
		expanded?: boolean;
		wrapSubtitle?: boolean;
		clickable?: boolean;
		class?: string;
		onclick?: () => void;
		suffix?: Snippet;
		children?: Snippet;
	} = $props();

	const isInteractive = $derived(Boolean(onclick) || clickable || expandable);

	function handleRowClick(): void {
		if (expandable) {
			expanded = !expanded;
		}
		onclick?.();
	}

	function handleRowKeyDown(e: { key: string; preventDefault: () => void }): boolean {
		if (!isInteractive) return false;
		if (e.key === 'Enter' || e.key === ' ') {
			e.preventDefault();
			handleRowClick();
			return true;
		}
		return false;
	}
</script>

<box orientation="vertical" hexpand={true} class="kit-row-wrap {className}">
	<box
		orientation="horizontal"
		spacing={10}
		hexpand={true}
		valign="center"
		class="kit-row"
		class:interactive={isInteractive}
		cursor={isInteractive ? 'pointer' : 'default'}
		focusable={isInteractive}
		accessible-role={isInteractive ? 'button' : 'group'}
		aria-label={title}
		onkeydown={isInteractive ? handleRowKeyDown : undefined}
		{@attach isInteractive ? clickGesture(handleRowClick) : undefined}
	>
		{#if icon}
			<KitIcon name={icon} size={18} />
		{/if}

		<box orientation="vertical" spacing={2} hexpand={true} valign="center">
			<label
				label={title}
				class="kit-row-title"
				xalign={0}
				hexpand={true}
				ellipsize="end"
				lines={1}
			/>
			{#if subtitle}
				<label
					label={subtitle}
					class="kit-row-subtitle"
					xalign={0}
					hexpand={true}
					wrap={wrapSubtitle}
					ellipsize={wrapSubtitle ? 'none' : 'end'}
					lines={wrapSubtitle ? 4 : 1}
				/>
			{/if}
		</box>

		{#if badge}
			<box class="kit-badge" valign="center">
				<label label={badge} />
			</box>
		{/if}

		{#if suffix}
			<box orientation="horizontal" spacing={6} valign="center">
				{@render suffix()}
			</box>
		{/if}

		{#if expandable}
			<KitIcon name={expanded ? 'expand_less' : 'expand_more'} size={18} />
		{/if}
	</box>

	{#if expandable && children}
		<revealer
			reveal-child={expanded}
			transition-type="slide-down"
			transition-duration={isReducedMotion() ? 0 : 150}
		>
			<box orientation="vertical" spacing={6} class="kit-row-body" hexpand={true}>
				{@render children()}
			</box>
		</revealer>
	{/if}
</box>
