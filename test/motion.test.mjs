import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

/**
 * Bundles the real motion + desktopStyle + modal-transition modules with a minimal
 * `svelte/reactivity` stub so Node can run unit tests directly against the real TS source.
 */
async function loadMotionBundle() {
	const result = await esbuild.build({
		stdin: {
			contents: `
				export {
					isReducedMotion,
					getAnimationScale,
					scaleDuration,
					scaleSpringDt,
					animatePopover,
					SpringValue,
					TweenValue
				} from './src/gtk/motion/index.ts';
				export { desktopStyle } from './src/gtk/reactivity/desktop.ts';
				export { registerGINamespace, resetGINamespaces } from './src/gtk/runtime/gi.ts';
				export { createModalTransition } from './src/ui/lib/modal-transition.ts';
			`,
			resolveDir: root,
			loader: 'ts'
		},
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-svelte-and-alias',
				setup(build) {
					build.onResolve({ filter: /^svelte\/reactivity$/ }, () => ({
						path: 'svelte/reactivity',
						namespace: 'stub'
					}));
					build.onResolve({ filter: /^#gtk$/ }, () => ({
						path: '#gtk',
						namespace: 'stub-gtk'
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub-gtk' }, () => ({
						contents: `
							export * from './src/gtk/motion/index.ts';
							export * from './src/gtk/reactivity/desktop.ts';
							export * from './src/gtk/runtime/gi.ts';
							export * from './src/gtk/runtime/signal-scope.ts';
							export * from './src/gtk/attachments/index.ts';
							export * from './src/gtk/css/index.ts';
							export * from './src/gtk/storage/index.ts';
							export function getApp() { return null; }
							export function getMonitors() { return []; }
							export function createSessionLock() { return null; }
							export function isSessionLockSupported() { return false; }
							export function glist() { return []; }
							export function gprop() { return { current: undefined }; }
							export function gsignal() { return () => {}; }
							export function monitorFile() { return () => {}; }
							export function poll() { return { current: undefined }; }
							export function virtualList() { return () => {}; }
						`,
						resolveDir: root,
						loader: 'ts'
					}));
					build.onResolve({ filter: /^#ui$/ }, () => ({
						path: path.join(root, 'src/ui/index.ts')
					}));
					build.onResolve({ filter: /^#host$/ }, () => ({
						path: path.join(root, 'src/host/index.ts')
					}));
					build.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
						contents: `
							export function createSubscriber() {
								return () => () => {};
							}
						`,
						loader: 'js'
					}));
				}
			}
		]
	});

	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	return await import(dataUrl);
}

function createMockWidget(extra = {}) {
	const classes = new Set();
	const signals = new Map();
	let nextSigId = 1;
	const ticks = new Map();
	let nextTickId = 1;
	const children = [];
	const overlays = [];
	let opacity = 1;
	let visible = true;
	let canTarget = true;
	let mapped = false;
	let parent = null;
	let draws = 0;

	const w = {
		get _classes() {
			return classes;
		},
		get _children() {
			return children;
		},
		get _overlays() {
			return overlays;
		},
		get _opacity() {
			return opacity;
		},
		get _visible() {
			return visible;
		},
		get _canTarget() {
			return canTarget;
		},
		get _draws() {
			return draws;
		},
		get _tickCount() {
			return ticks.size;
		},
		add_css_class(c) {
			classes.add(c);
		},
		remove_css_class(c) {
			classes.delete(c);
		},
		has_css_class(c) {
			return classes.has(c);
		},
		set_opacity(v) {
			opacity = v;
		},
		get_opacity() {
			return opacity;
		},
		set_visible(v) {
			visible = Boolean(v);
		},
		get_visible() {
			return visible;
		},
		set_can_target(v) {
			canTarget = Boolean(v);
		},
		get_mapped() {
			return mapped;
		},
		set_mapped(v) {
			mapped = Boolean(v);
		},
		get_parent() {
			return parent;
		},
		_setParent(p) {
			parent = p;
		},
		queue_draw() {
			draws += 1;
		},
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
			for (const cb of [...m.values()]) cb(w, ...args);
		},
		add_tick_callback(cb) {
			const id = nextTickId++;
			ticks.set(id, cb);
			return id;
		},
		remove_tick_callback(id) {
			ticks.delete(id);
		},
		stepFrame(nowUs, refreshMhz = 180000) {
			const clock = {
				get_frame_time: () => nowUs,
				get_refresh_info: () => [refreshMhz, 5556]
			};
			for (const [id, cb] of [...ticks.entries()]) {
				if (!ticks.has(id)) continue;
				const keep = cb(w, clock);
				if (!keep) ticks.delete(id);
			}
		},
		append(child) {
			children.push(child);
			child._setParent?.(w);
		},
		remove(child) {
			const idx = children.indexOf(child);
			if (idx >= 0) children.splice(idx, 1);
			if (child.get_parent?.() === w) child._setParent?.(null);
		},
		add_overlay(child) {
			overlays.push(child);
			child._setParent?.(w);
		},
		remove_overlay(child) {
			const idx = overlays.indexOf(child);
			if (idx >= 0) overlays.splice(idx, 1);
			if (child.get_parent?.() === w) child._setParent?.(null);
		},
		add_controller() {},
		remove_controller() {},
		...extra
	};
	return w;
}

function registerMockGI(mod) {
	class MockBox {
		constructor() {
			return createMockWidget();
		}
	}
	let monotonicUs = 1_000_000;
	const GLib = {
		SOURCE_CONTINUE: true,
		SOURCE_REMOVE: false,
		PRIORITY_DEFAULT_IDLE: 200,
		PRIORITY_DEFAULT: 0,
		get_monotonic_time: () => monotonicUs,
		_setMonotonicUs: (us) => {
			monotonicUs = us;
		}
	};
	const Gtk = {
		Box: MockBox,
		PositionType: {
			LEFT: 0,
			RIGHT: 1,
			TOP: 2,
			BOTTOM: 3
		}
	};
	const Gdk = {
		KEY_Escape: 0xff1b
	};
	mod.registerGINamespace('GLib', GLib);
	mod.registerGINamespace('Gtk', Gtk);
	mod.registerGINamespace('Gdk', Gdk);
	return { GLib, Gtk, Gdk };
}

test('M1. animationDurationFactor unifies reducedMotion, getAnimationScale, scaleDuration, and scaleSpringDt', async () => {
	const mod = await loadMotionBundle();
	const {
		desktopStyle,
		isReducedMotion,
		getAnimationScale,
		scaleDuration,
		scaleSpringDt,
		registerGINamespace,
		resetGINamespaces
	} = mod;

	try {
		desktopStyle.animationDurationFactor = 1.0;
		assert.equal(desktopStyle.reducedMotion, false);
		assert.equal(isReducedMotion(), false);
		assert.equal(getAnimationScale(), 1.0);
		assert.equal(scaleDuration(200), 200);
		assert.ok(Math.abs(scaleSpringDt(1 / 60) - 1 / 60) < 1e-6);

		// Fast 0.5x animations: durations halve, spring dt doubles so springs finish 2x faster
		desktopStyle.animationDurationFactor = 0.5;
		assert.equal(getAnimationScale(), 0.5);
		assert.equal(scaleDuration(200), 100);
		assert.ok(Math.abs(scaleSpringDt(1 / 60) - 1 / 30) < 1e-6);

		// Slow 2.0x animations: durations double, spring dt halves
		desktopStyle.animationDurationFactor = 2.0;
		assert.equal(getAnimationScale(), 2.0);
		assert.equal(scaleDuration(180), 360);
		assert.ok(Math.abs(scaleSpringDt(1 / 60) - 1 / 120) < 1e-6);

		// High clamp up to 5.0 (matches config.ts theme.animationSpeed max)
		desktopStyle.animationDurationFactor = 9.0;
		assert.equal(desktopStyle.animationDurationFactor, 5.0);
		assert.equal(scaleDuration(100), 500);

		// 0.0 factor acts identically to reduced motion
		desktopStyle.animationDurationFactor = 0;
		assert.equal(desktopStyle.reducedMotion, true);
		assert.equal(isReducedMotion(), true);
		assert.equal(getAnimationScale(), 0);
		assert.equal(scaleDuration(200), 0);

		// GtkSettings gtk_enable_animations === false overrides non-zero factor
		desktopStyle.animationDurationFactor = 1.0;
		registerGINamespace('Gtk', {
			Settings: { get_default: () => ({ gtk_enable_animations: false }) }
		});
		assert.equal(desktopStyle.enableAnimations, false);
		assert.equal(desktopStyle.reducedMotion, true);
		assert.equal(scaleDuration(200), 0);
	} finally {
		resetGINamespaces();
		desktopStyle.animationDurationFactor = 1.0;
	}
});

test('M2. animatePopover supports directional classes, interruptible mid-flight reopen, and .compositor-alpha driver', async () => {
	const mod = await loadMotionBundle();
	const { desktopStyle, animatePopover, resetGINamespaces } = mod;
	const { Gtk } = registerMockGI(mod);

	try {
		desktopStyle.animationDurationFactor = 1.0;

		let position = Gtk.PositionType.TOP; // Popover sits above trigger -> glides from bottom
		let origPopdownCalls = 0;
		let origPopupCalls = 0;
		const anchor = createMockWidget();
		const childBox = createMockWidget({ add_overlay: undefined, remove_overlay: undefined });
		const popover = createMockWidget({
			get_position: () => position,
			get_child: () => childBox,
			get_root: () => null,
			popup() {
				origPopupCalls += 1;
				popover.set_mapped(true);
				popover.emit('map');
			},
			popdown() {
				origPopdownCalls += 1;
				popover.set_mapped(false);
				popover.emit('unmap');
			}
		});
		popover._setParent(anchor);
		// Simulate libwayland_blur.so marking the popover as wp_alpha_modifier_v1 capable
		popover.add_css_class('compositor-alpha');

		const detach = animatePopover({ openDurationMs: 180, closeDurationMs: 120 })({ widget: popover });
		assert.equal(typeof detach, 'function');

		// 1. Open popover -> verifies directional class + hidden .blur-alpha-driver injection (no alpha² dimming!)
		popover.popup();
		assert.equal(origPopupCalls, 1);
		assert.equal(popover.has_css_class('pop-from-bottom'), true);
		assert.equal(popover.has_css_class('pop-from-top'), false);
		assert.equal(popover.has_css_class('compositor-alpha-driven'), true);
		assert.equal(childBox._children.length, 1);
		const driver = childBox._children[0];
		assert.equal(driver.has_css_class('blur-alpha-driver'), true);
		assert.equal(driver._visible, false);
		assert.equal(driver._canTarget, false);

		// Drive open spring to settle at 1.0 (widget opacity stays at 1.0 while driver animates!)
		let nowUs = 1_000_000;
		for (let i = 0; i < 60; i++) {
			nowUs += 8_000; // 125 Hz frames
			popover.stepFrame(nowUs);
		}
		assert.equal(popover._opacity, 1, 'popover widget opacity must remain 1.0 under compositor-alpha');
		assert.equal(driver._opacity, 1, 'alpha driver settles to 1.0');
		assert.equal(popover.has_css_class('pop-open'), true);

		// 2. Trigger animated close, step partway through, then interrupt with popup()!
		popover.popdown();
		assert.equal(origPopdownCalls, 0, 'animated close must defer origPopdown until fade completes');
		assert.equal(popover.has_css_class('pop-closing'), true);
		for (let i = 0; i < 6; i++) {
			nowUs += 8_000;
			popover.stepFrame(nowUs);
		}
		const midCloseAlpha = driver._opacity;
		assert.ok(midCloseAlpha > 0.05 && midCloseAlpha < 0.95, `expected mid-flight alpha, got ${midCloseAlpha}`);

		// Interrupt mid-flight close with popup()!
		popover.popup();
		assert.equal(origPopdownCalls, 0, 'interrupting close must never fire origPopdown');
		assert.equal(popover.has_css_class('pop-closing'), false);
		assert.equal(popover.has_css_class('pop-open'), true);

		// Step frames to verify smooth spring recovery back to 1.0
		for (let i = 0; i < 60; i++) {
			nowUs += 8_000;
			popover.stepFrame(nowUs);
		}
		assert.equal(driver._opacity, 1);
		assert.equal(origPopdownCalls, 0);

		// 3. Complete a real close and verify origPopdown fires AND driver resets after popdown
		popover.popdown();
		for (let i = 0; i < 60; i++) {
			nowUs += 8_000;
			popover.stepFrame(nowUs);
		}
		assert.equal(origPopdownCalls, 1, 'completed close calls origPopdown once');
		assert.equal(popover.has_css_class('pop-closing'), false);

		// 4. Change position to RIGHT and reopen -> directional class switches to pop-from-left
		position = Gtk.PositionType.RIGHT;
		popover.popup();
		assert.equal(popover.has_css_class('pop-from-left'), true);
		assert.equal(popover.has_css_class('pop-from-bottom'), false);

		detach();
		assert.equal(childBox._children.length, 0, 'detach cleans up injected alpha driver');
	} finally {
		resetGINamespaces();
		desktopStyle.animationDurationFactor = 1.0;
	}
});

test('M2b. animatePopover({ compositorDriven: true }) delegates xdg_popup animations to compositor shaders', async () => {
	const mod = await loadMotionBundle();
	const { desktopStyle, animatePopover, resetGINamespaces } = mod;
	const { Gtk } = registerMockGI(mod);

	try {
		desktopStyle.animationDurationFactor = 1.0;

		const position = Gtk.PositionType.TOP;
		let origPopdownCalls = 0;
		let origPopupCalls = 0;
		const childBox = createMockWidget({ add_overlay: undefined, remove_overlay: undefined });
		const popover = createMockWidget({
			get_position: () => position,
			get_child: () => childBox,
			get_root: () => null,
			popup() {
				origPopupCalls += 1;
				popover.set_mapped(true);
				popover.emit('map');
			},
			popdown() {
				origPopdownCalls += 1;
				popover.set_mapped(false);
				popover.emit('unmap');
			}
		});
		popover.add_css_class('compositor-alpha');
		popover.add_css_class('pop-hidden');

		const detach = animatePopover({
			openDurationMs: 185,
			closeDurationMs: 120,
			compositorDriven: true
		})({ widget: popover });
		assert.equal(typeof detach, 'function');

		// Attach clears .pop-hidden immediately and keeps full opacity 1.0
		assert.equal(popover.has_css_class('pop-hidden'), false);
		assert.equal(popover.get_opacity(), 1);
		assert.equal(popover.has_css_class('compositor-alpha-driven'), false);

		// popup() sets directional class + pop-open without injecting blur-alpha-driver
		popover.popup();
		assert.equal(origPopupCalls, 1);
		assert.equal(popover.has_css_class('pop-from-bottom'), true);
		assert.equal(popover.has_css_class('pop-open'), true);
		assert.equal(popover.has_css_class('pop-hidden'), false);
		assert.equal(popover.has_css_class('pop-animating'), false);
		assert.equal(popover.get_opacity(), 1);
		assert.equal(childBox._children.length, 0);

		// popdown() calls origPopdown() synchronously with zero close delay or .pop-closing
		popover.popdown();
		assert.equal(origPopdownCalls, 1);
		assert.equal(popover.has_css_class('pop-closing'), false);
		assert.equal(popover.has_css_class('pop-hidden'), false);
		assert.equal(popover.get_opacity(), 1);

		detach();
	} finally {
		resetGINamespaces();
		desktopStyle.animationDurationFactor = 1.0;
	}
});

test('M2c. animatePopover({ compositorDriven: true }) dismisses autohide popovers on same-client outside press', async () => {
	const mod = await loadMotionBundle();
	const { desktopStyle, animatePopover, resetGINamespaces } = mod;
	const { Gtk } = registerMockGI(mod);

	function makeCtrlHost(extra = {}) {
		const controllers = [];
		return {
			...createMockWidget({
				...extra,
				add_controller(ctrl) {
					controllers.push(ctrl);
				},
				remove_controller(ctrl) {
					const idx = controllers.indexOf(ctrl);
					if (idx >= 0) controllers.splice(idx, 1);
				}
			}),
			_controllers: controllers
		};
	}

	const gestureSignals = new Map();
	class MockGestureClick {
		constructor(opts = {}) {
			this.opts = opts;
			this.phase = null;
			this.claimed = false;
			this._signals = new Map();
			let nextId = 1;
			this.connect = (sig, cb) => {
				const id = nextId++;
				if (!this._signals.has(sig)) this._signals.set(sig, new Map());
				this._signals.get(sig).set(id, cb);
				gestureSignals.set(this, this._signals);
				return id;
			};
			this.disconnect = (id) => {
				for (const m of this._signals.values()) m.delete(id);
			};
			this.set_propagation_phase = (p) => {
				this.phase = p;
			};
			this.set_state = (st) => {
				if (st === Gtk.EventSequenceState.CLAIMED) this.claimed = true;
			};
			this.emitPressed = (n, x, y, evSurface = null) => {
				this.get_current_event = () =>
					evSurface ? { get_surface: () => evSurface } : null;
				const m = this._signals.get('pressed');
				if (!m) return;
				for (const cb of [...m.values()]) cb(this, n, x, y);
			};
		}
	}

	const toplevelItems = [];
	const toplevelSignals = new Map();
	let nextTlSigId = 1;
	const toplevelModel = {
		get_n_items: () => toplevelItems.length,
		get_item: (i) => toplevelItems[i] ?? null,
		connect(sig, cb) {
			const id = nextTlSigId++;
			if (!toplevelSignals.has(sig)) toplevelSignals.set(sig, new Map());
			toplevelSignals.get(sig).set(id, cb);
			return id;
		},
		disconnect(id) {
			for (const m of toplevelSignals.values()) m.delete(id);
		},
		_add(win) {
			toplevelItems.push(win);
			const m = toplevelSignals.get('items-changed');
			if (m) {
				for (const cb of [...m.values()]) cb(toplevelModel, toplevelItems.length - 1, 0, 1);
			}
		}
	};

	Gtk.GestureClick = MockGestureClick;
	Gtk.PropagationPhase = { CAPTURE: 1 };
	Gtk.PickFlags = { DEFAULT: 0 };
	Gtk.EventSequenceState = { CLAIMED: 1 };
	Gtk.Window = { get_toplevels: () => toplevelModel };

	try {
		desktopStyle.animationDurationFactor = 1.0;

		const rootSurface = { id: 'bar-surf' };
		const dockSurface = { id: 'dock-surf' };
		const popupSurface = { id: 'popup-surf' };

		const pillChild = createMockWidget();
		pillChild.add_css_class('shell-pill');
		const rootWin = makeCtrlHost({
			get_surface: () => rootSurface,
			pick: (x, y) => (x >= 10 && x <= 50 && y >= 0 && y <= 32 ? pillChild : rootWin)
		});
		pillChild._setParent(rootWin);

		const dockWin = makeCtrlHost({
			get_surface: () => dockSurface
		});
		toplevelItems.push(rootWin, dockWin);

		let autohide = true;
		let origPopdownCalls = 0;
		const popover = createMockWidget({
			get_position: () => Gtk.PositionType.TOP,
			get_root: () => rootWin,
			get_autohide: () => autohide,
			set_autohide(v) {
				autohide = Boolean(v);
			},
			get_visible: () => popover.get_mapped(),
			popup() {
				popover.set_mapped(true);
				popover.emit('map');
			},
			popdown() {
				origPopdownCalls += 1;
				popover.set_mapped(false);
				popover.emit('unmap');
			}
		});

		const detach = animatePopover({ compositorDriven: true })({ widget: popover });

		// 1. autohide=true: mapping attaches CAPTURE GestureClick to root & sibling toplevel windows
		popover.popup();
		assert.equal(rootWin._controllers.length, 1);
		assert.equal(dockWin._controllers.length, 1);
		assert.equal(rootWin._controllers[0].phase, Gtk.PropagationPhase.CAPTURE);

		// Press inside popup's own GdkSurface must not dismiss even if routed to rootWin
		rootWin._controllers[0].emitPressed(1, 200, 10, popupSurface);
		assert.equal(origPopdownCalls, 0);

		// Press on a .shell-pill child inside rootWin does NOT dismiss
		rootWin._controllers[0].emitPressed(1, 25, 16, rootSurface);
		assert.equal(origPopdownCalls, 0);

		// Press on empty space of rootWin calls origPopdown() and detaches controllers
		rootWin._controllers[0].emitPressed(1, 200, 16, rootSurface);
		assert.equal(origPopdownCalls, 1);
		assert.equal(popover.get_mapped(), false);
		assert.equal(rootWin._controllers.length, 0);
		assert.equal(dockWin._controllers.length, 0);

		// 2. Reopen, dynamically add another window via items-changed, press sibling window without claiming
		popover.popup();
		assert.equal(rootWin._controllers.length, 1);
		assert.equal(dockWin._controllers.length, 1);

		const lateSurface = { id: 'late-surf' };
		const lateWin = makeCtrlHost({ get_surface: () => lateSurface });
		toplevelModel._add(lateWin);
		assert.equal(lateWin._controllers.length, 1);

		const lateCtrl = lateWin._controllers[0];
		lateCtrl.emitPressed(1, 40, 20, lateSurface);
		assert.equal(origPopdownCalls, 2);
		assert.equal(lateCtrl.claimed, false, 'sibling window capture controller must NOT claim sequence');
		assert.equal(rootWin._controllers.length, 0);
		assert.equal(dockWin._controllers.length, 0);
		assert.equal(lateWin._controllers.length, 0);

		// 3. autohide=false (e.g. dock/tab-bar hover previews): attaches ZERO outside-dismiss controllers
		autohide = false;
		popover.popup();
		assert.equal(rootWin._controllers.length, 0);
		assert.equal(dockWin._controllers.length, 0);
		assert.equal(lateWin._controllers.length, 0);

		detach();
		assert.equal(rootWin._controllers.length, 0);
	} finally {
		resetGINamespaces();
		desktopStyle.animationDurationFactor = 1.0;
	}
});

test('M3. createModalTransition uses monotonic VSync clock, scales durations, and reverses cleanly mid-close', async () => {
	const mod = await loadMotionBundle();
	const { desktopStyle, createModalTransition, resetGINamespaces } = mod;
	const { GLib } = registerMockGI(mod);

	try {
		desktopStyle.animationDurationFactor = 1.0;

		let isOpen = false;
		let windowVisible = false;
		let entered = false;
		let closing = false;
		let hiddenCount = 0;

		const transition = createModalTransition(
			{
				getOpen: () => isOpen,
				setWindowVisible: (v) => (windowVisible = v),
				getWindowVisible: () => windowVisible,
				setEntered: (v) => (entered = v),
				setClosing: (v) => (closing = v),
				getClosing: () => closing
			},
			{
				enterDurationMs: 180,
				exitDurationMs: 140,
				onHidden: () => {
					hiddenCount += 1;
				}
			}
		);

		const scrim = createMockWidget();
		const overlay = createMockWidget({ get_child: () => scrim });
		const dialog = createMockWidget();
		const win = createMockWidget({ get_child: () => overlay });
		win.add_css_class('compositor-alpha');

		isOpen = true;
		transition.syncOpen(true);
		assert.equal(windowVisible, true);
		assert.equal(entered, false);

		const detachDialog = transition.attachDialog({ widget: dialog });
		const detachWin = transition.attachWindow({ widget: win });

		// Emit map -> requires 2 frame ticks before committing entered
		win.set_mapped(true);
		win.emit('map');
		assert.equal(overlay._overlays.length, 1);
		const driver = overlay._overlays[0];
		assert.equal(driver.has_css_class('blur-alpha-driver'), true);
		assert.equal(dialog.has_css_class('compositor-alpha-surface'), true);
		assert.equal(scrim.has_css_class('compositor-alpha-surface'), true);

		let nowUs = 2_000_000;
		GLib._setMonotonicUs(nowUs);
		win.stepFrame(nowUs);
		assert.equal(entered, false, 'frame 1 lets GTK commit un-entered state');
		nowUs += 6_000;
		GLib._setMonotonicUs(nowUs);
		win.stepFrame(nowUs);
		assert.equal(entered, true, 'frame 2 commits entered and starts compositor alpha ramp');

		// Step halfway through enter (90ms) using monotonic frame clock
		nowUs += 10_000;
		win.stepFrame(nowUs); // startUs anchor
		nowUs += 90_000;
		win.stepFrame(nowUs);
		assert.ok(driver._opacity > 0.5 && driver._opacity < 1.0, `expressive ease midpoint: ${driver._opacity}`);

		// Finish enter
		nowUs += 120_000;
		win.stepFrame(nowUs);
		assert.equal(driver._opacity, 1);

		// Start closing, step halfway, then reopen mid-flight!
		isOpen = false;
		transition.syncOpen(false);
		assert.equal(closing, true);
		assert.equal(windowVisible, true);
		nowUs += 10_000;
		win.stepFrame(nowUs); // exit startUs anchor
		nowUs += 90_000;
		win.stepFrame(nowUs);
		assert.ok(driver._opacity < 0.9 && driver._opacity > 0, `mid-exit alpha: ${driver._opacity}`);

		// Mid-flight reopen cancels close timer and smoothly reverses back to 1
		isOpen = true;
		transition.syncOpen(true);
		assert.equal(closing, false);
		assert.equal(entered, true);
		assert.equal(windowVisible, true);
		assert.equal(hiddenCount, 0);

		nowUs += 10_000;
		win.stepFrame(nowUs);
		nowUs += 220_000;
		win.stepFrame(nowUs);
		assert.equal(driver._opacity, 1);

		// Reduced motion (factor = 0) closes immediately with zero timer delay
		desktopStyle.animationDurationFactor = 0;
		isOpen = false;
		transition.syncOpen(false);
		assert.equal(windowVisible, false);
		assert.equal(closing, false);
		assert.equal(hiddenCount, 1);

		detachWin();
		detachDialog();
		transition.dispose();
	} finally {
		resetGINamespaces();
		desktopStyle.animationDurationFactor = 1.0;
	}
});

test('M4. Source and CSS motion polish invariants hold across all core surfaces', () => {
	const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

	// SharedPopoverHost uses animatePopover + conditional CROSSFADE only while open
	const popHost = read('src/modules/bar/SharedPopoverHost.svelte');
	assert.match(popHost, /animatePopover\(/);
	assert.match(popHost, /set_visible_child_full/);
	assert.match(popHost, /CROSSFADE/);

	// LauncherOverlay migrated to createModalTransition (no legacy manual timers)
	const launcher = read('src/modules/launcher/LauncherOverlay.svelte');
	assert.match(launcher, /createModalTransition\(/);
	assert.doesNotMatch(launcher, /attachLauncherWindow|closeBlurTimer/);

	// Dock preview popover animated; no competing CSS launch hop on .dock-icon-visual
	const dockSvelte = read('src/modules/dock/DockSurface.svelte');
	assert.match(dockSvelte, /animatePopover\(/);
	const dockCss = read('src/modules/dock/style.css');
	assert.doesNotMatch(dockCss, /@keyframes\s+dock-launch-hop/);

	// NotificationsOverlay & DisplaysPanel must NOT immediately unmount children inside <revealer>
	const notifOverlay = read('src/modules/notifications/NotificationsOverlay.svelte');
	assert.doesNotMatch(
		notifOverlay,
		/<revealer\b[^>]*reveal-child=\{isGroupExpanded\}[^>]*>\s*\{#if\s+isGroupExpanded\}/s
	);
	const displaysPanel = read('src/modules/displays/DisplaysPanel.svelte');
	assert.doesNotMatch(
		displaysPanel,
		/<revealer\b[^>]*reveal-child=\{nightLight\.enabled && nightLightExpanded\}[^>]*>\s*\{#if\s+nightLight\.enabled && nightLightExpanded\}/s
	);

	// UndoToast smoothly animates entrance
	const undoToast = read('src/ui/components/UndoToast.svelte');
	assert.match(undoToast, /animateMount\(\{\s*fromClass:\s*'shell-toast-enter'/);

	// wayland_blur.c supports wp_alpha_modifier_v1 on both GtkWindow and GtkPopover
	const blurC = read('src/gtk/blur/wayland_blur.c');
	assert.match(blurC, /GTK_IS_POPOVER\(/);
	assert.match(blurC, /gtk_popover_get_child/);

	// tokens.css & a11y.css define and zero all 5 motion duration tokens + scale
	const tokensCss = read('src/styles/tokens.css');
	for (const tok of [
		'--shell-anim-scale',
		'--shell-dur-micro',
		'--shell-dur-fast',
		'--shell-dur-med',
		'--shell-dur-slow',
		'--shell-dur-exit'
	]) {
		assert.ok(tokensCss.includes(tok), `tokens.css missing ${tok}`);
	}
	const a11yCss = read('src/styles/a11y.css');
	assert.match(a11yCss, /--shell-anim-scale:\s*0/);
	assert.match(a11yCss, /--shell-dur-exit:\s*0ms/);
});
