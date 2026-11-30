<script lang="ts">
	/**
	 * Fault-isolation `<svelte:boundary>` wrapper for bar pills and overlays.
	 * Prevents a single malformed D-Bus/MPRIS/HTTP payload in one widget from crashing
	 * the rest of the bar, Polkit prompts, or the Wayland LockScreen.
	 */
	import type { Snippet } from 'svelte';
	import MatIcon from '../../components/MatIcon.svelte';

	let {
		name,
		variant = 'pill',
		children
	}: {
		name: string;
		variant?: 'pill' | 'overlay';
		children: Snippet;
	} = $props();

	function errorMessage(err: unknown): string {
		if (err && typeof err === 'object' && 'message' in err) {
			return String((err as { message: unknown }).message);
		}
		return String(err ?? 'Unknown error');
	}
</script>

<svelte:boundary
	onerror={(err) => {
		console.error(`[shell] Isolated error in ${name}:`, err);
	}}
>
	{@render children()}

	{#snippet failed(err, reset)}
		{#if variant === 'pill'}
			<button
				class="shell-err-pill"
				tooltip={`${name} crashed: ${errorMessage(err)} — click to retry`}
				onclick={reset}
			>
				<box spacing={4} valign="center">
					<MatIcon name="warning" size={14} />
					<label>{name}</label>
				</box>
			</button>
		{/if}
	{/snippet}
</svelte:boundary>