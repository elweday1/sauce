<script lang="ts">
	import { blurTarget, execAsync, shortcut } from 'svelte-gjs';
	import { focusTrap, rovingTabIndex } from 'svelte-gjs/gestures';
	import { MatIcon } from '../shell/index.js';
	import { control } from '../services/control.svelte.ts';
	import { lockService } from '../services/lock.svelte.ts';
	import { powerMenu } from '../services/powermenu.svelte.ts';

	let { monitor }: { monitor: any } = $props();

	type PowerActionId = 'lock' | 'suspend' | 'hibernate' | 'logout' | 'reboot' | 'poweroff';

	interface PowerActionDef {
		id: PowerActionId;
		label: string;
		icon: string;
		key: string;
		confirm: boolean;
		danger?: boolean;
	}

	const ACTIONS: PowerActionDef[] = [
		{ id: 'lock', label: 'Lock', icon: 'lock', key: 'L', confirm: false },
		{ id: 'suspend', label: 'Sleep', icon: 'bedtime', key: 'S', confirm: true },
		{ id: 'hibernate', label: 'Hibernate', icon: 'ac_unit', key: 'H', confirm: true },
		{ id: 'logout', label: 'Log Out', icon: 'logout', key: 'E', confirm: true },
		{ id: 'reboot', label: 'Reboot', icon: 'restart_alt', key: 'R', confirm: true },
		{ id: 'poweroff', label: 'Shut Down', icon: 'power_settings_new', key: 'P', confirm: true, danger: true }
	];

	let armedAction = $state<PowerActionDef | null>(null);
	const c = $derived(control.current);

	function closeAll() {
		armedAction = null;
		powerMenu.close();
	}

	function executeAction(action: PowerActionDef) {
		closeAll();
		switch (action.id) {
			case 'lock':
				lockService.lock();
				break;
			case 'suspend':
				execAsync(['systemctl', 'suspend']).catch(() => {});
				break;
			case 'hibernate':
				execAsync(['systemctl', 'hibernate']).catch(() => {});
				break;
			case 'logout':
				execAsync(['niri', 'msg', 'action', 'quit', '--skip-confirmation']).catch(() => {
					execAsync(['loginctl', 'terminate-user', c.username]).catch(() => {});
				});
				break;
			case 'reboot':
				execAsync(['systemctl', 'reboot']).catch(() => {});
				break;
			case 'poweroff':
				execAsync(['systemctl', 'poweroff']).catch(() => {});
				break;
		}
	}

	function handleTrigger(action: PowerActionDef) {
		if (!action.confirm || armedAction?.id === action.id) {
			executeAction(action);
			return;
		}
		armedAction = action;
	}

	function triggerById(id: PowerActionId) {
		const found = ACTIONS.find((a) => a.id === id);
		if (found) handleTrigger(found);
	}
</script>

{#if powerMenu.isOpen}
	<window
		class="dms-powermenu-window"
		namespace="shell-powermenu"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="exclusive"
		{monitor}
		decorated={false}
		{@attach shortcut('Escape', () => {
			if (armedAction) armedAction = null;
			else closeAll();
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
			<button class="pm-backdrop" hexpand vexpand halign="fill" valign="fill" onclick={closeAll} />
			<box type="overlay" halign="center" valign="center">
				<box
					class="pm-dialog"
					{@attach blurTarget(20)}
					{@attach focusTrap({
						onEscape: () => {
							if (armedAction) armedAction = null;
							else closeAll();
						}
					})}
					orientation="vertical"
					spacing={8}
				>
					<!-- Compact single-row floating glass power dock -->
					<box
						{@attach rovingTabIndex({ orientation: 'horizontal' })}
						spacing={6}
						homogeneous
					>
						{#each ACTIONS as action (action.id)}
							{@const isArmed = armedAction?.id === action.id}
							<button
								class="pm-card"
								class:danger={action.danger}
								class:armed={isArmed}
								width-request={68}
								height-request={64}
								tooltip="{action.label} ({action.key})"
								onclick={() => handleTrigger(action)}
							>
								<box orientation="vertical" spacing={5} halign="center" valign="center">
									<MatIcon
										name={action.icon}
										size={21}
										class={isArmed ? '' : action.danger ? 'dms-danger-icon' : 'dms-primary-icon'}
									/>
									<label class="pm-card-label">{action.label}</label>
								</box>
							</button>
						{/each}
					</box>

					<!-- Slim inline confirmation bar (only shown when armed) -->
					{#if armedAction}
						<centerbox class="pm-confirm-bar" class:danger={armedAction.danger}>
							<box type="start" spacing={6} valign="center">
								<MatIcon name={armedAction.icon} size={15} />
								<label class="pm-confirm-text">{armedAction.label} now?</label>
							</box>
							<box type="end" spacing={6} valign="center">
								<button class="pm-confirm-cancel" onclick={() => (armedAction = null)}>
									<label>Cancel</label>
								</button>
								<button
									class="pm-confirm-go"
									class:danger={armedAction.danger}
									onclick={() => armedAction && executeAction(armedAction)}
								>
									<label>{armedAction.label}</label>
								</button>
							</box>
						</centerbox>
					{/if}
				</box>
			</box>
		</overlay>
	</window>
{/if}
