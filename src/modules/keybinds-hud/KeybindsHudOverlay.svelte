<script lang="ts">
	import { untrack } from 'svelte';
	import type { CompositorContract, InputModeContract, KeybindEntry } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, rovingTabIndex } from '#ui/a11y';
	import { ref } from '#ui/surface';
	import type { ModuleContext } from '#host';
	import {
		EmptyState,
		MatIcon,
		OverlayShell,
		useCopyFeedback,
		useMonitorMetrics
	} from '#ui';
	import {
		closeKeybindsHud,
		getKeybindsHudContext,
		getKeybindsHudState,
		mergeKeybinds,
		splitKeycaps,
		subscribeKeybindsHudState,
		type KeybindsHudModuleConfig,
		type MergedKeybindEntry
	} from './index.ts';

	let {
		monitor = null,
		ctx,
		compositor: compositorProp,
		inputMode: inputModeProp
	}: {
		monitor?: any;
		ctx?: ModuleContext<KeybindsHudModuleConfig>;
		compositor?: CompositorContract | null;
		inputMode?: InputModeContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getKeybindsHudContext());
	const compositor = $derived(
		compositorProp ?? resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);
	const inputMode = $derived(
		inputModeProp ?? resolvedCtx?.useOptional<InputModeContract>('input-mode') ?? null
	);
	const hasCompositorKeybinds = $derived(Boolean(compositor?.keybinds?.listKeybinds));

	const monMetrics = useMonitorMetrics({ getMonitor: () => monitor });
	const dialogWidth = $derived(monMetrics.dialogWidth(720, 280, 32));
	const listHeight = $derived(Math.max(220, Math.min(420, monMetrics.height - 240)));
	const columns = $derived(dialogWidth >= 560 ? 2 : 1);

	let hudState = $state(getKeybindsHudState());
	let rawCompositorBinds = $state<KeybindEntry[]>([]);
	let loading = $state(false);
	let loadError = $state(false);
	let query = $state('');
	let selectedCategory = $state('All');
	const copyFb = useCopyFeedback(1600);

	let dialogWidget: any = null;
	let searchWidget: any = null;
	let loadSeq = 0;

	const isOpen = $derived(hudState.open);

	$effect(() => {
		const unsub = subscribeKeybindsHudState((next) => {
			hudState = next;
		});
		return () => {
			unsub();
			loadSeq++;
		};
	});

	$effect(() => {
		const open = isOpen;
		void hudState.openSeq;
		untrack(() => {
			if (open) {
				query = '';
				selectedCategory = 'All';
				copyFb.clear();
				void loadLiveKeybinds();
			} else {
				loadSeq++;
				loading = false;
				copyFb.clear();
			}
		});
	});

	const allBinds = $derived<MergedKeybindEntry[]>(mergeKeybinds(rawCompositorBinds, resolvedCtx));

	const categories = $derived.by(() => {
		const cats = new Set<string>();
		for (const b of allBinds) cats.add(b.category);
		return ['All', ...[...cats].sort((a, b) => a.localeCompare(b))];
	});

	const effectiveCategory = $derived(
		categories.includes(selectedCategory) ? selectedCategory : 'All'
	);

	const filteredBinds = $derived.by(() => {
		const q = query.trim().toLowerCase();
		const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
		return allBinds.filter((b) => {
			if (effectiveCategory !== 'All' && b.category !== effectiveCategory) return false;
			if (tokens.length === 0) return true;
			const hay = `${b.combo} ${b.action} ${b.description ?? ''} ${b.category}`.toLowerCase();
			return tokens.every((t) => hay.includes(t));
		});
	});

	const groupedBinds = $derived.by(() => {
		const map = new Map<string, MergedKeybindEntry[]>();
		for (const bind of filteredBinds) {
			let arr = map.get(bind.category);
			if (!arr) {
				arr = [];
				map.set(bind.category, arr);
			}
			arr.push(bind);
		}
		return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
	});

	const sourceStatus = $derived.by(() => {
		if (loading) return 'Loading compositor bindings…';
		if (loadError) return 'Compositor unavailable · Shell bindings';
		if (hasCompositorKeybinds) return 'Live compositor + shell';
		return 'Shell bindings';
	});

	async function loadLiveKeybinds() {
		const seq = ++loadSeq;
		if (!compositor?.keybinds?.listKeybinds) {
			rawCompositorBinds = [];
			loadError = false;
			loading = false;
			return;
		}
		loading = true;
		loadError = false;
		try {
			const list = await compositor.keybinds.listKeybinds();
			if (seq !== loadSeq) return;
			rawCompositorBinds = Array.isArray(list) ? list : [];
		} catch {
			if (seq === loadSeq) {
				rawCompositorBinds = [];
				loadError = true;
			}
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	function activateBind(bind: MergedKeybindEntry) {
		const isUnbound = bind.combo.trim().toLowerCase() === 'unbound';
		const copyValue = isUnbound ? bind.action || bind.description || '' : bind.combo;
		clipboard.writeText(copyValue);
		copyFb.mark(copyValue, bind.id);
		announce(
			dialogWidget,
			isUnbound
				? `Copied action command ${copyValue}: ${bind.description || bind.action}`
				: `Copied shortcut ${bind.combo}: ${bind.description || bind.action}`,
			'medium'
		);
	}
</script>

<OverlayShell
	open={isOpen}
	onClose={() => closeKeybindsHud()}
	namespace="shell-keybinds-hud"
	ariaLabel="Keyboard shortcuts cheat sheet"
	dismissLabel="Dismiss keybinds cheat sheet"
	{monitor}
	windowClass="kh-window"
	scrimClass="kh-scrim"
	dialogClass="kh-dialog"
	{dialogWidth}
	onDialogBind={(w) => (dialogWidget = w)}
	onEntered={() => {
		searchWidget?.grab_focus?.();
		if (dialogWidget) {
			announce(
				dialogWidget,
				`Keybinds cheat sheet opened, ${allBinds.length} shortcuts available`,
				'medium'
			);
		}
	}}
>
	{#snippet children()}
		<!-- Header -->
		<centerbox>
			<box type="start" spacing={10} valign="center">
				<box class="kh-icon-badge" width-request={34} height-request={34} hexpand={false} vexpand={false} halign="center" valign="center">
					<MatIcon name="keyboard_command_key" size={18} center class="shell-primary-icon" />
				</box>
				<box orientation="vertical" spacing={1}>
					<label xalign={0} class="shell-pop-title" accessible-role="heading" aria-level={2}>
						Keyboard Shortcuts
					</label>
					<label xalign={0} class="shell-pop-sub shell-num">
						{filteredBinds.length} of {allBinds.length} bindings · {sourceStatus}
					</label>
				</box>
			</box>
			<box type="end" spacing={6} valign="center">
				<button
					class="shell-icon-btn sm"
					focusable
					sensitive={!loading && hasCompositorKeybinds}
					aria-label="Reload compositor keybinds"
					tooltip={hasCompositorKeybinds
						? loading
							? 'Loading keybinds…'
							: 'Reload compositor keybinds'
						: 'No compositor keybinds provider active'}
					onclick={() => void loadLiveKeybinds()}
				>
					<MatIcon name="refresh" size={15} />
				</button>
				<button
					class="shell-icon-btn sm"
					focusable
					aria-label="Close keybinds cheat sheet"
					tooltip="Close (Escape)"
					onclick={() => closeKeybindsHud()}
				>
					<MatIcon name="close" size={16} />
				</button>
			</box>
		</centerbox>

		<!-- Search Input -->
		<searchentry
			{@attach ref((w) => (searchWidget = w))}
			class="shell-entry"
			hexpand
			placeholder-text="Filter by key combo, action, or description…"
			aria-label="Filter keyboard shortcuts"
			value={query}
			onfocus={() => {
				if (inputMode?.tabletMode) {
					void inputMode.showOsk?.()?.catch(() => {});
				}
			}}
			onstop-search={() => closeKeybindsHud()}
			oninput={(v: string) => (query = v)}
		/>

		<!-- Category Filter Chips -->
		<scrolledwindow vscrollbar-policy="never" hscrollbar-policy="automatic">
			<box
				spacing={5}
				valign="center"
				accessible-role="tab-list"
				aria-label="Shortcut categories"
				{@attach rovingTabIndex({ orientation: 'horizontal', wrap: true })}
			>
				{#each categories as cat (cat)}
					{@const selected = effectiveCategory === cat}
					<button
						class="shell-chip sm"
						class:on={selected}
						focusable
						role="tab"
						aria-selected={selected}
						aria-label={`Category ${cat}`}
						onclick={() => {
							selectedCategory = cat;
							announce(dialogWidget, `Showing ${cat} shortcuts`, 'low');
						}}
					>
						{cat}
					</button>
				{/each}
			</box>
		</scrolledwindow>

		<!-- Categorized Keybinds List -->
		<scrolledwindow height-request={listHeight} vscrollbar-policy="automatic" hscrollbar-policy="never">
			<box orientation="vertical" spacing={10} valign="start">
				{#if loading && allBinds.length === 0}
					<EmptyState icon="hourglass_top" iconSize={18} title="Loading compositor keybindings…" margin={24} />
				{:else if groupedBinds.length === 0}
					<EmptyState icon="search_off" iconSize={26} title="No matching keybindings" margin={28}>
						{#snippet action()}
							{#if query.trim().length > 0 || effectiveCategory !== 'All'}
								<button
									class="shell-chip sm"
									focusable
									aria-label="Clear search and category filter"
									onclick={() => {
										query = '';
										selectedCategory = 'All';
										searchWidget?.grab_focus?.();
									}}
								>
									Clear filter
								</button>
							{/if}
						{/snippet}
					</EmptyState>
				{:else}
					{#each groupedBinds as [category, binds] (category)}
						<box class="shell-card compact" orientation="vertical" spacing={6}>
							<centerbox>
								<label type="start" class="shell-section-label">{category.toUpperCase()}</label>
								<label type="end" class="shell-pop-sub shell-num">{binds.length}</label>
							</centerbox>

							<grid column-homogeneous column-spacing={6} row-spacing={4}>
								{#each binds as bind, idx (bind.id)}
									{@const caps = splitKeycaps(bind.combo)}
									{@const isCopied = copyFb.isCopied(bind.id)}
									<button
										col={idx % columns}
										row={Math.floor(idx / columns)}
										class="kh-bind-btn"
										class:copied={isCopied}
										focusable
										aria-label={`${bind.combo}: ${bind.description || bind.action}${bind.allowWhenLocked ? ', available when locked' : ''}. Activate to copy shortcut.`}
										tooltip={`${bind.action || bind.description}${bind.allowWhenLocked ? ' · Available when locked' : ''} (Click to copy "${bind.combo}")`}
										onclick={() => activateBind(bind)}
									>
										<box spacing={8} valign="center" hexpand>
											<box orientation="vertical" spacing={1} hexpand valign="center">
												<label xalign={0} class="kh-desc" ellipsize="end" max-width-chars={28}>
													{bind.description || bind.action}
												</label>
												{#if bind.description && bind.action && bind.description !== bind.action}
													<label xalign={0} class="shell-pop-sub kh-action-mono" ellipsize="end" max-width-chars={32}>
														{bind.action}
													</label>
												{/if}
											</box>

											<box spacing={3} valign="center" halign="end">
												{#if bind.allowWhenLocked}
													<MatIcon name="lock_open" size={12} class="shell-muted" />
												{/if}
												{#each caps as cap, ci (`${bind.id}-${ci}`)}
													<label class="kh-keycap shell-num">{cap}</label>
												{/each}
											</box>
										</box>
									</button>
								{/each}
							</grid>
						</box>
					{/each}
				{/if}
			</box>
		</scrolledwindow>

		<centerbox class="kh-footer">
			<label type="start" class={copyFb.copiedValue ? 'kh-copied-label' : 'shell-pop-sub'}>
				{copyFb.copiedValue ? `Copied "${copyFb.copiedValue}" to clipboard` : 'Click or press Enter on any binding to copy combo'}
			</label>
			<label type="end" class="shell-pop-sub">Esc Dismiss</label>
		</centerbox>
	{/snippet}
</OverlayShell>
