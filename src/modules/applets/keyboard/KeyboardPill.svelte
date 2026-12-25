<script lang="ts">
	import { onMount } from 'svelte';
	import { announce } from '#ui/a11y';
	import { ref } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		createRetainedValue,
		SurfaceFrame,
		type ContextMenuApi,
		type ContextMenuItem,
		type RetainedValueStore
	} from '#ui';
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

	let { ctx, config }: { ctx?: ModuleContext<KeyboardModuleConfig>; config?: KeyboardModuleConfig } = $props();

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

	const alwaysShow = $derived.by(() => {
		for (const rec of [config, getKeyboardContext()?.config, resolvedCtx?.config] as Array<Record<string, unknown> | undefined>) {
			if (rec?.alwaysShow !== undefined) return Boolean(rec.alwaysShow);
			if (rec?.['always-show'] !== undefined) return Boolean(rec['always-show']);
		}
		return false;
	});

	const liveNames = $derived(Array.isArray(wmStore?.value.keyboardLayouts) ? wmStore.value.keyboardLayouts : []);
	const hasLive = $derived(liveNames.length > 0);
	const names = $derived(hasLive ? liveNames : locale1Names);
	const currentIdx = $derived.by(() => {
		if (!hasLive || names.length === 0) return 0;
		const rawIdx = Number(wmStore?.value.keyboardLayoutIdx ?? 0);
		return Number.isInteger(rawIdx) && rawIdx >= 0 && rawIdx < names.length ? rawIdx : 0;
	});
	const currentName = $derived(names[currentIdx] ?? names[0] ?? '');
	const shortCode = $derived(formatLayoutShortCode(currentName));
	const canSwitch = $derived(hasLive && names.length > 1);
	const visible = $derived(names.length > 1 || (alwaysShow && names.length > 0));

	let ctxMenu = $state<ContextMenuApi | null>(null);
	let pillWidget: any = null;

	function announceLayout(idx: number) {
		const targetName = names[idx] ?? '';
		if (targetName) announce(pillWidget, `Keyboard layout ${targetName}`, 'medium');
	}

	function cycleBy(delta: number) {
		if (!canSwitch) return;
		const nextIdx = (currentIdx + delta + names.length) % names.length;
		resolvedCtx?.emit('wm:switch-keyboard', delta === 1 ? {} : { index: nextIdx });
		announceLayout(nextIdx);
	}

	function pickLayout(idx: number) {
		if (!hasLive || idx < 0 || idx >= names.length || idx === currentIdx) return;
		resolvedCtx?.emit('wm:switch-keyboard', { index: idx });
		announceLayout(idx);
	}

	function handleKeyDown(e: { key: string; preventDefault: () => void }) {
		if (!canSwitch || (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')) return false;
		e.preventDefault();
		cycleBy(e.key === 'ArrowDown' ? 1 : -1);
		return true;
	}

	const labelName = $derived(currentName || shortCode);
	const ariaLabel = $derived(
		canSwitch
			? `Keyboard layout: ${labelName}. Activate or scroll to switch.`
			: `Keyboard layout: ${labelName}${!hasLive ? ' (read-only)' : ''}`
	);
	const tooltipText = $derived(
		canSwitch
			? `Keyboard Layout: ${labelName} (Click or Scroll: Cycle · Right-click or long-press: Choose)`
			: !hasLive
				? `Keyboard Layout: ${labelName} (Compositor layout switching unavailable)`
				: `Keyboard Layout: ${labelName} (Single layout configured)`
	);

	const menuItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Keyboard Layout', section: true },
		...names.map((name, idx) => {
			const code = formatLayoutShortCode(name);
			return {
				id: `kbd-${idx}`,
				label: name,
				icon: 'keyboard',
				subtitle: hasLive ? code : `${code} · Read-only`,
				checked: idx === currentIdx,
				disabled: !hasLive,
				action: () => pickLayout(idx)
			};
		})
	]);
</script>

{#if visible}
	<SurfaceFrame class="shell-pill-frame" active={Boolean(ctxMenu?.isOpen?.())} hexpand={false} vexpand={false} valign="center">
	<button
		type="child"
		{@attach ref((w) => (pillWidget = w))}
		class="shell-pill kbd-pill"
		class:active={Boolean(ctxMenu?.isOpen?.())}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={Boolean(ctxMenu?.isOpen?.())}
		aria-haspopup={true}
		tooltip={tooltipText}
		onclick={() => cycleBy(1)}
		onscroll={({ deltaY }: { deltaY: number }) => {
			if (canSwitch && deltaY !== 0) cycleBy(deltaY > 0 ? 1 : -1);
		}}
		onkeydown={handleKeyDown}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={() => menuItems} label="Choose keyboard layout" onbind={(api) => (ctxMenu = api)} />
		<label class="shell-num kbd-code">{shortCode}</label>
	</button>
	</SurfaceFrame>
{/if}
