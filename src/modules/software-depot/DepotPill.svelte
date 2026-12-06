<script lang="ts">
	import { MatIcon } from '#ui';
	import { depotEngine } from './depot-engine.svelte.ts';

	let {
		active = false,
		onTogglePanel
	}: {
		active?: boolean;
		onTogglePanel?: () => void;
	} = $props();

	const count = $derived(depotEngine.totalCount);
	const tooltip = $derived.by(() => {
		if (depotEngine.busy) return depotEngine.busyLabel || 'Updating software…';
		if (depotEngine.checking) return 'Checking for software updates…';
		if (count === 0) return 'Software Depot — System up to date';
		const parts: string[] = [];
		if (depotEngine.systemCount > 0) parts.push(`${depotEngine.systemCount} system`);
		if (depotEngine.flatpakCount > 0) parts.push(`${depotEngine.flatpakCount} Flatpak`);
		if (depotEngine.firmwareCount > 0) parts.push(`${depotEngine.firmwareCount} firmware`);
		return `Software Depot — ${count} update${count === 1 ? '' : 's'} (${parts.join(', ')})`;
	});
</script>

<button
	class="shell-pill depot-pill"
	class:active
	focusable
	aria-label={tooltip}
	{tooltip}
	onclick={() => onTogglePanel?.()}
>
	<box spacing={5} valign="center">
		<MatIcon
			name={depotEngine.busy ? 'downloading' : 'deployed_code_update'}
			size={15}
			class={count > 0 || depotEngine.busy ? 'shell-primary-icon' : 'shell-muted'}
		/>
		{#if depotEngine.busy}
			<label class="shell-num">…</label>
		{:else if count > 0}
			<label class="shell-num">{count}</label>
		{/if}
	</box>
</button>
