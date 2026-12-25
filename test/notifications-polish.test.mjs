import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadFromCode(contents, label, plugins = []) {
	const result = await esbuild.build({
		stdin: {
			contents,
			resolveDir: root,
			loader: 'ts'
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		banner: {
			js: 'const $state = Object.assign((v) => v, { raw: (v) => v });'
		},
		plugins
	});
	const tmpFile = path.join(os.tmpdir(), `${label}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`);
	fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf8');
	try {
		return await import(pathToFileURL(tmpFile).href);
	} finally {
		fs.unlinkSync(tmpFile);
	}
}

const notifStateStubPlugin = {
	name: 'stub-notif-state-imports',
	setup(build) {
		build.onResolve({ filter: /^#sys\/desktop$/ }, () => ({ path: 'sys-desktop', namespace: 'stub' }));
		build.onResolve({ filter: /^#sys\/fs$/ }, () => ({ path: 'sys-fs', namespace: 'stub' }));
		build.onResolve({ filter: /^#ui$/ }, () => ({ path: 'ui', namespace: 'stub' }));
		build.onLoad({ filter: /.*/, namespace: 'stub' }, (args) => {
			if (args.path === 'sys-desktop') {
				return { contents: 'export const icons = { exists: () => false };', loader: 'js' };
			}
			if (args.path === 'sys-fs') {
				return { contents: 'export function existsSync() { return false; }', loader: 'js' };
			}
			return {
				contents: 'export function getSharedWmBusClient() { return null; }',
				loader: 'js'
			};
		});
	}
};

const notifState = await loadFromCode(
	`export { groupNotifications, splitNotificationDayBuckets, normAppKey } from './src/modules/notifications/state.svelte.ts';`,
	'notif-state',
	[notifStateStubPlugin]
);

const childTransform = await loadFromCode(
	`
		export { setWidgetChildOffset, clearWidgetChildOffset } from './src/gtk/motion/child-transform.ts';
		export { registerGINamespace, resetGINamespaces } from './src/gtk/runtime/gi.ts';
	`,
	'child-transform'
);

function makeEntry(overrides) {
	return {
		id: overrides.id ?? '1',
		appName: overrides.appName ?? 'Mail',
		appIcon: '',
		desktopEntry: overrides.desktopEntry ?? '',
		summary: overrides.summary ?? 'Hello',
		body: overrides.body ?? '',
		timestampMs: overrides.timestampMs ?? Date.now(),
		urgency: overrides.urgency ?? 1,
		actions: overrides.actions ?? [],
		supportsReply: false,
		replyLabel: '',
		category: '',
		...(overrides.extra ?? {})
	};
}

test('groupNotifications groups by normalized app key, preserves order, and tracks hasCritical', () => {
	const items = [
		makeEntry({ id: 'a', appName: '  Slack ', timestampMs: 300, urgency: 1 }),
		makeEntry({ id: 'b', appName: 'Mail', timestampMs: 250, urgency: 1 }),
		makeEntry({ id: 'c', appName: 'slack', timestampMs: 200, urgency: 2 }),
		makeEntry({ id: 'd', appName: '', desktopEntry: '', timestampMs: 100, urgency: 0 })
	];
	const groups = notifState.groupNotifications(items);
	assert.equal(groups.length, 3);
	assert.deepEqual(
		groups.map((g) => g.key),
		['slack', 'mail', 'system']
	);
	assert.equal(groups[0].count, 2);
	assert.equal(groups[0].latest.id, 'a');
	assert.equal(groups[0].hasCritical, true);
	assert.equal(groups[1].count, 1);
	assert.equal(groups[1].hasCritical, false);
	assert.equal(groups[2].appName, 'System');
	assert.equal(groups[2].hasCritical, false);
});

test('splitNotificationDayBuckets handles empty, all-today, mixed, and all-earlier groups', () => {
	const now = new Date(2026, 11, 21, 14, 30, 0, 0).getTime();
	const todayMorning = new Date(2026, 11, 21, 8, 0, 0, 0).getTime();
	const startOfToday = new Date(2026, 11, 21, 0, 0, 0, 0).getTime();
	const yesterday = startOfToday - 60_000;

	assert.deepEqual(notifState.splitNotificationDayBuckets([], now), []);

	const todayGroups = notifState.groupNotifications([
		makeEntry({ id: 't1', appName: 'Slack', timestampMs: todayMorning }),
		makeEntry({ id: 't2', appName: 'Mail', timestampMs: startOfToday })
	]);
	const allToday = notifState.splitNotificationDayBuckets(todayGroups, now);
	assert.equal(allToday.length, 1);
	assert.equal(allToday[0].id, 'today');
	assert.equal(allToday[0].label, '');
	assert.equal(allToday[0].groups.length, 2);

	const earlierGroups = notifState.groupNotifications([
		makeEntry({ id: 'e1', appName: 'GitHub', timestampMs: yesterday })
	]);
	const mixed = notifState.splitNotificationDayBuckets([...todayGroups, ...earlierGroups], now);
	assert.equal(mixed.length, 2);
	assert.equal(mixed[0].id, 'today');
	assert.equal(mixed[0].label, 'Today');
	assert.equal(mixed[0].groups.length, 2);
	assert.equal(mixed[1].id, 'earlier');
	assert.equal(mixed[1].label, 'Earlier');
	assert.equal(mixed[1].groups.length, 1);

	const allEarlier = notifState.splitNotificationDayBuckets(earlierGroups, now);
	assert.equal(allEarlier.length, 1);
	assert.equal(allEarlier[0].id, 'earlier');
	assert.equal(allEarlier[0].label, 'Earlier');
	assert.equal(allEarlier[0].groups.length, 1);
});

test('setWidgetChildOffset sums named GPU channels and restores original layout manager when empty', () => {
	const allocations = [];
	class FakeBoxLayout {
		constructor(opts = {}) {
			this.opts = opts;
			this.layoutChanges = 0;
		}
		get_orientation() { return 1; }
		get_spacing() { return 8; }
		get_homogeneous() { return false; }
		get_baseline_position() { return 0; }
		get_baseline_child() { return -1; }
		set_baseline_child() {}
		layout_changed() { this.layoutChanges += 1; }
		vfunc_allocate() {}
	}
	class FakeTransform {
		constructor() { this.points = []; }
		translate(pt) {
			this.points.push(pt);
			return this;
		}
	}
	class FakePoint {
		constructor({ x, y }) {
			this.x = x;
			this.y = y;
		}
	}

	childTransform.resetGINamespaces();
	childTransform.registerGINamespace('Gtk', {
		BoxLayout: FakeBoxLayout,
		BinLayout: class FakeBinLayout {},
		LayoutManager: class FakeLayoutManager {},
		TextDirection: { RTL: 1 },
		SizeRequestMode: { CONSTANT_SIZE: 0 }
	});
	childTransform.registerGINamespace('GObject', {
		registerClass(_meta, cls) { return cls; }
	});
	childTransform.registerGINamespace('Gsk', { Transform: FakeTransform });
	childTransform.registerGINamespace('Graphene', { Point: FakePoint });

	const origLayout = new FakeBoxLayout();
	let activeLayout = origLayout;
	const parent = {
		get_layout_manager: () => activeLayout,
		set_layout_manager: (l) => { activeLayout = l; },
		queue_allocate: () => {}
	};
	const child = {
		get_parent: () => parent,
		should_layout: () => true,
		compute_bounds: () => [true, { origin: { x: 10, y: 20 }, size: { width: 300, height: 80 } }],
		get_direction: () => 0,
		get_margin_start: () => 0,
		get_margin_end: () => 0,
		get_margin_top: () => 0,
		get_margin_bottom: () => 0,
		allocate: (w, h, baseline, transform) => {
			allocations.push({ w, h, baseline, pt: transform.points[0] });
		}
	};

	childTransform.setWidgetChildOffset(child, 'mount', 34, -4);
	assert.notEqual(activeLayout, origLayout);
	childTransform.setWidgetChildOffset(child, 'swipe', -10, 0);
	activeLayout.vfunc_allocate(parent, 400, 300, -1);
	assert.equal(allocations.length, 1);
	assert.equal(allocations[0].pt.x, 10 + 34 - 10);
	assert.equal(allocations[0].pt.y, 20 - 4);

	childTransform.clearWidgetChildOffset(child, 'mount');
	assert.notEqual(activeLayout, origLayout);
	activeLayout.vfunc_allocate(parent, 400, 300, -1);
	assert.equal(allocations[1].pt.x, 10 - 10);
	assert.equal(allocations[1].pt.y, 20);

	childTransform.clearWidgetChildOffset(child, 'swipe');
	assert.equal(activeLayout, origLayout);

	// Safely no-op when parent has no Gtk.LayoutManager (e.g. Gtk.Revealer)
	const noLayoutParent = {
		get_layout_manager: () => null,
		set_layout_manager: () => {
			throw new Error('must not replace null layout manager');
		}
	};
	const orphanChild = { get_parent: () => noLayoutParent };
	assert.doesNotThrow(() => childTransform.setWidgetChildOffset(orphanChild, 'swipe', 42, 0));

	childTransform.resetGINamespaces();
});

test('daemon provider, overlay, panel, and corner-deck polish contracts hold', () => {
	const daemon = fs.readFileSync(
		path.join(root, 'src/modules/notifications/daemon-provider.svelte.ts'),
		'utf8'
	);
	const notifIndex = fs.readFileSync(
		path.join(root, 'src/modules/notifications/index.ts'),
		'utf8'
	);
	const overlay = fs.readFileSync(
		path.join(root, 'src/modules/notifications/NotificationsOverlay.svelte'),
		'utf8'
	);
	const panel = fs.readFileSync(
		path.join(root, 'src/modules/notifications/NotificationsPanel.svelte'),
		'utf8'
	);
	const card = fs.readFileSync(
		path.join(root, 'src/modules/notifications/NotificationCard.svelte'),
		'utf8'
	);
	const notifCss = fs.readFileSync(
		path.join(root, 'src/modules/notifications/style.css'),
		'utf8'
	);
	const cdeck = fs.readFileSync(
		path.join(root, 'src/modules/panels/PanelStrip.svelte'),
		'utf8'
	);
	const gestures = fs.readFileSync(path.join(root, 'src/gtk/gestures/index.ts'), 'utf8');

	assert.match(daemon, /if \(key === 'default'\)\s*\{\s*hasDefaultAction = true;\s*if \(!label\) continue;/);
	assert.match(daemon, /hasDefaultAction\s*\?\s*\{\s*hasDefaultAction:\s*true\s*\}/);
	assert.match(notifIndex, /ctx\.on\('notifications:register-controller'/);
	assert.match(overlay, /<gsk-canvas/);
	assert.doesNotMatch(overlay, /<drawingarea/);
	assert.match(overlay, /setGskSnapshotFunc/);
	assert.match(overlay, /<NotificationCard\b/);
	assert.match(panel, /<NotificationCard\b/);
	assert.match(card, /markup=\{bodyMarkup\}/);
	assert.match(card, /np-pin-btn/);
	assert.match(card, /np-critical-rail/);
	assert.match(card, /np-otp-code/);
	assert.match(card, /notif-unread-dot/);
	assert.match(overlay, /animateWidgetExit/);
	assert.match(panel, /splitNotificationDayBuckets/);
	assert.match(panel, /notif-search-box/);
	assert.match(panel, /notif-filter-chip/);
	assert.match(card, /clickGesture\([\s\S]*?button:\s*2/);
	assert.match(panel, /menuItems=\{\(\) => buildItemMenu\(item\)\}/);
	assert.match(panel, /animateWidgetExit/);
	assert.match(panel, /tailLimits/);
	assert.doesNotMatch(panel, /onpointerdowncapture/);
	// Ensure Gtk.Revealer (null layout manager) never directly wraps swipable/animated containers
	assert.doesNotMatch(overlay, /<revealer[^>]*>\s*<box[^>]*np-group-slot/);
	assert.doesNotMatch(overlay, /<revealer[^>]*>\s*<box[^>]*np-tail-slot/);
	assert.doesNotMatch(panel, /<revealer[^>]*>\s*<box[^>]*notif-group-wrap/);
	assert.doesNotMatch(panel, /<revealer[^>]*>\s*\{@render historyCard/);
	// Avoid resting GSK transform layer on every notification group during scroll
	assert.doesNotMatch(notifCss, /\.notif-group-wrap[^{]*\{[^}]*transform:\s*scale\(1\)/);
	assert.match(cdeck, /notifications:register-controller/);
	assert.match(panel, /markRead\?\.\(\)/);
	assert.match(gestures, /from '\.\.\/motion\/child-transform\.js'/);
	assert.doesNotMatch(overlay, /#gtk|\bgetGI\b/);
	assert.doesNotMatch(panel, /#gtk|\bgetGI\b/);
	assert.doesNotMatch(cdeck, /#gtk|\bgetGI\b/);
});
