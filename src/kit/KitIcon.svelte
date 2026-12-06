<script module lang="ts">
	const STANDARD_SIZES = [12, 13, 14, 15, 16, 17, 18, 20, 22, 24, 26, 28, 32, 36] as const;

	function nearestSizeClass(px: number): string {
		let best: number = 16;
		let bestDist = Infinity;
		for (const s of STANDARD_SIZES) {
			const d = Math.abs(s - px);
			if (d < bestDist) {
				bestDist = d;
				best = s;
			}
		}
		return `icon-${best}`;
	}
</script>

<script lang="ts">
	/**
	 * Self-Validating Icon Primitive (`src/kit/KitIcon.svelte`).
	 *
	 * Prevents the classic broken-icon regression where an unknown Material Symbols ligature
	 * name renders raw snake_case ASCII text (blowing out pill widths) or where a missing
	 * Freedesktop icon name paints an empty gap.
	 */
	import { setup, SignalScope } from '#ui/surface';
	import { icons } from '#sys/desktop';

	let {
		name,
		size = 16,
		kind = 'material',
		filled = false,
		center = false,
		fallback = 'notifications',
		symbolicFallback = 'image-missing-symbolic',
		label,
		type,
		class: className = '',
		onFallback
	}: {
		name: string;
		size?: number;
		kind?: 'material' | 'symbolic';
		filled?: boolean;
		center?: boolean;
		fallback?: string;
		symbolicFallback?: string;
		label?: string;
		type?: 'start' | 'center' | 'end' | 'child' | 'overlay' | 'label';
		class?: string;
		onFallback?: (usedFallback: boolean, originalName: string) => void;
	} = $props();

	let resolvedSymbolic = $derived.by(() => {
		if (kind !== 'symbolic') return '';
		if (name && icons.exists(name)) return name;
		return symbolicFallback;
	});

	let activeGlyph = $state('');
	let fallbackTriggered = $state(false);

	$effect(() => {
		if (kind !== 'material') return;
		const clean = String(name ?? '').trim();
		if (!clean || !/^[a-z0-9_]+$/i.test(clean) || clean.length > 36) {
			activeGlyph = fallback;
			fallbackTriggered = true;
			onFallback?.(true, clean);
		} else {
			activeGlyph = clean;
			fallbackTriggered = false;
		}
	});

	function attachLigatureGuard() {
		return setup((lbl: any) => {
			const scope = new SignalScope();
			const verify = () => {
				try {
					const layout = lbl?.get_layout?.();
					if (!layout || typeof layout.get_pixel_size !== 'function') return;
					const [pxW] = layout.get_pixel_size();
					// A valid Material Symbols ligature collapses to ~1em square; raw fallback text is much wider.
					if (Number.isFinite(pxW) && pxW > size * 2.05) {
						if (activeGlyph !== fallback) {
							fallbackTriggered = true;
							activeGlyph = fallback;
							onFallback?.(true, String(name ?? ''));
						} else if (pxW > size * 2.05) {
							// Font not loaded at all -> safe geometric glyph so layout never stretches
							fallbackTriggered = true;
							activeGlyph = '●';
							onFallback?.(true, String(name ?? ''));
						}
					} else {
						onFallback?.(fallbackTriggered, String(name ?? ''));
					}
				} catch {
					// ignore in headless/mock
				}
			};
			scope.connect(lbl, 'map', () => queueMicrotask(verify));
			scope.connect(lbl, 'notify::label', () => queueMicrotask(verify));
			if (lbl?.get_mapped?.()) queueMicrotask(verify);
			return () => scope.dispose();
		});
	}

	const sizeClass = $derived(nearestSizeClass(size));
	const accessibleLabel = $derived(label?.trim() ? label.trim() : undefined);
</script>

{#if kind === 'symbolic'}
	<image
		{type}
		icon-name={resolvedSymbolic}
		pixel-size={size}
		class="kit-symbolic-icon {className}"
		accessible-role={accessibleLabel ? 'img' : 'presentation'}
		aria-label={accessibleLabel}
		hexpand={center}
		vexpand={center}
		halign="center"
		valign="center"
	/>
{:else}
	<label
		{type}
		label={activeGlyph}
		class="mat-icon {sizeClass} {className}"
		class:filled
		accessible-role={accessibleLabel ? 'img' : 'presentation'}
		aria-label={accessibleLabel}
		width-request={size}
		height-request={size}
		hexpand={center}
		vexpand={center}
		halign="center"
		valign="center"
		xalign={0.5}
		yalign={0.5}
		{@attach attachLigatureGuard()}
	/>
{/if}
