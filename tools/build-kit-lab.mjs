import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildGjsBundle, findUnsupportedGtk4CssWarnings } from '../src/gtk/build/esbuild-plugin.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const KIT_DIR = path.join(ROOT, 'src', 'kit');

async function resolveKitModule(subpath) {
	const cleaned = subpath.replace(/^\/+/, '');
	const base = path.join(KIT_DIR, cleaned);
	const candidates = cleaned
		? [base, `${base}.ts`, `${base}.svelte.ts`, `${base}.svelte`, path.join(base, 'index.ts')]
		: [path.join(KIT_DIR, 'index.ts')];

	for (const candidate of candidates) {
		try {
			const st = await fs.stat(candidate);
			if (st.isFile()) return candidate;
		} catch {
			// continue
		}
	}
	return null;
}

const kitAliasPlugin = {
	name: 'sauce-kit-alias',
	setup(build) {
		build.onResolve({ filter: /^#kit(\/.*)?$/ }, async (args) => {
			const sub = args.path.slice('#kit'.length);
			const resolved = await resolveKitModule(sub);
			if (resolved) return { path: resolved };
			return undefined;
		});
	}
};

async function main() {
	const entryPoint = path.join(KIT_DIR, 'lab', 'main.ts');
	const outfile = path.join(ROOT, 'dist', 'kit-lab.mjs');
	const t0 = performance.now();

	const result = await buildGjsBundle({
		entryPoint,
		outfile,
		extraPlugins: [kitAliasPlugin]
	});

	// Explicitly scan src/kit/kit.css as well (Svelte <style> blocks are already checked by plugin)
	const kitCss = await fs.readFile(path.join(KIT_DIR, 'kit.css'), 'utf8');
	const kitCssWarnings = findUnsupportedGtk4CssWarnings(kitCss, 'src/kit/kit.css');
	const allWarnings = [...(result.warnings ?? []), ...kitCssWarnings];

	for (const w of allWarnings) {
		console.warn(`[warning] ${w.location?.file ?? ''}: ${w.text}`);
	}

	const stat = await fs.stat(outfile);
	const elapsed = Math.round(performance.now() - t0);
	console.log(
		`Built kit-lab in ${elapsed}ms -> ${path.relative(ROOT, outfile)} (${(stat.size / 1024).toFixed(1)} KiB, ${allWarnings.length} warnings)`
	);
	if (kitCssWarnings.length > 0) {
		process.exitCode = 1;
	}
}

await main();
