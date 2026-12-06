<script lang="ts">
	/**
	 * Native Libadwaita Settings Field Row (`src/settings/SettingsFieldRow.svelte`),
	 * skinned with Sauce Glass CSS tokens (`primitives.css` + `settings/style.css`).
	 *
	 * Maps every `SettingFieldKind` onto its native C-backed Libadwaita row:
	 * - `toggle`  → `<adw-switchrow>`
	 * - `font`    → `<adw-comborow>` (`enable-search` + live Pango font preview factory)
	 * - `select`  → `<adw-comborow>` (>4 items) or `<adw-actionrow>` + segmented pills (2–4 items)
	 * - `action`  → `<adw-actionrow>` (`activatable` + primary button suffix)
	 * - `slider` / `number` / `color` / `text` / `path` → `<adw-actionrow>` with crisp inline suffix
	 */
	import type { SettingFieldBase } from '#host';
	import { MatIcon, Slider, type SelectBoxOption } from '#ui';
	import { listSystemFontFamilies } from '#ui/canvas-text';
	import { attachFontPreviewFactory, ref, setup } from '#ui/surface';

	let {
		field,
		value,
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

	const DEFAULT_SWATCHES = [
		'#60a5fa',
		'#3b82f6',
		'#8b5cf6',
		'#ec4899',
		'#f43f5e',
		'#f59e0b',
		'#10b981',
		'#06b6d4',
		'#14b8a6',
		'#94a3b8'
	];

	let cachedPangoFonts: SelectBoxOption[] | null = null;

	function listSystemFontOptions(): SelectBoxOption[] {
		if (cachedPangoFonts) return cachedPangoFonts;
		const families = listSystemFontFamilies();
		const out: SelectBoxOption[] = families.map((name) => ({
			value: name,
			label: name,
			previewFont: name
		}));
		if (out.length === 0) {
			for (const fallback of ['Adwaita Sans', 'Inter', 'Cantarell', 'Noto Sans', 'Ubuntu', 'JetBrains Mono']) {
				out.push({ value: fallback, label: fallback, previewFont: fallback });
			}
		}
		cachedPangoFonts = out;
		return out;
	}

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

	const fontOptions = $derived<SelectBoxOption[]>(
		field.kind === 'font'
			? field.options?.length
				? field.options.map((o) => ({
						value: String(o.value),
						label: o.label,
						previewFont: String(o.value)
					}))
				: listSystemFontOptions()
			: []
	);
	const fontLabels = $derived(fontOptions.map((o) => o.label));
	const fontSelectedIdx = $derived.by(() => {
		const idx = fontOptions.findIndex((o) => o.value === strVal);
		return idx >= 0 ? idx : 0;
	});

	const optionLabels = $derived(options.map((o) => o.label));
	const selectedIdx = $derived(Math.max(0, options.findIndex((o) => o.value === strVal)));
	const useComboRow = $derived(field.kind === 'select' && options.length > 4);

	let rowWidget: any = null;

	const attachRow = setup((w: any) => {
		rowWidget = w;
		return () => {
			if (rowWidget === w) rowWidget = null;
		};
	});

	const attachFontCombo = setup((w: any) => {
		rowWidget = w;
		attachFontPreviewFactory(w);
		return () => {
			if (rowWidget === w) rowWidget = null;
		};
	});

	function findScrollContainer(widget: any): any {
		let cur = widget?.get_parent?.() ?? null;
		while (cur) {
			if (
				cur.get_css_name?.() === 'scrolledwindow' ||
				(typeof cur.get_policy === 'function' && typeof cur.get_vadjustment === 'function')
			) {
				return cur;
			}
			cur = cur.get_parent?.() ?? null;
		}
		return null;
	}

	$effect(() => {
		if (!highlighted || !rowWidget) return;
		const w = rowWidget;
		const tid = setTimeout(() => {
			try {
				const scroller = findScrollContainer(w);
				const vadj = scroller?.get_vadjustment?.();
				const child = scroller?.get_child?.();
				if (!scroller || !vadj || !child || typeof w.compute_bounds !== 'function') return;
				const res = w.compute_bounds(child);
				const ok = Array.isArray(res) ? Boolean(res[0]) : false;
				const rect = Array.isArray(res) ? res[1] : null;
				if (!ok || !rect) return;
				const y = Number(rect.origin?.y ?? rect.get_y?.() ?? 0);
				vadj.set_value?.(Math.max(0, y - 96));
			} catch {
				// ignore headless mock
			}
		}, 40);
		return () => clearTimeout(tid);
	});

	let entryWidget: any = null;

	function commitEntry(w: any): void {
		const next = String(w?.get_text?.() ?? '').trim();
		if (next !== strVal) onChange(next);
	}

	const sliderLabel = $derived(
		`${Number.isInteger(field.step ?? 1) ? Math.round(numVal) : numVal.toFixed(1)}${field.unit ? ` ${field.unit}` : ''}`
	);
</script>

{#if field.kind === 'toggle'}
	<adw-switchrow
		{@attach attachRow}
		class={highlighted ? 'highlighted' : ''}
		title={field.label}
		subtitle={field.description ?? ''}
		active={boolVal}
		sensitive={!disabled}
		onchange={(next: boolean) => {
			if (next !== boolVal) onChange(Boolean(next));
		}}
	>
		{#if field.icon}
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
				<MatIcon name={field.icon} size={17} center />
			</box>
		{/if}
		{#if isModified && onReset}
			<button
				type="suffix"
				class="m3-reset-btn"
				hexpand={false}
				valign="center"
				focusable
				tooltip={`Reset ${field.label} to default`}
				aria-label={`Reset ${field.label}`}
				onclick={() => onReset?.()}
			>
				<MatIcon name="restart_alt" size={14} />
			</button>
		{/if}
	</adw-switchrow>
{:else if field.kind === 'font'}
	<adw-comborow
		{@attach attachFontCombo}
		class={highlighted ? 'highlighted' : ''}
		title={field.label}
		subtitle={field.description ?? ''}
		enable-search={true}
		sensitive={!disabled && fontLabels.length > 0}
		items={fontLabels}
		selected-index={fontSelectedIdx}
		onchange={(idx: number) => {
			const picked = fontOptions[idx];
			if (picked && picked.value !== strVal) onChange(picked.value);
		}}
	>
		{#if field.icon}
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
				<MatIcon name={field.icon} size={17} center />
			</box>
		{/if}
		{#if isModified && onReset}
			<button
				type="suffix"
				class="m3-reset-btn"
				hexpand={false}
				valign="center"
				focusable
				tooltip={`Reset ${field.label} to default`}
				aria-label={`Reset ${field.label}`}
				onclick={() => onReset?.()}
			>
				<MatIcon name="restart_alt" size={14} />
			</button>
		{/if}
	</adw-comborow>
{:else if useComboRow}
	<adw-comborow
		{@attach attachRow}
		class={highlighted ? 'highlighted' : ''}
		title={field.label}
		subtitle={field.description ?? ''}
		enable-search={optionLabels.length > 6}
		sensitive={!disabled && optionLabels.length > 0}
		items={optionLabels}
		selected-index={selectedIdx}
		onchange={(idx: number) => {
			const picked = options[idx];
			if (picked && String(picked.value) !== strVal) onChange(picked.value);
		}}
	>
		{#if field.icon}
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
				<MatIcon name={field.icon} size={17} center />
			</box>
		{/if}
		{#if isModified && onReset}
			<button
				type="suffix"
				class="m3-reset-btn"
				hexpand={false}
				valign="center"
				focusable
				tooltip={`Reset ${field.label} to default`}
				aria-label={`Reset ${field.label}`}
				onclick={() => onReset?.()}
			>
				<MatIcon name="restart_alt" size={14} />
			</button>
		{/if}
	</adw-comborow>
{:else if field.kind === 'color'}
	<adw-expanderrow
		{@attach attachRow}
		class={highlighted ? 'highlighted' : ''}
		title={field.label}
		subtitle={field.description ?? ''}
		expanded={true}
		sensitive={!disabled}
	>
		{#if field.icon}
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
				<MatIcon name={field.icon} size={17} center />
			</box>
		{/if}
		<box type="suffix" spacing={8} valign="center">
			{#if isModified && onReset}
				<button
					class="m3-reset-btn"
					hexpand={false}
					valign="center"
					focusable
					tooltip={`Reset ${field.label} to default`}
					aria-label={`Reset ${field.label}`}
					onclick={() => onReset?.()}
				>
					<MatIcon name="restart_alt" size={14} />
				</button>
			{/if}
			<box
				class="m3-swatch-preview"
				width-request={22}
				height-request={22}
				hexpand={false}
				vexpand={false}
				valign="center"
				style={strVal ? `background-color: ${strVal};` : ''}
			/>
			<entry
				{@attach ref((w) => (entryWidget = w))}
				class="m3-entry"
				width-chars={9}
				text={strVal}
				placeholder-text="#60a5fa"
				aria-label={`${field.label} hex value`}
				onactivate={(w: any) => commitEntry(w)}
				onblur={(e) => commitEntry(entryWidget ?? e.widget)}
			/>
		</box>
		<box type="row" class="m3-swatch-strip" spacing={8} valign="center" halign="start">
			{#each swatches as hex (hex)}
				{@const isSelected = strVal.toLowerCase() === hex.toLowerCase()}
				<button
					class={`m3-swatch-btn${isSelected ? ' active' : ''}`}
					focusable
					hexpand={false}
					vexpand={false}
					width-request={26}
					height-request={26}
					valign="center"
					tooltip={hex}
					aria-label={`${field.label}: ${hex}`}
					aria-pressed={isSelected}
					style={`background-color: ${hex};`}
					onclick={() => onChange(hex)}
				/>
			{/each}
		</box>
	</adw-expanderrow>
{:else}
	<adw-actionrow
		{@attach attachRow}
		class={highlighted ? 'highlighted' : ''}
		title={field.label}
		subtitle={field.description ?? ''}
		activatable={field.kind === 'action'}
		sensitive={!disabled}
		onactivated={() => {
			if (field.kind === 'action') onAction?.();
		}}
	>
		{#if field.icon}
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
				<MatIcon name={field.icon} size={17} center />
			</box>
		{/if}

		<box type="suffix" spacing={8} valign="center">
			{#if isModified && onReset}
				<button
					class="m3-reset-btn"
					hexpand={false}
					valign="center"
					focusable
					tooltip={`Reset ${field.label} to default`}
					aria-label={`Reset ${field.label}`}
					onclick={() => onReset?.()}
				>
					<MatIcon name="restart_alt" size={14} />
				</button>
			{/if}

			{#if field.kind === 'select'}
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
					valign="center"
					focusable
					aria-label={field.actionLabel ?? field.label}
					onclick={() => onAction?.()}
				>
					<label label={field.actionLabel ?? field.label} />
				</button>
			{:else if field.kind === 'slider' || field.kind === 'number'}
				<box spacing={10} valign="center" width-request={220}>
					<box hexpand valign="center">
						<Slider
							value={numVal}
							min={field.min ?? 0}
							max={field.max ?? 100}
							step={field.step ?? 1}
							{disabled}
							label={field.label}
							oninput={(v) => onChange(v)}
							onchange={(v) => onChange(v)}
						/>
					</box>
					<label
						label={sliderLabel}
						class="m3-pref-value"
						hexpand={false}
						valign="center"
						xalign={0.5}
					/>
				</box>
			{:else if field.kind === 'text' || field.kind === 'path'}
				<entry
					{@attach ref((w) => (entryWidget = w))}
					class="m3-entry"
					width-chars={24}
					text={strVal}
					placeholder-text={field.placeholder ?? ''}
					aria-label={field.label}
					onactivate={(w: any) => commitEntry(w)}
					onblur={(e) => commitEntry(entryWidget ?? e.widget)}
				/>
			{/if}
		</box>
	</adw-actionrow>
{/if}
