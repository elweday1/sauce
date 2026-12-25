<script lang="ts">
	/**
	 * Layer-1 Dynamic Overlay Surface Host (`HostApp.svelte`).
	 *
	 * 100% opaque to all modules and providers:
	 * - Renders ONLY the `surfaces.overlay` components of active modules in `ShellHost`.
	 * - Resolves the active monitor strictly via `host.activeMonitorConnector` (updated by
	 *   any provider emitting `host:active-monitor`), with zero provider key lookups.
	 */
	import { onMount } from 'svelte';
	import { getGI, MonitorQuery, safeRemoveSource } from '#gtk';
	import { unrefNodeTimer, type ActiveModuleHandle, type ShellHost } from '#host';
	import ShellBoundary from './ui/components/ShellBoundary.svelte';
	import GlassRimOverlay from './ui/components/GlassRimOverlay.svelte';
	import { registerSlot } from './ui/lib/slots.svelte.ts';
	import { evictBlurCache } from './ui/lib/blurred-backdrop-cache.ts';
	import { evictThumbnailCache } from './ui/lib/thumbnail-cache.ts';

	let {
		app,
		host,
		onShutdown
	}: {
		app: any;
		host: ShellHost;
		onShutdown?: () => void;
	} = $props();

	interface MountedOverlay {
		readonly id: string;
		readonly revision: number;
		readonly handle: ActiveModuleHandle;
		readonly component: any;
	}

	const monitorQuery = new MonitorQuery();
	const monitorSnapshots = $derived(monitorQuery.current);
	let activeConnector = $state<string | null>(null);

	const activeMonitor = $derived.by(() => {
		if (activeConnector && monitorSnapshots.length > 1) {
			const match = monitorSnapshots.find((m) => m.connector === activeConnector);
			if (match) return match.monitor;
		}
		return monitorSnapshots[0]?.monitor ?? null;
	});

	let overlays = $state<MountedOverlay[]>([]);
	let revisions = new Map<string, number>();
	let syncGeneration = 0;
	let isMounted = true;
	let settingsRequestSeq = 0;

	// Lazy host-owned Settings window (0 KB parsed until first opened)
	let settingsOpen = $state(false);
	let settingsOpenSeq = $state(0);
	let settingsPage = $state<string | null>(null);
	let settingsAnchor = $state<string | null>(null);
	let settingsSearch = $state<string | null>(null);
	let SettingsWindowComp = $state<any>(null);
	let settingsCssLoaded = false;
	const SETTINGS_DEHYDRATE_AFTER_MS = 60_000;
	let settingsIdleTimerId: number | ReturnType<typeof setTimeout> | null = null;
	let staggerTimerId: number | ReturnType<typeof setTimeout> | null = null;

	function clearHostTimer(id: number | ReturnType<typeof setTimeout> | null): null {
		if (id === null) return null;
		const GLib = getGI('GLib', '2.0');
		if (typeof id === 'number' && GLib) {
			safeRemoveSource(GLib, id);
		} else {
			clearTimeout(id as ReturnType<typeof setTimeout>);
		}
		return null;
	}

	function scheduleSettingsDehydration(): void {
		settingsIdleTimerId = clearHostTimer(settingsIdleTimerId);
		if (!isMounted) return;
		const fire = () => {
			settingsIdleTimerId = null;
			if (!isMounted || settingsOpen) return;
			SettingsWindowComp = null;
			if (settingsCssLoaded) {
				try {
					host.css.unregisterModuleCss('host-settings');
				} catch {
					// ignore CSS cleanup failure
				}
				settingsCssLoaded = false;
			}
			try {
				evictBlurCache();
			} catch {
				// ignore blur cache eviction failure
			}
			try {
				evictThumbnailCache();
			} catch {
				// ignore thumbnail cache eviction failure
			}
			try {
				host.emit('host:memory-trim', { source: 'settings-dehydrate' });
			} catch {
				// ignore memory trim emit failure
			}
		};
		const GLib = getGI('GLib', '2.0');
		if (GLib?.timeout_add) {
			settingsIdleTimerId = GLib.timeout_add(
				GLib.PRIORITY_DEFAULT_IDLE ?? 200,
				SETTINGS_DEHYDRATE_AFTER_MS,
				() => {
					fire();
					return GLib.SOURCE_REMOVE ?? false;
				}
			);
		} else {
			const timer = setTimeout(fire, SETTINGS_DEHYDRATE_AFTER_MS);
			unrefNodeTimer(timer);
			settingsIdleTimerId = timer;
		}
	}

	function closeSettingsWindow(): void {
		settingsRequestSeq += 1;
		settingsOpen = false;
		scheduleSettingsDehydration();
	}

	async function openSettingsWindow(page?: string, anchor?: string, search?: string): Promise<void> {
		if (!isMounted) return;
		const reqSeq = ++settingsRequestSeq;
		settingsIdleTimerId = clearHostTimer(settingsIdleTimerId);
		settingsPage = page ?? null;
		settingsAnchor = anchor ?? null;
		settingsSearch = search ?? null;
		if (!settingsCssLoaded) {
			try {
				const cssMod = await import('./settings/style.css');
				if (!isMounted || reqSeq !== settingsRequestSeq) return;
				if (cssMod?.default) {
					host.css.registerModuleCss('host-settings', cssMod.default);
					settingsCssLoaded = true;
				}
			} catch (err) {
				console.error('[shell] Failed loading settings CSS:', err);
			}
		}
		if (!SettingsWindowComp) {
			try {
				const mod = await import('./settings/SettingsWindow.svelte');
				if (!isMounted || reqSeq !== settingsRequestSeq) return;
				SettingsWindowComp = mod?.default ?? mod;
			} catch (err) {
				console.error('[shell] Failed loading SettingsWindow:', err);
				return;
			}
		}
		if (!isMounted || reqSeq !== settingsRequestSeq) return;
		settingsOpenSeq += 1;
		settingsOpen = true;
	}

	async function syncOverlays(reloadedId?: string): Promise<void> {
		const gen = ++syncGeneration;
		staggerTimerId = clearHostTimer(staggerTimerId);
		if (reloadedId) {
			revisions.set(reloadedId, (revisions.get(reloadedId) ?? 0) + 1);
		}

		const active = host.getActiveModules();
		const overlayHandles = active.filter((h) => typeof h.surfaces.overlay === 'function');
		const prevById = new Map(overlays.map((o) => [o.id, o]));

		// Load all overlay JS chunks in parallel (reusing unchanged active handles across syncs)
		const settled = await Promise.all(
			overlayHandles.map(async (handle) => {
				if (handle.id !== reloadedId) {
					const existing = prevById.get(handle.id);
					if (existing && existing.handle === handle) {
						return existing;
					}
				}
				try {
					const loaded = await handle.surfaces.overlay!();
					const component = loaded?.default ?? loaded;
					if (!component) return null;
					return {
						id: handle.id,
						revision: revisions.get(handle.id) ?? 0,
						handle,
						component
					} satisfies MountedOverlay;
				} catch (err) {
					console.error(`[shell] Failed loading overlay surface for module "${handle.id}":`, err);
					void host.quarantineModule(handle.id, err, 'render');
					return null;
				}
			})
		);

		if (!isMounted || gen !== syncGeneration) return;
		const allNext = settled.filter((x): x is MountedOverlay => x !== null);

		// On initial boot (no overlays mounted yet), mount immediate chrome surfaces first
		// (`meta.mountPriority === 'immediate'`), then stagger hidden on-demand overlays in small
		// idle batches so the main loop never stalls during boot.
		if (overlays.length === 0 && allNext.length > 4) {
			const isImmediate = (o: MountedOverlay) =>
				(o.handle.manifest?.meta?.mountPriority ?? o.handle.def.meta?.mountPriority) ===
				'immediate';
			const priority = allNext.filter(isImmediate);
			const deferred = allNext.filter((o) => !isImmediate(o));
			overlays = priority;
			if (deferred.length === 0) return;

			const GLib = getGI('GLib', '2.0');
			let cursor = 0;
			const mountNextBatch = () => {
				if (!isMounted || gen !== syncGeneration) return;
				const slice = deferred.slice(cursor, cursor + 2);
				cursor += slice.length;
				if (slice.length > 0) {
					overlays = [...overlays, ...slice];
				}
				if (cursor < deferred.length) {
					if (GLib?.timeout_add) {
						staggerTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 24, () => {
							staggerTimerId = null;
							mountNextBatch();
							return GLib.SOURCE_REMOVE ?? false;
						});
					} else {
						staggerTimerId = setTimeout(() => {
							staggerTimerId = null;
							mountNextBatch();
						}, 24);
					}
				}
			};

			if (GLib?.timeout_add) {
				staggerTimerId = GLib.timeout_add(GLib.PRIORITY_DEFAULT_IDLE ?? 200, 32, () => {
					staggerTimerId = null;
					mountNextBatch();
					return GLib.SOURCE_REMOVE ?? false;
				});
			} else {
				staggerTimerId = setTimeout(() => {
					staggerTimerId = null;
					mountNextBatch();
				}, 32);
			}
			return;
		}

		overlays = allNext;
	}

	onMount(() => {
		activeConnector = host.activeMonitorConnector;
		const unsubs = [
			host.on('host:started', () => void syncOverlays()),
			host.on('host:module-enabled', () => void syncOverlays()),
			host.on('host:module-disabled', () => void syncOverlays()),
			host.on('host:module-hydrated', () => void syncOverlays()),
			host.on('host:module-dehydrated', () => void syncOverlays()),
			host.on('host:config-applied', () => void syncOverlays()),
			host.on('host:module-reloaded', (payload: any) => void syncOverlays(payload?.id)),
			host.on('host:active-monitor', (payload) => {
				activeConnector = payload?.connector ?? null;
			}),
			host.on('host:settings-open', (payload) => {
				void openSettingsWindow(payload?.page, payload?.anchor, payload?.search);
			})
		];

		// `host:started` already triggers `syncOverlays()` — avoid running it twice on boot
		void host.start().catch((err) => {
			console.error('[shell] ShellHost failed to start:', err);
			try {
				if (typeof app?.quit === 'function') {
					app.quit();
				} else {
					getGI('Gio', '2.0')?.Application?.get_default?.()?.quit?.();
				}
			} catch {
				// ignore quit failures during fatal boot abort
			}
		});

		return () => {
			isMounted = false;
			syncGeneration += 1;
			settingsRequestSeq += 1;
			staggerTimerId = clearHostTimer(staggerTimerId);
			settingsIdleTimerId = clearHostTimer(settingsIdleTimerId);
			for (const unsub of unsubs) unsub();
			onShutdown?.();
			void host.stop();
		};
	});

	// Default token-driven surface overlay fallback (priority -100).
	// Registered in `onMount` (not `$effect`) so `registerSlot`'s `slotRevision += 1` never loops.
	// Any `role: "style"` module can override `ui.surfaceOverlay` via `registerSlot()` without editing UI widgets.
	onMount(() => {
		return registerSlot('ui.surfaceOverlay', defaultSurfaceOverlay, {
			id: 'host:surface-overlay',
			priority: -100
		});
	});
</script>

{#snippet defaultSurfaceOverlay(props: { active?: boolean; radiusOverride?: number } = {})}
	<GlassRimOverlay
		type="overlay"
		active={Boolean(props?.active)}
		radiusOverride={props?.radiusOverride}
	/>
{/snippet}

{#each overlays as item (`${item.id}:${item.revision}`)}
	{@const OverlayComponent = item.component}
	<ShellBoundary
		name={item.id}
		variant="overlay"
		monitor={activeMonitor}
		onerror={(err) => {
			void host.quarantineModule(item.id, err, 'render');
		}}
	>
		<OverlayComponent
			{app}
			{host}
			handle={item.handle}
			ctx={item.handle.ctx}
			config={item.handle.config}
			monitor={activeMonitor}
		/>
	</ShellBoundary>
{/each}

{#if SettingsWindowComp && settingsOpen}
	<ShellBoundary
		name="settings"
		variant="overlay"
		monitor={activeMonitor}
		onerror={(err) => {
			console.error('[shell] Settings window render fault:', err);
			closeSettingsWindow();
		}}
	>
		<SettingsWindowComp
			{host}
			open={settingsOpen}
			openSeq={settingsOpenSeq}
			initialPage={settingsPage}
			initialAnchor={settingsAnchor}
			initialSearch={settingsSearch}
			onClose={() => {
				closeSettingsWindow();
			}}
		/>
	</ShellBoundary>
{/if}
