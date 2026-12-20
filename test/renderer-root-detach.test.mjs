import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('removing a root window tears down subtree before detaching AND still invokes detachChild', async () => {
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-root-detach-'));
	const bundlePath = path.join(tmpDir, 'renderer.mjs');

	try {
		await esbuild.build({
			stdin: {
				contents: `
					export { renderer, setBackend, resetBackend, createRootNode } from '../src/gtk/renderer/renderer.ts';
				`,
				resolveDir: path.join(root, 'test'),
				loader: 'ts',
				sourcefile: path.join(tmpDir, '__entry__.ts')
			},
			outfile: bundlePath,
			bundle: true,
			format: 'esm',
			platform: 'neutral',
			target: 'es2022',
			mainFields: ['svelte', 'module', 'main'],
			conditions: ['svelte-custom-renderer', 'browser', 'module', 'import', 'default'],
			external: ['gi://*', 'system', 'cairo', 'gettext']
		});

		const { renderer, setBackend, resetBackend, createRootNode } = await import(
			pathToFileURL(bundlePath).href
		);

		const events = [];

		const makeWidget = (tag) => ({
			_tag: tag,
			visible: true,
			parent: null,
			get_visible() {
				return this.visible;
			},
			get_parent() {
				return this.parent;
			},
			popdown() {
				events.push(`popdown:${tag}`);
				this.visible = false;
			},
			unparent() {
				events.push(`unparent:${tag}`);
				this.parent = null;
			}
		});

		setBackend({
			createWidget(tag) {
				return {
					widget: makeWidget(tag),
					def: {
						create: () => makeWidget(tag),
						container: tag === 'window' ? 'window' : tag === 'popover' ? 'single' : 'box',
						textMode: 'none',
						isWindow: tag === 'window'
					}
				};
			},
			createTextLabel(text) {
				return { _tag: 'label', label: text };
			},
			setWidgetText() {},
			setCssClasses() {},
			setInlineStyle() {},
			setWidgetProperty() {},
			removeWidgetProperty() {},
			addWidgetEventListener(_node, type) {
				return () => {
					events.push(`unlisten:${type}`);
				};
			},
			attachChild(parentNode, childNode, childWidget) {
				events.push(`attach:${parentNode.tag}->${childNode.tag}`);
				childWidget.parent = parentNode.widget;
			},
			detachChild(parentNode, childNode) {
				events.push(`detach:${parentNode.tag}->${childNode.tag}`);
			},
			reorderChild() {},
			disposeWidget(node) {
				events.push(`dispose:${node.tag}`);
			}
		});

		try {
			const rootNode = createRootNode();
			const win = renderer.createElement('window');
			const pop = renderer.createElement('popover');

			renderer.insert(win, pop, null);
			renderer.insert(rootNode, win, null);
			assert.equal(win.attached, true);

			events.length = 0;
			renderer.remove(win);

			assert.equal(win.attached, false);
			assert.equal(win.parent, null);

			const disposeWinIdx = events.indexOf('dispose:window');
			const unparentPopIdx = events.indexOf('unparent:popover');
			const detachWinIdx = events.indexOf('detach:#root->window');

			assert.notEqual(unparentPopIdx, -1, 'popover inside window must be unparented during teardown');
			assert.notEqual(disposeWinIdx, -1, 'window widget disposer must run');
			assert.notEqual(detachWinIdx, -1, 'root window MUST be detached (hidden/destroyed) on remove');
			assert.ok(
				unparentPopIdx < detachWinIdx && disposeWinIdx < detachWinIdx,
				`subtree teardown must happen before root window detach, got: ${JSON.stringify(events)}`
			);
		} finally {
			resetBackend();
		}
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
