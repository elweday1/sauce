<script lang="ts">
	/**
	 * Uniform Bluetooth Panel (`src/modules/applets/bluetooth/BluetoothPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone'` + `onBack?`.
	 * - Live `org.bluez.Agent1` Pairing Modal/Banner whenever `bluetooth.pendingPairing` is active
	 *   (Confirm passkey Accept/Reject, Authorize Accept/Reject, Display Passkey w/ progress, or PIN entry).
	 * - Scan toggle, Connected / Paired / Nearby Available lists with peripheral battery % & smart device icons.
	 * - Connect / Disconnect / Pair / Remove (with explicit inline confirmation).
	 */
	import type { BluetoothContract, BluetoothDeviceInfo } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { focusOnMount } from '#ui/a11y';
	import { createShellStore, sortPinnedFirst, togglePinEntry } from '#host/state-store';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		batteryLevelIcon,
		MatIcon,
		PopoverHeader,
		rssiToSignal,
		truncate,
		type ContextMenuItem
	} from '#ui';
	import {
		classifyBluetoothDevice,
		getBluetoothContext,
		type BluetoothConfig
	} from './index.ts';

	let {
		ctx,
		host,
		presentation = 'popover',
		active = true,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<BluetoothConfig> | null;
		host?: { registry?: { useOptional<T>(token: string): T | undefined } } | null;
		config?: Partial<BluetoothConfig>;
		presentation?: PresentationMode;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	let listsReady = $state(false);
	$effect(() => {
		if (!active) {
			listsReady = false;
			confirmRemove = null;
			return;
		}
		if (presentation !== 'popover') {
			listsReady = true;
			return;
		}
		const id = setTimeout(() => {
			listsReady = true;
		}, 16);
		return () => clearTimeout(id);
	});

	const resolvedCtx = $derived(ctx ?? getBluetoothContext());
	const bt = $derived<BluetoothContract | undefined>(
		resolvedCtx?.useOptional<BluetoothContract>('bluetooth') ?? host?.registry?.useOptional<BluetoothContract>('bluetooth')
	);
	const handleBack = $derived(onBack ?? onback);

	let busyAddr = $state<string | null>(null);
	let errorMessage = $state<string | null>(null);
	let confirmRemove = $state<BluetoothDeviceInfo | null>(null);
	let pinInput = $state('');
	let pairingBusy = $state(false);

	const pinnedStore = createShellStore<string[]>('bluetooth_pins.json', [], { debounceMs: 150 });
	$effect(() => () => pinnedStore.destroy());
	const pinnedAddrs = $derived<string[]>(Array.isArray(pinnedStore.current) ? pinnedStore.current : []);

	const pending = $derived(bt?.pendingPairing ?? null);
	const isReadOnlyPairingDisplay = $derived(
		Boolean(
			pending &&
				(pending.kind === 'display-passkey' || (pending.kind === 'pin' && Boolean(pending.passkey)))
		)
	);
	const canSubmitPairingInput = $derived.by(() => {
		if (!pending) return false;
		const trimmed = pinInput.trim();
		if (pending.kind === 'request-passkey') return /^\d{1,6}$/.test(trimmed);
		return trimmed.length > 0;
	});

	// Reset PIN entry whenever a new pairing request arrives
	let lastPairingId = '';
	$effect(() => {
		const id = pending?.id ?? '';
		if (id !== lastPairingId) {
			lastPairingId = id;
			pinInput = '';
			pairingBusy = false;
		}
	});

	const devices = $derived(bt?.devices ?? []);
	const connectedDevices = $derived(
		sortPinnedFirst(
			devices.filter((d) => d.connected),
			pinnedAddrs,
			(d) => d.address
		)
	);
	const pairedDevices = $derived(
		sortPinnedFirst(
			devices.filter((d) => !d.connected && d.paired),
			pinnedAddrs,
			(d) => d.address
		)
	);
	const availableDevices = $derived(
		devices
			.filter((d) => !d.connected && !d.paired)
			.sort((a, b) => (b.rssi ?? -999) - (a.rssi ?? -999))
	);
	let availLimit = $state(24);
	const visibleAvailableDevices = $derived(availableDevices.slice(0, availLimit));
	const remainingAvailableDevices = $derived(
		Math.max(0, availableDevices.length - visibleAvailableDevices.length)
	);

	const headerSubtitle = $derived.by(() => {
		if (!bt || !bt.available) return 'No Bluetooth adapter';
		if (!bt.powered) return 'Bluetooth is off';
		if (pending) return `Pairing request: ${pending.deviceName}`;
		if (bt.discovering) return 'Scanning for nearby devices…';
		if (connectedDevices.length > 0) {
			return `${connectedDevices.length} connected · ${devices.length} known`;
		}
		return `${pairedDevices.length} paired · Ready`;
	});

	async function runAdapterAction(fn: () => Promise<void> | void) {
		errorMessage = null;
		try {
			await fn();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Bluetooth operation failed';
		}
	}

	async function runDeviceAction(address: string, fn: () => Promise<void>) {
		if (busyAddr === address) return;
		errorMessage = null;
		busyAddr = address;
		try {
			await fn();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Bluetooth operation failed';
		} finally {
			if (busyAddr === address) busyAddr = null;
		}
	}

	async function respondPairing(accept: boolean) {
		if (!bt || !pending || pairingBusy) return;
		const needsInput = pending.kind === 'pin' || pending.kind === 'request-passkey';
		if (accept && needsInput && !canSubmitPairingInput) return;
		pairingBusy = true;
		errorMessage = null;
		try {
			await bt.respondToPairing?.(accept, accept && needsInput ? pinInput.trim() : undefined);
			pinInput = '';
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Pairing response failed';
		} finally {
			pairingBusy = false;
		}
	}

	async function performRemove(dev: BluetoothDeviceInfo) {
		if (!bt) return;
		confirmRemove = null;
		await runDeviceAction(dev.address, () => bt.remove(dev.address));
	}

	function deviceMenu(dev: BluetoothDeviceInfo): ContextMenuItem[] {
		if (!bt) return [];
		const pinned = pinnedAddrs.includes(dev.address);
		const items: ContextMenuItem[] = [
			{
				id: 'action',
				label: dev.connected ? 'Disconnect' : dev.paired ? 'Connect' : 'Pair & Connect',
				icon: dev.connected ? 'bluetooth_disabled' : 'bluetooth_connected',
				action: () =>
					void runDeviceAction(dev.address, () =>
						dev.connected
							? bt.disconnect(dev.address)
							: dev.paired
								? bt.connect(dev.address)
								: bt.pair(dev.address)
					)
			},
			{
				id: 'pin',
				label: pinned ? 'Unpin Device' : 'Pin to Top',
				icon: 'push_pin',
				checked: pinned,
				action: () => pinnedStore.set(togglePinEntry(pinnedAddrs, dev.address))
			}
		];

		if (bt.setTrusted) {
			items.push({
				id: 'trust',
				label: dev.trusted ? 'Untrust Device' : 'Trust Device',
				icon: 'verified_user',
				checked: dev.trusted,
				action: () => void runDeviceAction(dev.address, () => bt.setTrusted!(dev.address, !dev.trusted))
			});
		}
		if (bt.setBlocked) {
			items.push({
				id: 'block',
				label: dev.blocked ? 'Unblock Device' : 'Block Device',
				icon: 'block',
				checked: Boolean(dev.blocked),
				danger: !dev.blocked,
				action: () => void runDeviceAction(dev.address, () => bt.setBlocked!(dev.address, !dev.blocked))
			});
		}

		items.push(
			{
				id: 'copy',
				label: 'Copy MAC Address',
				icon: 'content_copy',
				action: () => clipboard.writeText(dev.address)
			},
			{ id: 'sep', label: '', separator: true },
			{
				id: 'remove',
				label: dev.paired ? 'Unpair / Remove…' : 'Remove Device…',
				icon: 'delete',
				danger: true,
				action: () => (confirmRemove = dev)
			}
		);
		return items;
	}
</script>

<box
	class="bt-panel bt-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? 344 : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover'}
	accessible-role="region"
	aria-label="Bluetooth Settings"
>
	<PopoverHeader
		title="Bluetooth"
		subtitle={headerSubtitle}
		icon="bluetooth"
		showBack={Boolean(handleBack)}
		onback={handleBack}
	>
		{#snippet actions()}
			{#if bt?.available && bt.powered}
				{#if bt.setDiscoverable}
					<button
						class="shell-icon-btn sm"
						class:on={Boolean(bt.discoverable)}
						focusable
						aria-pressed={Boolean(bt.discoverable)}
						aria-label={bt.discoverable ? 'Make this device hidden to Bluetooth scans' : 'Make this device discoverable over Bluetooth'}
						tooltip={bt.discoverable ? 'Discoverable: Visible to nearby devices' : 'Hidden · Click to make discoverable'}
						onclick={() => void runAdapterAction(() => bt.setDiscoverable?.(!bt.discoverable))}
					>
						<MatIcon name={bt.discoverable ? 'visibility' : 'visibility_off'} size={15} />
					</button>
				{/if}
				<button
					class="shell-chip sm"
					class:on={bt.discovering}
					focusable
					aria-pressed={bt.discovering}
					aria-label={bt.discovering ? 'Stop scanning for Bluetooth devices' : 'Scan for Bluetooth devices'}
					tooltip={bt.discovering ? 'Stop scanning for nearby devices' : 'Scan for nearby Bluetooth devices'}
					onclick={() => void runAdapterAction(() => (bt.discovering ? bt.stopDiscovery() : bt.startDiscovery()))}
				>
					<box spacing={4} valign="center">
						<MatIcon name="radar" size={14} class={bt.discovering ? 'shell-spin' : ''} />
						<label>{bt.discovering ? 'Scanning' : 'Scan'}</label>
					</box>
				</button>
			{/if}
			{#if bt?.available}
				<switch
					active={bt.powered}
					valign="center"
					aria-label={bt.powered ? 'Turn Bluetooth off' : 'Turn Bluetooth on'}
					tooltip={bt.powered ? 'Turn Bluetooth off' : 'Turn Bluetooth on'}
					onstate-set={(_w: unknown, next: boolean) => {
						if (next !== bt.powered) void runAdapterAction(() => bt.setPowered(next));
						return false;
					}}
				/>
			{/if}
		{/snippet}
	</PopoverHeader>

	{#if bt && (bt.adapters?.length ?? 0) > 1}
		<box class="bt-adapter-bar" spacing={4} halign="fill" accessible-role="group" aria-label="Bluetooth adapters">
			{#each bt.adapters ?? [] as adapter (adapter.path)}
				{@const selected = adapter.path === bt.selectedAdapterPath}
				<button
					class="shell-chip sm"
					class:on={selected}
					focusable
					aria-pressed={selected}
					aria-label={`Use adapter ${adapter.name} (${adapter.id})`}
					tooltip={`${adapter.name} · ${adapter.address}${adapter.powered ? '' : ' · Off'}`}
					onclick={() => void runAdapterAction(() => bt.selectAdapter?.(adapter.path))}
				>
					<box spacing={4} valign="center">
						<MatIcon name={adapter.powered ? 'bluetooth' : 'bluetooth_disabled'} size={13} />
						<label>{truncate(adapter.name || adapter.id, 16)}</label>
					</box>
				</button>
			{/each}
		</box>
	{/if}

	{#if !bt || !bt.available}
		<box class="shell-card bt-empty-state" orientation="vertical" spacing={8} halign="fill">
			<MatIcon name="bluetooth_disabled" size={24} center class="shell-muted" />
			<label class="shell-pop-sub" halign="center">No Bluetooth adapter detected</label>
		</box>
	{:else if !bt.powered}
		<box class="shell-card bt-empty-state" orientation="vertical" spacing={10} halign="fill" valign="center" vexpand={presentation !== 'popover'}>
			<box class="cc-device-avatar lg" width-request={38} height-request={38} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name="bluetooth_disabled" size={20} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title">Bluetooth is turned off</label>
				<label class="shell-pop-sub">Turn on Bluetooth to pair and connect peripherals.</label>
			</box>
			<button
				class="shell-btn primary"
				halign="center"
				focusable
				aria-label="Turn on Bluetooth"
				onclick={() => void runAdapterAction(() => bt.setPowered(true))}
			>
				<box spacing={6} valign="center">
					<MatIcon name="bluetooth" size={16} />
					<label>Turn On Bluetooth</label>
				</box>
			</button>
		</box>
	{:else}
		<!-- LIVE org.bluez.Agent1 PAIRING REQUEST BANNER / MODAL -->
		{#if pending}
			<box
				class="shell-card bt-pairing-banner"
				orientation="vertical"
				spacing={8}
				accessible-role="alert-dialog"
				aria-label={`Bluetooth pairing request from ${pending.deviceName}`}
			>
				<box spacing={8} valign="center">
					<MatIcon name="key" size={18} class="shell-warn-icon" />
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title">
							Pair with {pending.deviceName}
						</label>
						<label xalign={0} class="shell-pop-sub shell-num">
							{pending.message || pending.deviceAddress}
						</label>
					</box>
				</box>

				{#if pending.kind === 'confirm' || pending.kind === 'authorize'}
					{#if pending.passkey}
						<box class="shell-card well compact" orientation="vertical" spacing={2} halign="fill">
							<label class="shell-pop-sub" halign="center">Confirm this passkey matches on the device:</label>
							<label class="bt-passkey-code shell-num" halign="center" selectable>{pending.passkey}</label>
						</box>
					{/if}
					<box spacing={6} halign="end">
						<button
							class="shell-btn danger"
							focusable
							disabled={pairingBusy}
							aria-label={`Reject pairing with ${pending.deviceName}`}
							onclick={() => void respondPairing(false)}
						>
							Reject
						</button>
						<button
							class="shell-btn primary"
							focusable
							disabled={pairingBusy}
							aria-label={`Accept pairing with ${pending.deviceName}`}
							onclick={() => void respondPairing(true)}
						>
							Accept & Pair
						</button>
					</box>
				{:else if isReadOnlyPairingDisplay}
					<box class="shell-card well compact" orientation="vertical" spacing={4} halign="fill">
						<label class="shell-pop-sub" halign="center">
							{pending.kind === 'display-passkey'
								? `Type this passkey on ${pending.deviceName} and press Enter:`
								: `Enter this PIN on ${pending.deviceName}:`}
						</label>
						<label class="bt-passkey-code shell-num" halign="center" selectable>
							{pending.passkey || '------'}
						</label>
						{#if pending.enteredDigits !== undefined && pending.passkey}
							<label class="shell-pop-sub shell-num" halign="center">
								Entered {pending.enteredDigits} of {pending.passkey.length} digits
							</label>
						{/if}
					</box>
					<box spacing={6} halign="end">
						<button
							class="shell-chip sm"
							focusable
							disabled={pairingBusy}
							aria-label="Cancel Bluetooth pairing"
							onclick={() => void respondPairing(false)}
						>
							Cancel
						</button>
					</box>
				{:else if pending.kind === 'request-passkey'}
					<!-- Interactive Numeric Passkey Entry (RequestPasskeyAsync) -->
					<box spacing={6} valign="center">
						<entry
							{@attach focusOnMount(60)}
							class="shell-entry shell-num"
							hexpand
							input-purpose="digits"
							max-length={6}
							aria-label={`Enter 6-digit passkey for ${pending.deviceName}`}
							placeholder-text="Enter 6-digit passkey…"
							value={pinInput}
							oninput={(v: string) => (pinInput = v.replace(/\D+/g, '').slice(0, 6))}
							onactivate={() => canSubmitPairingInput && void respondPairing(true)}
						/>
						<button
							class="shell-chip sm"
							focusable
							disabled={pairingBusy}
							aria-label="Cancel pairing"
							onclick={() => void respondPairing(false)}
						>
							Cancel
						</button>
						<button
							class="shell-btn primary"
							focusable
							disabled={pairingBusy || !canSubmitPairingInput}
							aria-label="Submit passkey and pair"
							onclick={() => void respondPairing(true)}
						>
							Pair
						</button>
					</box>
				{:else}
					<!-- Interactive PIN Entry (RequestPinCodeAsync) -->
					<box spacing={6} valign="center">
						<entry
							{@attach focusOnMount(60)}
							class="shell-entry"
							hexpand
							aria-label={`Enter PIN for ${pending.deviceName}`}
							placeholder-text="Enter PIN…"
							value={pinInput}
							oninput={(v: string) => (pinInput = v)}
							onactivate={() => canSubmitPairingInput && void respondPairing(true)}
						/>
						<button
							class="shell-chip sm"
							focusable
							disabled={pairingBusy}
							aria-label="Reject pairing"
							onclick={() => void respondPairing(false)}
						>
							Reject
						</button>
						<button
							class="shell-btn primary"
							focusable
							disabled={pairingBusy || !canSubmitPairingInput}
							aria-label="Submit PIN and pair"
							onclick={() => void respondPairing(true)}
						>
							Pair
						</button>
					</box>
				{/if}
			</box>
		{/if}

		{#if errorMessage}
			<box class="shell-card compact bt-error-banner" spacing={8} valign="center" accessible-role="alert">
				<MatIcon name="error" size={16} class="shell-danger-icon" />
				<label xalign={0} hexpand wrap class="shell-pop-sub">{errorMessage}</label>
				<button class="shell-icon-btn sm" focusable aria-label="Dismiss error" onclick={() => (errorMessage = null)}>
					<MatIcon name="close" size={14} />
				</button>
			</box>
		{/if}

		<!-- REMOVE / UNPAIR CONFIRMATION CARD -->
		{#if confirmRemove}
			<box class="shell-card compact bt-confirm-card" orientation="vertical" spacing={8} accessible-role="alert">
				<box spacing={8} valign="center">
					<MatIcon name="delete_forever" size={17} class="shell-danger-icon" />
					<box orientation="vertical" spacing={1} hexpand>
						<label xalign={0} class="shell-pop-title">Remove “{confirmRemove.name}”?</label>
						<label xalign={0} class="shell-pop-sub">You will need to pair this device again to reconnect.</label>
					</box>
				</box>
				<box spacing={6} halign="end">
					<button class="shell-chip sm" focusable onclick={() => (confirmRemove = null)}>Cancel</button>
					<button
						class="shell-btn danger"
						focusable
						aria-label={`Confirm remove ${confirmRemove.name}`}
						onclick={() => confirmRemove && void performRemove(confirmRemove)}
					>
						Remove
					</button>
				</box>
			</box>
		{/if}

		<scrolledwindow
			vexpand={presentation !== 'popover'}
			min-content-height={presentation === 'subpage' ? 240 : undefined}
			max-content-height={presentation === 'subpage' ? 400 : presentation === 'popover' ? 320 : undefined}
			propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
			vscrollbar-policy="automatic"
			hscrollbar-policy="never"
		>
			<box orientation="vertical" spacing={8} valign="start">
				{#if connectedDevices.length > 0}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">CONNECTED ({connectedDevices.length})</label>
						<box class="shell-card compact bt-hero-card" orientation="vertical" spacing={2}>
							{#each connectedDevices as dev (dev.address)}
								{@const cls = classifyBluetoothDevice(dev)}
								{@const isBusy = busyAddr === dev.address}
								{@const bat = dev.batteryPercent ?? null}
								{@const lowBat = bat !== null && bat <= 20}
								<ActionRow
									label={`${dev.name}, ${cls.label}, connected${bat !== null ? `, battery ${bat}%` : ''}`}
									tooltip={`${dev.name} (${dev.address}) · Click to disconnect`}
									onclick={() => void runDeviceAction(dev.address, () => bt.disconnect(dev.address))}
									menuItems={deviceMenu(dev)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											<box class="cc-device-avatar on" width-request={30} height-request={30} hexpand={false} vexpand={false} halign="center" valign="center">
												<MatIcon name={cls.icon} size={15} center />
											</box>
											<box orientation="vertical" spacing={0} valign="center">
												<box spacing={4} valign="center">
													<label xalign={0} ellipsize="end" max-width-chars={16}>{dev.name}</label>
													{#if pinnedAddrs.includes(dev.address)}
														<MatIcon name="push_pin" size={12} class="shell-primary-icon" />
													{/if}
												</box>
												<label xalign={0} class="shell-pop-sub">
													{cls.label}{isBusy ? ' · Disconnecting…' : ''}
												</label>
											</box>
										</box>
										<box type="end" spacing={5} valign="center">
											{#if bat !== null}
												<box class="cc-bat-pill" class:low={lowBat} spacing={2} valign="center">
													<MatIcon
														name={batteryLevelIcon(bat)}
														size={13}
														class={lowBat ? 'shell-danger-icon' : 'shell-primary-icon'}
													/>
													<label class="shell-num bt-bat-lbl">{bat}%</label>
												</box>
											{/if}
											<button
												class="shell-icon-btn sm"
												focusable
												disabled={isBusy}
												aria-label={`Disconnect ${dev.name}`}
												tooltip={`Disconnect ${dev.name}`}
												onclick={() => void runDeviceAction(dev.address, () => bt.disconnect(dev.address))}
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

				{#if listsReady && pairedDevices.length > 0}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">MY DEVICES</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each pairedDevices as dev (dev.address)}
								{@const cls = classifyBluetoothDevice(dev)}
								{@const isBusy = busyAddr === dev.address}
								{@const bat = dev.batteryPercent ?? null}
								<ActionRow
									label={`${dev.name}, ${cls.label}, paired`}
									tooltip={`${dev.name} (${dev.address}) · Click to connect`}
									onclick={() => void runDeviceAction(dev.address, () => bt.connect(dev.address))}
									menuItems={deviceMenu(dev)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											<box class="cc-device-avatar" width-request={28} height-request={28} hexpand={false} vexpand={false} halign="center" valign="center">
												<MatIcon name={cls.icon} size={15} center class="shell-muted" />
											</box>
											<box orientation="vertical" spacing={0} valign="center">
												<box spacing={4} valign="center">
													<label xalign={0} ellipsize="end" max-width-chars={18}>{dev.name}</label>
													{#if pinnedAddrs.includes(dev.address)}
														<MatIcon name="push_pin" size={12} class="shell-primary-icon" />
													{/if}
												</box>
												<label xalign={0} class="shell-pop-sub">
													{cls.label}{dev.trusted ? ' · Trusted' : ''}{dev.blocked ? ' · Blocked' : ''}
												</label>
											</box>
										</box>
										<box type="end" spacing={5} valign="center">
											{#if bat !== null}
												<box spacing={2} valign="center">
													<MatIcon name={batteryLevelIcon(bat)} size={13} class="shell-muted" />
													<label class="shell-pop-sub shell-num">{bat}%</label>
												</box>
											{/if}
											<label class="shell-badge" class:accent={isBusy}>
												{isBusy ? 'Connecting…' : 'Connect'}
											</label>
										</box>
									</centerbox>
								</ActionRow>
							{/each}
						</box>
					</box>
				{/if}

				{#if listsReady && (availableDevices.length > 0 || bt.discovering)}
					<box orientation="vertical" spacing={4}>
						<label xalign={0} class="shell-section-label">
							{bt.discovering ? 'AVAILABLE · SCANNING…' : 'AVAILABLE DEVICES'}
						</label>
						<box class="shell-card compact" orientation="vertical" spacing={2}>
							{#each visibleAvailableDevices as dev (dev.address)}
								{@const cls = classifyBluetoothDevice(dev)}
								{@const isBusy = busyAddr === dev.address}
								{@const sig = rssiToSignal(dev.rssi)}
								<ActionRow
									label={`${dev.name}, ${cls.label}, nearby, pair`}
									tooltip={`${dev.name} (${dev.address}) · Click to pair`}
									onclick={() => void runDeviceAction(dev.address, () => bt.pair(dev.address))}
									menuItems={deviceMenu(dev)}
								>
									<centerbox>
										<box type="start" spacing={8} valign="center">
											<box class="cc-device-avatar" width-request={28} height-request={28} hexpand={false} vexpand={false} halign="center" valign="center">
												<MatIcon name={cls.icon} size={15} center class="shell-muted" />
											</box>
											<box orientation="vertical" spacing={0} valign="center">
												<label xalign={0} ellipsize="end" max-width-chars={18}>{dev.name}</label>
												<label xalign={0} class="shell-pop-sub">
													{cls.label} · {dev.blocked ? 'Blocked' : 'Available'}
												</label>
											</box>
										</box>
										<box type="end" spacing={5} valign="center">
											{#if sig}
												<MatIcon name={sig.icon} size={14} class="shell-muted" />
											{/if}
											<label class="shell-badge" class:accent={isBusy}>
												{isBusy ? 'Pairing…' : 'Pair'}
											</label>
										</box>
									</centerbox>
								</ActionRow>
							{/each}
							{#if remainingAvailableDevices > 0}
								<button
									class="shell-btn ghost"
									halign="center"
									margin-top={4}
									focusable
									aria-label={`Show more Bluetooth devices (${remainingAvailableDevices} remaining)`}
									onclick={() => (availLimit += 24)}
								>
									Show more ({remainingAvailableDevices} remaining)
								</button>
							{/if}
							{#if availableDevices.length === 0 && bt.discovering}
								<box spacing={8} halign="center" margin-top={12} margin-bottom={12} margin-start={12} margin-end={12}>
									<MatIcon name="bluetooth_searching" size={17} class="shell-primary-icon" />
									<label class="shell-pop-sub">Searching for nearby Bluetooth devices…</label>
								</box>
							{/if}
						</box>
					</box>
				{/if}

				{#if listsReady && devices.length === 0 && !bt.discovering}
					<box class="shell-card bt-empty-state" orientation="vertical" spacing={8} halign="fill">
						<MatIcon name="bluetooth_searching" size={24} center class="shell-muted" />
						<label class="shell-pop-sub" halign="center">No Bluetooth devices discovered yet</label>
						<button
							class="shell-chip sm on"
							halign="center"
							focusable
							aria-label="Scan for nearby Bluetooth devices"
							onclick={() => void runAdapterAction(() => bt.startDiscovery())}
						>
							Scan for Devices
						</button>
					</box>
				{/if}
			</box>
		</scrolledwindow>
	{/if}
</box>
