<script lang="ts">
	/**
	 * Reusable frosted-glass Context Menu for bar pills, list entries, tiles, and desktop widgets.
	 * Supports icons, right-aligned subtitles/hints, checked indicators, section headers,
	 * separators, disabled items, and destructive (danger) styling.
	 */
	import { animatePopover, setup } from 'svelte-gjs';
	import MatIcon from '../../components/MatIcon.svelte';

	export interface ContextMenuItem {
		id: string;
		label: string;
		icon?: string;
		subtitle?: string;
		checked?: boolean;
		danger?: boolean;
		disabled?: boolean;
		separator?: boolean;
		section?: boolean;
		action?: () => void;
	}

	export interface ContextMenuApi {
		open: () => void;
		close: () => void;
	}

	let {
		items = [],
		minWidth = 210,
		onbind
	}: {
		items: ContextMenuItem[];
		minWidth?: number;
		onbind?: (api: ContextMenuApi) => void;
	} = $props();

	let pop: any = null;

	const attachPop = setup((widget: any) => {
		pop = widget;
		onbind?.({
			open: () => widget.popup?.(),
			close: () => widget.popdown?.()
		});
		return () => {
			pop = null;
		};
	});
</script>

<popover
	type="context"
	{@attach attachPop}
	{@attach animatePopover()}
	class="dms-popover dms-ctx-popover"
	has-arrow={false}
>
	<box orientation="vertical" spacing={2} width-request={minWidth}>
		{#each items as item (item.id)}
			{#if item.separator}
				<separator class="dms-ctx-sep" margin-y={3} />
			{:else if item.section}
				<label xalign={0} class="dms-ctx-section">{item.label}</label>
			{:else}
				<button
					class="dms-list-btn dms-ctx-item"
					class:danger={item.danger}
					disabled={item.disabled}
					onclick={() => {
						pop?.popdown?.();
						item.action?.();
					}}
				>
					<box hexpand spacing={8} valign="center">
						{#if item.icon}
							<MatIcon
								name={item.icon}
								size={15}
								class={item.danger ? 'dms-danger-icon' : item.checked ? 'dms-primary-icon' : 'dms-muted'}
							/>
						{/if}
						<label hexpand xalign={0} class={item.danger ? 'dms-danger-icon' : ''}>{item.label}</label>
						{#if item.subtitle}
							<label class="dms-pop-sub dms-num">{item.subtitle}</label>
						{/if}
						{#if item.checked}
							<MatIcon name="check" size={14} class="dms-primary-icon" />
						{/if}
					</box>
				</button>
			{/if}
		{/each}
	</box>
</popover>
