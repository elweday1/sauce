<script lang="ts">
	import { untrack } from 'svelte';
	import type { CompositorContract, InputModeContract, KeybindEntry } from './deps.types.ts';
	import { clipboard, monitors } from '#sys/desktop';
	import { announce, focusTrap, rovingTabIndex, shortcut } from '#ui/a11y';
	import { setup } from '#ui/surface';
	import { blurTarget } from '#ui/theme';
	import type { ModuleContext } from '#host';
	import { createModalTransition, getA11yStore, MatIcon } from '#ui';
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
	const a11yStore = getA11yStore();
	const isTablet = $derived(Boolean(a11yStore.current.largeTargets));
	const hasCompositorKeybinds = $derived(Boolean(compositor?.keybinds?.listKeybinds));

	const monitorMetrics = $derived.by(() => {
		let monWidth = 1920;
		let monHeight = 1080;
		try {
			const geom = monitor?.get_geometry?.() ?? monitors.primary?.geometry;
			if (geom && Number(geom.width) > 0) {
				monWidth = Number(geom.width);
			}
			if (geom && Number(geom.height) > 0) {
				monHeight = Number(geom.height);
			}
		} catch {
			// Fallback to desktop default
		}
		return {
			dialogWidth: Math.max(280, Math.min(720, monWidth - 32)),
			listHeight: Math.max(220, Math.min(420, monHeight - 240))
		};
	});
	const dialogWidth = $derived(monitorMetrics.dialogWidth);
	const listHeight = $derived(monitorMetrics.listHeight);
	const columns = $derived(dialogWidth >= 560 ? 2 : 1);

	let hudState = $state(getKeybindsHudState());
	let rawCompositorBinds = $state<KeybindEntry[]>([]);
	let loading = $state(false);
	let loadError = $state(false);
	let query = $state('');
	let selectedCategory = $state('All');
	let copiedId = $state<string | null>(null);
	let copiedCombo = $state<string | null>(null);

	let dialogWidget: any = null;
	let searchWidget: any = null;
	let loadSeq = 0;
	let copiedTimer: ReturnType<typeof setTimeout> | null = null;

	function clearCopiedFeedback() {
		if (copiedTimer !== null) {
			clearTimeout(copiedTimer);
			copiedTimer = null;
		}
		copiedId = null;
		copiedCombo = null;
	}

	const isOpen = $derived(hudState.open);
	let mounted = $state(false);
	let entered = $state(false);
	let exiting = $state(false);

	const modalTransition = createModalTransition(
		{
			getOpen: () => isOpen,
			setWindowVisible: (v) => {
				mounted = v;
			},
			getWindowVisible: () => mounted,
			setEntered: (v) => {
				entered = v;
			},
			setClosing: (v) => {
				exiting = v;
			},
			getClosing: () => exiting
		},
		{
			enterDurationMs: 185,
			exitDurationMs: 175,
			spring: true,
			onEntered: () => {
				searchWidget?.grab_focus?.();
				if (dialogWidget) {
					announce(
						dialogWidget,
						`Keybinds cheat sheet opened, ${allBinds.length} shortcuts available`,
						'medium'
					);
				}
			}
		}
	);

	$effect(() => {
		const unsub = subscribeKeybindsHudState((next) => {
			hudState = next;
		});
		return () => {
			unsub();
			loadSeq++;
			clearCopiedFeedback();
			modalTransition.dispose();
		};
	});

	$effect(() => {
		const open = isOpen;
		void hudState.openSeq;
		untrack(() => {
			if (open) {
				query = '';
				selectedCategory = 'All';
				clearCopiedFeedback();
				void loadLiveKeybinds();
			} else {
				loadSeq++;
				loading = false;
				clearCopiedFeedback();
			}
			modalTransition.syncOpen(open);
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
		clearCopiedFeedback();
		copiedId = bind.id;
		copiedCombo = copyValue;
		copiedTimer = setTimeout(() => {
			copiedTimer = null;
			copiedId = null;
			copiedCombo = null;
		}, 1600);
		announce(
			dialogWidget,
			isUnbound
				? `Copied action command ${copyValue}: ${bind.description || bind.action}`
				: `Copied shortcut ${bind.combo}: ${bind.description || bind.action}`,
			'medium'
		);
	}

	const attachDialog = setup((w: any) => {
		dialogWidget = w;
		const disposeTrans = modalTransition.attachDialog(w);
		return () => {
			if (typeof disposeTrans === 'function') disposeTrans();
			if (dialogWidget === w) dialogWidget = null;
		};
	});

	const attachSearch = setup((w: any) => {
		searchWidget = w;
		return () => {
			if (searchWidget === w) searchWidget = null;
		};
	});

	const attachEscape = shortcut('Escape', () => {
		if (!isOpen) return false;
		closeKeybindsHud();
		return true;
	});
	const attachFocusTrap = focusTrap({
		onEscape: () => closeKeybindsHud(),
		autoFocus: false,
		active: () => isOpen
	});
</script>

{#if mounted}
	<window
		{@attach modalTransition.attachWindow}
		{@attach attachEscape}
		class={['kh-window', { 'tablet-mode': isTablet }]}
		namespace="shell-keybinds-hud"
		layer="top"
		anchor="top bottom left right"
		exclusivity="ignore"
		keymode={isOpen && !exiting ? 'exclusive' : 'none'}
		{monitor}
		decorated={false}
	>
		<overlay hexpand vexpand>
			<button
				class="kh-scrim"
				class:entered
				class:exiting
				hexpand
				vexpand
				halign="fill"
				valign="fill"
				focusable={false}
				aria-label="Dismiss keybinds cheat sheet"
				onclick={() => closeKeybindsHud()}
			/>

			<fixed type="overlay" overflow="visible" halign="center" valign="center" {@attach modalTransition.attachStage}>
				<box
					{@attach attachDialog}
					{@attach blurTarget('modal')}
					{@attach attachFocusTrap}
					class="shell-surface-popover kh-dialog"
					class:entered
					class:exiting
					orientation="vertical"
					spacing={10}
					width-request={dialogWidth}
					accessible-role="dialog"
					aria-modal={true}
					aria-label="Keyboard shortcuts cheat sheet"
				>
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
						{@attach attachSearch}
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
									accessible-role="tab"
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
								<box spacing={8} halign="center" margin={24}>
									<MatIcon name="hourglass_top" size={18} class="shell-muted" />
									<label class="shell-muted">Loading compositor keybindings…</label>
								</box>
							{:else if groupedBinds.length === 0}
								<box orientation="vertical" spacing={8} halign="center" margin={28}>
									<MatIcon name="search_off" size={26} class="shell-muted" />
									<label class="shell-muted">No matching keybindings</label>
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
								</box>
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
												{@const isCopied = copiedId === bind.id}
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
						<label type="start" class={copiedCombo ? 'kh-copied-label' : 'shell-pop-sub'}>
							{copiedCombo ? `Copied "${copiedCombo}" to clipboard` : 'Click or press Enter on any binding to copy combo'}
						</label>
						<label type="end" class="shell-pop-sub">Esc Dismiss</label>
					</centerbox>
				</box>
			</fixed>
		</overlay>
	</window>
{/if}
