import assert from 'node:assert/strict';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

import { createBoundedCache } from '../src/sys/bounded-cache.ts';
import { createSearchIndex, scoreTextMatch } from '../src/sys/search.ts';
import { WM_ACTION_EVENTS, findMissingWmActions } from '../src/ui/lib/action-pipe.ts';
import { createListNav } from '../src/ui/lib/list-nav.ts';
import { resolvePlacement } from '../src/ui/lib/placement.ts';
import { createPresence } from '../src/ui/lib/presence.svelte.ts';
import { createProviderLifecycle } from '../src/ui/lib/provider-lifecycle.ts';
import { createScopeMap } from '../src/ui/lib/scope-map.svelte.ts';
import {
	SURFACE_FAMILY_KINDS,
	filterBySurface,
	hasSurface,
	resolveSurfaceKind,
	resolveSurfaceLoader
} from '../src/ui/lib/surface-families.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const dismissBuilt = await esbuild.build({
	entryPoints: [path.join(root, 'src/ui/lib/dismiss-policy.ts')],
	bundle: true,
	format: 'esm',
	platform: 'node',
	write: false,
	plugins: [
		{
			name: 'stub-gtk',
			setup(build) {
				build.onResolve({ filter: /^#gtk$/ }, () => ({ path: '#gtk', namespace: 'stub-gtk' }));
				build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
					resolveDir: root,
					contents: `export { SignalScope } from './src/gtk/runtime/signal-scope.ts';`,
					loader: 'js'
				}));
			}
		}
	]
});
const { createDismissPolicy, dismissTopmostSurface, getDismissStackDepth } = await import(
	`data:text/javascript;base64,${Buffer.from(dismissBuilt.outputFiles[0].text).toString('base64')}`
);

test('BoundedCache enforces LRU, byte cap, TTL expiration, and onEvict', () => {
	let clock = 1000;
	const evicted = [];
	const cache = createBoundedCache({
		maxEntries: 2,
		maxBytes: 10,
		ttlMs: 500,
		sizeOf: (v) => v.length,
		now: () => clock,
		onEvict: (_v, k, reason) => evicted.push(`${k}:${reason}`)
	});

	cache.set('a', '1234');
	cache.set('b', '5678');
	assert.equal(cache.get('a'), '1234'); // promotes 'a'
	cache.set('c', '90'); // evicts 'b' (LRU)
	assert.equal(cache.has('b'), false);
	assert.equal(cache.has('a'), true);
	assert.equal(cache.has('c'), true);
	assert.deepEqual(evicted, ['b:lru']);

	clock = 1600; // past TTL
	assert.equal(cache.get('a'), undefined);
	assert.equal(cache.prune(), 1);
	assert.equal(cache.size, 0);
	assert.equal(cache.bytes, 0);
});

test('Search index pre-normalizes and ranks exact > prefix > substring > subsequence', () => {
	assert.ok(scoreTextMatch('dock', 'dock') > scoreTextMatch('dock', 'dock-settings'));
	assert.ok(scoreTextMatch('dock', 'dock-settings') > scoreTextMatch('dock', 'my dock app'));
	assert.ok(scoreTextMatch('dck', 'dock') > 0);
	assert.equal(scoreTextMatch('xyz', 'dock'), 0);

	const idx = createSearchIndex(
		[
			{ name: 'My Dock App', desc: 'launcher' },
			{ name: 'Dock', desc: 'bottom dock' },
			{ name: 'Dock Settings', desc: 'config' }
		],
		(i) => [i.name, i.desc]
	);
	assert.equal(idx.search('dock')[0].name, 'Dock');
	assert.equal(idx.search('DOCK', 2).length, 2);
});

test('ProviderLifecycle tracks disposers, invalidates stale epochs, and cancels retry on stop', async () => {
	const life = createProviderLifecycle();
	const events = [];
	assert.equal(life.start(), true);
	assert.equal(life.start(), false);

	const ep = life.epoch;
	life.track(() => events.push('a'));
	life.track(() => events.push('b'));
	assert.equal(life.isCurrent(ep), true);

	let attempts = 0;
	const retryPromise = life.retry(
		async () => {
			attempts += 1;
			throw new Error('offline');
		},
		{ baseMs: 1000, maxAttempts: 5 }
	);

	await new Promise((r) => setTimeout(r, 10));
	life.stop();
	const res = await retryPromise;
	assert.equal(res, undefined);
	assert.equal(attempts, 1);
	assert.equal(life.isCurrent(ep), false);
	assert.deepEqual(events, ['b', 'a']);
});

test('ScopeMap creates entries lazily and auto-disposes removed keys', () => {
	const disposed = [];
	const map = createScopeMap((key, scope) => {
		scope.track(() => disposed.push(key));
		return { key };
	});

	map.sync(['DP-1', 'eDP-1']);
	assert.equal(map.size, 2);
	map.sync(['eDP-1']);
	assert.equal(map.size, 1);
	assert.deepEqual(disposed, ['DP-1']);

	map.dispose();
	assert.equal(map.size, 0);
	assert.deepEqual(disposed, ['DP-1', 'eDP-1']);
});

test('ListNav handles wrap, clamping, Home/End, Enter, and Escape', () => {
	let idx = 0;
	let committed = -1;
	let cancelled = false;
	const items = ['a', 'b', 'c'];

	const nav = createListNav({
		getCount: () => items.length,
		getIndex: () => idx,
		setIndex: (n) => {
			idx = n;
		},
		wrap: true,
		onCommit: (n) => {
			committed = n;
		},
		onCancel: () => {
			cancelled = true;
		}
	});

	assert.equal(nav.handleKey({ key: 'ArrowUp' }), true);
	assert.equal(idx, 2); // wrapped
	assert.equal(nav.handleKey({ key: 'ArrowDown' }), true);
	assert.equal(idx, 0); // wrapped back
	assert.equal(nav.handleKey({ key: 'End' }), true);
	assert.equal(idx, 2);
	assert.equal(nav.handleKey({ key: 'Enter' }), true);
	assert.equal(committed, 2);
	assert.equal(nav.handleKey({ key: 'Escape' }), true);
	assert.equal(cancelled, true);
});

test('ActionPipe detects missing WM action handlers cleanly', () => {
	const complete = Object.fromEntries(Object.keys(WM_ACTION_EVENTS).map((k) => [k, () => {}]));
	assert.deepEqual(findMissingWmActions(complete), []);
	delete complete.minimizeWindow;
	assert.deepEqual(findMissingWmActions(complete), ['minimizeWindow']);
});

test('wm-bus.svelte.ts and compositor-base.ts cover every WM_ACTION_EVENTS entry', async () => {
	const fs = await import('node:fs');
	const path = await import('node:path');
	const root = path.resolve(import.meta.dirname, '..');
	const wmBusSrc = fs.readFileSync(path.join(root, 'src/ui/lib/wm-bus.svelte.ts'), 'utf8');
	const compBaseSrc = fs.readFileSync(path.join(root, 'src/ui/lib/compositor-base.ts'), 'utf8');
	for (const [key, eventName] of Object.entries(WM_ACTION_EVENTS)) {
		assert.ok(wmBusSrc.includes(key), `wm-bus.svelte.ts missing action method "${key}"`);
		assert.ok(wmBusSrc.includes(eventName), `wm-bus.svelte.ts missing event "${eventName}"`);
		assert.ok(compBaseSrc.includes(eventName), `compositor-base.ts missing bridge listener "${eventName}"`);
	}
});

test('Presence reverses mid-flight preserving live value and velocity', () => {
	const p = createPresence({ response: 0.25, damping: 0.95 });
	assert.equal(p.phase, 'hidden');
	assert.equal(p.mounted, false);

	p.open();
	assert.equal(p.phase, 'entering');
	assert.equal(p.mounted, true);

	for (let i = 0; i < 6; i++) p.step(1 / 120);
	const midValue = p.value;
	const midVel = p.velocity;
	assert.ok(midValue > 0 && midValue < 1);
	assert.ok(midVel > 0);

	// Reverse mid-flight: must NOT jump to 1 or zero velocity!
	p.close();
	assert.equal(p.phase, 'exiting');
	assert.equal(p.value, midValue);
	assert.equal(p.velocity, midVel);

	// Advance until settled back to hidden
	for (let i = 0; i < 120 && !p.settled; i++) p.step(1 / 120);
	assert.equal(p.phase, 'hidden');
	assert.equal(p.value, 0);
	assert.equal(p.mounted, false);
});

test('Presence honors reducedMotion immediately', () => {
	const p = createPresence({ reducedMotion: () => true });
	p.open();
	assert.equal(p.phase, 'open');
	assert.equal(p.value, 1);
	p.close();
	assert.equal(p.phase, 'hidden');
	assert.equal(p.value, 0);
});

test('Placement flips, clamps to avoidInsets, snaps to pixel scale, and mirrors for RTL', () => {
	const res = resolvePlacement({
		anchor: { x: 100, y: 1000, width: 48, height: 48 },
		size: { width: 200, height: 120 },
		viewport: { x: 0, y: 0, width: 1280, height: 1080 },
		side: 'bottom',
		gap: 8,
		clampMargin: 8,
		avoidInsets: { bottom: 20 },
		scale: 2
	});
	assert.equal(res.flipped, true);
	assert.equal(res.side, 'top');
	assert.ok(res.y < 1000);
	assert.ok(res.x >= 8);

	const ltr = resolvePlacement({
		anchor: { x: 500, y: 100, width: 40, height: 40 },
		size: { width: 160, height: 80 },
		viewport: { x: 0, y: 0, width: 1280, height: 720 },
		side: 'end',
		rtl: false
	});
	const rtl = resolvePlacement({
		anchor: { x: 500, y: 100, width: 40, height: 40 },
		size: { width: 160, height: 80 },
		viewport: { x: 0, y: 0, width: 1280, height: 720 },
		side: 'end',
		rtl: true
	});
	assert.equal(ltr.physicalSide, 'right');
	assert.equal(rtl.physicalSide, 'left');
	assert.ok(ltr.x > 500);
	assert.ok(rtl.x < 500);
});

test('DismissPolicy enforces topmost-only Escape and sibling mutual exclusion', () => {
	const events = [];
	const a = createDismissPolicy({ id: 'a', groupId: 'pop', onDismiss: (r) => events.push(`a:${r}`) });
	const b = createDismissPolicy({ id: 'b', groupId: 'pop', onDismiss: (r) => events.push(`b:${r}`) });
	const c = createDismissPolicy({ id: 'c', onDismiss: (r) => events.push(`c:${r}`) });

	a.activate();
	b.activate(); // closes 'a' via group mutual exclusion
	assert.equal(a.active, false);
	assert.equal(b.active, true);
	assert.deepEqual(events, ['a:group']);

	c.activate(); // nested on top
	assert.equal(getDismissStackDepth(), 2);
	assert.equal(dismissTopmostSurface(), true);
	assert.equal(c.active, false);
	assert.equal(b.active, true);
	assert.deepEqual(events, ['a:group', 'c:escape']);

	b.dispose();
	assert.equal(getDismissStackDepth(), 0);
});

test('Surface families resolve aliases, prefer the first kind, and ignore non-functions', () => {
	const pillLoader = () => 'pill';
	const inlineLoader = () => 'inline';
	const panelLoader = () => 'panel';
	const detailLoader = () => 'detail';
	const tileLoader = () => 'tile';

	// strip: inline wins over pill; pill alone still resolves
	assert.equal(resolveSurfaceLoader({ surfaces: { inline: inlineLoader, pill: pillLoader } }, 'strip'), inlineLoader);
	assert.equal(resolveSurfaceLoader({ surfaces: { pill: pillLoader } }, 'strip'), pillLoader);
	assert.equal(resolveSurfaceKind({ surfaces: { inline: inlineLoader } }, 'strip'), 'inline');

	// detail: detail wins over panel
	assert.equal(resolveSurfaceLoader({ surfaces: { detail: detailLoader, panel: panelLoader } }, 'detail'), detailLoader);
	assert.equal(resolveSurfaceLoader({ surfaces: { panel: panelLoader } }, 'detail'), panelLoader);

	// card: tile alias
	assert.equal(resolveSurfaceLoader({ surfaces: { tile: tileLoader } }, 'card'), tileLoader);

	// families do not leak into each other
	assert.equal(hasSurface({ surfaces: { pill: pillLoader } }, 'detail'), false);
	assert.equal(hasSurface({ surfaces: { panel: panelLoader } }, 'strip'), false);

	// defensive: null / missing / non-function values are "no surface"
	assert.equal(resolveSurfaceLoader(null, 'detail'), undefined);
	assert.equal(resolveSurfaceLoader({}, 'detail'), undefined);
	assert.equal(resolveSurfaceLoader({ surfaces: { detail: 'nope' } }, 'detail'), undefined);

	// filterBySurface preserves order
	const mods = [
		{ id: 'a', surfaces: { tile: tileLoader } },
		{ id: 'b', surfaces: { pill: pillLoader } },
		{ id: 'c', surfaces: { card: tileLoader } }
	];
	assert.deepEqual(filterBySurface(mods, 'card').map((m) => m.id), ['a', 'c']);

	// every family declares at least one kind
	for (const kinds of Object.values(SURFACE_FAMILY_KINDS)) assert.ok(kinds.length > 0);
});

test('no host re-implements surface alias pairs by hand', async () => {
	const fs = await import('node:fs');
	const path = await import('node:path');
	const root = path.resolve(import.meta.dirname, '..', 'src');
	const offenders = [];
	const walk = (dir) => {
		for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, e.name);
			if (e.isDirectory()) walk(full);
			else if (/\.(ts|svelte)$/.test(e.name)) {
				if (full.endsWith('surface-families.ts') || full.endsWith('host/types.ts')) continue;
				const text = fs.readFileSync(full, 'utf8');
				if (/surfaces\??\.(detail|inline|card)\s*(\?\?|\|\|)\s*\w*\.?surfaces\??\.(panel|pill|tile)/.test(text)) {
					offenders.push(path.relative(root, full));
				}
			}
		}
	};
	walk(root);
	assert.deepEqual(offenders, [], `use resolveSurfaceLoader()/hasSurface() instead of hand-written alias pairs: ${offenders.join(', ')}`);
});
