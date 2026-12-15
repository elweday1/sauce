<script lang="ts">
	/**
	 * Locked-Size GPU-Accelerated Live Window Thumbnail Frame (`src/ui/components/LiveThumbFrame.svelte`).
	 *
	 * Wraps `Gtk.Picture` inside a non-propagating `Gtk.ScrolledWindow` (`propagate-natural-width=false`,
	 * `propagate-natural-height=false`, `hscrollbar-policy=never`, `vscrollbar-policy=never`) so:
	 * - `Gtk.Popover` and modal cards NEVER blow up to the intrinsic `640x420` texture size.
	 * - Both small and large windows render at the exact locked `(width, height)` with full GPU
	 *   supersampled trilinear downscaling (`content-fit="cover"`).
	 * - Updates the paintable in-place via `$effect` with zero widget teardown or flicker.
	 */
	import { setup } from '../lib/surface.ts';
	import { unwrapPaintableHandle } from '../lib/image.ts';
	import MatIcon from './Icon.svelte';

	let {
		texture = null,
		width = 220,
		height = 136,
		gicon = null,
		iconName = null,
		fallbackIcon = 'web_asset',
		fallbackIconSize = 36,
		class: className = ''
	}: {
		texture?: any | null;
		width?: number;
		height?: number;
		gicon?: any | null;
		iconName?: string | null;
		fallbackIcon?: string;
		fallbackIconSize?: number;
		class?: string;
	} = $props();

	let picWidget: any = null;
	let lastPaintable: any = null;

	function resolveNativePaintable(value: any): any {
		if (!value) return null;
		if (typeof value === 'object') {
			return unwrapPaintableHandle(value) ?? value;
		}
		return value;
	}

	const attachPicture = setup((w: any) => {
		picWidget = w;
		const initial = resolveNativePaintable(texture);
		lastPaintable = texture ?? null;
		try {
			w.set_paintable?.(initial);
		} catch {
			// ignore headless
		}
		return () => {
			try {
				w.set_paintable?.(null);
			} catch {
				// ignore
			}
			if (picWidget === w) {
				picWidget = null;
				lastPaintable = null;
			}
		};
	});

	$effect(() => {
		const tex = texture ?? null;
		if (!picWidget || tex === lastPaintable) return;
		lastPaintable = tex;
		try {
			picWidget.set_paintable?.(resolveNativePaintable(tex));
		} catch {
			// ignore headless
		}
	});
</script>

<scrolledwindow
	class="shell-thumb-frame {className}"
	class:has-thumb={Boolean(texture)}
	hscrollbar-policy="never"
	vscrollbar-policy="never"
	propagate-natural-width={false}
	propagate-natural-height={false}
	width-request={width}
	height-request={height}
	can-focus={false}
	can-target={false}
	overflow="hidden"
>
	{#if texture}
		<picture
			{@attach attachPicture}
			class="shell-thumb-picture"
			content-fit="cover"
			can-shrink={true}
			can-target={false}
			hexpand
			vexpand
			accessible-role="presentation"
		/>
	{:else}
		<box
			class="shell-thumb-fallback"
			hexpand
			vexpand
			halign="fill"
			valign="fill"
			can-target={false}
		>
			<box hexpand vexpand halign="center" valign="center" can-target={false}>
				{#if gicon}
					<image {gicon} pixel-size={fallbackIconSize} accessible-role="presentation" />
				{:else if iconName}
					{#if iconName.startsWith('/') || iconName.startsWith('file://')}
						<image
							file={iconName.startsWith('file://') ? iconName.slice(7) : iconName}
							pixel-size={fallbackIconSize}
							accessible-role="presentation"
						/>
					{:else}
						<image icon-name={iconName} pixel-size={fallbackIconSize} accessible-role="presentation" />
					{/if}
				{:else}
					<MatIcon name={fallbackIcon} size={Math.max(20, fallbackIconSize - 8)} class="shell-muted" />
				{/if}
			</box>
		</box>
	{/if}
</scrolledwindow>
