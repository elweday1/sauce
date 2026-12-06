/**
 * Layer-1 Host Reactive Settings Registry, 3-Level Android Material 3 Taxonomy & Typed Field DSL.
 *
 * Pure TypeScript — ZERO GTK imports, ZERO desktop module names.
 * Distinguishes two setting sources cleanly:
 * - `owned.*` — Shell owns the truth; stored in `~/.config/shell/settings.json`, affected by
 *   profiles, reset-to-default, and export/import.
 * - `live.*`  — External system service owns the truth (BlueZ, NM, PipeWire, Niri, UPower);
 *   never written to `settings.json`, read & mutated directly on the live capability.
 */

import type { ModuleContext, Unsubscribe } from './types.ts';

/** Android Material 3 category accent color token. */
export type SettingsCategoryColor =
	| 'blue'
	| 'violet'
	| 'teal'
	| 'amber'
	| 'green'
	| 'indigo'
	| 'slate';

/** Level-1 Category (sidebar section + color-coded Material 3 icon badge). */
export interface SettingsCategoryDef {
	readonly id: string;
	readonly label: string;
	readonly icon: string;
	readonly color: SettingsCategoryColor;
	readonly order: number;
}

/** Level-2 Page (clickable sidebar item belonging to a category). */
export interface SettingsPageDef {
	readonly id: string;
	readonly category: string;
	readonly label: string;
	readonly description: string;
	readonly icon: string;
	readonly order: number;
}

/** Canonical Android Material 3 3-level categories. Modules may also register custom pages/categories. */
export const DEFAULT_SETTINGS_CATEGORIES: readonly SettingsCategoryDef[] = [
	{ id: 'connectivity', label: 'Connectivity', icon: 'wifi', color: 'blue', order: 10 },
	{ id: 'look-and-feel', label: 'Look & Feel', icon: 'palette', color: 'violet', order: 20 },
	{ id: 'workspace', label: 'Desktop & Shell', icon: 'space_dashboard', color: 'teal', order: 30 },
	{ id: 'hardware', label: 'Devices & Power', icon: 'devices', color: 'amber', order: 40 },
	{ id: 'security-privacy', label: 'Privacy & Security', icon: 'shield_lock', color: 'green', order: 50 },
	{ id: 'accessibility', label: 'Accessibility', icon: 'accessibility_new', color: 'indigo', order: 60 },
	{ id: 'system', label: 'System', icon: 'settings', color: 'slate', order: 70 }
] as const;

/** Host-owned system pages ONLY. All desktop/module pages are self-registered by their owning modules. */
export const DEFAULT_SETTINGS_PAGES: readonly SettingsPageDef[] = [
	{ id: 'system/modules', category: 'system', label: 'Modules & Profiles', description: 'Switch config profiles, toggle modules, inspect isolation, and recover faults', icon: 'extension', order: 25 },
	{ id: 'system/about', category: 'system', label: 'About & Diagnostics', description: 'Device hardware, OS specs, runtime health, and live module dependency graph', icon: 'info', order: 30 }
] as const;

export type SettingFieldKind = 'toggle' | 'slider' | 'number' | 'select' | 'text' | 'color' | 'font' | 'path' | 'action';

export interface SelectOption<T extends string = string> {
	readonly value: T;
	readonly label: string;
	readonly description?: string;
}

export interface SettingFieldBase<T = unknown> {
	readonly kind: SettingFieldKind;
	readonly source: 'owned' | 'live';
	/** Setting key within the owning module (e.g. `'height'` or `'theme.radius'`). */
	readonly key: string;
	readonly label: string;
	readonly description?: string;
	readonly icon?: string;
	readonly keywords?: readonly string[];
	/** Optional target pages to also mirror this live control (e.g. `['accessibility/vision']`). */
	readonly alsoIn?: readonly string[];
	/** Hide from auto-rendered settings UI (still persisted & validated). */
	readonly hidden?: boolean;
	readonly defaultValue?: T;
	readonly min?: number;
	readonly max?: number;
	readonly step?: number;
	readonly unit?: string;
	readonly placeholder?: string;
	readonly options?: readonly SelectOption<any>[];
	readonly swatches?: readonly string[];
	readonly actionLabel?: string;
	/** Optional dynamic visibility predicate given current module setting values. */
	readonly visible?: (values: Record<string, unknown>, ctx?: ModuleContext<any>) => boolean;
	/** Optional dynamic disabled predicate. */
	readonly disabled?: (values: Record<string, unknown>, ctx?: ModuleContext<any>) => boolean;
	/** Optional custom runtime getter (required for `live` fields, optional override for `owned`). */
	readonly get?: (ctx: ModuleContext<any>) => T;
	/** Optional custom runtime setter (required for `live` fields, optional side-effect for `owned`). */
	readonly set?: (value: T, ctx: ModuleContext<any>) => void | Promise<void>;
	/** Action callback for `kind === 'action'`. */
	readonly onAction?: (ctx: ModuleContext<any>) => void | Promise<void>;
}

/** Static search entry for interactive controls inside a custom `presentation="settings"` pane. */
export interface SettingsSearchEntry {
	readonly id: string;
	readonly title: string;
	readonly description?: string;
	readonly keywords?: readonly string[];
}

/** Lazy Svelte component rendered inside a Settings page with `presentation="settings"`. */
export interface SettingsCustomPane {
	readonly id: string;
	readonly order?: number;
	readonly title?: string;
	/** Optional setting keys covered by this pane (suppresses duplicate auto-rendered rows). */
	readonly covers?: readonly string[];
	/** When true, renders without an outer card wrapper (for panes using native `adw-preferencesgroup`). */
	readonly seamless?: boolean;
	readonly searchEntries?: readonly SettingsSearchEntry[];
	readonly load: () => Promise<{ default: any } | any>;
}

/** Level-3 Group contributed by a module into a Level-2 Page. */
export interface SettingsGroupDef {
	readonly id: string;
	/** Target Level-2 page ID (e.g. `'workspace/bar'`, `'connectivity/wifi'`). */
	readonly page: string;
	readonly title: string;
	readonly description?: string;
	readonly order?: number;
	readonly fields: readonly SettingFieldBase<any>[];
}

/** Complete settings contribution declared by a module via `defineSettings(...)`. */
export interface ModuleSettingsContribution {
	readonly moduleId: string;
	/** Target default page ID for summary/deep-links. */
	readonly page?: string;
	readonly categories?: readonly SettingsCategoryDef[];
	readonly pages?: readonly SettingsPageDef[];
	readonly groups?: readonly SettingsGroupDef[];
	readonly panes?: readonly (SettingsCustomPane & { readonly page: string })[];
	/** Optional live summary shown under the page title in the Android Material 3 sidebar. */
	readonly pageSummary?: (ctx: ModuleContext<any>) => string | null;
}

/** Typed builder helpers for `owned` (persisted in `settings.json`) and `live` (external service) fields. */
export const owned = {
	toggle(
		key: string,
		defaultValue: boolean,
		meta: Omit<SettingFieldBase<boolean>, 'kind' | 'source' | 'key' | 'defaultValue'>
	): SettingFieldBase<boolean> {
		return { kind: 'toggle', source: 'owned', key, defaultValue, ...meta };
	},
	slider(
		key: string,
		defaultValue: number,
		meta: Omit<SettingFieldBase<number>, 'kind' | 'source' | 'key' | 'defaultValue'> & {
			min: number;
			max: number;
			step?: number;
		}
	): SettingFieldBase<number> {
		return { kind: 'slider', source: 'owned', key, defaultValue, ...meta };
	},
	number(
		key: string,
		defaultValue: number,
		meta: Omit<SettingFieldBase<number>, 'kind' | 'source' | 'key' | 'defaultValue'>
	): SettingFieldBase<number> {
		return { kind: 'number', source: 'owned', key, defaultValue, ...meta };
	},
	select<T extends string>(
		key: string,
		defaultValue: T,
		options: readonly SelectOption<T>[],
		meta: Omit<SettingFieldBase<T>, 'kind' | 'source' | 'key' | 'defaultValue' | 'options'>
	): SettingFieldBase<T> {
		return { kind: 'select', source: 'owned', key, defaultValue, options, ...meta };
	},
	text(
		key: string,
		defaultValue: string,
		meta: Omit<SettingFieldBase<string>, 'kind' | 'source' | 'key' | 'defaultValue'>
	): SettingFieldBase<string> {
		return { kind: 'text', source: 'owned', key, defaultValue, ...meta };
	},
	color(
		key: string,
		defaultValue: string,
		meta: Omit<SettingFieldBase<string>, 'kind' | 'source' | 'key' | 'defaultValue'>
	): SettingFieldBase<string> {
		return { kind: 'color', source: 'owned', key, defaultValue, ...meta };
	},
	font(
		key: string,
		defaultValue: string,
		meta: Omit<SettingFieldBase<string>, 'kind' | 'source' | 'key' | 'defaultValue'>
	): SettingFieldBase<string> {
		return { kind: 'font', source: 'owned', key, defaultValue, ...meta };
	},
	path(
		key: string,
		defaultValue: string,
		meta: Omit<SettingFieldBase<string>, 'kind' | 'source' | 'key' | 'defaultValue'>
	): SettingFieldBase<string> {
		return { kind: 'path', source: 'owned', key, defaultValue, ...meta };
	}
} as const;

export const live = {
	toggle(
		key: string,
		meta: Omit<SettingFieldBase<boolean>, 'kind' | 'source' | 'key'> & {
			get: (ctx: ModuleContext<any>) => boolean;
			set: (value: boolean, ctx: ModuleContext<any>) => void | Promise<void>;
		}
	): SettingFieldBase<boolean> {
		return { kind: 'toggle', source: 'live', key, ...meta };
	},
	select<T extends string>(
		key: string,
		options: readonly SelectOption<T>[],
		meta: Omit<SettingFieldBase<T>, 'kind' | 'source' | 'key' | 'options'> & {
			get: (ctx: ModuleContext<any>) => T;
			set: (value: T, ctx: ModuleContext<any>) => void | Promise<void>;
		}
	): SettingFieldBase<T> {
		return { kind: 'select', source: 'live', key, options, ...meta };
	},
	text(
		key: string,
		meta: Omit<SettingFieldBase<string>, 'kind' | 'source' | 'key'> & {
			get: (ctx: ModuleContext<any>) => string;
			set: (value: string, ctx: ModuleContext<any>) => void | Promise<void>;
		}
	): SettingFieldBase<string> {
		return { kind: 'text', source: 'live', key, ...meta };
	},
	action(
		key: string,
		meta: Omit<SettingFieldBase<void>, 'kind' | 'source' | 'key'> & {
			actionLabel: string;
			onAction: (ctx: ModuleContext<any>) => void | Promise<void>;
		}
	): SettingFieldBase<void> {
		return { kind: 'action', source: 'live', key, ...meta };
	}
} as const;

/** Identity helper providing full type checking for module settings declarations. */
export function defineSettings(contribution: ModuleSettingsContribution): ModuleSettingsContribution {
	return contribution;
}

export interface SettingsSearchHit {
	readonly pageId: string;
	readonly categoryId: string;
	readonly categoryLabel: string;
	readonly categoryColor: SettingsCategoryColor;
	readonly pageLabel: string;
	readonly pageIcon: string;
	readonly moduleId: string;
	readonly anchorKey?: string;
	readonly title: string;
	readonly description: string;
	readonly score: number;
}

export interface ResolvedSettingsPage {
	readonly page: SettingsPageDef;
	readonly category: SettingsCategoryDef;
	readonly panes: readonly (SettingsCustomPane & { readonly moduleId: string; readonly page: string })[];
	readonly groups: readonly (SettingsGroupDef & {
		readonly moduleId: string;
		readonly mirroredFrom?: string;
	})[];
	readonly summaryLoaders: readonly { readonly moduleId: string; readonly fn: (ctx: ModuleContext<any>) => string | null }[];
}

/**
 * Host-owned registry collecting settings contributions from all active modules,
 * merging multi-module groups + `alsoIn` mirrors into the 3-level hierarchy,
 * and powering instant full-text search for both Settings UI and Launcher.
 */
export class SettingsRegistry {
	private readonly contributions = new Map<string, ModuleSettingsContribution>();
	private readonly listeners = new Set<() => void>();

	register(contribution: ModuleSettingsContribution): Unsubscribe {
		this.contributions.set(contribution.moduleId, contribution);
		this.notify();
		return () => {
			if (this.contributions.get(contribution.moduleId) === contribution) {
				this.contributions.delete(contribution.moduleId);
				this.notify();
			}
		};
	}

	unregister(moduleId: string): void {
		if (this.contributions.delete(moduleId)) {
			this.notify();
		}
	}

	subscribe(fn: () => void): Unsubscribe {
		this.listeners.add(fn);
		return () => {
			this.listeners.delete(fn);
		};
	}

	private notify(): void {
		for (const fn of this.listeners) {
			try {
				fn();
			} catch {
				// ignore listener errors
			}
		}
	}

	getCategories(): SettingsCategoryDef[] {
		const map = new Map<string, SettingsCategoryDef>();
		for (const cat of DEFAULT_SETTINGS_CATEGORIES) map.set(cat.id, cat);
		for (const contrib of this.contributions.values()) {
			for (const cat of contrib.categories ?? []) map.set(cat.id, cat);
		}
		return [...map.values()].sort((a, b) => a.order - b.order || a.label.localeCompare(b.label));
	}

	getPagesMap(): Map<string, SettingsPageDef> {
		const map = new Map<string, SettingsPageDef>();
		for (const page of DEFAULT_SETTINGS_PAGES) map.set(page.id, page);
		for (const contrib of this.contributions.values()) {
			for (const page of contrib.pages ?? []) map.set(page.id, page);
		}
		return map;
	}

	/** Returns all non-empty pages grouped under their categories, sorted deterministically. */
	getResolvedPages(): ResolvedSettingsPage[] {
		const cats = new Map(this.getCategories().map((c) => [c.id, c]));
		const pages = this.getPagesMap();
		const panesByPage = new Map<string, Array<SettingsCustomPane & { moduleId: string; page: string }>>();
		const groupsByPage = new Map<string, Array<SettingsGroupDef & { moduleId: string; mirroredFrom?: string }>>();
		const summariesByPage = new Map<string, Array<{ moduleId: string; fn: (ctx: ModuleContext<any>) => string | null }>>();

		for (const contrib of this.contributions.values()) {
			if (contrib.page && contrib.pageSummary) {
				const arr = summariesByPage.get(contrib.page) ?? [];
				arr.push({ moduleId: contrib.moduleId, fn: contrib.pageSummary });
				summariesByPage.set(contrib.page, arr);
			}
			for (const pane of contrib.panes ?? []) {
				const arr = panesByPage.get(pane.page) ?? [];
				arr.push({ ...pane, moduleId: contrib.moduleId });
				panesByPage.set(pane.page, arr);
			}
			for (const group of contrib.groups ?? []) {
				const visibleFields = group.fields.filter((f) => !f.hidden);
				if (visibleFields.length > 0) {
					const arr = groupsByPage.get(group.page) ?? [];
					arr.push({ ...group, fields: visibleFields, moduleId: contrib.moduleId });
					groupsByPage.set(group.page, arr);
				}
				// Mirror `alsoIn` fields cleanly into secondary pages with zero state duplication
				const mirrorBuckets = new Map<string, SettingFieldBase<any>[]>();
				for (const field of visibleFields) {
					for (const targetPage of field.alsoIn ?? []) {
						if (targetPage === group.page) continue;
						const list = mirrorBuckets.get(targetPage) ?? [];
						list.push(field);
						mirrorBuckets.set(targetPage, list);
					}
				}
				for (const [targetPage, mirroredFields] of mirrorBuckets) {
					const arr = groupsByPage.get(targetPage) ?? [];
					arr.push({
						id: `${group.id}__mirror__${contrib.moduleId}`,
						page: targetPage,
						title: group.title,
						description: group.description,
						order: (group.order ?? 50) + 100,
						fields: mirroredFields,
						moduleId: contrib.moduleId,
						mirroredFrom: group.page
					});
					groupsByPage.set(targetPage, arr);
				}
			}
		}

		// Auto-synthesize fallback page metadata for any `category/slug` targeted by a module
		// that did not explicitly declare a `pages` entry (zero hardcoded module pages in host).
		const referencedPageIds = new Set<string>([...panesByPage.keys(), ...groupsByPage.keys()]);
		for (const pageId of referencedPageIds) {
			if (pages.has(pageId)) continue;
			const slashIdx = pageId.indexOf('/');
			const catId = slashIdx > 0 ? pageId.slice(0, slashIdx) : 'system';
			const slug = slashIdx > 0 ? pageId.slice(slashIdx + 1) : pageId;
			const cat = cats.get(catId) ?? DEFAULT_SETTINGS_CATEGORIES[DEFAULT_SETTINGS_CATEGORIES.length - 1]!;
			const label = slug
				.split(/[-_]+/)
				.filter(Boolean)
				.map((w) => w.charAt(0).toUpperCase() + w.slice(1))
				.join(' ');
			pages.set(pageId, {
				id: pageId,
				category: cat.id,
				label: label || pageId,
				description: '',
				icon: cat.icon,
				order: 90
			});
		}

		const resolved: ResolvedSettingsPage[] = [];
		for (const page of pages.values()) {
			const pagePanes = (panesByPage.get(page.id) ?? []).sort((a, b) => (a.order ?? 10) - (b.order ?? 10));
			const pageGroups = (groupsByPage.get(page.id) ?? []).sort((a, b) => (a.order ?? 50) - (b.order ?? 50));
			if (pagePanes.length === 0 && pageGroups.length === 0) continue;
			const category = cats.get(page.category) ?? DEFAULT_SETTINGS_CATEGORIES[DEFAULT_SETTINGS_CATEGORIES.length - 1]!;
			resolved.push({
				page,
				category,
				panes: pagePanes,
				groups: pageGroups,
				summaryLoaders: summariesByPage.get(page.id) ?? []
			});
		}

		return resolved.sort(
			(a, b) =>
				a.category.order - b.category.order ||
				a.page.order - b.page.order ||
				a.page.label.localeCompare(b.page.label)
		);
	}

	/** Full-text search across every page, group, field, keyword, and custom-pane searchEntry. */
	search(rawQuery: string, limit = 24): SettingsSearchHit[] {
		const q = rawQuery.trim().toLowerCase();
		if (!q) return [];
		const terms = q.split(/\s+/).filter(Boolean);
		const hits: SettingsSearchHit[] = [];

		const scoreText = (title: string, desc: string, keywords: readonly string[]): number => {
			const t = title.toLowerCase();
			const d = desc.toLowerCase();
			const kw = keywords.join(' ').toLowerCase();
			const hay = `${t} ${d} ${kw}`;
			for (const term of terms) {
				if (!hay.includes(term)) return 0;
			}
			let score = 10;
			if (t === q) score += 100;
			else if (t.startsWith(q)) score += 60;
			else if (t.includes(q)) score += 35;
			if (kw.includes(q)) score += 25;
			if (d.includes(q)) score += 10;
			return score;
		};

		for (const rp of this.getResolvedPages()) {
			const { page, category } = rp;
			const pageScore = scoreText(page.label, `${category.label} ${page.description}`, [page.id, category.id]);
			if (pageScore > 0) {
				hits.push({
					pageId: page.id,
					categoryId: category.id,
					categoryLabel: category.label,
					categoryColor: category.color,
					pageLabel: page.label,
					pageIcon: page.icon,
					moduleId: rp.panes[0]?.moduleId ?? rp.groups[0]?.moduleId ?? 'settings',
					title: page.label,
					description: page.description,
					score: pageScore + 5
				});
			}

			for (const pane of rp.panes) {
				for (const entry of pane.searchEntries ?? []) {
					const s = scoreText(entry.title, `${page.label} ${entry.description ?? ''}`, entry.keywords ?? []);
					if (s > 0) {
						hits.push({
							pageId: page.id,
							categoryId: category.id,
							categoryLabel: category.label,
							categoryColor: category.color,
							pageLabel: page.label,
							pageIcon: page.icon,
							moduleId: pane.moduleId,
							anchorKey: entry.id,
							title: entry.title,
							description: entry.description ?? `${category.label} › ${page.label}`,
							score: s
						});
					}
				}
			}

			for (const group of rp.groups) {
				if (group.mirroredFrom) continue; // avoid duplicate search hits for `alsoIn` mirrors
				for (const field of group.fields) {
					const s = scoreText(
						field.label,
						`${group.title} ${field.description ?? ''}`,
						[field.key, ...(field.keywords ?? [])]
					);
					if (s > 0) {
						hits.push({
							pageId: page.id,
							categoryId: category.id,
							categoryLabel: category.label,
							categoryColor: category.color,
							pageLabel: page.label,
							pageIcon: page.icon,
							moduleId: group.moduleId,
							anchorKey: `${group.moduleId}.${field.key}`,
							title: field.label,
							description: field.description ?? `${category.label} › ${page.label}`,
							score: s
						});
					}
				}
			}
		}

		return hits.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title)).slice(0, limit);
	}
}
