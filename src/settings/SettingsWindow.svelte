<script lang="ts">
	import { onMount, untrack } from 'svelte';
	import type {
		ResolvedSettingsPage,
		SettingFieldBase,
		SettingsCategoryDef,
		ShellHost
	} from '#host';
	import { createToastController } from '#ui/motion';
	import { setup, SignalScope } from '#ui/surface';
	import { applyA11yToWindow, MatIcon, ShellBoundary } from '#ui';
	import SettingsFieldRow from './SettingsFieldRow.svelte';
	import SystemPages from './SystemPages.svelte';
	import ThemeStudioPage from './ThemeStudioPage.svelte';

	let {
		host,
		open = false,
		openSeq = 0,
		initialPage = null,
		initialAnchor = null,
		initialSearch = null,
		onClose
	}: {
		host: ShellHost;
		open?: boolean;
		openSeq?: number;
		initialPage?: string | null;
		initialAnchor?: string | null;
		initialSearch?: string | null;
		onClose?: () => void;
	} = $props();

	let registryRev = $state(0);
	let valueRev = $state(0);
	let searchQuery = $state('');
	let selectedPageId = $state<string>('look-and-feel/theme');
	let highlightedAnchor = $state<string | null>(null);
	let loadedPanes = $state<Record<string, any>>({});
	let paneErrors = $state<Record<string, string>>({});
	let winWidget: any = null;
	let searchWidget: any = null;
	let winWidth = $state(1080);
	let mobilePane = $state<'list' | 'detail'>('list');
	let themeBlurEnabled = $state(true);
	let reduceTransparency = $state(Boolean(untrack(() => host.config.theme.reduceTransparency)));
	const blurEnabled = $derived(themeBlurEnabled && !reduceTransparency);

	const isCompact = $derived(winWidth > 0 && winWidth < 740);
	const showRail = $derived(!isCompact || mobilePane === 'list');
	const showDetail = $derived(!isCompact || mobilePane === 'detail');

	const paneCache = new Map<string, any>();

	function refreshThemeBlurState(): void {
		reduceTransparency = Boolean(host.config.theme.reduceTransparency);
		void host.ipc
			.dispatch({ target: 'theme', method: 'status', args: [] })
			.then((res) => {
				const snap = res?.ok && res.result && typeof res.result === 'object' ? (res.result as any) : null;
				const matBlur = snap?.manifest?.material?.blur;
				if (matBlur && typeof matBlur.enabled === 'boolean') {
					themeBlurEnabled = matBlur.enabled;
				}
			})
			.catch(() => {});
	}

	onMount(() => {
		refreshThemeBlurState();
		const unsubReg = host.settings.subscribe(() => {
			registryRev++;
		});
		const unsubSet = host.on('host:setting-changed', (ev: any) => {
			valueRev++;
			if (ev?.moduleId === 'theme') refreshThemeBlurState();
		});
		const unsubTheme = host.on('host:theme-changed', (ev: any) => {
			valueRev++;
			reduceTransparency = Boolean(host.config.theme.reduceTransparency);
			if (typeof ev?.blur === 'boolean') {
				themeBlurEnabled = ev.blur;
			} else if (typeof ev?.manifest?.material?.blur?.enabled === 'boolean') {
				themeBlurEnabled = ev.manifest.material.blur.enabled;
			}
		});
		const unsubCfg = host.on('host:config-applied', () => {
			valueRev++;
			registryRev++;
			refreshThemeBlurState();
		});
		const unsubEn = host.on('host:module-enabled', () => {
			registryRev++;
		});
		const unsubDis = host.on('host:module-disabled', () => {
			registryRev++;
		});
		const unsubQuar = host.on('host:module-quarantined', () => {
			registryRev++;
		});
		return () => {
			unsubReg();
			unsubSet();
			unsubTheme();
			unsubCfg();
			unsubEn();
			unsubDis();
			unsubQuar();
		};
	});

	$effect(() => {
		void openSeq;
		if (initialPage) {
			selectedPageId = initialPage;
			mobilePane = 'detail';
		}
		if (initialAnchor) {
			highlightedAnchor = initialAnchor;
		}
		if (initialSearch !== null && initialSearch !== undefined) {
			searchQuery = initialSearch;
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
		const pagesMap = host.settings.getPagesMap();
		const ensureBuiltinPage = (catId: string, pageId: string) => {
			const cat = cats.find((c) => c.id === catId);
			const def = pagesMap.get(pageId);
			if (!cat || !def) return;
			const entry = byCat.get(catId) ?? { category: cat, pages: [] };
			if (!entry.pages.some((p) => p.page.id === pageId)) {
				entry.pages.push({
					page: def,
					category: cat,
					panes: [],
					groups: [],
					summaryLoaders: []
				});
				entry.pages.sort((a, b) => a.page.order - b.page.order);
			}
			byCat.set(catId, entry);
		};
		ensureBuiltinPage('look-and-feel', 'look-and-feel/theme');
		ensureBuiltinPage('system', 'system/modules');
		ensureBuiltinPage('system', 'system/about');
		return [...byCat.values()].sort((a, b) => a.category.order - b.category.order);
	});

	const allPagesFlat = $derived(allCategories.flatMap((c) => c.pages));

	const activePage = $derived.by<ResolvedSettingsPage | null>(() => {
		const found = allPagesFlat.find((p) => p.page.id === selectedPageId);
		return found ?? allPagesFlat[0] ?? null;
	});

	const failedCount = $derived.by(() => {
		void registryRev;
		return host.getFailedModules().length;
	});

	const activePageModifiedCount = $derived.by(() => {
		void valueRev;
		const page = activePage;
		if (!page) return 0;
		let count = 0;
		for (const group of page.groups) {
			for (const field of group.fields) {
				if (isFieldModified(group.moduleId, field)) count++;
			}
		}
		return count;
	});

	const toasts = createToastController();

	async function handleResetActivePage() {
		const page = activePage;
		if (!page) return;
		let resetCount = 0;
		for (const group of page.groups) {
			for (const field of group.fields) {
				if (isFieldModified(group.moduleId, field)) {
					await handleFieldReset(group.moduleId, field);
					resetCount++;
				}
			}
		}
		if (resetCount > 0) {
			toasts.show(`Reset ${resetCount} setting${resetCount === 1 ? '' : 's'} to defaults`, {
				timeout: 3
			});
		}
	}

	const searchHits = $derived.by(() => {
		void registryRev;
		const q = searchQuery.trim();
		if (!q) return [];
		return host.settings.search(q, 24);
	});

	// Lazy-load any custom `presentation="settings"` panes for the active page
	$effect(() => {
		void registryRev;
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
					if (paneErrors[key]) {
						const nextErrs = { ...paneErrors };
						delete nextErrs[key];
						paneErrors = nextErrs;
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
							if (paneErrors[key]) {
								const nextErrs = { ...paneErrors };
								delete nextErrs[key];
								paneErrors = nextErrs;
							}
						});
					}
				})
				.catch((err) => {
					console.error(`[settings] Failed to load pane "${key}":`, err);
					untrack(() => {
						paneErrors = {
							...paneErrors,
							[key]: err instanceof Error ? err.message : String(err)
						};
					});
				});
		}
	});

	function getFieldValue(moduleId: string, field: SettingFieldBase<any>): unknown {
		void valueRev;
		if (field.get) {
			const ctx = host.getModuleContext(moduleId);
			try {
				return field.get(ctx as any);
			} catch {
				// fall through to owned setting store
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
			try {
				await field.set(next, ctx as any);
			} catch (err) {
				console.warn(`[settings] Failed setting "${moduleId}.${field.key}":`, err);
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
			try {
				await field.set(field.defaultValue, ctx as any);
			} catch (err) {
				console.warn(`[settings] Failed resetting "${moduleId}.${field.key}":`, err);
			}
		}
		valueRev++;
	}

	async function handleFieldAction(moduleId: string, field: SettingFieldBase<any>) {
		if (field.onAction) {
			const ctx = host.getModuleContext(moduleId);
			try {
				await field.onAction(ctx as any);
			} catch (err) {
				console.warn(`[settings] Failed action "${moduleId}.${field.key}":`, err);
			}
			valueRev++;
		}
	}

	function pageSummaryText(rp: ResolvedSettingsPage): string {
		void valueRev;
		for (const loader of rp.summaryLoaders) {
			const ctx = host.getModuleContext(loader.moduleId);
			try {
				const s = loader.fn(ctx as any);
				if (s) return s;
			} catch {
				// ignore
			}
		}
		return rp.page.description;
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
			setTimeout(() => onClose?.(), 0);
			return true; // defer unmount until GTK4 finishes close-request emission
		});
		return () => {
			scope.dispose();
			if (winWidget === w) winWidget = null;
		};
	});

	const attachSearch = setup((w: any) => {
		searchWidget = w;
		return () => {
			if (searchWidget === w) searchWidget = null;
		};
	});

	$effect(() => {
		void openSeq;
		if (winWidget && open) {
			winWidget.present?.();
		}
	});
</script>

{#if open}
	<window
		{@attach attachWindow}
		class={['shell-settings-window', 'blur-r-modal', { compact: isCompact, 'no-blur': !blurEnabled }]}
		title="Settings"
		decorated={false}
		default-width={1080}
		default-height={720}
		resizable={true}
		onkeydowncapture={(e) => {
			if (e.ctrlKey && e.key.toLowerCase() === 'f') {
				e.preventDefault();
				searchWidget?.grab_focus?.();
				return true;
			}
			if (e.key === 'Escape') {
				e.preventDefault();
				if (searchQuery.trim().length > 0) {
					searchQuery = '';
					return true;
				}
				onClose?.();
				return true;
			}
		}}
	>
		<adw-toastoverlay {@attach toasts.overlay} hexpand vexpand>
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
					{@attach attachSearch}
					class="m3-rail-search"
					placeholder="Search settings… (Ctrl+F)"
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
								<adw-statuspage
									class="compact"
									icon-name="edit-find-symbolic"
									title="No Matches"
									description={`No settings match "${searchQuery.trim()}"`}
								/>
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
											{#if rp.page.id === 'system/modules' && failedCount > 0}
												<label label={String(failedCount)} class="m3-nav-alert-badge" valign="center" />
											{/if}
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
			<!-- Right Fluid Detail Pane: pinned top-right window close bar + centered reading column -->
			<box orientation="vertical" hexpand vexpand>
				<windowhandle hexpand>
					<box class="m3-detail-winbar" spacing={8} valign="center" hexpand>
						{#if isCompact}
							<button
								class="m3-reset-btn"
								focusable
								hexpand={false}
								vexpand={false}
								width-request={32}
								height-request={32}
								tooltip="All Settings"
								aria-label="Back to Settings list"
								onclick={() => {
									mobilePane = 'list';
								}}
							>
								<MatIcon name="arrow_back" size={16} />
							</button>
						{/if}
						<box hexpand />
						<button
							class="m3-win-close"
							focusable
							hexpand={false}
							vexpand={false}
							width-request={30}
							height-request={30}
							valign="center"
							tooltip="Close Settings (Esc)"
							aria-label="Close Settings"
							onclick={() => onClose?.()}
						>
							<MatIcon name="close" size={15} />
						</button>
					</box>
				</windowhandle>

				<scrolledwindow class="m3-detail-scroll" hexpand vexpand hscrollbar-policy="never">
					<adw-clamp maximum-size={840} tightening-threshold={600}>
					<box
						class="m3-detail-body"
						orientation="vertical"
						spacing={16}
						hexpand
					>
						{#if activePage}
							<box class="m3-page-hero" spacing={14} valign="center" hexpand>
								<box
									class={`m3-cat-badge-lg m3-cat-${activePage.category.color}`}
									hexpand={false}
									vexpand={false}
									width-request={42}
									height-request={42}
									valign="center"
									halign="center"
								>
									<MatIcon name={activePage.page.icon} size={21} center />
								</box>
								<box orientation="vertical" spacing={2} hexpand valign="center">
									<label label={activePage.category.label.toUpperCase()} xalign={0} class="m3-page-crumb" />
									<label label={activePage.page.label} xalign={0} class="m3-page-title" />
									<label label={activePage.page.description} xalign={0} class="m3-page-desc" wrap />
								</box>
								{#if activePageModifiedCount > 0}
									<button
										class="m3-page-reset-btn"
										valign="center"
										focusable
										tooltip="Reset all modified settings on this page to defaults"
										aria-label="Reset page to defaults"
										onclick={() => void handleResetActivePage()}
									>
										<box spacing={5} valign="center">
											<MatIcon name="restart_alt" size={14} />
											<label label={`Reset (${activePageModifiedCount})`} />
										</box>
									</button>
								{/if}
							</box>

						{#if activePage.page.id === 'system/modules' || activePage.page.id === 'system/about'}
							<SystemPages {host} pageId={activePage.page.id} />
						{:else if activePage.page.id === 'look-and-feel/theme'}
							<ThemeStudioPage {host} />
						{/if}

						<!-- Custom `presentation="settings"` Panes -->
						{#each activePage.panes.filter((p) => p.id !== 'theme-search-index') as pane (`${pane.moduleId}:${pane.id}`)}
							{@const paneKey = `${pane.moduleId}:${pane.id}`}
							{@const PaneComp = loadedPanes[paneKey]}
							{@const paneError = paneErrors[paneKey]}
							{@const modCtx = host.getModuleContext(pane.moduleId)}
							{#if PaneComp}
								<box
									class={pane.seamless ? 'm3-pane-seamless' : 'm3-pane-card'}
									orientation="vertical"
									spacing={pane.seamless ? 14 : 10}
								>
									<ShellBoundary
										name={pane.title ?? pane.moduleId}
										variant="card"
										onerror={(err) => modCtx?.reportFault?.(err, 'render')}
									>
										<PaneComp presentation="settings" ctx={modCtx} />
									</ShellBoundary>
								</box>
							{:else if paneError}
								<box class="m3-pane-card" orientation="vertical" spacing={8}>
									<box spacing={8} valign="center">
										<MatIcon name="error" size={18} class="shell-danger-icon" />
										<label xalign={0} class="shell-pop-title">Could not load {pane.title ?? pane.id}</label>
									</box>
									<label xalign={0} class="shell-pop-sub" wrap>
										{paneError}. If Sauce was recently rebuilt, restart sauce.service to load updated chunks.
									</label>
									<button
										class="shell-btn ghost"
										halign="start"
										focusable
										onclick={() => {
											paneCache.delete(paneKey);
											const nextErrs = { ...paneErrors };
											delete nextErrs[paneKey];
											paneErrors = nextErrs;
											registryRev++;
										}}
									>
										<label label="Retry" />
									</button>
								</box>
							{/if}
						{/each}

						<!-- Native Libadwaita Preference Groups (styled with Sauce Glass) -->
						{#each activePage.groups as group (`${group.moduleId}:${group.id}`)}
							{@const modCtx = host.getModuleContext(group.moduleId)}
							{@const modValues = host.getModuleSettings(group.moduleId)}
							{@const visibleFields = group.fields.filter((f) => !f.visible || f.visible(modValues, modCtx))}
							{#if visibleFields.length > 0}
								<adw-preferencesgroup
									title={group.title}
									description={group.description ?? ''}
								>
									{#each visibleFields as field (`${group.moduleId}.${field.key}`)}
										<SettingsFieldRow
											{field}
											value={getFieldValue(group.moduleId, field)}
											highlighted={highlightedAnchor === `${group.moduleId}.${field.key}`}
											disabled={Boolean(field.disabled?.(modValues, modCtx))}
											isModified={isFieldModified(group.moduleId, field)}
											onChange={(next) => void handleFieldChange(group.moduleId, field, next)}
											onReset={() => void handleFieldReset(group.moduleId, field)}
											onAction={() => void handleFieldAction(group.moduleId, field)}
										/>
									{/each}
								</adw-preferencesgroup>
							{/if}
						{/each}
					{/if}
				</box>
				</adw-clamp>
				</scrolledwindow>
			</box>
			{/if}
		</box>
		</adw-toastoverlay>
	</window>
{/if}
