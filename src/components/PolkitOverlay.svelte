<script lang="ts">
	import { blurTarget, focusOnMount, ref, shortcut } from 'svelte-gjs';
	import { focusTrap } from 'svelte-gjs/gestures';
	import { MatIcon, PasswordShapes } from '../shell/index.js';
	import { polkit } from '../services/polkit.svelte.ts';

	let { monitor }: { monitor: unknown } = $props();

	let password = $state('');
	let showPassword = $state(false);
	let entryWidget: any = null;

	async function handleSubmit() {
		const live = entryWidget?.get_text?.();
		const pw = typeof live === 'string' && live.length > 0 ? live : password;
		const ok = await polkit.submit(pw);
		password = '';
		if (!ok && entryWidget) {
			try {
				entryWidget.set_text?.('');
				entryWidget.grab_focus?.();
			} catch {
				// ignore
			}
		}
	}

	function handleCancel() {
		password = '';
		showPassword = false;
		polkit.cancel();
	}
</script>

{#if polkit.prompt}
	{@const req = polkit.prompt}
	<window
		class="shell-polkit-window"
		namespace="shell-polkit"
		layer="overlay"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode="exclusive"
		{monitor}
		decorated={false}
		{@attach shortcut('Escape', handleCancel)}
	>
		<overlay hexpand vexpand>
			<button class="pm-backdrop" hexpand vexpand halign="fill" valign="fill" onclick={handleCancel} />
			<box type="overlay" halign="center" valign="center">
				<box
					class="pk-compact-dialog"
					{@attach blurTarget(18)}
					{@attach focusTrap({ autoFocus: false, onEscape: handleCancel })}
					orientation="vertical"
					spacing={9}
					width-request={324}
				>
					<!-- Compact Horizontal Header: Big bare vertically-centered icon | tight Title + Subtitle | 1:1 Close -->
					<centerbox>
						<box type="start" spacing={10} valign="center">
							<MatIcon name="shield_lock" size={32} class="pk-hero-icon" />
							<box orientation="vertical" spacing={0} valign="center">
								<label xalign={0} class="pk-title">Authenticate</label>
								<label xalign={0} class="pk-user-sub">user: {req.username}</label>
							</box>
						</box>
						<button
							type="end"
							class="pk-close-btn"
							width-request={28}
							height-request={28}
							hexpand={false}
							vexpand={false}
							halign="end"
							valign="center"
							tooltip="Cancel (Esc)"
							onclick={handleCancel}
						>
							<MatIcon name="close" size={15} />
						</button>
					</centerbox>

					<!-- Compact Action Description -->
					<label xalign={0} wrap={true} max-width-chars={38} class="pk-desc">
						{req.message}
					</label>

					<!-- Password Input with Bigger Font, Material 3 Expressive Shapes, and 1:1 Submit Button -->
					<box class="pk-input-row" spacing={4} valign="center">
						<overlay hexpand>
							<entry
								{@attach ref((w) => (entryWidget = w))}
								{@attach focusOnMount(70)}
								hexpand
								class="lock-entry pk-entry"
								class:masked-shapes={!showPassword && password.length > 0}
								visibility={showPassword}
								placeholder-text="Password"
								oninput={(val: string) => (password = val ?? '')}
								onactivate={handleSubmit}
							/>
							<box type="overlay" hexpand vexpand can-target={false}>
								<PasswordShapes count={password.length} visible={!showPassword} radius={5.3} step={17} />
							</box>
						</overlay>
						<button
							class="pk-eye-btn"
							width-request={32}
							height-request={32}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
							tooltip={showPassword ? 'Hide Password' : 'Show Password'}
							onclick={() => (showPassword = !showPassword)}
						>
							<MatIcon name={showPassword ? 'visibility_off' : 'visibility'} size={16} />
						</button>
						<button
							class="pk-submit-btn"
							width-request={34}
							height-request={34}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
							tooltip="Authenticate (Enter)"
							sensitive={!polkit.authenticating}
							onclick={handleSubmit}
						>
							<MatIcon name={polkit.authenticating ? 'hourglass_top' : 'arrow_forward'} size={17} />
						</button>
					</box>

					{#if polkit.errorMessage}
						<box class="lock-error-pill" spacing={5} halign="center" valign="center">
							<MatIcon name="error" size={13} />
							<label class="lock-error-text">{polkit.errorMessage}</label>
						</box>
					{/if}
				</box>
			</box>
		</overlay>
	</window>
{/if}