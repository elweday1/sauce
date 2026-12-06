<script module lang="ts">
	const STANDARD_SIZES = [12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 26, 28, 32, 36] as const;
	const STANDARD_SIZE_SET = new Set<number>(STANDARD_SIZES);

	/** Directional Material Symbols glyphs that should mirror horizontally in RTL locales. */
	const DIRECTIONAL_RTL_ICONS = new Set<string>([
		'arrow_back',
		'arrow_forward',
		'arrow_back_ios',
		'arrow_back_ios_new',
		'arrow_forward_ios',
		'chevron_left',
		'chevron_right',
		'chevron_backward',
		'chevron_forward',
		'navigate_before',
		'navigate_next',
		'first_page',
		'last_page',
		'reply',
		'reply_all',
		'send',
		'undo',
		'redo',
		'login',
		'logout',
		'subdirectory_arrow_left',
		'subdirectory_arrow_right',
		'keyboard_backspace',
		'east',
		'west'
	]);
</script>

<script lang="ts">
	/**
	 * Accessible Material Symbols Rounded icon component (`src/ui/MatIcon.svelte`).
	 *
	 * - Maps standard pixel sizes to precompiled `.icon-N` static CSS classes (zero inline CSS churn).
	 * - Sets `accessible-role="presentation"` when decorative (no `label`) so Orca / AT-SPI2
	 *   NEVER reads raw snake_case ligature names (e.g. `"power_settings_new"`) aloud.
	 * - Sets `accessible-role="img"` and `aria-label={label}` when an explicit semantic label is given.
	 * - Automatically applies `.rtl-flip` on directional glyphs (or explicit `flipRtl`).
	 */
	let {
		name,
		size = 16,
		filled = false,
		center = false,
		flipRtl,
		label,
		type,
		style,
		class: className = ''
	}: {
		name: string;
		size?: number;
		filled?: boolean;
		/** Set true inside fixed-size `<box>` icon circles/avatars so GTK4 centers the glyph on both axes. */
		center?: boolean;
		/** Override automatic RTL horizontal mirroring for directional glyphs. */
		flipRtl?: boolean;
		label?: string;
		type?: 'start' | 'center' | 'end' | 'child' | 'overlay' | 'label';
		style?: string;
		class?: string;
	} = $props();

	function resolveSizeClass(px: number): string {
		if (STANDARD_SIZE_SET.has(px)) return `icon-${px}`;
		let nearest: number = 16;
		let bestDist = Infinity;
		for (const candidate of STANDARD_SIZES) {
			const dist = Math.abs(candidate - px);
			if (dist < bestDist) {
				bestDist = dist;
				nearest = candidate;
			}
		}
		return `icon-${nearest}`;
	}

	const sizeClass = $derived(resolveSizeClass(size));
	const accessibleLabel = $derived(label?.trim() ? label.trim() : undefined);
	const shouldFlipRtl = $derived(flipRtl ?? DIRECTIONAL_RTL_ICONS.has(name));
</script>

<label
	{type}
	{style}
	class="mat-icon {sizeClass} {className}"
	class:filled
	class:rtl-flip={shouldFlipRtl}
	accessible-role={accessibleLabel ? 'img' : 'presentation'}
	aria-label={accessibleLabel}
	hexpand={center}
	vexpand={center}
	valign="center"
	halign="center"
	xalign={0.5}
	yalign={0.5}
>{name}</label>
