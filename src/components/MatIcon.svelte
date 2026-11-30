<script lang="ts">
	/**
	 * Zero-inline-CSS-thrash Material Symbols Rounded icon component.
	 * Maps standard pixel sizes to precompiled `.icon-N` static CSS classes with exact
	 * square dimensions and centered `xalign`/`yalign` so icons sit dead-center inside
	 * circular buttons, pills, and horizontal icon+text rows.
	 */
	let {
		name,
		size = 16,
		filled = false,
		class: className = ''
	}: {
		name: string;
		size?: number;
		filled?: boolean;
		class?: string;
	} = $props();

	const STANDARD_SIZES = new Set([12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 26, 28, 32, 36]);
	const sizeClass = $derived(STANDARD_SIZES.has(size) ? `icon-${size}` : 'icon-16');
</script>

<label
	class="mat-icon {sizeClass} {className}"
	class:filled
	valign="center"
	halign="center"
	xalign={0.5}
	yalign={0.5}
>{name}</label>
