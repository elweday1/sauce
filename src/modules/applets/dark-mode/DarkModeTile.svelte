<script lang="ts">
	/**
	 * Uniform Dark Mode Quick-Toggle ControlTile (`src/modules/applets/dark-mode/DarkModeTile.svelte`).
	 */
	import type { PortalContract } from './deps.types.ts';
	import type { ModuleContext } from '#host';
	import { ControlTile } from '#ui';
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
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<DarkModeConfig>;
		span?: number;
		expanded?: boolean;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getDarkModeContext());
	const portal = $derived<PortalContract | undefined>(
		resolvedCtx?.useOptional<PortalContract>('portal') ??
			host?.registry?.useOptional<PortalContract>('portal')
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
	const canToggle = $derived(Boolean(resolvedCtx || portal));
	const styleLabel = $derived(resolveSnapshotLabel(themeSnap));

	const subtitle = $derived(canToggle ? (isDark ? 'On' : 'Off') : 'Unavailable');
	const tooltip = $derived.by(() => {
		if (!canToggle) return 'Dark Mode · Theme controls unavailable';
		const stateLabel = isDark ? 'On' : 'Off';
		const styleNote = styleLabel ? ` (${styleLabel})` : '';
		const actionHint = isDark ? 'Click for Light Mode' : 'Click for Dark Mode';
		return `Dark Mode: ${stateLabel}${styleNote} · ${actionHint}`;
	});

	function handleToggle() {
		if (resolvedCtx && themeSnap) {
			resolvedCtx.emit('theme:toggle-dark');
			return;
		}
		if (portal) {
			void portal.setColorScheme(isDark ? 'prefer-light' : 'prefer-dark').catch((err) => {
				console.warn('[dark-mode] setColorScheme failed:', err);
			});
			return;
		}
		if (resolvedCtx) {
			resolvedCtx.emit('theme:toggle-dark');
		}
	}
</script>

<ControlTile
	{span}
	icon="dark_mode"
	iconFilled={isDark}
	title="Dark Mode"
	shortTitle="Dark"
	{subtitle}
	active={isDark}
	{expanded}
	{tooltip}
	actionTooltip={canToggle ? (isDark ? 'Switch to Light Mode' : 'Switch to Dark Mode') : undefined}
	onAction={canToggle ? handleToggle : undefined}
/>
