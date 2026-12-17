<script lang="ts">
	/**
	 * Native Libadwaita Combo Preference Row (`src/ui/components/SettingSelectRow.svelte`).
	 *
	 * Wraps `<adw-comborow>` with a leading `.m3-pref-icon-well` icon badge, automatic search
	 * when > 6 options, and live Pango font preview when options specify `previewFont`.
	 */
	import type { Snippet } from 'svelte';
	import { getGI, setup, SignalScope } from '#gtk';
	import type { SelectBoxOption } from '../lib/types.ts';
	import Icon from './Icon.svelte';

	let {
		title,
		description = '',
		icon = '',
		options = [],
		value = '',
		disabled = false,
		searchable,
		class: className = '',
		prefixExtra,
		onchange
	}: {
		title: string;
		description?: string;
		icon?: string;
		options: readonly SelectBoxOption[];
		value?: string;
		disabled?: boolean;
		searchable?: boolean;
		class?: string;
		prefixExtra?: Snippet;
		onchange?: (value: string) => void;
	} = $props();

	const labels = $derived(options.length > 0 ? options.map((o) => o.label) : ['Default']);
	const selectedIndex = $derived.by(() => {
		const idx = options.findIndex((o) => o.value === value);
		return idx >= 0 ? idx : 0;
	});
	const enableSearch = $derived(searchable ?? options.length > 6);
	const hasFontPreview = $derived(options.some((o) => Boolean(o.previewFont)));

	function escapePango(text: string): string {
		return text
			.replace(/&/g, '&amp;')
			.replace(/</g, '&lt;')
			.replace(/>/g, '&gt;')
			.replace(/"/g, '&quot;')
			.replace(/'/g, '&apos;');
	}

	const attachCombo = setup((widget: any) => {
		const Gtk = getGI('Gtk', '4.0');
		const Pango = getGI('Pango', '1.0');
		if (!Gtk) return;

		try {
			if (Gtk.PropertyExpression && Gtk.StringObject) {
				const expr = Gtk.PropertyExpression.new(Gtk.StringObject.$gtype, null, 'string');
				widget.set_expression?.(expr);
			}
		} catch {
			// ignore
		}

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
				// fallback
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

<adw-comborow
	{@attach attachCombo}
	class={className}
	{title}
	subtitle={description}
	enable-search={enableSearch}
	sensitive={!disabled && options.length > 0}
	items={labels}
	selected-index={selectedIndex}
	onchange={(idx: number) => {
		const opt = options[idx];
		if (opt && opt.value !== value) {
			onchange?.(opt.value);
		}
	}}
>
	{#if icon}
		<box
			type="prefix"
			class="m3-pref-icon-well"
			hexpand={false}
			vexpand={false}
			width-request={34}
			height-request={34}
			valign="center"
			halign="center"
		>
			<Icon name={icon} size={17} center />
		</box>
	{/if}
	{#if prefixExtra}
		<box type="prefix" spacing={4} valign="center">
			{@render prefixExtra()}
		</box>
	{/if}
</adw-comborow>
