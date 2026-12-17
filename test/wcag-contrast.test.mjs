import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function parseColor(raw) {
	const s = raw.trim();
	const hex = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i);
	if (hex) {
		const h = hex[1];
		if (h.length === 3) {
			return {
				r: parseInt(h[0] + h[0], 16),
				g: parseInt(h[1] + h[1], 16),
				b: parseInt(h[2] + h[2], 16),
				a: 1
			};
		}
		return {
			r: parseInt(h.slice(0, 2), 16),
			g: parseInt(h.slice(2, 4), 16),
			b: parseInt(h.slice(4, 6), 16),
			a: h.length === 8 ? parseInt(h.slice(6, 8), 16) / 255 : 1
		};
	}
	const rgba = s.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i);
	if (rgba) {
		return {
			r: Number(rgba[1]),
			g: Number(rgba[2]),
			b: Number(rgba[3]),
			a: rgba[4] !== undefined ? Number(rgba[4]) : 1
		};
	}
	return null;
}

function compositeOver(fg, bg) {
	const a = fg.a;
	return {
		r: fg.r * a + bg.r * (1 - a),
		g: fg.g * a + bg.g * (1 - a),
		b: fg.b * a + bg.b * (1 - a),
		a: 1
	};
}

function relLuminance(c) {
	const chan = (v) => {
		const s = v / 255;
		return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
	};
	return 0.2126 * chan(c.r) + 0.7152 * chan(c.g) + 0.0722 * chan(c.b);
}

function contrastRatio(fg, bg) {
	const effFg = fg.a < 1 ? compositeOver(fg, bg) : fg;
	const l1 = relLuminance(effFg);
	const l2 = relLuminance(bg);
	return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function extractCssVars(cssText) {
	const stripped = cssText.replace(/\/\*[\s\S]*?\*\//g, '');
	const map = {};
	const re = /(--shell-[a-z0-9-]+)\s*:\s*([^;]+);/gi;
	let m;
	while ((m = re.exec(stripped)) !== null) {
		map[m[1]] = m[2].trim();
	}
	return map;
}

function resolveColorVar(vars, name, depth = 0) {
	if (depth > 8) return null;
	const raw = vars[name];
	if (!raw) return null;
	const varRef = raw.match(/^var\(\s*(--shell-[a-z0-9-]+)\s*(?:,\s*([^)]+))?\)$/i);
	if (varRef) {
		return resolveColorVar(vars, varRef[1], depth + 1) ?? (varRef[2] ? parseColor(varRef[2]) : null);
	}
	return parseColor(raw);
}

test('14. All JSON-first themes meet WCAG 2.1 AA (>=4.5:1) in dark and light modes', async () => {
	const { compileThemeManifestCss, resolveThemeAxes } = await import('../src/host/theme-compiler.ts');
	const baseTokens = extractCssVars(
		fs.readFileSync(path.join(root, 'src', 'styles', 'tokens.css'), 'utf8')
	);
	const themesRoot = path.join(root, 'presets', 'style', 'themes');
	const themeIds = fs
		.readdirSync(themesRoot, { withFileTypes: true })
		.filter((d) => d.isDirectory() && fs.existsSync(path.join(themesRoot, d.name, 'theme.json')))
		.map((d) => d.name)
		.sort();
	assert.ok(themeIds.length > 0, 'Expected at least one JSON-first theme under presets/style/themes/');

	for (const id of themeIds) {
		const manifest = JSON.parse(
			fs.readFileSync(path.join(themesRoot, id, 'theme.json'), 'utf8')
		);
		const axes = resolveThemeAxes(manifest);
		for (const mode of ['dark', 'light']) {
			const pal = manifest.palette?.[mode];
			assert.ok(pal, `${id} (${mode}): missing palette`);
			const compiled = compileThemeManifestCss(axes, pal, false);
			const vars = { ...baseTokens, ...extractCssVars(compiled) };
			const solidBg = resolveColorVar(vars, '--shell-surface-solid');
			assert.ok(solidBg, `${id} (${mode}): missing --shell-surface-solid`);

			const pairs = [
				['--shell-fg', '--shell-surface-solid'],
				['--shell-fg-muted', '--shell-surface-solid'],
				['--shell-on-primary', '--shell-primary']
			];
			for (const [fgKey, bgKey] of pairs) {
				const fg = resolveColorVar(vars, fgKey);
				const bgRaw = resolveColorVar(vars, bgKey);
				assert.ok(fg, `${id} (${mode}): could not resolve ${fgKey}`);
				assert.ok(bgRaw, `${id} (${mode}): could not resolve ${bgKey}`);
				const bg = bgRaw.a < 1 ? compositeOver(bgRaw, solidBg) : bgRaw;
				const ratio = contrastRatio(fg, bg);
				assert.ok(
					ratio >= 4.5,
					`${id} (${mode}): ${fgKey} on ${bgKey} contrast ${ratio.toFixed(2)}:1 < 4.5:1`
				);
			}
		}
	}
});

test('15. Zero `outline: none` focus-ring suppression across all styles and module CSS', () => {
	const cssFiles = [];
	const walk = (dir) => {
		for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
			const full = path.join(dir, ent.name);
			if (ent.isDirectory()) walk(full);
			else if (ent.name.endsWith('.css')) cssFiles.push(full);
		}
	};
	walk(path.join(root, 'src', 'styles'));
	walk(path.join(root, 'src', 'modules'));

	assert.ok(cssFiles.length >= 25, `Expected modular CSS files, found ${cssFiles.length}`);
	for (const file of cssFiles) {
		const raw = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
		assert.equal(
			/\boutline\s*:\s*none\b/i.test(raw),
			false,
			`Forbidden "outline: none" found in ${path.relative(root, file)}`
		);
	}
});
