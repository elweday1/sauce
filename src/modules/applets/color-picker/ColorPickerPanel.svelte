<script lang="ts">
	import type { CompositorContract } from '#modules/niri/types';
	import type { PortalContract } from '#modules/xdg-portal/types';
	import { announce, copyToClipboard, hexToRgb, setup } from '#gtk';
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
		onBack,
		onback,
		ctx,
		config,
		portal: portalProp,
		compositor: compositorProp
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<ColorPickerModuleConfig>;
		config?: ColorPickerModuleConfig;
		portal?: PortalContract | null;
		compositor?: CompositorContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getColorPickerContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const compositor = $derived(compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null);
	const effectiveConfig = $derived(config ?? resolvedCtx?.config ?? {});
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const store = getColorPickerStore();
	const cpState = $derived(store.current);
	const formatted = $derived(formatColorValues(cpState.activeHex));
	const blackGrade = $derived(wcagGrade(formatted.contrastBlack));
	const whiteGrade = $derived(wcagGrade(formatted.contrastWhite));
	const canPick = $derived(Boolean(portal?.pickColor || compositor?.colorPicker?.pickColor));

	let hexInput = $state('');
	let picking = $state(false);
	let copiedKey = $state<string | null>(null);
	let copyResetTimer: ReturnType<typeof setTimeout> | null = null;
	let panelWidget: any = null;
	let previewArea: any = null;
	let swatchMenus: Record<string, ContextMenuApi | null> = {};

	$effect(() => {
		hexInput = cpState.activeHex;
		previewArea?.queue_draw?.();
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
			cr.save();
			roundedRect(cr, 0.5, 0.5, w - 1, h - 1, radius);
			cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
			cr.fillPreserve();
			cr.setSourceRGBA(1, 1, 1, 0.24);
			cr.setLineWidth(1);
			cr.stroke();
			cr.restore();
		};
	}

	const attachPreview = setup((widget: any) => {
		previewArea = widget;
		widget.set_draw_func?.((w: any, cr: any, width: number, height: number) => {
			drawSwatch(cpState.activeHex, 10)(w, cr, width, height);
		});
		return () => {
			widget.set_draw_func?.(null);
			if (previewArea === widget) previewArea = null;
		};
	});

	function attachSmallSwatch(hex: string) {
		return setup((widget: any) => {
			widget.set_draw_func?.(drawSwatch(hex, 6));
			return () => widget.set_draw_func?.(null);
		});
	}

	function copyFormat(key: string, label: string, value: string) {
		copyToClipboard(value);
		copiedKey = key;
		if (copyResetTimer) clearTimeout(copyResetTimer);
		copyResetTimer = setTimeout(() => {
			copiedKey = null;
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
		}
	}

	function removeHistoryColor(hex: string) {
		store.patch({ history: cpState.history.filter((c) => c !== hex) });
		announce(panelWidget, `Removed ${hex} from history`, 'low');
	}

	function clearHistory() {
		store.patch({ history: [] });
		announce(panelWidget, 'Cleared color picker history', 'medium');
	}

	async function runPick() {
		if (!canPick || picking) return;
		picking = true;
		try {
			const picked = await pickScreenColor(portal, compositor, effectiveConfig);
			if (picked) {
				announce(panelWidget, `Picked color ${picked} and copied to clipboard`, 'medium');
			} else {
				announce(panelWidget, 'Color pick cancelled', 'low');
			}
		} finally {
			picking = false;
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
			if (copyResetTimer) {
				clearTimeout(copyResetTimer);
				copyResetTimer = null;
			}
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="cp-panel"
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
				tooltip={canPick ? 'Sample any pixel on screen' : 'Requires portal or compositor color picker'}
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
					hexpand
					placeholder-text="#RRGGBB"
					aria-label="Hex color code"
					text={hexInput}
					oninput={(v: string) => (hexInput = v)}
					onactivate={applyManualHex}
				/>
				<button
					class="shell-icon-btn sm"
					focusable
					aria-label="Apply hex color"
					tooltip="Apply hex value"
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
				onclick={() => copyFormat(fmt.id, fmt.label, fmt.value)}
			>
				<centerbox>
					<box type="start" spacing={8} valign="center">
						<label class="shell-badge cp-fmt-tag">{fmt.label}</label>
						<label class="cp-fmt-val shell-num" ellipsize="end" max-width-chars={26}>{fmt.value}</label>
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
			<box col={0} row={0} class="cp-wcag-box" orientation="vertical" spacing={4}>
				<centerbox>
					<label type="start" class="cp-wcag-target">On Black</label>
					<label type="end" class="shell-num cp-wcag-ratio">{formatted.contrastBlack.toFixed(2)}:1</label>
				</centerbox>
				<box spacing={4} valign="center">
					<MatIcon
						name={blackGrade.passAA ? 'check_circle' : 'cancel'}
						size={14}
						class={blackGrade.passAA ? 'shell-good-icon' : 'shell-danger-icon'}
					/>
					<label
						class="shell-badge"
						class:success={blackGrade.passAAA}
						class:accent={blackGrade.passAA && !blackGrade.passAAA}
						class:warn={!blackGrade.passAA && formatted.contrastBlack >= 3}
						class:danger={formatted.contrastBlack < 3}
					>
						{blackGrade.label}
					</label>
				</box>
			</box>

			<box col={1} row={0} class="cp-wcag-box" orientation="vertical" spacing={4}>
				<centerbox>
					<label type="start" class="cp-wcag-target">On White</label>
					<label type="end" class="shell-num cp-wcag-ratio">{formatted.contrastWhite.toFixed(2)}:1</label>
				</centerbox>
				<box spacing={4} valign="center">
					<MatIcon
						name={whiteGrade.passAA ? 'check_circle' : 'cancel'}
						size={14}
						class={whiteGrade.passAA ? 'shell-good-icon' : 'shell-danger-icon'}
					/>
					<label
						class="shell-badge"
						class:success={whiteGrade.passAAA}
						class:accent={whiteGrade.passAA && !whiteGrade.passAAA}
						class:warn={!whiteGrade.passAA && formatted.contrastWhite >= 3}
						class:danger={formatted.contrastWhite < 3}
					>
						{whiteGrade.label}
					</label>
				</box>
			</box>
		</grid>
	</box>

	<!-- Persisted Recent Palette History -->
	<box class="shell-card compact" orientation="vertical" spacing={6}>
		<centerbox>
			<label type="start" class="shell-section-label">RECENT PALETTE ({cpState.history.length})</label>
			{#if cpState.history.length > 0}
				<button
					type="end"
					class="shell-chip sm"
					focusable
					aria-label="Clear recent color history"
					onclick={clearHistory}
				>
					Clear
				</button>
			{/if}
		</centerbox>

		{#if cpState.history.length === 0}
			<label class="shell-muted" margin={8}>Picked colors will appear here</label>
		{:else}
			<grid column-spacing={6} row-spacing={6}>
				{#each cpState.history as hex, idx (hex)}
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
						{@attach contextMenuTrigger(() => swatchMenus[hex] ?? null)}
					>
						<ContextMenu
							items={swatchMenuItems(hex)}
							label={`Actions for color ${hex}`}
							onbind={(api) => (swatchMenus[hex] = api)}
						/>
						<drawingarea
							{@attach attachSmallSwatch(hex)}
							width-request={26}
							height-request={26}
							accessible-role="presentation"
						/>
					</button>
				{/each}
			</grid>
		{/if}
	</box>
</box>
