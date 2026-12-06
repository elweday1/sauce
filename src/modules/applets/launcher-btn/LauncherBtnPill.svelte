<script lang="ts">
	/**
	 * Iconic 9-Dot App Launcher Bar Pill (`src/modules/applets/launcher-btn/LauncherBtnPill.svelte`).
	 *
	 * - Matches `docs/themes.png` far-left `shell-pill icon-only` with `<MatIcon name="apps" size={18} />`.
	 * - Left-click launches optional custom `config.command`, emits `launcher:toggle`,
	 *   or falls back to compositor overview when available.
	 * - Right-click & touch `longPress` (`contextMenuTrigger`) open a lazy `ContextMenu`
	 *   with Navigation, Quick Tools, live Theme Style switcher, and Session controls.
	 */
	import { onDestroy } from 'svelte';
	import { exec } from '#sys/process';
	import type { ModuleContext, UiHostContext } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import type { CompositorContract } from './deps.types.ts';
	import { getLauncherBtnContext, type LauncherBtnConfig } from './index.ts';

	interface ThemeStyleOption {
		readonly id: string;
		readonly label: string;
		readonly isLight?: boolean;
		readonly custom?: boolean;
	}

	type LegacyLauncherHost = UiHostContext & {
		readonly config?: {
			readonly modules?: {
				readonly launcher?: {
					readonly options?: {
						readonly command?: unknown;
					};
				};
			};
		};
	};

	const FALLBACK_THEME_STYLES: readonly ThemeStyleOption[] = [
		{ id: 'glass', label: 'Glass', isLight: false },
		{ id: 'glass-light', label: 'Glass Light', isLight: true },
		{ id: 'high-contrast', label: 'High Contrast', isLight: false }
	];

	function readGlobalThemeSnapshot(): unknown {
		return (globalThis as Record<string, unknown>).__SHELL_THEME_SNAPSHOT__;
	}

	function readNonEmptyString(value: unknown): string | null {
		return typeof value === 'string' && value.trim() ? value.trim() : null;
	}

	function readStyleArray(obj: Record<string, unknown> | null): unknown[] | null {
		if (!obj) return null;
		if (Array.isArray(obj.available)) return obj.available;
		if (Array.isArray(obj.availableStyles)) return obj.availableStyles;
		if (Array.isArray(obj.styles)) return obj.styles;
		return null;
	}

	function formatStyleLabel(id: string): string {
		const known = FALLBACK_THEME_STYLES.find((s) => s.id === id);
		if (known) return known.label;
		return id
			.replace(/[-_]+/g, ' ')
			.replace(/\b\w/g, (ch) => ch.toUpperCase());
	}

	function parseThemeSnapshot(raw: unknown): {
		activeStyle: string;
		styles: ThemeStyleOption[];
		hasStylesList: boolean;
	} {
		const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
		const snapObj =
			obj?.snapshot && typeof obj.snapshot === 'object'
				? (obj.snapshot as Record<string, unknown>)
				: null;

		const activeStyle =
			readNonEmptyString(obj?.style) ??
			readNonEmptyString(obj?.activeStyle) ??
			readNonEmptyString(snapObj?.style) ??
			readNonEmptyString(snapObj?.activeStyle) ??
			'glass';

		const rawStyles = readStyleArray(obj) ?? readStyleArray(snapObj);

		if (!rawStyles || rawStyles.length === 0) {
			return { activeStyle, styles: [...FALLBACK_THEME_STYLES], hasStylesList: false };
		}

		const styles: ThemeStyleOption[] = [];
		const seen = new Set<string>();
		for (const item of rawStyles) {
			if (typeof item === 'string' && item.trim()) {
				const id = item.trim();
				if (seen.has(id)) continue;
				seen.add(id);
				styles.push({ id, label: formatStyleLabel(id) });
			} else if (item && typeof item === 'object') {
				const rec = item as Record<string, unknown>;
				const id = readNonEmptyString(rec.id);
				if (!id || seen.has(id)) continue;
				seen.add(id);
				const label = readNonEmptyString(rec.label) ?? formatStyleLabel(id);
				styles.push({
					id,
					label,
					...(typeof rec.isLight === 'boolean' ? { isLight: rec.isLight } : {}),
					...(typeof rec.custom === 'boolean' ? { custom: rec.custom } : {})
				});
			}
		}

		return {
			activeStyle,
			styles: styles.length > 0 ? styles : [...FALLBACK_THEME_STYLES],
			hasStylesList: styles.length > 0
		};
	}

	let {
		ctx = null,
		host = null,
		config,
		active = false
	}: {
		ctx?: ModuleContext<LauncherBtnConfig> | null;
		host?: LegacyLauncherHost | null;
		config?: Partial<LauncherBtnConfig>;
		active?: boolean;
	} = $props();

	const ownCtx = $derived(getLauncherBtnContext());
	const resolvedCtx = $derived(ctx ?? ownCtx);
	const mergedConfig = $derived<LauncherBtnConfig>({
		...(ownCtx?.config ?? (ctx?.id === 'launcher-btn' ? ctx.config : undefined) ?? {}),
		...(config ?? {})
	});
	const compositor = $derived(
		resolvedCtx?.useOptional<CompositorContract>('compositor') ?? null
	);

	let wmHasOverview = $state(false);
	let wmOverviewOpen = $state(false);
	let ctxMenu: ContextMenuApi | null = null;
	let launcherOpen = $state(false);
	let destroyed = false;

	onDestroy(() => {
		destroyed = true;
	});

	const initialTheme = parseThemeSnapshot(readGlobalThemeSnapshot());
	let activeThemeStyle = $state<string>(initialTheme.activeStyle);
	let themeStyles = $state<ThemeStyleOption[]>(initialTheme.styles);

	$effect(() => {
		const c = resolvedCtx;
		const comp = compositor;
		const snap = readGlobalThemeSnapshot();
		if (snap) {
			const parsed = parseThemeSnapshot(snap);
			activeThemeStyle = parsed.activeStyle;
			if (parsed.hasStylesList) {
				themeStyles = parsed.styles;
			}
		}

		wmHasOverview = Boolean(comp?.overview);
		wmOverviewOpen = Boolean(comp?.overview?.isOpen);

		if (!c) {
			launcherOpen = false;
			return;
		}

		const offTheme = c.on('theme:changed', (payload) => {
			const globalSnap = readGlobalThemeSnapshot();
			const parsed = parseThemeSnapshot(
				payload && typeof payload === 'object' ? payload : globalSnap
			);
			activeThemeStyle = parsed.activeStyle;
			if (parsed.hasStylesList) {
				themeStyles = parsed.styles;
			} else if (globalSnap) {
				const globalParsed = parseThemeSnapshot(globalSnap);
				themeStyles = globalParsed.styles;
			}
		});

		const offLauncherState = c.on('launcher:state', (payload) => {
			if (payload && typeof payload === 'object' && 'open' in payload) {
				launcherOpen = Boolean((payload as { open?: unknown }).open);
			}
		});

		let offWmUpdate: (() => void) | null = null;
		let offWmDispose: (() => void) | null = null;
		const syncWmOverview = (
			statePayload?: { backend?: string; overviewOpen?: boolean } | null
		) => {
			const supportsOverview = comp
				? Boolean(comp.overview)
				: !statePayload?.backend || statePayload.backend === 'niri';
			wmHasOverview = supportsOverview;
			wmOverviewOpen = supportsOverview && Boolean(statePayload?.overviewOpen);
		};

		const offWmState = c.on<{ backend?: string; overviewOpen?: boolean }>('wm:state', (d, ev) => {
			offWmUpdate?.();
			offWmDispose?.();
			syncWmOverview(d);
			offWmUpdate = ev.onUpdate((next) => {
				syncWmOverview(next);
			});
			offWmDispose = ev.onDispose(() => {
				offWmUpdate = null;
				offWmDispose = null;
				wmHasOverview = Boolean(comp?.overview);
				wmOverviewOpen = false;
			});
		});

		return () => {
			offTheme();
			offLauncherState();
			offWmState();
			offWmUpdate?.();
			offWmDispose?.();
			offWmUpdate = null;
			offWmDispose = null;
			launcherOpen = false;
			wmHasOverview = false;
			wmOverviewOpen = false;
		};
	});

	function resolveCustomCommand(): string[] | null {
		const raw = mergedConfig.command ?? host?.config?.modules?.launcher?.options?.command;
		if (Array.isArray(raw)) {
			const cleaned = raw
				.map((part) => (typeof part === 'string' ? part.trim() : ''))
				.filter(Boolean);
			return cleaned.length > 0 ? cleaned : null;
		}
		if (typeof raw === 'string' && raw.trim()) {
			const parts = raw.trim().split(/\s+/).filter(Boolean);
			return parts.length > 0 ? parts : null;
		}
		return null;
	}

	function toggleOverview(): void {
		if (resolvedCtx) {
			resolvedCtx.emit('wm:toggle-overview', {});
		} else if (compositor?.overview) {
			void compositor.overview.toggle().catch(() => {});
		}
	}

	function triggerBuiltinOrOverview(): void {
		const hasLauncher = Boolean(
			resolvedCtx?.getActiveModules?.().some((m) => m.id === 'launcher')
		);
		if (hasLauncher) {
			resolvedCtx?.emit('launcher:toggle');
			return;
		}
		if (wmHasOverview) {
			toggleOverview();
			return;
		}
		resolvedCtx?.emit('launcher:toggle');
	}

	function launchAppLauncher(): void {
		const customCmd = resolveCustomCommand();
		if (customCmd) {
			void exec(customCmd)
				.then((res) => {
					if (!res.ok && !destroyed) triggerBuiltinOrOverview();
				})
				.catch(() => {
					if (!destroyed) triggerBuiltinOrOverview();
				});
			return;
		}
		triggerBuiltinOrOverview();
	}

	function styleMenuIcon(st: ThemeStyleOption): string {
		if (st.id === 'high-contrast') return 'contrast';
		if (st.isLight || st.id === 'glass-light' || st.id.endsWith('-light')) return 'light_mode';
		if (st.custom) return 'palette';
		return 'blur_on';
	}

	const isHighlighted = $derived(Boolean(active || launcherOpen || wmOverviewOpen));

	function buildCtxItems(): ContextMenuItem[] {
		const items: ContextMenuItem[] = [
			{ id: 'hdr-nav', label: 'Navigation', section: true },
			{
				id: 'apps',
				label: 'App Launcher',
				icon: 'apps',
				action: () => launchAppLauncher()
			}
		];

		if (wmHasOverview) {
			items.push({
				id: 'overview',
				label: 'Workspace Overview',
				icon: 'view_carousel',
				checked: wmOverviewOpen,
				action: () => toggleOverview()
			});
		}

		items.push(
			{
				id: 'window-switcher',
				label: 'Window Switcher',
				icon: 'layers',
				action: () => resolvedCtx?.emit('window-switcher:open')
			},
			{
				id: 'keybinds-hud',
				label: 'Keybinds HUD',
				icon: 'keyboard_command_key',
				action: () => resolvedCtx?.emit('keybinds-hud:open')
			},
			{ id: 'sep-tools', label: '', separator: true },
			{ id: 'hdr-tools', label: 'Quick Tools', section: true },
			{
				id: 'wallpaper-next',
				label: 'Next Wallpaper',
				icon: 'wallpaper',
				action: () => resolvedCtx?.emit('wallpaper:next')
			},
			{
				id: 'capture-open',
				label: 'Screen Capture',
				icon: 'screenshot_region',
				action: () => resolvedCtx?.emit('capture:open')
			},
			{
				id: 'color-picker',
				label: 'Color Picker',
				icon: 'colorize',
				action: () => resolvedCtx?.emit('color-picker:pick')
			},
			{
				id: 'clipboard',
				label: 'Clipboard History',
				icon: 'content_paste',
				action: () =>
					resolvedCtx?.emit('bar:open-panel', { id: 'control-center', subpage: 'clipboard' })
			},
			{
				id: 'bar-edit',
				label: 'Customize Top Bar',
				icon: 'view_week',
				action: () => resolvedCtx?.emit('bar:edit')
			},
			{ id: 'sep-theme', label: '', separator: true },
			{ id: 'hdr-theme', label: 'Theme Style', section: true },
			...themeStyles.map(
				(st): ContextMenuItem => ({
					id: `theme-${st.id}`,
					label: st.custom ? `${st.label} (Custom)` : st.label,
					icon: styleMenuIcon(st),
					checked: activeThemeStyle === st.id,
					action: () => resolvedCtx?.emit('theme:set-style', { style: st.id, notify: true })
				})
			),
			{ id: 'sep-session', label: '', separator: true },
			{ id: 'hdr-session', label: 'Session', section: true },
			{
				id: 'a11y',
				label: 'Accessibility',
				icon: 'accessibility_new',
				action: () =>
					resolvedCtx?.emit('bar:open-panel', { id: 'control-center', subpage: 'a11y' })
			},
			{
				id: 'lock',
				label: 'Lock Screen',
				icon: 'lock',
				action: () => resolvedCtx?.emit('lock:request', { source: 'launcher-btn' })
			},
			{
				id: 'powermenu',
				label: 'Power Menu',
				icon: 'power_settings_new',
				danger: true,
				action: () => resolvedCtx?.emit('powermenu:open')
			}
		);

		return items;
	}
</script>

<button
	class="shell-pill icon-only"
	class:active={isHighlighted}
	halign="center"
	valign="center"
	focusable
	aria-label="App Launcher"
	aria-pressed={isHighlighted}
	tooltip="App Launcher (Right-click or long-press: Menu)"
	{@attach contextMenuTrigger(() => ctxMenu)}
	onclick={launchAppLauncher}
>
	<ContextMenu
		label="App launcher menu"
		items={buildCtxItems}
		minWidth={232}
		onbind={(api) => (ctxMenu = api)}
	/>
	<MatIcon name="apps" size={18} />
</button>
