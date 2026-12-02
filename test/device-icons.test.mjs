import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

async function loadTs(relPath) {
	const built = await esbuild.build({
		entryPoints: [path.join(ROOT, relPath)],
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'neutral'
	});
	const code = built.outputFiles[0].text;
	const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
	return import(url);
}

test('8. Smart device classifier assigns accurate Material icons across BT, audio, HID, and BLE devices', async () => {
	const { classifyDevice, batteryLevelIcon, wifiFrequencyToBand } = await loadTs('src/ui/lib/device-icons.ts');

	// Product fingerprints (real-world devices)
	assert.equal(classifyDevice({ name: 'WH-1000XM6', iconHint: 'audio-headset', deviceClass: 0x240404 }).icon, 'headphones');
	assert.equal(classifyDevice({ name: 'WH-1000XM6', iconHint: 'audio-headset', mediaRole: 'source' }).icon, 'headset_mic');
	assert.equal(classifyDevice({ name: 'AirPods Pro', iconHint: 'audio-headset' }).icon, 'earbuds');
	assert.equal(classifyDevice({ name: 'Galaxy Buds2 Pro' }).icon, 'earbuds');
	assert.equal(classifyDevice({ name: 'WF-1000XM5' }).icon, 'earbuds');
	assert.equal(classifyDevice({ name: 'WH-CH520', iconHint: 'audio-headset' }).icon, 'headphones');
	assert.equal(classifyDevice({ name: 'BT5.0 KB', iconHint: 'input-keyboard', appearance: 961 }).icon, 'keyboard');
	assert.equal(classifyDevice({ name: 'BT5.1 Mouse', iconHint: 'input-mouse', appearance: 962 }).icon, 'mouse');
	assert.equal(classifyDevice({ name: 'DualSense Wireless Controller' }).icon, 'sports_esports');
	assert.equal(classifyDevice({ name: 'Keychron Q1 Pro' }).icon, 'keyboard');
	assert.equal(classifyDevice({ name: 'MX Master 3S' }).icon, 'mouse');
	assert.equal(classifyDevice({ name: 'Magic Trackpad' }).icon, 'touchpad_mouse');
	assert.equal(classifyDevice({ name: 'JBL Charge 5' }).icon, 'speaker');
	assert.equal(classifyDevice({ name: 'Sonos Arc' }).icon, 'speaker_group');
	assert.equal(classifyDevice({ name: 'Apple Watch Ultra' }).icon, 'watch');
	assert.equal(classifyDevice({ name: 'iPhone 16 Pro' }).icon, 'smartphone');
	assert.equal(classifyDevice({ name: 'iPad Pro' }).icon, 'tablet_mac');
	assert.equal(classifyDevice({ name: 'BMW 48291' }).icon, 'directions_car');
	assert.equal(classifyDevice({ name: 'Focusrite Scarlett 2i2' }).icon, 'graphic_eq');

	// Pure BLE GAP appearance (no recognizable name)
	assert.equal(classifyDevice({ name: 'Unknown BLE', appearance: 0x03c4 }).icon, 'sports_esports');
	assert.equal(classifyDevice({ name: 'Unknown BLE', appearance: 0x0843 }).icon, 'earbuds');
	assert.equal(classifyDevice({ name: 'Unknown BLE', appearance: 0x00c0 }).icon, 'watch');

	// Pure Classic BT Class of Device (no recognizable name)
	assert.equal(classifyDevice({ name: 'Generic CoD', deviceClass: 0x240418 }).icon, 'headphones'); // 0x04 Audio, 0x06 Headphones
	assert.equal(classifyDevice({ name: 'Generic CoD', deviceClass: 0x00020c }).icon, 'smartphone'); // 0x02 Phone
	assert.equal(classifyDevice({ name: 'Generic CoD', deviceClass: 0x000580 }).icon, 'mouse'); // 0x05 Peripheral, pointing

	// PipeWire HDMI & built-in audio (ensure audio-card-analog NEVER falsely matches 'car')
	assert.equal(classifyDevice({ name: 'Radeon HD Audio', nodeName: 'alsa_output.pci-0000_01_00.1.hdmi-stereo', mediaRole: 'sink' }).icon, 'tv');
	assert.equal(classifyDevice({ name: 'Ryzen HD Audio Controller Analog Stereo', iconHint: 'audio-card-analog', mediaRole: 'sink' }).icon, 'speaker');
	assert.equal(classifyDevice({ name: 'Ryzen HD Audio Controller Analog Stereo', iconHint: 'audio-card-analog', mediaRole: 'source' }).icon, 'mic');

	// Battery & Wi-Fi band helpers
	assert.equal(batteryLevelIcon(80), 'battery_5_bar');
	assert.equal(batteryLevelIcon(100), 'battery_full');
	assert.equal(batteryLevelIcon(10), 'battery_alert');
	assert.equal(wifiFrequencyToBand(5560), '5 GHz');
	assert.equal(wifiFrequencyToBand(6115), '6 GHz');
	assert.equal(wifiFrequencyToBand(2437), '2.4 GHz');
});
