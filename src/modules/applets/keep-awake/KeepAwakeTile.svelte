<script lang="ts">
	/**
	 * Uniform Keep Awake Quick-Toggle ControlTile (`src/modules/applets/keep-awake/KeepAwakeTile.svelte`).
	 */
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability, useConfigRev, type CapabilityHostLike } from '#ui';
	import { gameModeController } from './game-mode.svelte.ts';
	import { getKeepAwakeContext, resolveInhibitReason, type KeepAwakeConfig } from './index.ts';

	let {
		ctx,
		host,
		config,
		span = 1,
		rowSpan = 1,
		expanded = false
	}: {
		ctx?: ModuleContext<KeepAwakeConfig> | null;
		host?: CapabilityHostLike | null;
		config?: Partial<KeepAwakeConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getKeepAwakeContext());
	const cfgRev = useConfigRev(() => resolvedCtx);
	const sessionCap = useCapability<SessionContract>(() => resolvedCtx, () => host, 'session');
	const session = $derived(sessionCap.value);
	const inhibitReason = $derived.by(() => {
		void cfgRev.value;
		return resolveInhibitReason(resolvedCtx, config);
	});

	const inhibited = $derived(Boolean(session?.idleInhibited));
	const gameModeOn = $derived(gameModeController.active);
	const subtitle = $derived(inhibited ? (gameModeOn ? 'Game Mode' : 'Active') : 'Off');
	const tooltip = $derived(
		inhibited
			? `Keep Awake: Active${gameModeOn ? ' (Game Mode)' : ''} · Idle lock & suspend inhibited`
			: 'Keep Awake: Off · Click to keep screen awake'
	);

	function handleToggle() {
		if (!session) return;
		const next = !session.idleInhibited;
		void session.setIdleInhibit(next, next ? inhibitReason : undefined).catch((err) => {
			console.warn('[keep-awake] Failed to toggle idle inhibit:', err);
		});
	}
</script>

{#if session}
	<ControlTile
		{span}
		{rowSpan}
		icon="coffee"
		tone="warning"
		iconFilled={inhibited}
		title="Keep Awake"
		shortTitle="Awake"
		{subtitle}
		active={inhibited}
		{expanded}
		{tooltip}
		actionTooltip={inhibited ? 'Disable Keep Awake' : 'Enable Keep Awake'}
		onAction={handleToggle}
	/>
{/if}
