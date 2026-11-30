<script lang="ts">
	/**
	 * Auto-hiding Keyboard Layout Indicator Pill (`EN` / `AR` / etc.).
	 * Only renders when Niri has >1 keyboard layout configured; left-click cycles
	 * layouts via direct `$NIRI_SOCKET` IPC and right-click picks any layout directly.
	 */
	import { niri, formatLayoutShortCode } from '../services/niri.svelte.ts';
	import { ContextMenu, type ContextMenuApi, type ContextMenuItem } from '../shell/index.js';

	let ctxMenu: ContextMenuApi | null = null;
	const layouts = $derived(niri.keyboardLayouts);
	const currentIdx = $derived(niri.currentLayoutIdx);
	const currentName = $derived(layouts[currentIdx] ?? '');
	const shortCode = $derived(formatLayoutShortCode(currentName));

	const menuItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Keyboard Layout', section: true },
		...layouts.map((name, idx) => ({
			id: `kbd-${idx}`,
			label: name,
			icon: 'keyboard',
			checked: idx === currentIdx,
			action: () => niri.switchLayout(idx)
		}))
	]);
</script>

{#if layouts.length > 1}
	<button
		class="dms-pill kbd-layout-pill"
		valign="center"
		tooltip="Keyboard Layout: {currentName} (Click: Next · Right-click: Choose)"
		onclick={() => niri.switchLayout('next')}
		onrightclick={() => ctxMenu?.open()}
	>
		<ContextMenu items={menuItems} onbind={(api) => (ctxMenu = api)} />
		<label class="dms-num kbd-layout-lbl">{shortCode}</label>
	</button>
{/if}
