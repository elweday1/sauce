<script lang="ts">
	import { onMount } from 'svelte';
	import type { ModuleContext } from '#host';
	import { ControlTile, createRetainedValue, type RetainedValueStore } from '#ui';
	import {
		formatLayoutShortCode,
		getCachedLocale1Layouts,
		getKeyboardContext,
		probeLocale1LayoutsAsync,
		type KeyboardModuleConfig
	} from './index.ts';

	interface WmKeyboardState {
		keyboardLayouts?: string[];
		keyboardLayoutIdx?: number;
	}

	let {
		span = 1,
		ctx
	}: {
		span?: number;
		ctx?: ModuleContext<KeyboardModuleConfig> | null;
	} = $props();

	let locale1Names = $state.raw<string[]>(getCachedLocale1Layouts());
	onMount(() => {
		let alive = true;
		if (locale1Names.length === 0) {
			void probeLocale1LayoutsAsync().then((list) => {
				if (alive && list.length > 0) locale1Names = list;
			});
		}
		return () => {
			alive = false;
		};
	});

	const resolvedCtx = $derived(ctx ?? getKeyboardContext());
	let wmStore = $state.raw<RetainedValueStore<WmKeyboardState> | null>(null);
	$effect(() => {
		const store = createRetainedValue<WmKeyboardState>(resolvedCtx, 'wm:state', {
			keyboardLayouts: [],
			keyboardLayoutIdx: 0
		});
		wmStore = store;
		return () => {
			store.dispose();
			if (wmStore === store) wmStore = null;
		};
	});

	const liveNames = $derived(
		Array.isArray(wmStore?.value.keyboardLayouts) ? wmStore.value.keyboardLayouts : []
	);
	const names = $derived(liveNames.length > 0 ? liveNames : locale1Names);
	const currentIdx = $derived(
		names.length > 0 ? Math.max(0, Math.min(names.length - 1, Number(wmStore?.value.keyboardLayoutIdx ?? 0))) : 0
	);
	const currentName = $derived(names[currentIdx] ?? 'Default');
	const shortCode = $derived(formatLayoutShortCode(currentName));

	function cycleLayout() {
		resolvedCtx?.emit('wm:switch-keyboard', {});
	}
</script>

<ControlTile
	{span}
	icon="language"
	title="Language"
	shortTitle={shortCode}
	subtitle={currentName}
	active={names.length > 1}
	tooltip={`Keyboard layout: ${currentName} (Click to switch)`}
	onToggle={cycleLayout}
/>
