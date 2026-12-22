<script lang="ts">
	/**
	 * Native GTK4 `Gtk.DropDown` wrapper (`src/ui/components/SelectBox.svelte`, aliased as `ComboBox`).
	 *
	 * Uses GTK4's C-native virtualized `Gtk.ListView` popover with built-in `enable-search`,
	 * `Gtk.PropertyExpression` string filtering, scroll-to-selected, Wayland popover placement,
	 * and `attachFontPreviewFactory` from `../lib/surface.ts` when `previewFont` is set.
	 */
	import { getGI, setup } from '#gtk';
	import { attachFontPreviewFactory } from '../lib/surface.ts';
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
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk) return;

		try {
			if (Gtk.PropertyExpression && Gtk.StringObject) {
				widget.set_expression?.(Gtk.PropertyExpression.new(Gtk.StringObject.$gtype, null, 'string'));
			}
		} catch {
			// ignore if unavailable
		}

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
</script>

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
