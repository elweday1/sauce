import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
	BUILTIN_SETTINGS_PAGE_IDS,
	BUILTIN_SETTINGS_SEARCH_ENTRIES,
	DEFAULT_SETTINGS_CATEGORIES,
	DEFAULT_SETTINGS_PAGES,
	SETTINGS_SYNONYM_GROUPS,
	SettingsRegistry,
	damerauLevenshtein,
	defineSettings,
	expandSearchSynonyms,
	fuzzySearchScore,
	live,
	maxTypoDistance,
	normalizeSearchText,
	owned,
	subsequenceScore
} from '../src/host/settings.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeRichRegistry() {
	const reg = new SettingsRegistry();
	reg.register(
		defineSettings({
			moduleId: 'wifi',
			pages: [
				{
					id: 'connectivity/wifi',
					category: 'connectivity',
					label: 'Wi-Fi',
					description: 'Manage wireless networks and saved hotspots',
					icon: 'wifi',
					order: 10,
					keywords: ['wlan', 'wireless', 'ssid', 'internet']
				}
			],
			groups: [
				{
					id: 'wifi-radio',
					page: 'connectivity/wifi',
					title: 'Wireless Radio',
					fields: [
						live.toggle('enabled', {
							label: 'Wi-Fi Power',
							description: 'Enable or disable the wireless adapter',
							keywords: ['wireless', 'wlan'],
							get: () => true,
							set: () => {}
						}),
						owned.text('captivePortalUrl', 'https://nmcheck.gnome.org', {
							label: 'Captive Portal Check URL',
							description: 'Endpoint probed to detect captive Wi-Fi logins',
							advanced: true,
							requiresRestart: true
						}),
						owned.text('internalToken', 'secret', {
							label: 'Internal Token',
							hidden: true
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'bluez',
			pages: [
				{
					id: 'connectivity/bluetooth',
					category: 'connectivity',
					label: 'Bluetooth',
					description: 'Pair headphones, keyboards, and wireless peripherals',
					icon: 'bluetooth',
					order: 20,
					keywords: ['bt', 'pair']
				}
			],
			groups: [
				{
					id: 'bt-adapter',
					page: 'connectivity/bluetooth',
					title: 'Adapter',
					fields: [
						live.toggle('powered', {
							label: 'Bluetooth Power',
							description: 'Turn Bluetooth radio on or off',
							keywords: ['bt', 'pair'],
							get: () => true,
							set: () => {}
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'audio',
			pages: [
				{
					id: 'hardware/sound',
					category: 'hardware',
					label: 'Sound',
					description: 'Output volume, speakers, microphone, and PipeWire routing',
					icon: 'volume_up',
					order: 10,
					keywords: ['audio', 'volume', 'pipewire']
				}
			],
			groups: [
				{
					id: 'audio-output',
					page: 'hardware/sound',
					title: 'Output & Input',
					fields: [
						owned.slider('stepPercent', 5, {
							label: 'Volume Step',
							description: 'Percentage change per volume key press',
							min: 1,
							max: 25,
							keywords: ['speaker', 'microphone', 'pipewire']
						}),
						owned.toggle('cameraPrivacy', true, {
							label: 'Camera & Mic Privacy Indicator',
							description: 'Show indicator when an app records audio or video',
							alsoIn: ['security-privacy/privacy']
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'displays',
			pages: [
				{
					id: 'hardware/displays',
					category: 'hardware',
					label: 'Displays',
					description: 'Monitors, refresh rate, DPI scaling, brightness, and Night Light',
					icon: 'monitor',
					order: 5,
					keywords: ['screen', 'monitor', 'hz', 'dpi', 'scale', 'nightlight']
				}
			],
			groups: [
				{
					id: 'display-nightlight',
					page: 'hardware/displays',
					title: 'Brightness & Night Light',
					fields: [
						owned.toggle('nightLight', false, {
							label: 'Night Light',
							description: 'Warm display color temperature after sunset',
							keywords: ['blue light', 'nightlight']
						}),
						owned.select(
							'refreshHz',
							'120',
							[
								{ value: '60', label: '60 Hz Standard' },
								{ value: '120', label: '120 Hz Smooth' }
							],
							{
								label: 'Refresh Rate',
								description: 'Monitor refresh frequency in Hertz'
							}
						)
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'power',
			pages: [
				{
					id: 'hardware/power',
					category: 'hardware',
					label: 'Power & Battery',
					description: 'Idle timeouts, screen sleep, suspend, and battery thresholds',
					icon: 'battery_charging_full',
					order: 30,
					keywords: ['battery', 'sleep', 'suspend', 'idle', 'timeout']
				}
			],
			groups: [
				{
					id: 'idle-timers',
					page: 'hardware/power',
					title: 'Idle & Sleep',
					fields: [
						owned.slider('idleTimeoutSec', 300, {
							label: 'Idle Sleep Timeout',
							description: 'Suspend the session after inactivity',
							min: 60,
							max: 3600,
							keywords: ['suspend', 'timeout']
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'screen-lock',
			pages: [
				{
					id: 'security-privacy/screen-security',
					category: 'security-privacy',
					label: 'Lock Screen',
					description: 'Authentication methods and automatic lock behavior',
					icon: 'lock',
					order: 10,
					keywords: ['lockscreen', 'password']
				}
			],
			groups: [
				{
					id: 'lock-behavior',
					page: 'security-privacy/screen-security',
					title: 'Lock Behavior',
					fields: [
						owned.toggle('lockOnLidClose', true, {
							label: 'Lock on Suspend',
							description: 'Require password after wake from sleep'
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'privacy',
			pages: [
				{
					id: 'security-privacy/privacy',
					category: 'security-privacy',
					label: 'Privacy & Sensors',
					description: 'Manage privacy indicators and sensor permissions',
					icon: 'privacy_tip',
					order: 20
				}
			],
			groups: [
				{
					id: 'privacy-main',
					page: 'security-privacy/privacy',
					title: 'Permissions',
					fields: [
						owned.toggle('maskSensitive', true, {
							label: 'Mask Sensitive Notifications',
							description: 'Hide OTP codes and private messages on lock screen'
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'wallpaper',
			pages: [
				{
					id: 'look-and-feel/wallpaper',
					category: 'look-and-feel',
					label: 'Wallpaper',
					description: 'Desktop background images and dynamic palette extraction',
					icon: 'wallpaper',
					order: 20,
					keywords: ['background', 'backdrop']
				}
			],
			groups: [
				{
					id: 'wp-main',
					page: 'look-and-feel/wallpaper',
					title: 'Background',
					fields: [
						owned.toggle('autoTheme', true, {
							label: 'Match Theme to Wallpaper',
							description: 'Extract accent colors automatically'
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'bar',
			pages: [
				{
					id: 'workspace/bar',
					category: 'workspace',
					label: 'Top Bar',
					description: 'Panel layout, floating pill, and auto-hide behavior',
					icon: 'toolbar',
					order: 10,
					relatedPages: ['workspace/launcher']
				}
			],
			groups: [
				{
					id: 'bar-layout',
					page: 'workspace/bar',
					title: 'Layout',
					fields: [
						owned.toggle('floating', true, {
							label: 'Floating Panel',
							description: 'Detach the top bar from screen edges'
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'dock',
			pages: [
				{
					id: 'workspace/dock',
					category: 'workspace',
					label: 'Dock',
					description: 'Pinned apps and taskbar behavior',
					icon: 'dock_to_bottom',
					order: 20
				}
			],
			groups: [
				{
					id: 'dock-main',
					page: 'workspace/dock',
					title: 'Taskbar',
					fields: [
						owned.slider('iconSize', 38, {
							label: 'Icon Size',
							min: 24,
							max: 72
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'notifications',
			pages: [
				{
					id: 'workspace/notifications',
					category: 'workspace',
					label: 'Notifications',
					description: 'Popup banners, Do Not Disturb, and OTP code extraction',
					icon: 'notifications',
					order: 30,
					keywords: ['notif', 'dnd', 'alert', 'toast', 'otp']
				}
			],
			groups: [
				{
					id: 'notif-popups',
					page: 'workspace/notifications',
					title: 'Banners & Focus',
					fields: [
						owned.toggle('doNotDisturb', false, {
							label: 'Do Not Disturb',
							description: 'Silence alert banners and toast popups',
							keywords: ['dnd', 'notif', 'toast']
						})
					]
				}
			]
		})
	);

	reg.register(
		defineSettings({
			moduleId: 'a11y',
			pages: [
				{
					id: 'accessibility/vision',
					category: 'accessibility',
					label: 'Vision & Motion',
					description: 'High contrast, reduced motion, and transparency overrides',
					icon: 'visibility',
					order: 10
				}
			],
			groups: [
				{
					id: 'a11y-visual',
					page: 'accessibility/vision',
					title: 'Visual & Motion',
					fields: [
						owned.toggle('highContrast', false, {
							label: 'High Contrast',
							description: 'Maximize contrast across borders and text',
							keywords: ['a11y', 'contrast']
						}),
						owned.toggle('reduceMotion', false, {
							label: 'Reduce Motion',
							description: 'Disable springs and animations across the desktop',
							keywords: ['animation', 'motion']
						})
					]
				}
			]
		})
	);

	return reg;
}

test('1. Pure TypeScript host boundary & zero UI/GTK/module imports', () => {
	const src = fs.readFileSync(path.join(ROOT, 'src/host/settings.ts'), 'utf8');
	const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
	assert.doesNotMatch(codeOnly, /from\s+['"](?:#gtk|#ui|#modules|#sys|gi:\/\/)/);
	assert.doesNotMatch(codeOnly, /\.svelte['"]/);
});

test('2. Improved taxonomy labels, colors, and mental-model ordering preserve existing category IDs', () => {
	const reg = new SettingsRegistry();
	const cats = reg.getCategories();
	assert.deepEqual(
		cats.map((c) => [c.id, c.label, c.color]),
		[
			['look-and-feel', 'Appearance', 'violet'],
			['workspace', 'Desktop & Shell', 'teal'],
			['connectivity', 'Network & Bluetooth', 'blue'],
			['hardware', 'Displays, Audio & Power', 'amber'],
			['security-privacy', 'Privacy & Lock Screen', 'green'],
			['accessibility', 'Accessibility', 'indigo'],
			['system', 'System & Modules', 'slate']
		]
	);
	for (let i = 1; i < cats.length; i++) {
		assert.ok(cats[i - 1].order < cats[i].order, 'categories must be strictly ordered');
	}
	assert.equal(DEFAULT_SETTINGS_CATEGORIES.length, 7);
	assert.ok(DEFAULT_SETTINGS_PAGES.some((p) => p.id === BUILTIN_SETTINGS_PAGE_IDS.theme));
	assert.ok(DEFAULT_SETTINGS_PAGES.some((p) => p.id === BUILTIN_SETTINGS_PAGE_IDS.modules));
	assert.ok(DEFAULT_SETTINGS_PAGES.some((p) => p.id === BUILTIN_SETTINGS_PAGE_IDS.about));
});

test('3. Exact, prefix, substring, position-weighted & multi-term scoring', () => {
	const reg = makeRichRegistry();

	assert.deepEqual(reg.search(''), []);
	assert.deepEqual(reg.search('   '), []);

	// Exact title beats prefix beats substring
	const themeHits = reg.search('Night Light');
	assert.equal(themeHits[0]?.title, 'Night Light');
	assert.equal(themeHits[0]?.pageId, 'hardware/displays');
	assert.equal(themeHits[0]?.approximate, false);

	// Position weight: match at word 0 outranks later word
	const regPos = new SettingsRegistry();
	regPos.register(
		defineSettings({
			moduleId: 'pos',
			groups: [
				{
					id: 'g',
					page: 'workspace/bar',
					title: 'General',
					fields: [
						owned.toggle('a', false, { label: 'Window Border Radius' }),
						owned.toggle('b', false, { label: 'Radius Tuning' })
					]
				}
			]
		})
	);
	const posHits = regPos.search('radius').filter((h) => h.moduleId === 'pos');
	assert.equal(posHits[0]?.title, 'Radius Tuning');
	assert.equal(posHits[1]?.title, 'Window Border Radius');

	// Limit is respected
	assert.equal(reg.search('power', 2).length, 2);

	// Multi-term query combining page context + field title
	const multiHits = reg.search('wifi captive');
	assert.equal(multiHits[0]?.anchorKey, 'wifi.captivePortalUrl');
	assert.equal(multiHits[0]?.requiresRestart, true);
	assert.equal(multiHits[0]?.advanced, true);

	// Hidden fields are never returned
	assert.equal(reg.search('Internal Token').length, 0);

	// Select option labels are searchable
	const hzHits = reg.search('120 Hz Smooth');
	assert.equal(hzHits[0]?.anchorKey, 'displays.refreshHz');
});

test('4. Subsequence fuzzy matching with word-boundary, consecutive, acronym & camelCase bonuses', () => {
	// Text normalization splits camelCase cleanly
	assert.equal(normalizeSearchText('reduceMotionDelay'), 'reduce motion delay');
	assert.equal(normalizeSearchText('HTTPServerURL'), 'http server url');

	// Word-boundary match beats intra-word match
	const boundary = subsequenceScore('rm', 'reduce motion');
	const intra = subsequenceScore('rm', 'performance');
	assert.ok(boundary > intra, `expected word-boundary ${boundary} > intra ${intra}`);

	// Standalone fuzzySearchScore helper works for Launcher reuse
	assert.ok(fuzzySearchScore('btpwr', 'Bluetooth Power') > 0);
	assert.equal(fuzzySearchScore('zzzzq', 'Bluetooth Power'), 0);

	const reg = makeRichRegistry();
	// Subsequence matching: btpwr -> Bluetooth Power, rmotion -> Reduce Motion, nitlit -> Night Light
	const btSubseq = reg.search('btpwr');
	assert.equal(btSubseq[0]?.pageId, 'connectivity/bluetooth');
	assert.equal(btSubseq[0]?.anchorKey, 'bluez.powered');

	const motionSubseq = reg.search('rmotion');
	assert.equal(motionSubseq[0]?.anchorKey, 'a11y.reduceMotion');

	const nlSubseq = reg.search('nitlit');
	assert.equal(nlSubseq[0]?.anchorKey, 'displays.nightLight');

	// Acronym matching: dnd -> Do Not Disturb, hc -> High Contrast
	const dndHits = reg.search('dnd');
	assert.ok(dndHits.some((h) => h.anchorKey === 'notifications.doNotDisturb'));

	// Space-insensitive compact match: darkmode -> Dark / Light Mode, wifi -> Wi-Fi
	const dmHits = reg.search('darkmode');
	assert.equal(dmHits[0]?.pageId, 'look-and-feel/theme');
	assert.equal(dmHits[0]?.anchorKey, 'color-mode');

	const wifiHits = reg.search('wifi');
	assert.equal(wifiHits[0]?.pageId, 'connectivity/wifi');
});

test('5. Damerau-Levenshtein typo tolerance (<=1 for 4-6 chars, <=2 for >=7 chars)', () => {
	assert.equal(damerauLevenshtein('theme', 'theem'), 1); // transposition = 1
	assert.equal(damerauLevenshtein('blur', 'bluer'), 1);
	assert.equal(damerauLevenshtein('bluetooth', 'blutoth'), 2);
	assert.equal(damerauLevenshtein('abcdef', 'zzzzzz', 2), 3); // early-exit cutoff

	assert.equal(maxTypoDistance(3), 0);
	assert.equal(maxTypoDistance(4), 1);
	assert.equal(maxTypoDistance(6), 1);
	assert.equal(maxTypoDistance(7), 2);

	const reg = makeRichRegistry();

	// 4-6 char terms tolerate distance <= 1
	assert.ok(reg.search('theem').some((h) => h.pageId === 'look-and-feel/theme'));
	assert.ok(reg.search('bluer').some((h) => h.anchorKey === 'surface-finish'));
	assert.ok(reg.search('curor').some((h) => h.anchorKey === 'icons-cursors'));
	// 4-6 char term with distance 2 must NOT match as a typo
	assert.equal(reg.search('thxxe').length, 0);

	// >=7 char terms tolerate distance <= 2
	const btTypo = reg.search('blutoth');
	assert.equal(btTypo[0]?.pageId, 'connectivity/bluetooth');
	assert.equal(btTypo[0]?.approximate, true);

	const brightTypo = reg.search('brigtness');
	assert.ok(brightTypo.some((h) => h.pageId === 'hardware/displays'));

	const notifTypo = reg.search('notifiction');
	assert.ok(notifTypo.some((h) => h.pageId === 'workspace/notifications'));

	const wallTypo = reg.search('wallpaer');
	assert.ok(wallTypo.some((h) => h.pageId === 'look-and-feel/wallpaper'));
});

test('6. Built-in desktop synonym expansion finds pages & fields across all key concepts', () => {
	assert.ok(SETTINGS_SYNONYM_GROUPS.network.includes('ssid'));
	assert.ok(expandSearchSynonyms('wifi').includes('wireless'));
	assert.ok(expandSearchSynonyms('nightlight').includes('night light'));

	const reg = makeRichRegistry();

	const checks = [
		['wireless', 'connectivity/wifi'],
		['internet', 'connectivity/wifi'],
		['ssid', 'connectivity/wifi'],
		['pair', 'connectivity/bluetooth'],
		['bt', 'connectivity/bluetooth'],
		['pipewire', 'hardware/sound'],
		['mic', 'hardware/sound'],
		['speaker', 'hardware/sound'],
		['monitor', 'hardware/displays'],
		['hz', 'hardware/displays'],
		['dpi', 'hardware/displays'],
		['nightlight', 'hardware/displays'],
		['suspend', 'hardware/power'],
		['battery', 'hardware/power'],
		['backdrop', 'look-and-feel/wallpaper'],
		['taskbar', 'workspace/dock'],
		['panel', 'workspace/bar'],
		['otp', 'workspace/notifications'],
		['toast', 'workspace/notifications'],
		['a11y', 'accessibility/vision'],
		['contrast', 'accessibility/vision'],
		['animation', 'accessibility/vision']
	];
	for (const [query, expectedPage] of checks) {
		const hits = reg.search(query);
		assert.ok(
			hits.some((h) => h.pageId === expectedPage),
			`expected query "${query}" to surface "${expectedPage}", got [${hits.map((h) => h.pageId).join(', ')}]`
		);
	}

	// Direct title hit must outrank pure synonym hit
	const directSound = reg.search('Sound');
	assert.equal(directSound[0]?.pageId, 'hardware/sound');
	assert.equal(directSound[0]?.approximate, false);
});

test('7. Page keywords, advanced ranking, and alsoIn mirroring without duplicate search hits', () => {
	const reg = makeRichRegistry();

	// Page keywords boost findability
	const regKw = new SettingsRegistry();
	regKw.register(
		defineSettings({
			moduleId: 'custom',
			pages: [
				{
					id: 'workspace/tiling',
					category: 'workspace',
					label: 'Window Layout',
					description: 'Manage workspace columns',
					icon: 'grid_view',
					order: 40,
					keywords: ['niri', 'scrolling', 'overview']
				}
			],
			groups: [
				{
					id: 'g1',
					page: 'workspace/tiling',
					title: 'Columns',
					fields: [
						owned.toggle('centerFocused', false, { label: 'Center Focused Column' }),
						owned.toggle('centerFocusedAdv', false, { label: 'Center Focused Margin', advanced: true })
					]
				}
			]
		})
	);
	const kwHits = regKw.search('scrolling');
	assert.equal(kwHits[0]?.pageId, 'workspace/tiling');
	assert.equal(kwHits[0]?.kind, 'page');

	// Non-advanced ranks ahead of advanced on equal match
	const advHits = regKw.search('center focused');
	assert.equal(advHits[0]?.title, 'Center Focused Column');
	assert.equal(advHits[1]?.title, 'Center Focused Margin');
	assert.equal(advHits[1]?.advanced, true);

	// alsoIn creates mirrored group on target page without duplicating search hits
	const resolved = reg.getResolvedPages();
	const privacyPage = resolved.find((rp) => rp.page.id === 'security-privacy/privacy');
	assert.ok(privacyPage?.groups.some((g) => g.mirroredFrom === 'hardware/sound'));

	const camHits = reg.search('Camera & Mic Privacy Indicator');
	assert.equal(camHits.filter((h) => h.anchorKey === 'audio.cameraPrivacy').length, 1);
	assert.equal(camHits[0]?.pageId, 'hardware/sound');
});

test('8. getRelatedPages() combines explicit relatedPages, reverse links, alsoIn mirrors, and semantic pairs', () => {
	const reg = makeRichRegistry();

	// 1. Built-in explicit relatedPages: system/modules <-> system/about
	const modulesRel = reg.getRelatedPages('system/modules');
	assert.equal(modulesRel[0]?.page.id, 'system/about');

	// 2. Explicit relatedPages + semantic match: workspace/bar -> workspace/dock (semantic 'panel')
	//    and look-and-feel/theme (semantic ['panel', 'theme'])
	const barRel = reg.getRelatedPages('workspace/bar');
	assert.ok(barRel.some((rp) => rp.page.id === 'workspace/dock'));
	assert.ok(!barRel.some((rp) => rp.page.id === 'workspace/bar'), 'never includes self');
	assert.ok(!barRel.some((rp) => rp.page.id === 'workspace/launcher'), 'unregistered explicit targets are filtered out');

	// 3. Bidirectional alsoIn mirroring: hardware/sound <-> security-privacy/privacy
	const soundRel = reg.getRelatedPages('hardware/sound');
	assert.ok(soundRel.some((rp) => rp.page.id === 'security-privacy/privacy'));
	assert.ok(soundRel.some((rp) => rp.page.id === 'connectivity/bluetooth'), 'Bluetooth <-> Sound semantic pair');

	const privacyRel = reg.getRelatedPages('security-privacy/privacy');
	assert.ok(privacyRel.some((rp) => rp.page.id === 'hardware/sound'));

	// 4. Smart semantic pairs across & within categories
	const wpRel = reg.getRelatedPages('look-and-feel/wallpaper');
	assert.ok(wpRel.some((rp) => rp.page.id === 'look-and-feel/theme'), 'Wallpaper <-> Theme');

	const dispRel = reg.getRelatedPages('hardware/displays');
	assert.ok(dispRel.some((rp) => rp.page.id === 'hardware/power'), 'Displays <-> Power');
	assert.ok(dispRel.some((rp) => rp.page.id === 'accessibility/vision'), 'Displays <-> Accessibility');

	const lockRel = reg.getRelatedPages('security-privacy/screen-security');
	assert.ok(lockRel.some((rp) => rp.page.id === 'hardware/power'), 'Lock Screen <-> Power');
	assert.ok(!lockRel.some((rp) => rp.page.id === 'hardware/displays'), 'Lock Screen must not falsely trigger Display on "Screen"');

	const themeRel = reg.getRelatedPages('look-and-feel/theme');
	assert.equal(themeRel[0]?.page.id, 'accessibility/vision', 'explicit relatedPages ranks highest');
	assert.ok(themeRel.some((rp) => rp.page.id === 'look-and-feel/wallpaper'));

	// Respects limit
	assert.equal(reg.getRelatedPages('look-and-feel/theme', 2).length, 2);
});

test('9. Built-in Theme Studio & System pages are searchable with zero UI imports and dedupe pane overrides', () => {
	// Empty registry still indexes built-in pages (look-and-feel/theme, look-and-feel/layers, system/modules, system/about)
	const emptyReg = new SettingsRegistry();
	assert.equal(emptyReg.getResolvedPages().length, 0, 'getResolvedPages stays empty when no module is registered');
	assert.equal(emptyReg.getNavigablePages().length, 4);

	const builtinQueries = [
		['glass', 'look-and-feel/theme', 'theme-preset'],
		['paper', 'look-and-feel/theme', 'theme-preset'],
		['ink', 'look-and-feel/theme', 'theme-preset'],
		['slate', 'look-and-feel/theme', 'theme-preset'],
		['dark mode', 'look-and-feel/theme', 'color-mode'],
		['accent color', 'look-and-feel/theme', 'accent-color'],
		['blur', 'look-and-feel/theme', 'surface-finish'],
		['opacity', 'look-and-feel/theme', 'surface-finish'],
		['radius', 'look-and-feel/theme', 'geometry-controls'],
		['fonts', 'look-and-feel/theme', 'typography'],
		['cursor theme', 'look-and-feel/theme', 'icons-cursors'],
		['popup animation', 'look-and-feel/theme', 'popup-animation'],
		['profiles', 'system/modules', 'profiles'],
		['modules', 'system/modules', 'modules'],
		['diagnostics', 'system/about', 'diagnostics'],
		['hardware info', 'system/about', 'about-device']
	];
	for (const [query, expectedPage, expectedAnchor] of builtinQueries) {
		const hits = emptyReg.search(query);
		assert.ok(
			hits.some((h) => h.pageId === expectedPage && h.anchorKey === expectedAnchor),
			`expected "${query}" -> ${expectedPage}#${expectedAnchor}, got ${JSON.stringify(hits.slice(0, 3))}`
		);
	}
	assert.ok(Object.keys(BUILTIN_SETTINGS_SEARCH_ENTRIES).includes('look-and-feel/theme'));

	// Registering host's theme-search-index pane merges by entry ID without duplicating search hits
	// AND preserves DEFAULT_SETTINGS_PAGES keywords/relatedPages when the page def omits them
	emptyReg.register(
		defineSettings({
			moduleId: 'theme',
			page: 'look-and-feel/theme',
			pages: [
				{
					id: 'look-and-feel/theme',
					category: 'look-and-feel',
					label: 'Theme & Style',
					description: 'Theme presets, surface material, typography, icons, and motion',
					icon: 'palette',
					order: 10
				}
			],
			panes: [
				{
					id: 'theme-search-index',
					page: 'look-and-feel/theme',
					title: 'Theme & Style',
					order: 1,
					searchEntries: [
						{
							id: 'theme-preset',
							title: 'Theme Preset & Color Mode',
							description: 'Switch presets',
							keywords: ['obsidian']
						}
					],
					load: () => Promise.resolve({ default: () => null })
				}
			]
		})
	);

	const mergedPresetHits = emptyReg.search('glass');
	assert.equal(
		mergedPresetHits.filter((h) => h.pageId === 'look-and-feel/theme' && h.anchorKey === 'theme-preset').length,
		1,
		'pane searchEntries must merge with built-in entries without duplicates'
	);
	assert.ok(emptyReg.search('obsidian').some((h) => h.anchorKey === 'theme-preset'));
	const mergedThemePage = emptyReg.getPagesMap().get('look-and-feel/theme');
	assert.ok(mergedThemePage?.keywords?.includes('theme studio'));
	assert.ok(mergedThemePage?.relatedPages?.includes('accessibility/vision'));
});
