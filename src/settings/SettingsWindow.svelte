<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import type {
		ResolvedSettingsPage,
		SettingFieldBase,
		SettingsCategoryDef,
		ShellHost
	} from '#host';
	import { blurTarget, setup, SignalScope } from '#gtk';
	import { applyA11yToWindow, MatIcon, ShellBoundary } from '#ui';
	import SettingsFieldRow from './SettingsFieldRow.svelte';
	import SystemPages from './SystemPages.svelte';

	let {
		host,
		open = false,
		initialPage = null,
		initialAnchor = null,
		onClose
	}: {
		host: ShellHost;
		open?: boolean;
		initialPage?: string | null;
		initialAnchor?: string | null;
		onClose?: () => void;
	} = $props();

	let registryRev = $state(0);
	let valueRev = $state(0);
	let searchQuery = $state('');
	let selectedPageId = $state<string>('look-and-feel/theme');
	let highlightedAnchor = $state<string | null>(null);
	let loadedPanes = $state<Record<string, any>>({});
	let winWidget: any = null;
	let winWidth = $state(860);
	let mobilePane = $state<'list' | 'detail'>('list');

	const isCompact = $derived(winWidth > 0 && winWidth < 740);
	const showRail = $derived(!isCompact || mobilePane === 'list');
	const showDetail = $derived(!isCompact || mobilePane === 'detail');
	const detailColumnWidth = $derived.by(() => {
		const avail = isCompact ? winWidth - 28 : winWidth - 256 - 56;
		return Math.max(300, Math.min(760, avail > 0 ? avail : 720));
	});

	const paneCache = new Map<string, any>();

	onMount(() => {
		const unsubReg = host.settings.subscribe(() => {
			registryRev++;
		});
		const unsubSet = host.on('host:setting-changed', () => {
			valueRev++;
		});
		const unsubCfg = host.on('host:config-applied', () => {
			valueRev++;
			registryRev++;
		});
		return () => {
			unsubReg();
			unsubSet();
			unsubCfg();
		};
	});

	$effect(() => {
		if (initialPage) {
			selectedPageId = initialPage;
			mobilePane = 'detail';
		}
		if (initialAnchor) {
			highlightedAnchor = initialAnchor;
		}
	});

	const resolvedPages = $derived.by<ResolvedSettingsPage[]>(() => {
		void registryRev;
		return host.settings.getResolvedPages();
	});

	// Always include built-in System pages even if no module contributes to them
	const allCategories = $derived.by(() => {
		void registryRev;
		const pages = resolvedPages;
		const byCat = new Map<string, { category: SettingsCategoryDef; pages: ResolvedSettingsPage[] }>();
		for (const rp of pages) {
			const existing = byCat.get(rp.category.id);
			if (existing) {
				existing.pages.push(rp);
			} else {
				byCat.set(rp.category.id, { category: rp.category, pages: [rp] });
			}
		}
		const cats = host.settings.getCategories();
		const sysCat = cats.find((c) => c.id === 'system');
		const pagesMap = host.settings.getPagesMap();
		if (sysCat) {
			const entry = byCat.get('system') ?? { category: sysCat, pages: [] };
			for (const sysId of ['system/modules', 'system/about']) {
				if (!entry.pages.some((p) => p.page.id === sysId)) {
					const def = pagesMap.get(sysId);
					if (def) {
						entry.pages.push({
							page: def,
							category: sysCat,
							panes: [],
							groups: [],
							summaryLoaders: []
						});
					}
				}
			}
			byCat.set('system', entry);
		}
		return [...byCat.values()].sort((a, b) => a.category.order - b.category.order);
	});

	const allPagesFlat = $derived(allCategories.flatMap((c) => c.pages));

	const activePage = $derived.by<ResolvedSettingsPage | null>(() => {
		const found = allPagesFlat.find((p) => p.page.id === selectedPageId);
		return found ?? allPagesFlat[0] ?? null;
	});

	const searchHits = $derived.by(() => {
		void registryRev;
		const q = searchQuery.trim();
		if (!q) return [];
		return host.settings.search(q, 24);
	});

	// Lazy-load any custom `presentation="settings"` panes for the active page
	$effect(() => {
		const page = activePage;
		if (!page || !open) return;
		for (const pane of page.panes) {
			const key = `${pane.moduleId}:${pane.id}`;
			if (paneCache.has(key)) {
				const cached = paneCache.get(key);
				untrack(() => {
					if (loadedPanes[key] !== cached) {
						loadedPanes = { ...loadedPanes, [key]: cached };
					}
				});
				continue;
			}
			void pane
				.load()
				.then((mod) => {
					const comp = mod?.default ?? mod;
					if (comp) {
						paneCache.set(key, comp);
						untrack(() => {
							loadedPanes = { ...loadedPanes, [key]: comp };
						});
					}
				})
				.catch((err) => {
					console.error(`[settings] Failed to load pane "${key}":`, err);
				});
		}
	});

	function getFieldValue(moduleId: string, field: SettingFieldBase<any>): unknown {
		void valueRev;
		if (field.get) {
			const ctx = host.getModuleContext(moduleId);
			if (ctx) {
				try {
					return field.get(ctx);
				} catch {
					// fall through
				}
			}
		}
		return host.getSetting(moduleId, field.key, field.defaultValue);
	}

	function isFieldModified(moduleId: string, field: SettingFieldBase<any>): boolean {
		if (field.source !== 'owned') return false;
		const cur = getFieldValue(moduleId, field);
		return cur !== undefined && field.defaultValue !== undefined && cur !== field.defaultValue;
	}

	async function handleFieldChange(moduleId: string, field: SettingFieldBase<any>, next: unknown) {
		if (field.set) {
			const ctx = host.getModuleContext(moduleId);
			if (ctx) {
				await field.set(next, ctx);
			}
		}
		if (field.source === 'owned') {
			await host.setSetting(moduleId, field.key, next);
		}
		valueRev++;
	}

	async function handleFieldReset(moduleId: string, field: SettingFieldBase<any>) {
		if (field.source !== 'owned') return;
		await host.resetSetting(moduleId, field.key, field.defaultValue);
		if (field.set && field.defaultValue !== undefined) {
			const ctx = host.getModuleContext(moduleId);
			if (ctx) await field.set(field.defaultValue, ctx);
		}
		valueRev++;
	}

	async function handleFieldAction(moduleId: string, field: SettingFieldBase<any>) {
		const ctx = host.getModuleContext(moduleId);
		if (ctx && field.onAction) {
			await field.onAction(ctx);
			valueRev++;
		}
	}

	function pageSummaryText(rp: ResolvedSettingsPage): string {
		void valueRev;
		for (const loader of rp.summaryLoaders) {
			const ctx = host.getModuleContext(loader.moduleId);
			if (!ctx) continue;
			try {
				const s = loader.fn(ctx);
				if (s) return s;
			} catch {
				// ignore
			}
		}
		return rp.page.description;
	}

	function rowPos(idx: number, total: number): 'single' | 'first' | 'middle' | 'last' {
		if (total <= 1) return 'single';
		if (idx === 0) return 'first';
		if (idx === total - 1) return 'last';
		return 'middle';
	}

	const attachWindow = setup((w: any) => {
		winWidget = w;
		applyA11yToWindow(w);
		const scope = new SignalScope();
		const syncWidth = () => {
			const allocW = Number(w.get_width?.() ?? w.get_default_size?.()?.[0] ?? 0);
			if (allocW > 0 && allocW !== winWidth) winWidth = allocW;
		};
		scope.connect(w, 'notify::default-width', syncWidth);
		scope.connect(w, 'map', () => {
			syncWidth();
			const surf = w.get_surface?.();
			if (surf) {
				scope.connect(surf, 'notify::width', syncWidth);
			}
		});
		scope.connect(w, 'close-request', () => {
			onClose?.();
			return true; // keep reusable window hidden rather than destroying host
		});
		return () => {
			scope.dispose();
			if (winWidget === w) winWidget = null;
		};
	});

	$effect(() => {
		if (winWidget && open) {
			winWidget.present?.();
		}
	});
</script>

{#if open}
	<window
		{@attach attachWindow}
		{@attach blurTarget('modal')}
		class={`shell-settings-window${isCompact ? ' compact' : ''}`}
		title="Settings"
		decorated={false}
		default-width={860}
		default-height={620}
		resizable={true}
	>
		<box class="m3-settings-shell" hexpand vexpand>
			{#if showRail}
			<!-- Left Android Material 3 Navigation Rail -->
			<box
				class="m3-settings-rail"
				orientation="vertical"
				width-request={isCompact ? undefined : 256}
				hexpand={isCompact}
				vexpand
			>
				<windowhandle hexpand>
					<box class="m3-rail-header" spacing={8} valign="center">
						<label label="Settings" xalign={0} class="m3-rail-title" hexpand />
						{#if isCompact}
							<button
								class="m3-win-close"
								focusable
								hexpand={false}
								vexpand={false}
								width-request={32}
								height-request={32}
								tooltip="Close Settings"
								aria-label="Close Settings"
								onclick={() => onClose?.()}
							>
								<MatIcon name="close" size={16} />
							</button>
						{/if}
					</box>
				</windowhandle>

				<searchentry
					class="m3-rail-search"
					placeholder="Search settings…"
					text={searchQuery}
					aria-label="Search settings"
					onsearch-changed={(w: any) => {
						searchQuery = String(w.get_text?.() ?? '');
					}}
				/>

				<scrolledwindow vexpand hscrollbar-policy="never">
					<box orientation="vertical" spacing={4}>
						{#if searchQuery.trim().length > 0}
							{#if searchHits.length === 0}
								<box class="m3-empty-state" orientation="vertical" spacing={6} halign="center">
									<MatIcon name="search_off" size={28} class="shell-muted" />
									<label label={`No settings match "${searchQuery.trim()}"`} wrap />
								</box>
							{:else}
								<label label={`RESULTS (${searchHits.length})`} xalign={0} class="m3-cat-heading" />
								{#each searchHits as hit (`${hit.pageId}:${hit.anchorKey ?? hit.title}`)}
									<button
										class="m3-nav-item"
										focusable
										onclick={() => {
											selectedPageId = hit.pageId;
											highlightedAnchor = hit.anchorKey ?? null;
											searchQuery = '';
											mobilePane = 'detail';
										}}
									>
										<box spacing={10} valign="center">
											<box
												class={`m3-cat-badge m3-cat-${hit.categoryColor}`}
												hexpand={false}
												vexpand={false}
												width-request={34}
												height-request={34}
												valign="center"
												halign="center"
											>
												<MatIcon name={hit.pageIcon} size={17} center />
											</box>
											<box orientation="vertical" spacing={1} hexpand>
												<label label={hit.title} xalign={0} class="m3-nav-title" ellipsize="end" />
												<label label={`${hit.categoryLabel} › ${hit.pageLabel}`} xalign={0} class="m3-nav-sub" ellipsize="end" />
											</box>
										</box>
									</button>
								{/each}
							{/if}
						{:else}
							{#each allCategories as section (section.category.id)}
								<label label={section.category.label.toUpperCase()} xalign={0} class="m3-cat-heading" />
								{#each section.pages as rp (rp.page.id)}
									<button
										class={`m3-nav-item${activePage?.page.id === rp.page.id ? ' active' : ''}`}
										focusable
										aria-current={activePage?.page.id === rp.page.id ? 'page' : undefined}
										onclick={() => {
											selectedPageId = rp.page.id;
											highlightedAnchor = null;
											mobilePane = 'detail';
										}}
									>
										<box spacing={10} valign="center">
											<box
												class={`m3-cat-badge m3-cat-${rp.category.color}`}
												hexpand={false}
												vexpand={false}
												width-request={34}
												height-request={34}
												valign="center"
												halign="center"
											>
												<MatIcon name={rp.page.icon} size={17} center />
											</box>
											<box orientation="vertical" spacing={1} hexpand>
												<label label={rp.page.label} xalign={0} class="m3-nav-title" ellipsize="end" />
												<label label={pageSummaryText(rp)} xalign={0} class="m3-nav-sub" ellipsize="end" />
											</box>
										</box>
									</button>
								{/each}
							{/each}
						{/if}
					</box>
				</scrolledwindow>
			</box>
			{/if}

			{#if showDetail}
			<!-- Right Fluid Detail Pane (Adw.Clamp-style centered reading column) -->
			<scrolledwindow class="m3-detail-scroll" hexpand vexpand hscrollbar-policy="never">
				<box
					class="m3-detail-body"
					orientation="vertical"
					spacing={16}
					halign="center"
					hexpand={false}
					width-request={detailColumnWidth}
				>
					{#if activePage}
						<windowhandle hexpand>
							<box class="m3-page-hero" spacing={14} valign="center" hexpand>
								{#if isCompact}
									<button
										class="m3-reset-btn"
										focusable
										hexpand={false}
										vexpand={false}
										width-request={34}
										height-request={34}
										tooltip="All Settings"
										aria-label="Back to Settings list"
										onclick={() => {
											mobilePane = 'list';
										}}
									>
										<MatIcon name="arrow_back" size={16} />
									</button>
								{/if}
								<box
									class={`m3-cat-badge-lg m3-cat-${activePage.category.color}`}
									hexpand={false}
									vexpand={false}
									width-request={44}
									height-request={44}
									valign="center"
									halign="center"
								>
									<MatIcon name={activePage.page.icon} size={22} center />
								</box>
								<box orientation="vertical" spacing={3} hexpand>
									<label label={activePage.category.label.toUpperCase()} xalign={0} class="m3-page-crumb" />
									<label label={activePage.page.label} xalign={0} class="m3-page-title" />
									<label label={activePage.page.description} xalign={0} class="m3-page-desc" wrap />
								</box>
								<button
									class="m3-win-close"
									focusable
									hexpand={false}
									vexpand={false}
									width-request={32}
									height-request={32}
									valign="start"
									tooltip="Close Settings"
									aria-label="Close Settings"
									onclick={() => onClose?.()}
								>
									<MatIcon name="close" size={16} />
								</button>
							</box>
						</windowhandle>

						{#if activePage.page.id === 'system/modules' || activePage.page.id === 'system/about'}
							<SystemPages {host} pageId={activePage.page.id} />
						{/if}

						<!-- Custom `presentation="settings"` Panes -->
						{#each activePage.panes as pane (`${pane.moduleId}:${pane.id}`)}
							{@const PaneComp = loadedPanes[`${pane.moduleId}:${pane.id}`]}
							{@const modCtx = host.getModuleContext(pane.moduleId)}
							{#if PaneComp}
								<box class="m3-pane-card" orientation="vertical" spacing={8}>
									<ShellBoundary name={pane.title ?? pane.moduleId} variant="card">
										<PaneComp presentation="settings" ctx={modCtx} />
									</ShellBoundary>
								</box>
							{/if}
						{/each}

						<!-- Auto-Rendered Material 3 Expressive Preference Groups -->
						{#each activePage.groups as group (`${group.moduleId}:${group.id}`)}
							{@const modCtx = host.getModuleContext(group.moduleId)}
							{@const modValues = host.getModuleSettings(group.moduleId)}
							{@const visibleFields = group.fields.filter((f) => !f.visible || f.visible(modValues, modCtx))}
							{#if visibleFields.length > 0}
								<box class="m3-group-section" orientation="vertical" spacing={2}>
									<label label={group.title.toUpperCase()} xalign={0} class="m3-group-title" />
									{#each visibleFields as field, idx (`${group.moduleId}.${field.key}`)}
										<SettingsFieldRow
											{field}
											value={getFieldValue(group.moduleId, field)}
											position={rowPos(idx, visibleFields.length)}
											highlighted={highlightedAnchor === `${group.moduleId}.${field.key}`}
											disabled={Boolean(field.disabled?.(modValues, modCtx))}
											isModified={isFieldModified(group.moduleId, field)}
											onChange={(next) => void handleFieldChange(group.moduleId, field, next)}
											onReset={() => void handleFieldReset(group.moduleId, field)}
											onAction={() => void handleFieldAction(group.moduleId, field)}
										/>
									{/each}
								</box>
							{/if}
						{/each}
					{/if}
				</box>
			</scrolledwindow>
			{/if}
		</box>
	</window>
{/if}
