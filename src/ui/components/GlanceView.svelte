<script lang="ts">
	/**
	 * Generic Glance Renderer (`src/ui/components/GlanceView.svelte`).
	 *
	 * Renders a module's `Glance` (icon, label, sublabel, badge, tone, active) with its
	 * gestures — primary click, secondary (middle) click, scroll — and its `actions()` as a
	 * right-click menu. Any host can show any module without the module shipping a
	 * host-specific component.
	 */
	import ContextMenu from './ContextMenu.svelte';
	import MatIcon from './Icon.svelte';
	import SurfaceFrame from './SurfaceFrame.svelte';
	import { contextMenuTrigger } from '../lib/context-menu-trigger.ts';
	import type { Action, Glance } from '../lib/glance.svelte.ts';
	import type { ContextMenuApi, ContextMenuItem } from '../lib/types.ts';

	let {
		glance,
		actions = [],
		onExpand,
		variant = 'inline',
		iconSize = 15,
		spacing = 6,
		class: className = ''
	}: {
		glance: Glance;
		/** Shown as a right-click menu. */
		actions?: readonly Action[];
		/** Host fallback for primary activation (e.g. open the module's view). */
		onExpand?: () => void;
		/** `inline`: chromeless, sits inside a host group. `pill`: standalone surface pill. */
		variant?: 'inline' | 'pill';
		iconSize?: number;
		spacing?: number;
		class?: string;
	} = $props();

	let menu: ContextMenuApi | null = null;
	const noopAttach = () => {};

	const primary = $derived(glance.primary ?? onExpand);
	const interactive = $derived(Boolean(primary || glance.secondary || glance.scroll || actions.length > 0));
	const toneClass = $derived(glance.tone ? `tone-${glance.tone}` : '');
	const hasBadge = $derived(glance.badge !== undefined && glance.badge !== '' && glance.badge !== 0);
	const ariaLabel = $derived(glance.tooltip || [glance.label, glance.sublabel].filter(Boolean).join(' ') || undefined);

	const menuItems = $derived.by<ContextMenuItem[]>(() => {
		const items: ContextMenuItem[] = [];
		let lastGroup: string | undefined;
		for (const action of actions) {
			if (action.group !== lastGroup) {
				if (items.length > 0) items.push({ id: `sep-${action.id}`, label: '', separator: true });
				if (action.group) items.push({ id: `hdr-${action.id}`, label: action.group, section: true });
				lastGroup = action.group;
			}
			items.push({
				id: action.id,
				label: action.label ?? action.id,
				icon: action.icon,
				subtitle: action.sublabel,
				checked: action.active,
				danger: action.tone === 'danger',
				disabled: action.disabled,
				action: action.run
			});
		}
		return items;
	});

	function handlePointerDown(e: { button?: number; preventDefault?(): void; stopPropagation?(): void }): void {
		if (e.button !== 1 || !glance.secondary) return;
		e.preventDefault?.();
		e.stopPropagation?.();
		glance.secondary();
	}
</script>

{#snippet body()}
	<box class={['shell-glance-body', { 'shell-glance-stacked': glance.layout === 'stacked' }]} orientation="horizontal" {spacing} valign="center" halign="center">
		{#if glance.icon}
			{#if hasBadge}
				<overlay class="shell-glance-badge-wrap" overflow="visible" valign="center">
					<box type="child" hexpand={false} vexpand={false} valign="center" halign="center">
						<MatIcon name={glance.icon} size={iconSize} filled={glance.active} class="shell-glance-icon" />
					</box>
					<label type="overlay" class="shell-glance-badge shell-num" label={String(glance.badge)} halign="end" valign="start" />
				</overlay>
			{:else}
				<MatIcon name={glance.icon} size={iconSize} filled={glance.active} class="shell-glance-icon" />
			{/if}
		{/if}
		{#if glance.layout === 'stacked'}
			<box class="shell-glance-stack" orientation="vertical" spacing={0} valign="center">
				{#if glance.label}
					<label class="shell-glance-label shell-num" label={glance.label} xalign={1} valign="center" />
				{/if}
				{#if glance.sublabel}
					<label class="shell-glance-sublabel shell-num" label={glance.sublabel} xalign={1} valign="center" />
				{/if}
			</box>
		{:else}
			{#if glance.sublabel}
				<label class="shell-glance-sublabel" label={glance.sublabel} valign="center" />
			{/if}
			{#if glance.label}
				<label class="shell-glance-label shell-num" label={glance.label} valign="center" />
			{/if}
		{/if}
	</box>
{/snippet}

{#snippet button()}
	<button
		type={variant === 'pill' ? 'child' : undefined}
		class={['shell-glance', `shell-glance-${variant}`, toneClass, className, { 'shell-pill': variant === 'pill', active: glance.active }]}
		vexpand
		focusable
		tooltip={glance.tooltip}
		aria-label={ariaLabel}
		aria-pressed={glance.active}
		{@attach actions.length > 0 ? contextMenuTrigger(() => menu) : noopAttach}
		onpointerdowncapture={handlePointerDown}
		onscroll={glance.scroll ? ({ dy }: { dy: number }) => Boolean(glance.scroll?.(dy)) : undefined}
		onclick={() => primary?.()}
	>
		{#if actions.length > 0}
			<ContextMenu items={menuItems} minWidth={220} label={`${glance.label ?? 'Item'} options`} onbind={(api) => (menu = api)} />
		{/if}
		{@render body()}
	</button>
{/snippet}

{#if !interactive}
	<box class={['shell-glance', `shell-glance-${variant}`, toneClass, className]} valign="center" tooltip={glance.tooltip}>
		{@render body()}
	</box>
{:else if variant === 'pill'}
	<SurfaceFrame class="shell-glance-frame" active={Boolean(glance.active)} hexpand={false} vexpand={false} valign="center">
		{@render button()}
	</SurfaceFrame>
{:else}
	{@render button()}
{/if}
