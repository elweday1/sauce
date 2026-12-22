<script lang="ts">
	import type { ModuleContext } from '#host';
	import { getA11yStore, getSharedWmBusClient } from '#ui';
	import TabletWindowHandle from './TabletWindowHandle.svelte';
	import {
		isEligibleTabletHandleWindow,
		parseTabletHandleConfig,
		type TabletWindowLike,
		type TabletWorkspaceLike
	} from './helpers.ts';

	interface InputModeLike {
		readonly tabletMode?: boolean;
	}

	let {
		ctx,
		config = undefined
	}: {
		ctx?: ModuleContext;
		config?: Record<string, unknown>;
	} = $props();

	const a11yStore = getA11yStore();
	let hwTabletMode = $state(false);
	let a11yTabletMode = $state(Boolean(a11yStore.current.largeTargets));
	let capRevision = $state(0);

	$effect(() => {
		if (!ctx) return;
		const syncFromProvider = () => {
			const im = ctx.useOptional<InputModeLike>('input-mode');
			if (typeof im?.tabletMode === 'boolean') {
				hwTabletMode = im.tabletMode;
			}
			a11yTabletMode = Boolean(a11yStore.current.largeTargets);
		};
		syncFromProvider();

		const offTablet = ctx.on<{ tabletMode?: boolean }>('input-mode:tablet-mode', (payload) => {
			if (typeof payload?.tabletMode === 'boolean') {
				hwTabletMode = payload.tabletMode;
			}
		});
		const offA11y = ctx.on<{ largeTargets?: boolean }>('a11y:changed', (payload) => {
			if (typeof payload?.largeTargets === 'boolean') {
				a11yTabletMode = payload.largeTargets;
			} else {
				a11yTabletMode = Boolean(a11yStore.current.largeTargets);
			}
		});
		const bump = () => {
			capRevision += 1;
			syncFromProvider();
		};
		const offEn = ctx.on('host:module-enabled', bump);
		const offDis = ctx.on('host:module-disabled', bump);
		const offStart = ctx.on('host:started', bump);
		return () => {
			offTablet();
			offA11y();
			offEn();
			offDis();
			offStart();
		};
	});

	const wm = $derived(getSharedWmBusClient(ctx));
	const cfg = $derived(
		parseTabletHandleConfig(config ?? (ctx?.config as Record<string, unknown> | undefined))
	);

	const isActiveMode = $derived.by(() => {
		void capRevision;
		return (
			cfg.visibility === 'always' ||
			Boolean(a11yStore.current.largeTargets) ||
			a11yTabletMode ||
			hwTabletMode
		);
	});

	const activeWorkspaceIds = $derived.by<ReadonlySet<number>>(() => {
		const set = new Set<number>();
		if (!wm) return set;
		for (const ws of wm.workspaces as readonly TabletWorkspaceLike[]) {
			if (ws && typeof ws.id === 'number' && (ws.active || ws.focused)) {
				set.add(ws.id);
			}
		}
		return set;
	});

	const targetWindows = $derived.by<readonly TabletWindowLike[]>(() => {
		if (!cfg.enabled || !isActiveMode || !wm || !wm.supportsContainerChrome) return [];
		return (wm.windows as readonly TabletWindowLike[]).filter((win) =>
			isEligibleTabletHandleWindow(win, cfg, activeWorkspaceIds)
		);
	});
</script>

{#if wm}
	{#each targetWindows as win (win.id)}
		<TabletWindowHandle
			{win}
			{wm}
			{cfg}
			workspaces={wm.workspaces as readonly TabletWorkspaceLike[]}
		/>
	{/each}
{/if}
