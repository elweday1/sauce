<script lang="ts">
	/**
	 * Uniform Dark Mode Quick-Toggle ControlTile (`src/modules/applets/dark-mode/DarkModeTile.svelte`).
	 */
	import type { PortalContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile, useCapability, type CapabilityHostLike } from '#ui';
	import {
		getDarkModeContext,
		readThemeSnapshot,
		resolveIsLightTheme,
		resolveSnapshotLabel,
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
		host?: CapabilityHostLike | null;
		config?: Partial<DarkModeConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDarkModeContext());
	const portalCap = useCapability<PortalContract>(() => resolvedCtx, () => host, 'portal');
	const portal = $derived(portalCap.value);

	let themeSnap = $state<ThemeSnapshotLike | null>(readThemeSnapshot());
	$effect(() => {
		const c = resolvedCtx;
		themeSnap = readThemeSnapshot();
		return c?.on('theme:changed', (payload) => {
			themeSnap = payload && typeof payload === 'object' ? (payload as ThemeSnapshotLike) : readThemeSnapshot();
		});
	});

	const isDark = $derived(!resolveIsLightTheme(themeSnap, portal?.colorScheme));
	const canToggle = $derived(Boolean(resolvedCtx || portal));
	const styleLabel = $derived(resolveSnapshotLabel(themeSnap));
	const tooltip = $derived(
		!canToggle
			? 'Dark Mode · Theme controls unavailable'
			: `Dark Mode: ${isDark ? 'On' : 'Off'}${styleLabel ? ` (${styleLabel})` : ''} · ${isDark ? 'Click for Light Mode' : 'Click for Dark Mode'}`
	);

	function handleToggle() {
		if (resolvedCtx && themeSnap) {
			resolvedCtx.emit('theme:toggle-dark');
		} else if (portal) {
			void portal.setColorScheme(isDark ? 'prefer-light' : 'prefer-dark').catch((err) => {
				console.warn('[dark-mode] setColorScheme failed:', err);
			});
		} else {
			resolvedCtx?.emit('theme:toggle-dark');
		}
	}
</script>

<ControlTile
	{span}
	icon="dark_mode"
	tone="info"
	iconFilled={isDark}
	title="Dark Mode"
	shortTitle="Dark"
	subtitle={canToggle ? (isDark ? 'On' : 'Off') : 'Unavailable'}
	active={isDark}
	{expanded}
	{tooltip}
	actionTooltip={canToggle ? (isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode') : undefined}
	onAction={canToggle ? handleToggle : undefined}
/>
