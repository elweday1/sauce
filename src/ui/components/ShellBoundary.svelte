<script lang="ts">
	/**
	 * Accessible Fault-Isolation `<svelte:boundary>` Wrapper (`src/ui/components/ShellBoundary.svelte`).
	 *
	 * - Isolates runtime/D-Bus/worker/payload errors inside any pill, card, or overlay so one faulty
	 *   surface never crashes the rest of the desktop shell.
	 * - Supports optional `pending?: Snippet` forwarding for async boundary states.
	 * - Announces failures to Orca / AT-SPI2 via `announce(..., 'high')` when fallback mounts.
	 * - Provides a keyboard-focusable recovery `<button>` across `'pill'`, `'overlay'`, and `'card'` variants.
	 */
	import type { Snippet } from 'svelte';
	import { announce } from '../lib/a11y.ts';
	import { setup } from '../lib/surface.ts';
	import { logUiError } from '../lib/log.ts';
	import { blurTarget } from '../lib/theme.ts';
	import { applyA11yToWindow } from '../lib/a11y-state.ts';
	import MatIcon from './Icon.svelte';

	let {
		name,
		variant = 'pill',
		monitor = null,
		onerror,
		onBack,
		pending: pendingProp,
		children
	}: {
		name: string;
		variant?: 'pill' | 'overlay' | 'card';
		monitor?: any;
		onerror?: (err: unknown) => void;
		onBack?: () => void;
		pending?: Snippet;
		children: Snippet;
	} = $props();

	let dismissed = $state(false);

	function errorMessage(err: unknown): string {
		if (err && typeof err === 'object' && 'message' in err) {
			return String((err as { message: unknown }).message);
		}
		return String(err ?? 'Unknown error');
	}

	function isWorkerRecoveryError(err: unknown): boolean {
		const msg = errorMessage(err).toLowerCase();
		return (
			msg.includes('sauce-core') ||
			msg.includes('worker') ||
			msg.includes('restarting') ||
			msg.includes('ipc')
		);
	}

	function failureSummary(err: unknown): {
		readonly title: string;
		readonly detail: string;
		readonly tooltip: string;
		readonly announcement: string;
	} {
		const raw = errorMessage(err);
		if (isWorkerRecoveryError(err)) {
			const detail = `Background worker restarted cleanly (${raw}). Retry to reconnect.`;
			return {
				title: `${name} worker recovering`,
				detail,
				tooltip: `${name} worker recovering (${raw}) — click to retry`,
				announcement: `${name} worker disconnected and is recovering. Activate retry to reconnect.`
			};
		}
		return {
			title: `${name} unavailable`,
			detail: raw,
			tooltip: `${name} crashed: ${raw} — click to retry`,
			announcement: `${name} encountered an error: ${raw}. Activate retry to recover.`
		};
	}

	function attachErrorAnnounce(err: unknown) {
		const summary = failureSummary(err);
		return setup((widget: any) => {
			announce(widget, summary.announcement, 'high');
		});
	}

	function attachOverlayErrorWindow(err: unknown) {
		const summary = failureSummary(err);
		return setup((win: any) => {
			applyA11yToWindow(win);
			announce(
				win,
				`${summary.announcement} Or activate dismiss to close.`,
				'high'
			);
		});
	}

	function handleBoundaryError(err: unknown): void {
		dismissed = false;
		logUiError('shell', `Isolated error in ${name}:`, err);
		onerror?.(err);
	}

	function handleRetry(reset: () => void): void {
		dismissed = false;
		reset();
	}
</script>

{#snippet failedFallback(err: unknown, reset: () => void)}
	{@const summary = failureSummary(err)}
	{#if variant === 'pill'}
		<button
			{@attach attachErrorAnnounce(err)}
			class="shell-err-pill"
			focusable
			accessible-role="alert"
			aria-label={`${name} error: ${errorMessage(err)}. Retry`}
			tooltip={summary.tooltip}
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
								<label xalign={0} class="shell-pop-title">{summary.title}</label>
								<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={38}>
									{summary.detail}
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
					<label xalign={0} class="shell-pop-title">{summary.title}</label>
					<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={38}>
						{summary.detail}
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

{#if pendingProp}
	<svelte:boundary onerror={handleBoundaryError}>
		{@render children()}

		{#snippet pending()}
			{@render pendingProp()}
		{/snippet}

		{#snippet failed(err, reset)}
			{@render failedFallback(err, reset)}
		{/snippet}
	</svelte:boundary>
{:else}
	<svelte:boundary onerror={handleBoundaryError}>
		{@render children()}

		{#snippet failed(err, reset)}
			{@render failedFallback(err, reset)}
		{/snippet}
	</svelte:boundary>
{/if}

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
