<script lang="ts">
	/**
	 * Accessible Power Menu Overlay (`src/modules/powermenu/PowerMenuOverlay.svelte`).
	 *
	 * - `focusTrap` + `rovingTabIndex` + single-letter mnemonics (`L/S/H/E/R/P`).
	 * - >=44px `.tablet-mode` touch targets + `applyA11yToWindow` + `announce()` for Orca.
	 * - 100% async `SessionContract` / `login1` D-Bus calls (ZERO `systemctl` forks!).
	 */
	import {
		announce,
		blurTarget,
		focusTrap,
		MonitorQuery,
		rovingTabIndex,
		setup,
		shortcut
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import { applyA11yToWindow, createModalTransition, MatIcon } from '#ui';
	import { powerMenuStore, type PowerActionId } from './state.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	interface PowerActionDef {
		readonly id: PowerActionId;
		readonly label: string;
		readonly icon: string;
		readonly key: string;
		readonly confirm: boolean;
		readonly danger?: boolean;
	}

	const ACTIONS: readonly PowerActionDef[] = [
		{ id: 'lock', label: 'Lock', icon: 'lock', key: 'L', confirm: false },
		{ id: 'suspend', label: 'Sleep', icon: 'bedtime', key: 'S', confirm: true },
		{ id: 'hibernate', label: 'Hibernate', icon: 'ac_unit', key: 'H', confirm: true },
		{ id: 'logout', label: 'Log Out', icon: 'logout', key: 'E', confirm: true },
		{ id: 'reboot', label: 'Reboot', icon: 'restart_alt', key: 'R', confirm: true },
		{
			id: 'poweroff',
			label: 'Shut Down',
			icon: 'power_settings_new',
			key: 'P',
			confirm: true,
			danger: true
		}
	];

	const inputMode = $derived(powerMenuStore.getInputMode(ctx));
	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const visibleActions = $derived(
		ACTIONS.filter((action) => powerMenuStore.availability[action.id] !== false)
	);
	const isBusy = $derived(powerMenuStore.busyAction !== null);

	const monitorQuery = new MonitorQuery();
	const secondaryMonitors = $derived.by(() => {
		const list = monitorQuery.current;
		if (list.length <= 1) return [];
		const primary = monitor ?? list[0]?.monitor ?? null;
		return list
			.filter((s) => s.monitor && s.monitor !== primary)
			.map((s) => ({
				key: s.edidKey || s.connector || String(s.monitor),
				monitor: s.monitor
			}));
	});

	let armedAction = $state<PowerActionDef | null>(null);
	let countdownRemaining = $state(0);
	let countdownTimer: ReturnType<typeof setInterval> | null = null;
	let menuWindow: any = null;

	// Standardized 180 Hz Wayland enter + blur-synchronized exit transition
	let mounted = $state(false);
	let entered = $state(false);
	let exiting = $state(false);

	const modalTransition = createModalTransition(
		{
			getOpen: () => powerMenuStore.isOpen,
			setWindowVisible: (v) => {
				mounted = v;
			},
			getWindowVisible: () => mounted,
			setEntered: (v) => {
				entered = v;
			},
			setClosing: (v) => {
				exiting = v;
			},
			getClosing: () => exiting
		},
		{
			onEntered: () => {
				if (menuWindow) {
					announce(
						menuWindow,
						'Power menu opened. Use arrow keys or press L Lock, S Sleep, H Hibernate, E Log Out, R Reboot, P Shut Down.',
						'medium'
					);
				}
			}
		}
	);

	const AUTO_CONFIRM_ACTIONS = new Set<PowerActionId>(['poweroff', 'reboot', 'logout']);
	const AUTO_CONFIRM_SECONDS = 60;

	const activeInhibitors = $derived(
		armedAction ? powerMenuStore.getInhibitorsForAction(armedAction.id) : []
	);

	function stopCountdown(): void {
		if (countdownTimer !== null) {
			clearInterval(countdownTimer);
			countdownTimer = null;
		}
		countdownRemaining = 0;
	}

	function startCountdown(action: PowerActionDef): void {
		stopCountdown();
		if (!AUTO_CONFIRM_ACTIONS.has(action.id)) return;
		countdownRemaining = AUTO_CONFIRM_SECONDS;
		countdownTimer = setInterval(() => {
			if (!armedAction || armedAction.id !== action.id || !powerMenuStore.isOpen) {
				stopCountdown();
				return;
			}
			if (countdownRemaining <= 1) {
				stopCountdown();
				executeAction(action);
			} else {
				countdownRemaining -= 1;
			}
		}, 1000);
	}

	function cancelArmed(): void {
		stopCountdown();
		armedAction = null;
	}

	$effect(() => {
		const open = powerMenuStore.isOpen;
		if (!open) cancelArmed();
		modalTransition.syncOpen(open);
	});

	$effect(() => {
		return () => {
			stopCountdown();
			modalTransition.dispose();
		};
	});

	// Clear armed action if capability probe determines it is unsupported
	$effect(() => {
		if (armedAction && powerMenuStore.availability[armedAction.id] === false) {
			cancelArmed();
		}
	});

	// Announce power action errors to assistive technology as soon as they occur
	$effect(() => {
		const err = powerMenuStore.errorMessage;
		if (err && menuWindow) {
			announce(menuWindow, err, 'high');
		}
	});

	function closeAll(): void {
		cancelArmed();
		powerMenuStore.close();
	}

	function executeAction(action: PowerActionDef): void {
		if (isBusy) return;
		cancelArmed();
		announce(menuWindow, `Executing ${action.label}`, 'medium');
		void powerMenuStore.executeAction(action.id, ctx);
	}

	function handleTrigger(action: PowerActionDef): void {
		if (isBusy || powerMenuStore.availability[action.id] === false) return;
		powerMenuStore.clearError();
		if (!action.confirm || armedAction?.id === action.id) {
			executeAction(action);
			return;
		}
		armedAction = action;
		startCountdown(action);
		void powerMenuStore.refreshInhibitors();
		const autoConfirmNote = AUTO_CONFIRM_ACTIONS.has(action.id)
			? ` Auto-confirming in ${AUTO_CONFIRM_SECONDS} seconds.`
			: '';
		announce(
			menuWindow,
			`Confirm ${action.label}?${autoConfirmNote} Press Enter or activate ${action.label} again to proceed, or Escape to cancel.`,
			'high'
		);
	}

	function triggerById(id: PowerActionId): void {
		if (powerMenuStore.availability[id] === false) return;
		const found = ACTIONS.find((a) => a.id === id);
		if (found) handleTrigger(found);
	}

	const attachWindow = setup((win: any) => {
		menuWindow = win;
		const disposeTrans = modalTransition.attachWindow(win);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			if (menuWindow === win) menuWindow = null;
		};
	});
	const attachScrimA11y = setup((w: any) => applyA11yToWindow(w));
</script>

{#if mounted}
	<!-- Dim all secondary connected monitors with dismissible backdrop scrims -->
	{#each secondaryMonitors as entry (entry.key)}
		<window
			{@attach attachScrimA11y}
			class="shell-powermenu-window no-blur"
			namespace="shell-powermenu-scrim"
			layer="overlay"
			anchor="top bottom left right"
			exclusivity="ignore"
			keymode="none"
			monitor={entry.monitor}
			decorated={false}
		>
			<button
				class="pm-backdrop"
				class:entered
				class:exiting
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				aria-label="Close power menu"
				onclick={closeAll}
			/>
		</window>
	{/each}

	<window
		{@attach attachWindow}
		class={['shell-powermenu-window', { 'tablet-mode': isTablet }]}
		namespace="shell-powermenu"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={exiting ? 'none' : 'exclusive'}
		{monitor}
		decorated={false}
		{@attach shortcut('Escape', () => {
			if (armedAction) {
				cancelArmed();
				announce(menuWindow, 'Confirmation cancelled', 'low');
			} else {
				closeAll();
			}
		})}
		{@attach shortcut('Return', () => {
			if (armedAction) executeAction(armedAction);
		})}
		{@attach shortcut('l', () => triggerById('lock'))}
		{@attach shortcut('s', () => triggerById('suspend'))}
		{@attach shortcut('h', () => triggerById('hibernate'))}
		{@attach shortcut('e', () => triggerById('logout'))}
		{@attach shortcut('r', () => triggerById('reboot'))}
		{@attach shortcut('p', () => triggerById('poweroff'))}
	>
		<overlay hexpand vexpand>
			<button
				class="pm-backdrop"
				class:entered
				class:exiting
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				aria-label="Close power menu"
				onclick={closeAll}
			/>
			<box type="overlay" halign="center" valign="center">
				<box
					class="pm-dialog"
					class:entered
					class:exiting
					{@attach modalTransition.attachDialog}
					{@attach blurTarget('modal')}
					{@attach focusTrap({
						onEscape: () => {
							if (armedAction) cancelArmed();
							else closeAll();
						}
					})}
					orientation="vertical"
					spacing={8}
					accessible-role="dialog"
					aria-label="Power menu"
				>
					<box
						{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
						spacing={6}
						homogeneous
						accessible-role="toolbar"
						aria-label="Power actions"
					>
						{#each visibleActions as action (action.id)}
							{@const isArmed = armedAction?.id === action.id}
							<button
								class="pm-card"
								class:danger={action.danger}
								class:armed={isArmed}
								width-request={isTablet ? 78 : 70}
								height-request={isTablet ? 74 : 68}
								focusable
								disabled={isBusy}
								aria-pressed={isArmed}
								aria-label={`${action.label}, shortcut ${action.key}${isArmed ? ', armed for confirmation' : ''}`}
								tooltip={`${action.label} (${action.key})`}
								onclick={() => handleTrigger(action)}
							>
								<box orientation="vertical" spacing={4} halign="center" valign="center">
									<MatIcon
										name={action.icon}
										size={21}
										class={isArmed ? '' : action.danger ? 'shell-danger-icon' : 'shell-primary-icon'}
									/>
									<label class="pm-card-label">{action.label}</label>
									<label class="pm-card-key">{action.key}</label>
								</box>
							</button>
						{/each}
					</box>

					{#if powerMenuStore.errorMessage}
						<centerbox class="pm-confirm-bar danger" accessible-role="alert">
							<box type="start" spacing={6} valign="center">
								<MatIcon name="error" size={15} class="shell-danger-icon" />
								<label class="pm-confirm-text" xalign={0} wrap max-width-chars={38}>
									{powerMenuStore.errorMessage}
								</label>
							</box>
							<button
								type="end"
								class="pm-confirm-cancel"
								focusable
								aria-label="Dismiss power error"
								onclick={() => powerMenuStore.clearError()}
							>
								<label>Dismiss</label>
							</button>
						</centerbox>
					{/if}

					{#if armedAction}
						{#if activeInhibitors.length > 0}
							<box
								class="pm-inhibitor-banner"
								orientation="vertical"
								spacing={3}
								accessible-role="alert"
							>
								{#each activeInhibitors.slice(0, 3) as inh, idx (`${inh.who}-${idx}`)}
									<box spacing={6} valign="center">
										<MatIcon name="warning" size={14} class="shell-warn-icon" />
										<label class="pm-inhibitor-text" xalign={0} wrap max-width-chars={44}>
											{inh.who} is preventing {armedAction.id === 'suspend' || armedAction.id === 'hibernate' ? 'sleep' : 'shutdown'}: {inh.why}
										</label>
									</box>
								{/each}
							</box>
						{/if}

						<centerbox
							class="pm-confirm-bar"
							class:danger={armedAction.danger}
							accessible-role="alert"
						>
							<box type="start" spacing={6} valign="center">
								<MatIcon name={armedAction.icon} size={15} />
								<label class="pm-confirm-text shell-num">
									{countdownRemaining > 0
										? `${armedAction.label} in ${countdownRemaining}s…`
										: `${armedAction.label} now?`}
								</label>
							</box>
							<box type="end" spacing={6} valign="center">
								<button
									class="pm-confirm-cancel"
									focusable
									disabled={isBusy}
									aria-label="Cancel power action"
									onclick={cancelArmed}
								>
									<label>Cancel</label>
								</button>
								<button
									class="pm-confirm-go"
									class:danger={armedAction.danger}
									focusable
									disabled={isBusy}
									aria-label={`Confirm ${armedAction.label}`}
									onclick={() => armedAction && executeAction(armedAction)}
								>
									<label class="shell-num">
										{isBusy
											? 'Working…'
											: countdownRemaining > 0
												? `${armedAction.label} (${countdownRemaining}s)`
												: armedAction.label}
									</label>
								</button>
							</box>
						</centerbox>
					{/if}
				</box>
			</box>
		</overlay>
	</window>
{/if}
