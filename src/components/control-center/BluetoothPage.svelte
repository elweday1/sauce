<script lang="ts">
	import { batteryLevelIcon, rssiToSignal } from '../../lib/device-icons.js';
	import { truncate } from '../../lib/format.js';
	import { bluetooth, control, type BtDevice } from '../../services/control.svelte.ts';
	import { batteryService } from '../../services/battery.svelte.ts';
	import { toast } from '../../services/toast.svelte.ts';
	import { ActionRow, MatIcon, PopoverHeader, type ContextMenuItem } from '../../shell/index.js';

	let { onback }: { onback: () => void } = $props();
	const c = $derived(control.current);

	const connectedDevices = $derived(c.btDevices.filter((d) => d.connected));
	const pairedDevices = $derived(c.btDevices.filter((d) => !d.connected && d.paired));
	const nearbyDevices = $derived(c.btDevices.filter((d) => !d.connected && !d.paired));

	function resolvedBattery(dev: BtDevice): number | null {
		return dev.batteryPercent ?? batteryService.getPeripheralBattery(dev.mac, dev.name);
	}

	function deviceMenu(dev: BtDevice, pinned: boolean): ContextMenuItem[] {
		return [
			{
				id: 'toggle',
				label: dev.connected ? 'Disconnect' : dev.paired ? 'Connect' : 'Pair & Connect',
				icon: dev.connected ? 'bluetooth_disabled' : 'bluetooth_connected',
				action: () => bluetooth.toggleDevice(dev.mac, dev.connected)
			},
			{
				id: 'pin',
				label: pinned ? 'Unpin Device' : 'Pin to Top',
				icon: 'push_pin',
				checked: pinned,
				action: () => control.togglePin('bt', dev.mac)
			},
			{
				id: 'trust',
				label: dev.trusted ? 'Untrust Device' : 'Trust Device',
				icon: 'verified_user',
				checked: dev.trusted,
				action: () => bluetooth.setTrusted(dev.mac, !dev.trusted)
			},
			{
				id: 'copy',
				label: 'Copy MAC Address',
				icon: 'content_copy',
				action: () => {
					control.copyText(dev.mac);
					toast.info('Copied MAC', dev.mac, 1800);
				}
			},
			{ id: 'sep', label: '', separator: true },
			{
				id: 'rm',
				label: dev.paired ? 'Forget / Unpair' : 'Remove Device',
				icon: 'delete',
				danger: true,
				action: () => bluetooth.removeDevice(dev.mac)
			}
		];
	}
</script>

<PopoverHeader
	title="Bluetooth"
	subtitle={!bluetooth.powered
		? 'Bluetooth is off'
		: bluetooth.discovering
			? 'Scanning for nearby devices…'
			: connectedDevices.length > 0
				? `${connectedDevices.length} connected · ${c.btDevices.length} known`
				: `${c.btDevices.length} paired · Ready`}
	showBack
	{onback}
>
	{#snippet actions()}
		{#if bluetooth.powered}
			<button
				class="dms-chip sm"
				class:on={bluetooth.discovering}
				tooltip={bluetooth.discovering ? 'Stop Scanning' : 'Scan for Nearby Devices'}
				onclick={() => (bluetooth.discovering ? bluetooth.stopScan() : bluetooth.startScan())}
			>
				<box spacing={4} valign="center">
					<MatIcon name="radar" size={14} class={bluetooth.discovering ? 'dms-spin' : ''} />
					<label>{bluetooth.discovering ? 'Scanning' : 'Scan'}</label>
				</box>
			</button>
		{/if}
		<button class="dms-chip sm" class:on={bluetooth.powered} onclick={() => bluetooth.togglePower()}>
			{bluetooth.powered ? 'On' : 'Off'}
		</button>
	{/snippet}
</PopoverHeader>

{#if !bluetooth.powered}
	<box class="dms-card cc-empty-state" orientation="vertical" spacing={10} halign="fill" valign="center" vexpand>
		<box
			class="cc-device-avatar lg"
			width-request={38}
			height-request={38}
			hexpand={false}
			vexpand={false}
			halign="center"
			valign="center"
		>
			<box hexpand vexpand halign="center" valign="center">
				<MatIcon name="bluetooth_disabled" size={20} class="dms-muted" />
			</box>
		</box>
		<box orientation="vertical" spacing={3} halign="center">
			<label class="dms-pop-title">Bluetooth is turned off</label>
			<label class="dms-pop-sub">Turn on Bluetooth to connect headphones, keyboards, mice, and accessories.</label>
		</box>
		<button class="dms-chip on cc-primary-cta" halign="center" onclick={() => bluetooth.setPowered(true)}>
			<box spacing={6} valign="center">
				<MatIcon name="bluetooth" size={16} />
				<label>Turn On Bluetooth</label>
			</box>
		</button>
	</box>
{:else}
	<scrolledwindow vexpand vscrollbar-policy="automatic" hscrollbar-policy="never">
		<box orientation="vertical" spacing={8} valign="start">
			<!-- COMPACT CONNECTED DEVICES CARD -->
			{#if connectedDevices.length > 0}
				<box orientation="vertical" spacing={4}>
					<label xalign={0} class="dms-section-label">CONNECTED ({connectedDevices.length})</label>
					<box class="dms-card compact cc-hero-card" orientation="vertical" spacing={2}>
						{#each connectedDevices as dev (dev.mac)}
							{@const pinned = c.pins.bt.includes(dev.mac)}
							{@const isBusy = bluetooth.busyMac === dev.mac}
							{@const bat = resolvedBattery(dev)}
							{@const lowBat = bat !== null && bat <= 20}
							<ActionRow
								selected={false}
								showMenuButton={true}
								tooltip="{dev.name} · {dev.categoryLabel} ({dev.mac}) · Click to disconnect · Right-click for menu"
								onclick={() => bluetooth.toggleDevice(dev.mac, true)}
								menuItems={deviceMenu(dev, pinned)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box
											class="cc-device-avatar on"
											width-request={30}
											height-request={30}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<box hexpand vexpand halign="center" valign="center">
												<MatIcon name={dev.deviceIcon} size={15} />
											</box>
										</box>
										<box orientation="vertical" spacing={0} valign="center">
											<box spacing={4} valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={17}>{dev.name}</label>
												{#if pinned}
													<MatIcon name="push_pin" size={11} class="dms-primary-icon" />
												{/if}
											</box>
											<label xalign={0} class="dms-pop-sub">
												{dev.categoryLabel}{isBusy ? ' · Disconnecting…' : ''}
											</label>
										</box>
									</box>
									<box type="end" spacing={5} valign="center">
										{#if bat !== null}
											<box class="cc-bat-pill" class:low={lowBat} spacing={2} valign="center">
												<MatIcon
													name={batteryLevelIcon(bat)}
													size={13}
													class={lowBat ? 'dms-danger-icon' : 'dms-primary-icon'}
												/>
												<label class="dms-num cc-bat-text">{bat}%</label>
											</box>
										{/if}
										<button
											class="dms-icon-btn sm"
											disabled={isBusy}
											tooltip="Disconnect {dev.name}"
											onclick={() => bluetooth.toggleDevice(dev.mac, true)}
										>
											<MatIcon name="link_off" size={14} />
										</button>
									</box>
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				</box>
			{/if}

			<!-- PAIRED DEVICES -->
			{#if pairedDevices.length > 0}
				<box orientation="vertical" spacing={4}>
					<label xalign={0} class="dms-section-label">MY DEVICES</label>
					<box class="dms-card compact" orientation="vertical" spacing={2}>
						{#each pairedDevices as dev (dev.mac)}
							{@const pinned = c.pins.bt.includes(dev.mac)}
							{@const isBusy = bluetooth.busyMac === dev.mac}
							<ActionRow
								selected={false}
								showMenuButton={true}
								tooltip="{dev.name} · {dev.categoryLabel} ({dev.mac}) · Click to connect"
								onclick={() => bluetooth.toggleDevice(dev.mac, false)}
								menuItems={deviceMenu(dev, pinned)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box
											class="cc-device-avatar"
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<box hexpand vexpand halign="center" valign="center">
												<MatIcon name={dev.deviceIcon} size={15} class="dms-muted" />
											</box>
										</box>
										<box orientation="vertical" spacing={0} valign="center">
											<box spacing={5} valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={20}>{dev.name}</label>
												{#if pinned}
													<MatIcon name="push_pin" size={12} class="dms-primary-icon" />
												{/if}
											</box>
											<label xalign={0} class="dms-pop-sub">
												{dev.categoryLabel}{dev.trusted ? ' · Saved' : ''}
											</label>
										</box>
									</box>
									<box type="end" spacing={6} valign="center">
										{#if dev.batteryPercent !== null}
											<box class="cc-bat-pill subtle" spacing={2} valign="center">
												<MatIcon name={batteryLevelIcon(dev.batteryPercent)} size={13} class="dms-muted" />
												<label class="dms-num cc-bat-text">{dev.batteryPercent}%</label>
											</box>
										{/if}
										<label class="dms-badge" class:accent={isBusy}>
											{isBusy ? 'Connecting…' : 'Connect'}
										</label>
									</box>
								</centerbox>
							</ActionRow>
						{/each}
					</box>
				</box>
			{/if}

			<!-- NEARBY UNPAIRED DEVICES (DISCOVERED ON SCAN) -->
			{#if nearbyDevices.length > 0 || bluetooth.discovering}
				<box orientation="vertical" spacing={4}>
					<label xalign={0} class="dms-section-label">
						{bluetooth.discovering ? 'NEARBY · SCANNING…' : 'NEARBY DEVICES'}
					</label>
					<box class="dms-card compact" orientation="vertical" spacing={2}>
						{#each nearbyDevices as dev (dev.mac)}
							{@const pinned = c.pins.bt.includes(dev.mac)}
							{@const isBusy = bluetooth.busyMac === dev.mac}
							{@const sig = rssiToSignal(dev.rssi)}
							<ActionRow
								selected={false}
								showMenuButton={true}
								tooltip="{dev.name} · {dev.categoryLabel} ({dev.mac}) · Click to pair"
								onclick={() => bluetooth.toggleDevice(dev.mac, false)}
								menuItems={deviceMenu(dev, pinned)}
							>
								<centerbox>
									<box type="start" spacing={8} valign="center">
										<box
											class="cc-device-avatar"
											width-request={28}
											height-request={28}
											hexpand={false}
											vexpand={false}
											valign="center"
											halign="center"
										>
											<box hexpand vexpand halign="center" valign="center">
												<MatIcon name={dev.deviceIcon} size={15} class="dms-muted" />
											</box>
										</box>
										<box orientation="vertical" spacing={0} valign="center">
											<label xalign={0} ellipsize="end" max-width-chars={20}>{truncate(dev.name, 22)}</label>
											<label xalign={0} class="dms-pop-sub">{dev.categoryLabel} · Nearby</label>
										</box>
									</box>
									<box type="end" spacing={6} valign="center">
										{#if sig}
											<MatIcon name={sig.icon} size={14} class="dms-muted" />
										{/if}
										<label class="dms-badge" class:accent={isBusy}>
											{isBusy ? 'Pairing…' : 'Pair'}
										</label>
									</box>
								</centerbox>
							</ActionRow>
						{/each}
						{#if nearbyDevices.length === 0 && bluetooth.discovering}
							<box spacing={8} halign="center" margin={14}>
								<MatIcon name="bluetooth_searching" size={18} class="dms-primary-icon" />
								<label class="dms-pop-sub">Looking for nearby Bluetooth devices…</label>
							</box>
						{/if}
					</box>
				</box>
			{/if}

			{#if c.btDevices.length === 0 && !bluetooth.discovering}
				<box class="dms-card cc-empty-state" orientation="vertical" spacing={8} halign="fill">
					<MatIcon name="bluetooth_searching" size={26} class="dms-muted" />
					<label class="dms-pop-sub">No Bluetooth devices found yet</label>
					<button class="dms-chip sm on" halign="center" onclick={() => bluetooth.startScan()}>
						Scan for Devices
					</button>
				</box>
			{/if}
		</box>
	</scrolledwindow>
{/if}
