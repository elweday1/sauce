import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

test('4. Perceptual wallpaper palette extractor derives balanced hex accents using in-repo gtk/theme engine', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-palette-'));
	const outFile = path.join(tmpDir, 'palette.mjs');
	await esbuild.build({
		entryPoints: [path.join(root, 'src', 'ui', 'lib', 'palette-extract.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'node',
		external: ['gi://*'],
		plugins: [
			{
				name: 'resolve-in-repo-gtk',
				setup(build) {
					build.onResolve({ filter: /^svelte-gjs$/ }, () => ({
						path: path.join(root, 'src', 'gtk', 'index.ts')
					}));
					build.onResolve({ filter: /^svelte-gjs\/(.+)$/ }, (args) => ({
						path: path.join(root, 'src', 'gtk', args.path.slice('svelte-gjs/'.length), 'index.ts')
					}));
				}
			}
		]
	});

	try {
		const mod = await import(pathToFileURL(outFile).href);
		const [h, s, l] = mod.rgbToHsl(220, 60, 60);
		assert.ok((h >= 0 && h <= 10) || h >= 350);
		assert.ok(s > 0.6);
		assert.ok(l > 0.45 && l < 0.65);

		assert.equal(mod.hslToHex(0, 1, 0.5), '#ff0000');

		// 16x16 vivid teal-blue buffer
		const w = 16;
		const hPx = 16;
		const buf = new Uint8Array(w * hPx * 4);
		for (let i = 0; i < w * hPx; i++) {
			buf[i * 4 + 0] = 36;
			buf[i * 4 + 1] = 158;
			buf[i * 4 + 2] = 190;
			buf[i * 4 + 3] = 255;
		}
		const patch = mod.extractPaletteFromPixels(buf, w, hPx, 4, w * 4);
		assert.ok(patch, 'should extract palette from vivid buffer');
		assert.ok(patch.hue >= 180 && patch.hue <= 205, `expected teal hue, got ${patch.hue}`);
		assert.match(patch.primary, /^#[0-9a-f]{6}$/);
		assert.match(patch.secondary, /^#[0-9a-f]{6}$/);
		assert.match(patch.primaryContainer, /^#[0-9a-f]{6}$/);
		assert.equal(patch.info, patch.primary);

		// Pure gray buffer returns null gracefully
		const gray = new Uint8Array(w * hPx * 3).fill(128);
		assert.equal(mod.extractPaletteFromPixels(gray, w, hPx, 3, w * 3), null);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
