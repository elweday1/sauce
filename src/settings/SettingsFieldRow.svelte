<script module lang="ts">
	import type { SelectBoxOption } from '#ui';
	import { listSystemFontFamilies } from '#ui/canvas-text';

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

	const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
	const BARE_HEX_RE = /^(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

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

	function normalizeHexColor(raw: string): string | null {
		const s = raw.trim();
		if (HEX_COLOR_RE.test(s)) return s;
		if (BARE_HEX_RE.test(s)) return `#${s}`;
		return null;
	}
</script>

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
	 * - `slider`  → `<adw-actionrow>` with smooth local draft preview during drag
	 * - `number`  → `<adw-actionrow>` with crisp `-` / tabular value + unit / `+` stepper
	 * - `color`   → `<adw-expanderrow>` with swatch preview, native picker, live hex validation, & swatches
	 * - `path`    → `<adw-actionrow>` with path entry, clear button, format hint, & file/folder picker
	 * - `text`    → `<adw-actionrow>` with crisp inline entry
	 */
	import type { SettingFieldBase } from '#host';
	import { paths } from '#sys/desktop';
	import { openFile, pickColor, pickFolder } from '#sys/dialog';
	import { MatIcon, Slider } from '#ui';
	import { attachFontPreviewFactory, ref, setup } from '#ui/surface';

	let {
		field,
		value,
		highlighted = false,
		highlightSeq = 0,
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
		highlightSeq?: number;
		disabled?: boolean;
		isModified?: boolean;
		onChange: (next: unknown) => void;
		onReset?: () => void;
		onAction?: () => void;
	} = $props();

	const rawVal = $derived(value !== undefined ? value : field.defaultValue);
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
			: value !== undefined && value !== null && typeof value !== 'object'
				? String(value)
				: typeof field.defaultValue === 'string'
					? field.defaultValue
					: field.defaultValue !== undefined &&
						  field.defaultValue !== null &&
						  typeof field.defaultValue !== 'object'
						? String(field.defaultValue)
						: ''
	);
	const options = $derived(field.options ?? []);
	const swatches = $derived(field.swatches ?? DEFAULT_SWATCHES);
	const requiresRestart = $derived(Boolean((field as any).requiresRestart));

	const stepVal = $derived(
		typeof field.step === 'number' && Number.isFinite(field.step) && field.step > 0 ? field.step : 1
	);
	const stepDecimals = $derived.by(() => {
		const s = String(stepVal);
		const dot = s.indexOf('.');
		return dot >= 0 ? Math.min(3, s.length - dot - 1) : 0;
	});
	const minBound = $derived(typeof field.min === 'number' && Number.isFinite(field.min) ? field.min : -Infinity);
	const maxBound = $derived(typeof field.max === 'number' && Number.isFinite(field.max) ? field.max : Infinity);

	function formatNum(v: number): string {
		if (!Number.isFinite(v)) return '0';
		return stepDecimals === 0 ? String(Math.round(v)) : v.toFixed(stepDecimals);
	}

	function formatWithUnit(v: number): string {
		return `${formatNum(v)}${field.unit ? ` ${field.unit}` : ''}`;
	}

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
	const selectedIdx = $derived(
		Math.max(
			0,
			options.findIndex((o) => Object.is(o.value, rawVal) || String(o.value) === strVal)
		)
	);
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
			try {
				w.set_factory?.(null);
				w.set_list_factory?.(null);
			} catch {
				// ignore during teardown
			}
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

	function measureRowBounds(w: any): { y: number; h: number; scroller: any; vadj: any } | null {
		try {
			const scroller = findScrollContainer(w);
			const vadj = scroller?.get_vadjustment?.();
			const child = scroller?.get_child?.();
			if (!scroller || !vadj || !child || typeof w.compute_bounds !== 'function') return null;
			const res = w.compute_bounds(child);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rect = Array.isArray(res) ? res[1] : null;
			if (!ok || !rect) return null;
			const y = Number(rect.origin?.y ?? rect.get_y?.() ?? 0);
			const h = Number(rect.size?.height ?? rect.get_height?.() ?? 0);
			if (y <= 0 && h <= 0) return null;
			return { y, h, scroller, vadj };
		} catch {
			return null;
		}
	}

	function scrollIntoView(w: any): number | null {
		const bounds = measureRowBounds(w);
		if (!bounds) return null;
		try {
			const upper = Number(bounds.vadj.get_upper?.() ?? 0);
			const pageSize = Number(bounds.vadj.get_page_size?.() ?? 0);
			const maxScroll = upper > pageSize && pageSize > 0 ? Math.max(0, upper - pageSize) : Infinity;
			const target = Math.max(0, Math.min(maxScroll, bounds.y - 96));
			bounds.vadj.set_value?.(target);
			return bounds.y;
		} catch {
			return null;
		}
	}

	$effect(() => {
		void highlightSeq;
		if (!highlighted || !rowWidget) return;
		const w = rowWidget;
		const timers: Array<ReturnType<typeof setTimeout>> = [];
		let lastY: number | null = null;
		const attempt = () => {
			const cur = measureRowBounds(w);
			if (cur === null) return;
			if (lastY === null || Math.abs(cur.y - lastY) > 2) {
				const scrolledY = scrollIntoView(w);
				if (scrolledY !== null) lastY = scrolledY;
			}
		};
		timers.push(setTimeout(attempt, 50));
		timers.push(setTimeout(attempt, 180));
		timers.push(setTimeout(attempt, 320));
		return () => {
			for (const t of timers) clearTimeout(t);
		};
	});

	let entryWidget: any = null;
	const attachEntry = ref((w: any) => {
		entryWidget = w;
	});

	function commitEntry(w: any): void {
		const next = String(w?.get_text?.() ?? '').trim();
		if (next !== strVal) onChange(next);
	}

	// Smooth local drag preview for sliders — avoids persisting config on every drag frame
	let draftVal = $state<number | null>(null);
	let isSliderDragging = $state(false);
	let sliderCommitTimer: ReturnType<typeof setTimeout> | null = null;

	$effect(() => {
		void numVal;
		if (!isSliderDragging && draftVal !== null && Math.abs(numVal - draftVal) < 1e-6) {
			draftVal = null;
		}
	});

	$effect(() => {
		return () => {
			if (sliderCommitTimer) {
				clearTimeout(sliderCommitTimer);
				sliderCommitTimer = null;
			}
		};
	});

	const sliderDisplayNum = $derived(draftVal !== null ? draftVal : numVal);
	const sliderLabel = $derived(formatWithUnit(sliderDisplayNum));

	function handleSliderDragState(active: boolean): void {
		isSliderDragging = active;
		if (!active) {
			if (sliderCommitTimer) clearTimeout(sliderCommitTimer);
			sliderCommitTimer = setTimeout(() => {
				sliderCommitTimer = null;
				if (!isSliderDragging) draftVal = null;
			}, 180);
		}
	}

	function handleSliderInput(next: number): void {
		draftVal = next;
	}

	function handleSliderCommit(next: number): void {
		if (sliderCommitTimer) {
			clearTimeout(sliderCommitTimer);
			sliderCommitTimer = null;
		}
		draftVal = next;
		if (next !== numVal) onChange(next);
		sliderCommitTimer = setTimeout(() => {
			sliderCommitTimer = null;
			if (!isSliderDragging) draftVal = null;
		}, 180);
	}

	// Numeric stepper helpers (`kind === 'number'`)
	const canDecrement = $derived(!disabled && numVal > minBound);
	const canIncrement = $derived(!disabled && numVal < maxBound);
	const stepperLabel = $derived(formatWithUnit(numVal));
	const boundsHint = $derived.by(() => {
		const hasMin = Number.isFinite(minBound);
		const hasMax = Number.isFinite(maxBound);
		if (hasMin && hasMax) return ` (${formatNum(minBound)}–${formatNum(maxBound)})`;
		if (hasMin) return ` (min ${formatNum(minBound)})`;
		if (hasMax) return ` (max ${formatNum(maxBound)})`;
		return '';
	});

	function stepNumber(dir: -1 | 1, multiplier = 1): void {
		if (disabled) return;
		const raw = numVal + dir * stepVal * multiplier;
		const clamped = Math.max(minBound, Math.min(maxBound, raw));
		const rounded = Number(clamped.toFixed(stepDecimals));
		if (rounded !== numVal) onChange(rounded);
	}

	// Color live hex validation & native picker
	let draftColor = $derived(strVal);

	const parsedDraftColor = $derived(normalizeHexColor(draftColor));
	const colorHasError = $derived(
		field.kind === 'color' && draftColor.trim().length > 0 && parsedDraftColor === null
	);
	const previewColorHex = $derived(parsedDraftColor ?? normalizeHexColor(strVal));

	function commitColorEntry(revertOnInvalid: boolean): void {
		const raw = draftColor.trim();
		if (!raw) {
			draftColor = strVal;
			return;
		}
		const normalized = normalizeHexColor(raw);
		if (!normalized) {
			if (revertOnInvalid) draftColor = strVal;
			return;
		}
		draftColor = normalized;
		if (normalized !== strVal) onChange(normalized);
	}

	async function openNativeColorPicker(): Promise<void> {
		if (disabled) return;
		try {
			const picked = await pickColor({
				title: field.label,
				initialColor: previewColorHex ?? undefined
			});
			if (picked?.hex) {
				draftColor = picked.hex;
				if (picked.hex !== strVal) onChange(picked.hex);
			}
		} catch {
			// Ignore unsupported headless/portal errors
		}
	}

	// Path field draft, clear, validation, and non-blocking FileDialog browse
	let draftPath = $derived(strVal);

	const isFolderField = $derived(
		/dir|folder|directory/i.test(`${field.key} ${field.label} ${field.placeholder ?? ''}`) ||
			draftPath.trim().endsWith('/')
	);

	const pathInvalid = $derived.by(() => {
		if (field.kind !== 'path') return false;
		const t = draftPath.trim();
		if (!t) return false;
		if (/[\0\r\n]/.test(t)) return true;
		return !(
			t.startsWith('/') ||
			t === '~' ||
			t.startsWith('~/') ||
			t.startsWith('./') ||
			t.startsWith('../')
		);
	});

	function resolveInitialFolder(raw: string): string | undefined {
		const trimmed = raw.trim();
		if (!trimmed) return undefined;
		if (trimmed === '~') return paths.home();
		if (trimmed.startsWith('~/')) return `${paths.home()}/${trimmed.slice(2)}`;
		if (trimmed.startsWith('/')) return trimmed;
		return undefined;
	}

	function commitPathEntry(): void {
		const next = draftPath.trim();
		if (/[\0\r\n]/.test(next)) {
			draftPath = strVal;
			return;
		}
		if (next !== strVal) onChange(next);
	}

	function clearPath(): void {
		if (disabled) return;
		draftPath = '';
		if (strVal !== '') onChange('');
	}

	async function browsePath(): Promise<void> {
		if (disabled) return;
		try {
			const initialFolder = resolveInitialFolder(draftPath || strVal);
			const selected = isFolderField
				? await pickFolder({ title: `Choose ${field.label}`, initialFolder })
				: await openFile({ title: `Choose ${field.label}`, initialFolder });
			const picked = selected?.[0]?.trim();
			if (picked) {
				draftPath = picked;
				if (picked !== strVal) onChange(picked);
			}
		} catch {
			// Non-blocking fallback when FileDialog portal is unavailable
		}
	}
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
		{#if requiresRestart}
			<label
				type="suffix"
				label="Restart needed"
				class="m3-restart-pill"
				valign="center"
			/>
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
		{#if requiresRestart}
			<label
				type="suffix"
				label="Restart needed"
				class="m3-restart-pill"
				valign="center"
			/>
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
			if (picked && !Object.is(picked.value, rawVal)) onChange(picked.value);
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
		{#if requiresRestart}
			<label
				type="suffix"
				label="Restart needed"
				class="m3-restart-pill"
				valign="center"
			/>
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
			{#if requiresRestart}
				<label label="Restart needed" class="m3-restart-pill" valign="center" />
			{/if}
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
			{#if colorHasError}
				<label label="Invalid hex" class="m3-field-error" valign="center" />
			{/if}
			<button
				class="m3-swatch-pick-btn"
				focusable
				hexpand={false}
				vexpand={false}
				valign="center"
				tooltip={`Pick color for ${field.label}`}
				aria-label={`Open color picker for ${field.label}`}
				onclick={() => void openNativeColorPicker()}
			>
				<box
					class="m3-swatch-preview"
					width-request={22}
					height-request={22}
					hexpand={false}
					vexpand={false}
					valign="center"
					style={previewColorHex ? `background-color: ${previewColorHex};` : ''}
				/>
			</button>
			<entry
				{@attach attachEntry}
				class={['m3-entry', { invalid: colorHasError }]}
				width-chars={9}
				text={draftColor}
				placeholder-text="#60a5fa"
				aria-label={`${field.label} hex value`}
				oninput={(val: unknown) => {
					draftColor = String(val ?? '');
				}}
				onactivate={() => commitColorEntry(false)}
				onblur={() => commitColorEntry(true)}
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
			{#if requiresRestart}
				<label label="Restart needed" class="m3-restart-pill" valign="center" />
			{/if}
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
								if (!Object.is(opt.value, rawVal)) onChange(opt.value);
							}}
						>
							<label label={opt.label} />
						</button>
					{/each}
				</box>
			{:else if field.kind === 'action'}
				<button
					class="shell-btn primary"
					hexpand={false}
					valign="center"
					focusable
					aria-label={field.actionLabel ?? field.label}
					onclick={() => onAction?.()}
				>
					<label label={field.actionLabel ?? field.label} />
				</button>
			{:else if field.kind === 'slider'}
				<box spacing={10} valign="center" width-request={230}>
					<box hexpand valign="center">
						<Slider
							value={sliderDisplayNum}
							min={field.min ?? 0}
							max={field.max ?? 100}
							step={stepVal}
							{disabled}
							label={field.label}
							valueText={sliderLabel}
							ondragstate={handleSliderDragState}
							oninput={handleSliderInput}
							onchange={handleSliderCommit}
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
			{:else if field.kind === 'number'}
				<box class="m3-stepper" spacing={2} valign="center">
					<button
						class="m3-stepper-btn"
						focusable
						sensitive={canDecrement}
						hexpand={false}
						vexpand={false}
						width-request={30}
						height-request={30}
						tooltip={`Decrease by ${formatWithUnit(stepVal)}${boundsHint} (Shift for 5×)`}
						aria-label={`Decrease ${field.label}`}
						onclick={(e: any) => stepNumber(-1, e?.shiftKey ? 5 : 1)}
					>
						<MatIcon name="remove" size={15} />
					</button>
					<label
						label={stepperLabel}
						class="m3-stepper-value"
						hexpand={false}
						valign="center"
						xalign={0.5}
					/>
					<button
						class="m3-stepper-btn"
						focusable
						sensitive={canIncrement}
						hexpand={false}
						vexpand={false}
						width-request={30}
						height-request={30}
						tooltip={`Increase by ${formatWithUnit(stepVal)}${boundsHint} (Shift for 5×)`}
						aria-label={`Increase ${field.label}`}
						onclick={(e: any) => stepNumber(1, e?.shiftKey ? 5 : 1)}
					>
						<MatIcon name="add" size={15} />
					</button>
				</box>
			{:else if field.kind === 'path'}
				<box class="m3-path-wrap" spacing={6} valign="center">
					{#if pathInvalid}
						<label label="Use / or ~/" class="m3-field-error" valign="center" />
					{/if}
					<box class="m3-path-input-box" spacing={4} valign="center">
						<entry
							{@attach attachEntry}
							class={['m3-entry', 'm3-path-entry', { invalid: pathInvalid }]}
							width-chars={20}
							text={draftPath}
							placeholder-text={field.placeholder ?? '~/...'}
							aria-label={field.label}
							oninput={(val: unknown) => {
								draftPath = String(val ?? '');
							}}
							onactivate={() => commitPathEntry()}
							onblur={() => commitPathEntry()}
						/>
						{#if draftPath.length > 0 && !disabled}
							<button
								class="m3-entry-clear-btn"
								focusable
								hexpand={false}
								vexpand={false}
								width-request={26}
								height-request={26}
								valign="center"
								tooltip={`Clear ${field.label}`}
								aria-label={`Clear ${field.label}`}
								onclick={() => clearPath()}
							>
								<MatIcon name="close" size={14} />
							</button>
						{/if}
					</box>
					<button
						class="m3-path-browse-btn"
						focusable
						sensitive={!disabled}
						hexpand={false}
						vexpand={false}
						width-request={32}
						height-request={32}
						valign="center"
						tooltip={isFolderField ? `Choose folder for ${field.label}` : `Choose file for ${field.label}`}
						aria-label={isFolderField ? `Choose folder for ${field.label}` : `Choose file for ${field.label}`}
						onclick={() => void browsePath()}
					>
						<MatIcon name={isFolderField ? 'folder_open' : 'attach_file'} size={15} />
					</button>
				</box>
			{:else if field.kind === 'text'}
				<entry
					{@attach attachEntry}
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
