<script lang="ts">
	/**
	 * Reusable Single Panel Strip (`src/modules/panels/PanelStrip.svelte`).
	 *
	 * Hosts any `PanelInstanceSpec` (bottom floating islands, top continuous bar, etc.)
	 * over `EdgeStripHost`. Zero hardcoded widget list — every id resolves generically via
	 * `panel-item` slots, `Glance`, or lazy `strip`/`pill` surfaces.
	 */
	import { onMount, type Component } from 'svelte';
	import {
		dismissPopover,
		EdgeStripHost,
		GlanceView,
		hasGlance,
		MatIcon,
		PillPopover,
		resolveActions,
		resolveGlance,
		resolveSlots,
		resolveSurfaceLoader,
		SurfaceFrame,
		type EdgeStripItem,
		type Glance
	} from '#ui';
	import { getPanelsContext } from './index.ts';
	import { itemModuleId, PANEL_SPACER, type PanelEntry } from './panels-layout.svelte.ts';

	type LoadedSurface = { comp: Component<any>; ctx: any };

	let {
		id: instanceId,
		inputScope,
		edge = 'bottom',
		surfaceMode = 'islands',
		height = 52,
		pillHeight = 30,
		iconSize = 14,
		marginEdge = 4,
		marginSide = 16,
		spacing = 8,
		reserveSpace = true,
		ccGlances = ['wifi', 'audio', 'battery'],
		items = [],
		registerNotifController = false,
		title = 'Panels'
	}: {
		id: string;
		inputScope: string;
		edge?: 'top' | 'bottom' | 'left' | 'right';
		surfaceMode?: 'islands' | 'continuous';
		height?: number;
		pillHeight?: number;
		iconSize?: number;
		marginEdge?: number;
		marginSide?: number;
		spacing?: number;
		reserveSpace?: boolean;
		ccGlances?: readonly string[];
		items: readonly PanelEntry[];
		registerNotifController?: boolean;
		title?: string;
	} = $props();

	const ctx = getPanelsContext();
	const isContinuous = $derived(surfaceMode === 'continuous');
	const isTop = $derived(edge === 'top');
	const launcherSize = $derived(isContinuous ? Math.min(height - spacing, Math.max(pillHeight, height - 8)) : height);
	const effectivePillHeight = $derived(isContinuous ? Math.min(pillHeight, height) : undefined);
	const effectiveIconSize = $derived(isContinuous ? iconSize : iconSize + 2);
	const popoverPosition = $derived<'top' | 'bottom' | 'left' | 'right'>(
		edge === 'top' ? 'bottom' : edge === 'left' ? 'right' : edge === 'right' ? 'left' : 'top'
	);
	const anchor = $derived<Array<'top' | 'bottom' | 'left' | 'right'>>(
		edge === 'top' ? ['top', 'left', 'right'] : ['bottom', 'left', 'right']
	);

	const GESTURE_VIEWS: Readonly<Record<string, string>> = {
		'shell:control-center': 'control-center',
		'shell:notifications': 'notifications'
	};

	let views = $state.raw<Record<string, LoadedSurface>>({});
	let strips = $state.raw<Record<string, LoadedSurface>>({});
	const loadingStrips = new Set<string>();
	const failedStrips = new Set<string>();
	let openView = $state<string | null>(null);
	const popoverWidgets: Record<string, any> = {};
	let pendingView: string | null = null;
	let gestureView: string | null = null;

	function findModuleHandle(moduleId: string): any {
		return ctx?.getChildModule?.(moduleId) ?? ctx?.getActiveModules?.().find((m) => m.id === moduleId) ?? null;
	}

	async function loadSurface(moduleId: string, family: 'strip' | 'view'): Promise<LoadedSurface | null> {
		if (!ctx) return null;
		const handle = findModuleHandle(moduleId);
		const loader = resolveSurfaceLoader(handle, family);
		if (typeof loader !== 'function') return null;
		const loaded = await loader();
		const comp = (loaded as any)?.default ?? loaded;
		return comp ? { comp, ctx: (handle as any)?.ctx ?? null } : null;
	}

	function ensureStrip(id: string): void {
		const gid = itemModuleId(id);
		if (strips[gid] || loadingStrips.has(gid) || failedStrips.has(gid)) return;
		const handle = findModuleHandle(gid);
		if (!resolveSurfaceLoader(handle, 'strip')) return;
		loadingStrips.add(gid);
		void loadSurface(gid, 'strip')
			.then((loaded) => {
				if (loaded) strips = { ...strips, [gid]: loaded };
				else failedStrips.add(gid);
			})
			.catch(() => {
				failedStrips.add(gid);
			})
			.finally(() => {
				loadingStrips.delete(gid);
			});
	}

	async function ensureView(id: string): Promise<boolean> {
		const gid = itemModuleId(id);
		if (views[gid]) return true;
		const loaded = await loadSurface(gid, 'view');
		if (!loaded) return false;
		views = { ...views, [gid]: loaded };
		return true;
	}

	function closeView(id = openView): void {
		if (!id || openView !== id) return;
		dismissPopover(popoverWidgets[id], () => {
			if (openView === id) openView = null;
		});
	}

	async function toggleView(id: string): Promise<void> {
		if (openView === id) {
			closeView(id);
			return;
		}
		if (openView) closeView(openView);
		if (pendingView === id) return;
		pendingView = id;
		try {
			if ((await ensureView(id)) && pendingView === id) openView = id;
		} finally {
			if (pendingView === id) pendingView = null;
		}
	}

	function setPopoverDrag(widget: any, progress: number | null): void {
		if (!widget) return;
		try {
			if (progress === null) {
				widget.set_opacity?.(1);
				widget.set_offset?.(0, 0);
				return;
			}
			const p = Math.max(0, Math.min(1, Number(progress) || 0));
			widget.set_opacity?.(0.25 + 0.75 * p);
			widget.set_offset?.(0, Math.round((1 - p) * 28));
		} catch {
			// popover may not support offset/opacity
		}
	}

	function handleGesture(id: string, phase: string, progress: number, committed: boolean): void {
		if (phase === 'begin' || phase === 'update') {
			gestureView = id;
			if (openView && openView !== id) closeView(openView);
			if (openView === id) {
				setPopoverDrag(popoverWidgets[id], progress);
				return;
			}
			void ensureView(id).then((ok) => {
				if (!ok || gestureView !== id) return;
				openView = id;
				setPopoverDrag(popoverWidgets[id], progress);
			});
			return;
		}
		gestureView = null;
		setPopoverDrag(popoverWidgets[id], null);
		if (phase === 'end' && committed) {
			if (openView !== id) void ensureView(id).then((ok) => ok && (openView = id));
		} else {
			closeView(id);
		}
	}

	onMount(() => {
		const offs = [
			ctx?.on('surface:close-all', () => closeView())
		];
		if (registerNotifController) {
			offs.push(
				ctx?.on('compositor:gesture', (ev: any) => {
					const gid = ev && typeof ev === 'object' ? GESTURE_VIEWS[String(ev.id)] : undefined;
					if (gid) handleGesture(gid, String(ev.phase ?? ''), Number(ev.progress ?? 0), Boolean(ev.committed));
				}) ?? null
			);
			ctx?.emit('notifications:register-controller', {
				id: instanceId,
				controller: {
					open: () => openView !== 'notifications' && void toggleView('notifications'),
					close: () => closeView('notifications'),
					toggle: () => void toggleView('notifications'),
					isOpen: () => openView === 'notifications' || pendingView === 'notifications'
				}
			});
		}
		return () => {
			if (registerNotifController) {
				ctx?.emit('notifications:register-controller', { id: instanceId, unregister: true });
			}
			for (const off of offs) off?.();
		};
	});

	const GLASS_CLASS = 'panel-strip-glass shell-surface-compositor';
	const GROUP_GLASS_CLASS = 'panel-strip-glass panel-strip-group shell-surface-compositor';
	const INLINE_GROUP_CLASS = 'shell-pill panel-strip-inline-group';
	const slotBodies = $derived(new Map(resolveSlots('panel-item').map((e) => [e.id, e.snippet])));

	// Trigger lazy loading of any `strip` surfaces referenced by this strip's row.
	$effect(() => {
		for (const entry of items) {
			const ids = typeof entry === 'string' ? [entry] : entry;
			for (const id of ids) {
				if (id === PANEL_SPACER || id === 'control-center' || id === 'launcher' || slotBodies.has(id)) continue;
				const gid = itemModuleId(id);
				const g = hasGlance(gid) ? resolveGlance(gid) : null;
				if (g && !g.preferStrip) continue;
				ensureStrip(gid);
			}
		}
	});

	function itemFor(id: string, inInlineGroup = false): EdgeStripItem | null {
		if (id === 'control-center') {
			return {
				id,
				snippet: controlCenterItem,
				glass: !isContinuous,
				class: isContinuous ? undefined : GLASS_CLASS,
				valign: isContinuous ? 'center' : 'end',
				height: isContinuous ? undefined : height
			};
		}

		if (id === 'launcher') {
			return {
				id,
				snippet: launcherItem,
				glass: !isContinuous,
				class: isContinuous ? undefined : GLASS_CLASS,
				valign: isContinuous ? 'center' : 'end',
				width: launcherSize,
				height: launcherSize
			};
		}

		const gid = itemModuleId(id);
		const registered = hasGlance(gid);
		const glance = registered ? resolveGlance(gid) : null;
		if (registered && !glance) return null;

		const body = slotBodies.get(id);
		if (body) {
			const passthrough = id === 'dock';
			return {
				id,
				snippet: body,
				passthrough,
				glass: !isContinuous && !passthrough,
				class: isContinuous || passthrough ? undefined : GLASS_CLASS,
				valign: isContinuous ? 'center' : 'end',
				width: !isContinuous && id === 'launcher' ? height : undefined,
				height: isContinuous || passthrough ? undefined : height
			};
		}

		if (glance && !glance.preferStrip) {
			return {
				id,
				snippet: inInlineGroup ? inlineGlanceItem : glanceItem,
				glass: !isContinuous,
				class: isContinuous ? undefined : GLASS_CLASS,
				valign: isContinuous ? 'center' : 'end',
				height: isContinuous ? undefined : height
			};
		}

		if (strips[gid]) {
			return {
				id,
				snippet: stripItem,
				glass: !isContinuous,
				class: isContinuous ? undefined : GLASS_CLASS,
				valign: isContinuous ? 'center' : 'end',
				height: isContinuous ? undefined : height
			};
		}

		if (glance) {
			return {
				id,
				snippet: inInlineGroup ? inlineGlanceItem : glanceItem,
				glass: !isContinuous,
				class: isContinuous ? undefined : GLASS_CLASS,
				valign: isContinuous ? 'center' : 'end',
				height: isContinuous ? undefined : height
			};
		}

		return null;
	}

	const hasViewSurface = (id: string): boolean => {
		const gid = itemModuleId(id);
		return Boolean(resolveSurfaceLoader(findModuleHandle(gid), 'view'));
	};

	const panelRow = $derived<EdgeStripItem[]>(
		items.flatMap((entry, index): EdgeStripItem[] => {
			if (entry === PANEL_SPACER) return [{ id: `spacer-${index}`, spacer: true }];
			if (typeof entry === 'string') {
				const item = itemFor(entry);
				return item ? [item] : [];
			}
			// In continuous mode, a group whose members are glances with a view owner
			// collapses into a single trigger button (one hover, one press, one popover).
			if (isContinuous && entry.length >= 2) {
				const glanceIds = entry.filter((id) => hasGlance(itemModuleId(id)) && !resolveGlance(itemModuleId(id))?.preferStrip);
				if (glanceIds.length === entry.length) {
					const visibleIds = glanceIds.filter((id) => Boolean(resolveGlance(itemModuleId(id))));
					if (visibleIds.length === 0) return [];
					const targetId = visibleIds.find((id) => hasViewSurface(id)) ?? visibleIds[visibleIds.length - 1];
					const key = `merged:${targetId}:${visibleIds.join(',')}`;
					return [
						{
							id: key,
							snippet: mergedGlanceItem,
							valign: 'center' as const
						}
					];
				}
			}
			const members = entry.flatMap((id): EdgeStripItem[] => {
				const item = itemFor(id, isContinuous);
				return item ? [item] : [];
			});
			if (members.length === 0) return [];
			if (members.length === 1) return [members[0]];
			return [
				{
					id: `group-${index}`,
					members,
					glass: !isContinuous,
					class: isContinuous ? INLINE_GROUP_CLASS : GROUP_GLASS_CLASS,
					innerSpacing: Math.max(2, Math.round(spacing * 0.3)),
					valign: isContinuous ? 'center' : 'end',
					height: isContinuous ? effectivePillHeight : height
				}
			];
		})
	);

	const passive = (g: Glance): Glance => ({ ...g, primary: undefined, secondary: undefined, scroll: undefined });
</script>

{#snippet viewPopover(id: string)}
	{@const gid = itemModuleId(id)}
	{@const loaded = views[gid]}
	<box type="overlay" can-target={false} halign="fill" valign="fill" width-request={0} height-request={0}>
		<PillPopover
			open={openView === id}
			position={popoverPosition}
			class={`${id}-popover`}
			ariaLabel={id}
			onclose={() => {
				if (openView === id) openView = null;
			}}
			onbind={(w) => (popoverWidgets[id] = w)}
		>
			{#if loaded}
				{@const ViewComp = loaded.comp}
				<ViewComp ctx={loaded.ctx} presentation="popover" active={openView === id} onClose={() => closeView(id)} />
			{/if}
		</PillPopover>
	</box>
{/snippet}

{#snippet glanceItem(id: string)}
	{@const gid = itemModuleId(id)}
	{@const glance = resolveGlance(gid)}
	{#if glance}
		<overlay valign="fill">
			<GlanceView
				{glance}
				actions={resolveActions(gid)}
				onExpand={() => void toggleView(id)}
				variant={isContinuous ? 'pill' : 'inline'}
				iconSize={effectiveIconSize}
			/>
			{@render viewPopover(id)}
		</overlay>
	{/if}
{/snippet}

{#snippet inlineGlanceItem(id: string)}
	{@const gid = itemModuleId(id)}
	{@const glance = resolveGlance(gid)}
	{#if glance}
		<overlay valign="fill">
			<GlanceView
				{glance}
				actions={resolveActions(gid)}
				onExpand={() => void toggleView(id)}
				variant="inline"
				iconSize={iconSize}
			/>
			{@render viewPopover(id)}
		</overlay>
	{/if}
{/snippet}

{#snippet stripItem(id: string)}
	{@const gid = itemModuleId(id)}
	{@const loaded = strips[gid]}
	{#if loaded}
		{@const StripComp = loaded.comp}
		<box class="panel-strip-body" orientation="horizontal" valign="center" height-request={effectivePillHeight}>
			<StripComp
				ctx={loaded.ctx}
				{popoverPosition}
				artSize={isContinuous ? Math.max(iconSize, (effectivePillHeight ?? pillHeight) - 10) : Math.max(26, height - 12)}
				artRadius={isContinuous ? 4 : 8}
				fillHeight={!isContinuous}
			/>
		</box>
	{/if}
{/snippet}

{#snippet mergedGlanceItem(key: string)}
	{@const [, targetId = '', csv = ''] = key.split(':')}
	{@const memberIds = csv ? csv.split(',') : []}
	{@const actions = resolveActions(itemModuleId(targetId))}
	<overlay valign="fill">
		<SurfaceFrame class="panel-strip-frame" active={openView === targetId} hexpand={false} vexpand={false} valign="center">
			<button
				type="child"
				class={['panel-strip-btn', 'panel-strip-merged-btn', 'shell-pill', { active: openView === targetId }]}
				height-request={effectivePillHeight}
				valign="center"
				aria-label={targetId}
				onclick={() => void toggleView(targetId)}
			>
				<box orientation="horizontal" spacing={spacing} valign="center">
					{#each memberIds as mid (mid)}
						{@const g = resolveGlance(itemModuleId(mid))}
						{#if g}
							<GlanceView glance={passive(g)} actions={mid === targetId ? actions : []} iconSize={iconSize} spacing={4} />
						{/if}
					{/each}
				</box>
			</button>
		</SurfaceFrame>
		{@render viewPopover(targetId)}
	</overlay>
{/snippet}

{#snippet launcherItem()}
	<SurfaceFrame class="panel-strip-frame" hexpand={false} vexpand={false} valign="center">
		<button
			type="child"
			class={['panel-strip-btn', 'panel-strip-launcher', { 'shell-pill': isContinuous }]}
			width-request={launcherSize}
			height-request={launcherSize}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
			aria-label="Open launcher"
			tooltip="Search & Launcher (Right-click for quick wheel)"
			onclick={() => {
				closeView();
				const size = launcherSize;
				const edgePad = isTop ? marginEdge + Math.max(0, Math.round((height - size) / 2)) : marginEdge;
				ctx?.emit('launcher:toggle', {
					position: isTop ? 'top-left' : 'bottom-left',
					anchor: {
						size,
						marginEdge: edgePad,
						marginSide: isContinuous ? marginSide + 5 : marginSide
					}
				});
			}}
			oncontextmenu={() => {
				closeView();
				ctx?.emit('radial:toggle', { mode: 'half' });
			}}
		>
			<MatIcon name="search" size={Math.round(launcherSize * 0.44)} />
		</button>
	</SurfaceFrame>
{/snippet}

{#snippet controlCenterItem()}
	<overlay valign="fill">
		<SurfaceFrame class="panel-strip-frame" active={openView === 'control-center'} hexpand={false} vexpand={false} valign="center">
			<button
				type="child"
				class={['panel-strip-btn', 'panel-strip-cc', { active: openView === 'control-center', 'shell-pill': isContinuous }]}
				height-request={effectivePillHeight}
				vexpand={!isContinuous}
				valign="center"
				aria-label="Open Control Center"
				tooltip="Control Center"
				onclick={() => void toggleView('control-center')}
			>
				<box orientation="horizontal" spacing={spacing} valign="center">
					{#each ccGlances as gid (gid)}
						{@const g = resolveGlance(gid)}
						{#if g}
							<GlanceView glance={passive(g)} iconSize={effectiveIconSize} spacing={3} />
						{/if}
					{/each}
				</box>
			</button>
		</SurfaceFrame>
		{@render viewPopover('control-center')}
	</overlay>
{/snippet}

<EdgeStripHost
	namespace={`shell-panel-${instanceId}`}
	{inputScope}
	windowClass={isContinuous ? 'panels-window shell-bar-surface' : 'panels-window'}
	{anchor}
	items={panelRow}
	{height}
	{surfaceMode}
	marginTop={isTop ? marginEdge : 0}
	marginBottom={isTop ? 0 : marginEdge}
	marginLeft={marginSide}
	marginRight={marginSide}
	exclusivity={reserveSpace ? height : 'ignore'}
	{title}
	{spacing}
/>
