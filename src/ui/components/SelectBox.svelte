<script lang="ts">
	/**
	 * Native GTK4 `Gtk.DropDown` wrapper (`src/ui/components/SelectBox.svelte`, aliased as `ComboBox`).
	 *
	 * Uses GTK4's C-native virtualized `Gtk.ListView` popover with built-in `enable-search`,
	 * `Gtk.PropertyExpression` string filtering, scroll-to-selected, Wayland popover placement,
	 * and `attachFontPreviewFactory` from `../lib/surface.ts` when `previewFont` is set.
	 */
	import { attachFontPreviewFactory, configureDropDownSearch, setup } from '../lib/surface.ts';
	import { resolveSlot } from '../lib/slots.svelte.ts';
	import type { SelectBoxOption } from '../lib/types.ts';

	export type { SelectBoxOption };

	let {
		options = [],
		value = '',
		placeholder = 'Select…',
		ariaLabel = 'Select option',
		searchable,
		disabled = false,
		onchange
	}: {
		options: readonly SelectBoxOption[];
		value?: string;
		placeholder?: string;
		ariaLabel?: string;
		searchPlaceholder?: string;
		mode?: 'select' | 'combobox';
		searchable?: boolean;
		allowCustom?: boolean;
		clearable?: boolean;
		disabled?: boolean;
		minPopoverWidth?: number;
		maxLabelChars?: number;
		onchange?: (value: string) => void;
	} = $props();

	const labels = $derived(
		options.length > 0 ? options.map((o) => o.label) : [value || placeholder]
	);
	const selectedIndex = $derived.by(() => {
		const idx = options.findIndex((o) => o.value === value);
		return idx >= 0 ? idx : 0;
	});
	const enableSearch = $derived(searchable ?? options.length > 7);
	const hasFontPreview = $derived(options.some((o) => Boolean(o.previewFont)));

	const attachDropDown = setup((widget: any) => {
		configureDropDownSearch(widget);

		if (hasFontPreview) {
			attachFontPreviewFactory(widget);
		}
		return () => {
			try {
				widget.set_factory?.(null);
				widget.set_list_factory?.(null);
			} catch {
				// ignore
			}
		};
	});
	const selectSkin = $derived(resolveSlot('ui.select'));
</script>

{#if selectSkin}
	{@render selectSkin({ options, value, placeholder, ariaLabel, searchable: enableSearch, disabled, onchange })}
{:else}
<dropdown
	{@attach attachDropDown}
	class="shell-native-dropdown"
	hexpand={false}
	valign="center"
	sensitive={!disabled && options.length > 0}
	enable-search={enableSearch}
	items={labels}
	selected-index={selectedIndex}
	aria-label={ariaLabel}
	onchange={(idx: number) => {
		const opt = options[idx];
		if (opt && opt.value !== value) {
			onchange?.(opt.value);
		}
	}}
/>
{/if}
