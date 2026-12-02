<script lang="ts">
	import type { CompositorContract, KeybindEntry } from '#modules/niri/types';
	import type { InputModeContract } from '#modules/tablet-sensors/types';
	import {
		announce,
		blurTarget,
		copyToClipboard,
		focusTrap,
		getGI,
		rovingTabIndex,
		setup,
		shortcut
	} from '#gtk';
	import type { ModuleContext } from '#host';
	import { createModalTransition, MatIcon } from '#ui';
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
	const isTablet = $derived(Boolean(inputMode?.tabletMode));
	const dialogWidth = $derived.by(() => {
		let monWidth = 1920;
		try {
			const Gdk = getGI('Gdk', '4.0');
			const targetMon =
				monitor ?? Gdk?.Display?.get_default?.()?.get_monitors?.()?.get_item?.(0);
			const geom = targetMon?.get_geometry?.();
			if (geom && Number(geom.width) > 0) {
				monWidth = Number(geom.width);
			}
		} catch {
			// Fallback to desktop default
		}
		return Math.max(280, Math.min(720, monWidth - 32));
	});

	let hudState = $state(getKeybindsHudState());
	let rawCompositorBinds = $state<KeybindEntry[]>([]);
	let loading = $state(false);
	let query = $state('');
	let selectedCategory = $state('All');

	let dialogWidget: any = null;
	let searchWidget: any = null;
	let loadSeq = 0;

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
			modalTransition.dispose();
		};
	});

	$effect(() => {
		const open = isOpen;
		void hudState.openSeq;
		if (open) {
			query = '';
			selectedCategory = 'All';
			void loadLiveKeybinds();
		}
		modalTransition.syncOpen(open);
	});

	const allBinds = $derived<MergedKeybindEntry[]>(mergeKeybinds(rawCompositorBinds, resolvedCtx));

	const categories = $derived.by(() => {
		const cats = new Set<string>();
		for (const b of allBinds) cats.add(b.category);
		return ['All', ...[...cats].sort((a, b) => a.localeCompare(b))];
	});

	const filteredBinds = $derived.by(() => {
		const q = query.trim().toLowerCase();
		const tokens = q ? q.split(/\s+/).filter(Boolean) : [];
		return allBinds.filter((b) => {
			if (selectedCategory !== 'All' && b.category !== selectedCategory) return false;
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

	async function loadLiveKeybinds() {
		const seq = ++loadSeq;
		if (!compositor?.keybinds?.listKeybinds) {
			rawCompositorBinds = [];
			return;
		}
		loading = true;
		try {
			const list = await compositor.keybinds.listKeybinds();
			if (seq !== loadSeq) return;
			rawCompositorBinds = Array.isArray(list) ? list : [];
		} catch {
			if (seq === loadSeq) rawCompositorBinds = [];
		} finally {
			if (seq === loadSeq) loading = false;
		}
	}

	function activateBind(bind: MergedKeybindEntry) {
		copyToClipboard(bind.combo);
		announce(
			dialogWidget,
			`Copied shortcut ${bind.combo}: ${bind.description || bind.action}`,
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
		layer="overlay"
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

			<box type="overlay" halign="center" valign="center">
				<box
					{@attach attachDialog}
					{@attach blurTarget('modal')}
					{@attach attachFocusTrap}
					class="kh-dialog"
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
									{filteredBinds.length} of {allBinds.length} bindings{compositor?.keybinds ? ' · Live compositor + shell' : ' · Shell bindings'}
								</label>
							</box>
						</box>
						<box type="end" spacing={6} valign="center">
							<button
								class="shell-icon-btn sm"
								focusable
								aria-label="Reload compositor keybinds"
								tooltip="Reload keybinds"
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
								{@const selected = selectedCategory === cat}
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
					<scrolledwindow height-request={420} vscrollbar-policy="automatic" hscrollbar-policy="never">
						<box orientation="vertical" spacing={10} valign="start">
							{#if loading && allBinds.length === 0}
								<box spacing={8} halign="center" margin={24}>
									<MatIcon name="hourglass_top" size={18} class="shell-muted" />
									<label class="shell-muted">Loading compositor keybindings…</label>
								</box>
							{:else if groupedBinds.length === 0}
								<box orientation="vertical" spacing={6} halign="center" margin={28}>
									<MatIcon name="search_off" size={26} class="shell-muted" />
									<label class="shell-muted">No matching keybindings</label>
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
												<button
													col={idx % 2}
													row={Math.floor(idx / 2)}
													class="kh-bind-btn"
													focusable
													aria-label={`${bind.combo}: ${bind.description || bind.action}${bind.allowWhenLocked ? ', available when locked' : ''}. Activate to copy shortcut.`}
													tooltip={`${bind.action} (Click to copy "${bind.combo}")`}
													onclick={() => activateBind(bind)}
												>
													<box spacing={8} valign="center" hexpand>
														<box orientation="vertical" spacing={1} hexpand valign="center">
															<label xalign={0} class="kh-desc" ellipsize="end" max-width-chars={28}>
																{bind.description || bind.action}
															</label>
															{#if bind.description && bind.description !== bind.action}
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
						<label type="start" class="shell-pop-sub">Click or press Enter on any binding to copy combo</label>
						<label type="end" class="shell-pop-sub">Esc Dismiss</label>
					</centerbox>
				</box>
			</box>
		</overlay>
	</window>
{/if}
