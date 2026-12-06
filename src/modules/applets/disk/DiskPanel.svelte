<script lang="ts">
	import type { InputModeContract } from './deps.types.ts';
	import type { DriveHealthInfo, StorageContract, StorageDrive, StorageMount } from './types.ts';
	import { clipboard } from '#sys/desktop';
	import { announce, shortcut } from '#ui/a11y';
	import { scaleDuration } from '#ui/motion';
	import { setup, type UiElementLike } from '#ui/surface';
	import type { ModuleContext, PresentationMode } from '#host';
	import { ActionRow, MatIcon, PopoverHeader, type ContextMenuItem } from '#ui';
	import {
		formatBytes,
		getDiskContext,
		getDiskStorage,
		openMountPath,
		type DiskModuleConfig
	} from './index.ts';

	let {
		presentation = 'subpage',
		active = true,
		onBack,
		onback,
		ctx,
		storage: storageProp
	}: {
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<DiskModuleConfig>;
		storage?: StorageContract | null;
	} = $props();

	let listReady = $state(false);
	$effect(() => {
		if (!active) {
			listReady = false;
			unlockDriveId = null;
			return;
		}
		const tid = setTimeout(() => {
			listReady = true;
		}, 16);
		return () => clearTimeout(tid);
	});

	const resolvedCtx = $derived(ctx ?? getDiskContext());
	const storage = $derived(
		storageProp ?? resolvedCtx?.useOptional<StorageContract>('storage') ?? getDiskStorage() ?? null
	);
	const inputMode = $derived<InputModeContract | undefined>(
		resolvedCtx?.useOptional<InputModeContract>('input-mode')
	);
	const handleBack = $derived(onBack ?? onback);
	const showBack = $derived(Boolean(handleBack && presentation === 'subpage'));

	const drives = $derived<StorageDrive[]>(storage?.drives ?? []);
	const mounts = $derived<StorageMount[]>(storage?.mounts ?? []);
	const driveHealth = $derived<DriveHealthInfo[]>(storage?.driveHealth ?? []);
	const removableOrEncrypted = $derived(drives.filter((d) => d.removable || d.encrypted));
	const rootMount = $derived(mounts.find((m) => m.mountPoint === '/') ?? mounts[0] ?? null);

	let busyIds = $state<Record<string, boolean>>({});
	let unlockDriveId = $state<string | null>(null);
	let passphrase = $state('');
	let unlockError = $state('');
	let driveError = $state('');
	let panelWidget: UiElementLike | null = null;
	const luksEntryWidgets = new Map<string, any>();

	// Auto-focus passphrase entry, summon OSK in tablet mode, and close drawer if drive vanishes/unlocks
	$effect(() => {
		const targetId = unlockDriveId;
		if (targetId === null) return;
		const stillLocked = removableOrEncrypted.some(
			(d) => d.id === targetId && d.encrypted && !d.unlocked
		);
		if (!stillLocked) {
			unlockDriveId = null;
			clearPassphraseField();
			unlockError = '';
			return;
		}
		if (inputMode?.tabletMode && inputMode.showOsk) {
			void inputMode.showOsk();
		}
		const focusTimer = setTimeout(() => {
			try {
				luksEntryWidgets.get(targetId)?.grab_focus?.();
			} catch {
				// ignore
			}
		}, 40);
		return () => clearTimeout(focusTimer);
	});

	function setBusy(id: string, val: boolean) {
		if (val) {
			busyIds = { ...busyIds, [id]: true };
		} else {
			const { [id]: _removed, ...rest } = busyIds;
			busyIds = rest;
		}
	}

	function cleanErrorMessage(err: unknown): string {
		const raw = err instanceof Error ? err.message : String(err ?? '');
		return raw
			.replace(/^GDBus\.Error:[^:]+:\s*/i, '')
			.replace(/^Error:\s*/i, '')
			.trim();
	}

	function formatDriveError(action: string, driveName: string, err: unknown): string {
		const clean = cleanErrorMessage(err);
		return clean ? `Could not ${action} ${driveName}: ${clean}` : `Could not ${action} ${driveName}`;
	}

	function clearPassphraseField(driveId?: string) {
		passphrase = '';
		try {
			if (driveId) {
				luksEntryWidgets.get(driveId)?.set_text?.('');
			} else {
				for (const w of luksEntryWidgets.values()) {
					w?.set_text?.('');
				}
			}
		} catch {
			// ignore
		}
	}

	function attachLuksEntry(driveId: string) {
		return setup((w: any) => {
			luksEntryWidgets.set(driveId, w);
			return () => {
				if (luksEntryWidgets.get(driveId) === w) luksEntryWidgets.delete(driveId);
			};
		});
	}

	async function runDriveAction(
		drive: StorageDrive,
		actionName: string,
		successMessage: string,
		fn: (s: StorageContract) => Promise<void>
	) {
		if (!storage || busyIds[drive.id]) return;
		setBusy(drive.id, true);
		driveError = '';
		try {
			await fn(storage);
			announce(panelWidget, successMessage, 'medium');
		} catch (err) {
			driveError = formatDriveError(actionName, drive.name, err);
			announce(panelWidget, driveError, 'high');
		} finally {
			setBusy(drive.id, false);
		}
	}

	const doMount = (drive: StorageDrive) =>
		runDriveAction(drive, 'mount', `Mounted ${drive.name}`, (s) => s.mount(drive.id));

	const doUnmount = (drive: StorageDrive) =>
		runDriveAction(drive, 'unmount', `Unmounted ${drive.name}`, (s) => s.unmount(drive.id));

	const doEject = (drive: StorageDrive) =>
		runDriveAction(
			drive,
			drive.kind === 'network' ? 'disconnect' : 'eject',
			drive.kind === 'network' ? `Disconnected ${drive.name}` : `Safely ejected ${drive.name}`,
			(s) => s.eject(drive.id)
		);

	const doLock = (drive: StorageDrive) =>
		runDriveAction(drive, 'lock', `Locked encrypted volume ${drive.name}`, async (s) => {
			if (!s.lockLuks) throw new Error('LUKS lock is unavailable');
			await s.lockLuks(drive.id);
		});

	function closeUnlockDrawer() {
		unlockDriveId = null;
		clearPassphraseField();
		unlockError = '';
	}

	function openUnlockDrawer(drive: StorageDrive) {
		if (unlockDriveId === drive.id) {
			closeUnlockDrawer();
			return;
		}
		unlockDriveId = drive.id;
		clearPassphraseField();
		unlockError = '';
	}

	function handlePanelEscape(): boolean {
		if (unlockDriveId !== null) {
			closeUnlockDrawer();
			return true;
		}
		if (driveError) {
			driveError = '';
			return true;
		}
		return false;
	}

	async function submitLuksUnlock(drive: StorageDrive) {
		if (!storage || !passphrase || busyIds[drive.id]) return;
		if (!storage.unlockLuks) {
			unlockError = 'LUKS unlock is unavailable on this storage backend';
			return;
		}
		setBusy(drive.id, true);
		unlockError = '';
		driveError = '';
		const secret = passphrase;
		clearPassphraseField(drive.id);
		try {
			await storage.unlockLuks(drive.id, secret);
			unlockDriveId = null;
			announce(panelWidget, `Unlocked encrypted volume ${drive.name}`, 'medium');
		} catch (err) {
			unlockError = cleanErrorMessage(err) || 'Incorrect passphrase or unlock failed';
			announce(panelWidget, `Failed to unlock ${drive.name}`, 'high');
			try {
				luksEntryWidgets.get(drive.id)?.grab_focus?.();
			} catch {
				// ignore
			}
		} finally {
			setBusy(drive.id, false);
		}
	}

	function getOpenTarget(drive: StorageDrive): string | null {
		if (!drive.mounted) return null;
		if (drive.mountPoint) return drive.mountPoint;
		if ((drive.kind === 'mtp' || drive.kind === 'network') && drive.device) {
			return drive.device;
		}
		return null;
	}

	function buildDriveMenuItems(
		drive: StorageDrive,
		isLocked: boolean,
		openTarget: string | null
	): ContextMenuItem[] {
		const items: ContextMenuItem[] = [];
		if (isLocked) {
			items.push({
				id: 'unlock',
				label: 'Unlock LUKS Volume',
				icon: 'lock_open',
				action: () => openUnlockDrawer(drive)
			});
		} else if (drive.mounted && openTarget) {
			items.push({
				id: 'open',
				label: 'Open in File Manager',
				icon: 'folder_open',
				action: () => void openMountPath(openTarget)
			});
			if (drive.mountPoint) {
				items.push({
					id: 'copy',
					label: 'Copy Mount Path',
					icon: 'content_copy',
					action: () => {
						clipboard.writeText(drive.mountPoint!);
						announce(panelWidget, 'Copied mount path', 'medium');
					}
				});
			}
			items.push({
				id: 'unmount',
				label: 'Unmount',
				icon: 'link_off',
				action: () => void doUnmount(drive)
			});
		} else {
			items.push({
				id: 'mount',
				label: 'Mount Volume',
				icon: 'usb',
				action: () => void doMount(drive)
			});
		}
		if (drive.encrypted && drive.unlocked && storage?.lockLuks) {
			items.push({
				id: 'lock',
				label: 'Lock LUKS Volume',
				icon: 'lock',
				action: () => void doLock(drive)
			});
		}
		if (drive.removable) {
			items.push(
				{ id: 'sep', label: '', separator: true },
				{
					id: 'eject',
					label: drive.kind === 'network' ? 'Disconnect' : 'Safe Eject',
					icon: drive.kind === 'network' ? 'link_off' : 'eject',
					danger: true,
					action: () => void doEject(drive)
				}
			);
		}
		return items;
	}

	const attachPanel = setup((w: UiElementLike) => {
		panelWidget = w;
		return () => {
			clearPassphraseField();
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	{@attach shortcut('Escape', handlePanelEscape)}
	class="disk-panel"
	orientation="vertical"
	spacing={10}
	hexpand={presentation !== 'popover'}
	vexpand={presentation === 'tab' || presentation === 'subpage' || presentation === 'settings'}
	width-request={presentation === 'popover' ? 356 : undefined}
	accessible-role="region"
	aria-label="Storage, removable drives, and LUKS volumes"
>
	<PopoverHeader
		title="Storage & Drives"
		subtitle={rootMount
			? `${rootMount.mountPoint === '/' ? 'Root' : rootMount.mountPoint}: ${formatBytes(rootMount.usedBytes)} / ${formatBytes(rootMount.sizeBytes)} (${Math.round(rootMount.percentUsed)}%)`
			: storage
				? `${mounts.length} mounted filesystem${mounts.length === 1 ? '' : 's'}`
				: 'Storage backend unavailable'}
		icon="hard_drive"
		{showBack}
		onback={handleBack}
	/>

	{#if driveError}
		<box
			class="shell-card compact disk-error-banner"
			spacing={8}
			valign="center"
			accessible-role="alert"
		>
			<MatIcon name="error" size={16} class="shell-danger-icon" />
			<label xalign={0} hexpand wrap class="shell-pop-sub disk-error-lbl">{driveError}</label>
			<button
				class="shell-icon-btn sm"
				focusable
				aria-label="Dismiss storage error"
				onclick={() => (driveError = '')}
			>
				<MatIcon name="close" size={14} />
			</button>
		</box>
	{/if}

	<scrolledwindow
		vexpand={presentation === 'tab' || presentation === 'subpage' || presentation === 'settings'}
		min-content-height={presentation === 'subpage' || presentation === 'settings' ? 260 : undefined}
		max-content-height={presentation === 'subpage' ? 400 : presentation === 'popover' ? 320 : undefined}
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage' || presentation === 'settings'}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box orientation="vertical" spacing={10} valign="start">
			{#if !listReady}
				<box class="shell-card" orientation="vertical" spacing={6} halign="center" margin={18}>
					<MatIcon name="hard_drive" size={24} class="shell-muted" />
					<label class="shell-muted">Loading storage…</label>
				</box>
			{:else}
			{#if removableOrEncrypted.length > 0}
				<label xalign={0} class="shell-section-label">
					REMOVABLE &amp; ENCRYPTED DRIVES ({removableOrEncrypted.length})
				</label>
				<box class="shell-card compact" orientation="vertical" spacing={6}>
					{#each removableOrEncrypted as drive (drive.id)}
						{@const isLocked = drive.encrypted && !drive.unlocked}
						{@const isBusy = Boolean(busyIds[drive.id])}
						{@const isUnlockOpen = unlockDriveId === drive.id}
						{@const openTarget = getOpenTarget(drive)}
						{@const driveTooltip = [
							drive.name,
							drive.device,
							drive.sizeBytes > 0 ? formatBytes(drive.sizeBytes) : null
						]
							.filter(Boolean)
							.join(' · ')}
						<box orientation="vertical" spacing={4} class="disk-drive-block">
							<box spacing={6} valign="center">
								<ActionRow
									selected={drive.mounted}
									label={`${drive.name} (${drive.device})`}
									tooltip={driveTooltip}
									disabled={isBusy}
									onclick={() => {
										if (isLocked) openUnlockDrawer(drive);
										else if (drive.mounted && openTarget) void openMountPath(openTarget);
										else void doMount(drive);
									}}
									menuItems={buildDriveMenuItems(drive, isLocked, openTarget)}
								>
									<centerbox hexpand>
										<box type="start" spacing={8} valign="center">
											<MatIcon
												name={isLocked
													? 'lock'
													: drive.encrypted
														? 'enhanced_encryption'
														: drive.kind === 'mtp'
															? 'smartphone'
															: drive.kind === 'network'
																? 'cloud_queue'
																: 'usb'}
												size={16}
												class={isLocked ? 'shell-warn-icon' : drive.mounted ? 'shell-primary-icon' : 'shell-muted'}
											/>
											<box orientation="vertical" spacing={1}>
												<label
													xalign={0}
													ellipsize="end"
													max-width-chars={presentation === 'popover' ? 20 : 32}
												>
													{drive.name}
												</label>
												<label xalign={0} class="shell-pop-sub shell-num">
													{drive.sizeBytes > 0
														? `${formatBytes(drive.sizeBytes)} · `
														: drive.kind === 'mtp'
															? 'MTP / PTP · '
															: drive.kind === 'network'
																? 'Network · '
																: ''}{isLocked
														? 'Encrypted (Locked)'
														: drive.mounted
															? 'Mounted'
															: 'Unmounted'}
												</label>
											</box>
										</box>
										<box type="end" valign="center">
											<label
												class="shell-badge"
												class:warn={isLocked}
												class:accent={drive.mounted && !isLocked}
											>
												{isBusy ? '…' : isLocked ? 'LUKS' : drive.mounted ? 'Open' : 'Mount'}
											</label>
										</box>
									</centerbox>
								</ActionRow>

								{#if drive.removable}
									<button
										class="shell-icon-btn sm"
										disabled={isBusy}
										focusable
										aria-label={drive.kind === 'network'
											? `Disconnect ${drive.name}`
											: `Safe eject ${drive.name}`}
										tooltip={drive.kind === 'network'
											? `Disconnect ${drive.name}`
											: `Safe eject ${drive.name}`}
										onclick={() => void doEject(drive)}
									>
										<MatIcon name={drive.kind === 'network' ? 'link_off' : 'eject'} size={15} />
									</button>
								{/if}
							</box>

							{#if isLocked}
								<revealer
									reveal-child={isUnlockOpen}
									transition-type="slide-down"
									transition-duration={scaleDuration(180)}
								>
									<box class="disk-luks-drawer" orientation="vertical" spacing={6}>
										<label xalign={0} class="shell-pop-sub">
											Enter LUKS passphrase for {drive.device}:
										</label>
										<box spacing={6} valign="center">
											<passwordentry
												{@attach attachLuksEntry(drive.id)}
												class="shell-entry"
												hexpand
												sensitive={!isBusy}
												show-peek-icon
												placeholder-text="Volume passphrase…"
												aria-label={`LUKS passphrase for ${drive.name}`}
												text={passphrase}
												oninput={(v: string) => (passphrase = v)}
												onactivate={() => void submitLuksUnlock(drive)}
											/>
											<button
												class="shell-btn primary"
												disabled={isBusy || !passphrase}
												focusable
												aria-label={`Unlock ${drive.name}`}
												onclick={() => void submitLuksUnlock(drive)}
											>
												{isBusy ? '…' : 'Unlock'}
											</button>
											<button
												class="shell-btn ghost"
												disabled={isBusy}
												focusable
												aria-label="Cancel unlock"
												onclick={() => closeUnlockDrawer()}
											>
												Cancel
											</button>
										</box>
										{#if unlockError}
											<label xalign={0} class="shell-danger-icon disk-error-lbl" wrap>
												{unlockError}
											</label>
										{/if}
									</box>
								</revealer>
							{/if}
						</box>
					{/each}
				</box>
			{/if}

			<label xalign={0} class="shell-section-label">FILESYSTEM MOUNTS ({mounts.length})</label>
			<box class="shell-card" orientation="vertical" spacing={6}>
				{#if !storage}
					<box orientation="vertical" spacing={6} halign="center" margin={18}>
						<MatIcon name="hard_drive" size={24} class="shell-muted" />
						<label class="shell-muted">Storage backend unavailable</label>
					</box>
				{:else if mounts.length === 0}
					<box orientation="vertical" spacing={6} halign="center" margin={18}>
						<MatIcon name="hard_drive" size={24} class="shell-muted" />
						<label class="shell-muted">No mounted filesystems reported</label>
					</box>
				{:else}
					{#each mounts as m (m.mountPoint)}
						{@const hasCapacity = m.sizeBytes > 0}
						{@const pct = hasCapacity ? Math.max(0, Math.min(100, Math.round(m.percentUsed))) : 0}
						{@const isPhoneMount = /(adbfs|mtp|gphoto|phone|android)/i.test(`${m.fsType} ${m.mountPoint}`)}
						<ActionRow
							label={hasCapacity ? `${m.mountPoint} (${pct}% used)` : `${m.mountPoint} (Mounted)`}
							tooltip={hasCapacity
								? `${m.mountPoint} · ${m.fsType}${m.readOnly ? ' (RO)' : ''} · ${formatBytes(m.availableBytes)} free`
								: `${m.mountPoint} · ${m.fsType}${m.readOnly ? ' (RO)' : ''}`}
							onclick={() => void openMountPath(m.mountPoint)}
							menuItems={[
								{
									id: 'open',
									label: 'Open in File Manager',
									icon: 'folder_open',
									action: () => void openMountPath(m.mountPoint)
								},
								{
									id: 'copy',
									label: 'Copy Mount Path',
									icon: 'content_copy',
									action: () => {
										clipboard.writeText(m.mountPoint);
										announce(panelWidget, `Copied ${m.mountPoint}`, 'medium');
									}
								}
							]}
						>
							<box orientation="vertical" spacing={5} hexpand>
								<centerbox hexpand>
									<box type="start" spacing={7} valign="center">
										<MatIcon
											name={isPhoneMount ? 'smartphone' : 'hard_drive'}
											size={15}
											class={pct >= 92
												? 'shell-danger-icon'
												: pct >= 80
													? 'shell-warn-icon'
													: 'shell-primary-icon'}
										/>
										<label
											xalign={0}
											ellipsize="middle"
											max-width-chars={presentation === 'popover' ? 20 : 34}
										>
											{m.mountPoint}
										</label>
										<label class="shell-pop-sub">
											{m.fsType}{m.readOnly ? ' · RO' : ''}
										</label>
									</box>
									<box type="end" spacing={6} valign="center">
										{#if hasCapacity}
											<label class="shell-pop-sub shell-num">
												{formatBytes(m.usedBytes)} / {formatBytes(m.sizeBytes)}
											</label>
											<label
												class="shell-badge shell-num"
												class:danger={pct >= 92}
												class:warn={pct >= 80 && pct < 92}
												class:accent={pct < 80}
											>
												{pct}%
											</label>
										{:else}
											<label class="shell-badge accent">Mounted</label>
										{/if}
									</box>
								</centerbox>
								{#if hasCapacity}
									<progressbar
										class="shell-progress disk-progress"
										class:warn={pct >= 80 && pct < 92}
										class:danger={pct >= 92}
										fraction={pct / 100}
										accessible-role="meter"
										aria-label={`${m.mountPoint} usage`}
										aria-valuenow={pct}
										aria-valuemin={0}
										aria-valuemax={100}
									/>
								{/if}
							</box>
						</ActionRow>
					{/each}
				{/if}
			</box>

			{#if driveHealth.length > 0}
				<label xalign={0} class="shell-section-label">DRIVE HEALTH (SMART / NVME)</label>
				<box class="shell-card compact" orientation="vertical" spacing={4}>
					{#each driveHealth as h (h.drivePath)}
						<centerbox
							hexpand
							class="disk-health-row"
							tooltip={h.warning
								? `${h.model} (${h.drivePath}) · ${h.warning}`
								: `${h.model} (${h.drivePath}) · SMART health OK`}
						>
							<box type="start" spacing={8} valign="center">
								<MatIcon
									name={h.healthy ? 'health_and_safety' : 'warning'}
									size={15}
									class={h.healthy ? 'shell-primary-icon' : 'shell-danger-icon'}
								/>
								<box orientation="vertical" spacing={0}>
									<label
										xalign={0}
										ellipsize="end"
										max-width-chars={presentation === 'popover' ? 20 : 34}
									>
										{h.model}
									</label>
									<label xalign={0} class="shell-pop-sub shell-num">
										{h.kind.toUpperCase()}{h.tempC != null ? ` · ${h.tempC}°C` : ''}{h.sparePercent !== undefined && h.sparePercent !== null
											? ` · ${h.sparePercent}% spare`
											: h.badSectors !== undefined && h.badSectors !== null && h.badSectors > 0
												? ` · ${h.badSectors} bad`
												: ''}
									</label>
								</box>
							</box>
							<label
								type="end"
								class="shell-badge"
								class:accent={h.healthy}
								class:danger={!h.healthy}
								tooltip={h.warning ?? 'SMART health OK'}
							>
								{h.healthy ? 'OK' : 'WARN'}
							</label>
						</centerbox>
					{/each}
				</box>
			{/if}
			{/if}
		</box>
	</scrolledwindow>
</box>
