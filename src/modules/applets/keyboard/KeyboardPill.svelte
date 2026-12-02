<script lang="ts">
	import { onMount } from 'svelte';
	import type { CompositorContract } from './deps.types.ts';
	import { announce, getGI, setup } from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import {
		formatLayoutShortCode,
		getKeyboardContext,
		probeLocale1LayoutsAsync,
		type KeyboardModuleConfig
	} from './index.ts';

	let {
		ctx,
		config,
		compositor: compositorProp
	}: {
		ctx?: ModuleContext<KeyboardModuleConfig>;
		config?: KeyboardModuleConfig;
		compositor?: CompositorContract | null;
	} = $props();

	let locale1Names = $state.raw<string[]>([]);
	onMount(() => {
		void probeLocale1LayoutsAsync().then((list) => {
			if (list.length > 0) locale1Names = list;
		});
	});

	const resolvedCtx = $derived(ctx ?? getKeyboardContext());
	const compositor = $derived(compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null);
	const alwaysShow = $derived(Boolean(config?.alwaysShow ?? resolvedCtx?.config?.alwaysShow));

	const kl = $derived(compositor?.keyboardLayouts ?? null);
	const hasLive = $derived(Boolean(kl && kl.names.length > 0));
	const names = $derived(hasLive ? (kl?.names ?? []) : locale1Names);
	const currentIdx = $derived(hasLive ? (kl?.currentIdx ?? 0) : 0);
	const currentName = $derived(
		hasLive ? (kl?.currentName ?? names[currentIdx] ?? '') : (names[0] ?? '')
	);
	const shortCode = $derived(formatLayoutShortCode(currentName));
	const visible = $derived(names.length > 1 || (alwaysShow && names.length > 0));

	let ctxMenu: ContextMenuApi | null = null;
	let pillWidget: any = null;

	async function cycleBy(delta: number) {
		if (!kl || names.length <= 1) return;
		const nextIdx = (currentIdx + delta + names.length) % names.length;
		if (delta === 1) {
			await kl.switchNext();
		} else {
			await kl.switchTo(nextIdx);
		}
		const targetName = names[nextIdx] ?? '';
		if (targetName) {
			announce(pillWidget, `Keyboard layout ${targetName}`, 'medium');
		}
	}

	async function pickLayout(idx: number) {
		if (!kl) return;
		await kl.switchTo(idx);
		const targetName = names[idx] ?? '';
		if (targetName) {
			announce(pillWidget, `Keyboard layout ${targetName}`, 'medium');
		}
	}

	function handleScroll({ dy }: { dy: number }) {
		if (names.length <= 1 || dy === 0) return;
		void cycleBy(dy > 0 ? 1 : -1);
	}

	function handleKeyDown(info: { keyval: number }) {
		const Gdk = getGI('Gdk', '4.0');
		if (!Gdk || names.length <= 1) return false;
		if (info.keyval === Gdk.KEY_Down || info.keyval === Gdk.KEY_KP_Down) {
			void cycleBy(1);
			return true;
		}
		if (info.keyval === Gdk.KEY_Up || info.keyval === Gdk.KEY_KP_Up) {
			void cycleBy(-1);
			return true;
		}
		return false;
	}

	const menuItems = $derived<ContextMenuItem[]>([
		{ id: 'hdr', label: 'Keyboard Layout', section: true },
		...names.map((name, idx) => ({
			id: `kbd-${idx}`,
			label: name,
			icon: 'keyboard',
			subtitle: formatLayoutShortCode(name),
			checked: idx === currentIdx,
			action: () => void pickLayout(idx)
		}))
	]);

	const attachPill = setup((w: any) => {
		pillWidget = w;
		return () => {
			if (pillWidget === w) pillWidget = null;
		};
	});
</script>

{#if visible}
	<button
		{@attach attachPill}
		class="shell-pill kbd-pill"
		valign="center"
		focusable
		aria-label={`Keyboard layout: ${currentName || shortCode}. Activate or scroll to switch.`}
		aria-haspopup={true}
		tooltip={`Keyboard Layout: ${currentName} (Click or Scroll: Cycle · Right-click or long-press: Choose)`}
		onclick={() => void cycleBy(1)}
		onscroll={handleScroll}
		onkeydown={handleKeyDown}
		{@attach contextMenuTrigger(() => ctxMenu)}
	>
		<ContextMenu items={menuItems} label="Choose keyboard layout" onbind={(api) => (ctxMenu = api)} />
		<label class="shell-num kbd-code">{shortCode}</label>
	</button>
{/if}
