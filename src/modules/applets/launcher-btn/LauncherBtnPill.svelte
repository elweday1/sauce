<script lang="ts">
	/**
	 * Iconic 9-Dot App Launcher Bar Pill (`src/modules/applets/launcher-btn/LauncherBtnPill.svelte`).
	 *
	 * - Matches `docs/themes.png` far-left `shell-pill icon-only` with `<MatIcon name="apps" size={18} />`.
	 * - Left-click launches optional custom `config.command`, emits `launcher:toggle`,
	 *   or falls back to `compositor.overview?.toggle()`.
	 * - Right-click & touch `longPress` (`contextMenuTrigger`) open a rich `ContextMenu`
	 *   with Navigation, Quick Tools, live Theme Style switcher, and Session controls.
	 */
	import type { CompositorContract } from '#modules/niri/types';
	import { execAsync } from '#gtk';
	import type { ModuleContext } from '#host/types';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getLauncherBtnContext, type LauncherBtnConfig } from './index.ts';

	interface ThemeStyleOption {
		readonly id: string;
		readonly label: string;
	}

	const FALLBACK_THEME_STYLES: readonly ThemeStyleOption[] = [
		{ id: 'glass', label: 'Glass' },
		{ id: 'glass-light', label: 'Glass Light' },
		{ id: 'high-contrast', label: 'High Contrast' }
	];

	function formatStyleLabel(id: string): string {
		const known = FALLBACK_THEME_STYLES.find((s) => s.id === id);
		if (known) return known.label;
		return id
			.replace(/[-_]+/g, ' ')
			.replace(/\b\w/g, (ch) => ch.toUpperCase());
	}

	function parseThemeSnapshot(raw: unknown): { activeStyle: string; styles: ThemeStyleOption[] } {
		const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
		const activeStyle =
			typeof obj?.style === 'string' && obj.style.trim()
				? obj.style.trim()
				: typeof obj?.activeStyle === 'string' && obj.activeStyle.trim()
					? obj.activeStyle.trim()
					: 'glass';

		const rawStyles = Array.isArray(obj?.available)
			? obj.available
			: Array.isArray(obj?.styles)
				? obj.styles
				: Array.isArray(obj?.availableStyles)
					? obj.availableStyles
					: null;

		if (!rawStyles || rawStyles.length === 0) {
			return { activeStyle, styles: [...FALLBACK_THEME_STYLES] };
		}

		const styles: ThemeStyleOption[] = [];
		const seen = new Set<string>();
		for (const item of rawStyles) {
			if (typeof item === 'string' && item.trim()) {
				const id = item.trim();
				if (seen.has(id)) continue;
				seen.add(id);
				styles.push({ id, label: formatStyleLabel(id) });
			} else if (item && typeof item === 'object' && typeof (item as { id?: unknown }).id === 'string') {
				const id = String((item as { id: string }).id).trim();
				if (!id || seen.has(id)) continue;
				seen.add(id);
				const rawLabel = (item as { label?: unknown }).label;
				const label =
					typeof rawLabel === 'string' && rawLabel.trim()
						? rawLabel.trim()
						: formatStyleLabel(id);
				styles.push({ id, label });
			}
		}

		return {
			activeStyle,
			styles: styles.length > 0 ? styles : [...FALLBACK_THEME_STYLES]
		};
	}

	let {
		ctx,
		host,
		config,
		active = false
	}: {
		ctx?: ModuleContext<LauncherBtnConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<LauncherBtnConfig>;
		active?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getLauncherBtnContext());
	const mergedConfig = $derived<LauncherBtnConfig>({
		...(resolvedCtx?.config ?? {}),
		...(config ?? {})
	});
	const compositor = $derived<CompositorContract | undefined>(
		resolvedCtx?.useOptional<CompositorContract>('compositor') ?? host?.registry?.useOptional<CompositorContract>('compositor')
	);

	let ctxMenu: ContextMenuApi | null = null;
	let launcherOpen = $state(false);

	const initialTheme = parseThemeSnapshot((globalThis as any).__SHELL_THEME_SNAPSHOT__);
	let activeThemeStyle = $state<string>(initialTheme.activeStyle);
	let themeStyles = $state<ThemeStyleOption[]>(initialTheme.styles);

	$effect(() => {
		const c = resolvedCtx;
		const snap = (globalThis as any).__SHELL_THEME_SNAPSHOT__;
		if (snap) {
			const parsed = parseThemeSnapshot(snap);
			activeThemeStyle = parsed.activeStyle;
			themeStyles = parsed.styles;
		}
		if (!c) return;

		const offTheme = c.on('theme:changed', (payload) => {
			const parsed = parseThemeSnapshot(
				payload && typeof payload === 'object'
					? payload
					: (globalThis as any).__SHELL_THEME_SNAPSHOT__
			);
			activeThemeStyle = parsed.activeStyle;
			if (
				payload &&
				typeof payload === 'object' &&
				(Array.isArray((payload as any).styles) || Array.isArray((payload as any).availableStyles))
			) {
				themeStyles = parsed.styles;
			} else if ((globalThis as any).__SHELL_THEME_SNAPSHOT__) {
				const globalParsed = parseThemeSnapshot((globalThis as any).__SHELL_THEME_SNAPSHOT__);
				themeStyles = globalParsed.styles;
			}
		});

		const offLauncherState = c.on('launcher:state', (payload) => {
			if (payload && typeof payload === 'object' && 'open' in payload) {
				launcherOpen = Boolean((payload as { open?: unknown }).open);
			}
		});

		return () => {
			offTheme();
			offLauncherState();
		};
	});

	function resolveCustomCommand(): string[] | null {
		const raw =
			mergedConfig.command ??
			(host as { config?: { modules?: { launcher?: { options?: { command?: unknown } } } } } | null)
				?.config?.modules?.launcher?.options?.command;
		if (Array.isArray(raw)) {
			const cleaned = raw.map((part) => String(part ?? '').trim()).filter(Boolean);
			return cleaned.length > 0 ? cleaned : null;
		}
		if (typeof raw === 'string' && raw.trim()) {
			const parts = raw.trim().split(/\s+/).filter(Boolean);
			return parts.length > 0 ? parts : null;
		}
		return null;
	}

	function triggerBuiltinOrOverview(): void {
		const hasLauncher = Boolean(
			resolvedCtx?.getActiveModules().some((m) => m.id === 'launcher')
		);
		if (hasLauncher) {
			resolvedCtx?.emit('launcher:toggle');
			return;
		}
		if (compositor?.overview) {
			void compositor.overview.toggle();
			return;
		}
		resolvedCtx?.emit('launcher:toggle');
	}

	function launchAppLauncher(): void {
		const customCmd = resolveCustomCommand();
		if (customCmd) {
			void execAsync(customCmd).catch(() => {
				triggerBuiltinOrOverview();
			});
			return;
		}
		triggerBuiltinOrOverview();
	}

	function styleMenuIcon(id: string): string {
		if (id === 'glass-light' || id.endsWith('-light')) return 'light_mode';
		if (id === 'high-contrast') return 'contrast';
		return 'blur_on';
	}

	const isHighlighted = $derived(
		Boolean(active || launcherOpen || compositor?.overview?.isOpen)
	);

	const ctxItems = $derived.by<ContextMenuItem[]>(() => {
		const items: ContextMenuItem[] = [
			{ id: 'hdr-nav', label: 'Navigation', section: true },
			{
				id: 'apps',
				label: 'App Launcher',
				icon: 'apps',
				action: () => launchAppLauncher()
			}
		];

		if (compositor?.overview) {
			items.push({
				id: 'overview',
				label: 'Workspace Overview',
				icon: 'view_carousel',
				checked: compositor.overview.isOpen,
				action: () => void compositor.overview?.toggle()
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
					label: st.label,
					icon: styleMenuIcon(st.id),
					checked: activeThemeStyle === st.id,
					action: () => {
						activeThemeStyle = st.id;
						resolvedCtx?.emit('theme:set-style', { style: st.id, notify: true });
					}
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
				action: () => {
					resolvedCtx?.emit('lock:lock');
					resolvedCtx?.emit('lock:request', { source: 'launcher-btn' });
				}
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
	});
</script>

<button
	class="shell-pill icon-only"
	class:active={isHighlighted}
	valign="center"
	focusable
	aria-label="App Launcher"
	aria-pressed={isHighlighted}
	tooltip="App Launcher (Right-click: Menu)"
	{@attach contextMenuTrigger(() => ctxMenu)}
	onclick={launchAppLauncher}
>
	<ContextMenu
		label="App launcher menu"
		items={ctxItems}
		minWidth={232}
		onbind={(api) => (ctxMenu = api)}
	/>
	<MatIcon name="apps" size={18} />
</button>
