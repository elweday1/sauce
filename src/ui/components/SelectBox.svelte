<script lang="ts">
	/**
	 * Native GTK4 `Gtk.DropDown` wrapper (`src/ui/components/SelectBox.svelte`, aliased as `ComboBox`).
	 *
	 * Uses GTK4's C-native virtualized `Gtk.ListView` popover with built-in `enable-search`,
	 * `Gtk.PropertyExpression` string filtering, scroll-to-selected, Wayland popover placement,
	 * and a `Gtk.SignalListItemFactory` that renders live Pango font previews when `previewFont` is set.
	 */
	import { getGI, setup, SignalScope } from '#gtk';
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

	function escapePango(text: string): string {
		return text
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&apos;');
	}

	const attachDropDown = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Pango = getGI('Pango', '1.0');
		if (!Gtk) return;

		// Wire PropertyExpression so Gtk.DropDown's native `enable-search` filters Gtk.StringObject labels
		try {
			if (Gtk.PropertyExpression && Gtk.StringObject) {
				const expr = Gtk.PropertyExpression.new(Gtk.StringObject.$gtype, null, 'string');
				widget.set_expression?.(expr);
			}
		} catch {
			// ignore if unavailable
		}

		// When options have `previewFont`, attach a native SignalListItemFactory to render each font live
		const scope = new SignalScope();
		if (hasFontPreview && Gtk.SignalListItemFactory && Gtk.Label) {
			try {
				const makeFactory = () => {
					const factory = new Gtk.SignalListItemFactory();
					scope.connect(factory, 'setup', (_f: any, listItem: any) => {
						const lbl = new Gtk.Label({ xalign: 0 });
						if (Pango?.EllipsizeMode) lbl.set_ellipsize(Pango.EllipsizeMode.END);
						listItem.set_child(lbl);
					});
					scope.connect(factory, 'bind', (_f: any, listItem: any) => {
						const lbl = listItem.get_child();
						const item = listItem.get_item();
						const text = String(item?.get_string?.() ?? '');
						const opt = options.find((o) => o.label === text);
						if (opt?.previewFont) {
							lbl.set_markup(
								`<span font_family="${escapePango(opt.previewFont)}">${escapePango(text)}</span>`
							);
						} else {
							lbl.set_text(text);
						}
					});
					return factory;
				};
				widget.set_factory?.(makeFactory());
				widget.set_list_factory?.(makeFactory());
			} catch {
				// fallback to default factory
			}
		}
		return () => {
			scope.dispose();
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
