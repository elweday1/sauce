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
	import { applyA11yToWindow, MatIcon, PresentationScope, ShellBoundary } from '#ui';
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

	interface HistoryEntry {
		pageId: string;
		anchor: string | null;
	}

	const DEFAULT_PAGE_ID = 'look-and-feel/theme';
	const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

	let registryRev = $state(0);
	let valueRev = $state(0);
	let searchQuery = $state('');
	let activeHitIdx = $state(0);
	let selectedPageId = $state<string>(DEFAULT_PAGE_ID);
	let highlightedAnchor = $state<string | null>(null);
	let highlightSeq = $state(0);
	let historyStack = $state<HistoryEntry[]>([{ pageId: DEFAULT_PAGE_ID, anchor: null }]);
	let historyIdx = $state(0);
	let expandedAdvanced = $state<Record<string, boolean>>({});
	let loadedPanes = $state<Record<string, any>>({});
	let paneErrors = $state<Record<string, string>>({});
	let winWidget: any = null;
	let searchWidget: any = null;
	let sidebarScrollWidget: any = null;
	let searchResultsWidget: any = null;
	let detailScrollWidget: any = null;
	let winWidth = $state(1080);
	let mobilePane = $state<'list' | 'detail'>('list');

	let themeBlurEnabled = $state(true);
	let reduceTransparency = $state(Boolean(untrack(() => host.config.theme.reduceTransparency)));
	const blurEnabled = $derived(themeBlurEnabled && !reduceTransparency);

	const isCompact = $derived(winWidth > 0 && winWidth < 740);
	const showRail = $derived(!isCompact || mobilePane === 'list');
	const showDetail = $derived(!isCompact || mobilePane === 'detail');

	const canGoBack = $derived(historyIdx > 0);
	const canGoForward = $derived(historyIdx < historyStack.length - 1);

	const paneCache = new Map<string, any>();
	const searchHitWidgets = new Map<number, any>();
	const paneWidgets = new Map<string, any>();
	const searchHitAttachments = new Map<number, ReturnType<typeof setup>>();
	const paneBoxAttachments = new Map<string, ReturnType<typeof setup>>();
	const toasts = createToastController();

	function invalidateModulePanes(moduleId?: string): void {
		if (!moduleId) return;
		const prefix = `${moduleId}:`;
		for (const key of [...paneCache.keys()]) {
			if (key.startsWith(prefix)) paneCache.delete(key);
		}
		let changedLoaded = false;
		const nextLoaded = { ...loadedPanes };
		for (const key of Object.keys(nextLoaded)) {
			if (key.startsWith(prefix)) {
				delete nextLoaded[key];
				changedLoaded = true;
			}
		}
		if (changedLoaded) loadedPanes = nextLoaded;

		let changedErrors = false;
		const nextErrors = { ...paneErrors };
		for (const key of Object.keys(nextErrors)) {
			if (key.startsWith(prefix)) {
				delete nextErrors[key];
				changedErrors = true;
			}
		}
		if (changedErrors) paneErrors = nextErrors;
	}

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
		const unsubDis = host.on('host:module-disabled', (ev: any) => {
			invalidateModulePanes(ev?.id);
			registryRev++;
		});
		const unsubRel = host.on('host:module-reloaded', (ev: any) => {
			invalidateModulePanes(ev?.id ?? ev?.moduleId);
			registryRev++;
		});
		const unsubFail = host.on('host:module-failed', () => {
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
			unsubRel();
			unsubFail();
			unsubQuar();
		};
	});

	function normalizePageId(pageId: string): string {
		const trimmed = pageId.trim();
		return trimmed === 'home' || !trimmed ? DEFAULT_PAGE_ID : trimmed;
	}

	function navigateTo(pageId: string, anchor: string | null = null): void {
		const targetPage = normalizePageId(pageId);
		const normalizedAnchor = anchor ?? null;
		const current = historyStack[historyIdx];
		selectedPageId = targetPage;
		highlightedAnchor = normalizedAnchor;
		if (normalizedAnchor) highlightSeq++;
		mobilePane = 'detail';
		if (current && current.pageId === targetPage && current.anchor === normalizedAnchor) {
			return;
		}
		const sliced = historyStack.slice(0, historyIdx + 1);
		const next = [...sliced, { pageId: targetPage, anchor: normalizedAnchor }].slice(-50);
		historyStack = next;
		historyIdx = next.length - 1;
	}

	function goBack(): void {
		if (!canGoBack) return;
		const nextIdx = historyIdx - 1;
		const entry = historyStack[nextIdx];
		if (!entry) return;
		historyIdx = nextIdx;
		selectedPageId = entry.pageId;
		highlightedAnchor = entry.anchor;
		if (entry.anchor) highlightSeq++;
		mobilePane = 'detail';
	}

	function goForward(): void {
		if (!canGoForward) return;
		const nextIdx = historyIdx + 1;
		const entry = historyStack[nextIdx];
		if (!entry) return;
		historyIdx = nextIdx;
		selectedPageId = entry.pageId;
		highlightedAnchor = entry.anchor;
		if (entry.anchor) highlightSeq++;
		mobilePane = 'detail';
	}

	$effect(() => {
		void openSeq;
		if (open) {
			untrack(() => refreshThemeBlurState());
		}
		if (initialPage) {
			untrack(() => navigateTo(initialPage, initialAnchor ?? null));
		} else if (initialAnchor) {
			highlightedAnchor = initialAnchor;
			untrack(() => {
				highlightSeq++;
			});
		}
		if (initialSearch !== null && initialSearch !== undefined) {
			searchQuery = initialSearch;
			activeHitIdx = 0;
		}
	});

	const resolvedPages = $derived.by<ResolvedSettingsPage[]>(() => {
		void registryRev;
		return host.settings.getResolvedPages();
	});

	// Always include built-in pages even if no module contributes to them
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
		if (found) return found;
		return allPagesFlat.find((p) => p.page.id === DEFAULT_PAGE_ID) ?? allPagesFlat[0] ?? null;
	});

	const failedCount = $derived.by(() => {
		void registryRev;
		const activeIds = new Set(host.getActiveModules().map((m) => m.id));
		const registeredIds = new Set(host.loader.listRegisteredModules());
		return host.getFailedModules().filter((f) => {
			if (activeIds.has(f.id)) return false;
			const cfg = host.config.modules[f.id];
			if (cfg && cfg.enabled === false) return false;
			return registeredIds.has(f.id) || Boolean(cfg?.enabled);
		}).length;
	});

	function isPlainObject(v: unknown): v is Record<string, unknown> {
		if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
		const proto = Object.getPrototypeOf(v);
		return proto === Object.prototype || proto === null;
	}

	function cloneValue<T>(v: T): T {
		if (Array.isArray(v)) return v.map((item) => cloneValue(item)) as unknown as T;
		if (isPlainObject(v)) {
			const out: Record<string, unknown> = {};
			for (const [k, val] of Object.entries(v)) {
				if (UNSAFE_KEYS.has(k)) continue;
				out[k] = cloneValue(val);
			}
			return out as T;
		}
		return v;
	}

	function valuesEqual(a: unknown, b: unknown): boolean {
		if (Object.is(a, b)) return true;
		if (a == null || b == null || typeof a !== 'object' || typeof b !== 'object') return false;
		if (Array.isArray(a) || Array.isArray(b)) {
			if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
			for (let i = 0; i < a.length; i++) {
				if (!valuesEqual(a[i], b[i])) return false;
			}
			return true;
		}
		if (isPlainObject(a) && isPlainObject(b)) {
			const ka = Object.keys(a);
			const kb = Object.keys(b);
			if (ka.length !== kb.length) return false;
			for (const k of ka) {
				if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
				if (!valuesEqual(a[k], b[k])) return false;
			}
			return true;
		}
		try {
			return JSON.stringify(a) === JSON.stringify(b);
		} catch {
			return false;
		}
	}

	function readNestedPath(
		root: Record<string, unknown> | undefined,
		key: string
	): { found: boolean; value: unknown } {
		if (!root || typeof root !== 'object') return { found: false, value: undefined };
		if (Object.prototype.hasOwnProperty.call(root, key) && root[key] !== undefined) {
			return { found: true, value: root[key] };
		}
		if (!key.includes('.')) return { found: false, value: undefined };
		const parts = key.split('.').filter(Boolean);
		if (parts.length === 0) return { found: false, value: undefined };
		let cur: unknown = root;
		for (const part of parts) {
			if (UNSAFE_KEYS.has(part) || !isPlainObject(cur) || !Object.prototype.hasOwnProperty.call(cur, part)) {
				return { found: false, value: undefined };
			}
			cur = cur[part];
		}
		return cur !== undefined ? { found: true, value: cur } : { found: false, value: undefined };
	}

	function flattenNestedInto(
		source: Record<string, unknown>,
		prefix: string,
		target: Record<string, unknown>
	): void {
		for (const [k, v] of Object.entries(source)) {
			if (UNSAFE_KEYS.has(k) || v === undefined) continue;
			const dotted = prefix ? `${prefix}.${k}` : k;
			if (!prefix) {
				target[k] = cloneValue(v);
			} else if (!Object.prototype.hasOwnProperty.call(target, dotted)) {
				target[dotted] = cloneValue(v);
			}
			if (isPlainObject(v)) {
				flattenNestedInto(v, dotted, target);
			}
		}
	}

	function setNestedInto(target: Record<string, unknown>, dottedKey: string, val: unknown): void {
		const parts = dottedKey.split('.').filter(Boolean);
		if (parts.length < 2) return;
		let cur: Record<string, unknown> = target;
		for (let i = 0; i < parts.length - 1; i++) {
			const seg = parts[i]!;
			if (UNSAFE_KEYS.has(seg)) return;
			const existing = cur[seg];
			if (!isPlainObject(existing)) {
				cur[seg] = {};
			}
			cur = cur[seg] as Record<string, unknown>;
		}
		const leaf = parts[parts.length - 1]!;
		if (UNSAFE_KEYS.has(leaf)) return;
		cur[leaf] = cloneValue(val);
	}

	/**
	 * Exposes both nested JSON structures (e.g. `values.gameMode.autoFullscreen`) and flat
	 * dotted keys (e.g. `values['gameMode.autoFullscreen']`) so `visible`/`disabled` predicates
	 * evaluate accurately regardless of how options were stored.
	 */
	function getReactiveModuleSettings(moduleId: string): Record<string, unknown> {
		void valueRev;
		void registryRev;
		const raw = host.getModuleSettings(moduleId);
		const out: Record<string, unknown> = {};
		flattenNestedInto(raw, '', out);
		for (const [k, v] of Object.entries(raw)) {
			if (UNSAFE_KEYS.has(k) || v === undefined) continue;
			out[k] = cloneValue(v);
			if (k.includes('.')) {
				setNestedInto(out, k, v);
			}
		}
		return out;
	}

	function getFieldValue(moduleId: string, field: SettingFieldBase<any>): unknown {
		void valueRev;
		if (field.get) {
			const ctx = host.getModuleContext(moduleId);
			try {
				const liveVal = field.get(ctx as any);
				if (liveVal !== undefined || field.source !== 'owned') {
					return liveVal;
				}
			} catch {
				// fall through to owned setting store
			}
		}
		const raw = host.getModuleSettings(moduleId);
		if (Object.prototype.hasOwnProperty.call(raw, field.key) && raw[field.key] !== undefined) {
			return cloneValue(host.getSetting(moduleId, field.key, field.defaultValue));
		}
		if (field.key.includes('.')) {
			const nested = readNestedPath(raw, field.key);
			if (nested.found && !(moduleId === 'theme' && nested.value === null)) {
				return cloneValue(nested.value);
			}
		}
		return cloneValue(host.getSetting(moduleId, field.key, field.defaultValue));
	}

	function isFieldModified(moduleId: string, field: SettingFieldBase<any>): boolean {
		void valueRev;
		if (field.source !== 'owned') return false;
		const cur = getFieldValue(moduleId, field);
		return cur !== undefined && field.defaultValue !== undefined && !valuesEqual(cur, field.defaultValue);
	}

	const activePageModifiedCount = $derived.by(() => {
		void valueRev;
		const page = activePage;
		if (!page) return 0;
		const seen = new Set<string>();
		let count = 0;
		for (const group of page.groups) {
			for (const field of group.fields) {
				if (field.hidden || field.source !== 'owned') continue;
				const key = `${group.moduleId}.${field.key}`;
				if (seen.has(key)) continue;
				seen.add(key);
				if (isFieldModified(group.moduleId, field)) count++;
			}
		}
		return count;
	});

	async function handleResetActivePage() {
		const page = activePage;
		if (!page) return;
		const seen = new Set<string>();
		let resetCount = 0;
		for (const group of page.groups) {
			for (const field of group.fields) {
				if (field.hidden || field.source !== 'owned') continue;
				const key = `${group.moduleId}.${field.key}`;
				if (seen.has(key)) continue;
				seen.add(key);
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

	$effect(() => {
		const count = searchHits.length;
		if (count === 0) {
			activeHitIdx = 0;
		} else if (activeHitIdx >= count) {
			activeHitIdx = 0;
		}
	});

	function openSearchHit(hit: (typeof searchHits)[number] | undefined): void {
		if (!hit) return;
		navigateTo(hit.pageId, hit.anchorKey ?? null);
		searchQuery = '';
		activeHitIdx = 0;
	}

	function scrollHitIntoView(idx: number): void {
		const w = searchHitWidgets.get(idx);
		const scroller = sidebarScrollWidget;
		if (!w || !scroller) return;
		try {
			const vadj = scroller.get_vadjustment?.();
			const child = scroller.get_child?.();
			if (!vadj || !child || typeof w.compute_bounds !== 'function') return;
			const res = w.compute_bounds(child);
			const ok = Array.isArray(res) ? Boolean(res[0]) : false;
			const rect = Array.isArray(res) ? res[1] : null;
			if (!ok || !rect) return;
			const y = Number(rect.origin?.y ?? rect.get_y?.() ?? 0);
			const h = Number(rect.size?.height ?? rect.get_height?.() ?? 0);
			const cur = Number(vadj.get_value?.() ?? 0);
			const page = Number(vadj.get_page_size?.() ?? 0);
			if (page <= 0) return;
			if (y < cur + 8) {
				vadj.set_value?.(Math.max(0, y - 8));
			} else if (y + h > cur + page - 8) {
				vadj.set_value?.(Math.max(0, y + h - page + 8));
			}
		} catch {
			// ignore headless mock
		}
	}

	function paneMatchesAnchor(pane: ResolvedSettingsPage['panes'][number], anchor: string | null): boolean {
		if (!anchor) return false;
		return Boolean(pane.searchEntries?.some((entry) => entry.id === anchor));
	}

	const hasThemeEntryAnchor = $derived.by(() => {
		if (activePage?.page.id !== 'look-and-feel/theme' || !highlightedAnchor) return false;
		return activePage.panes.some(
			(p) => p.id === 'theme-search-index' && paneMatchesAnchor(p, highlightedAnchor)
		);
	});

	// Auto-expand "Advanced Options" once when jumping to an advanced search hit (still allows manual collapse later)
	$effect(() => {
		void highlightSeq;
		const page = activePage;
		const anchor = highlightedAnchor;
		if (!page || !anchor) return;
		for (const group of page.groups) {
			const groupKey = `${group.moduleId}:${group.id}`;
			const modCtx = host.getModuleContext(group.moduleId);
			const modValues = untrack(() => getReactiveModuleSettings(group.moduleId));
			const hasAdvHit = group.fields.some(
				(f) =>
					Boolean((f as any).advanced) &&
					(!f.visible || f.visible(modValues, modCtx)) &&
					`${group.moduleId}.${f.key}` === anchor
			);
			if (hasAdvHit) {
				untrack(() => {
					if (!expandedAdvanced[groupKey]) {
						expandedAdvanced = { ...expandedAdvanced, [groupKey]: true };
					}
				});
			}
		}
	});

	// Scroll to custom-pane searchEntry or reset scroll to top on page switch
	$effect(() => {
		void highlightSeq;
		const page = activePage;
		const anchor = highlightedAnchor;
		void loadedPanes;
		if (!page || !open) return;

		const hasFieldAnchor = Boolean(
			anchor &&
				page.groups.some((g) => g.fields.some((f) => `${g.moduleId}.${f.key}` === anchor))
		);
		if (hasFieldAnchor) return;

		const targetPane = anchor
			? page.panes.find((p) => p.id !== 'theme-search-index' && paneMatchesAnchor(p, anchor))
			: null;

		const tid = setTimeout(() => {
			const scroller = detailScrollWidget;
			if (!scroller) return;
			try {
				const vadj = scroller.get_vadjustment?.();
				if (!vadj) return;
				if (targetPane) {
					const pw = paneWidgets.get(`${targetPane.moduleId}:${targetPane.id}`);
					const child = scroller.get_child?.();
					if (pw && child && typeof pw.compute_bounds === 'function') {
						const res = pw.compute_bounds(child);
						const ok = Array.isArray(res) ? Boolean(res[0]) : false;
						const rect = Array.isArray(res) ? res[1] : null;
						if (ok && rect) {
							const y = Number(rect.origin?.y ?? rect.get_y?.() ?? 0);
							vadj.set_value?.(Math.max(0, y - 24));
							return;
						}
					}
				}
				vadj.set_value?.(0);
			} catch {
				// ignore headless mock
			}
		}, 60);
		return () => clearTimeout(tid);
	});

	// Related Settings resolved via host.settings.getRelatedPages?.() with fallback to alsoIn/same-category
	const relatedPages = $derived.by<ResolvedSettingsPage[]>(() => {
		void registryRev;
		const page = activePage;
		if (!page) return [];

		const fromEngine = (host.settings as any).getRelatedPages?.(page.page.id, 4);
		if (Array.isArray(fromEngine) && fromEngine.length > 0) {
			const seen = new Set<string>([page.page.id]);
			const out: ResolvedSettingsPage[] = [];
			for (const rp of fromEngine as ResolvedSettingsPage[]) {
				if (!rp?.page?.id || seen.has(rp.page.id)) continue;
				seen.add(rp.page.id);
				out.push(rp);
				if (out.length >= 4) break;
			}
			if (out.length > 0) return out;
		}

		// Fallback: alsoIn targets/mirrors + sibling pages in the same category
		const candidateIds: string[] = [];
		for (const g of page.groups) {
			if (g.mirroredFrom) candidateIds.push(g.mirroredFrom);
			for (const f of g.fields) {
				for (const target of f.alsoIn ?? []) candidateIds.push(target);
			}
		}
		for (const rp of allPagesFlat) {
			if (rp.category.id === page.category.id && rp.page.id !== page.page.id) {
				candidateIds.push(rp.page.id);
			}
		}
		const byId = new Map(allPagesFlat.map((rp) => [rp.page.id, rp]));
		const out: ResolvedSettingsPage[] = [];
		const seen = new Set<string>([page.page.id]);
		for (const id of candidateIds) {
			if (seen.has(id)) continue;
			const found = byId.get(id);
			if (found) {
				seen.add(id);
				out.push(found);
				if (out.length >= 4) break;
			}
		}
		return out;
	});

	function chunkPairs<T>(items: readonly T[], cols: number): T[][] {
		const size = Math.max(1, cols);
		const out: T[][] = [];
		for (let i = 0; i < items.length; i += size) {
			out.push(items.slice(i, i + size));
		}
		return out;
	}

	const relatedPageRows = $derived(chunkPairs(relatedPages, isCompact ? 1 : 2));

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

	async function handleFieldChange(moduleId: string, field: SettingFieldBase<any>, next: unknown) {
		const safeNext = cloneValue(next);
		if (field.set) {
			const ctx = host.getModuleContext(moduleId);
			try {
				await field.set(safeNext, ctx as any);
			} catch (err) {
				console.warn(`[settings] Failed setting "${moduleId}.${field.key}":`, err);
				toasts.show(err instanceof Error ? err.message : `Failed setting "${field.label}"`, {
					timeout: 3
				});
			}
		}
		if (field.source === 'owned') {
			await host.setSetting(moduleId, field.key, safeNext);
		}
		valueRev++;
	}

	async function handleFieldReset(moduleId: string, field: SettingFieldBase<any>) {
		if (field.source !== 'owned') return;
		const safeDefault = cloneValue(field.defaultValue);
		await host.resetSetting(moduleId, field.key, safeDefault);
		if (field.set && safeDefault !== undefined) {
			const ctx = host.getModuleContext(moduleId);
			try {
				await field.set(safeDefault, ctx as any);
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
				toasts.show(err instanceof Error ? err.message : `Failed "${field.label}"`, {
					timeout: 3
				});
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

	function isFocusInsideWidget(target: any): boolean {
		if (!winWidget || !target) return false;
		try {
			let cur = winWidget.get_focus?.() ?? null;
			for (let i = 0; i < 8 && cur; i++) {
				if (cur === target) return true;
				cur = cur.get_parent?.() ?? null;
			}
		} catch {
			// ignore headless mock
		}
		return false;
	}

	const attachWindow = setup((w: any) => {
		winWidget = w;
		applyA11yToWindow(w);
		const scope = new SignalScope();
		let surfScope: SignalScope | null = null;
		let connectedSurface: any = null;
		let closeTimer: ReturnType<typeof setTimeout> | null = null;
		const syncWidth = () => {
			const allocW = Number(w.get_width?.() ?? w.get_default_size?.()?.[0] ?? 0);
			if (allocW > 0 && allocW !== winWidth) winWidth = allocW;
		};
		scope.connect(w, 'notify::default-width', syncWidth);
		scope.connect(w, 'map', () => {
			syncWidth();
			const surf = w.get_surface?.();
			if (surf && surf !== connectedSurface) {
				surfScope?.dispose();
				surfScope = new SignalScope();
				connectedSurface = surf;
				surfScope.connect(surf, 'notify::width', syncWidth);
			}
		});
		scope.connect(w, 'close-request', () => {
			if (closeTimer === null) {
				closeTimer = setTimeout(() => {
					closeTimer = null;
					onClose?.();
				}, 0);
			}
			return true; // defer unmount until GTK4 finishes close-request emission
		});
		return () => {
			if (closeTimer !== null) {
				clearTimeout(closeTimer);
				closeTimer = null;
			}
			surfScope?.dispose();
			surfScope = null;
			connectedSurface = null;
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

	const attachSidebarScroll = setup((w: any) => {
		sidebarScrollWidget = w;
		return () => {
			if (sidebarScrollWidget === w) sidebarScrollWidget = null;
		};
	});

	const attachSearchResults = setup((w: any) => {
		searchResultsWidget = w;
		return () => {
			if (searchResultsWidget === w) searchResultsWidget = null;
		};
	});

	const attachDetailScroll = setup((w: any) => {
		detailScrollWidget = w;
		return () => {
			if (detailScrollWidget === w) detailScrollWidget = null;
		};
	});

	function attachSearchHit(idx: number) {
		let fn = searchHitAttachments.get(idx);
		if (!fn) {
			fn = setup((w: any) => {
				searchHitWidgets.set(idx, w);
				return () => {
					if (searchHitWidgets.get(idx) === w) searchHitWidgets.delete(idx);
					searchHitAttachments.delete(idx);
				};
			});
			searchHitAttachments.set(idx, fn);
		}
		return fn;
	}

	function attachPaneBox(key: string) {
		let fn = paneBoxAttachments.get(key);
		if (!fn) {
			fn = setup((w: any) => {
				paneWidgets.set(key, w);
				return () => {
					if (paneWidgets.get(key) === w) paneWidgets.delete(key);
					paneBoxAttachments.delete(key);
				};
			});
			paneBoxAttachments.set(key, fn);
		}
		return fn;
	}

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
			if (e.ctrlKey && e.key?.toLowerCase?.() === 'f') {
				e.preventDefault();
				searchWidget?.grab_focus?.();
				return true;
			}
			if (e.altKey && e.key === 'ArrowLeft') {
				if (canGoBack) {
					e.preventDefault();
					goBack();
					return true;
				}
			}
			if (e.altKey && e.key === 'ArrowRight') {
				if (canGoForward) {
					e.preventDefault();
					goForward();
					return true;
				}
			}
			if (
				searchQuery.trim().length > 0 &&
				searchHits.length > 0 &&
				(isFocusInsideWidget(searchWidget) || isFocusInsideWidget(searchResultsWidget))
			) {
				if (e.key === 'ArrowDown') {
					e.preventDefault();
					const nextIdx = (activeHitIdx + 1) % searchHits.length;
					activeHitIdx = nextIdx;
					scrollHitIntoView(nextIdx);
					return true;
				}
				if (e.key === 'ArrowUp') {
					e.preventDefault();
					const nextIdx = (activeHitIdx - 1 + searchHits.length) % searchHits.length;
					activeHitIdx = nextIdx;
					scrollHitIntoView(nextIdx);
					return true;
				}
				if (e.key === 'Enter' && isFocusInsideWidget(searchWidget)) {
					e.preventDefault();
					openSearchHit(searchHits[activeHitIdx] ?? searchHits[0]);
					return true;
				}
			}
			if (e.key === 'Escape') {
				e.preventDefault();
				if (searchQuery.trim().length > 0) {
					searchQuery = '';
					activeHitIdx = 0;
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
				width-request={isCompact ? undefined : 264}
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
						activeHitIdx = 0;
					}}
					onactivate={() => {
						if (searchQuery.trim().length > 0 && searchHits.length > 0) {
							openSearchHit(searchHits[activeHitIdx] ?? searchHits[0]);
						}
					}}
				/>

				<scrolledwindow {@attach attachSidebarScroll} vexpand hscrollbar-policy="never">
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
								<box {@attach attachSearchResults} orientation="vertical" spacing={4}>
									<label label={`RESULTS (${searchHits.length})`} xalign={0} class="m3-cat-heading" />
									{#each searchHits as hit, idx (`${hit.pageId}:${hit.anchorKey ?? hit.title}:${idx}`)}
										{@const isAdv = Boolean((hit as any).advanced)}
										{@const isRestart = Boolean((hit as any).requiresRestart)}
										<button
											{@attach attachSearchHit(idx)}
											class={`m3-nav-item${idx === activeHitIdx ? ' search-active' : ''}`}
											focusable
											aria-label={`${hit.title} in ${hit.categoryLabel} ${hit.pageLabel}`}
											onclick={() => openSearchHit(hit)}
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
												{#if isAdv}
													<label label="Adv" class="m3-hit-tag" valign="center" />
												{:else if isRestart}
													<label label="Restart" class="m3-hit-tag" valign="center" />
												{/if}
											</box>
										</button>
									{/each}
								</box>
							{/if}
						{:else}
							{#each allCategories as section (section.category.id)}
								<label label={section.category.label.toUpperCase()} xalign={0} class="m3-cat-heading" />
								{#each section.pages as rp (rp.page.id)}
									<button
										class={`m3-nav-item${activePage?.page.id === rp.page.id ? ' active' : ''}`}
										focusable
										aria-label={rp.page.label}
										aria-current={activePage?.page.id === rp.page.id ? 'page' : undefined}
										onclick={() => navigateTo(rp.page.id)}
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
			<!-- Right Fluid Detail Pane: history nav + breadcrumbs + close bar + centered reading column -->
			<box orientation="vertical" hexpand vexpand>
				<windowhandle hexpand>
					<box class="m3-detail-winbar" spacing={6} valign="center" hexpand>
						{#if isCompact}
							<button
								class="m3-nav-hist-btn"
								focusable
								hexpand={false}
								vexpand={false}
								width-request={30}
								height-request={30}
								tooltip="All Settings"
								aria-label="Back to Settings list"
								onclick={() => {
									mobilePane = 'list';
								}}
							>
								<MatIcon name="menu" size={16} />
							</button>
						{/if}
						<box class="m3-nav-hist-group" spacing={4} valign="center">
							<button
								class="m3-nav-hist-btn"
								focusable
								sensitive={canGoBack}
								hexpand={false}
								vexpand={false}
								width-request={28}
								height-request={28}
								tooltip="Back (Alt+Left)"
								aria-label="Go back"
								onclick={() => goBack()}
							>
								<MatIcon name="chevron_left" size={17} />
							</button>
							<button
								class="m3-nav-hist-btn"
								focusable
								sensitive={canGoForward}
								hexpand={false}
								vexpand={false}
								width-request={28}
								height-request={28}
								tooltip="Forward (Alt+Right)"
								aria-label="Go forward"
								onclick={() => goForward()}
							>
								<MatIcon name="chevron_right" size={17} />
							</button>
						</box>

						<box class="m3-breadcrumbs" spacing={4} valign="center" hexpand>
							{#if activePage}
								<button
									class="m3-crumb-btn"
									focusable
									aria-label={`Jump to ${activePage.category.label}`}
									onclick={() => {
										const first = allCategories.find((c) => c.category.id === activePage.category.id)?.pages[0];
										if (first) navigateTo(first.page.id);
									}}
								>
									<label label={activePage.category.label} />
								</button>
								<label label="›" class="m3-crumb-sep" />
								<label label={activePage.page.label} class="m3-crumb-current" xalign={0} ellipsize="end" />
							{/if}
						</box>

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

				<scrolledwindow {@attach attachDetailScroll} class="m3-detail-scroll" hexpand vexpand hscrollbar-policy="never">
					<adw-clamp maximum-size={840} tightening-threshold={600}>
					<box
						class="m3-detail-body"
						orientation="vertical"
						spacing={16}
						hexpand
					>
						{#if activePage}
							<box class={['m3-page-hero', { highlighted: hasThemeEntryAnchor }]} spacing={14} valign="center" hexpand>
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
								{@const paneHighlighted = paneMatchesAnchor(pane, highlightedAnchor)}
								{#if PaneComp}
									<box
										{@attach attachPaneBox(paneKey)}
										class={['m3-pane-seamless', { highlighted: paneHighlighted }]}
										orientation="vertical"
										spacing={14}
									>
										<ShellBoundary
											name={pane.title ?? pane.moduleId}
											variant="card"
											onerror={(err) => modCtx?.reportFault?.(err, 'render')}
										>
											<PresentationScope mode="settings">
												<PaneComp presentation="settings" ctx={modCtx} />
											</PresentationScope>
										</ShellBoundary>
									</box>
								{:else if paneError}
									<box
										{@attach attachPaneBox(paneKey)}
										class="m3-pane-card fault"
										orientation="vertical"
										spacing={8}
									>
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
											aria-label={`Retry loading ${pane.title ?? pane.id}`}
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

							<!-- Native Libadwaita Preference Groups (with Collapsible Advanced Options) -->
							{#each activePage.groups as group (`${group.moduleId}:${group.id}`)}
								{@const groupKey = `${group.moduleId}:${group.id}`}
								{@const modCtx = host.getModuleContext(group.moduleId)}
								{@const modValues = getReactiveModuleSettings(group.moduleId)}
								{@const visibleFields = group.fields.filter((f) => !f.visible || f.visible(modValues, modCtx))}
								{@const primaryFields = visibleFields.filter((f) => !(f as any).advanced)}
								{@const advancedFields = visibleFields.filter((f) => Boolean((f as any).advanced))}
								{@const advModifiedCount = advancedFields.filter((f) => isFieldModified(group.moduleId, f)).length}
								{@const advExpanded = Boolean(expandedAdvanced[groupKey])}
								{#if visibleFields.length > 0}
									<adw-preferencesgroup
										title={group.title}
										description={group.description ?? ''}
									>
										{#each primaryFields as field (`${group.moduleId}.${field.key}`)}
											<SettingsFieldRow
												{field}
												value={getFieldValue(group.moduleId, field)}
												highlighted={highlightedAnchor === `${group.moduleId}.${field.key}`}
												{highlightSeq}
												disabled={Boolean(field.disabled?.(modValues, modCtx))}
												isModified={isFieldModified(group.moduleId, field)}
												onChange={(next) => void handleFieldChange(group.moduleId, field, next)}
												onReset={() => void handleFieldReset(group.moduleId, field)}
												onAction={() => void handleFieldAction(group.moduleId, field)}
											/>
										{/each}

										{#if advancedFields.length > 0}
											<adw-expanderrow
												class="m3-advanced-expander"
												title="Advanced Options"
												subtitle={`${advancedFields.length} additional option${advancedFields.length === 1 ? '' : 's'}${advModifiedCount > 0 ? ` · ${advModifiedCount} modified` : ''}`}
												expanded={advExpanded}
												onnotify-expanded={(w: any) => {
													const next =
														typeof w?.get_expanded === 'function'
															? Boolean(w.get_expanded())
															: Boolean(w?.expanded);
													if (Boolean(expandedAdvanced[groupKey]) !== next) {
														expandedAdvanced = { ...expandedAdvanced, [groupKey]: next };
													}
												}}
											>
												<box
													type="prefix"
													class="m3-pref-icon-well"
													hexpand={false}
													vexpand={false}
													width-request={34}
													height-request={34}
													valign="center"
													halign="center"
												>
													<MatIcon name="tune" size={17} center />
												</box>
												{#each advancedFields as field (`adv:${group.moduleId}.${field.key}`)}
													<SettingsFieldRow
														{field}
														value={getFieldValue(group.moduleId, field)}
														highlighted={highlightedAnchor === `${group.moduleId}.${field.key}`}
														{highlightSeq}
														disabled={Boolean(field.disabled?.(modValues, modCtx))}
														isModified={isFieldModified(group.moduleId, field)}
														onChange={(next) => void handleFieldChange(group.moduleId, field, next)}
														onReset={() => void handleFieldReset(group.moduleId, field)}
														onAction={() => void handleFieldAction(group.moduleId, field)}
													/>
												{/each}
											</adw-expanderrow>
										{/if}
									</adw-preferencesgroup>
								{/if}
							{/each}

							<!-- Related Settings Jump Cards -->
							{#if relatedPageRows.length > 0}
								<box class="m3-related-section" orientation="vertical" spacing={8} hexpand>
									<label label="RELATED SETTINGS" xalign={0} class="m3-group-title" />
									<box orientation="vertical" spacing={10} hexpand>
										{#each relatedPageRows as row, rIdx (`relrow:${rIdx}`)}
											<box spacing={10} homogeneous={!isCompact && row.length === 2} hexpand>
												{#each row as rp (rp.page.id)}
													<button
														class="m3-related-card"
														focusable
														hexpand
														aria-label={`Open related settings: ${rp.page.label}`}
														onclick={() => navigateTo(rp.page.id)}
													>
														<box spacing={12} valign="center" hexpand>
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
															<box orientation="vertical" spacing={2} hexpand valign="center">
																<label label={rp.page.label} xalign={0} class="m3-related-title" ellipsize="end" />
																<label label={rp.category.label} xalign={0} class="m3-related-sub" ellipsize="end" />
															</box>
															<MatIcon name="arrow_forward" size={16} class="m3-related-arrow" />
														</box>
													</button>
												{/each}
												{#if !isCompact && row.length === 1}
													<box hexpand />
												{/if}
											</box>
										{/each}
									</box>
								</box>
							{/if}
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
