<script lang="ts">
	/**
	 * Hosted Greeter Widgets (`src/modules/greeter/GreeterWidgets.svelte`).
	 *
	 * Mounted inside `lock`'s unified widget host slots so the entire login
	 * column (Avatar → Name → Password Capsule → Compositor Selector) lives
	 * together cleanly with zero top-left clutter:
	 * - `identity`: account-switch indicator (only when multiple users or manual mode)
	 * - `before-capsule`: manual username glass capsule
	 * - `below-capsule`: sleek centered Compositor/Session pill right under the password input
	 * - `after-auth`: anchored frosted Session Chooser / Account Switcher card floating above the dock
	 */
	import { focusOnMount } from '#ui/a11y';
	import { getGI, setup, SignalScope } from '#ui/surface';
	import { liquidGlassBackdrop } from '#ui/theme';
	import { MatIcon, type AuthScreenGlassContext, type LockWidgetSlot } from '#ui';
	import type { GreeterController } from './greeter-controller.svelte.ts';

	let {
		slot,
		controller,
		glass
	}: {
		slot: LockWidgetSlot;
		controller: GreeterController;
		glass: AuthScreenGlassContext;
	} = $props();

	let usernameFocused = $state(false);

	const attachUserEntry = setup((widget: any) => controller.attachUsernameEntry(widget));

	function attachHint(getLabel: () => string) {
		return setup((widget: any) => {
			const Gtk = getGI('Gtk', '4.0');
			if (!Gtk || !glass.setHint) return;
			const scope = new SignalScope();
			const controllers: any[] = [];
			let hovered = false;
			let focused = false;
			const sync = () => glass.setHint?.('auth', hovered || focused ? getLabel() : '');
			if (Gtk.EventControllerMotion) {
				const motion = new Gtk.EventControllerMotion();
				scope.connect(motion, 'enter', () => {
					hovered = true;
					sync();
				});
				scope.connect(motion, 'leave', () => {
					hovered = false;
					sync();
				});
				widget.add_controller?.(motion);
				controllers.push(motion);
			}
			if (Gtk.EventControllerFocus) {
				const focusCtrl = new Gtk.EventControllerFocus();
				scope.connect(focusCtrl, 'enter', () => {
					focused = true;
					sync();
				});
				scope.connect(focusCtrl, 'leave', () => {
					focused = false;
					sync();
				});
				widget.add_controller?.(focusCtrl);
				controllers.push(focusCtrl);
			}
			return () => {
				if (hovered || focused) glass.setHint?.('auth', '');
				scope.dispose();
				for (const c of controllers) {
					try {
						widget.remove_controller?.(c);
					} catch {
						// ignore
					}
				}
			};
		});
	}
</script>

{#if slot === 'identity'}
	{#if controller.manualUserMode || controller.users.length > 1}
		<MatIcon
			name={controller.manualUserMode ? 'close' : 'unfold_more'}
			size={13}
			class="lock-identity-hint"
		/>
	{/if}
{:else if slot === 'before-capsule'}
	{#if controller.manualUserMode}
		<overlay
			class="lock-auth-glass lock-glass-host lock-glass-pill"
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
			{@attach liquidGlassBackdrop({
				getStage: () => glass.stage,
				getTexture: () => glass.texture,
				radius: 999,
				surface: 'modal',
				getState: () =>
					controller.errorMessage && !controller.manualUsername.trim()
						? 'error'
						: usernameFocused
							? 'focused'
							: 'idle'
			})}
		>
			<box
				type="overlay"
				class="lock-auth-capsule"
				class:has-error={Boolean(controller.errorMessage) && !controller.manualUsername.trim()}
				width-request={296}
				spacing={6}
				halign="center"
				valign="center"
			>
				<box class="lock-input-lead" valign="center" can-target={false}>
					<MatIcon name="person" size={15} class="lock-input-icon" />
				</box>
				<entry
					{@attach attachUserEntry}
					{@attach focusOnMount(50)}
					hexpand
					class="lock-entry"
					sensitive={!controller.authenticating && !controller.awaitingSecondFactor}
					placeholder-text="Username"
					aria-label="Username"
					text={controller.manualUsername}
					onfocus={() => {
						usernameFocused = true;
						if (controller.inputMode?.tabletMode) {
							void controller.inputMode.showOsk?.()?.catch(() => {});
						}
					}}
					onblur={() => {
						usernameFocused = false;
					}}
					oninput={(val: string) => {
						const next = val ?? '';
						if (next.length > 0 && controller.errorMessage) controller.clearError();
						controller.manualUsername = next;
					}}
					onactivate={() => controller.focusPasswordEntry()}
				/>
			</box>
		</overlay>
	{/if}
{:else if slot === 'below-capsule'}
	{#if controller.sessions.length > 0}
		<overlay
			class="lock-glass-host lock-session-accordion"
			class:open={controller.sessionPickerOpen}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="start"
			{@attach liquidGlassBackdrop({
				getStage: () => glass.stage,
				getTexture: () => glass.texture,
				radius: 16,
				surface: 'pill',
				getState: () => (controller.sessionPickerOpen ? 'focused' : 'idle')
			})}
		>
			<box
				type="overlay"
				class="lock-session-accordion-inner"
				orientation="vertical"
				spacing={0}
				halign="center"
			>
				<button
					class="lock-session-chip"
					class:active={controller.sessionPickerOpen}
					sensitive={!controller.authenticating}
					focusable
					aria-expanded={controller.sessionPickerOpen}
					aria-label={`Desktop session ${controller.activeSession.name}. Activate to change`}
					tooltip={`Session: ${controller.activeSession.name}`}
					{@attach attachHint(() =>
						controller.sessions.length > 1
							? `Compositor: ${controller.activeSession.name} (click to switch)`
							: `Compositor: ${controller.activeSession.name}`
					)}
					onclick={() => {
						controller.a11yOpen = false;
						controller.userPickerOpen = false;
						if (controller.sessions.length > 1) {
							controller.sessionPickerOpen = !controller.sessionPickerOpen;
						}
					}}
				>
					<box spacing={7} valign="center" halign="center">
						<MatIcon name="desktop_windows" size={13} class="lock-session-chip-icon" />
						<label class="lock-session-chip-label">{controller.activeSession.name}</label>
						{#if controller.sessions.length > 1}
							<MatIcon
								name={controller.sessionPickerOpen ? 'keyboard_arrow_up' : 'keyboard_arrow_down'}
								size={14}
								class="lock-session-chip-chevron"
							/>
						{/if}
					</box>
				</button>

				{#if controller.sessions.length > 1}
					<revealer
						reveal-child={controller.sessionPickerOpen}
						transition-type="slide-down"
						transition-duration={240}
					>
						<box
							class="lock-session-drawer"
							orientation="vertical"
							spacing={2}
							accessible-role="menu"
							aria-label="Select desktop session"
						>
							<box class="lock-session-divider" hexpand />
							{#each controller.sessions as s, idx (s.id)}
								<button
									class="lock-session-option"
									class:selected={idx === controller.selectedSessionIdx}
									focusable={controller.sessionPickerOpen}
									role="menuitemradio"
									aria-checked={idx === controller.selectedSessionIdx}
									aria-label={`${s.name}${s.isWayland ? '' : ' (X11)'}`}
									onclick={() => controller.selectSession(idx)}
								>
									<box hexpand spacing={8} valign="center">
										<MatIcon
											name={s.isWayland ? 'desktop_windows' : 'window'}
											size={14}
											class={idx === controller.selectedSessionIdx
												? 'lock-picker-icon-active'
												: 'lock-picker-icon'}
										/>
										<label hexpand xalign={0} ellipsize="end" class="lock-session-option-label">
											{s.name}
										</label>
										{#if !s.isWayland}
											<label class="lock-picker-badge">X11</label>
										{/if}
										{#if idx === controller.selectedSessionIdx}
											<MatIcon name="check" size={13} class="lock-picker-check" />
										{/if}
									</box>
								</button>
							{/each}
						</box>
					</revealer>
				{/if}
			</box>
		</overlay>
	{/if}
{:else if slot === 'after-auth'}
	{#if controller.userPickerOpen && controller.users.length > 0}
		<overlay
			class="lock-picker-card lock-glass-host"
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
			{@attach liquidGlassBackdrop({
				getStage: () => glass.stage,
				getTexture: () => glass.texture,
				radius: 18,
				surface: 'modal'
			})}
		>
			<box
				type="overlay"
				class="lock-picker-inner"
				orientation="vertical"
				spacing={2}
				width-request={260}
				accessible-role="menu"
				aria-label="Select user"
			>
				<label xalign={0} class="lock-picker-title">ACCOUNT</label>
				{#each controller.users as u, idx (u.username)}
					<button
						class="lock-picker-row"
						class:selected={!controller.manualUserMode && idx === controller.selectedUserIdx}
						focusable
						role="menuitemradio"
						aria-checked={!controller.manualUserMode && idx === controller.selectedUserIdx}
						aria-label={u.displayName}
						onclick={() => controller.selectUser(idx)}
					>
						<box hexpand spacing={9} valign="center">
							<MatIcon
								name="person"
								size={15}
								class={!controller.manualUserMode && idx === controller.selectedUserIdx
									? 'lock-picker-icon-active'
									: 'lock-picker-icon'}
							/>
							<label hexpand xalign={0} ellipsize="end" class="lock-picker-label">
								{u.displayName}
							</label>
							<label class="lock-pill-sub">@{u.username}</label>
							{#if !controller.manualUserMode && idx === controller.selectedUserIdx}
								<MatIcon name="check" size={14} class="lock-picker-check" />
							{/if}
						</box>
					</button>
				{/each}
				<button
					class="lock-picker-row"
					class:selected={controller.manualUserMode}
					focusable
					accessible-role="menu-item"
					aria-label="Other user"
					onclick={() => {
						controller.userPickerOpen = false;
						controller.toggleManualUser(true);
					}}
				>
					<box hexpand spacing={9} valign="center">
						<MatIcon
							name="person_add"
							size={15}
							class={controller.manualUserMode ? 'lock-picker-icon-active' : 'lock-picker-icon'}
						/>
						<label hexpand xalign={0} class="lock-picker-label">Other user…</label>
					</box>
				</button>
			</box>
		</overlay>
	{:else if controller.awaitingSecondFactor}
		<overlay
			class="lock-glass-host lock-glass-pill"
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
			{@attach liquidGlassBackdrop({
				getStage: () => glass.stage,
				getTexture: () => glass.texture,
				radius: 999,
				surface: 'pill'
			})}
		>
			<button
				type="overlay"
				class="lock-pill lock-kbd-btn"
				focusable
				aria-label="Cancel multi-step sign in"
				tooltip="Cancel sign in"
				{@attach attachHint(() => 'Cancel sign in')}
				onclick={() => void controller.cancelPendingSession()}
			>
				<label class="lock-pill-text">Cancel</label>
			</button>
		</overlay>
	{/if}
{/if}
