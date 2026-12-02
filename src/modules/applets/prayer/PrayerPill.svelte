<script lang="ts">
	/**
	 * Uniform Prayer Times Bar Pill (`src/modules/applets/prayer/PrayerPill.svelte`).
	 *
	 * - Semantic `<button>` pill with prayer icon, countdown/post-adhan text,
	 *   non-color-only urgency indicator, and lazy `ContextMenu` + touch `longPress`.
	 */
	import { untrack } from 'svelte';
	import type { LocationContract } from '#modules/geoclue/types';
	import type { SessionContract } from '#modules/logind-idle/types';
	import { animatePopover, copyToClipboard, setup } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getPrayerContext, type PrayerConfig } from './index.ts';
	import { getPrayerStore } from './prayer-store.svelte.ts';
	import PrayerPanel from './PrayerPanel.svelte';

	let {
		ctx,
		host,
		config,
		onOpenPanel
	}: {
		ctx?: ModuleContext<PrayerConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<PrayerConfig>;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getPrayerContext());
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);
	const prayer = getPrayerStore();

	$effect(() => {
		const merged = { ...(resolvedCtx?.config ?? {}), ...(config ?? {}) };
		const c = resolvedCtx;
		const h = host;
		untrack(() => {
			prayer.start({
				config: merged,
				getLocation: () => c?.useOptional<LocationContract>('location') ?? h?.registry?.useOptional<LocationContract>('location'),
				getSession: () => c?.useOptional<SessionContract>('session') ?? h?.registry?.useOptional<SessionContract>('session')
			});
		});
	});

	$effect(() => {
		const paused = Boolean(session?.locked || session?.dpmsOff);
		untrack(() => {
			prayer.setPaused(paused);
		});
	});

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;

	const p = $derived(prayer.current);

	function copyTodaySchedule() {
		const lines = p.entries.map((e) => `${e.label}: ${e.timeFormatted}`);
		copyToClipboard(`${p.dateHijri || p.dateGreg}\n${lines.join('\n')}`);
	}

	const fallbackLabel = $derived.by(() => {
		if (prayer.status === 'loading') return '…';
		if (prayer.status === 'unconfigured') return 'Set loc';
		if (prayer.status === 'error') return 'Retry';
		return 'Prayer';
	});

	const ariaLabel = $derived(
		p.available
			? `Prayer times: ${p.nextName} at ${p.nextTimeFormatted}, ${p.barName} ${p.barDeltaText}${p.isUrgent ? ', approaching soon' : ''}`
			: `Prayer times unavailable${prayer.errorMessage ? `: ${prayer.errorMessage}` : ''}`
	);

	const ctxItems = $derived.by<ContextMenuItem[]>(() => [
		{ id: 'hdr', label: p.dateHijri || 'Prayer Times', section: true },
		{
			id: 'fmt',
			label: p.use12H ? 'Switch to 24-Hour Format' : 'Switch to 12-Hour Format',
			icon: 'schedule',
			action: () => prayer.toggle12H()
		},
		{
			id: 'icon-only',
			label: 'Compact Icon-Only Pill',
			icon: 'visibility',
			checked: p.iconOnly,
			action: () => prayer.toggleIconOnly()
		},
		{
			id: 'refresh',
			label: prayer.refreshing ? 'Refreshing…' : 'Refresh 7-Day Schedule',
			icon: 'refresh',
			disabled: prayer.refreshing,
			action: () => void prayer.refresh(true)
		},
		...(p.available
			? [
					{ id: 'sep1', label: '', separator: true } satisfies ContextMenuItem,
					{
						id: 'copy-next',
						label: `Copy Next (${p.nextName} ${p.nextTimeFormatted})`,
						icon: 'content_copy',
						action: () => copyToClipboard(`${p.nextName} at ${p.nextTimeFormatted} (in ${p.countdownText})`)
					} satisfies ContextMenuItem,
					{
						id: 'copy-all',
						label: "Copy Today's Schedule",
						icon: 'list_alt',
						action: copyTodaySchedule
					} satisfies ContextMenuItem
				]
			: [])
	]);

	function handleClick() {
		if (onOpenPanel) {
			onOpenPanel();
			return;
		}
		if (popOpen && popoverWidget) popoverWidget.popdown?.();
		else popOpen = true;
	}

	function closePopover() {
		if (popoverWidget?.popdown) popoverWidget.popdown();
		else popOpen = false;
	}

	const attachPopover = setup((widget: any) => {
		popoverWidget = widget;
		queueMicrotask(() => {
			if (popOpen && popoverWidget === widget) widget.popup?.();
		});
		return () => {
			if (popoverWidget === widget) popoverWidget = null;
		};
	});
</script>

<button
	class="shell-pill prayer-pill"
	class:accent={p.isUrgent}
	class:warn={!p.available && (prayer.status === 'error' || prayer.status === 'unconfigured')}
	class:active={popOpen}
	valign="center"
	focusable
	aria-label={ariaLabel}
	aria-expanded={popOpen}
	aria-haspopup={true}
	tooltip={ariaLabel}
	{@attach contextMenuTrigger(() => ctxMenu)}
	onclick={handleClick}
>
	<ContextMenu label="Prayer times options" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

	{#if popOpen}
		<popover
			{@attach animatePopover()}
			{@attach attachPopover}
			autohide={true}
			class="shell-popover"
			position="bottom"
			has-arrow={false}
			onclosed={() => (popOpen = false)}
		>
			<PrayerPanel
				ctx={resolvedCtx}
				{host}
				{config}
				presentation="popover"
				onClose={closePopover}
			/>
		</popover>
	{/if}

	<box spacing={5} valign="center">
		<MatIcon
			name={p.currIconName}
			size={15}
			class={!p.available && prayer.status !== 'loading' ? 'shell-warn-icon' : 'shell-primary-icon'}
		/>
		{#if !p.iconOnly}
			{#if p.available}
				<label class="shell-num prayer-pill-lbl" class:shell-accent-text={p.isUrgent}>
					{p.barName} {p.barDeltaText}
				</label>
			{:else}
				<label class="shell-muted prayer-pill-lbl">{fallbackLabel}</label>
			{/if}
		{/if}
		{#if p.isUrgent}
			<MatIcon name="notifications_active" size={12} class="shell-primary-icon" />
		{/if}
	</box>
</button>
