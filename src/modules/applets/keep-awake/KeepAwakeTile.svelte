<script lang="ts">
	/**
	 * Uniform Keep Awake Quick-Toggle ControlTile
	 * (`src/modules/applets/keep-awake/KeepAwakeTile.svelte`).
	 */
	import type { SessionContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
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
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<KeepAwakeConfig>;
		span?: number;
		rowSpan?: number;
		expanded?: boolean;
	} = $props();

	let cfgRev = $state(0);

	const resolvedCtx = $derived(ctx ?? getKeepAwakeContext());

	$effect(() => {
		const c = resolvedCtx;
		if (!c) return;
		const offChanged = c.on('host:setting-changed', (ev) => {
			if (
				!ev?.moduleId ||
				ev.moduleId === c.id ||
				ev.moduleId === 'keep-awake' ||
				ev.moduleId === 'applets/keep-awake'
			) {
				cfgRev++;
			}
		});
		const offApplied = c.on('host:config-applied', () => {
			cfgRev++;
		});
		return () => {
			offChanged();
			offApplied();
		};
	});

	const session = $derived<SessionContract | undefined>(
		resolvedCtx?.useOptional<SessionContract>('session') ?? host?.registry?.useOptional<SessionContract>('session')
	);
	const inhibitReason = $derived.by(() => {
		void cfgRev;
		return resolveInhibitReason(resolvedCtx, config);
	});

	const inhibited = $derived(Boolean(session?.idleInhibited));
	const gameModeOn = $derived(gameModeController.active);
	const subtitle = $derived(inhibited ? (gameModeOn ? 'Game Mode' : 'Active') : 'Off');
	const tooltip = $derived(
		inhibited
			? gameModeOn
				? 'Keep Awake: Active (Game Mode) · Idle lock & suspend inhibited'
				: 'Keep Awake: Active · Idle lock & suspend inhibited'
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
