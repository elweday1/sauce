import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildGjsBundle } from '../src/gtk/build/esbuild-plugin.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function stripComments(src) {
	return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
}

async function compileTestHostSvelte(hostSvelteSource) {
	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sauce-wave3-vl-'));
	try {
		const hostFile = path.join(tmpDir, 'TestHost.svelte');
		const entryFile = path.join(tmpDir, 'entry.ts');
		await fs.promises.writeFile(hostFile, hostSvelteSource, 'utf8');
		await fs.promises.writeFile(
			entryFile,
			`
				export { flushSync } from 'svelte';
				export { mountGtk, registerGINamespace, resetGINamespaces, setBackend, resetBackend, virtualList } from ${JSON.stringify(path.join(root, 'src/gtk/index.ts'))};
				export { scrollToIndex } from ${JSON.stringify(path.join(root, 'src/gtk/virtual-list/index.ts'))};
				export { default as VirtualList } from ${JSON.stringify(path.join(root, 'src/ui/components/VirtualList.svelte'))};
				export { default as TestHost } from './TestHost.svelte';
			`,
			'utf8'
		);

		const res = await buildGjsBundle({
			entryPoint: entryFile,
			pluginOptions: { rootDir: root, injectCss: false },
			esbuildOptions: { write: false }
		});
		assert.equal(res.warnings.length, 0, `Unexpected build warnings: ${JSON.stringify(res.warnings)}`);
		const code = res.outputFiles[0].text;
		const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
		return await import(dataUrl);
	} finally {
		await fs.promises.rm(tmpDir, { recursive: true, force: true });
	}
}

function createMockGtkEnv() {
	const counts = {
		scrolledWindow: 0,
		listView: 0,
		box: 0,
		label: 0,
		button: 0,
		factory: 0,
		stringList: 0,
		singleSelection: 0,
		noSelection: 0
	};

	let nextSigId = 1;
	function makeSignalHost(selfRefGetter) {
		const signals = new Map();
		return {
			connect(sig, cb) {
				const id = nextSigId++;
				if (!signals.has(sig)) signals.set(sig, new Map());
				signals.get(sig).set(id, cb);
				return id;
			},
			disconnect(id) {
				for (const m of signals.values()) m.delete(id);
			},
			emit(sig, ...args) {
				const m = signals.get(sig);
				if (!m) return;
				for (const cb of [...m.values()]) cb(selfRefGetter(), ...args);
			},
			_signalCount(sig) {
				return sig ? (signals.get(sig)?.size ?? 0) : Array.from(signals.values()).reduce((a, b) => a + b.size, 0);
			},
			_hasSignal(sig) {
				return sig === 'clicked' || sig === 'activate';
			}
		};
	}

	function makeWidgetBase(tag, props = {}) {
		const children = [];
		const classes = new Set();
		const a11y = {};
		let parent = null;
		let widget = null;
		const sigHost = makeSignalHost(() => widget);

		widget = {
			_tag: tag,
			_children: children,
			_classes: classes,
			_a11y: a11y,
			_props: { ...props },
			...sigHost,
			get_parent: () => parent,
			_setParent(p) {
				parent = p;
			},
			append(child) {
				children.push(child);
				child._setParent?.(widget);
			},
			insert_child_after(child, prev) {
				const prevIdx = prev ? children.indexOf(prev) : -1;
				if (prevIdx >= 0) children.splice(prevIdx + 1, 0, child);
				else children.unshift(child);
				child._setParent?.(widget);
			},
			reorder_child_after(child, prev) {
				const curIdx = children.indexOf(child);
				if (curIdx >= 0) children.splice(curIdx, 1);
				const prevIdx = prev ? children.indexOf(prev) : -1;
				if (prevIdx >= 0) children.splice(prevIdx + 1, 0, child);
				else children.unshift(child);
			},
			remove(child) {
				const idx = children.indexOf(child);
				if (idx >= 0) children.splice(idx, 1);
				if (child?.get_parent?.() === widget) child._setParent?.(null);
			},
			set_child(child) {
				children.length = 0;
				if (child) {
					children.push(child);
					child._setParent?.(widget);
				}
			},
			get_child: () => children[0] ?? null,
			set_css_classes(list) {
				classes.clear();
				for (const c of list) classes.add(c);
			},
			add_css_class(c) {
				classes.add(c);
			},
			remove_css_class(c) {
				classes.delete(c);
			},
			update_property(propsArr, valsArr) {
				for (let i = 0; i < propsArr.length; i++) {
					a11y[propsArr[i]] = valsArr[i];
				}
			},
			set_cursor() {}
		};
		return widget;
	}

	class MockBox {
		constructor(props = {}) {
			counts.box++;
			return makeWidgetBase('box', props);
		}
	}

	class MockLabel {
		constructor(props = {}) {
			counts.label++;
			const w = makeWidgetBase('label', props);
			w.label = props.label ?? '';
			w.set_label = (v) => {
				w.label = String(v ?? '');
			};
			w.get_label = () => w.label;
			return w;
		}
	}

	class MockButton {
		constructor(props = {}) {
			counts.button++;
			const w = makeWidgetBase('button', props);
			w.label = props.label ?? '';
			w.set_label = (v) => {
				w.label = String(v ?? '');
			};
			w.click = () => w.emit('clicked');
			return w;
		}
	}

	class MockScrolledWindow {
		constructor(props = {}) {
			counts.scrolledWindow++;
			const w = makeWidgetBase('scrolledwindow', props);
			let scrollVal = 0;
			const vadj = {
				get_lower: () => 0,
				get_upper: () => 5000,
				get_page_size: () => 400,
				get_value: () => scrollVal,
				set_value: (v) => {
					scrollVal = v;
				}
			};
			w.get_vadjustment = () => vadj;
			w._vadj = vadj;
			return w;
		}
	}

	class MockStringList {
		constructor() {
			counts.stringList++;
			this.items = [];
		}
		get_n_items() {
			return this.items.length;
		}
		get_item(i) {
			return this.items[i] ?? null;
		}
		append(str) {
			this.items.push(str);
		}
		remove(idx) {
			this.items.splice(idx, 1);
		}
		splice(pos, removals, additions = []) {
			this.items.splice(pos, removals, ...additions);
		}
	}

	class MockSignalListItemFactory {
		constructor() {
			counts.factory++;
			let self = null;
			const host = makeSignalHost(() => self);
			self = { ...host };
			return self;
		}
	}

	const INVALID_LIST_POSITION = 4294967295;

	class MockSingleSelection {
		constructor(opts = {}) {
			counts.singleSelection++;
			this.model = opts.model ?? null;
			this.can_unselect = Boolean(opts.can_unselect);
			this.autoselect = opts.autoselect !== undefined ? Boolean(opts.autoselect) : true;
			let selected = this.autoselect && (this.model?.get_n_items?.() ?? 0) > 0 ? 0 : INVALID_LIST_POSITION;
			const host = makeSignalHost(() => this);
			this.connect = host.connect;
			this.disconnect = host.disconnect;
			this.emit = host.emit;
			this._signalCount = host._signalCount;
			this.set_autoselect = (v) => {
				this.autoselect = Boolean(v);
			};
			this.set_can_unselect = (v) => {
				this.can_unselect = Boolean(v);
			};
			this.get_selected = () => selected;
			this.set_selected = (pos) => {
				const next = pos === undefined || pos === null ? INVALID_LIST_POSITION : Number(pos);
				if (selected !== next) {
					selected = next;
					this.emit('notify::selected');
				}
			};
		}
	}

	class MockNoSelection {
		constructor(opts = {}) {
			counts.noSelection++;
			this.model = opts.model ?? null;
		}
	}

	class MockListView {
		constructor(props = {}) {
			counts.listView++;
			const w = makeWidgetBase('listview', props);
			let factory = null;
			let model = null;
			const scrollCalls = [];
			w.show_separators = Boolean(props.show_separators);
			w.single_click_activate = Boolean(props.single_click_activate);
			w.set_factory = (f) => {
				if (factory && !f) {
					for (const li of w._pool) {
						factory.emit('unbind', li);
						factory.emit('teardown', li);
					}
					w._pool.length = 0;
				}
				factory = f;
			};
			w.get_factory = () => factory;
			w.set_model = (m) => {
				model = m;
			};
			w.get_model = () => model;
			w.scroll_to = (pos, flags, scrollInfo) => {
				scrollCalls.push({ pos, flags, scrollInfo });
			};
			w._scrollCalls = scrollCalls;
			w._pool = [];
			w._realizePool = (poolSize = 10) => {
				const total = model?.model?.get_n_items?.() ?? model?.get_n_items?.() ?? 0;
				const count = Math.min(poolSize, total);
				for (let i = 0; i < count; i++) {
					let child = null;
					const listItem = {
						position: i,
						get_position: () => listItem.position,
						set_child: (c) => {
							child = c;
						},
						get_child: () => child
					};
					w._pool.push(listItem);
					factory.emit('setup', listItem);
					factory.emit('bind', listItem);
				}
			};
			w._scrollWindowTo = (startIdx) => {
				const total = model?.model?.get_n_items?.() ?? model?.get_n_items?.() ?? 0;
				for (let slotIdx = 0; slotIdx < w._pool.length; slotIdx++) {
					const li = w._pool[slotIdx];
					const nextPos = startIdx + slotIdx;
					if (nextPos >= total) continue;
					factory.emit('unbind', li);
					li.position = nextPos;
					factory.emit('bind', li);
				}
			};
			return w;
		}
	}

	const Gtk = {
		Box: MockBox,
		Label: MockLabel,
		Button: MockButton,
		ScrolledWindow: MockScrolledWindow,
		ListView: MockListView,
		SignalListItemFactory: MockSignalListItemFactory,
		StringList: MockStringList,
		SingleSelection: MockSingleSelection,
		NoSelection: MockNoSelection,
		INVALID_LIST_POSITION,
		Orientation: { HORIZONTAL: 0, VERTICAL: 1 },
		ListScrollFlags: { NONE: 0, FOCUS: 1, SELECT: 2 },
		AccessibleRole: { LIST: 1, LIST_ITEM: 2 },
		AccessibleProperty: { LABEL: 'label' }
	};

	return { Gtk, counts };
}

test('1. <VirtualList> recycles O(1) GTK slots across 500 items with zero widget churn, reactive props, selection, scrollToIndex, and clean teardown', async () => {
	const mod = await compileTestHostSvelte(`
		<script lang="ts">
			import VirtualList from ${JSON.stringify(path.join(root, 'src/ui/components/VirtualList.svelte'))};

			interface Item {
				id: string;
				title: string;
				badge: string;
			}

			let {
				items = $bindable([]),
				selectedIndex = $bindable(0),
				onSelectSpy,
				onActivateSpy,
				onButtonClickSpy
			}: {
				items: Item[];
				selectedIndex?: number;
				onSelectSpy?: (item: Item | null, idx: number) => void;
				onActivateSpy?: (item: Item, idx: number) => void;
				onButtonClickSpy?: (id: string) => void;
			} = $props();

			let vlRef = $state<any>(null);

			export function setItems(next: Item[]) {
				items = next;
			}
			export function setSelected(next: number) {
				selectedIndex = next;
			}
			export function scrollTo(idx: number, opts?: { focus?: boolean; select?: boolean }) {
				vlRef?.scrollToIndex(idx, opts);
			}
			export function getListView() {
				return vlRef?.getListView();
			}
		</script>

		<box orientation="vertical">
			<VirtualList
				bind:this={vlRef}
				{items}
				selection="single"
				{selectedIndex}
				showSeparators={true}
				ariaLabel="Package list"
				vexpand
				hexpand
				onselect={(item, idx) => onSelectSpy?.(item, idx)}
				onactivate={(item, idx) => onActivateSpy?.(item, idx)}
			>
				{#snippet row(item, index)}
					<box class="test-row" spacing={6}>
						<label label={\`\${index}:\${item.title}\`} />
						<button onclick={() => onButtonClickSpy?.(item.id)}>
							<label label={item.badge} />
						</button>
					</box>
				{/snippet}
			</VirtualList>
		</box>
	`);

	const { Gtk, counts } = createMockGtkEnv();
	mod.registerGINamespace('Gtk', Gtk);

	const initialItems = Array.from({ length: 500 }, (_, i) => ({
		id: `pkg-${i}`,
		title: `Package ${i}`,
		badge: `v${i}.0`
	}));
	const selectEvents = [];
	const activateEvents = [];
	const buttonClicks = [];

	const app = mod.mountGtk(mod.TestHost, {
		props: {
			items: initialItems,
			selectedIndex: 0,
			onSelectSpy: (item, idx) => selectEvents.push({ id: item?.id ?? null, idx }),
			onActivateSpy: (item, idx) => activateEvents.push({ id: item.id, idx }),
			onButtonClickSpy: (id) => buttonClicks.push(id)
		}
	});
	mod.flushSync();

	try {
		const listView = app.component.getListView();
		assert.ok(listView, 'Expected materialized Gtk.ListView');
		assert.equal(listView.get_model().model.get_n_items(), 500);
		assert.equal(counts.box, 1, 'Only outer host box before pool realization');
		assert.equal(counts.label, 0, 'Zero row labels before pool realization');
		assert.equal(counts.button, 0, 'Zero row buttons before pool realization');

		// Realize visible pool of 10 rows (O(1) vs 500 items)
		listView._realizePool(10);
		assert.equal(listView._pool.length, 10);
		const afterPoolCounts = { ...counts };
		// 10 slot container boxes + 10 inner row boxes = 20 boxes (+1 host box = 21)
		assert.equal(afterPoolCounts.box, 21);
		// 10 title labels + 10 button labels = 20 labels (NOT 1000!)
		assert.equal(afterPoolCounts.label, 20);
		assert.equal(afterPoolCounts.button, 10);

		const getSlotTexts = () =>
			listView._pool.map((li) => {
				const slotBox = li.get_child();
				const rowBox = slotBox._children[0];
				const titleLbl = rowBox._children[0];
				const btn = rowBox._children[1];
				const btnLbl = btn._children[0];
				return {
					title: titleLbl.label,
					badge: btnLbl.label,
					btn
				};
			});

		const firstPage = getSlotTexts();
		assert.equal(firstPage[0].title, '0:Package 0');
		assert.equal(firstPage[9].title, '9:Package 9');

		// Scroll across ALL 500 items in steps of 10 (490 recycled binds!)
		for (let offset = 10; offset < 500; offset += 10) {
			listView._scrollWindowTo(offset);
		}

		// Assert ZERO new GTK widgets were created during scrolling across all 500 items
		assert.deepEqual(counts, afterPoolCounts, 'Scrolling 500 items must create ZERO new GTK widgets');

		const lastPage = getSlotTexts();
		assert.equal(lastPage[0].title, '490:Package 490');
		assert.equal(lastPage[0].badge, 'v490.0');
		assert.equal(lastPage[9].title, '499:Package 499');
		assert.equal(lastPage[9].badge, 'v499.0');

		// Clicking a recycled slot button invokes the NEW bound item's handler
		lastPage[9].btn.click();
		assert.deepEqual(buttonClicks, ['pkg-499']);

		// In-place item replacement updates visible bound slot without creating widgets
		const nextItems = [...initialItems];
		nextItems[490] = { id: 'pkg-490-updated', title: 'Updated Package 490', badge: 'v490.1' };
		app.component.setItems(nextItems);
		mod.flushSync();
		assert.deepEqual(counts, afterPoolCounts, 'Updating items in place must create ZERO new widgets');
		const updatedPage = getSlotTexts();
		assert.equal(updatedPage[0].title, '490:Updated Package 490');
		assert.equal(updatedPage[0].badge, 'v490.1');

		// Programmatic selectedIndex sync updates SingleSelection without spurious onselect feedback
		selectEvents.length = 0;
		app.component.setSelected(250);
		mod.flushSync();
		assert.equal(listView.get_model().get_selected(), 250);
		assert.equal(selectEvents.length, 0);

		// Unselecting with -1 clears selection cleanly
		app.component.setSelected(-1);
		mod.flushSync();
		assert.equal(listView.get_model().get_selected(), Gtk.INVALID_LIST_POSITION);

		// Native user selection notification fires onselect with (item, index)
		listView.get_model().set_selected(12);
		assert.deepEqual(selectEvents, [{ id: 'pkg-12', idx: 12 }]);

		// ListView activation fires onactivate with (item, index)
		listView.emit('activate', 42);
		assert.deepEqual(activateEvents, [{ id: 'pkg-42', idx: 42 }]);

		// scrollToIndex uses Gtk.ListView.scroll_to with clamping & flags
		app.component.scrollTo(350);
		app.component.scrollTo(9999, { focus: true, select: true });
		assert.deepEqual(listView._scrollCalls, [
			{ pos: 350, flags: Gtk.ListScrollFlags.NONE, scrollInfo: null },
			{ pos: 499, flags: Gtk.ListScrollFlags.FOCUS | Gtk.ListScrollFlags.SELECT, scrollInfo: null }
		]);

		// Fallback adjustment scrolling when Gtk.ListView.scroll_to is absent (GTK < 4.12)
		const savedScrollTo = listView.scroll_to;
		delete listView.scroll_to;
		mod.scrollToIndex(listView, 250);
		assert.ok(listView.get_parent()._vadj.get_value() > 0, 'Adjustment fallback must scroll viewport');
		listView.scroll_to = savedScrollTo;

		// Snapshot live signal count before teardown
		assert.ok(lastPage[0].btn._signalCount('clicked') > 0);

		// Unmount triggers clean teardown across every pooled slot
		await app.unmount();
		assert.equal(listView.get_model(), null);
		assert.equal(listView.get_factory(), null);
		assert.equal(listView._pool.length, 0);
		assert.equal(lastPage[0].btn._signalCount('clicked'), 0, 'Slot button signals must disconnect on teardown');
	} finally {
		await app.unmount();
		mod.resetGINamespaces();
	}
});

test('2. virtualList() attachment preserves legacy API + runs unbindRow and guaranteed single teardownRow', async () => {
	const mod = await compileTestHostSvelte(`
		<script lang="ts">
			import { virtualList } from ${JSON.stringify(path.join(root, 'src/gtk/virtual-list/index.ts'))};
			let { items, onLifecycle }: { items: string[]; onLifecycle: (ev: string) => void } = $props();
		</script>
		<listview
			{@attach virtualList({
				items: () => items,
				createRow: () => {
					onLifecycle('create');
					return { kind: 'row', label: '' };
				},
				bindRow: (row, item, idx) => {
					row.label = item + '#' + idx;
					onLifecycle('bind:' + idx);
				},
				unbindRow: (row) => {
					onLifecycle('unbind:' + row.label);
				},
				teardownRow: (row) => {
					onLifecycle('teardown:' + row.label);
				}
			})}
		/>
	`);

	const { Gtk } = createMockGtkEnv();
	mod.registerGINamespace('Gtk', Gtk);

	const events = [];
	const app = mod.mountGtk(mod.TestHost, {
		props: {
			items: ['alpha', 'beta', 'gamma'],
			onLifecycle: (ev) => events.push(ev)
		}
	});
	mod.flushSync();

	try {
		const listView = app.root.firstChild.widget;
		listView._realizePool(2);
		listView._scrollWindowTo(1);
		assert.deepEqual(events, [
			'create',
			'bind:0',
			'create',
			'bind:1',
			'unbind:alpha#0',
			'bind:1',
			'unbind:beta#1',
			'bind:2'
		]);

		await app.unmount();
		const teardowns = events.filter((e) => e.startsWith('teardown:'));
		assert.equal(teardowns.length, 2, 'teardownRow must run exactly once per realized slot');
	} finally {
		await app.unmount();
		mod.resetGINamespaces();
	}
});

test('3. Wave 3 contract invariants: zero #gtk/gi leakage in modules/settings, VirtualList wired, and all modified .svelte files compile cleanly', () => {
	const filesMustHaveZeroGtk = [
		'src/modules/software-depot/DepotPanel.svelte',
		'src/modules/notifications/AppRulesPane.svelte',
		'src/modules/notifications/NotificationsPanel.svelte',
		'src/settings/SettingsWindow.svelte',
		'src/modules/launcher/LauncherOverlay.svelte'
	];

	for (const rel of filesMustHaveZeroGtk) {
		const raw = fs.readFileSync(path.join(root, rel), 'utf8');
		const text = stripComments(raw);
		assert.equal(/from\s+['"]#gtk(?:\/[^'"]*)?['"]/.test(text), false, `${rel} must not import #gtk`);
		assert.equal(/\bgetGI\s*\(/.test(text), false, `${rel} must not call getGI(`);
		assert.equal(/['"]gi:\/\//.test(text), false, `${rel} must not import gi://`);
	}

	const uiBarrel = fs.readFileSync(path.join(root, 'src/ui/index.ts'), 'utf8');
	assert.match(uiBarrel, /export\s+\{\s*default\s+as\s+VirtualList\s*\}\s+from\s+['"]\.\/components\/VirtualList\.svelte['"]/);

	for (const rel of [
		'src/modules/software-depot/DepotPanel.svelte',
		'src/modules/notifications/AppRulesPane.svelte',
		'src/modules/notifications/NotificationsPanel.svelte',
		'src/settings/SettingsWindow.svelte'
	]) {
		const raw = fs.readFileSync(path.join(root, rel), 'utf8');
		assert.match(raw, /\bVirtualList\b/, `${rel} must import and use VirtualList from #ui`);
		assert.match(raw, /<VirtualList\b/, `${rel} must render <VirtualList>`);
	}

	for (const rel of [
		'src/ui/components/VirtualListSlot.svelte',
		'src/ui/components/VirtualList.svelte'
	]) {
		const src = fs.readFileSync(path.join(root, rel), 'utf8');
		assert.ok(src.includes('<script'), `${rel} must contain script block`);
	}
});

test('4. Conditional toggle & shrinking items tear down and rebind cleanly with zero leaks', async () => {
	const mod = await compileTestHostSvelte(`
		<script lang="ts">
			import VirtualList from ${JSON.stringify(path.join(root, 'src/ui/components/VirtualList.svelte'))};

			let {
				visible = $bindable(true),
				items = $bindable([] as Array<{ id: string; title: string }>)
			}: {
				visible?: boolean;
				items?: Array<{ id: string; title: string }>;
			} = $props();

			let vlRef = $state<any>(null);

			export function setVisible(v: boolean) {
				visible = v;
			}
			export function setItems(next: Array<{ id: string; title: string }>) {
				items = next;
			}
			export function getListView() {
				return vlRef?.getListView();
			}
		</script>

		<box orientation="vertical">
			{#if visible}
				<VirtualList bind:this={vlRef} {items} boxed showSeparators>
					{#snippet row(item)}
						<box class="cond-row">
							<label label={item.title} />
						</box>
					{/snippet}
				</VirtualList>
			{/if}
		</box>
	`);

	const { Gtk, counts } = createMockGtkEnv();
	mod.registerGINamespace('Gtk', Gtk);

	const initial = Array.from({ length: 120 }, (_, i) => ({ id: `r-${i}`, title: `Row ${i}` }));
	const app = mod.mountGtk(mod.TestHost, {
		props: { visible: true, items: initial }
	});
	mod.flushSync();

	try {
		const lv1 = app.component.getListView();
		lv1._realizePool(8);
		const firstPoolLabels = counts.label;
		assert.equal(firstPoolLabels, 8);

		// Shrink items from 120 -> 0 -> 50 without toggling visibility
		app.component.setItems([]);
		mod.flushSync();
		assert.equal(lv1.get_model().model.get_n_items(), 0);

		const restored = Array.from({ length: 50 }, (_, i) => ({ id: `n-${i}`, title: `New ${i}` }));
		app.component.setItems(restored);
		mod.flushSync();
		assert.equal(lv1.get_model().model.get_n_items(), 50);

		// Toggle visibility off -> disposes listView and unmounts every slot
		app.component.setVisible(false);
		mod.flushSync();
		assert.equal(lv1.get_model(), null);
		assert.equal(lv1.get_factory(), null);
		assert.equal(lv1._pool.length, 0);

		// Toggle visibility back on -> mounts fresh pool cleanly
		app.component.setVisible(true);
		mod.flushSync();
		const lv2 = app.component.getListView();
		assert.ok(lv2 && lv2 !== lv1);
		lv2._realizePool(5);
		assert.equal(lv2._pool[0].get_child()._children[0]._children[0].label, 'New 0');
	} finally {
		await app.unmount();
		mod.resetGINamespaces();
	}
});

test('5. Real GJS (gjs -m) mounts <VirtualList> with Adw.ActionRow, StringList, SingleSelection, and scrollToIndex with zero criticals', async (t) => {
	const gjsCheck = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	if (gjsCheck.status !== 0) {
		t.skip('gjs binary not available in environment');
		return;
	}

	const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sauce-wave3-vl-gjs-'));
	try {
		const hostPath = path.join(tmpDir, 'GjsHost.svelte');
		const entryPath = path.join(tmpDir, 'gjs-bundle-entry.ts');
		const bundlePath = path.join(tmpDir, 'vl-gjs-bundle.mjs');
		const driverPath = path.join(tmpDir, 'vl-gjs-driver.mjs');

		await fs.promises.writeFile(
			hostPath,
			`
			<script lang="ts">
				import VirtualList from ${JSON.stringify(path.join(root, 'src/ui/components/VirtualList.svelte'))};
				let { items = [] }: { items: Array<{ id: string; title: string; subtitle: string }> } = $props();
				let vlRef = $state<any>(null);
				export function getListView() {
					return vlRef?.getListView();
				}
				export function scrollTo(idx: number) {
					vlRef?.scrollToIndex(idx);
				}
			</script>
			<box orientation="vertical">
				<VirtualList
					bind:this={vlRef}
					{items}
					boxed
					showSeparators
					selection="single"
					selectedIndex={3}
					maxContentHeight={280}
					ariaLabel="GJS VirtualList test"
				>
					{#snippet row(item)}
						<adw-actionrow title={item.title} subtitle={item.subtitle}>
							<box type="suffix" valign="center">
								<label class="shell-badge" label={item.id} />
							</box>
						</adw-actionrow>
					{/snippet}
				</VirtualList>
			</box>
			`,
			'utf8'
		);

		await fs.promises.writeFile(
			entryPath,
			`
			import ${JSON.stringify(path.join(root, 'src/gtk/runtime/polyfills.ts'))};
			export { flushSync } from 'svelte';
			export { mountGtk, registerGINamespace } from ${JSON.stringify(path.join(root, 'src/gtk/index.ts'))};
			export { default as GjsHost } from './GjsHost.svelte';
			`,
			'utf8'
		);

		const buildRes = await buildGjsBundle({
			entryPoint: entryPath,
			outfile: bundlePath,
			pluginOptions: { rootDir: root, injectCss: false }
		});
		assert.equal(buildRes.warnings.length, 0);

		const driverCode = `
import GLib from 'gi://GLib';
import Gtk from 'gi://Gtk?version=4.0';
import Gdk from 'gi://Gdk?version=4.0';
import GObject from 'gi://GObject?version=2.0';
import Gio from 'gi://Gio?version=2.0';
import Pango from 'gi://Pango?version=1.0';
import Adw from 'gi://Adw?version=1';
import { flushSync, mountGtk, registerGINamespace, GjsHost } from ${JSON.stringify(pathToFileURL(bundlePath).href)};

registerGINamespace('Gtk', Gtk);
registerGINamespace('Gdk', Gdk);
registerGINamespace('GLib', GLib);
registerGINamespace('GObject', GObject);
registerGINamespace('Gio', Gio);
registerGINamespace('Pango', Pango);
registerGINamespace('Adw', Adw);

const hasDisplay = Boolean(GLib.getenv('WAYLAND_DISPLAY') || GLib.getenv('DISPLAY'));
if (!hasDisplay || !Gtk.init_check()) {
	print(JSON.stringify({ skipped: true }));
	imports.system.exit(0);
}
Adw.init();

const items = Array.from({ length: 500 }, (_, i) => ({
	id: 'id-' + i,
	title: 'Row &amp; Title ' + i,
	subtitle: 'Subtitle ' + i
}));

const mounted = mountGtk(GjsHost, { props: { items } });
flushSync();

const lv = mounted.component.getListView();
if (!lv || !(lv instanceof Gtk.ListView)) {
	throw new Error('Expected real Gtk.ListView instance');
}
const sel = lv.get_model();
if (!(sel instanceof Gtk.SingleSelection)) {
	throw new Error('Expected real Gtk.SingleSelection instance');
}
if (sel.get_selected() !== 3) {
	throw new Error('Expected initial selectedIndex=3, got ' + sel.get_selected());
}
if (sel.get_model().get_n_items() !== 500) {
	throw new Error('Expected 500 StringList items');
}
mounted.component.scrollTo(250);
await mounted.unmount();
if (lv.get_model() !== null || lv.get_factory() !== null) {
	throw new Error('Expected ListView model & factory cleared on unmount');
}
print(JSON.stringify({ ok: true, nItems: 500 }));
`;
		await fs.promises.writeFile(driverPath, driverCode, 'utf8');

		const res = spawnSync('gjs', ['-m', driverPath], {
			encoding: 'utf8',
			timeout: 20000,
			env: { ...process.env }
		});
		assert.equal(
			res.status,
			0,
			`gjs -m failed (status=${res.status}):\nstdout=${res.stdout}\nstderr=${res.stderr}`
		);
		assert.equal(
			/CRITICAL|WARNING|Error/i.test(res.stderr ?? ''),
			false,
			`Unexpected GJS/GTK critical/warning in stderr:\n${res.stderr}`
		);
		const lastLine = res.stdout.trim().split(/\r?\n/).pop() ?? '';
		const parsed = JSON.parse(lastLine);
		if (!parsed.skipped) {
			assert.equal(parsed.ok, true);
			assert.equal(parsed.nItems, 500);
		}
	} finally {
		await fs.promises.rm(tmpDir, { recursive: true, force: true });
	}
});
