<script lang="ts">
	import { MatIcon } from '#ui';
	import { depotEngine } from './depot-engine.svelte.ts';

	let {
		host,
		onOpenSubpage
	}: {
		host?: { openDetail?: () => void };
		onOpenSubpage?: () => void;
	} = $props();

	const count = $derived(depotEngine.totalCount);
	const subtitle = $derived.by(() => {
		if (depotEngine.busy) return depotEngine.busyLabel || 'Updating…';
		if (depotEngine.checking) return 'Checking repositories…';
		if (depotEngine.lastCheckedMs === null) return 'Tap to check updates & Flathub';
		if (count === 0) return 'All packages & firmware up to date';
		const parts: string[] = [];
		if (depotEngine.systemCount > 0) parts.push(`${depotEngine.systemCount} system`);
		if (depotEngine.flatpakCount > 0) parts.push(`${depotEngine.flatpakCount} Flatpak`);
		if (depotEngine.firmwareCount > 0) parts.push(`${depotEngine.firmwareCount} firmware`);
		return parts.join(' · ');
	});
</script>

<button
	class="shell-card compact"
	hexpand
	vexpand
	focusable
	aria-label={`Software Depot — ${subtitle}`}
	tooltip={subtitle}
	onclick={() => (host?.openDetail ? host.openDetail() : onOpenSubpage?.())}
>
	<box orientation="vertical" spacing={4} hexpand valign="center">
		<box spacing={6} valign="center">
			<MatIcon
				name={depotEngine.busy ? 'downloading' : 'deployed_code_update'}
				size={16}
				class={count > 0 || depotEngine.busy ? 'shell-primary-icon' : 'shell-muted'}
			/>
			<label xalign={0} class="tile-title">Software Depot</label>
			{#if count > 0}
				<label class="shell-badge accent shell-num">{count}</label>
			{/if}
		</box>
		<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={30}>
			{subtitle}
		</label>
	</box>
</button>
