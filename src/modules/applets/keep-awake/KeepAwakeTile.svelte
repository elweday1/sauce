<script lang="ts">
	/**
	 * Uniform Keep Awake Quick-Toggle ControlTile
	 * (`src/modules/applets/keep-awake/KeepAwakeTile.svelte`).
	 */
	import type { SessionContract } from '#modules/logind-idle/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import { getKeepAwakeContext, type KeepAwakeConfig } from './index.ts';

	let {
		ctx,
		host,
		span = 1,
		expanded = false
	}: {
		ctx?: ModuleContext<KeepAwakeConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<KeepAwakeConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getKeepAwakeContext());
	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);
</script>

{#if session}
	<ControlTile
		{span}
		icon="coffee"
		iconFilled={session.idleInhibited}
		title="Keep Awake"
		shortTitle="Awake"
		subtitle={session.idleInhibited ? 'Active' : 'Off'}
		active={session.idleInhibited}
		{expanded}
		tooltip={session.idleInhibited
			? 'Keep Awake: Active · Idle lock & suspend inhibited'
			: 'Keep Awake: Off · Click to keep screen awake'}
		actionTooltip={session.idleInhibited ? 'Disable Keep Awake' : 'Enable Keep Awake'}
		onAction={() =>
			void session.setIdleInhibit(
				!session.idleInhibited,
				session.idleInhibited ? undefined : 'User toggled Keep Awake'
			)}
	/>
{/if}
