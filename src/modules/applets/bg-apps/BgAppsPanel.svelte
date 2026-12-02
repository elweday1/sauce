<script lang="ts">
	import type { BackgroundApp, PortalContract } from '#modules/xdg-portal/types';
	import { announce, copyToClipboard, setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import {
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PopoverHeader,
		truncate,
		type ContextMenuApi,
		type ContextMenuItem
	} from '#ui';
	import { getBgAppsContext, type BgAppsModuleConfig } from './index.ts';

	let {
		presentation = 'popover',
		onBack,
		onback,
		ctx,
		portal: portalProp
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<BgAppsModuleConfig>;
		portal?: PortalContract | null;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBgAppsContext());
	const portal = $derived(portalProp ?? resolvedCtx?.useOptional<PortalContract>('portal') ?? null);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const apps = $derived<BackgroundApp[]>(portal?.backgroundApps ?? []);
	let busyKeys = $state<Record<string, boolean>>({});
	let rowMenus: Record<string, ContextMenuApi | null> = {};
	let panelWidget: any = null;

	function appKey(app: BackgroundApp): string {
		return `${app.appId}::${app.instance}`;
	}

	async function killApp(app: BackgroundApp) {
		const key = appKey(app);
		if (!portal || busyKeys[key]) return;
		busyKeys = { ...busyKeys, [key]: true };
		try {
			await portal.killBackgroundApp?.(app.appId, app.instance);
			announce(panelWidget, `Stopped background app ${app.name}`, 'medium');
		} catch {
			announce(panelWidget, `Could not stop ${app.name}`, 'high');
		} finally {
			busyKeys = { ...busyKeys, [key]: false };
		}
	}

	function menuForApp(app: BackgroundApp): ContextMenuItem[] {
		return [
			{ id: 'hdr', label: truncate(app.name, 22), section: true },
			{
				id: 'copy-id',
				label: 'Copy App ID',
				icon: 'content_copy',
				subtitle: truncate(app.appId, 20),
				action: () => {
					copyToClipboard(app.appId);
					announce(panelWidget, `Copied ${app.appId}`, 'medium');
				}
			},
			{ id: 'sep', label: '', separator: true },
			{
				id: 'kill',
				label: 'Stop Background App',
				icon: 'close',
				danger: true,
				action: () => void killApp(app)
			}
		];
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="bgapps-panel"
	orientation="vertical"
	spacing={10}
	width-request={presentation === 'popover' ? 320 : undefined}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	accessible-role="region"
	aria-label="Background applications monitor"
>
	<PopoverHeader
		title="Background Apps"
		subtitle={apps.length === 0
			? 'No headless apps active'
			: `${apps.length} running without open windows`}
		icon="deployed_code"
		{showBack}
		onback={handleBack}
	/>

	<scrolledwindow
		vexpand={presentation === 'tab'}
		max-content-height={presentation === 'popover' || presentation === 'subpage' ? 240 : undefined}
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box class="shell-card compact" orientation="vertical" spacing={5} valign="start">
			{#if apps.length === 0}
				<box orientation="vertical" spacing={6} halign="center" margin={20}>
					<MatIcon name="check_circle" size={24} class="shell-good-icon" />
					<label class="shell-muted">No background portal apps running</label>
				</box>
			{:else}
				{#each apps as app (appKey(app))}
					{@const key = appKey(app)}
					{@const isBusy = Boolean(busyKeys[key])}
					<box
						class="bgapps-row"
						spacing={8}
						valign="center"
						{@attach contextMenuTrigger(() => rowMenus[key] ?? null)}
					>
						<ContextMenu
							items={menuForApp(app)}
							label={`${app.name} background app actions`}
							onbind={(api) => (rowMenus[key] = api)}
						/>

						<box class="bgapps-avatar" width-request={30} height-request={30} hexpand={false} vexpand={false} halign="center" valign="center">
							<MatIcon name="deployed_code" size={16} center class="shell-primary-icon" />
						</box>

						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label xalign={0} class="bgapps-name" ellipsize="end" max-width-chars={22}>
								{app.name}
							</label>
							<label xalign={0} class="shell-pop-sub" ellipsize="end" max-width-chars={26}>
								{app.message || app.appId}
							</label>
						</box>

						<button
							class="shell-btn danger bgapps-kill-btn"
							disabled={isBusy}
							focusable
							aria-label={`Stop background app ${app.name}`}
							tooltip={`Stop ${app.name}`}
							onclick={() => void killApp(app)}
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
	</scrolledwindow>
</box>
