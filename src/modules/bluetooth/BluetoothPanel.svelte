<script lang="ts">
	import { POPOVER_WIDTH_COMPACT, popoverMaxBodyHeight } from '#ui/lib/popover-metrics.ts';
	/**
	 * Flagship Bluetooth Panel (`src/modules/bluetooth/BluetoothPanel.svelte`).
	 *
	 * - Supports `presentation: 'popover' | 'subpage' | 'tab' | 'standalone' | 'settings'` + `onBack?`.
	 * - Elevated Connected Devices Hero Section: smart device-type icons, battery badges,
	 *   decoded Bluetooth service profiles, trust toggle, expandable profile/MAC details `<revealer>`,
	 *   and quick disconnect actions (with zero nested buttons).
	 * - Crisp Paired vs Discovered separation with scan status badge and anti-jump list stabilization.
	 * - Live `org.bluez.Agent1` pairing prompt (`pendingPairing`), smooth error/confirm `<revealer>`s
	 *   (`scaleDuration(180)`), and clean empty/off/searching states.
	 */
	import { untrack } from 'svelte';
	import type { BluetoothContract, BluetoothDeviceInfo } from './deps.types.ts';
	import { clipboard } from '#sys/desktop';
	import { focusOnMount, shortcut } from '#ui/a11y';
	import { scaleDuration } from '#ui/motion';
	import { createShellStore, sortPinnedFirst, togglePinEntry } from '#host/state-store';
	import type { ModuleContext, PresentationMode } from '#host/types';
	import {
		ActionRow,
		batteryLevelIcon,
		ContextMenu,
		contextMenuTrigger,
		MatIcon,
		PopoverHeader,
		rssiToSignal,
		truncate,
		type ContextMenuApi,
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
		monitorHeight = 1080,
		active = true,
		onBack,
		onback
	}: {
		ctx?: ModuleContext<BluetoothConfig> | null;
		host?: { registry?: { useOptional<T>(token: any): T | undefined } } | null;
		config?: Partial<BluetoothConfig>;
		presentation?: PresentationMode;
		monitorHeight?: number;
		active?: boolean;
		onBack?: () => void;
		onback?: () => void;
		onClose?: () => void;
		onclose?: () => void;
	} = $props();

	const resolvedCtx = $derived(ctx ?? getBluetoothContext());
	const bt = $derived<BluetoothContract | undefined>(
		resolvedCtx?.useOptional<BluetoothContract>('bluetooth') ??
			host?.registry?.useOptional<BluetoothContract>('bluetooth')
	);
	const handleBack = $derived(onBack ?? onback);

	let busyAddr = $state<string | null>(null);
	let busyAction = $state<'connect' | 'disconnect' | 'pair' | 'trust' | 'block' | 'remove' | null>(null);
	let errorMessage = $state<string | null>(null);
	let lastErrorText = $state('');
	let confirmRemove = $state<BluetoothDeviceInfo | null>(null);
	let lastConfirmName = $state('');
	let expandedDeviceAddr = $state<string | null>(null);
	let copiedMacAddr = $state<string | null>(null);
	let copyMacTimer: ReturnType<typeof setTimeout> | null = null;
	let pinInput = $state('');
	let pairingBusy = $state(false);
	let heroMenuApis: Record<string, ContextMenuApi | null> = {};

	// Scan completion feedback without layout jumpiness
	let scanJustFinished = $state(false);
	let prevDiscovering = false;
	let scanDoneTimer: ReturnType<typeof setTimeout> | null = null;

	const pinnedStore = createShellStore<string[]>('bluetooth_pins.json', [], { debounceMs: 150 });
	const pinnedAddrs = $derived<string[]>(Array.isArray(pinnedStore.current) ? pinnedStore.current : []);

	// Clear transient disclosures on close
	$effect(() => {
		if (!active) {
			confirmRemove = null;
			expandedDeviceAddr = null;
		}
	});

	$effect(() => {
		if (errorMessage) lastErrorText = errorMessage;
	});
	$effect(() => {
		if (confirmRemove) lastConfirmName = confirmRemove.name;
	});

	$effect(() => {
		const discovering = Boolean(bt?.discovering);
		if (prevDiscovering && !discovering) {
			scanJustFinished = true;
			if (scanDoneTimer !== null) clearTimeout(scanDoneTimer);
			scanDoneTimer = setTimeout(() => {
				scanDoneTimer = null;
				scanJustFinished = false;
			}, 2400);
		} else if (discovering) {
			scanJustFinished = false;
			if (scanDoneTimer !== null) {
				clearTimeout(scanDoneTimer);
				scanDoneTimer = null;
			}
		}
		prevDiscovering = discovering;
	});

	$effect(() => {
		return () => {
			pinnedStore.destroy();
			if (copyMacTimer !== null) clearTimeout(copyMacTimer);
			if (scanDoneTimer !== null) clearTimeout(scanDoneTimer);
		};
	});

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

	const displayPasskeyProgress = $derived.by(() => {
		if (!pending || pending.kind !== 'display-passkey' || !pending.passkey) return null;
		const len = Math.max(1, pending.passkey.length);
		const entered = Math.max(0, Math.min(len, pending.enteredDigits ?? 0));
		return entered / len;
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

	// Anti-jump list stabilization while discovering or acting on a device
	let lockedDeviceOrder = $state<string[]>([]);
	const isOrderStabilized = $derived(
		Boolean(bt?.discovering || busyAddr !== null || confirmRemove !== null || pending !== null)
	);

	$effect(() => {
		if (isOrderStabilized) {
			untrack(() => {
				if (lockedDeviceOrder.length === 0) {
					lockedDeviceOrder = devices.map((d) => d.address);
				}
			});
		} else {
			untrack(() => {
				if (lockedDeviceOrder.length > 0) lockedDeviceOrder = [];
			});
		}
	});

	function sortStabilized(list: BluetoothDeviceInfo[], fallbackSort?: (a: BluetoothDeviceInfo, b: BluetoothDeviceInfo) => number): BluetoothDeviceInfo[] {
		if (lockedDeviceOrder.length === 0) {
			return fallbackSort ? [...list].sort(fallbackSort) : list;
		}
		const rank = new Map<string, number>();
		lockedDeviceOrder.forEach((addr, idx) => rank.set(addr, idx));
		return [...list].sort((a, b) => {
			const ra = rank.get(a.address);
			const rb = rank.get(b.address);
			if (ra !== undefined && rb !== undefined) return ra - rb;
			if (ra !== undefined) return -1;
			if (rb !== undefined) return 1;
			return fallbackSort ? fallbackSort(a, b) : a.name.localeCompare(b.name);
		});
	}

	const connectedDevices = $derived(
		sortStabilized(
			sortPinnedFirst(
				devices.filter((d) => d.connected),
				pinnedAddrs,
				(d) => d.address
			)
		)
	);
	const pairedDevices = $derived(
		sortStabilized(
			sortPinnedFirst(
				devices.filter((d) => !d.connected && d.paired),
				pinnedAddrs,
				(d) => d.address
			)
		)
	);
	const availableDevices = $derived(
		sortStabilized(
			devices.filter((d) => !d.connected && !d.paired),
			(a, b) => (b.rssi ?? -999) - (a.rssi ?? -999) || a.name.localeCompare(b.name)
		)
	);
	let availLimit = $state(24);
	const visibleAvailableDevices = $derived(availableDevices.slice(0, availLimit));
	const remainingAvailableDevices = $derived(
		Math.max(0, availableDevices.length - visibleAvailableDevices.length)
	);

	const busyDeviceName = $derived(
		busyAddr ? (devices.find((d) => d.address === busyAddr)?.name ?? busyAddr) : ''
	);

	const headerSubtitle = $derived.by(() => {
		if (!bt || !bt.available) return 'No Bluetooth adapter';
		if (!bt.powered) return 'Bluetooth is off';
		if (pending) return `Pairing request: ${pending.deviceName}`;
		if (busyAddr) {
			const verb =
				busyAction === 'pair'
					? 'Pairing with'
					: busyAction === 'disconnect'
						? 'Disconnecting'
						: 'Connecting to';
			return `${verb} ${truncate(busyDeviceName, 16)}…`;
		}
		if (connectedDevices.length > 0) {
			return `${connectedDevices.length} connected · ${pairedDevices.length + connectedDevices.length} paired`;
		}
		if (bt.discovering) return 'Scanning for nearby devices…';
		return pairedDevices.length > 0 ? `${pairedDevices.length} paired · Ready` : 'Ready to pair';
	});

	const BT_PROFILE_NAMES: Record<string, string> = {
		'110b': 'A2DP Audio',
		'110d': 'A2DP',
		'110a': 'Audio Source',
		'111e': 'Hands-Free',
		'1108': 'Headset',
		'110c': 'Media Control',
		'110e': 'AVRCP',
		'1124': 'HID Input',
		'1812': 'BLE HID',
		'180f': 'Battery',
		'1105': 'Object Push',
		'1106': 'File Transfer',
		'1115': 'PAN Network',
		'1116': 'NAP Network',
		'180d': 'Heart Rate',
		'1816': 'Cycling',
		'1818': 'Cycling Power'
	};

	function summarizeBluetoothProfiles(uuids?: readonly string[]): string[] {
		if (!uuids || uuids.length === 0) return [];
		const out: string[] = [];
		const seen = new Set<string>();
		for (const raw of uuids) {
			const match = String(raw).toLowerCase().match(/^0000([0-9a-f]{4})-0000-1000-8000-00805f9b34fb$/);
			if (!match) continue;
			const label = BT_PROFILE_NAMES[match[1]];
			if (label && !seen.has(label)) {
				seen.add(label);
				out.push(label);
			}
		}
		return out;
	}

	function triggerCopyMac(address: string) {
		clipboard.writeText(address);
		copiedMacAddr = address;
		if (copyMacTimer !== null) clearTimeout(copyMacTimer);
		copyMacTimer = setTimeout(() => {
			copyMacTimer = null;
			if (copiedMacAddr === address) copiedMacAddr = null;
		}, 1600);
	}

	function rssiQualityLabel(percent: number): string {
		if (percent >= 70) return 'Strong';
		if (percent >= 40) return 'Good';
		return 'Weak';
	}

	async function runAdapterAction(fn: () => Promise<void> | void) {
		errorMessage = null;
		try {
			await fn();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Bluetooth operation failed';
		}
	}

	async function runDeviceAction(
		address: string,
		kind: NonNullable<typeof busyAction>,
		fn: () => Promise<void>
	) {
		if (busyAddr === address) return;
		errorMessage = null;
		busyAddr = address;
		busyAction = kind;
		try {
			await fn();
		} catch (err) {
			errorMessage = err instanceof Error ? err.message : 'Bluetooth operation failed';
		} finally {
			if (busyAddr === address) {
				busyAddr = null;
				busyAction = null;
			}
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
		if (expandedDeviceAddr === dev.address) expandedDeviceAddr = null;
		await runDeviceAction(dev.address, 'remove', () => bt.remove(dev.address));
	}

	function handlePanelEscape(): boolean {
		if (confirmRemove) {
			confirmRemove = null;
			return true;
		}
		if (expandedDeviceAddr) {
			expandedDeviceAddr = null;
			return true;
		}
		if (pending && bt?.respondToPairing) {
			void respondPairing(false);
			return true;
		}
		return false;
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
					void runDeviceAction(
						dev.address,
						dev.connected ? 'disconnect' : dev.paired ? 'connect' : 'pair',
						() =>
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
				action: () =>
					void runDeviceAction(dev.address, 'trust', () => bt.setTrusted!(dev.address, !dev.trusted))
			});
		}
		if (bt.setBlocked) {
			items.push({
				id: 'block',
				label: dev.blocked ? 'Unblock Device' : 'Block Device',
				icon: 'block',
				checked: Boolean(dev.blocked),
				danger: !dev.blocked,
				action: () =>
					void runDeviceAction(dev.address, 'block', () => bt.setBlocked!(dev.address, !dev.blocked))
			});
		}

		items.push(
			{
				id: 'copy',
				label: 'Copy MAC Address',
				icon: 'content_copy',
				action: () => triggerCopyMac(dev.address)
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
	{@attach shortcut('Escape', handlePanelEscape)}
	class="bt-panel bt-panel-{presentation}"
	orientation="vertical"
	spacing={8}
	width-request={presentation === 'popover' ? POPOVER_WIDTH_COMPACT : undefined}
	hexpand={presentation !== 'popover'}
	vexpand={presentation !== 'popover' && presentation !== 'settings'}
	accessible-role="region"
	aria-label="Bluetooth Settings"
>
	{#snippet toolbarActions()}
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
				aria-busy={bt.discovering}
				aria-label={bt.discovering ? 'Stop scanning for Bluetooth devices' : 'Scan for Bluetooth devices'}
				tooltip={bt.discovering ? 'Stop scanning for nearby devices' : 'Scan for nearby Bluetooth devices'}
				onclick={() => void runAdapterAction(() => (bt.discovering ? bt.stopDiscovery() : bt.startDiscovery()))}
			>
				<box spacing={4} valign="center">
					<MatIcon name={bt.discovering ? 'sync' : 'radar'} size={14} class={bt.discovering ? 'shell-spin' : ''} />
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

	{#if presentation === 'settings'}
		<box class="shell-card compact" hexpand valign="center">
			<centerbox hexpand>
				<box type="start" spacing={9} valign="center">
					<box
						class="cc-device-avatar"
						class:on={Boolean(bt?.available && bt.powered)}
						width-request={30}
						height-request={30}
						hexpand={false}
						vexpand={false}
						halign="center"
						valign="center"
					>
						<MatIcon
							name={bt?.available && bt.powered ? 'bluetooth' : 'bluetooth_disabled'}
							size={15}
							center
							class={bt?.available && bt.powered ? '' : 'shell-muted'}
						/>
					</box>
					<box orientation="vertical" spacing={1} valign="center">
						<label xalign={0} class="shell-pop-title" ellipsize="end" max-width-chars={32}>
							{bt?.selectedAdapter?.name || 'Bluetooth Radio'}
						</label>
						<label xalign={0} class="shell-pop-sub shell-num" ellipsize="end" max-width-chars={44}>
							{headerSubtitle}
						</label>
					</box>
				</box>
				<box type="end" spacing={6} valign="center">
					{@render toolbarActions()}
				</box>
			</centerbox>
		</box>
	{:else}
		<PopoverHeader
			title="Bluetooth"
			subtitle={headerSubtitle}
			icon="bluetooth"
			showBack={Boolean(handleBack)}
			onback={handleBack}
		>
			{#snippet actions()}
				{@render toolbarActions()}
			{/snippet}
		</PopoverHeader>
	{/if}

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
		<box class="shell-card bt-empty-state" orientation="vertical" spacing={10} halign="fill">
			<box class="bt-state-emblem" width-request={44} height-request={44} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name="bluetooth_disabled" size={22} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title" halign="center">No Bluetooth Adapter</label>
				<label class="shell-pop-sub" halign="center" wrap max-width-chars={32} justify="center">
					Connect a Bluetooth dongle or enable the hardware radio to pair peripherals.
				</label>
			</box>
		</box>
	{:else if !bt.powered}
		<box
			class="shell-card bt-empty-state"
			orientation="vertical"
			spacing={10}
			halign="fill"
			valign={presentation === 'settings' ? 'start' : 'center'}
			vexpand={presentation !== 'popover' && presentation !== 'settings'}
		>
			<box class="bt-state-emblem" width-request={44} height-request={44} hexpand={false} vexpand={false} halign="center" valign="center">
				<MatIcon name="bluetooth_disabled" size={22} center class="shell-muted" />
			</box>
			<box orientation="vertical" spacing={3} halign="center">
				<label class="shell-pop-title" halign="center">Bluetooth is turned off</label>
				<label class="shell-pop-sub" halign="center" wrap max-width-chars={32} justify="center">
					Turn on Bluetooth to reconnect paired audio and input peripherals.
				</label>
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
		<!-- SMOOTH ZERO-GAP DISCLOSURE STACK (Discoverable, Pairing Prompt, Errors, Confirm Remove) -->
		<box orientation="vertical" spacing={0}>
			<revealer
				reveal-child={Boolean(bt.discoverable)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact bt-discoverable-banner" spacing={8} margin-bottom={8} valign="center" accessible-role="status">
					<MatIcon name="visibility" size={16} class="shell-primary-icon" />
					<label xalign={0} hexpand wrap class="bt-banner-msg">
						Discoverable as “{bt.selectedAdapter?.name || 'This device'}”
					</label>
					{#if bt.setDiscoverable}
						<button
							class="shell-chip sm"
							focusable
							aria-label="Hide from Bluetooth discovery"
							onclick={() => void runAdapterAction(() => bt.setDiscoverable?.(false))}
						>
							Hide
						</button>
					{/if}
				</box>
			</revealer>

			<revealer
				reveal-child={Boolean(pending)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				{#if pending}
					<box
						class="shell-card bt-pairing-banner"
						orientation="vertical"
						spacing={8}
						margin-bottom={8}
						accessible-role="alert-dialog"
						aria-label={`Bluetooth pairing request from ${pending.deviceName}`}
					>
						<box spacing={8} valign="center">
							<MatIcon name="key" size={18} class="shell-warn-icon" />
							<box orientation="vertical" spacing={1} hexpand>
								<label xalign={0} class="shell-pop-title">
									Pair with {pending.deviceName}
								</label>
								<label xalign={0} class="bt-banner-msg shell-num" wrap>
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
									{pairingBusy ? 'Pairing…' : 'Accept & Pair'}
								</button>
							</box>
						{:else if isReadOnlyPairingDisplay}
							<box class="shell-card well compact" orientation="vertical" spacing={6} halign="fill">
								<label class="shell-pop-sub" halign="center" wrap justify="center">
									{pending.kind === 'display-passkey'
										? `Type this passkey on ${pending.deviceName} and press Enter:`
										: `Enter this PIN on ${pending.deviceName}:`}
								</label>
								<label class="bt-passkey-code shell-num" halign="center" selectable>
									{pending.passkey || '------'}
								</label>
								{#if displayPasskeyProgress !== null && pending.passkey}
									<progressbar
										class="shell-progress"
										fraction={displayPasskeyProgress}
										hexpand
										aria-label={`Entered ${pending.enteredDigits ?? 0} of ${pending.passkey.length} digits`}
									/>
									<label class="shell-pop-sub shell-num" halign="center">
										Entered {pending.enteredDigits ?? 0} of {pending.passkey.length} digits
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
									{pairingBusy ? 'Pairing…' : 'Pair'}
								</button>
							</box>
						{:else}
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
									{pairingBusy ? 'Pairing…' : 'Pair'}
								</button>
							</box>
						{/if}
					</box>
				{/if}
			</revealer>

			<revealer
				reveal-child={Boolean(errorMessage)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact bt-error-banner" spacing={8} margin-bottom={8} valign="center" accessible-role="alert">
					<MatIcon name="error" size={16} class="shell-danger-icon" />
					<label xalign={0} hexpand wrap class="bt-banner-msg">{lastErrorText}</label>
					<button
						class="shell-icon-btn sm"
						focusable
						aria-label="Dismiss error"
						onclick={() => (errorMessage = null)}
					>
						<MatIcon name="close" size={14} />
					</button>
				</box>
			</revealer>

			<revealer
				reveal-child={Boolean(confirmRemove)}
				transition-type="slide-down"
				transition-duration={scaleDuration(180)}
			>
				<box class="shell-card compact bt-confirm-card" orientation="vertical" spacing={8} margin-bottom={8} accessible-role="alert">
					<box spacing={8} valign="center">
						<MatIcon name="delete_forever" size={17} class="shell-danger-icon" />
						<box orientation="vertical" spacing={1} hexpand>
							<label xalign={0} class="shell-pop-title">Remove “{lastConfirmName}”?</label>
							<label xalign={0} class="bt-banner-msg" wrap>You will need to pair this device again to reconnect.</label>
						</box>
					</box>
					<box spacing={6} halign="end">
						<button class="shell-chip sm" focusable onclick={() => (confirmRemove = null)}>Cancel</button>
						<button
							class="shell-btn danger"
							focusable
							aria-label={`Confirm remove ${lastConfirmName}`}
							onclick={() => confirmRemove && void performRemove(confirmRemove)}
						>
							Remove
						</button>
					</box>
				</box>
			</revealer>
		</box>

		{#snippet panelBody()}
			{#if bt}
				<box orientation="vertical" spacing={10} valign="start">
					<!-- 1. CONNECTED DEVICES HERO SECTION -->
					{#if connectedDevices.length > 0}
						<box orientation="vertical" spacing={6}>
							<centerbox class="bt-sec-hdr">
								<label type="start" xalign={0} class="shell-section-label">CONNECTED</label>
								<label type="end" class="bt-sec-pill shell-num">{connectedDevices.length}</label>
							</centerbox>

							{#each connectedDevices as dev (dev.address)}
								{@const cls = classifyBluetoothDevice(dev)}
								{@const isBusy = busyAddr === dev.address}
								{@const bat = dev.batteryPercent ?? null}
								{@const lowBat = bat !== null && bat <= 20}
								{@const profiles = summarizeBluetoothProfiles(dev.profiles)}
								{@const sig = rssiToSignal(dev.rssi)}
								{@const isDetailsOpen = expandedDeviceAddr === dev.address}
								{@const isMacCopied = copiedMacAddr === dev.address}
								<box
									class="shell-card bt-hero-device-card"
									orientation="vertical"
									spacing={8}
									{@attach contextMenuTrigger(() => heroMenuApis[dev.address] ?? null)}
								>
									<ContextMenu
										label={`${dev.name} actions`}
										items={deviceMenu(dev)}
										onbind={(api) => (heroMenuApis[dev.address] = api)}
									/>

									<centerbox>
										<box type="start" spacing={9} valign="center">
											<box class="cc-device-avatar lg on" width-request={38} height-request={38} hexpand={false} vexpand={false} halign="center" valign="center">
												<MatIcon
													name={isBusy ? 'sync' : cls.icon}
													size={19}
													center
													class={isBusy ? 'shell-spin' : ''}
												/>
											</box>
											<box orientation="vertical" spacing={1} valign="center">
												<box spacing={5} valign="center">
													<label xalign={0} class="bt-hero-title" ellipsize="end" max-width-chars={presentation === 'settings' ? 34 : 16}>
														{dev.name}
													</label>
													{#if pinnedAddrs.includes(dev.address)}
														<MatIcon name="push_pin" size={12} class="shell-primary-icon" />
													{/if}
												</box>
												<label xalign={0} class="bt-hero-sub" ellipsize="end" max-width-chars={presentation === 'settings' ? 42 : 24}>
													{isBusy
														? busyAction === 'disconnect'
															? 'Disconnecting…'
															: 'Updating…'
														: `${cls.label} · Connected`}
												</label>
											</box>
										</box>

										<box type="end" spacing={5} valign="center">
											{#if bat !== null}
												<box class="bt-bat-pill" class:low={lowBat} spacing={3} valign="center">
													<MatIcon
														name={batteryLevelIcon(bat)}
														size={13}
														class={lowBat ? 'shell-danger-icon' : 'shell-primary-icon'}
													/>
													<label class="shell-num bt-bat-lbl">{bat}%</label>
												</box>
											{/if}
											<button
												class="shell-micro-btn"
												valign="center"
												focusable
												aria-label={`More actions for ${dev.name}`}
												aria-haspopup={true}
												tooltip="Device actions"
												onclick={() => heroMenuApis[dev.address]?.open()}
											>
												<MatIcon name="more_vert" size={15} class="shell-muted" />
											</button>
										</box>
									</centerbox>

									<!-- Device Profiles & Status Pills -->
									{#if profiles.length > 0 || dev.trusted || sig}
										<flowbox
											class="bt-meta-flow"
											selection-mode="none"
											homogeneous={false}
											column-spacing={5}
											row-spacing={5}
											max-children-per-line={4}
											hexpand={true}
										>
											{#each profiles.slice(0, 2) as prof (prof)}
												<box class="bt-spec-pill" spacing={4} valign="center">
													<MatIcon name="hub" size={12} class="shell-primary-icon" />
													<label>{prof}</label>
												</box>
											{/each}
											{#if dev.trusted}
												<box class="bt-spec-pill" spacing={4} valign="center">
													<MatIcon name="verified_user" size={12} class="shell-good-icon" />
													<label>Trusted</label>
												</box>
											{/if}
											{#if sig}
												<box class="bt-spec-pill" spacing={4} valign="center">
													<MatIcon name={sig.icon} size={12} class="shell-muted" />
													<label class="shell-num">{rssiQualityLabel(sig.percent)}</label>
												</box>
											{/if}
										</flowbox>
									{/if}

									<!-- Quick Actions Footer -->
									<box class="bt-hero-footer" spacing={6} valign="center">
										{#if bt.setTrusted}
											<button
												class="shell-chip sm"
												class:on={dev.trusted}
												focusable
												disabled={isBusy}
												aria-pressed={dev.trusted}
												aria-label={dev.trusted ? `Untrust ${dev.name}` : `Trust ${dev.name}`}
												tooltip={dev.trusted ? 'Auto-reconnect enabled (Trusted)' : 'Trust device for auto-reconnect'}
												onclick={() =>
													void runDeviceAction(dev.address, 'trust', () =>
														bt.setTrusted!(dev.address, !dev.trusted)
													)}
											>
												<box spacing={4} valign="center">
													<MatIcon name="verified_user" size={13} />
													<label>{dev.trusted ? 'Trusted' : 'Trust'}</label>
												</box>
											</button>
										{/if}
										<button
											class="shell-chip sm"
											class:on={isDetailsOpen}
											focusable
											aria-expanded={isDetailsOpen}
											aria-label={`${isDetailsOpen ? 'Hide' : 'Show'} details and profiles for ${dev.name}`}
											onclick={() =>
												(expandedDeviceAddr = isDetailsOpen ? null : dev.address)}
										>
											<box spacing={4} valign="center">
												<MatIcon name="tune" size={13} />
												<label>Profiles</label>
											</box>
										</button>
										<box hexpand />
										<button
											class="shell-chip sm"
											focusable
											disabled={isBusy}
											aria-label={`Disconnect ${dev.name}`}
											onclick={() =>
												void runDeviceAction(dev.address, 'disconnect', () =>
													bt.disconnect(dev.address)
												)}
										>
											<box spacing={4} valign="center">
												<MatIcon name="link_off" size={14} />
												<label>{isBusy && busyAction === 'disconnect' ? 'Disconnecting…' : 'Disconnect'}</label>
											</box>
										</button>
									</box>

									<!-- Smooth Expandable Device Profiles & Address Drawer -->
									<box orientation="vertical" spacing={0}>
										<revealer
											reveal-child={isDetailsOpen}
											transition-type="slide-down"
											transition-duration={scaleDuration(180)}
										>
											<box class="bt-hero-details" orientation="vertical" spacing={6}>
												<centerbox>
													<button
														type="start"
														class="bt-spec-pill interactive"
														class:copied={isMacCopied}
														focusable
														aria-label={`Copy MAC address ${dev.address}`}
														tooltip={isMacCopied ? 'Copied MAC address' : `Click to copy ${dev.address}`}
														onclick={() => triggerCopyMac(dev.address)}
													>
														<box spacing={4} valign="center">
															<MatIcon
																name={isMacCopied ? 'check' : 'content_copy'}
																size={12}
																class={isMacCopied ? 'shell-good-icon' : 'shell-muted'}
															/>
															<label class="shell-num">{isMacCopied ? 'Copied!' : dev.address}</label>
														</box>
													</button>
													<button
														type="end"
														class="shell-chip sm"
														focusable
														aria-label={`Unpair ${dev.name}`}
														onclick={() => (confirmRemove = dev)}
													>
														<box spacing={4} valign="center">
															<MatIcon name="delete" size={13} />
															<label>Unpair…</label>
														</box>
													</button>
												</centerbox>
												{#if profiles.length > 0}
													<flowbox
														class="bt-meta-flow"
														selection-mode="none"
														homogeneous={false}
														column-spacing={5}
														row-spacing={5}
														max-children-per-line={4}
														hexpand={true}
													>
														{#each profiles as prof (prof)}
															<label class="bt-spec-pill">{prof}</label>
														{/each}
													</flowbox>
												{:else}
													<label xalign={0} class="bt-row-sub">Standard Bluetooth device connection</label>
												{/if}
											</box>
										</revealer>
									</box>
								</box>
							{/each}
						</box>
					{/if}

					<!-- 2. PAIRED DEVICES SECTION -->
					{#if active && pairedDevices.length > 0}
						<box orientation="vertical" spacing={5}>
							<centerbox class="bt-sec-hdr">
								<label type="start" xalign={0} class="shell-section-label">PAIRED DEVICES</label>
								<label type="end" class="bt-sec-pill shell-num">{pairedDevices.length}</label>
							</centerbox>
							<box class="shell-card compact" orientation="vertical" spacing={2}>
								{#each pairedDevices as dev (dev.address)}
									{@const cls = classifyBluetoothDevice(dev)}
									{@const isBusy = busyAddr === dev.address}
									{@const bat = dev.batteryPercent ?? null}
									<ActionRow
										label={`${dev.name}, ${cls.label}, paired${dev.blocked ? ', blocked' : ''}`}
										tooltip={`${dev.name} (${dev.address}) · Click to ${dev.blocked ? 'unblock' : 'connect'}`}
										onclick={() =>
											void runDeviceAction(
												dev.address,
												dev.blocked ? 'block' : 'connect',
												() => (dev.blocked && bt.setBlocked ? bt.setBlocked(dev.address, false) : bt.connect(dev.address))
											)}
										menuItems={deviceMenu(dev)}
									>
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<box
													class="cc-device-avatar bt-avatar-paired"
													class:on={isBusy}
													width-request={30}
													height-request={30}
													hexpand={false}
													vexpand={false}
													halign="center"
													valign="center"
												>
													<MatIcon
														name={isBusy ? 'sync' : cls.icon}
														size={15}
														center
														class={isBusy ? 'shell-spin' : 'shell-primary-icon'}
													/>
												</box>
												<box orientation="vertical" spacing={1} valign="center">
													<box spacing={4} valign="center">
														<label xalign={0} class="bt-row-title" ellipsize="end" max-width-chars={presentation === 'settings' ? 34 : 17}>{dev.name}</label>
														{#if pinnedAddrs.includes(dev.address)}
															<MatIcon name="push_pin" size={12} class="shell-primary-icon" />
														{/if}
													</box>
													<label xalign={0} class="bt-row-sub">
														{isBusy
															? busyAction === 'block'
																? 'Unblocking…'
																: 'Connecting…'
															: [cls.label, dev.trusted ? 'Trusted' : '', dev.blocked ? 'Blocked' : '']
																	.filter(Boolean)
																	.join(' · ')}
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
												{#if isBusy}
													<box class="bt-row-badge busy" spacing={4} valign="center">
														<MatIcon name="sync" size={12} class="shell-spin" />
														<label>{busyAction === 'block' ? 'Unblocking…' : 'Connecting…'}</label>
													</box>
												{:else if dev.blocked}
													<label class="bt-row-badge blocked">Unblock</label>
												{:else}
													<label class="bt-row-badge">Connect</label>
												{/if}
											</box>
										</centerbox>
									</ActionRow>
								{/each}
							</box>
						</box>
					{/if}

					{#if active && pairedDevices.length > 0 && (availableDevices.length > 0 || bt.discovering)}
						<separator class="bt-section-divider" />
					{/if}

					<!-- 3. DISCOVERED / NEARBY DEVICES SECTION -->
					{#if active && (availableDevices.length > 0 || bt.discovering)}
						<box orientation="vertical" spacing={5}>
							<centerbox class="bt-sec-hdr">
								<label type="start" xalign={0} class="shell-section-label">DISCOVERED DEVICES</label>
								{#if bt.discovering}
									<box type="end" class="bt-sec-pill scanning" spacing={4} valign="center">
										<MatIcon name="sync" size={12} class="shell-spin" />
										<label>Scanning…</label>
									</box>
								{:else if scanJustFinished}
									<box type="end" class="bt-sec-pill updated" spacing={4} valign="center">
										<MatIcon name="check" size={12} class="shell-good-icon" />
										<label class="shell-num">Found {availableDevices.length}</label>
									</box>
								{:else}
									<label type="end" class="bt-sec-pill shell-num">{availableDevices.length}</label>
								{/if}
							</centerbox>

							<box class="shell-card compact" orientation="vertical" spacing={2}>
								{#each visibleAvailableDevices as dev (dev.address)}
									{@const cls = classifyBluetoothDevice(dev)}
									{@const isBusy = busyAddr === dev.address}
									{@const sig = rssiToSignal(dev.rssi)}
									<ActionRow
										label={`${dev.name}, ${cls.label}, nearby, pair`}
										tooltip={`${dev.name} (${dev.address}) · Click to pair`}
										onclick={() => void runDeviceAction(dev.address, 'pair', () => bt.pair(dev.address))}
										menuItems={deviceMenu(dev)}
									>
										<centerbox>
											<box type="start" spacing={8} valign="center">
												<box
													class="cc-device-avatar"
													class:on={isBusy}
													width-request={30}
													height-request={30}
													hexpand={false}
													vexpand={false}
													halign="center"
													valign="center"
												>
													<MatIcon
														name={isBusy ? 'sync' : cls.icon}
														size={15}
														center
														class={isBusy ? 'shell-spin' : 'shell-muted'}
													/>
												</box>
												<box orientation="vertical" spacing={1} valign="center">
													<label xalign={0} class="bt-row-title" ellipsize="end" max-width-chars={presentation === 'settings' ? 34 : 17}>{dev.name}</label>
													<label xalign={0} class="bt-row-sub">
														{isBusy
															? 'Pairing…'
															: [cls.label, dev.blocked ? 'Blocked' : sig ? rssiQualityLabel(sig.percent) : 'Available']
																	.filter(Boolean)
																	.join(' · ')}
													</label>
												</box>
											</box>
											<box type="end" spacing={5} valign="center">
												{#if sig}
													<MatIcon name={sig.icon} size={14} class="shell-muted" />
												{/if}
												{#if isBusy}
													<box class="bt-row-badge busy" spacing={4} valign="center">
														<MatIcon name="sync" size={12} class="shell-spin" />
														<label>Pairing…</label>
													</box>
												{:else}
													<label class="bt-row-badge">Pair</label>
												{/if}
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
									<box class="bt-scan-placeholder" orientation="vertical" spacing={8} halign="fill">
										<box class="bt-state-emblem" width-request={38} height-request={38} hexpand={false} vexpand={false} halign="center" valign="center">
											<MatIcon name="bluetooth_searching" size={19} center class="shell-primary-icon" />
										</box>
										<box orientation="vertical" spacing={2} halign="center">
											<label class="shell-pop-title" halign="center">Searching for devices…</label>
											<label class="shell-pop-sub" halign="center" wrap max-width-chars={30} justify="center">
												Make sure your peripheral is powered on and in pairing mode.
											</label>
										</box>
										<button
											class="shell-chip sm"
											halign="center"
											focusable
											onclick={() => void runAdapterAction(() => bt.stopDiscovery())}
										>
											Stop Scanning
										</button>
									</box>
								{/if}
							</box>
						</box>
					{/if}

					{#if active && devices.length === 0 && !bt.discovering}
						<box class="shell-card bt-empty-state" orientation="vertical" spacing={10} halign="fill">
							<box class="bt-state-emblem" width-request={44} height-request={44} hexpand={false} vexpand={false} halign="center" valign="center">
								<MatIcon name="bluetooth_searching" size={22} center class="shell-muted" />
							</box>
							<box orientation="vertical" spacing={3} halign="center">
								<label class="shell-pop-title" halign="center">No Bluetooth devices nearby</label>
								<label class="shell-pop-sub" halign="center" wrap max-width-chars={32} justify="center">
									Put your headphones, keyboard, or mouse into pairing mode and scan.
								</label>
							</box>
							<button
								class="shell-btn primary"
								halign="center"
								focusable
								aria-label="Scan for nearby Bluetooth devices"
								onclick={() => void runAdapterAction(() => bt.startDiscovery())}
							>
								<box spacing={6} valign="center">
									<MatIcon name="radar" size={16} />
									<label>Scan for Devices</label>
								</box>
							</button>
						</box>
					{/if}
				</box>
			{/if}
		{/snippet}

		{#if presentation === 'settings'}
			{@render panelBody()}
		{:else}
			<scrolledwindow
				vexpand={presentation !== 'popover'}
				min-content-height={presentation === 'subpage' ? 240 : undefined}
				max-content-height={presentation === 'subpage' ? popoverMaxBodyHeight(monitorHeight, 410) : presentation === 'popover' ? popoverMaxBodyHeight(monitorHeight, 350) : undefined}
				propagate-natural-height={presentation === 'popover' || presentation === 'subpage'}
				vscrollbar-policy="automatic"
				hscrollbar-policy="never"
			>
				<box orientation="vertical" margin-end={8} margin-bottom={4}>
					{@render panelBody()}
				</box>
			</scrolledwindow>
		{/if}
	{/if}
</box>
