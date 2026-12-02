<script lang="ts">
	import { getGI, setup, SignalScope } from '#gtk';
	import type { SettingFieldBase } from '#host';
	import { MatIcon, MaterialSlider } from '#ui';

	let {
		field,
		value,
		position = 'single',
		highlighted = false,
		disabled = false,
		isModified = false,
		onChange,
		onReset,
		onAction
	}: {
		field: SettingFieldBase<any>;
		value: unknown;
		position?: 'single' | 'first' | 'middle' | 'last';
		highlighted?: boolean;
		disabled?: boolean;
		isModified?: boolean;
		onChange: (next: unknown) => void;
		onReset?: () => void;
		onAction?: () => void;
	} = $props();

	const DEFAULT_SWATCHES = ['#3b82f6', '#8b5cf6', '#ec4899', '#ef4444', '#f59e0b', '#10b981', '#06b6d4'];

	const boolVal = $derived(Boolean(value ?? field.defaultValue ?? false));
	const numVal = $derived(
		typeof value === 'number' && Number.isFinite(value)
			? value
			: typeof field.defaultValue === 'number'
				? field.defaultValue
				: (field.min ?? 0)
	);
	const strVal = $derived(
		typeof value === 'string'
			? value
			: typeof field.defaultValue === 'string'
				? field.defaultValue
				: ''
	);
	const options = $derived(field.options ?? []);
	const swatches = $derived(field.swatches ?? DEFAULT_SWATCHES);

	let rowWidget: any = null;

	const attachRow = setup((w: any) => {
		rowWidget = w;
		return () => {
			if (rowWidget === w) rowWidget = null;
		};
	});

	// Scroll highlighted search hit smoothly into view inside its ancestor Gtk.ScrolledWindow
	$effect(() => {
		if (!highlighted || !rowWidget) return;
		const w = rowWidget;
		const tid = setTimeout(() => {
			try {
				const Gtk = getGI('Gtk', '4.0');
				if (!Gtk?.ScrolledWindow) return;
				const scroller = w.get_ancestor?.(Gtk.ScrolledWindow.$gtype);
				const vadj = scroller?.get_vadjustment?.();
				const child = scroller?.get_child?.();
				if (!scroller || !vadj || !child || typeof w.compute_bounds !== 'function') return;
				const res = w.compute_bounds(child);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const rect = Array.isArray(res) ? res[1] : null;
				if (!ok || !rect) return;
				const y = Number(rect.origin?.y ?? rect.get_y?.() ?? 0);
				const target = Math.max(0, y - 96);
				vadj.set_value?.(target);
			} catch {
				// ignore headless mock
			}
		}, 40);
		return () => clearTimeout(tid);
	});

	function commitEntry(w: any): void {
		const next = String(w?.get_text?.() ?? '').trim();
		if (next !== strVal) onChange(next);
	}

	const attachCommitOnBlur = setup((w: any) => {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk?.EventControllerFocus || typeof w?.add_controller !== 'function') return;
		const scope = new SignalScope();
		const ctrl = new Gtk.EventControllerFocus();
		scope.connect(ctrl, 'leave', () => commitEntry(w));
		w.add_controller(ctrl);
		scope.add(() => {
			try {
				w.remove_controller?.(ctrl);
			} catch {
				// ignore
			}
		});
		return () => scope.dispose();
	});
	const selectedIdx = $derived(Math.max(0, options.findIndex((o) => o.value === strVal)));
	const stackSelect = $derived(field.kind === 'select' && options.length > 2);
</script>

<box
	{@attach attachRow}
	class={`m3-pref-row pos-${position}${highlighted ? ' highlighted' : ''}`}
	orientation="vertical"
	spacing={8}
	sensitive={!disabled}
>
	<box spacing={12} valign="center" hexpand>
		{#if field.icon}
			<box
				class="m3-pref-icon-well"
				hexpand={false}
				vexpand={false}
				width-request={34}
				height-request={34}
				valign="center"
				halign="center"
			>
				<MatIcon name={field.icon} size={17} center />
			</box>
		{/if}

		<box orientation="vertical" spacing={2} hexpand>
			<box spacing={6} valign="center">
				<label label={field.label} xalign={0} class="m3-pref-title" wrap />
				{#if field.source === 'live'}
					<label label="Live" class="m3-source-pill" />
				{/if}
			</box>
			{#if field.description}
				<label label={field.description} xalign={0} class="m3-pref-desc" wrap />
			{/if}
		</box>

		{#if isModified && field.source === 'owned' && onReset}
			<button
				class="m3-reset-btn"
				focusable
				hexpand={false}
				vexpand={false}
				width-request={30}
				height-request={30}
				valign="center"
				tooltip="Reset to default"
				aria-label={`Reset ${field.label} to default`}
				onclick={onReset}
			>
				<MatIcon name="restart_alt" size={15} />
			</button>
		{/if}

		{#if field.kind === 'toggle'}
			<switch
				active={boolVal}
				hexpand={false}
				valign="center"
				aria-label={field.label}
				onstate-set={(_w: any, state: boolean) => {
					if (state !== boolVal) onChange(state);
					return false;
				}}
			/>
		{:else if field.kind === 'select' && !stackSelect}
			<box class="m3-segmented" spacing={2} hexpand={false} valign="center">
				{#each options as opt, idx (opt.value)}
					<button
						class={`m3-seg-btn${idx === selectedIdx ? ' active' : ''}`}
						focusable
						aria-label={`${field.label}: ${opt.label}`}
						aria-pressed={idx === selectedIdx}
						onclick={() => {
							if (opt.value !== strVal) onChange(opt.value);
						}}
					>
						<label label={opt.label} />
					</button>
				{/each}
			</box>
		{:else if field.kind === 'action'}
			<button
				class="shell-btn-primary"
				hexpand={false}
				focusable
				aria-label={field.actionLabel ?? field.label}
				onclick={() => onAction?.()}
			>
				<label label={field.actionLabel ?? field.label} />
			</button>
		{:else if field.kind === 'slider' || field.kind === 'number'}
			<label
				label={`${Number.isInteger(field.step ?? 1) ? Math.round(numVal) : numVal.toFixed(1)}${field.unit ? ` ${field.unit}` : ''}`}
				class="m3-pref-value"
				hexpand={false}
				valign="center"
				xalign={0.5}
			/>
		{/if}
	</box>

	{#if stackSelect}
		<flowbox
			class="m3-segmented-flow"
			halign="start"
			selection-mode="none"
			homogeneous={false}
			row-spacing={6}
			column-spacing={6}
			max-children-per-line={6}
			min-children-per-line={2}
		>
			{#each options as opt, idx (opt.value)}
				<button
					class={`m3-seg-btn m3-seg-chip${idx === selectedIdx ? ' active' : ''}`}
					focusable
					aria-label={`${field.label}: ${opt.label}`}
					aria-pressed={idx === selectedIdx}
					onclick={() => {
						if (opt.value !== strVal) onChange(opt.value);
					}}
				>
					<label label={opt.label} />
				</button>
			{/each}
		</flowbox>
	{:else if field.kind === 'slider' || field.kind === 'number'}
		<MaterialSlider
			value={numVal}
			min={field.min ?? 0}
			max={field.max ?? 100}
			step={field.step ?? 1}
			label={field.label}
			onchange={(next) => {
				if (next !== numVal) onChange(next);
			}}
		/>
	{:else if field.kind === 'text' || field.kind === 'font' || field.kind === 'path'}
		<entry
			{@attach attachCommitOnBlur}
			class="m3-entry"
			text={strVal}
			placeholder={field.placeholder ?? ''}
			aria-label={field.label}
			onactivate={(w: any) => commitEntry(w)}
		/>
	{:else if field.kind === 'color'}
		<box spacing={8} valign="center">
			{#each swatches as hex (hex)}
				<button
					class={`m3-swatch-btn${strVal.toLowerCase() === hex.toLowerCase() ? ' active' : ''}`}
					focusable
					tooltip={hex}
					aria-label={`Color ${hex}`}
					style={`background-color: ${hex};`}
					onclick={() => {
						if (hex.toLowerCase() !== strVal.toLowerCase()) onChange(hex);
					}}
				/>
			{/each}
			<entry
				{@attach attachCommitOnBlur}
				class="m3-entry"
				text={strVal}
				placeholder="#60a5fa"
				width-chars={10}
				aria-label={`${field.label} hex value`}
				onactivate={(w: any) => commitEntry(w)}
			/>
		</box>
	{/if}
</box>
