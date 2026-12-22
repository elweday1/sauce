<script lang="ts">
	/**
	 * Standardized Edit-Mode Header Bar for Editable 2D Grids
	 * (`src/ui/components/EditableGridHeader.svelte`).
	 *
	 * Shared between `ControlCenterPanel` and `DashPanel` while preserving each module's
	 * exact CSS classes, icon sizes, button sizing, and accessibility labels.
	 */
	import MatIcon from './Icon.svelte';

	let {
		title,
		subtitle,
		headerClass,
		badgeClass = 'cc-icon-badge',
		badgeSize = 32,
		badgeIconSize = 16,
		badgeIconClass = 'shell-primary-icon',
		titleClass = 'shell-pop-title',
		subtitleClass = 'shell-pop-sub shell-num',
		spacing = 8,
		actionsSpacing = 5,
		buttonClass = 'shell-icon-btn sm',
		doneButtonClass = 'shell-icon-btn sm on',
		buttonSize = 30,
		iconSize = 15,
		canUndo = false,
		canAdd = false,
		addActive = false,
		undoAriaLabel = 'Undo layout change',
		addAriaLabel = 'Add item',
		addTooltip = 'Add',
		resetAriaLabel = 'Reset layout',
		resetTooltip = 'Reset Layout',
		doneAriaLabel = 'Done customizing',
		onUndo,
		onAdd,
		onReset,
		onDone
	}: {
		title: string;
		subtitle: string;
		headerClass: string;
		badgeClass?: string;
		badgeSize?: number;
		badgeIconSize?: number;
		badgeIconClass?: string;
		titleClass?: string;
		subtitleClass?: string;
		spacing?: number;
		actionsSpacing?: number;
		buttonClass?: string;
		doneButtonClass?: string;
		buttonSize?: number;
		iconSize?: number;
		canUndo?: boolean;
		canAdd?: boolean;
		addActive?: boolean;
		undoAriaLabel?: string;
		addAriaLabel?: string;
		addTooltip?: string;
		resetAriaLabel?: string;
		resetTooltip?: string;
		doneAriaLabel?: string;
		onUndo: () => void;
		onAdd: () => void;
		onReset: () => void;
		onDone: () => void;
	} = $props();
</script>

<box class={headerClass} hexpand {spacing} valign="center">
	<box
		class={badgeClass}
		width-request={badgeSize}
		height-request={badgeSize}
		hexpand={false}
		vexpand={false}
		halign="center"
		valign="center"
	>
		<MatIcon name="dashboard_customize" size={badgeIconSize} center class={badgeIconClass} />
	</box>
	<box orientation="vertical" spacing={spacing >= 10 ? 1 : 0} hexpand valign="center">
		<label xalign={0} class={titleClass} hexpand ellipsize="end" width-chars={1} accessible-role="heading">
			{title}
		</label>
		<label xalign={0} class={subtitleClass} hexpand ellipsize="end" width-chars={1}>
			{subtitle}
		</label>
	</box>
	<box spacing={actionsSpacing} valign="center" hexpand={false}>
		{#if canUndo}
			<button
				class={buttonClass}
				width-request={buttonSize}
				height-request={buttonSize}
				hexpand={false}
				valign="center"
				focusable
				aria-label={undoAriaLabel}
				tooltip="Undo (Ctrl+Z)"
				onclick={onUndo}
			>
				<MatIcon name="undo" size={iconSize} center />
			</button>
		{/if}
		{#if canAdd}
			<button
				class={buttonClass}
				class:on={addActive}
				width-request={buttonSize}
				height-request={buttonSize}
				hexpand={false}
				valign="center"
				focusable
				aria-pressed={addActive || undefined}
				aria-label={addAriaLabel}
				tooltip={addTooltip}
				onclick={onAdd}
			>
				<MatIcon name={addActive ? 'close' : 'add'} size={iconSize + 1} center />
			</button>
		{/if}
		<button
			class={buttonClass}
			width-request={buttonSize}
			height-request={buttonSize}
			hexpand={false}
			valign="center"
			focusable
			aria-label={resetAriaLabel}
			tooltip={resetTooltip}
			onclick={onReset}
		>
			<MatIcon name="restart_alt" size={iconSize} center />
		</button>
		<button
			class={doneButtonClass}
			width-request={buttonSize}
			height-request={buttonSize}
			hexpand={false}
			valign="center"
			focusable
			aria-label={doneAriaLabel}
			tooltip="Done Editing"
			onclick={onDone}
		>
			<MatIcon name="check" size={iconSize} center />
		</button>
	</box>
</box>
