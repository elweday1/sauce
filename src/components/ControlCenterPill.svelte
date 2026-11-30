<script lang="ts">
	import { animatePopover, getGI, setup } from 'svelte-gjs';
	import { createSortableGrid } from 'svelte-gjs/dnd';
	import { formatUptime } from '../lib/format.js';
	import { middleClick, horizontalSwipe } from '../lib/gestures.js';
	import { audio, control } from '../services/control.svelte.ts';
	import { displays } from '../services/displays.svelte.ts';
	import { clipboardService } from '../services/clipboard.svelte.ts';
	import { capture } from '../services/capture.svelte.ts';
	import { wallpaper } from '../services/wallpaper.svelte.ts';
	import { batteryService } from '../services/battery.svelte.ts';
	import { notifications } from '../services/notifications.svelte.ts';
	import { popouts } from '../services/popouts.svelte.ts';
	import { themeService } from '../services/theme.svelte.ts';
	import {
		CC_WIDGET_CATALOG,
		ccLayout,
		type CcSlotSpan,
		type CcWidgetId
	} from '../services/cc-layout.svelte.ts';
	import {
		ContextMenu,
		ControlTile,
		MatIcon,
		type ContextMenuApi,
		type ContextMenuItem,
		type ControlTileSpec
	} from '../shell/index.js';
	import AddWidgetPage from './control-center/AddWidgetPage.svelte';
	import WifiPage from './control-center/WifiPage.svelte';
	import BluetoothPage from './control-center/BluetoothPage.svelte';
	import AudioOutputPage from './control-center/AudioOutputPage.svelte';
	import AudioInputPage from './control-center/AudioInputPage.svelte';
	import DiskPage from './control-center/DiskPage.svelte';
	import VpnPage from './control-center/VpnPage.svelte';
	import DisplaysPage from './control-center/DisplaysPage.svelte';
	import ClipboardPage from './control-center/ClipboardPage.svelte';

	let { autoOpen = false }: { autoOpen?: boolean } = $props();
	const c = $derived(control.current);
	const b = $derived(batteryService.current);
	let ctxMenu: { open: () => void; close: () => void } | null = null;

	// Per-tile Edit Mode context menus (keyed by widget id)
	const tileCtxMenus = new Map<CcWidgetId, { open: () => void; close: () => void }>();

	const ctxItems = $derived<ContextMenuItem[]>([
		{
			id: 'mute',
			label: c.muted ? 'Unmute Audio' : 'Mute Audio',
			icon: c.muted ? 'volume_up' : 'volume_off',
			checked: c.muted,
			action: () => control.toggleMute()
		},
		{
			id: 'mic',
			label: c.micMuted ? 'Unmute Microphone' : 'Mute Microphone',
			icon: c.micMuted ? 'mic' : 'mic_off',
			checked: c.micMuted,
			action: () => control.toggleMicMute()
		},
		{ id: 'sep1', label: '', separator: true },
		{
			id: 'wifi',
			label: c.wifiEnabled ? 'Disable Wi-Fi' : 'Enable Wi-Fi',
			icon: 'wifi',
			checked: c.wifiEnabled,
			action: () => control.toggleWifi()
		},
		{
			id: 'bt',
			label: c.btPowered ? 'Disable Bluetooth' : 'Enable Bluetooth',
			icon: 'bluetooth',
			checked: c.btPowered,
			action: () => control.toggleBluetooth()
		},
		{
			id: 'night',
			label: 'Night Mode',
			icon: 'nightlight',
			checked: c.nightMode,
			action: () => control.toggleNightMode()
		},
		{
			id: 'dnd',
			label: 'Do Not Disturb',
			icon: 'do_not_disturb_on',
			checked: notifications.doNotDisturb,
			action: () => notifications.toggleDnd()
		},
		{ id: 'sep-style', label: '', separator: true },
		{ id: 'hdr-style', label: 'Theme Style', section: true },
		...themeService.availableStyles.map((st) => ({
			id: `style-${st.id}`,
			label: st.custom ? `${st.label} (Custom)` : st.label,
			icon: st.isLight ? 'light_mode' : 'palette',
			checked: themeService.activeStyle === st.id,
			action: () => themeService.setStyle(st.id, true)
		})),
		{ id: 'sep2', label: '', separator: true },
		{
			id: 'power',
			label: 'Power Menu',
			icon: 'power_settings_new',
			danger: true,
			action: () => control.openPowerMenu()
		}
	]);

	type CcPage = 'main' | 'wifi' | 'bt' | 'output' | 'input' | 'disk' | 'vpn' | 'displays' | 'clipboard' | 'add';
	const VALID_PAGES: CcPage[] = ['main', 'wifi', 'bt', 'output', 'input', 'disk', 'vpn', 'displays', 'clipboard', 'add'];
	const envPage = (getGI('GLib', '2.0')?.getenv?.('SHELL_CC_PAGE') ||
		getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_CC_PAGE')) as CcPage | null;
	let page = $state<CcPage>(envPage && VALID_PAGES.includes(envPage) ? envPage : 'main');
	let editMode = $state(Boolean(getGI('GLib', '2.0')?.getenv?.('SVELTE_GJS_OPEN_EDIT')));

	function openDisplaysPage() {
		displays.refresh();
		page = 'displays';
	}

	let menuBtn: any = null;
	const attachMenuBtn = setup((w: any) => {
		menuBtn = w;
		return () => {
			if (menuBtn === w) menuBtn = null;
		};
	});

	const attachAutoOpen = setup((widget: any) => {
		const ensureOpen = () => {
			if (!widget.get_visible?.()) {
				if (menuBtn?.popup) menuBtn.popup();
				else widget.popup?.();
			}
		};
		const unregister = popouts.register('control-center', {
			open: (arg?: string) => {
				if (arg === 'edit') {
					page = 'main';
					editMode = true;
				} else if (arg?.startsWith('edit:')) {
					const target = arg.slice(5) as CcWidgetId;
					page = 'main';
					editMode = true;
					selectedId = target;
				} else if (arg?.startsWith('drag:')) {
					const [, dragId, targetId, durStr] = arg.split(':');
					page = 'main';
					editMode = true;
					ensureOpen();
					if (dragId && targetId) {
						setTimeout(() => dnd.animateDrag(dragId as CcWidgetId, targetId as CcWidgetId, Number(durStr) || 760), 30);
					}
					return;
				} else if (arg?.startsWith('resize:')) {
					const [, id, spanStr, durStr] = arg.split(':');
					page = 'main';
					editMode = true;
					ensureOpen();
					if (id && spanStr) {
						setTimeout(() => dnd.animateResize(id as CcWidgetId, Number(spanStr), Number(durStr) || 680), 30);
					}
					return;
				} else if (arg && VALID_PAGES.includes(arg as CcPage)) {
					editMode = false;
					page = arg as CcPage;
					if (arg === 'displays') displays.refresh();
					if (arg === 'clipboard') void clipboardService.refresh();
				}
				ensureOpen();
			},
			close: () => {
				if (menuBtn?.popdown) menuBtn.popdown();
				else widget.popdown?.();
			},
			isOpen: () => Boolean(widget.get_visible?.())
		});
		const t = autoOpen
			? setTimeout(() => {
					ensureOpen();
				}, 650)
			: null;
		return () => {
			unregister();
			if (t) clearTimeout(t);
		};
	});

	const GRID_WIDTH = 468;
	const TILE_HEIGHT = 56;

	let selectedId = $state<CcWidgetId | null>(null);
	let draggingId = $state<CcWidgetId | null>(null);
	let settlingDrag = $state(false);
	let resizingId = $state<CcWidgetId | null>(null);
	let settlingResize = $state(false);
	let resizePreviewSpan = $state<number>(4);

	function isPointerInsideButton(gridWidget: any, sx: number, sy: number): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || !gridWidget?.pick) return false;
		try {
			let cur = gridWidget.pick(sx, sy, Gtk.PickFlags.DEFAULT);
			while (cur && cur !== gridWidget) {
				if (cur instanceof Gtk.Button) return true;
				cur = cur.get_parent?.();
			}
		} catch {
			// ignore
		}
		return false;
	}

	function isPointerInsideResizeHandle(gridWidget: any, sx: number, sy: number): boolean {
		const Gtk = getGI('Gtk', '4.0');
		if (!Gtk || !gridWidget?.pick) return false;
		try {
			let cur = gridWidget.pick(sx, sy, Gtk.PickFlags.DEFAULT);
			while (cur && cur !== gridWidget) {
				if (
					cur.has_css_class?.('cc-resize-handle-zone') ||
					cur.has_css_class?.('cc-resize-pill')
				) {
					return true;
				}
				cur = cur.get_parent?.();
			}
		} catch {
			// ignore
		}
		return false;
	}

	// Built-in svelte-gjs/dnd SortableGrid (paired with svelte-gjs/motion stepSpring):
	// - Memoized {@attach dnd.item(id)} never tears down springs across reactive updates
	// - 100% DOM-static preview during drag & resize (zero premature GTK gesture cancellation!)
	// - Prominent drop/snap confirmation shadow before release; Escape cleanly reverts
	const dnd = createSortableGrid<CcWidgetId>({
		cols: 8,
		fixedWidth: GRID_WIDTH,
		rowHeight: TILE_HEIGHT,
		colGap: 6,
		rowGap: 8,
		resizeEdgeWidth: 26,
		dropOutBoundsMargin: 14,
		enabled: () => editMode && page === 'main',
		getItems: () => ccLayout.items,
		getAllowedSpans: (id) => ccLayout.getAllowedSpans(id),
		getSelectedId: () => selectedId,
		isIgnoredTarget: isPointerInsideButton,
		isResizeHandle: isPointerInsideResizeHandle,
		onSelect: (id) => {
			selectedId = id === null ? null : selectedId === id ? null : id;
		},
		onDragStart: (id) => {
			selectedId = id;
			draggingId = id;
			settlingDrag = false;
		},
		onMoveCommit: (id, targetIdx) => {
			settlingDrag = true;
			ccLayout.beginMoveDrag();
			ccLayout.moveToIndexLive(id, targetIdx);
			ccLayout.commitMoveDrag();
		},
		onDragRelease: () => {
			settlingDrag = true;
		},
		onDragEnd: () => {
			draggingId = null;
			settlingDrag = false;
		},
		onResizeStart: (id, initialSpan) => {
			selectedId = id;
			resizingId = id;
			settlingResize = false;
			resizePreviewSpan = initialSpan;
		},
		onResizePreview: (_id, nextSpan) => {
			resizePreviewSpan = nextSpan;
		},
		onResizeCommit: (id, targetSpan) => {
			settlingResize = true;
			ccLayout.setSpan(id, targetSpan as CcSlotSpan);
		},
		onResizeRelease: () => {
			settlingResize = true;
		},
		onResizeEnd: () => {
			resizingId = null;
			settlingResize = false;
		},
		onDelete: (id) => {
			if (selectedId === id) selectedId = null;
			ccLayout.removeWidget(id);
		},
		onUndo: () => ccLayout.undo(),
		onEscape: () => {
			if (selectedId) selectedId = null;
			else {
				editMode = false;
				resetDragState();
			}
		}
	});

	const netIcon = $derived(
		c.netType === 'ethernet'
			? 'lan'
			: c.netType === 'wifi'
				? c.wifiSignal >= 70
					? 'wifi'
					: c.wifiSignal >= 35
						? 'wifi_2_bar'
						: 'wifi_1_bar'
				: 'wifi_off'
	);

	const volIcon = $derived(
		c.muted || c.volume === 0
			? 'volume_off'
			: c.volume < 35
				? 'volume_mute'
				: c.volume < 70
					? 'volume_down'
					: 'volume_up'
	);

	const btConnectedCount = $derived(c.btDevices.filter((d) => d.connected).length);
	const btIcon = $derived(
		!c.btPowered ? 'bluetooth_disabled' : btConnectedCount > 0 ? 'bluetooth_connected' : 'bluetooth'
	);

	const activeSink = $derived(c.sinks.find((s) => s.isDefault));
	const activeSource = $derived(c.sources.find((s) => s.isDefault));
	const activeVpns = $derived(c.vpnProfiles.filter((v) => v.active));

	function getWidgetMeta(id: CcWidgetId) {
		return (
			CC_WIDGET_CATALOG.find((m) => m.id === id) ?? {
				id,
				label: id,
				shortLabel: id,
				icon: 'widgets',
				defaultSpan: 4 as CcSlotSpan,
				allowedSpans: [4, 8] as CcSlotSpan[]
			}
		);
	}

	function getWidgetSpan(id: CcWidgetId): number {
		return ccLayout.items.find((w) => w.id === id)?.span ?? 4;
	}

	/**
	 * Single declarative tile registry for ALL Control Center tiles.
	 * Every tile shares identical icon centering, padding, typography, hover physics,
	 * consistent `size="tile"` MaterialSlider sizing, and uniform right-aligned chevron!
	 */
	function getTileSpec(id: CcWidgetId): ControlTileSpec | null {
		switch (id) {
			case 'brightness': {
				const outCount = displays.outputs.length;
				const sub = outCount > 1 ? `${outCount} Displays` : 'Display';
				return {
					icon: outCount > 1 ? 'monitor' : 'brightness_6',
					title: 'Displays',
					shortTitle: `${c.brightness}%`,
					subtitle: sub,
					active: true,
					tooltip: `${sub} · ${c.brightness}% Brightness · Click for Displays & DDC/CI`,
					actionTooltip: 'Displays & Brightness',
					onAction: openDisplaysPage,
					onExpand: openDisplaysPage,
					slider: {
						value: c.brightness,
						min: 5,
						max: 100,
						step: 1,
						wheelStep: 5,
						valueLabel: `${c.brightness}%`,
						oninput: (v) => control.setBrightness(v)
					}
				};
			}
			case 'audioOutput':
				return {
					icon: volIcon,
					title: activeSink?.name ?? 'Output',
					shortTitle: c.muted ? 'Mute' : `${c.volume}%`,
					subtitle: activeSink?.name ?? 'Audio Output',
					active: !c.muted,
					tooltip: `Output: ${activeSink?.name ?? 'Default'} (${c.muted ? 'Muted' : `${c.volume}%`})`,
					actionTooltip: 'Toggle Mute',
					onAction: () => control.toggleMute(),
					onExpand: () => (page = 'output'),
					slider: {
						value: c.volume,
						min: 0,
						max: 100,
						step: 1,
						wheelStep: 5,
						muted: c.muted,
						valueLabel: c.muted ? 'Muted' : `${c.volume}%`,
						oninput: (v) => control.setVolume(v)
					}
				};
			case 'audioInput':
				return {
					icon: c.micMuted ? 'mic_off' : 'mic',
					title: activeSource?.name ?? 'Input',
					shortTitle: c.micMuted ? 'Muted' : `${c.micVolume}%`,
					subtitle: activeSource?.name ?? 'Microphone',
					active: !c.micMuted,
					tooltip: `Input: ${activeSource?.name ?? 'Default'} (${c.micMuted ? 'Muted' : `${c.micVolume}%`})`,
					actionTooltip: 'Toggle Mic Mute',
					onAction: () => control.toggleMicMute(),
					onExpand: () => (page = 'input'),
					slider: {
						value: c.micVolume,
						min: 0,
						max: 100,
						step: 1,
						wheelStep: 5,
						muted: c.micMuted,
						valueLabel: c.micMuted ? 'Muted' : `${c.micVolume}%`,
						oninput: (v) => control.setMicVolume(v)
					}
				};
			case 'wifi':
				return {
					icon: netIcon,
					title: 'Wi-Fi',
					shortTitle: c.netName,
					subtitle: c.netName,
					active: c.wifiEnabled && c.netType !== 'disconnected',
					tooltip: `Wi-Fi: ${c.netName} · Click for Networks`,
					actionTooltip: 'Toggle Wi-Fi',
					onAction: () => control.toggleWifi(),
					onExpand: () => (page = 'wifi')
				};
			case 'bluetooth': {
				const connected = c.btDevices.filter((d) => d.connected);
				const primary = connected[0] ?? null;
				const btSubtitle = !c.btPowered
					? 'Off'
					: connected.length === 1 && primary
						? primary.batteryPercent !== null
							? `${primary.name} · ${primary.batteryPercent}%`
							: primary.name
						: connected.length > 1
							? `${connected.length} connected`
							: 'On · Ready';
				return {
					icon: btIcon,
					title: 'Bluetooth',
					shortTitle:
						c.btPowered && primary?.batteryPercent !== null && connected.length === 1
							? `${primary.batteryPercent}%`
							: c.btPowered
								? 'BT On'
								: 'BT Off',
					subtitle: btSubtitle,
					active: c.btPowered,
					tooltip:
						connected.length > 0
							? `Bluetooth: ${connected.map((d) => (d.batteryPercent !== null ? `${d.name} (${d.batteryPercent}%)` : d.name)).join(', ')}`
							: 'Bluetooth · Click for Devices',
					actionTooltip: 'Toggle Bluetooth',
					onAction: () => control.toggleBluetooth(),
					onExpand: () => (page = 'bt')
				};
			}
			case 'battery':
				return {
					icon: b.matIcon,
					iconClass: b.charging ? 'dms-primary-icon' : b.percentage <= 20 ? 'dms-danger-icon' : '',
					title: b.present ? `Battery ${b.percentage}%` : 'AC Power',
					shortTitle: `${b.percentage}%`,
					subtitle: b.powerWatts > 0 ? `${b.powerWatts.toFixed(1)}W · ${b.status}` : b.status,
					active: b.charging,
					tooltip: `Battery ${b.percentage}% (${b.status})`
				};
			case 'diskUsage':
				return {
					icon: 'hard_drive',
					iconClass: 'dms-primary-icon',
					title: `Disk ${c.diskPercent}%`,
					shortTitle: `${c.diskPercent}%`,
					subtitle: `${c.diskUsedGb} / ${c.diskTotalGb} GB`,
					active: false,
					tooltip: 'View Storage Mounts',
					onExpand: () => (page = 'disk')
				};
			case 'colorPicker':
				return {
					icon: 'colorize',
					title: 'Color Picker',
					shortTitle: 'Color',
					subtitle: 'Pick screen color',
					onAction: () => control.openColorPicker()
				};
			case 'screenshot':
				return {
					icon: 'screenshot_region',
					title: 'Screen Capture',
					shortTitle: 'Capture',
					subtitle: 'Shot · Record · OCR · Lens',
					active: capture.toolbarOpen || capture.recording,
					onAction: () => {
						popouts.close('control-center');
						capture.openToolbar();
					}
				};
			case 'clipboard':
				return {
					icon: 'content_paste',
					title: 'Clipboard',
					shortTitle: 'Clip',
					subtitle:
						clipboardService.entries.length > 0
							? `${clipboardService.entries.length} clips`
							: 'Clipboard history',
					onAction: () => {
						void clipboardService.refresh();
						page = 'clipboard';
					},
					onExpand: () => {
						void clipboardService.refresh();
						page = 'clipboard';
					}
				};
			case 'wallpaper':
				return {
					icon: 'wallpaper',
					title: 'Wallpapers',
					shortTitle: 'Walls',
					subtitle: 'Browse wallpapers',
					active: wallpaper.pickerOpen,
					onAction: () => {
						popouts.close('control-center');
						wallpaper.openPicker();
					}
				};
			case 'darkMode':
				return {
					icon: 'dark_mode',
					iconFilled: c.darkMode,
					title: 'Dark Mode',
					shortTitle: 'Dark',
					subtitle: c.darkMode ? 'On' : 'Off',
					active: c.darkMode,
					onAction: () => control.toggleDarkMode()
				};
			case 'nightMode':
				return {
					icon: 'nightlight',
					iconFilled: c.nightMode,
					title: 'Night Mode',
					shortTitle: 'Night',
					subtitle: c.nightMode ? `${control.nightTempK}K` : 'Off',
					active: c.nightMode,
					onAction: () => control.toggleNightMode(),
					onExpand: openDisplaysPage
				};
			case 'idleInhibitor':
				return {
					icon: 'coffee',
					iconFilled: c.idleInhibitor,
					title: 'Keep Awake',
					shortTitle: 'Awake',
					subtitle: c.idleInhibitor ? 'Active' : 'Off',
					active: c.idleInhibitor,
					onAction: () => control.toggleIdleInhibitor()
				};
			case 'dnd':
				return {
					icon: 'do_not_disturb_on',
					iconFilled: notifications.doNotDisturb,
					title: 'Do Not Disturb',
					shortTitle: 'DND',
					subtitle: notifications.doNotDisturb ? 'Silenced' : 'Off',
					active: notifications.doNotDisturb,
					onAction: () => notifications.toggleDnd()
				};
			case 'vpn': {
				const activeVpns = c.vpnProfiles.filter((v) => v.active);
				return {
					icon: 'vpn_key',
					iconFilled: activeVpns.length > 0,
					title: 'VPN',
					shortTitle: 'VPN',
					subtitle:
						activeVpns.length > 0
							? activeVpns[0].name
							: c.vpnProfiles.length > 0
								? `${c.vpnProfiles.length} saved`
								: 'Disconnected',
					active: activeVpns.length > 0,
					onExpand: () => {
						control.refreshDetails();
						page = 'vpn';
					}
				};
			}
			case 'airplaneMode':
				return {
					icon: c.airplaneMode ? 'airplanemode_active' : 'airplanemode_inactive',
					iconFilled: c.airplaneMode,
					title: 'Airplane Mode',
					shortTitle: 'Airplane',
					subtitle: c.airplaneMode ? 'Radios off' : 'Off',
					active: c.airplaneMode,
					onAction: () => control.toggleAirplaneMode()
				};
			case 'notepad':
				return {
					icon: 'edit_note',
					title: 'Notepad',
					shortTitle: 'Notes',
					subtitle: 'Quick notes',
					onAction: () => control.openNotepad()
				};
			default:
				return null;
		}
	}

	function buildEditTileMenu(id: CcWidgetId, currentSpan: number): ContextMenuItem[] {
		const allowed = ccLayout.getAllowedSpans(id);
		const sizeItems: ContextMenuItem[] = allowed.map((sp) => ({
			id: `span-${sp}`,
			label: `Width: ${sp}/8`,
			icon: 'straighten',
			checked: currentSpan === sp,
			action: () => ccLayout.setSpan(id, sp)
		}));
		return [
			...sizeItems,
			{ id: 'sep', label: '', separator: true },
			{
				id: 'rm',
				label: 'Remove Tile',
				icon: 'delete',
				danger: true,
				action: () => ccLayout.removeWidget(id)
			}
		];
	}

	function resetDragState() {
		dnd.cancel();
		draggingId = null;
		settlingDrag = false;
		resizingId = null;
		settlingResize = false;
	}

	// Keep svelte-gjs/dnd synced with reactive items & Edit Mode state
	$effect(() => {
		void ccLayout.items;
		void editMode;
		void page;
		dnd.sync();
		if (!editMode) {
			selectedId = null;
			dnd.cancel();
		}
	});
</script>

<menubutton
	{@attach attachMenuBtn}
	{@attach middleClick(() => audio.toggleMute())}
	class="dms-pill"
	tooltip="Control Center (Scroll: Volume · Middle-click: Mute · Right-click: Menu)"
	onscroll={({ dy }: { dy: number }) => {
		if (dy < 0) control.stepVolume(5);
		else if (dy > 0) control.stepVolume(-5);
	}}
	onrightclick={() => ctxMenu?.open()}
>
	<ContextMenu items={ctxItems} onbind={(api) => (ctxMenu = api)} />
	<box spacing={6} valign="center">
		<MatIcon
			name={netIcon}
			size={16}
			class={c.netType !== 'disconnected' ? 'dms-primary-icon' : 'dms-muted'}
		/>
		<MatIcon
			name={volIcon}
			size={16}
			class={!c.muted ? 'dms-primary-icon' : 'dms-muted'}
		/>
		<MatIcon
			name={btIcon}
			size={16}
			class={c.btPowered ? 'dms-primary-icon' : 'dms-muted'}
		/>
	</box>

	<popover
		{@attach animatePopover()}
		{@attach attachAutoOpen}
		{@attach dnd.keyboard}
		position="bottom"
		autohide={!autoOpen}
		class="dms-popover"
		has-arrow={false}
		onmap={() => control.setPopoverOpen(true)}
		onclosed={() => {
			control.setPopoverOpen(false);
			page = 'main';
			editMode = false;
			resetDragState();
		}}
	>
		<!-- Rock-solid fixed-size horizontal slide stack (ZERO Wayland xdg_popup resize jitter!) -->
		<stack
			{@attach horizontalSwipe({
				onRight: () => {
					if (page !== 'main') page = 'main';
				}
			})}
			width-request={468}
			transition-type="slide-left-right"
			transition-duration={220}
			vhomogeneous={true}
			hhomogeneous={true}
			visible-child-name={page}
		>
			<!-- ==================== PAGE 1: MAIN CONTROL CENTER ==================== -->
			<box stack-name="main" orientation="vertical" spacing={10}>
				<!-- Row 0: User Profile Header OR Same-Width Customize Toolbar (strictly <= 468px, zero width jump!) -->
				{#if editMode}
					<box class="dms-card accent" spacing={8} valign="center" height-request={54}>
						<MatIcon name="dashboard_customize" size={18} class="dms-primary-icon" />
						<box orientation="vertical" spacing={0} hexpand valign="center">
							<label xalign={0} class="dms-pop-title" ellipsize="end" width-chars={1}>Customize</label>
							<label xalign={0} class="dms-pop-sub" ellipsize="end" width-chars={1}>
								{selectedId
									? `${getWidgetMeta(selectedId).label} · Drag or pull right pill`
									: 'Drag to move · Pull right pill'}
							</label>
						</box>
						<box spacing={5} valign="center">
							<button
								class="dms-icon-btn sm"
								disabled={!ccLayout.canUndo}
								tooltip="Undo (Ctrl+Z)"
								onclick={() => ccLayout.undo()}
							>
								<MatIcon name="undo" size={15} />
							</button>
							{#if ccLayout.availableToAdd.length > 0}
								<button
									class="dms-icon-btn sm"
									tooltip="Add Widget"
									onclick={() => (page = 'add')}
								>
									<MatIcon name="add" size={16} />
								</button>
							{/if}
							<button
								class="dms-icon-btn sm"
								tooltip="Reset Default Layout"
								onclick={() => ccLayout.reset()}
							>
								<MatIcon name="restart_alt" size={15} />
							</button>
							<button class="dms-chip sm on" valign="center" onclick={() => (editMode = false)}>
								Done
							</button>
						</box>
					</box>
				{:else}
					<box class="dms-card" hexpand spacing={10} valign="center" height-request={54}>
						<MatIcon name="account_circle" size={28} filled class="dms-primary-icon" />
						<box orientation="vertical" spacing={1} hexpand valign="center">
							<label xalign={0} class="dms-pop-title" ellipsize="end" width-chars={1}>{c.username}@{c.hostname}</label>
							<label xalign={0} class="dms-pop-sub dms-num" ellipsize="end" width-chars={1}>niri · up {formatUptime(c.uptimeMinutes)}</label>
						</box>
						<box spacing={6} valign="center">
							<button
								class="dms-icon-btn sm"
								class:on={editMode}
								valign="center"
								halign="center"
								width-request={34}
								height-request={34}
								tooltip="Edit & Customize Layout"
								onclick={() => (editMode = !editMode)}
							>
								<MatIcon name="edit" size={16} />
							</button>
							<button
								class="dms-icon-btn sm danger"
								valign="center"
								halign="center"
								width-request={34}
								height-request={34}
								tooltip="Power Menu"
								onclick={() => control.openPowerMenu()}
							>
								<MatIcon name="power_settings_new" size={16} />
							</button>
						</box>
					</box>
				{/if}

				<!-- Built-in svelte-gjs/dnd Sortable & Fluidly-Resizable 8-Column Grid -->
				<overlay vexpand valign="start">
					<box
						{@attach dnd.grid}
						class="cc-spring-grid"
						class:is-dragging={draggingId !== null}
						valign="start"
						halign="start"
					>
						{#each ccLayout.placed as item (item.id)}
							{@const meta = getWidgetMeta(item.id)}
							{@const spec = getTileSpec(item.id)}
							<box
								{@attach dnd.item(item.id)}
								height-request={TILE_HEIGHT}
								class="cc-tile-wrap"
								class:editing={editMode}
								class:compact={item.span === 1}
								class:selected={editMode && selectedId === item.id}
								class:dragging={draggingId === item.id}
								class:resizing={resizingId === item.id}
								orientation="vertical"
								spacing={0}
							>
								<ContextMenu
									items={buildEditTileMenu(item.id, item.span)}
									onbind={(api) => tileCtxMenus.set(item.id, api)}
								/>
								<overlay vexpand valign="fill" hexpand>
									<!-- Live WYSIWYG Tile Content (100% DOM-static during drag & resize!) -->
									<box
										class="cc-tile-content"
										orientation="vertical"
										vexpand
										valign="fill"
										hexpand
										can-target={!editMode}
									>
										{#if spec}
											<ControlTile span={item.span} {...spec} />
										{/if}
									</box>

									<!-- Android 16 Material 3 Edit Overlay: top-left remove badge + right vertical pill handle -->
									{#if editMode}
										<centerbox
											type="overlay"
											class="cc-edit-overlay"
											vexpand
											valign="fill"
											hexpand
											cursor={draggingId === item.id ? 'grabbing' : 'grab'}
											tooltip="{meta.label} ({item.span}/8) · Drag to move · Pull right handle to resize · Right-click for presets"
											onrightclick={() => tileCtxMenus.get(item.id)?.open()}
										>
											<button
												type="start"
												class="cc-edit-remove"
												halign="start"
												valign="start"
												tooltip="Remove {meta.label}"
												onclick={() => {
													if (selectedId === item.id) selectedId = null;
													ccLayout.removeWidget(item.id);
												}}
											>
												<box hexpand vexpand halign="center" valign="center">
													<MatIcon name="close" size={12} />
												</box>
											</button>
											<box
												type="end"
												class="cc-resize-handle-zone"
												valign="fill"
												halign="end"
												cursor="ew-resize"
												tooltip="Drag right handle to resize ({item.span}/8)"
											>
												<box class="cc-resize-pill" hexpand valign="center" halign="end" />
											</box>
										</centerbox>
									{/if}
								</overlay>
							</box>
						{/each}
					</box>

					<!-- Unclipped 180Hz GPU-Transformed DnD Overlay: Confirmation Shadow + Fluid Resize Ghost + Live DragOverlay -->
					<box
						type="overlay"
						can-target={false}
						{@attach dnd.overlay}
					>
						{#if (draggingId && !settlingDrag) || (resizingId && !settlingResize)}
							<box {@attach dnd.dropShadow} class="cc-drop-shadow" can-target={false} />
						{/if}

						{#if resizingId}
							{@const rMeta = getWidgetMeta(resizingId)}
							<box
								{@attach dnd.resizeGhost}
								class="cc-resize-ghost"
								valign="fill"
								can-target={false}
							>
								<box hexpand vexpand spacing={8} halign="center" valign="center">
									<MatIcon name={rMeta.icon} size={18} class="dms-primary-icon" />
									{#if resizePreviewSpan >= 2}
										<label class="dms-pop-title" ellipsize="end" width-chars={1}>{rMeta.label}</label>
									{/if}
									<label class="cc-resize-hud dms-num">{resizePreviewSpan}/8</label>
								</box>
								<box class="cc-resize-handle-zone" valign="fill" halign="end">
									<box class="cc-resize-pill active" hexpand valign="center" halign="end" />
								</box>
							</box>
						{/if}

						{#if draggingId}
							{@const dragSpec = getTileSpec(draggingId)}
							{@const dragSpan = getWidgetSpan(draggingId)}
							<box
								{@attach dnd.floatingCard}
								class="cc-drag-overlay"
								class:settling={settlingDrag}
								orientation="vertical"
								can-target={false}
							>
								{#if dragSpec}
									<ControlTile span={dragSpan} {...dragSpec} />
								{/if}
							</box>
						{/if}
					</box>
				</overlay>
			</box>

			<!-- ==================== MODULAR EXPAND PAGES (src/components/control-center/) ==================== -->
			<box stack-name="add" orientation="vertical" spacing={10}>
				<AddWidgetPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="wifi" orientation="vertical" spacing={10}>
				<WifiPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="bt" orientation="vertical" spacing={10}>
				<BluetoothPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="output" orientation="vertical" spacing={10}>
				<AudioOutputPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="input" orientation="vertical" spacing={10}>
				<AudioInputPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="disk" orientation="vertical" spacing={10}>
				<DiskPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="vpn" orientation="vertical" spacing={10}>
				<VpnPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="displays" orientation="vertical" spacing={10}>
				<DisplaysPage onback={() => (page = 'main')} />
			</box>
			<box stack-name="clipboard" orientation="vertical" spacing={10}>
				<ClipboardPage onback={() => (page = 'main')} />
			</box>
		</stack>
	</popover>
</menubutton>
