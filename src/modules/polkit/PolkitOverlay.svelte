<script lang="ts">
	/**
	 * Accessible Polkit Authentication Dialog (`src/modules/polkit/PolkitOverlay.svelte`).
	 *
	 * - `focusTrap`, `accessible-role="alert-dialog"`, `announce()` on open, errors, info, and CapsLock.
	 * - Displays requesting program/command & `details` (`a{ss}`) transparently.
	 * - Multi-identity admin user picker when multiple `unix-user` identities are authorized.
	 * - Supports multi-prompt PAM (`PAM_PROMPT_ECHO_OFF` with `PasswordShapes` + `PAM_PROMPT_ECHO_ON`).
	 * - Built-in OSK toggle (auto-summons in tablet mode!) + `.tablet-mode` window class.
	 * - Defers cleanly while session is locked.
	 */
	import {
		announce,
		blurTarget,
		focusOnMount,
		focusTrap,
		getGI,
		MonitorQuery,
		ref,
		setup,
		shortcut
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import {
		applyA11yToWindow,
		ContextMenu,
		createModalTransition,
		MatIcon,
		PasswordShapes,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { polkitAgent } from './polkit-agent.svelte.ts';

	let {
		ctx,
		monitor = null
	}: {
		ctx?: ModuleContext;
		monitor?: any;
	} = $props();

	const monitorQuery = new MonitorQuery();
	const allMonitors = $derived(monitorQuery.current);
	const activeMonitorObj = $derived(monitor ?? allMonitors[0]?.monitor ?? null);
	const secondaryMonitors = $derived.by(() => {
		if (allMonitors.length <= 1) return [];
		const active = activeMonitorObj;
		let activeConn = '';
		try {
			activeConn = String(active?.get_connector?.() ?? '').trim();
		} catch {
			activeConn = '';
		}
		return allMonitors.filter((snap) => {
			if (!active) return false;
			if (snap.monitor === active) return false;
			if (activeConn && snap.connector && snap.connector === activeConn) return false;
			return true;
		});
	});

	const inputMode = $derived(polkitAgent.getInputMode(ctx));
	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const showOskBtn = $derived(
		Boolean(inputMode && (inputMode.oskAvailable || inputMode.tabletMode || inputMode.hasTouch))
	);

	const liveReq = $derived(polkitAgent.visiblePrompt);
	let cachedReq = $state(polkitAgent.visiblePrompt);
	const req = $derived(liveReq ?? cachedReq);
	const identity = $derived(polkitAgent.activeIdentity);

	let mounted = $state(false);
	let entered = $state(false);
	let exiting = $state(false);

	const modalTransition = createModalTransition(
		{
			getOpen: () => Boolean(liveReq),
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
			onHidden: () => {
				cachedReq = null;
			}
		}
	);

	$effect(() => {
		if (liveReq) {
			cachedReq = liveReq;
		}
		modalTransition.syncOpen(Boolean(liveReq));
	});

	$effect(() => {
		return () => modalTransition.dispose();
	});

	let response = $state('');
	let showSecret = $state(false);
	let showAllDetails = $state(false);
	let capsLockOn = $state(false);
	let entryWidget: any = null;
	let dialogWindow: any = null;
	let identityMenu: ContextMenuApi | null = null;
	let lastAnnouncedSeq = 0;

	const identityMenuItems = $derived<ContextMenuItem[]>(
		(req?.identities ?? []).map((id, idx) => ({
			id: `${id.uid}-${id.username}`,
			label: id.displayName,
			subtitle: `@${id.username}`,
			icon: 'admin_panel_settings',
			checked: idx === polkitAgent.selectedIdentityIdx,
			action: () => {
				response = '';
				polkitAgent.selectIdentity(idx);
				try {
					entryWidget?.set_text?.('');
					entryWidget?.grab_focus?.();
				} catch {
					// ignore
				}
			}
		}))
	);

	function refreshCapsLock(announceChange = false): void {
		try {
			const Gdk = getGI('Gdk', '4.0');
			const kbd = Gdk?.Display?.get_default?.()?.get_default_seat?.()?.get_keyboard?.();
			if (kbd && typeof kbd.get_caps_lock_state === 'function') {
				const next = Boolean(kbd.get_caps_lock_state());
				if (announceChange && next !== capsLockOn && dialogWindow) {
					announce(dialogWindow, next ? 'Caps Lock is on' : 'Caps Lock is off', 'high');
				}
				capsLockOn = next;
			}
		} catch {
			// ignore
		}
	}

	async function handleSubmit(): Promise<void> {
		const live = entryWidget?.get_text?.();
		const text = typeof live === 'string' && live.length > 0 ? live : response;
		const res = await polkitAgent.submit(text);
		response = '';
		if (!res.ok && entryWidget) {
			try {
				entryWidget.set_text?.('');
				entryWidget.grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	function handleCancel(): void {
		response = '';
		showSecret = false;
		showAllDetails = false;
		polkitAgent.cancel();
	}

	function toggleOsk(): void {
		if (!inputMode) return;
		const willShow = !inputMode.oskVisible;
		void inputMode.toggleOsk?.()?.catch(() => {});
		announce(dialogWindow, `On-screen keyboard ${willShow ? 'shown' : 'hidden'}`, 'medium');
	}

	const attachWindow = setup((win: any) => {
		dialogWindow = win;
		const disposeTrans = modalTransition.attachWindow(win);
		refreshCapsLock(false);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			if (dialogWindow === win) dialogWindow = null;
		};
	});
	const attachScrimA11y = setup((w: any) => applyA11yToWindow(w));
	const attachEscape = shortcut('Escape', handleCancel);
	const attachFocusTrap = focusTrap({
		autoFocus: false,
		active: () => Boolean(liveReq),
		onEscape: handleCancel
	});

	$effect(() => {
		const seq = polkitAgent.announcementSeq;
		const msg = polkitAgent.lastAnnouncement;
		if (seq !== lastAnnouncedSeq && dialogWindow && msg.text) {
			lastAnnouncedSeq = seq;
			announce(dialogWindow, msg.text, msg.priority);
		}
	});
</script>

{#if mounted && req}
	<!-- Secondary Monitor Backdrop Scrims (dim all connected monitors while active) -->
	{#each secondaryMonitors as mon (mon.edidKey || mon.connector)}
		<window
			{@attach attachScrimA11y}
			class={['shell-polkit-window', 'no-blur', { 'tablet-mode': isTablet }]}
			namespace="shell-polkit"
			layer="overlay"
			anchor="top bottom left right"
			exclusivity="ignore"
			keymode="none"
			monitor={mon.monitor}
			decorated={false}
			accessible-role="presentation"
		>
			<button
				class="pm-backdrop"
				class:entered
				class:exiting
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				focusable={false}
				aria-label="Cancel authentication"
				onclick={handleCancel}
			/>
		</window>
	{/each}

	<window
		{@attach attachWindow}
		{@attach attachEscape}
		class={['shell-polkit-window', { 'tablet-mode': isTablet }]}
		namespace="shell-polkit"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={exiting ? 'none' : 'exclusive'}
		monitor={activeMonitorObj}
		decorated={false}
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
				focusable={false}
				aria-label="Cancel authentication"
				onclick={handleCancel}
			/>
			<box type="overlay" halign="center" valign="center">
				<box
					class="pk-compact-dialog"
					class:entered
					class:exiting
					{@attach modalTransition.attachDialog}
					{@attach blurTarget('modal')}
					{@attach attachFocusTrap}
					orientation="vertical"
					spacing={10}
					width-request={368}
					accessible-role="alert-dialog"
					aria-label={`Authentication required. ${req.message}`}
				>
					<!-- Header: Shield icon + Title + Multi-Identity Picker + Close -->
					<centerbox>
						<box type="start" spacing={10} valign="center">
							<MatIcon name="shield_lock" size={30} class="pk-hero-icon" />
							<box orientation="vertical" spacing={1} valign="center">
								<label xalign={0} class="pk-title" accessible-role="heading" aria-level={2}>
									Authenticate
								</label>
								{#if req.identities.length > 1 && identity}
									<box valign="center">
										<ContextMenu
											items={identityMenuItems}
											minWidth={210}
											label="Select administrator user"
											onbind={(api) => (identityMenu = api)}
										/>
										<button
											class="pk-user-picker"
											focusable
											aria-label={`Authenticating as ${identity.displayName}. Click to change user`}
											tooltip="Switch authorized administrator"
											onclick={() => identityMenu?.open()}
										>
											<box spacing={3} valign="center">
												<label class="pk-user-sub">{identity.displayName} ({identity.username})</label>
												<MatIcon name="keyboard_arrow_down" size={14} class="shell-muted" />
											</box>
										</button>
									</box>
								{:else if identity}
									<label xalign={0} class="pk-user-sub">
										user: {identity.username}
									</label>
								{/if}
							</box>
						</box>

						<box type="end" spacing={4} valign="center">
							{#if showOskBtn}
								<button
									class="pk-close-btn"
									class:active={Boolean(inputMode?.oskVisible)}
									width-request={28}
									height-request={28}
									focusable
									aria-pressed={Boolean(inputMode?.oskVisible)}
									aria-label="Toggle on-screen keyboard"
									tooltip="On-Screen Keyboard"
									onclick={toggleOsk}
								>
									<MatIcon name="keyboard" size={15} />
								</button>
							{/if}
							<button
								class="pk-close-btn"
								width-request={28}
								height-request={28}
								hexpand={false}
								vexpand={false}
								halign="end"
								valign="center"
								focusable
								aria-label="Cancel authentication"
								tooltip="Cancel (Esc)"
								onclick={handleCancel}
							>
								<MatIcon name="close" size={15} />
							</button>
						</box>
					</centerbox>

					<!-- Policy Message -->
					<label xalign={0} wrap={true} max-width-chars={42} class="pk-desc">
						{req.message}
					</label>

					<!-- Transparent Requesting Program / Command Details (`a{ss}`) -->
					{#if req.commandDisplay || req.callerAttribution || req.actionId}
						<box class="pk-details-box" orientation="vertical" spacing={5}>
							{#if req.callerAttribution}
								<box spacing={6} valign="center">
									<MatIcon name="verified_user" size={14} class="shell-primary-icon" />
									<label
										xalign={0}
										hexpand
										wrap={true}
										max-width-chars={38}
										class="pk-user-sub"
									>
										{req.callerAttribution}
									</label>
								</box>
							{/if}
							{#if req.commandDisplay}
								<box spacing={6} valign="center">
									<MatIcon name="terminal" size={14} class="shell-primary-icon" />
									<label
										xalign={0}
										hexpand
										wrap={true}
										max-width-chars={38}
										class="pk-cmd-text"
									>
										{req.commandDisplay}
									</label>
								</box>
							{/if}

							<centerbox>
								<label
									type="start"
									xalign={0}
									ellipsize="end"
									max-width-chars={32}
									class="pk-action-id"
								>
									{req.actionId}
								</label>
								{#if req.details.length > 0}
									<button
										type="end"
										class="pk-details-toggle"
										focusable
										aria-expanded={showAllDetails}
										onclick={() => (showAllDetails = !showAllDetails)}
									>
										{showAllDetails ? 'Hide details' : 'Details'}
									</button>
								{/if}
							</centerbox>

							{#if showAllDetails && req.details.length > 0}
								<box orientation="vertical" spacing={3} margin-top={3}>
									{#each req.details as d (d.key)}
										<box spacing={6} valign="start">
											<label xalign={0} class="pk-detail-key">{d.label}:</label>
											<label xalign={0} hexpand wrap max-width-chars={30} class="pk-detail-val">
												{d.value}
											</label>
										</box>
									{/each}
								</box>
							{/if}
						</box>
					{/if}

					<!-- PAM Info Banner (e.g. "Touch your security key" / OTP prompt) -->
					{#if polkitAgent.infoMessage}
						<box class="pk-info-pill" spacing={6} valign="center" accessible-role="status">
							<MatIcon name="info" size={14} class="shell-primary-icon" />
							<label xalign={0} wrap max-width-chars={38} class="pk-info-text">
								{polkitAgent.infoMessage}
							</label>
						</box>
					{/if}

					<!-- Credential Input Row -->
					<box class="pk-input-row" spacing={4} valign="center">
						<overlay hexpand>
							<entry
								{@attach ref((w) => (entryWidget = w))}
								{@attach focusOnMount(70)}
								hexpand
								class="lock-entry pk-entry"
								class:masked-shapes={polkitAgent.echoMode === 'off' &&
									!showSecret &&
									response.length > 0}
								visibility={polkitAgent.echoMode === 'on' || showSecret}
								placeholder-text={polkitAgent.pamPromptLabel}
								aria-label={polkitAgent.pamPromptLabel}
								onfocus={() => {
									if (inputMode?.tabletMode) {
										void inputMode.showOsk?.()?.catch(() => {});
									}
								}}
								onkeydown={() => refreshCapsLock(true)}
								onkeyup={() => refreshCapsLock(true)}
								oninput={(val: string) => {
									refreshCapsLock(false);
									response = val ?? '';
								}}
								onactivate={() => void handleSubmit()}
							/>
							<box type="overlay" hexpand vexpand can-target={false}>
								<PasswordShapes
									count={response.length}
									visible={polkitAgent.echoMode === 'off' && !showSecret}
									radius={5.3}
									step={17}
								/>
							</box>
						</overlay>

						{#if capsLockOn}
							<label class="pk-caps-badge" valign="center" xalign={0.5} yalign={0.5}>CAPS</label>
						{/if}

						{#if polkitAgent.echoMode === 'off'}
							<button
								class="pk-eye-btn"
								width-request={32}
								height-request={32}
								hexpand={false}
								vexpand={false}
								focusable
								aria-pressed={showSecret}
								aria-label={showSecret ? 'Hide password' : 'Show password'}
								tooltip={showSecret ? 'Hide Password' : 'Show Password'}
								onclick={() => (showSecret = !showSecret)}
							>
								<MatIcon name={showSecret ? 'visibility_off' : 'visibility'} size={16} />
							</button>
						{/if}

						<button
							class="pk-submit-btn"
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							focusable
							aria-label="Authenticate"
							tooltip="Authenticate (Enter)"
							sensitive={!polkitAgent.authenticating}
							onclick={() => void handleSubmit()}
						>
							<MatIcon
								name={polkitAgent.authenticating ? 'hourglass_top' : 'arrow_forward'}
								size={17}
							/>
						</button>
					</box>

					{#if polkitAgent.errorMessage}
						<box
							class="pk-error-pill"
							spacing={6}
							halign="center"
							valign="center"
							accessible-role="alert"
						>
							<MatIcon name="error" size={14} />
							<label class="pk-error-text" wrap max-width-chars={38}>
								{polkitAgent.errorMessage}
							</label>
						</box>
					{/if}
				</box>
			</box>
		</overlay>
	</window>
{/if}
