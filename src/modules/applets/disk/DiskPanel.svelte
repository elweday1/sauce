<script lang="ts">
	import type { InputModeContract } from './deps.types.ts';
	import type { DriveHealthInfo, StorageContract, StorageDrive, StorageMount } from './types.ts';
	import { announce, copyToClipboard, scaleDuration, setup } from '#gtk';
	import type { ModuleContext, PresentationMode } from '#host';
	import { ActionRow, MatIcon, PopoverHeader, truncate } from '#ui';
	import {
		formatBytes,
		getDiskContext,
		getDiskStorage,
		openMountPath,
		type DiskModuleConfig
	} from './index.ts';

	let {
		presentation = 'subpage',
		onBack,
		onback,
		ctx,
		storage: storageProp
	}: {
		presentation?: PresentationMode;
		onBack?: () => void;
		onback?: () => void;
		ctx?: ModuleContext<DiskModuleConfig>;
		storage?: StorageContract | null;
	} = $props();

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
	let panelWidget: any = null;
	const luksEntryWidgets = new Map<string, any>();

	// Auto-summon OSK in tablet mode when LUKS passphrase entry opens
	$effect(() => {
		if (unlockDriveId !== null && inputMode?.tabletMode && inputMode.showOsk) {
			void inputMode.showOsk();
		}
	});

	function setBusy(id: string, val: boolean) {
		busyIds = { ...busyIds, [id]: val };
	}

	function formatDriveError(action: string, driveName: string, err: unknown): string {
		const raw = err instanceof Error ? err.message : String(err ?? '');
		const clean = raw
			.replace(/^GDBus\.Error:[^:]+:\s*/i, '')
			.replace(/^Error:\s*/i, '')
			.trim();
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

	async function doMount(drive: StorageDrive) {
		if (!storage || busyIds[drive.id]) return;
		setBusy(drive.id, true);
		driveError = '';
		try {
			await storage.mount(drive.id);
			announce(panelWidget, `Mounted ${drive.name}`, 'medium');
		} catch (err) {
			driveError = formatDriveError('mount', drive.name, err);
			announce(panelWidget, driveError, 'high');
		} finally {
			setBusy(drive.id, false);
		}
	}

	async function doUnmount(drive: StorageDrive) {
		if (!storage || busyIds[drive.id]) return;
		setBusy(drive.id, true);
		driveError = '';
		try {
			await storage.unmount(drive.id);
			announce(panelWidget, `Unmounted ${drive.name}`, 'medium');
		} catch (err) {
			driveError = formatDriveError('unmount', drive.name, err);
			announce(panelWidget, driveError, 'high');
		} finally {
			setBusy(drive.id, false);
		}
	}

	async function doEject(drive: StorageDrive) {
		if (!storage || busyIds[drive.id]) return;
		setBusy(drive.id, true);
		driveError = '';
		try {
			await storage.eject(drive.id);
			announce(panelWidget, `Safely ejected ${drive.name}`, 'medium');
		} catch (err) {
			driveError = formatDriveError('eject', drive.name, err);
			announce(panelWidget, driveError, 'high');
		} finally {
			setBusy(drive.id, false);
		}
	}

	function openUnlockDrawer(drive: StorageDrive) {
		if (unlockDriveId === drive.id) {
			unlockDriveId = null;
			clearPassphraseField();
			unlockError = '';
			return;
		}
		unlockDriveId = drive.id;
		clearPassphraseField();
		unlockError = '';
	}

	async function submitLuksUnlock(drive: StorageDrive) {
		if (!storage || !passphrase || busyIds[drive.id]) return;
		setBusy(drive.id, true);
		unlockError = '';
		driveError = '';
		const secret = passphrase;
		clearPassphraseField(drive.id);
		try {
			await storage.unlockLuks?.(drive.id, secret);
			unlockDriveId = null;
			announce(panelWidget, `Unlocked encrypted volume ${drive.name}`, 'medium');
		} catch (err) {
			unlockError = err instanceof Error ? err.message : 'Incorrect passphrase or unlock failed';
			announce(panelWidget, `Failed to unlock ${drive.name}`, 'high');
		} finally {
			clearPassphraseField(drive.id);
			setBusy(drive.id, false);
		}
	}

	const attachPanel = setup((w: any) => {
		panelWidget = w;
		return () => {
			clearPassphraseField();
			if (panelWidget === w) panelWidget = null;
		};
	});
</script>

<box
	{@attach attachPanel}
	class="disk-panel"
	orientation="vertical"
	spacing={10}
	vexpand={presentation === 'tab' || presentation === 'subpage'}
	width-request={presentation === 'popover' ? 356 : undefined}
	accessible-role="region"
	aria-label="Storage, removable drives, and LUKS volumes"
>
	<PopoverHeader
		title="Storage & Drives"
		subtitle={rootMount
			? `Root: ${formatBytes(rootMount.usedBytes)} / ${formatBytes(rootMount.sizeBytes)} (${Math.round(rootMount.percentUsed)}%)`
			: `${mounts.length} mounted filesystem${mounts.length === 1 ? '' : 's'}`}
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
		vexpand={presentation === 'tab' || presentation === 'subpage'}
		min-content-height={presentation === 'subpage' ? 240 : undefined}
		max-content-height={presentation === 'subpage' ? 400 : presentation === 'popover' ? 320 : undefined}
		propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
		vscrollbar-policy="automatic"
		hscrollbar-policy="never"
	>
		<box orientation="vertical" spacing={10} valign="start">
			{#if removableOrEncrypted.length > 0}
				<label xalign={0} class="shell-section-label">
					REMOVABLE &amp; ENCRYPTED DRIVES ({removableOrEncrypted.length})
				</label>
				<box class="shell-card compact" orientation="vertical" spacing={6}>
					{#each removableOrEncrypted as drive (drive.id)}
						{@const isLocked = drive.encrypted && !drive.unlocked}
						{@const isBusy = Boolean(busyIds[drive.id])}
						{@const isUnlockOpen = unlockDriveId === drive.id}
						<box orientation="vertical" spacing={4} class="disk-drive-block">
							<box spacing={6} valign="center">
								<ActionRow
									selected={drive.mounted}
									label={`${drive.name} (${drive.device})`}
									tooltip={`${drive.name} · ${drive.device} · ${formatBytes(drive.sizeBytes)}`}
									disabled={isBusy}
									onclick={() => {
										if (isLocked) openUnlockDrawer(drive);
										else if (drive.mounted && drive.mountPoint) void openMountPath(drive.mountPoint);
										else void doMount(drive);
									}}
									menuItems={[
										...(isLocked
											? [
													{
														id: 'unlock',
														label: 'Unlock LUKS Volume',
														icon: 'lock_open',
														action: () => openUnlockDrawer(drive)
													}
												]
											: drive.mounted && drive.mountPoint
												? [
														{
															id: 'open',
															label: 'Open in File Manager',
															icon: 'folder_open',
															action: () => void openMountPath(drive.mountPoint!)
														},
														{
															id: 'copy',
															label: 'Copy Mount Path',
															icon: 'content_copy',
															action: () => {
																copyToClipboard(drive.mountPoint!);
																announce(panelWidget, 'Copied mount path', 'medium');
															}
														},
														{
															id: 'unmount',
															label: 'Unmount',
															icon: 'link_off',
															action: () => void doUnmount(drive)
														}
													]
												: [
														{
															id: 'mount',
															label: 'Mount Volume',
															icon: 'usb',
															action: () => void doMount(drive)
														}
													]),
										...(drive.removable
											? [
													{ id: 'sep', label: '', separator: true },
													{
														id: 'eject',
														label: 'Safe Eject',
														icon: 'eject',
														danger: true,
														action: () => void doEject(drive)
													}
												]
											: [])
									]}
								>
									<centerbox>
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
												<label xalign={0} ellipsize="end" max-width-chars={18}>{drive.name}</label>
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
												{isLocked ? 'LUKS' : drive.mounted ? 'Open' : 'Mount'}
											</label>
										</box>
									</centerbox>
								</ActionRow>

								{#if drive.removable}
									<button
										class="shell-icon-btn sm"
										disabled={isBusy}
										focusable
										aria-label={`Safe eject ${drive.name}`}
										tooltip={`Safe eject ${drive.name}`}
										onclick={() => void doEject(drive)}
									>
										<MatIcon name="eject" size={15} />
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
												focusable
												aria-label="Cancel unlock"
												onclick={() => openUnlockDrawer(drive)}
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
				{#if mounts.length === 0}
					<box orientation="vertical" spacing={6} halign="center" margin={18}>
						<MatIcon name="hard_drive" size={24} class="shell-muted" />
						<label class="shell-muted">No mounted filesystems reported</label>
					</box>
				{:else}
					{#each mounts as m (m.mountPoint)}
						{@const pct = Math.max(0, Math.min(100, Math.round(m.percentUsed)))}
						<ActionRow
							label={`${m.mountPoint} (${pct}% used)`}
							tooltip={`${m.mountPoint} · ${m.fsType}${m.readOnly ? ' (RO)' : ''} · ${formatBytes(m.availableBytes)} free`}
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
										copyToClipboard(m.mountPoint);
										announce(panelWidget, `Copied ${m.mountPoint}`, 'medium');
									}
								}
							]}
						>
							<box orientation="vertical" spacing={5} hexpand>
								<centerbox>
									<box type="start" spacing={7} valign="center">
										<MatIcon name="hard_drive" size={15} class={pct >= 85 ? 'shell-warn-icon' : 'shell-primary-icon'} />
										<label xalign={0}>{truncate(m.mountPoint, 20)}</label>
										<label class="shell-pop-sub">{m.fsType}</label>
									</box>
									<box type="end" spacing={6} valign="center">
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
									</box>
								</centerbox>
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
							</box>
						</ActionRow>
					{/each}
				{/if}
			</box>

			{#if driveHealth.length > 0}
				<label xalign={0} class="shell-section-label">DRIVE HEALTH (SMART / NVME)</label>
				<box class="shell-card compact" orientation="vertical" spacing={4}>
					{#each driveHealth as h (h.drivePath)}
						<centerbox>
							<box type="start" spacing={8} valign="center">
								<MatIcon
									name={h.healthy ? 'health_and_safety' : 'warning'}
									size={15}
									class={h.healthy ? 'shell-primary-icon' : 'shell-danger-icon'}
								/>
								<box orientation="vertical" spacing={0}>
									<label xalign={0} ellipsize="end" max-width-chars={20}>{h.model}</label>
									<label xalign={0} class="shell-pop-sub shell-num">
										{h.kind.toUpperCase()}{h.tempC !== null ? ` · ${h.tempC}°C` : ''}{h.sparePercent !== undefined && h.sparePercent !== null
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
		</box>
	</scrolledwindow>
</box>
