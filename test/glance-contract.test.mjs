import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (p) => fs.readFileSync(path.resolve(p), 'utf8');

test('glance registry exposes the module surface contract', () => {
	const src = read('src/ui/lib/glance.svelte.ts');
	for (const name of ['registerGlance', 'resolveGlance', 'resolveActions', 'hasGlance', 'listGlances']) {
		assert.ok(src.includes(`export function ${name}`), `missing ${name}`);
	}
	for (const type of [
		'interface Face',
		'interface Glance',
		'interface Action',
		'interface Toggle',
		'interface ViewHeader',
		'interface GlanceSource'
	]) {
		assert.ok(src.includes(type), `missing ${type}`);
	}
	assert.ok(!/from ['"]gi:\/\//.test(src), 'glance registry must stay toolkit-agnostic');
	assert.ok(read('src/ui/lib/presentation.ts').includes('export function useViewHeaderSink'));
});

test('modules publish glances under their own module id', () => {
	const expected = {
		'src/modules/battery/index.ts': 'battery',
		'src/modules/notifications/index.ts': 'notifications',
		'src/modules/wifi/index.ts': 'wifi',
		'src/modules/audio/index.ts': 'audio',
		'src/modules/applets/clock/index.ts': 'clock',
		'src/modules/launcher/index.ts': 'launcher',
		'src/modules/media/glance.svelte.ts': 'media',
		'src/modules/applets/tray/index.ts': 'tray',
		'src/modules/applets/privacy/index.ts': 'privacy',
		'src/modules/bluetooth/index.ts': 'bluetooth'
	};
	for (const [file, id] of Object.entries(expected)) {
		assert.ok(read(file).includes(`registerGlance('${id}'`), `${file} must registerGlance('${id}')`);
	}
});

test('panels host formats no module data and delegates visibility to glances', () => {
	const src = read('src/modules/panels/PanelStrip.svelte');
	for (const leak of [
		'toLocaleTimeString',
		'wifi_2_bar',
		'volume_off',
		'batteryLevelIcon',
		'setDnd',
		'cdeck',
		'hostItemVisible',
		'launcherSurfaceVisible',
		'mediaPauseGrace',
		'hasActiveMedia'
	]) {
		assert.ok(!src.includes(leak), `panels must not contain module logic: ${leak}`);
	}
	assert.ok(src.includes('resolveGlance'), 'panels must render module glances');
	assert.ok(src.includes('hasGlance'), 'panels must gate slot visibility via glances');
	assert.ok(!read('src/modules/panels/panels-layout.svelte.ts').includes('PANEL_ITEM_IDS'), 'panels must not hardcode PANEL_ITEM_IDS');
	assert.ok(!read('src/modules/panels/PanelsLayoutPane.svelte').includes('PANEL_ITEM_IDS'), 'PanelsLayoutPane must discover items dynamically');
});

test('migrated panels publish headers as data and headerSlot is gone', () => {
	for (const file of [
		'src/modules/wifi/WifiPanel.svelte',
		'src/modules/bluetooth/BluetoothPanel.svelte',
		'src/modules/audio/AudioPanel.svelte'
	]) {
		const src = read(file);
		assert.ok(src.includes('actionItems='), `${file} must pass actionItems to PanelShell`);
		assert.ok(!src.includes('headerActions='), `${file} must not pass deprecated headerActions`);
		assert.ok(!src.includes('{#snippet headerActions()}'), `${file} must not define headerActions snippet`);
	}
	assert.ok(!read('src/modules/control-center/ControlCenterPanel.svelte').includes('headerSlot'));
	assert.ok(!read('src/modules/control-center/ControlCenterPanel.svelte').includes('cc.inline.headerActions'));
});

test('legacy datum naming is gone', () => {
	assert.ok(!fs.existsSync(path.resolve('src/ui/components/DatumView.svelte')));
	assert.ok(!read('src/ui/lib/surface-families.ts').includes('SurfaceDatum'));
});
