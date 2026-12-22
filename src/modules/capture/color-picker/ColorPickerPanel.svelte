<script lang="ts">
	import { onDestroy } from 'svelte';
	import type { CompositorContract } from './deps.types.ts';
	import type { PortalContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, shortcut } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import { hexToRgb, theme as desktopStyle } from '#ui/theme';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PopoverHeader,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		formatColorValues,
		getColorPickerContext,
		getColorPickerStore,
		normalizeHex,
		pickScreenColor,
		recordPickedColor,
		wcagGrade,
		type ColorPickerModuleConfig
	} from './index.ts';

	let {
		presentation = 'subpage',
		active = true,
		onBack,
		onback,
		onClose,
		onclose,
		ctx,
		config,
		portal: portalProp,
		compositor: compositorProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		ctx?: ModuleContext<ColorPickerModuleConfig>;
		config?: ColorPickerModuleConfig;
		portal?: PortalContract | null;
		compositor?: CompositorContract | null;
	} = $props();

	let listReady = $state(false);
	$effect(() => {
		if (!active) {
			listReady = false;
			return;
		}
		const tid = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(tid);
	});

	const resolvedCtx = $derived(ctx ?? getColorPickerContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const compositor = $derived(compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null);
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});
	const handleBack = $derived(onBack ?? onback);
	const handleClose = $derived(onClose ?? onclose);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const store = getColorPickerStore();
	const cpState = $derived(store.current);
	const activeHex = $derived(normalizeHex(cpState.activeHex) ?? '#86B7E8');
	const historyItems = $derived.by(() => {
		const raw = Array.isArray(cpState.history) ? cpState.history : [];
		const seen = new Set<string>();
		const out: string[] = [];
		for (const entry of raw) {
			if (typeof entry !== 'string') continue;
			const norm = normalizeHex(entry);
			if (!norm || seen.has(norm)) continue;
			seen.add(norm);
			out.push(norm);
		}
		return out;
	});
	const formatted = $derived(formatColorValues(activeHex));
	const contrastTargets = $derived([
		{
			id: 'black',
			label: 'On Black',
			targetHex: '#000000',
			ratio: formatted.contrastBlack,
			grade: wcagGrade(formatted.contrastBlack)
		},
		{
			id: 'white',
			label: 'On White',
			targetHex: '#FFFFFF',
			ratio: formatted.contrastWhite,
			grade: wcagGrade(formatted.contrastWhite)
		}
	]);
	const canPick = $derived(Boolean(portal?.pickColor || compositor?.colorPicker?.pickColor));

	let hexInput = $state('');
	let picking = $state(false);
	let destroyed = false;
	let copiedKey = $state<string | null>(null);
	let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
	let panelWidget: any = null;
	let previewArea: any = null;
	const swatchMenus = new Map<string, ContextMenuApi>();

	const parsedInput = $derived(normalizeHex(hexInput));
	const inputInvalid = $derived(hexInput.trim().length > 0 && parsedInput === null);

	$effect(() => {
		const current = activeHex;
		hexInput = current;
		previewArea?.queue_draw?.();
	});

	onDestroy(() => {
		destroyed = true;
		if (copyResetTimer) {
			clearTimeout(copyResetTimer);
			copyResetTimer = null;
		}
		swatchMenus.clear();
	});

	function roundedRect(cr: any, x: number, y: number, w: number, h: number, r: number) {
		const rad = Math.min(r, w / 2, h / 2);
		cr.newSubPath();
		cr.arc(x + w - rad, y + rad, rad, -Math.PI / 2, 0);
		cr.arc(x + w - rad, y + h - rad, rad, 0, Math.PI / 2);
		cr.arc(x + rad, y + h - rad, rad, Math.PI / 2, Math.PI);
		cr.arc(x + rad, y + rad, rad, Math.PI, (3 * Math.PI) / 2);
		cr.closePath();
	}

	function drawSwatch(hex: string, radius: number) {
		return (_widget: any, cr: any, w: number, h: number) => {
			if (w <= 2 || h <= 2) return;
			const { r, g, b } = hexToRgb(hex);
			const lum = 0.2126 * (r / 255) + 0.7152 * (g / 255) + 0.0722 * (b / 255);
			const stroke = lum > 0.65 ? 0 : 1;
			const corner = desktopStyle.getToken<string>('shape.corner', 'rounded');
			const effR = corner === 'sharp' ? 0 : corner === 'crisp' ? Math.min(2, radius) : radius;
			cr.save();
			roundedRect(cr, 0.5, 0.5, w - 1, h - 1, effR);
			cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
			cr.fillPreserve();
			cr.setSourceRGBA(stroke, stroke, stroke, 0.24);
			cr.setLineWidth(1);
			cr.stroke();
			cr.restore();
		};
	}

	const attachPreview = setup((widget: any) => {
		previewArea = widget;
		widget.set_draw_func?.((w: any, cr: any, width: number, height: number) => {
			drawSwatch(activeHex, 10)(w, cr, width, height);
		});
		return () => {
			widget.set_draw_func?.(null);
			if (previewArea === widget) previewArea = null;
		};
	});

	function attachSmallSwatch(hex: string) {
		return setup((widget: any) => {
			widget.set_draw_func?.(drawSwatch(hex, 6));
			return () => {
				widget.set_draw_func?.(null);
				swatchMenus.delete(hex);
			};
		});
	}

	function copyFormat(key: string, label: string, value: string) {
		clipboard.writeText(value);
		copiedKey = key;
		if (copyResetTimer) clearTimeout(copyResetTimer);
		copyResetTimer = setTimeout(() => {
			copyResetTimer = null;
			if (!destroyed) copiedKey = null;
		}, 1400);
		announce(panelWidget, `Copied ${label}: ${value}`, 'medium');
	}

	function selectColor(hex: string) {
		const norm = normalizeHex(hex);
		if (!norm) return;
		store.patch({ activeHex: norm });
		announce(panelWidget, `Selected color ${norm}`, 'low');
	}

	function applyManualHex() {
		const saved = recordPickedColor(hexInput, effectiveConfig.maxHistory ?? 16);
		if (saved) {
			announce(panelWidget, `Set active color to ${saved}`, 'medium');
		} else if (hexInput.trim().length > 0) {
			announce(panelWidget, 'Invalid hex color. Enter #RGB or #RRGGBB.', 'medium');
		}
	}

	function removeHistoryColor(hex: string) {
		store.patch({ history: historyItems.filter((c) => c !== hex) });
		announce(panelWidget, `Removed ${hex} from history`, 'low');
	}

	function clearHistory() {
		store.patch({ history: [] });
		announce(panelWidget, 'Cleared color picker history', 'medium');
	}

	function handleEscape(): boolean {
		let closedMenu = false;
		for (const api of swatchMenus.values()) {
			if (api.isOpen?.()) {
				api.close();
				closedMenu = true;
			}
		}
		if (closedMenu) return true;
		if (presentation === 'popover' && handleClose) {
			handleClose();
			return true;
		}
		return false;
	}

	async function runPick() {
		if (!canPick || picking) return;
		picking = true;
		try {
			const picked = await pickScreenColor(portal, compositor, effectiveConfig);
			if (destroyed) return;
			if (picked) {
				announce(panelWidget, `Picked color ${picked} and copied to clipboard`, 'medium');
			} else {
				announce(panelWidget, 'Color pick cancelled', 'low');
			}
		} finally {
			if (!destroyed) picking = false;
		}
	}

	function swatchMenuItems(hex: string): ContextMenuItem[] {
		const vals = formatColorValues(hex);
		return [
			{ id: 'hdr', label: vals.hex, section: true },
			{ id: 'hex', label: 'Copy HEX', icon: 'content_copy', subtitle: vals.hex, action: () => copyFormat(`s-hex-${hex}`, 'HEX', vals.hex) },
			{ id: 'rgb', label: 'Copy RGB', icon: 'content_copy', action: () => copyFormat(`s-rgb-${hex}`, 'RGB', vals.rgb) },
			{ id: 'hsl', label: 'Copy HSL', icon: 'content_copy', action: () => copyFormat(`s-hsl-${hex}`, 'HSL', vals.hsl) },
			{ id: 'oklch', label: 'Copy OKLCH', icon: 'content_copy', action: () => copyFormat(`s-ok-${hex}`, 'OKLCH', vals.oklch) },
			{ id: 'sep', label: '', separator: true },
			{ id: 'rm', label: 'Remove from History', icon: 'delete', danger: true, action: () => removeHistoryColor(hex) }
		];
	}

	const formatRows = $derived([
		{ id: 'hex', label: 'HEX', value: formatted.hex },
		{ id: 'rgb', label: 'RGB', value: formatted.rgb },
		{ id: 'hsl', label: 'HSL', value: formatted.hsl },
		{ id: 'oklch', label: 'OKLCH', value: formatted.oklch }
	]);

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	{@attach shortcut('Escape', handleEscape, { scope: 'local', phase: 'capture' })}
	class="cp-panel"
	class:standalone={presentation === 'standalone'}
	orientation="vertical"
	spacing={10}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	width-request={presentation === 'popover' ? 336 : undefined}
	accessible-role="region"
	aria-label="Color picker, format converter, and WCAG contrast checker"
>
	<PopoverHeader
		title="Color Picker"
		subtitle={formatted.hex}
		icon="colorize"
		{showBack}
		onback={handleBack}
	>
		{#snippet actions()}
			<button
				class="shell-btn primary cp-pick-btn"
				disabled={!canPick || picking}
				focusable
				aria-label="Pick a color from the screen"
				tooltip={picking
					? 'Click any pixel on screen (Esc to cancel)'
					: canPick
						? 'Sample any pixel on screen'
						: 'Requires portal or compositor color picker'}
				onclick={() => void runPick()}
			>
				<box spacing={5} valign="center">
					<MatIcon name="colorize" size={15} />
					<label>{picking ? 'Picking…' : 'Pick'}</label>
				</box>
			</button>
		{/snippet}
	</PopoverHeader>

	<!-- Active Swatch + Manual Hex Input -->
	<box class="shell-card compact" spacing={10} valign="center">
		<drawingarea
			{@attach attachPreview}
			width-request={54}
			height-request={54}
			accessible-role="img"
			aria-label={`Color preview swatch ${formatted.hex}`}
		/>
		<box orientation="vertical" spacing={5} hexpand valign="center">
			<label xalign={0} class="shell-section-label">ACTIVE COLOR</label>
			<box spacing={5} valign="center">
				<entry
					class="shell-entry cp-hex-entry"
					class:invalid={inputInvalid}
					hexpand
					placeholder-text="#RRGGBB"
					aria-label="Hex color code"
					aria-invalid={inputInvalid || undefined}
					tooltip="Enter #RGB or #RRGGBB hex color"
					text={hexInput}
					oninput={(v: string) => (hexInput = v ?? '')}
					onactivate={applyManualHex}
				/>
				<button
					class="shell-icon-btn sm"
					class:on={parsedInput !== null && parsedInput !== formatted.hex}
					disabled={parsedInput === null}
					focusable
					aria-label="Apply hex color"
					tooltip={inputInvalid ? 'Enter a valid #RGB or #RRGGBB hex color' : 'Apply hex value'}
					onclick={applyManualHex}
				>
					<MatIcon name="check" size={15} />
				</button>
			</box>
		</box>
	</box>

	<!-- 1-Click Copy Formats: HEX / RGB / HSL / OKLCH -->
	<box class="shell-card compact" orientation="vertical" spacing={4}>
		<label xalign={0} class="shell-section-label">COPY FORMAT</label>
		{#each formatRows as fmt (fmt.id)}
			{@const isCopied = copiedKey === fmt.id}
			<button
				class="shell-list-btn cp-fmt-row"
				class:selected={isCopied}
				focusable
				aria-label={`Copy ${fmt.label} value ${fmt.value}`}
				tooltip={isCopied ? `Copied ${fmt.label}!` : `Copy ${fmt.label}: ${fmt.value}`}
				onclick={() => copyFormat(fmt.id, fmt.label, fmt.value)}
			>
				<centerbox>
					<box type="start" spacing={8} valign="center">
						<label class="shell-badge cp-fmt-tag">{fmt.label}</label>
						<label class="cp-fmt-val shell-num" ellipsize="end" max-width-chars={28}>{fmt.value}</label>
					</box>
					<box type="end" valign="center">
						<MatIcon
							name={isCopied ? 'check' : 'content_copy'}
							size={14}
							class={isCopied ? 'shell-good-icon' : 'shell-muted'}
						/>
					</box>
				</centerbox>
			</button>
		{/each}
	</box>

	<!-- Live WCAG Contrast Ratio Checker (vs Black & White) -->
	<box class="shell-card compact" orientation="vertical" spacing={6} accessible-role="region" aria-label="WCAG contrast ratio checker">
		<label xalign={0} class="shell-section-label">WCAG CONTRAST CHECKER</label>
		<grid column-homogeneous column-spacing={6}>
			{#each contrastTargets as target, colIdx (target.id)}
				{@const isLargeOnly = !target.grade.passAA && target.ratio >= 3}
				{@const isFail = target.ratio < 3}
				<box
					col={colIdx}
					row={0}
					class="cp-wcag-box"
					orientation="vertical"
					spacing={4}
					tooltip={`WCAG 2.1 contrast against ${target.targetHex}: ${target.ratio.toFixed(2)}:1 (${target.grade.label})`}
				>
					<centerbox>
						<label type="start" class="cp-wcag-target">{target.label}</label>
						<label type="end" class="shell-num cp-wcag-ratio">{target.ratio.toFixed(2)}:1</label>
					</centerbox>
					<box spacing={4} valign="center">
						<MatIcon
							name={target.grade.passAA ? 'check_circle' : isLargeOnly ? 'warning' : 'cancel'}
							size={14}
							class={target.grade.passAA ? 'shell-good-icon' : isLargeOnly ? 'shell-warn-icon' : 'shell-danger-icon'}
						/>
						<label
							class="shell-badge"
							class:success={target.grade.passAAA}
							class:accent={target.grade.passAA && !target.grade.passAAA}
							class:warn={isLargeOnly}
							class:danger={isFail}
						>
							{target.grade.label}
						</label>
					</box>
				</box>
			{/each}
		</grid>
	</box>

	<!-- Persisted Recent Palette History -->
	<box class="shell-card compact" orientation="vertical" spacing={6}>
		<centerbox>
			<label type="start" class="shell-section-label">RECENT PALETTE ({historyItems.length})</label>
			{#if historyItems.length > 0}
				<button
					type="end"
					class="shell-chip sm"
					focusable
					aria-label="Clear recent color history"
					tooltip="Clear recent palette history"
					onclick={clearHistory}
				>
					Clear
				</button>
			{/if}
		</centerbox>

		{#if historyItems.length === 0}
			<label class="shell-muted" halign="center" margin={8}>Picked colors will appear here</label>
		{:else if !listReady}
			<label class="shell-muted" halign="center" margin={8}>Loading palette…</label>
		{:else}
			<grid column-spacing={4} row-spacing={6}>
				{#each historyItems as hex, idx (hex)}
					<button
						col={idx % 8}
						row={Math.floor(idx / 8)}
						class="cp-swatch-btn"
						class:selected={hex === formatted.hex}
						focusable
						aria-pressed={hex === formatted.hex}
						aria-label={`Select recent color ${hex}`}
						tooltip={`${hex} (Click: Select · Right-click or long-press: Copy formats)`}
						onclick={() => selectColor(hex)}
						{@attach contextMenuTrigger(() => swatchMenus.get(hex) ?? null)}
					>
						<ContextMenu
							items={() => swatchMenuItems(hex)}
							label={`Actions for color ${hex}`}
							onbind={(api) => swatchMenus.set(hex, api)}
						/>
						<drawingarea
							{@attach attachSmallSwatch(hex)}
							width-request={24}
							height-request={24}
							accessible-role="presentation"
						/>
					</button>
				{/each}
			</grid>
		{/if}
	</box>
</box>
