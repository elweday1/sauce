<script lang="ts">
	import type { ModuleContext, PresentationMode } from '#host';
	import { clipboard } from '#sys/desktop';
	import {
		EmptyState,
		MatIcon,
		PanelShell,
		useCapability,
		useCopyFeedback
	} from '#ui';
	import { getBrowserContext } from './index.ts';
	import { formatBytesCompact, formatEtaCompact } from './provider.svelte.ts';
	import type { BrowserContract, BrowserDownloadInfo } from './types.ts';

	let {
		ctx,
		host,
		presentation = 'popover',
		onBack,
		onback,
		onClose,
		onclose
	}: {
		ctx?: ModuleContext<any> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBrowserContext());
	const browserCap = useCapability<BrowserContract>(() => resolvedCtx, () => host, 'browser');
	const browser = $derived(browserCap.value);

	const copyFb = useCopyFeedback(1600);
	let togglingNoTabs = $state(false);

	const downloads = $derived(browser?.downloads ?? []);
	const activeDownloads = $derived(browser?.activeDownloads ?? []);
	const finishedDownloads = $derived(downloads.filter((d) => d.state !== 'in_progress'));
	const sortedDownloads = $derived.by(() => {
		const active = downloads.filter((d) => d.state === 'in_progress');
		const rest = downloads.filter((d) => d.state !== 'in_progress');
		return [...active, ...rest];
	});

	const totalSpeedBps = $derived(
		activeDownloads.reduce((acc, d) => acc + (d.paused ? 0 : d.speedBps), 0)
	);

	const subtitle = $derived.by(() => {
		if (!browser?.connected) return 'Browser bridge disconnected';
		if (activeDownloads.length > 0) {
			const speed = totalSpeedBps > 0 ? ` · ${formatBytesCompact(totalSpeedBps)}/s` : '';
			return `${activeDownloads.length} active${speed}`;
		}
		if (downloads.length > 0) {
			return `${downloads.length} recent download${downloads.length === 1 ? '' : 's'}`;
		}
		return 'No active or recent downloads';
	});

	function formatItemMeta(d: BrowserDownloadInfo): string {
		if (d.state === 'in_progress') {
			const parts: string[] = [];
			if (d.paused) parts.push('Paused');
			if (d.progress !== null) parts.push(`${Math.round(d.progress * 100)}%`);
			if (d.totalBytes > 0) {
				parts.push(`${formatBytesCompact(d.bytesReceived)} / ${formatBytesCompact(d.totalBytes)}`);
			} else if (d.bytesReceived > 0) {
				parts.push(formatBytesCompact(d.bytesReceived));
			}
			if (!d.paused && d.speedBps > 0) parts.push(`${formatBytesCompact(d.speedBps)}/s`);
			const eta = !d.paused ? formatEtaCompact(d.etaSec) : '';
			if (eta) parts.push(`${eta} left`);
			return parts.join(' · ') || 'Downloading…';
		}
		if (d.state === 'interrupted') {
			return d.bytesReceived > 0
				? `Interrupted · ${formatBytesCompact(d.bytesReceived)}`
				: 'Interrupted';
		}
		const size = d.totalBytes > 0 ? formatBytesCompact(d.totalBytes) : '';
		if (!d.exists) return size ? `${size} · File moved or deleted` : 'File moved or deleted';
		return size ? `${size} · Complete` : 'Complete';
	}

	function itemIcon(d: BrowserDownloadInfo): string {
		if (d.state === 'in_progress') return d.paused ? 'pause_circle' : 'downloading';
		if (d.state === 'interrupted') return 'error_outline';
		return d.exists ? 'check_circle' : 'file_present';
	}

	function itemIconClass(d: BrowserDownloadInfo): string {
		if (d.state === 'in_progress') return d.paused ? 'shell-warn-icon' : 'shell-primary-icon';
		if (d.state === 'interrupted') return 'shell-danger-icon';
		return d.exists ? 'shell-good-icon' : 'shell-muted';
	}

	function copyPath(d: BrowserDownloadInfo): void {
		if (!d.filename) return;
		clipboard.writeText(d.filename);
		copyFb.mark(d.filename, String(d.id));
	}

	async function clearFinished(): Promise<void> {
		if (!browser) return;
		for (const item of finishedDownloads) {
			await browser.downloadAction(item.id, 'erase').catch(() => {});
		}
	}

	async function toggleNoTabs(next: boolean): Promise<void> {
		if (!browser || togglingNoTabs) return;
		togglingNoTabs = true;
		try {
			await browser.setNoTabsEnabled(next);
		} catch {
			// keep UI synced with live provider state
		} finally {
			togglingNoTabs = false;
		}
	}
</script>

<PanelShell
	title="Browser Downloads"
	{subtitle}
	icon="downloading"
	{presentation}
	width={390}
	scrollable={sortedDownloads.length > 0}
	maxBodyHeight={presentation === 'popover' ? 320 : presentation === 'subpage' ? 380 : 420}
	ariaLabel="Browser Downloads"
	{onBack}
	{onback}
	{onClose}
	{onclose}
>
	{#snippet headerActions()}
		{#if finishedDownloads.length > 0 && browser?.connected}
			<button
				class="shell-chip sm"
				focusable
				aria-label="Clear finished downloads"
				tooltip="Erase finished downloads from list"
				onclick={() => void clearFinished()}
			>
				<label>Clear</label>
			</button>
		{/if}
	{/snippet}

	{#if sortedDownloads.length === 0}
		<EmptyState
			class="shell-card bdown-empty"
			icon={browser?.connected ? 'download_done' : 'link_off'}
			iconSize={26}
			title={browser?.connected ? 'No recent downloads' : 'Browser bridge not connected'}
			subtitle={browser?.connected
				? 'Active and completed browser downloads appear here with live speed and quick actions.'
				: 'Launch a Chromium-family browser with Sauce Browser Bridge enabled to manage downloads and tabs.'}
			maxWidthChars={38}
		/>
	{:else}
		<box orientation="vertical" spacing={6}>
			{#each sortedDownloads as d (d.id)}
				<box
					class="shell-card compact bdown-item"
					class:active={d.state === 'in_progress'}
					class:interrupted={d.state === 'interrupted'}
					orientation="vertical"
					spacing={6}
				>
					<centerbox hexpand>
						<box type="start" spacing={8} valign="center">
							<MatIcon name={itemIcon(d)} size={17} class={itemIconClass(d)} />
							<box orientation="vertical" spacing={1}>
								<label xalign={0} class="bdown-item-name" ellipsize="end" max-width-chars={24}>
									{d.basename}
								</label>
								<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" max-width-chars={32}>
									{formatItemMeta(d)}
								</label>
							</box>
						</box>

						<box type="end" spacing={4} valign="center">
							{#if d.state === 'in_progress'}
								<button
									class="shell-icon-btn sm bdown-act-btn"
									focusable
									aria-label={d.paused ? `Resume ${d.basename}` : `Pause ${d.basename}`}
									tooltip={d.paused ? 'Resume' : 'Pause'}
									onclick={() =>
										void browser?.downloadAction(d.id, d.paused ? 'resume' : 'pause')}
								>
									<MatIcon name={d.paused ? 'play_arrow' : 'pause'} size={15} />
								</button>
								<button
									class="shell-icon-btn sm danger bdown-act-btn"
									focusable
									aria-label={`Cancel ${d.basename}`}
									tooltip="Cancel"
									onclick={() => void browser?.downloadAction(d.id, 'cancel')}
								>
									<MatIcon name="close" size={15} />
								</button>
							{:else}
								{#if d.state === 'complete' && d.exists}
									<button
										class="shell-icon-btn sm bdown-act-btn"
										focusable
										aria-label={`Open ${d.basename}`}
										tooltip="Open file"
										onclick={() => void browser?.downloadAction(d.id, 'open')}
									>
										<MatIcon name="open_in_new" size={14} />
									</button>
									<button
										class="shell-icon-btn sm bdown-act-btn"
										focusable
										aria-label={`Show ${d.basename} in folder`}
										tooltip="Show in folder"
										onclick={() => void browser?.downloadAction(d.id, 'show')}
									>
										<MatIcon name="folder_open" size={14} />
									</button>
								{/if}
								{#if d.filename}
									{@const isCopied = copyFb.isCopied(String(d.id))}
									<button
										class="shell-icon-btn sm bdown-act-btn"
										class:on={isCopied}
										focusable
										aria-label={`Copy path for ${d.basename}`}
										tooltip={isCopied ? 'Copied!' : 'Copy path'}
										onclick={() => copyPath(d)}
									>
										<MatIcon name={isCopied ? 'check' : 'content_copy'} size={14} />
									</button>
								{/if}
								<button
									class="shell-icon-btn sm bdown-act-btn"
									focusable
									aria-label={`Remove ${d.basename} from history`}
									tooltip="Erase from list"
									onclick={() => void browser?.downloadAction(d.id, 'erase')}
								>
									<MatIcon name="delete_outline" size={14} />
								</button>
							{/if}
						</box>
					</centerbox>

					{#if d.state === 'in_progress'}
						<progressbar
							class="shell-progress bdown-item-bar"
							class:paused={d.paused}
							fraction={d.progress ?? 0}
							hexpand
							aria-label={`${d.basename} download progress`}
						/>
					{/if}
				</box>
			{/each}
		</box>
	{/if}

	{#snippet footer()}
		<box class="shell-card compact bdown-notabs-card" valign="center">
			<centerbox hexpand>
				<box type="start" spacing={8} valign="center">
					<MatIcon
						name="tab_unselected"
						size={16}
						class={browser?.noTabsEnabled ? 'shell-primary-icon' : 'shell-muted'}
					/>
					<box orientation="vertical" spacing={0}>
						<label xalign={0} class="bdown-notabs-title">One Tab Per Window (NoTabs)</label>
						<label xalign={0} class="shell-pop-sub">
							Open browser tabs as standalone windows
						</label>
					</box>
				</box>
				<box type="end" valign="center">
					<switch
						active={Boolean(browser?.noTabsEnabled)}
						sensitive={Boolean(browser?.connected) && !togglingNoTabs}
						aria-label="One Tab Per Window (NoTabs)"
						onstate-set={(_w: unknown, next: boolean) => {
							void toggleNoTabs(Boolean(next));
							return true;
						}}
					/>
				</box>
			</centerbox>
		</box>
	{/snippet}
</PanelShell>
