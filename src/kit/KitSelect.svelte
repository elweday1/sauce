<script lang="ts" generics="T extends string | number">
	/**
	 * Dropdown Select Built on `KitPopover` (`src/kit/KitSelect.svelte`).
	 *
	 * - Uses native GTK4 `Gtk.Popover` (`xdg_popup`) so clicking outside anywhere closes it,
	 *   closing a parent popover automatically cascades and closes nested `KitSelect`s, and
	 *   optional `searchable` filtering activates automatically for long option lists.
	 */
	import type { AnchorPlacement } from './anchoring.ts';
	import KitButton from './KitButton.svelte';
	import KitIcon from './KitIcon.svelte';
	import KitInput from './KitInput.svelte';
	import KitPopover from './KitPopover.svelte';
	import type { SelectOption } from './types.ts';

	let {
		options,
		value = $bindable(),
		placeholder = 'Select…',
		disabled = false,
		searchable,
		searchPlaceholder = 'Filter options…',
		placement = 'bottom-start',
		reduceMotion = false,
		minWidth,
		class: className = '',
		onchange
	}: {
		options: Array<SelectOption<T>>;
		value: T;
		placeholder?: string;
		disabled?: boolean;
		searchable?: boolean;
		searchPlaceholder?: string;
		placement?: AnchorPlacement;
		reduceMotion?: boolean;
		minWidth?: number;
		nested?: boolean;
		class?: string;
		onchange?: (val: T) => void;
	} = $props();

	let open = $state(false);
	let query = $state('');
	let triggerWidget: any = $state(null);
	let popoverApi: { wasRecentlyDismissed?: (windowMs?: number) => boolean } | undefined = $state();

	const showSearch = $derived(searchable ?? options.length >= 6);
	const selectedOption = $derived(options.find((o) => o.value === value) ?? null);
	const filteredOptions = $derived.by(() => {
		const q = query.trim().toLowerCase();
		if (!q || !showSearch) return options;
		return options.filter(
			(o) =>
				o.label.toLowerCase().includes(q) ||
				(o.description ? o.description.toLowerCase().includes(q) : false)
		);
	});

	function choose(next: T): void {
		open = false;
		query = '';
		if (next !== value) {
			value = next;
			onchange?.(next);
		}
	}

	function handleTriggerClick(): void {
		if (disabled) return;
		if (!open && popoverApi?.wasRecentlyDismissed?.(150)) return;
		query = '';
		open = !open;
	}
</script>

<box orientation="horizontal" class="kit-select {className}" valign="center">
	<KitButton
		class="kit-select-trigger"
		label={selectedOption?.label ?? placeholder}
		icon={selectedOption?.icon}
		iconEnd={open ? 'expand_less' : 'expand_more'}
		active={open}
		{disabled}
		onWidgetRef={(w) => (triggerWidget = w)}
		onclick={handleTriggerClick}
	/>

	<KitPopover
		bind:this={popoverApi}
		bind:open
		anchorWidget={triggerWidget}
		{placement}
		offsetPx={8}
		{reduceMotion}
		width={minWidth ?? 240}
		maxHeight={340}
		onOpenChange={(next) => {
			if (!next) query = '';
		}}
	>
		<box orientation="vertical" spacing={4} class="kit-select-list">
			{#if showSearch}
				<KitInput
					bind:value={query}
					type="search"
					placeholder={searchPlaceholder}
					clearable={true}
				/>
			{/if}

			{#if filteredOptions.length === 0}
				<label label="No matching options" class="kit-row-subtitle" xalign={0.5} margin-y={8} />
			{:else}
				{#each filteredOptions as opt (String(opt.value))}
					{@const selected = opt.value === value}
					<button
						class="kit-select-option"
						class:selected
						cursor="pointer"
						hexpand={true}
						onclicked={() => choose(opt.value)}
					>
						<box orientation="horizontal" spacing={8} hexpand={true} valign="center">
							{#if opt.icon}
								<KitIcon name={opt.icon} size={15} />
							{/if}
							<box orientation="vertical" spacing={1} hexpand={true}>
								<label label={opt.label} xalign={0} hexpand={true} ellipsize="end" />
								{#if opt.description}
									<label
										label={opt.description}
										class="kit-row-subtitle"
										xalign={0}
										hexpand={true}
										ellipsize="end"
									/>
								{/if}
							</box>
							{#if selected}
								<KitIcon name="check" size={15} />
							{/if}
						</box>
					</button>
				{/each}
			{/if}
		</box>
	</KitPopover>
</box>
