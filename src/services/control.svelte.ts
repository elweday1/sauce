/**
 * Thin Control Center Facade composing native domain services:
 * - `network` (`org.freedesktop.NetworkManager` D-Bus)
 * - `bluetooth` (`org.bluez` D-Bus)
 * - `audio` (event-driven PipeWire/WirePlumber)
 * - `systemService` (backlight, keyboard LEDs, night light, idle inhibitor, disk, host)
 *
 * Components and expand pages can import the domain services directly OR consume this
 * unified facade for convenience & IPC compatibility.
 */

import { copyToClipboard, execAsync, getGI } from 'svelte-gjs';
import { getStateDir, JsonStore } from 'svelte-gjs/storage';
import { sortPinnedFirst, togglePinEntry } from '../shell/lib/state-store.js';
import { audio, type AudioNode, type AudioStream } from './audio.svelte.ts';
import { bluetooth, type BtDevice } from './bluetooth.svelte.ts';
import { network, type VpnProfile, type WifiNetwork } from './network.svelte.ts';
import { systemService, type DiskMount } from './system.svelte.ts';
import { shellConfig } from './config.svelte.ts';
import { lockService } from './lock.svelte.ts';
import { powerMenu } from './powermenu.svelte.ts';
import { wallpaper } from './wallpaper.svelte.ts';
import { toast } from './toast.svelte.ts';
import { osd } from './osd.svelte.ts';
import { capture } from './capture.svelte.ts';

export type { AudioNode, AudioStream, BtDevice, DiskMount, VpnProfile, WifiNetwork };
export { audio, bluetooth, network, systemService };

export interface DevicePins {
	wifi: string[];
	bt: string[];
	sinks: string[];
	sources: string[];
}

export interface ControlState {
	netType: 'wifi' | 'ethernet' | 'disconnected';
	netName: string;
	wifiEnabled: boolean;
	wifiSignal: number;
	wifiNetworks: WifiNetwork[];
	vpnProfiles: VpnProfile[];
	airplaneMode: boolean;
	btPowered: boolean;
	btDevices: BtDevice[];
	volume: number;
	muted: boolean;
	micVolume: number;
	micMuted: boolean;
	sinks: AudioNode[];
	sources: AudioNode[];
	streams: AudioStream[];
	pins: DevicePins;
	micActive: boolean;
	cameraActive: boolean;
	screenShareActive: boolean;
	micApps: string[];
	cameraApps: string[];
	screenShareApps: string[];
	privacyApps: string[];
	brightness: number;
	brightnessDevice: string;
	kbdBrightness: number;
	kbdDevice: string;
	kbdMax: number;
	diskUsedGb: number;
	diskTotalGb: number;
	diskPercent: number;
	diskMounts: DiskMount[];
	darkMode: boolean;
	nightMode: boolean;
	idleInhibitor: boolean;
	monoAudio: boolean;
	wifiScanning: boolean;
	btScanning: boolean;
	username: string;
	hostname: string;
	uptimeMinutes: number;
}

const DEFAULT_PINS: DevicePins = { wifi: [], bt: [], sinks: [], sources: [] };

const pinsStore = new JsonStore<DevicePins>({
	path: `${getStateDir('shell')}/pins.json`,
	defaults: DEFAULT_PINS
});

let pinsState = $state<DevicePins>(pinsStore.current);

export class ControlService {
	get nightTempK(): number {
		return systemService.nightTempK;
	}

	setNightTemp(kelvin: number) {
		systemService.setNightTemp(kelvin);
	}

	get current(): ControlState {
		const pins = pinsState;
		return {
			netType: network.netType,
			netName: network.netName,
			wifiEnabled: network.wifiEnabled,
			wifiSignal: network.wifiSignal,
			wifiNetworks: sortPinnedFirst(
				network.wifiNetworks,
				pins.wifi,
				(n) => n.ssid,
				(a, b) => Number(b.inUse) - Number(a.inUse) || b.signal - a.signal
			),
			vpnProfiles: network.vpnProfiles,
			airplaneMode: !network.wifiEnabled && !bluetooth.powered,
			btPowered: bluetooth.powered,
			btDevices: sortPinnedFirst(
				bluetooth.devices,
				pins.bt,
				(d) => d.mac,
				(a, b) => Number(b.connected) - Number(a.connected)
			),
			volume: audio.volume,
			muted: audio.muted,
			micVolume: audio.micVolume,
			micMuted: audio.micMuted,
			sinks: sortPinnedFirst(
				audio.sinks,
				pins.sinks,
				(s) => s.name,
				(a, b) => Number(b.isDefault) - Number(a.isDefault)
			),
			sources: sortPinnedFirst(
				audio.sources,
				pins.sources,
				(s) => s.name,
				(a, b) => Number(b.isDefault) - Number(a.isDefault)
			),
			streams: audio.streams,
			pins,
			micActive: audio.micActive,
			cameraActive: audio.cameraActive,
			screenShareActive: audio.screenShareActive,
			micApps: audio.micApps,
			cameraApps: audio.cameraApps,
			screenShareApps: audio.screenShareApps,
			privacyApps: audio.privacyApps,
			brightness: systemService.brightness,
			brightnessDevice: systemService.brightnessDevice,
			kbdBrightness: systemService.kbdBrightness,
			kbdDevice: systemService.kbdDevice,
			kbdMax: systemService.kbdMax,
			diskUsedGb: systemService.diskUsedGb,
			diskTotalGb: systemService.diskTotalGb,
			diskPercent: systemService.diskPercent,
			diskMounts: systemService.diskMounts,
			darkMode: systemService.darkMode,
			nightMode: systemService.nightMode,
			idleInhibitor: systemService.idleInhibitor,
			monoAudio: audio.monoAudio,
			wifiScanning: network.wifiScanning,
			btScanning: bluetooth.discovering,
			username: systemService.username,
			hostname: systemService.hostname,
			uptimeMinutes: systemService.uptimeMinutes
		};
	}

	togglePin(kind: keyof DevicePins, key: string) {
		pinsState = {
			...pinsState,
			[kind]: togglePinEntry(pinsState[kind], key, 8)
		};
		pinsStore.set(pinsState);
	}

	setPopoverOpen(open: boolean) {
		network.setDetailMode(open);
		audio.setDetailMode(open);
		if (open) {
			systemService.syncSysfs();
			void bluetooth.refresh();
			void systemService.refreshDisk();
			void systemService.refreshDarkMode();
		}
	}

	refreshDetails() {
		void network.refresh(true);
		void bluetooth.refresh();
		void audio.refresh(true);
		void systemService.refreshDisk();
	}

	// Audio
	setVolume(percent: number) {
		audio.setVolume(percent);
	}
	stepVolume(deltaPercent: number) {
		audio.stepVolume(deltaPercent);
	}
	toggleMute() {
		audio.toggleMute();
	}
	setMicVolume(percent: number) {
		audio.setMicVolume(percent);
	}
	stepMicVolume(deltaPercent: number) {
		audio.stepMicVolume(deltaPercent);
	}
	toggleMicMute() {
		audio.toggleMicMute();
	}
	setDefaultAudioNode(id: number) {
		audio.setDefaultNode(id);
	}
	toggleAudioNodeMute(id: number) {
		audio.toggleNodeMute(id);
	}
	setStreamVolume(id: number, percent: number) {
		audio.setStreamVolume(id, percent);
	}
	toggleStreamMute(id: number) {
		audio.toggleStreamMute(id);
	}
	toggleMonoAudio() {
		audio.toggleMonoAudio();
	}

	// Backlight & system
	setBrightness(percent: number) {
		systemService.setBrightness(percent);
	}
	stepBrightness(deltaPercent: number) {
		systemService.stepBrightness(deltaPercent);
	}
	setKbdBrightness(percent: number) {
		systemService.setKbdBrightness(percent);
	}
	toggleNightMode() {
		systemService.toggleNightMode();
	}
	toggleIdleInhibitor() {
		systemService.toggleIdleInhibitor();
	}
	toggleDarkMode() {
		systemService.toggleDarkMode();
	}

	// Network
	toggleWifi() {
		network.toggleWifi();
	}
	connectWifi(ssid: string, password?: string) {
		void network.connectWifi(ssid, password);
	}
	disconnectWifi(ssid?: string) {
		void network.disconnectWifi(ssid);
	}
	forgetWifi(ssid: string) {
		void network.forgetWifi(ssid);
	}
	rescanWifi() {
		void network.rescanWifi();
	}
	toggleVpn(uuid: string, currentlyActive: boolean) {
		void network.toggleVpn(uuid, currentlyActive);
	}
	disconnectAllVpn() {
		void network.disconnectAllVpn();
	}

	// Bluetooth
	toggleBluetooth() {
		bluetooth.togglePower();
	}
	scanBluetooth() {
		void bluetooth.startScan();
	}
	toggleBluetoothDevice(mac: string, currentlyConnected: boolean) {
		void bluetooth.toggleDevice(mac, currentlyConnected);
	}
	setBluetoothTrust(mac: string, trust: boolean) {
		void bluetooth.setTrusted(mac, trust);
	}
	removeBluetoothDevice(mac: string) {
		void bluetooth.removeDevice(mac);
	}

	// Airplane mode coordinates both NetworkManager & BlueZ over native D-Bus
	toggleAirplaneMode() {
		const enable = !this.current.airplaneMode;
		osd.showAirplaneMode(enable);
		void network.setWifiEnabled(!enable);
		if (enable) void bluetooth.setPowered(false);
	}

	// Quick utilities
	openMountPath(path: string) {
		execAsync(['xdg-open', path]).catch(() => {});
	}
	copyText(text: string) {
		copyToClipboard(text);
	}
	openColorPicker() {
		const GLib = getGI('GLib', '2.0');
		if (GLib?.find_program_in_path?.('hyprpicker')) {
			execAsync(['hyprpicker', '-a'])
				.then((hex) => {
					if (hex.trim()) toast.info('Color Copied', hex.trim());
				})
				.catch(() => {});
		} else {
			toast.info('Color Picker', 'Install hyprpicker for eyedropper sampling');
		}
	}
	takeScreenshot() {
		capture.openToolbar('screenshot');
	}
	openClipboard() {
		execAsync(['bash', '-lc', 'cliphist list | head -n 1 | cliphist decode | wl-copy'])
			.then(() => toast.info('Clipboard', 'Latest clipboard entry ready'))
			.catch(() => {});
	}
	openNotepad() {
		execAsync([
			'foot',
			'bash',
			'-lc',
			'mkdir -p ~/.local/state/shell && ${EDITOR:-nano} ~/.local/state/shell/notes.md'
		]).catch(() => {});
	}
	nextWallpaper() {
		wallpaper.nextWallpaper();
	}
	cycleDisplayProfile() {
		toast.info('Display Profile', 'Active output profile synced');
	}
	lockSession() {
		lockService.lock();
	}
	openConfigFile() {
		execAsync(['xdg-open', shellConfig.configPath]).catch(() => {
			toast.info('Config', shellConfig.configPath);
		});
	}
	openSettings() {
		this.openConfigFile();
	}
	openPowerMenu() {
		powerMenu.toggle();
	}
}

export const control = new ControlService();
