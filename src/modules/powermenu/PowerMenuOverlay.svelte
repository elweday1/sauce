<script lang="ts">
	/**
	 * Power Menu Overlay (`src/modules/powermenu/PowerMenuOverlay.svelte`).
	 *
	 * - Zero backdrop dimming (transparent click-outside dismiss).
	 * - Hold-to-fill UX confirmation with pure-GPU `Gsk` liquid-wave shader animation
	 *   (hold mouse button or hold shortcut key `L/S/H/E/R/P` until filled to execute).
	 * - Simple inline shortcut labels (`Reboot (R)`, `Shut Down (P)`, etc.).
	 */
	import { untrack } from 'svelte';
	import { announce, focusTrap, rovingTabIndex } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import { createModalTransition, getA11yStore, MatIcon } from '#ui';
	import { createHoldFill, type HoldFillController, type HoldFillTone } from './hold-fill.ts';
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
		readonly tone: HoldFillTone;
		readonly durationMs: number;
		readonly danger?: boolean;
	}

	const ACTIONS: readonly PowerActionDef[] = [
		{ id: 'lock', label: 'Lock', icon: 'lock', key: 'L', tone: 'neutral', durationMs: 550 },
		{ id: 'suspend', label: 'Sleep', icon: 'bedtime', key: 'S', tone: 'neutral', durationMs: 650 },
		{ id: 'hibernate', label: 'Hibernate', icon: 'ac_unit', key: 'H', tone: 'neutral', durationMs: 650 },
		{ id: 'logout', label: 'Log Out', icon: 'logout', key: 'E', tone: 'warn', durationMs: 700 },
		{ id: 'reboot', label: 'Reboot', icon: 'restart_alt', key: 'R', tone: 'warn', durationMs: 700 },
		{
			id: 'poweroff',
			label: 'Shut Down',
			icon: 'power_settings_new',
			key: 'P',
			tone: 'danger',
			durationMs: 750,
			danger: true
		}
	];

	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const visibleActions = $derived(
		ACTIONS.filter((action) => powerMenuStore.availability[action.id] !== false)
	);
	const isBusy = $derived(powerMenuStore.busyAction !== null);

	let holdingId = $state<PowerActionId | null>(null);
	let focusedActionId = $state<PowerActionId | null>(null);
	let menuWindow: any = null;
	const fillControllers = new Map<PowerActionId, HoldFillController>();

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
			enterDurationMs: 185,
			exitDurationMs: 175,
			spring: true,
			onEntered: () => {
				if (menuWindow) {
					const summary = visibleActions.map((a) => `${a.key} ${a.label}`).join(', ');
					announce(menuWindow, `Power menu opened. Hold ${summary}.`, 'medium');
				}
			}
		}
	);

	function resetAllHolds(): void {
		holdingId = null;
		for (const ctrl of fillControllers.values()) {
			ctrl.reset();
		}
	}

	function startHold(id: PowerActionId): void {
		if (isBusy || !powerMenuStore.isOpen || powerMenuStore.availability[id] === false) return;
		if (holdingId === id) return; // ignore key-repeat
		const ctrl = fillControllers.get(id);
		if (!ctrl) return;
		if (holdingId !== null && holdingId !== id) {
			fillControllers.get(holdingId)?.cancelHold();
		}
		powerMenuStore.clearError();
		holdingId = id;
		ctrl.startHold();
	}

	function cancelHold(id?: PowerActionId): void {
		if (id !== undefined) {
			fillControllers.get(id)?.cancelHold();
			if (holdingId === id) holdingId = null;
		} else if (holdingId !== null) {
			fillControllers.get(holdingId)?.cancelHold();
			holdingId = null;
		}
	}

	function executeAction(action: PowerActionDef): void {
		if (isBusy) return;
		holdingId = null;
		announce(menuWindow, `Executing ${action.label}`, 'medium');
		void powerMenuStore.executeAction(action.id, ctx).finally(() => {
			if (powerMenuStore.isOpen) {
				fillControllers.get(action.id)?.reset();
			}
		});
	}

	function closeAll(): void {
		focusedActionId = null;
		resetAllHolds();
		powerMenuStore.close();
	}

	$effect(() => {
		const open = powerMenuStore.isOpen;
		untrack(() => {
			if (!open) {
				focusedActionId = null;
				resetAllHolds();
			}
			modalTransition.syncOpen(open);
		});
	});

	$effect(() => {
		return () => {
			resetAllHolds();
			modalTransition.dispose();
		};
	});

	// Announce power action errors to assistive technology as soon as they occur
	$effect(() => {
		const err = powerMenuStore.errorMessage;
		if (err && menuWindow) {
			announce(menuWindow, err, 'high');
		}
	});

	function keyToActionId(key: string): PowerActionId | null {
		switch (key.toLowerCase()) {
			case 'l':
				return 'lock';
			case 's':
				return 'suspend';
			case 'h':
				return 'hibernate';
			case 'e':
				return 'logout';
			case 'r':
				return 'reboot';
			case 'p':
				return 'poweroff';
			default:
				return null;
		}
	}

	function handleWindowKeyDown(ev: {
		key: string;
		repeat?: boolean;
		ctrlKey?: boolean;
		altKey?: boolean;
		metaKey?: boolean;
	}): boolean {
		if (!powerMenuStore.isOpen) return false;
		if (ev.ctrlKey || ev.altKey || ev.metaKey) return false;

		if (ev.key === 'Escape') {
			closeAll();
			return true;
		}
		const directId = keyToActionId(ev.key);
		if (directId) {
			if (!ev.repeat) startHold(directId);
			return true;
		}
		if ((ev.key === 'Enter' || ev.key === ' ') && focusedActionId) {
			if (!ev.repeat) startHold(focusedActionId);
			return true;
		}
		return false;
	}

	function handleWindowKeyUp(ev: { key: string }): void {
		const directId = keyToActionId(ev.key);
		if (directId) {
			cancelHold(directId);
			return;
		}
		if (ev.key === 'Enter' || ev.key === ' ') {
			cancelHold();
		}
	}

	const attachWindow = setup((win: any) => {
		menuWindow = win;
		const disposeTrans = modalTransition.attachWindow(win);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			if (menuWindow === win) menuWindow = null;
		};
	});

	function attachHoldShader(action: PowerActionDef) {
		return setup((area: any) => {
			const ctrl = createHoldFill({
				tone: action.tone,
				durationMs: action.durationMs,
				radius: 14,
				onComplete: () => executeAction(action)
			});
			fillControllers.set(action.id, ctrl);
			const unbind = ctrl.bindWidget(area);
			return () => {
				unbind();
				ctrl.dispose();
				if (fillControllers.get(action.id) === ctrl) fillControllers.delete(action.id);
			};
		});
	}
</script>

{#if mounted}
	<window
		{@attach attachWindow}
		class={['shell-powermenu-window', { 'tablet-mode': isTablet }]}
		namespace="shell-powermenu"
		layer="overlay"
		anchor={['top', 'bottom', 'left', 'right']}
		exclusivity="ignore"
		keymode={powerMenuStore.isOpen && !exiting ? 'exclusive' : 'none'}
		{monitor}
		visible={true}
		decorated={false}
		onkeydowncapture={handleWindowKeyDown}
		onkeyupcapture={handleWindowKeyUp}
	>
		<overlay hexpand vexpand>
			<button
				class="pm-dismiss-layer"
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				focusable={false}
				aria-label="Close power menu"
				onclick={closeAll}
			/>
			<fixed type="overlay" overflow="visible" halign="center" valign="center" {@attach modalTransition.attachStage}>
				<box
					class="shell-surface-popover pm-dialog"
					class:entered
					class:exiting
					{@attach modalTransition.attachDialog}
					{@attach blurTarget('modal')}
					{@attach focusTrap({ onEscape: closeAll })}
					orientation="vertical"
					spacing={12}
					accessible-role="dialog"
					aria-label="Power menu"
				>
					<centerbox class="pm-header">
						<box type="start" spacing={8} valign="center">
							<label class="pm-title">Power</label>
							<label class="pm-subtitle">Hold button or shortcut</label>
						</box>
						<box type="end" spacing={6} valign="center">
							<button
								class="pm-close-btn"
								width-request={26}
								height-request={26}
								focusable
								aria-label="Close power menu"
								tooltip="Close (Esc)"
								onclick={closeAll}
							>
								<MatIcon name="close" size={15} />
							</button>
						</box>
					</centerbox>

					<box
						class="pm-grid"
						{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
						spacing={8}
						homogeneous
						accessible-role="toolbar"
						aria-label="Power actions"
					>
						{#each visibleActions as action (action.id)}
							{@const isHolding = holdingId === action.id}
							<button
								class="pm-card"
								class:warn={action.tone === 'warn'}
								class:danger={action.danger}
								class:holding={isHolding}
								width-request={isTablet ? 118 : 108}
								height-request={isTablet ? 98 : 88}
								focusable
								disabled={isBusy}
								aria-label={`${action.label} (${action.key}), hold to execute`}
								tooltip={`Hold to ${action.label.toLowerCase()} (${action.key})`}
								onfocus={() => (focusedActionId = action.id)}
								onblur={() => {
									if (focusedActionId === action.id) focusedActionId = null;
									cancelHold(action.id);
								}}
								onpointerdowncapture={(ev: { button?: number }) => {
									if (ev.button === 0) startHold(action.id);
								}}
								onpointerupcapture={() => cancelHold(action.id)}
								onpointerup={() => cancelHold(action.id)}
								onpointercancel={() => cancelHold(action.id)}
								onpointerleave={() => cancelHold(action.id)}
							>
								<overlay hexpand vexpand>
									<drawingarea
										{@attach attachHoldShader(action)}
										hexpand
										vexpand
										halign="fill"
										valign="fill"
										can-target={false}
										focusable={false}
									/>
									<box
										type="overlay"
										class="pm-card-content"
										orientation="vertical"
										spacing={8}
										halign="center"
										valign="center"
									>
										<box
											class="pm-icon-well"
											class:warn={action.tone === 'warn'}
											class:danger={action.danger}
											class:holding={isHolding}
											width-request={40}
											height-request={40}
											halign="center"
											valign="center"
										>
											<box hexpand vexpand halign="center" valign="center">
												<MatIcon
													name={action.icon}
													size={20}
													class={isHolding
														? 'pm-icon-holding'
														: action.danger
															? 'shell-danger-icon'
															: action.tone === 'warn'
																? 'shell-warn-icon'
																: 'shell-primary-icon'}
												/>
											</box>
										</box>
										<label class="pm-card-label" halign="center">
											{action.label} ({action.key})
										</label>
									</box>
								</overlay>
							</button>
						{/each}
					</box>

					{#if powerMenuStore.errorMessage}
						<centerbox class="pm-error-bar" accessible-role="alert">
							<box type="start" spacing={8} valign="center">
								<MatIcon name="error" size={15} class="shell-danger-icon" />
								<label class="pm-error-text" xalign={0} wrap max-width-chars={52}>
									{powerMenuStore.errorMessage}
								</label>
							</box>
							<button
								type="end"
								class="pm-error-dismiss"
								focusable
								aria-label="Dismiss power error"
								onclick={() => powerMenuStore.clearError()}
							>
								<label>Dismiss</label>
							</button>
						</centerbox>
					{/if}
				</box>
			</fixed>
		</overlay>
	</window>
{/if}
