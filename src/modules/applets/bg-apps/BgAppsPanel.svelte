<script lang="ts">
	import type { BackgroundApp, PortalContract } from './deps.types.ts';
	import { clipboard, icons } from '#sys/desktop';
	import { announce } from '#ui/a11y';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		EmptyState,
		MatIcon,
		PanelShell,
		truncate,
		useDeferredReady,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getBgAppsContext, type BgAppsModuleConfig } from './index.ts';

	interface IndexedApp {
		readonly key: string;
		readonly app: BackgroundApp;
	}

	const MAX_ICON_CACHE = 64;

	let {
		presentation = 'popover',
		active = true,
		onBack,
		onback,
		onClose,
		onclose,
		ctx,
		portal: portalProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
		ctx?: ModuleContext<BgAppsModuleConfig>;
		portal?: PortalContract | null;
	} = $props();

	const list = useDeferredReady(() => active);
	const resolvedCtx = $derived(ctx ?? getBgAppsContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);

	const apps = $derived<BackgroundApp[]>(portal?.backgroundApps ?? []);
	const canKill = $derived(Boolean(portal?.killBackgroundApp));
	const indexedApps = $derived.by<IndexedApp[]>(() => {
		const counts = new Map<string, number>();
		return apps.map((app) => {
			const base = `${app.appId}::${app.instance}`;
			const seen = counts.get(base) ?? 0;
			counts.set(base, seen + 1);
			return {
				key: seen === 0 ? base : `${base}#${seen}`,
				app
			};
		});
	});
	const headerSubtitle = $derived.by(() => {
		if (!portal) return 'Portal service unavailable';
		if (apps.length === 0) return 'No headless apps active';
		if (apps.length === 1) return '1 running without open windows';
		return `${apps.length} running without open windows`;
	});

	let busyKeys = $state<Record<string, boolean>>({});
	let rowMenus: Record<string, ContextMenuApi | null> = {};
	let panelWidget: unknown = null;
	const iconNameCache = new Map<string, string | null>();

	$effect(() => {
		const activeKeys = new Set(indexedApps.map((entry) => entry.key));
		for (const key of Object.keys(rowMenus)) {
			if (!activeKeys.has(key)) {
				delete rowMenus[key];
			}
		}
	});

	function resolveAppIcon(appId: string): string | null {
		const cleanId = appId.trim();
		if (!cleanId) return null;
		if (iconNameCache.has(cleanId)) return iconNameCache.get(cleanId) ?? null;

		let resolved: string | null = null;
		const stripped = cleanId.replace(/\.desktop$/i, '');
		const candidates = new Set([
			cleanId,
			stripped,
			cleanId.toLowerCase(),
			stripped.toLowerCase()
		]);
		for (const candidate of candidates) {
			if (candidate && icons.exists(candidate)) {
				resolved = candidate;
				break;
			}
		}

		if (iconNameCache.size >= MAX_ICON_CACHE) iconNameCache.clear();
		iconNameCache.set(cleanId, resolved);
		return resolved;
	}

	function rowTooltip(app: BackgroundApp): string {
		const lines = [app.name, app.appId];
		if (app.instance) lines.push(`Instance: ${app.instance}`);
		if (app.message) lines.push(app.message);
		return lines.join('\n');
	}

	async function killApp(app: BackgroundApp, key: string) {
		if (!portal?.killBackgroundApp || busyKeys[key]) return;
		busyKeys = { ...busyKeys, [key]: true };
		try {
			await portal.killBackgroundApp(app.appId, app.instance);
			if (panelWidget) {
				announce(panelWidget, `Stopped background app ${app.name}`, 'medium');
			}
		} catch {
			if (panelWidget) {
				announce(panelWidget, `Could not stop ${app.name}`, 'high');
			}
		} finally {
			const next = { ...busyKeys };
			delete next[key];
			busyKeys = next;
		}
	}

	function menuForApp(app: BackgroundApp, key: string): ContextMenuItem[] {
		const items: ContextMenuItem[] = [
			{ id: 'hdr', label: truncate(app.name, 22), section: true },
			{
				id: 'copy-id',
				label: 'Copy App ID',
				icon: 'content_copy',
				subtitle: truncate(app.appId, 20),
				action: () => {
					clipboard.writeText(app.appId);
					if (panelWidget) announce(panelWidget, `Copied ${app.appId}`, 'medium');
				}
			}
		];
		if (app.instance) {
			items.push({
				id: 'copy-instance',
				label: 'Copy Instance',
				icon: 'tag',
				subtitle: truncate(app.instance, 16),
				action: () => {
					clipboard.writeText(app.instance);
					if (panelWidget) announce(panelWidget, `Copied instance ${app.instance}`, 'medium');
				}
			});
		}
		items.push(
			{ id: 'sep', label: '', separator: true },
			{
				id: 'kill',
				label: 'Stop Background App',
				icon: 'close',
				danger: true,
				disabled: !canKill || Boolean(busyKeys[key]),
				action: () => void killApp(app, key)
			}
		);
		return items;
	}

</script>

<PanelShell
	title="Background Apps"
	subtitle={headerSubtitle}
	icon="deployed_code"
	{presentation}
	{onBack}
	{onback}
	{onClose}
	{onclose}
	width={320}
	maxBodyHeight={240}
	class="bgapps-panel"
	ariaLabel="Background applications monitor"
	onbind={(w) => {
		panelWidget = w;
		if (!w) rowMenus = {};
	}}
>
	<box class="shell-card compact" orientation="vertical" spacing={5} valign="start">
		{#if !portal}
			<EmptyState
				icon="cloud_off"
				title="Background monitor unavailable"
				subtitle="Requires an active xdg-desktop-portal session"
				maxWidthChars={32}
				margin={20}
			/>
		{:else if !list.ready}
			<EmptyState icon="deployed_code" title="Loading background apps…" margin={20} />
		{:else if indexedApps.length === 0}
			<EmptyState
				icon="check_circle"
				iconClass="shell-good-icon"
				title="No background portal apps running"
				margin={20}
			/>
		{:else}
				{#each indexedApps as { key, app } (key)}
					{@const isBusy = Boolean(busyKeys[key])}
					{@const appIcon = resolveAppIcon(app.appId)}
					<box
						class="bgapps-row"
						spacing={8}
						valign="center"
						tooltip={rowTooltip(app)}
						{@attach contextMenuTrigger(() => rowMenus[key] ?? null)}
					>
						<ContextMenu
							items={menuForApp(app, key)}
							label={`${app.name} background app actions`}
							onbind={(api) => (rowMenus[key] = api)}
						/>

						<box
							class="bgapps-avatar"
							width-request={30}
							height-request={30}
							hexpand={false}
							vexpand={false}
							halign="center"
							valign="center"
						>
							{#if appIcon}
								<image
									icon-name={appIcon}
									pixel-size={18}
									halign="center"
									valign="center"
									accessible-role="presentation"
								/>
							{:else}
								<MatIcon name="deployed_code" size={16} center class="shell-primary-icon" />
							{/if}
						</box>

						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label
								xalign={0}
								class="bgapps-name"
								ellipsize="end"
								width-chars={1}
								max-width-chars={22}
							>
								{app.name}
							</label>
							<label
								xalign={0}
								class="shell-pop-sub"
								ellipsize="end"
								width-chars={1}
								max-width-chars={26}
							>
								{app.message || app.appId}
							</label>
						</box>

						<button
							class="shell-btn danger bgapps-kill-btn"
							disabled={!canKill || isBusy}
							focusable={canKill}
							aria-busy={isBusy || undefined}
							aria-disabled={!canKill || isBusy || undefined}
							aria-label={`Stop background app ${app.name}`}
							tooltip={canKill
								? `Stop ${app.name}`
								: 'Cannot stop background apps (portal action unavailable)'}
							onclick={() => void killApp(app, key)}
						>
							<box spacing={4} valign="center">
								<MatIcon name="close" size={14} />
								<label>{isBusy ? '…' : 'Kill'}</label>
							</box>
						</button>
					</box>
			{/each}
		{/if}
	</box>
</PanelShell>
