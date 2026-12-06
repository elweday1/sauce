import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadPopupAnimationsModule() {
	const files = new Map();
	const dirs = new Map([
		[
			'/mock-config/niri/shaders',
			[
				{ name: 'aurora-popup-open.glsl', path: '/mock-config/niri/shaders/aurora-popup-open.glsl', kind: 'file' },
				{ name: 'aurora-popup-close.glsl', path: '/mock-config/niri/shaders/aurora-popup-close.glsl', kind: 'file' },
				{ name: 'custom-fx-popup-open.glsl', path: '/mock-config/niri/shaders/custom-fx-popup-open.glsl', kind: 'file' },
				{ name: 'unrelated-window.glsl', path: '/mock-config/niri/shaders/unrelated-window.glsl', kind: 'file' }
			]
		]
	]);
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/modules/niri/popup-animations.ts')],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false,
		plugins: [
			{
				name: 'stub-sys-for-popup-anim-test',
				setup(build) {
					build.onResolve({ filter: /^#sys\/desktop$/ }, () => ({
						path: '#sys/desktop',
						namespace: 'stub'
					}));
					build.onResolve({ filter: /^#sys\/fs$/ }, () => ({
						path: '#sys/fs',
						namespace: 'stub'
					}));
					build.onLoad({ filter: /^#sys\/desktop$/, namespace: 'stub' }, () => ({
						contents: `
							export const paths = {
								config: (...parts) => '/mock-config/' + parts.join('/'),
								join: (...parts) => parts.join('/').replace(/\\/+/g, '/')
							};
						`,
						loader: 'js'
					}));
					build.onLoad({ filter: /^#sys\/fs$/, namespace: 'stub' }, () => ({
						contents: `
							const files = globalThis.__mockPopupAnimFiles;
							const dirs = globalThis.__mockPopupAnimDirs;
							export function existsSync(p) { return files.has(p) || dirs.has(p); }
							export function listDirSync(p) { return dirs.get(p) ?? []; }
							export function readTextSync(p) { return files.get(p) ?? ''; }
							export function writeTextSync(p, content) { files.set(p, String(content)); }
						`,
						loader: 'js'
					}));
				}
			}
		]
	});

	globalThis.__mockPopupAnimFiles = files;
	globalThis.__mockPopupAnimDirs = dirs;
	const code = result.outputFiles[0].text;
	const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
	const mod = await import(dataUrl);
	return { mod, files, dirs };
}

test('Niri popup-animations discovers packs dynamically and applies theme shader assets without hardcoding', async () => {
	const { mod, files } = await loadPopupAnimationsModule();
	try {
		const {
			discoverPopupShaderPacks,
			listPopupAnimPresets,
			isValidPopupAnimSelection,
			buildPopupAnimKdl,
			getPopupAnimKdlPath,
			readCurrentPopupAnimPreset,
			applyPopupAnimSelection,
			hasStrayTopLevelAnimDirectives,
			sanitizePopupAnimKdl
		} = mod;

		// 1. Dynamic shader pack discovery (sorted alphabetically, ignores unrelated shaders)
		const packs = discoverPopupShaderPacks();
		assert.deepEqual(
			packs.map((p) => p.id),
			['aurora', 'custom-fx']
		);
		assert.equal(packs[0].openShaderPath, '/mock-config/niri/shaders/aurora-popup-open.glsl');
		assert.equal(packs[0].closeShaderPath, '/mock-config/niri/shaders/aurora-popup-close.glsl');
		assert.equal(packs[1].closeShaderPath, undefined);

		const list = listPopupAnimPresets();
		assert.deepEqual(
			list.map((p) => p.id),
			['theme', 'off', 'aurora', 'custom-fx']
		);
		assert.equal(isValidPopupAnimSelection('theme'), true);
		assert.equal(isValidPopupAnimSelection('off'), true);
		assert.equal(isValidPopupAnimSelection('aurora'), true);
		assert.equal(isValidPopupAnimSelection('nonexistent'), false);

		// 2. Built-in 'off' and feel:'instant' disable popup animations cleanly
		const offKdl = buildPopupAnimKdl({ id: 'off', off: true });
		assert.match(offKdl, /popup-open\s*\{\s*off\s*\}/s);
		assert.match(offKdl, /popup-close\s*\{\s*off\s*\}/s);
		assert.equal(hasStrayTopLevelAnimDirectives(offKdl), false);

		// 3. 'theme' applies shader assets provided by the active theme manifest + feel
		const themeCtx = {
			openShaderPath: '/themes/custom/assets/pop-open.glsl',
			closeShaderPath: '/themes/custom/assets/pop-close.glsl',
			feel: 'bouncy'
		};
		assert.equal(readCurrentPopupAnimPreset(), 'theme');
		assert.equal(applyPopupAnimSelection('theme', themeCtx), true);
		const themeKdl = files.get(getPopupAnimKdlPath()) ?? '';
		assert.match(themeKdl, /\/\/ preset: theme/);
		assert.match(themeKdl, /\/themes\/custom\/assets\/pop-open\.glsl/);
		assert.match(themeKdl, /\/themes\/custom\/assets\/pop-close\.glsl/);
		assert.match(themeKdl, /damping-ratio=0\.55/);

		// Theme with instant feel disables compositor shaders
		assert.equal(applyPopupAnimSelection('theme', { feel: 'instant' }), true);
		assert.match(files.get(getPopupAnimKdlPath()) ?? '', /popup-open\s*\{\s*off\s*\}/s);

		// 4. Selecting a discovered pack uses its discovered GLSL files
		assert.equal(applyPopupAnimSelection('aurora', themeCtx), true);
		assert.equal(readCurrentPopupAnimPreset(), 'aurora');
		const auroraKdl = files.get(getPopupAnimKdlPath()) ?? '';
		assert.match(auroraKdl, /aurora-popup-open\.glsl/);
		assert.match(auroraKdl, /aurora-popup-close\.glsl/);
		assert.equal(hasStrayTopLevelAnimDirectives(auroraKdl), false);

		// 5. Sanitizer strips stray top-level off/slowdown while preserving selection + theme assets
		assert.equal(applyPopupAnimSelection('theme', themeCtx), true);
		const cleanTheme = files.get(getPopupAnimKdlPath()) ?? '';
		const corrupted = cleanTheme.replace(/\n\}\s*$/, '\n    off\n    slowdown 0.1\n}\n');
		assert.equal(hasStrayTopLevelAnimDirectives(corrupted), true);
		files.set(getPopupAnimKdlPath(), corrupted);
		assert.equal(sanitizePopupAnimKdl(themeCtx), true);
		const sanitized = files.get(getPopupAnimKdlPath()) ?? '';
		assert.equal(hasStrayTopLevelAnimDirectives(sanitized), false);
		assert.match(sanitized, /\/\/ preset: theme/);
		assert.match(sanitized, /\/themes\/custom\/assets\/pop-open\.glsl/);
		assert.equal(sanitizePopupAnimKdl(themeCtx), false);
	} finally {
		delete globalThis.__mockPopupAnimFiles;
		delete globalThis.__mockPopupAnimDirs;
	}
});
