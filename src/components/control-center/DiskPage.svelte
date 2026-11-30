<script lang="ts">
	import { truncate } from '../../lib/format.js';
	import { control, systemService } from '../../services/control.svelte.ts';
	import { udisks } from '../../services/udisks.svelte.ts';
	import { ActionRow, MatIcon, PopoverHeader } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
</script>

<PopoverHeader
	title="Storage & Drives"
	subtitle="Root: {systemService.diskUsedGb} / {systemService.diskTotalGb} GB ({systemService.diskPercent}%)"
	showBack
	{onback}
>
	{#snippet actions()}
		<button
			class="dms-icon-btn sm"
			tooltip="Refresh Drives & Mounts"
			onclick={() => {
				void systemService.refreshDisk();
				void udisks.refresh();
			}}
		>
			<MatIcon name="refresh" size={16} />
		</button>
	{/snippet}
</PopoverHeader>

<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
	<box orientation="vertical" spacing={8} valign="start">
		{#if udisks.volumes.length > 0}
			<label xalign={0} class="dms-section-label">REMOVABLE DRIVES ({udisks.volumes.length})</label>
			<box class="dms-card compact" orientation="vertical" spacing={3}>
				{#each udisks.volumes as vol (vol.blockPath)}
					<ActionRow
						selected={vol.mounted}
						tooltip="{vol.label} ({vol.device}{vol.sizeLabel ? ` · ${vol.sizeLabel}` : ''}) · Right-click for actions"
						onclick={() => {
							if (vol.mounted && vol.mountPoint) control.openMountPath(vol.mountPoint);
							else void udisks.mount(vol, true);
						}}
						menuItems={[
							...(vol.mounted && vol.mountPoint
								? [
										{
											id: 'open',
											label: 'Open in File Manager',
											icon: 'folder_open',
											action: () => control.openMountPath(vol.mountPoint!)
										},
										{
											id: 'copy',
											label: 'Copy Mount Path',
											icon: 'content_copy',
											action: () => control.copyText(vol.mountPoint!)
										}
									]
								: [
										{
											id: 'mount',
											label: 'Mount & Open',
											icon: 'usb',
											action: () => void udisks.mount(vol, true)
										}
									]),
							{
								id: 'eject',
								label: 'Safe Eject',
								icon: 'eject',
								danger: true,
								action: () => void udisks.eject(vol)
							}
						]}
					>
						<centerbox>
							<box type="start" spacing={8} valign="center">
								<MatIcon
									name={vol.bus === 'sdio' ? 'sd_card' : 'usb'}
									size={16}
									class={vol.mounted ? 'dms-primary-icon' : 'dms-muted'}
								/>
								<box orientation="vertical" spacing={1} valign="center">
									<label xalign={0} ellipsize="end" max-width-chars={20}>{vol.label}</label>
									<label xalign={0} class="dms-pop-sub">
										{[vol.sizeLabel, vol.mounted ? 'Mounted' : 'Not mounted'].filter(Boolean).join(' · ')}
									</label>
								</box>
							</box>
							<box type="end" spacing={5} valign="center">
								{#if !vol.mounted}
									<button
										class="dms-chip sm"
										disabled={vol.busy}
										onclick={() => void udisks.mount(vol, true)}
									>
										Mount
									</button>
								{/if}
								<button
									class="dms-icon-btn sm"
									disabled={vol.busy}
									tooltip="Safe Eject {vol.label}"
									onclick={() => void udisks.eject(vol)}
								>
									<MatIcon name="eject" size={15} />
								</button>
							</box>
						</centerbox>
					</ActionRow>
				{/each}
			</box>
		{/if}

		<label xalign={0} class="dms-section-label">STORAGE MOUNTS</label>
		<box class="dms-card" orientation="vertical" spacing={6}>
			{#each systemService.diskMounts as m (m.mount)}
				<ActionRow
					tooltip="{m.mount} · Right-click for actions"
					onclick={() => control.openMountPath(m.mount)}
					menuItems={[
						{ id: 'open', label: 'Open in File Manager', icon: 'folder_open', action: () => control.openMountPath(m.mount) },
						{ id: 'copy', label: 'Copy Mount Path', icon: 'content_copy', action: () => control.copyText(m.mount) }
					]}
				>
					<box orientation="vertical" spacing={5} hexpand>
						<centerbox>
							<box type="start" spacing={7} valign="center">
								<MatIcon name="hard_drive" size={15} class="dms-primary-icon" />
								<label xalign={0}>{truncate(m.mount, 18)}</label>
							</box>
							<box type="end" spacing={6} valign="center">
								<label class="dms-pop-sub dms-num">{m.usedGb}/{m.totalGb} GB</label>
								<label class="dms-badge dms-num" class:warn={m.percent >= 85} class:accent={m.percent < 85}>
									{m.percent}%
								</label>
							</box>
						</centerbox>
						<progressbar class="dms-progress" fraction={m.percent / 100} />
					</box>
				</ActionRow>
			{/each}
			{#if systemService.diskMounts.length === 0}
				<label class="dms-muted" margin={16}>Loading storage mounts…</label>
			{/if}
		</box>
	</box>
</scrolledwindow>
