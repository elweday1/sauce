<script lang="ts">
	/**
	 * Accessible Fault-Isolation `<svelte:boundary>` Wrapper (`src/ui/ShellBoundary.svelte`).
	 *
	 * - Isolates runtime/D-Bus/payload errors inside any pill, card, or overlay so one faulty
	 *   surface never crashes the rest of the desktop shell.
	 * - Announces failures to Orca / AT-SPI2 via `announce(..., 'high')` when fallback mounts.
	 * - Provides a keyboard-focusable recovery `<button>` across both `'pill'` and `'overlay'`/`'card'` variants.
	 */
	import type { Snippet } from 'svelte';
	import { announce, blurTarget, setup } from '#gtk';
	import { applyA11yToWindow } from '../lib/a11y-state.ts';
	import MatIcon from './Icon.svelte';

	let {
		name,
		variant = 'pill',
		monitor = null,
		onerror,
		onBack,
		children
	}: {
		name: string;
		variant?: 'pill' | 'overlay' | 'card';
		monitor?: any;
		onerror?: (err: unknown) => void;
		onBack?: () => void;
		children: Snippet;
	} = $props();

	let dismissed = $state(false);

	function errorMessage(err: unknown): string {
		if (err && typeof err === 'object' && 'message' in err) {
			return String((err as { message: unknown }).message);
		}
		return String(err ?? 'Unknown error');
	}

	function attachErrorAnnounce(err: unknown) {
		return setup((widget: any) => {
			announce(
				widget,
				`${name} encountered an error: ${errorMessage(err)}. Activate retry to recover.`,
				'high'
			);
		});
	}

	function attachOverlayErrorWindow(err: unknown) {
		return setup((win: any) => {
			applyA11yToWindow(win);
			announce(
				win,
				`${name} overlay encountered an error: ${errorMessage(err)}. Activate retry to recover or dismiss to close.`,
				'high'
			);
		});
	}

	function handleRetry(reset: () => void): void {
		dismissed = false;
		reset();
	}
</script>

<svelte:boundary
	onerror={(err) => {
		dismissed = false;
		console.error(`[shell] Isolated error in ${name}:`, err);
		onerror?.(err);
	}}
>
	{@render children()}

	{#snippet failed(err, reset)}
		{#if variant === 'pill'}
			<button
				{@attach attachErrorAnnounce(err)}
				class="shell-err-pill"
				focusable
				accessible-role="alert"
				aria-label={`${name} error: ${errorMessage(err)}. Retry`}
				tooltip={`${name} crashed: ${errorMessage(err)} — click to retry`}
				onclick={() => handleRetry(reset)}
			>
				<box spacing={4} valign="center">
					<MatIcon name="warning" size={14} class="shell-danger-icon" />
					<label>{name}</label>
				</box>
			</button>
		{:else if variant === 'overlay'}
			{#if !dismissed}
				<window
					{@attach attachOverlayErrorWindow(err)}
					class="shell-err-overlay-window"
					namespace={`shell-err-${name}`}
					layer="overlay"
					anchor="top"
					layer-margin-top={16}
					exclusivity="ignore"
					keymode="on-demand"
					{monitor}
					decorated={false}
				>
					<box class="shell-err-overlay-pad">
						<box
							{@attach blurTarget('card')}
							class="shell-card compact shell-err-card"
							orientation="vertical"
							spacing={8}
							halign="center"
							valign="center"
							accessible-role="alert"
							aria-label={`${name} error: ${errorMessage(err)}`}
						>
							<box spacing={8} valign="center">
								<MatIcon name="error" size={18} class="shell-danger-icon" />
								<box orientation="vertical" spacing={2} hexpand>
									<label xalign={0} class="shell-pop-title">{name} unavailable</label>
									<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={38}>
										{errorMessage(err)}
									</label>
								</box>
							</box>
							<box spacing={6} halign="end" valign="center">
								<button
									class="shell-btn"
									focusable
									aria-label={`Dismiss ${name} error`}
									onclick={() => {
										dismissed = true;
									}}
								>
									<box spacing={6} valign="center">
										<MatIcon name="close" size={15} />
										<label>Dismiss</label>
									</box>
								</button>
								<button
									class="shell-btn primary"
									focusable
									aria-label={`Retry ${name}`}
									onclick={() => handleRetry(reset)}
								>
									<box spacing={6} valign="center">
										<MatIcon name="refresh" size={15} />
										<label>Retry</label>
									</box>
								</button>
							</box>
						</box>
					</box>
				</window>
			{/if}
		{:else}
			<box
				{@attach attachErrorAnnounce(err)}
				class="shell-card compact shell-err-card"
				orientation="vertical"
				spacing={8}
				halign="center"
				valign="center"
				accessible-role="alert"
				aria-label={`${name} error: ${errorMessage(err)}`}
			>
				<box spacing={8} valign="center">
					<MatIcon name="error" size={18} class="shell-danger-icon" />
					<box orientation="vertical" spacing={2} hexpand>
						<label xalign={0} class="shell-pop-title">{name} unavailable</label>
						<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={38}>
							{errorMessage(err)}
						</label>
					</box>
				</box>
				<box spacing={6} halign="end" valign="center">
					{#if onBack}
						<button
							class="shell-btn ghost"
							focusable
							aria-label={`Go back from ${name}`}
							onclick={() => onBack?.()}
						>
							<box spacing={6} valign="center">
								<MatIcon name="arrow_back" size={15} />
								<label>Back</label>
							</box>
						</button>
					{/if}
					<button
						class="shell-btn primary"
						focusable
						aria-label={`Retry ${name}`}
						onclick={() => handleRetry(reset)}
					>
						<box spacing={6} valign="center">
							<MatIcon name="refresh" size={15} />
							<label>Retry</label>
						</box>
					</button>
				</box>
			</box>
		{/if}
	{/snippet}
</svelte:boundary>

<style>
	window.shell-err-overlay-window {
		background-color: transparent;
		background-image: none;
		border: none;
		box-shadow: none;
		color: var(--shell-fg);
		font-family: var(--shell-font);
	}

	.shell-err-overlay-pad {
		padding: 10px 14px 16px 14px;
		background-color: transparent;
	}
</style>
