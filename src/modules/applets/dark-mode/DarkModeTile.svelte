<script lang="ts">
	/**
	 * Uniform Dark Mode Quick-Toggle ControlTile (`src/modules/applets/dark-mode/DarkModeTile.svelte`).
	 */
	import type { PortalContract } from '#modules/xdg-portal/types';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
	import {
		getDarkModeContext,
		readThemeSnapshot,
		resolveIsLightTheme,
		type DarkModeConfig,
		type ThemeSnapshotLike
	} from './index.ts';

	let {
		ctx,
		host,
		span = 1,
		expanded = false
	}: {
		ctx?: ModuleContext<DarkModeConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<DarkModeConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDarkModeContext());
	const portal = $derived<PortalContract | undefined>(
		resolvedCtx?.useOptional<PortalContract>('portal') ?? host?.registry?.useOptional<PortalContract>('portal')
	);

	let themeSnap = $state<ThemeSnapshotLike | null>(readThemeSnapshot());

	$effect(() => {
		const c = resolvedCtx;
		themeSnap = readThemeSnapshot();
		if (!c) return;
		return c.on('theme:changed', (payload) => {
			if (payload && typeof payload === 'object') {
				themeSnap = payload as ThemeSnapshotLike;
			} else {
				themeSnap = readThemeSnapshot();
			}
		});
	});

	const isLight = $derived(resolveIsLightTheme(themeSnap, portal?.colorScheme));
	const isDark = $derived(!isLight);

	function handleToggle() {
		if (resolvedCtx) {
			resolvedCtx.emit('theme:toggle-dark');
			return;
		}
		if (portal) {
			void portal.setColorScheme(isDark ? 'prefer-light' : 'prefer-dark');
		}
	}
</script>

<ControlTile
	{span}
	icon="dark_mode"
	iconFilled={isDark}
	title="Dark Mode"
	shortTitle="Dark"
	subtitle={isDark ? 'On' : 'Off'}
	active={isDark}
	{expanded}
	tooltip={isDark ? 'Dark Mode: On · Click for Light Mode' : 'Dark Mode: Off · Click for Dark Mode'}
	actionTooltip={isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
	onAction={handleToggle}
/>
