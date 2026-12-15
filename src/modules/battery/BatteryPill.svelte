<script lang="ts">
	/**
	 * Uniform Battery Bar Pill (`src/modules/battery/BatteryPill.svelte`).
	 *
	 * - Sleek `42%` bar pill by default matching flagship themes (`show-watts #true` opts in to inline wattage;
	 *   wattage is always shown in tooltip, aria-label & BatteryPanel).
	 * - Ergonomics: scroll wheel adjusts primary display brightness (`brightness.adjustPrimary(±5)`),
	 *   middle-click cycles power profiles (`hardware.powerProfiles`), and right-click / touch `longPress`
	 *   open the lazy accessible `ContextMenu`.
	 */
	import type { BatteryContract, BrightnessContract, SessionContract } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { animatePopover } from '#ui/motion';
	import { setup } from '#ui/surface';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		createHardwareBusClient,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem,
		type HardwareBusClient
	} from '#ui';
	import {
		formatProfileIcon,
		formatProfileLabel,
		formatRemainingTime,
		getBatteryContext,
		resolveBatteryIcon,
		resolveBatteryThresholds,
		type BatteryConfig
	} from './index.ts';
	import BatteryPanel from './BatteryPanel.svelte';

	let {
		ctx,
		host,
		config,
		active = false,
		orientation = 'horizontal',
		onTogglePanel,
		onOpenPanel
	}: {
		ctx?: ModuleContext<BatteryConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<BatteryConfig>;
		active?: boolean;
		orientation?: 'horizontal' | 'vertical';
		onTogglePanel?: () => void;
		onOpenPanel?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBatteryContext());
	// `ctx.config` is mutated in place by the host, so bump a revision to re-derive on live changes.
	let cfgRev = $state(0);
	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		const bump = (): void => {
			cfgRev++;
		};
		const offSetting = c.on('host:setting-changed', (ev: { moduleId?: string }) => {
			if (ev?.moduleId === 'battery' || ev?.moduleId === c.id) bump();
		});
		const offApplied = c.on('host:config-applied', bump);
		return () => {
			offSetting();
			offApplied();
		};
	});
	const mergedConfig = $derived.by(() => {
		void cfgRev;
		const cCtx = resolvedCtx?.config;
		const cProp = config;
		const showWatts = Boolean(
			cProp?.showWatts ?? cProp?.['show-watts'] ?? cCtx?.showWatts ?? cCtx?.['show-watts'] ?? false
		);
		const { lowThreshold, criticalThreshold } = resolveBatteryThresholds(cProp, cCtx);
		return { showWatts, lowThreshold, criticalThreshold };
	});

	const battery = $derived<BatteryContract | undefined>(
		resolvedCtx?.useOptional<BatteryContract>('battery') ?? host?.registry?.useOptional<BatteryContract>('battery')
	);
	let hardware = $state.raw<HardwareBusClient | null>(null);
	$effect(() => {
		const client = createHardwareBusClient(resolvedCtx);
		hardware = client;
		return () => {
			client.dispose();
			if (hardware === client) hardware = null;
		};
	});
	const brightness = $derived<BrightnessContract | undefined>(
		resolvedCtx?.useOptional<BrightnessContract>('brightness') ?? host?.registry?.useOptional<BrightnessContract>('brightness')
	);
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);

	const externalToggle = $derived(onTogglePanel ?? onOpenPanel);

	let popOpen = $state(false);
	let popoverWidget: any = null;
	let ctxMenu: ContextMenuApi | null = null;

	const isExpanded = $derived(active || popOpen);
	const pct = $derived(Math.round(battery?.percent ?? 0));
	const isLow = $derived(
		Boolean(
			battery?.present &&
				!battery.charging &&
				!battery.pluggedIn &&
				pct <= mergedConfig.lowThreshold &&
				pct > mergedConfig.criticalThreshold
		)
	);
	const isCritical = $derived(
		Boolean(
			battery?.present &&
				!battery.charging &&
				!battery.pluggedIn &&
				pct <= mergedConfig.criticalThreshold
		)
	);
	const iconName = $derived(
		battery ? resolveBatteryIcon(pct, battery.charging, battery.pluggedIn) : 'battery_unknown'
	);
	const liveWattsText = $derived(
		battery && battery.powerWatts >= 0.5
			? `${battery.charging ? '+' : ''}${battery.powerWatts.toFixed(1)}W`
			: ''
	);
	const pillWattsText = $derived(mergedConfig.showWatts ? liveWattsText : '');
	const remaining = $derived(
		battery
			? formatRemainingTime(
					battery.charging ? battery.timeToFullSec : battery.timeToEmptySec,
					battery.charging
				)
			: ''
	);

	const ariaLabel = $derived.by(() => {
		if (!battery || !battery.present) return 'Battery not present';
		const state = battery.charging
			? 'Charging'
			: battery.pluggedIn
				? 'Plugged in'
				: isCritical
					? 'Critical battery'
					: isLow
						? 'Low battery'
						: 'Discharging';
		return `Battery ${pct}%, ${state}${remaining ? `, ${remaining}` : ''}${liveWattsText ? `, ${liveWattsText}` : ''}`;
	});

	const tooltipText = $derived.by(() => {
		const hints: string[] = [];
		if (brightness) hints.push('Scroll: Brightness');
		if ((hardware?.powerProfiles?.available.length ?? 0) > 1) hints.push('Middle-click: Profile');
		hints.push('Right-click: Menu');
		return `${ariaLabel} (${hints.join(' · ')})`;
	});

	function cyclePowerProfile() {
		const profs = hardware?.powerProfiles;
		if (!profs || profs.available.length < 2) return;
		const idx = profs.available.indexOf(profs.active);
		const next = profs.available[(idx + 1) % profs.available.length];
		if (next) void profs.set(next);
	}

	function handleScroll({ dy }: { dy: number }) {
		if (!brightness) return;
		if (dy < 0) void brightness.adjustPrimary(5);
		else if (dy > 0) void brightness.adjustPrimary(-5);
	}

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		if (!battery) return [];
		const items: ContextMenuItem[] = [];
		const profs = hardware?.powerProfiles;
		if (profs && profs.available.length > 0) {
			items.push({ id: 'hdr-prof', label: 'Power Profile', section: true });
			for (const p of profs.available) {
				items.push({
					id: `prof-${p}`,
					label: formatProfileLabel(p),
					icon: formatProfileIcon(p),
					checked: profs.active === p,
					action: () => void profs.set(p)
				});
			}
			items.push({ id: 'sep1', label: '', separator: true });
		}
		if (hardware?.chargeLimit?.supported) {
			const cl = hardware.chargeLimit;
			items.push({
				id: 'charge-lim',
				label: cl.enabled ? `Disable ${cl.threshold}% Charge Cap` : 'Enable 80% Charge Cap',
				icon: 'battery_saver',
				checked: cl.enabled,
				action: () => void cl.set(!cl.enabled, cl.enabled ? 100 : 80)
			});
		}
		if (session) {
			items.push({
				id: 'caffeine',
				label: session.idleInhibited ? 'Disable Keep Awake' : 'Enable Keep Awake',
				icon: 'coffee',
				checked: session.idleInhibited,
				action: () =>
					void session.setIdleInhibit(
						!session.idleInhibited,
						session.idleInhibited ? undefined : 'User enabled Keep Awake'
					)
			});
		}
		items.push({
			id: 'copy',
			label: 'Copy Battery Status',
			icon: 'content_copy',
			action: () => clipboard.writeText(ariaLabel)
		});
		return items;
	});

	function handleClick() {
		if (externalToggle) {
			externalToggle();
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

{#if battery && battery.present}
	<button
		class="shell-pill bat-pill"
		class:warn={isLow}
		class:danger={isCritical}
		class:active={isExpanded}
		valign="center"
		focusable
		aria-label={ariaLabel}
		aria-expanded={isExpanded}
		aria-haspopup={true}
		tooltip={tooltipText}
		{@attach contextMenuTrigger(() => ctxMenu)}
		onpointerdowncapture={(e: { button: number; preventDefault(): void; stopPropagation(): void }) => {
			if (e.button === 1) {
				e.preventDefault();
				e.stopPropagation();
				cyclePowerProfile();
			}
		}}
		onscroll={handleScroll}
		onclick={handleClick}
	>
		<ContextMenu label="Battery and power actions" items={ctxItems} onbind={(api) => (ctxMenu = api)} />

		{#if popOpen && !externalToggle}
			<popover
				{@attach animatePopover()}
				{@attach attachPopover}
				autohide={true}
				class="shell-popover"
				position="bottom"
				has-arrow={false}
				onclosed={() => (popOpen = false)}
			>
				<BatteryPanel
					ctx={resolvedCtx}
					{host}
					{config}
					presentation="popover"
					onClose={closePopover}
				/>
			</popover>
		{/if}

		{#if orientation === 'vertical'}
			<box orientation="vertical" spacing={2} halign="center" valign="center">
				<MatIcon
					name={iconName}
					size={15}
					class={isCritical
						? 'shell-danger-icon'
						: isLow
							? 'shell-warn-icon'
							: battery.charging
								? 'shell-primary-icon'
								: ''}
				/>
				<label class="shell-num bat-pill-pct">{pct}%</label>
			</box>
		{:else}
			<box spacing={4} valign="center">
				<MatIcon
					name={iconName}
					size={16}
					class={isCritical
						? 'shell-danger-icon'
						: isLow
							? 'shell-warn-icon'
							: battery.charging
								? 'shell-primary-icon'
								: ''}
				/>
				<label class="shell-num bat-pill-pct">{pct}%</label>
				{#if pillWattsText}
					<label class="shell-num shell-pop-sub bat-pill-watts">{pillWattsText}</label>
				{/if}
				{#if isCritical}
					<MatIcon name="warning" size={12} class="shell-danger-icon" />
				{/if}
				{#if session?.idleInhibited}
					<MatIcon name="coffee" size={13} class="shell-primary-icon" />
				{/if}
			</box>
		{/if}
	</button>
{/if}
