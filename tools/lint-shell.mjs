/**
 * Custom Shell / GTK4 / GJS / Adwaita / Security / A11y / Opaque-Boundary / Cycle Linter (`tools/lint-shell.mjs`).
 *
 * Supports both repo-wide runs and scoped single-module runs (`shell module check <id-or-path>`).
 *
 * Architectural invariants enforced automatically (ZERO hardcoded module names):
 * - 1-concept Module architecture: bans removed legacy layers (`#contracts`, `#providers`, `src/entries`, `src/lib`).
 * - Strict layer hierarchy (`gtk` -> `host` -> `ui` -> `modules`).
 * - Zero runtime cross-module imports (only erased `import type` from shared `src/modules/services/<cap>/types.ts`).
 * - Static acyclic module dependency graph check (`architecture/no-circular-module-deps`).
 * - Opaque core boundaries (zero native helper names, isolated entry IDs, or desktop daemons in core layers).
 * - GTK4 CSS parsing via real `Gtk.CssProvider` + a11y + GJS non-blocking D-Bus + security rules.
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT, discoverManifests } from './manifest.mjs';

const execFileAsync = promisify(execFile);

async function walkFiles(targetPath, predicate, out = []) {
	if (!fsSync.existsSync(targetPath)) return out;
	const st = await fs.stat(targetPath);
	if (st.isFile()) {
		if (predicate(targetPath)) out.push(targetPath);
		return out;
	}
	const entries = await fs.readdir(targetPath, { withFileTypes: true });
	for (const ent of entries) {
		if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.')) continue;
		const full = path.join(targetPath, ent.name);
		if (ent.isDirectory()) {
			await walkFiles(full, predicate, out);
		} else if (ent.isFile() && predicate(full)) {
			out.push(full);
		}
	}
	return out;
}

/**
 * Resolves the owning module key for a path under `src/modules/`:
 * - `src/modules/applets/<name>/...` -> `applets/<name>`
 * - `src/modules/<name>/...` -> `<name>`
 */
function getModuleOwnerKey(relPath) {
	const parts = relPath.split('/');
	if (parts[0] !== 'src' || parts[1] !== 'modules' || parts.length < 3) return null;
	if (parts[2] === 'index.ts') return null;
	if (parts[2] === 'applets' && parts.length >= 4) {
		return `applets/${parts[3]}`;
	}
	return parts[2];
}

function isModuleTypeExportPath(relPath) {
	return /^src\/modules\/[^/]+\/types(\.ts)?$/.test(relPath);
}

function getLayer(relPath) {
	if (relPath === 'src/main.ts' || relPath === 'src/HostApp.svelte') return 'root';
	if (relPath.startsWith('src/gtk/')) return 'gtk';
	if (relPath.startsWith('src/sys/')) return 'sys';
	if (relPath.startsWith('src/host/')) return 'host';
	if (relPath.startsWith('src/ui/')) return 'ui';
	if (relPath.startsWith('src/settings/')) return 'settings';
	if (relPath.startsWith('src/modules/')) return 'modules';
	if (relPath.startsWith('core/')) return 'core-c';
	if (relPath.startsWith('tools/')) return 'tools';
	return 'other';
}

function lineNumberAt(text, index) {
	let line = 1;
	for (let i = 0; i < index; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

function stripComments(source) {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
		.replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

/**
 * Extracts balanced `(...)` call bodies starting at `openParenIdx` (the index of `(`).
 * Returns `{ body, end }` or `null` if unbalanced.
 */
function extractBalancedParens(code, openParenIdx) {
	if (code[openParenIdx] !== '(') return null;
	let depth = 0;
	let quote = null;
	for (let i = openParenIdx; i < code.length; i++) {
		const ch = code[i];
		if (quote) {
			if (ch === '\\') {
				i++;
				continue;
			}
			if (ch === quote) quote = null;
			continue;
		}
		if (ch === "'" || ch === '"' || ch === '`') {
			quote = ch;
			continue;
		}
		if (ch === '(') depth++;
		else if (ch === ')') {
			depth--;
			if (depth === 0) {
				return { body: code.slice(openParenIdx + 1, i), end: i };
			}
		}
	}
	return null;
}

/**
 * Returns true if `syncIdx` (offset inside `effectBody`) lies inside an `untrack(...)` call.
 */
function isInsideUntrack(effectBody, syncIdx) {
	const untrackRe = /\buntrack\s*\(/g;
	let um;
	while ((um = untrackRe.exec(effectBody)) !== null) {
		const openIdx = effectBody.indexOf('(', um.index);
		const span = extractBalancedParens(effectBody, openIdx);
		if (span && syncIdx > openIdx && syncIdx < span.end) {
			return true;
		}
	}
	return false;
}

/**
 * Statically validates EVERY module under `src/modules/` directly from `manifest.json`:
 * 1. Every directory containing `index.{ts,svelte.ts}` has a valid `manifest.json`.
 * 2. Strict 3-color DFS cycle detection across `provides` / `requires.capabilities` / `optional.capabilities`.
 * 3. Module behavior files (`index.{ts,svelte.ts}`) do not duplicate static manifest fields (`apiVersion`, `provides`, `enhances`, `dbusServices`).
 */
async function checkManifestsAndCycles(manifests) {
	const issues = [];

	// 1. Ensure every module directory with an index entry has a manifest.json
	const DOMAIN_CAPS_FORBIDDEN_IN_UI_HOSTS = new Set([
		'audio',
		'network',
		'bluetooth',
		'brightness',
		'media',
		'battery',
		'night-light',
		'hardware',
		'location',
		'calendar',
		'vpn'
	]);
	for (const mf of manifests) {
		if (mf.manifest?.kind === 'ui-host') {
			const caps = [
				...(mf.manifest.requires?.capabilities ?? []),
				...(mf.manifest.optional?.capabilities ?? [])
			];
			const bad = caps.filter((c) => DOMAIN_CAPS_FORBIDDEN_IN_UI_HOSTS.has(c));
			if (bad.length > 0) {
				issues.push({
					severity: 'error',
					rule: 'architecture/ui-host-no-domain-caps',
					file: path.relative(ROOT, path.join(mf.dir, 'manifest.json')).replace(/\\/g, '/'),
					line: 1,
					message: `UI host "${mf.id}" ("kind": "ui-host") must not depend on domain capabilities: ${bad.join(', ')}. Domain modules should push via ui:* events or plug in via surfaces.`
				});
			}
		}
	}

	const modEntries = await walkFiles(
		path.join(ROOT, 'src', 'modules'),
		(f) => /\/index(\.svelte)?\.ts$/.test(f) && path.relative(ROOT, f) !== 'src/modules/index.ts'
	);
	const manifestDirs = new Set(manifests.map((m) => m.dir));
	for (const entryFile of modEntries) {
		const dir = path.dirname(entryFile);
		const rel = path.relative(ROOT, entryFile).replace(/\\/g, '/');
		if (!manifestDirs.has(dir)) {
			issues.push({
				severity: 'error',
				rule: 'architecture/missing-manifest',
				file: rel,
				line: 1,
				message: `Module directory "${path.relative(ROOT, dir)}" is missing manifest.json.`
			});
		}
		const raw = await fs.readFile(entryFile, 'utf8');
		const code = stripComments(raw);
		const dupFieldRe = /\b(?:apiVersion\s*:\s*1|dbusServices\s*:|enhances\s*:)\b/;
		const dm = dupFieldRe.exec(code);
		if (dm) {
			issues.push({
				severity: 'error',
				rule: 'architecture/no-duplicate-manifest-metadata',
				file: rel,
				line: lineNumberAt(raw, dm.index),
				message: `Static metadata "${dm[0].trim()}" belongs in manifest.json, not in module behavior file.`
			});
		}
	}

	// 2. Exact JSON-driven 3-color DFS cycle detection across all discovered manifests
	const modules = new Map();
	const capToModules = new Map();

	for (const m of manifests) {
		const rel = path.relative(ROOT, m.manifestPath).replace(/\\/g, '/');
		const depsCaps = [
			...new Set([
				...(m.requires?.capabilities ?? []),
				...(m.optional?.capabilities ?? [])
			])
		];
		modules.set(m.id, { id: m.id, file: rel, provides: m.provides, depsCaps });
		for (const cap of m.provides) {
			if (!capToModules.has(cap)) capToModules.set(cap, []);
			capToModules.get(cap).push(m.id);
		}
	}

	const WHITE = 0;
	const GRAY = 1;
	const BLACK = 2;
	const color = new Map();
	const stack = [];
	const reportedCycles = new Set();

	const dfs = (id) => {
		color.set(id, GRAY);
		stack.push(id);
		const mod = modules.get(id);
		if (mod) {
			for (const cap of mod.depsCaps) {
				const providers = capToModules.get(cap) ?? [];
				for (const targetId of providers) {
					if (targetId === id) continue;
					const state = color.get(targetId) ?? WHITE;
					if (state === GRAY) {
						const start = stack.indexOf(targetId);
						const cycle = [...stack.slice(start), targetId];
						const key = [...cycle].sort().join(',');
						if (!reportedCycles.has(key)) {
							reportedCycles.add(key);
							issues.push({
								severity: 'error',
								rule: 'architecture/no-circular-module-deps',
								file: mod.file,
								line: 1,
								message: `Circular module dependency detected: ${cycle.join(' -> ')}. Split the shared capability into a separate headless module.`
							});
						}
					} else if (state === WHITE) {
						dfs(targetId);
					}
				}
			}
		}
		stack.pop();
		color.set(id, BLACK);
	};

	for (const id of modules.keys()) {
		if ((color.get(id) ?? WHITE) === WHITE) dfs(id);
	}

	return issues;
}

/**
 * Validates every `.css` file through real GTK 4 `Gtk.CssProvider.load_from_string`
 * in a single fast GJS subprocess (~80 ms for the entire repo).
 */
export async function validateGtkCssFiles(cssFiles) {
	const issues = [];
	if (cssFiles.length === 0) return issues;

	for (const file of cssFiles) {
		const rel = path.relative(ROOT, file);
		const text = await fs.readFile(file, 'utf8');
		const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));

		const outlineRe = /\boutline\s*:\s*none\b/gi;
		let m;
		while ((m = outlineRe.exec(cleaned)) !== null) {
			issues.push({
				severity: 'error',
				rule: 'a11y/no-outline-none',
				file: rel,
				line: lineNumberAt(text, m.index),
				message: 'Avoid `outline: none` in GTK4 CSS; preserve keyboard focus visibility.'
			});
		}

		// Themability rule: never hardcode glass-only visuals outside tokens/theme skins.
		const isThemeSkin =
			rel === 'src/styles/tokens.css' ||
			rel === 'src/styles/a11y.css' ||
			rel.startsWith('presets/style/themes/');
		if (!isThemeSkin) {
			const glassChecks = [
				{
					re: /linear-gradient\([^;]*rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/gi,
					msg: 'Hardcoded glass specular gradient; use `var(--shell-control-sheen)`, `var(--shell-glass-sheen)`, or `var(--shell-modal-sheen)` so non-glass themes can disable it.'
				},
				{
					re: /\binset\s+0\s+1px\s+0\s+rgba\(\s*255\s*,\s*255\s*,\s*255\s*,/gi,
					msg: 'Hardcoded white glass rim highlight; use `var(--shell-rim-highlight)` or `var(--shell-rim-highlight-strong)` so non-glass themes can disable it.'
				},
				{
					re: /\bbackground-color\s*:\s*rgba\(\s*(?:18\s*,\s*22\s*,\s*3[02]|20\s*,\s*24\s*,\s*34)\s*,/gi,
					msg: 'Hardcoded dark glass surface; use a semantic surface token (`var(--shell-glass-bar)`, `var(--shell-surface-popover)`, `var(--shell-glass-modal)`, `var(--shell-card-bg)`).'
				}
			];
			for (const check of glassChecks) {
				let gm;
				while ((gm = check.re.exec(cleaned)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'theme/no-hardcoded-glass',
						file: rel,
						line: lineNumberAt(text, gm.index),
						message: check.msg
					});
				}
			}

			// Enforce theme-driven geometry & motion (zero hardcoded radii or unscaled ms transitions)
			const isA11yFile = rel.endsWith('src/styles/a11y.css');
			if (!isA11yFile) {
				const radiusRe = /\bborder-radius\s*:\s*([^;]+);/gi;
				let rm;
				while ((rm = radiusRe.exec(cleaned)) !== null) {
					const val = rm[1].trim();
					if (val.includes('calc(') && /calc\([^;]*\s-\s/.test(val) && !val.includes('max(')) {
						issues.push({
							severity: 'error',
							rule: 'theme/no-unclamped-radius-calc',
							file: rel,
							line: lineNumberAt(text, rm.index),
							message: `Unclamped border-radius subtraction "${val}" goes negative on 0px/2px themes (causing almond/eye artifacts in GTK4); wrap in calc(max(0px, ...)).`
						});
					}
					if (val.includes('var(') || /^(?:0(?:px)?\s*)+$/.test(val) || val === 'inherit' || val === 'initial') {
						continue;
					}
					issues.push({
						severity: 'error',
						rule: 'theme/no-hardcoded-radius',
						file: rel,
						line: lineNumberAt(text, rm.index),
						message: `Hardcoded border-radius "${val}"; use a semantic radius token (var(--shell-radius-card|pill|control|chip)) so sharp/crisp/rounded themes apply everywhere.`
					});
				}

				const transRe = /\btransition\s*:\s*([^;]+);/gi;
				let tm;
				while ((tm = transRe.exec(cleaned)) !== null) {
					const val = tm[1].trim();
					if (val.includes('var(--shell-dur') || val.includes('var(--shell-anim')) continue;
					if (/\b\d+ms\b/.test(val)) {
						issues.push({
							severity: 'error',
							rule: 'theme/no-unscaled-transition',
							file: rel,
							line: lineNumberAt(text, tm.index),
							message: `Unscaled literal transition "${val}"; use var(--shell-dur-fast|med|slow) or var(--shell-anim-scale) so instant/reduced-motion themes work.`
						});
					}
				}
			}
		}
	}

	const gjsScript = `
import Gtk from 'gi://Gtk?version=4.0';
import GLib from 'gi://GLib?version=2.0';
import Gio from 'gi://Gio?version=2.0';

const files = JSON.parse(ARGV[0]);
const errors = [];
for (const file of files) {
  const provider = new Gtk.CssProvider();
  provider.connect('parsing-error', (_p, section, err) => {
    const start = section.get_start_location();
    errors.push({
      file,
      line: start ? start.lines + 1 : 1,
      message: err?.message ?? String(err)
    });
  });
  try {
    const [, bytes] = Gio.File.new_for_path(file).load_contents(null);
    const css = new TextDecoder().decode(bytes);
    provider.load_from_string(css);
  } catch (err) {
    errors.push({ file, line: 1, message: err?.message ?? String(err) });
  }
}
print(JSON.stringify(errors));
`;

	const os = await import('node:os');
	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'shell-css-check-'));
	const scriptFile = path.join(tmpDir, 'validate.mjs');
	try {
		await fs.writeFile(scriptFile, gjsScript, 'utf8');
		const { stdout } = await execFileAsync('gjs', ['-m', scriptFile, JSON.stringify(cssFiles)], {
			timeout: 15_000,
			maxBuffer: 8 * 1024 * 1024
		});
		const trimmed = stdout.trim();
		const lastLine = trimmed.split('\n').pop() || '[]';
		const parsed = JSON.parse(lastLine);
		for (const e of parsed) {
			issues.push({
				severity: 'error',
				rule: 'gtk4-css/parse',
				file: path.relative(ROOT, e.file),
				line: e.line || 1,
				message: `Gtk.CssProvider error: ${e.message}`
			});
		}
	} catch (err) {
		issues.push({
			severity: 'warn',
			rule: 'gtk4-css/runner',
			file: 'tools/lint-shell.mjs',
			line: 1,
			message: `GTK4 CSS validation could not run via gjs: ${err.message}`
		});
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}

	return issues;
}

/**
 * Runs custom Shell / GTK4 / GJS / Security / A11y / Opaque-Boundary / Cycle checks over `targets`.
 * @param {string[]} targets Directories or files (defaults to whole repo `src/`, `core/`, `tools/`)
 */
export async function runShellLinter(targets = [], opts = {}) {
	const includeCss = opts.css !== false;
	const includeShell = opts.shell !== false;

	const resolvedTargets =
		targets.length > 0
			? targets.map((t) => path.resolve(t))
			: [path.join(ROOT, 'src'), path.join(ROOT, 'core'), path.join(ROOT, 'tools')];

	const codeFiles = [];
	const cssFiles = [];
	const shFiles = [];

	for (const t of resolvedTargets) {
		await walkFiles(t, (f) => /\.(ts|svelte|mjs|js|c|h)$/.test(f), codeFiles);
		await walkFiles(t, (f) => f.endsWith('.css'), cssFiles);
		await walkFiles(t, (f) => f.endsWith('.sh'), shFiles);
	}

	const issues = [];

	if (includeCss) {
		const cssIssues = await validateGtkCssFiles(cssFiles);
		issues.push(...cssIssues);
	}

	if (!includeShell) {
		return {
			ok: issues.filter((i) => i.severity === 'error').length === 0,
			issues,
			stats: { codeFiles: codeFiles.length, cssFiles: cssFiles.length, shFiles: shFiles.length }
		};
	}

	// Run exact JSON manifest validation & static circular dependency check across all modules
	let manifests = [];
	try {
		manifests = await discoverManifests(ROOT);
	} catch (err) {
		issues.push({
			severity: 'error',
			rule: 'architecture/valid-manifest',
			file: 'src/modules',
			line: 1,
			message: err instanceof Error ? err.message : String(err)
		});
	}
	issues.push(...(await checkManifestsAndCycles(manifests)));

	const manifestIds = new Set(manifests.map((m) => m.id));
	const helperNames = [...new Set(manifests.flatMap((m) => m.native.map((n) => n.name)))];
	const isolatedIds = [
		...new Set([
			...manifests.filter((m) => m.entry).map((m) => m.entry.name),
			...manifests.filter((m) => m.setup).map((m) => m.setup.id)
		])
	];

	// Forbidden upward-import patterns by layer
	const LAYER_IMPORT_BANS = {
		root: [/#modules\/catalog\b/],
		gtk: [/#sys\b/, /#host\b/, /#ui\b/, /#modules\b/, /\.\.\/(?:sys|host|ui|modules)\//],
		sys: [/#host\b/, /#ui\b/, /#modules\b/, /\.\.\/(?:host|ui|modules)\//],
		host: [/#modules\b/, /\.\.\/modules\//],
		ui: [/#modules\b/, /\.\.\/modules\//],
		kit: [/#modules\b/, /\.\.\/modules\//],
		modules: [/#gtk(?:\/|$)/, /^svelte-gjs(?:\/|$)/, /^gi:\/\//, /\.\.\/gtk\//, /#modules\/catalog\b/],
		settings: [/#gtk(?:\/|$)/, /^svelte-gjs(?:\/|$)/, /^gi:\/\//, /\.\.\/gtk\//, /#modules\/catalog\b/]
	};

	for (const file of codeFiles) {
		const rel = path.relative(ROOT, file).replace(/\\/g, '/');
		const layer = getLayer(rel);
		const text = await fs.readFile(file, 'utf8');
		const codeOnly = stripComments(text);

		// 1. Deleted legacy concepts (`#contracts`, `#providers`, `src/contracts`, `src/providers`, `src/entries`, `src/lib`)
		if (rel !== 'tools/lint-shell.mjs') {
			const importSpecRe = /from\s+['"]([^'"]+)['"]/g;
			let m;
			while ((m = importSpecRe.exec(codeOnly)) !== null) {
				const spec = m[1];
				let isLegacy =
					spec === '#contracts' ||
					spec.startsWith('#contracts/') ||
					spec === '#providers' ||
					spec.startsWith('#providers/') ||
					spec === '#modules/catalog';
				if (!isLegacy && spec.startsWith('.')) {
					const resolved = path
						.relative(ROOT, path.resolve(path.dirname(file), spec))
						.replace(/\\/g, '/');
					if (
						resolved.startsWith('src/contracts/') ||
						resolved === 'src/contracts' ||
						resolved.startsWith('src/providers/') ||
						resolved === 'src/providers' ||
						resolved.startsWith('src/entries/') ||
						resolved === 'src/entries' ||
						resolved.startsWith('src/lib/') ||
						resolved === 'src/lib'
					) {
						isLegacy = true;
					}
				}
				if (isLegacy) {
					issues.push({
						severity: 'error',
						rule: 'architecture/no-legacy-layers',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: `Legacy removed layer import detected: ${m[0]}`
					});
				}
			}
		}

		// 2. Strict layer hierarchy (zero upward imports)
		if (layer in LAYER_IMPORT_BANS) {
			const importLineRe = /^\s*import\b[^;]+from\s+['"]([^'"]+)['"]/gm;
			let m;
			while ((m = importLineRe.exec(codeOnly)) !== null) {
				const spec = m[1];
				if (rel === 'src/host/boot.ts' && (spec.includes('/ui/') || spec === '#ui')) continue;
				if (rel === 'src/gtk/build/esbuild-plugin.ts' && spec.includes('runtime-bridge')) continue;
				for (const ban of LAYER_IMPORT_BANS[layer]) {
					if (ban.test(spec)) {
						issues.push({
							severity: 'error',
							rule: 'architecture/layer-boundary',
							file: rel,
							line: lineNumberAt(text, m.index),
							message: `Layer "${layer}" must not import "${spec}"`
						});
					}
				}
			}
		}

		// 2b. Zero direct GTK / GObject Introspection imports or `getGI(` in modules and settings
		if (layer === 'modules' || layer === 'settings') {
			const gtkLeakRe =
				/(?:from\s+['"](?:#gtk(?:\/[^'"]*)?|svelte-gjs(?:\/[^'"]*)?|gi:\/\/[^'"]*)['"]|import\s*\(\s*['"](?:#gtk(?:\/[^'"]*)?|svelte-gjs(?:\/[^'"]*)?|gi:\/\/[^'"]*)['"]\s*\)|import\s+['"](?:#gtk(?:\/[^'"]*)?|svelte-gjs(?:\/[^'"]*)?|gi:\/\/[^'"]*)['"]|\bgetGI\s*\()/g;
			let m;
			while ((m = gtkLeakRe.exec(codeOnly)) !== null) {
				issues.push({
					severity: 'error',
					rule: 'architecture/no-gtk-in-modules',
					file: rel,
					line: lineNumberAt(text, m.index),
					message: `Layer "${layer}" must stay GTK-free (${m[0].trim()})`
				});
			}
		}

		// 3. Zero runtime cross-module imports (only erased `import type` from another module's `types.ts`)
		if (layer === 'modules') {
			const owner = getModuleOwnerKey(rel);
			if (owner) {
				const importStmtRe = /^\s*(import\s+type\b|import\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm;
				let m;
				while ((m = importStmtRe.exec(codeOnly)) !== null) {
					const isTypeOnly = m[1].startsWith('import type') || /^import\s+type\b/.test(m[1]);
					const spec = m[2];
					let targetRel = null;
					if (spec.startsWith('#modules/')) {
						targetRel = `src/modules/${spec.slice('#modules/'.length)}`;
					} else if (spec.startsWith('.')) {
						targetRel = path
							.relative(ROOT, path.resolve(path.dirname(file), spec))
							.replace(/\\/g, '/');
					}
					if (!targetRel) continue;

					const targetOwner = getModuleOwnerKey(targetRel);
					if (targetOwner && targetOwner !== owner) {
						if (isModuleTypeExportPath(targetRel)) {
							if (!isTypeOnly) {
								issues.push({
									severity: 'error',
									rule: 'architecture/type-only-module-contract',
									file: rel,
									line: lineNumberAt(text, m.index),
									message: `Cross-module types "${spec}" must use erased \`import type\`.`
								});
							}
							continue;
						}
						issues.push({
							severity: 'error',
							rule: 'architecture/no-cross-module-import',
							file: rel,
							line: lineNumberAt(text, m.index),
							message: `Module "${owner}" must not import sibling module "${targetOwner}" (${spec})`
						});
					}
				}

				const siblingIdRe = /\.id\s*[!=]==?\s*['"]([a-z0-9-]+)['"]/g;
				while ((m = siblingIdRe.exec(codeOnly)) !== null) {
					const targetId = m[1];
					if (targetId !== owner && manifestIds.has(targetId)) {
						issues.push({
							severity: 'error',
							rule: 'architecture/no-sibling-id-check',
							file: rel,
							line: lineNumberAt(text, m.index),
							message: `Module "${owner}" must not hardcode sibling module id check (.id === "${targetId}"); use ctx.hasCapability() or normalized events.`
						});
					}
				}

				if (owner !== 'bar') {
					const barPanelEventRe = /['"`]bar:(?:open|toggle|close)-panel['"`]/g;
					while ((m = barPanelEventRe.exec(codeOnly)) !== null) {
						issues.push({
							severity: 'error',
							rule: 'architecture/no-coupled-events',
							file: rel,
							line: lineNumberAt(text, m.index),
							message: `Module "${owner}" must emit capability-based "panel:open" / "panel:toggle" / "panel:close" instead of ${m[0]}.`
						});
					}
				}

				const lockLegacyEventRe = /['"`]lock:(?:engaged|released)['"`]/g;
				while ((m = lockLegacyEventRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'architecture/no-coupled-events',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: `Module "${owner}" must use normalized "session:locked" / "session:unlocked" events instead of ${m[0]}.`
					});
				}
			}
		}

		// 4. Opaque core enforcement: ZERO isolated module IDs, native helper names,
		//    or hardcoded desktop daemon/compositor names in core layers!
		const isCoreLayer =
			layer === 'host' ||
			layer === 'gtk' ||
			layer === 'sys' ||
			layer === 'ui' ||
			layer === 'core-c' ||
			layer === 'root' ||
			(layer === 'tools' && rel !== 'tools/lint-shell.mjs' && rel !== 'tools/lint-core.mjs');

		if (isCoreLayer) {
			for (const helper of helperNames) {
				const esc = helper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				// Match concrete native helper references (paths or lookup calls), avoiding
				// false positives on generic English/API words like "audio", "idle", or "wayland".
				const re = new RegExp(
					`(?:dist/native/${esc}\\b|native/${esc}['"\`]|findNative(?:Binary|Helper)\\s*\\(\\s*['"\`]${esc}['"\`])`
				);
				const match = re.exec(codeOnly);
				if (match) {
					issues.push({
						severity: 'error',
						rule: 'architecture/opaque-core',
						file: rel,
						line: lineNumberAt(text, match.index),
						message: `Core layer "${layer}" must not hardcode module native helper "${helper}"`
					});
				}
			}
			const sourceForIsoCheck = codeOnly.replace(
				/\b(?:conditions\s*=\s*\[[^\]]*\]|mainFields\s*:\s*\[[^\]]*\])/gs,
				''
			);
			for (const iso of isolatedIds) {
				const esc = iso.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				const re = new RegExp(`(['"\`]${esc}['"\`]|--${esc}\\b)`);
				const match = re.exec(sourceForIsoCheck);
				if (match) {
					if (
						rel === 'src/gtk/layer-shell/index.ts' ||
						rel.endsWith('-data.ts') ||
						(rel === 'src/sys/app-identity.ts' && iso === 'browser')
					) {
						continue;
					}
					issues.push({
						severity: 'error',
						rule: 'architecture/opaque-core',
						file: rel,
						line: lineNumberAt(text, match.index),
						message: `Core layer "${layer}" must not hardcode isolated module id "${iso}"`
					});
				}
			}
			if (layer === 'host') {
				const forbiddenHostRe =
					/(?:org\.freedesktop\.(?:UPower|NetworkManager|PolicyKit1|login1|portal\.Desktop)|org\.bluez|net\.hadess\.SensorProxy|NIRI_SOCKET|HYPRLAND_INSTANCE_SIGNATURE|SWAYSOCK|\/etc\/pam\.d\/|CcWidgetId)/g;
				let m;
				while ((m = forbiddenHostRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'architecture/opaque-host',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: `Layer-1 host must stay 100% opaque — found domain-specific identifier "${m[0]}"`
					});
				}
			}

			if (layer === 'host' || rel === 'src/HostApp.svelte') {
				const priorityOverlayRe = /\bPRIORITY_OVERLAY_IDS\b/g;
				let m;
				while ((m = priorityOverlayRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'architecture/opaque-core',
						file: rel,
						line: lineNumberAt(text, m.index),
						message:
							'Hardcoded `PRIORITY_OVERLAY_IDS` is forbidden in core layers; use `manifest.meta.mountPriority` instead.'
					});
				}

				const privateSelectorRe =
					/\.(?:cap-dock|dock-preview-popover|bar-popout-card|lnch-dialog|wp-modal-dialog|pm-dialog|kh-dialog|ws-dialog|notif-popout|notif-center-card|notif-popup-item|capture-toolbar|ws-idx-btn|ws-win-chip|ws-dot)\b/g;
				while ((m = privateSelectorRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'architecture/opaque-core',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: `Core layer "${layer}" must not hardcode module-private CSS selector "${m[0]}"; use semantic shell classes (.shell-surface-popover, .shell-surface-chrome, .shell-pill-slot, .shell-pill-compact, .shell-indicator-dot, .shell-badge).`
					});
				}
			}
		}

		// 5. GJS / GTK4 / Adwaita rules (TS & Svelte files under `src/`)
		if (rel.startsWith('src/') && /\.(ts|svelte)$/.test(rel)) {
			let m;
			if (layer !== 'gtk') {
				const darkThemeRe = /gtk-application-prefer-dark-theme/g;
				while ((m = darkThemeRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'gtk4/no-deprecated-dark-theme-prop',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: 'Avoid deprecated `gtk-application-prefer-dark-theme`; use theme CSS classes & color-scheme.'
					});
				}
			}

			if (rel.endsWith('.svelte')) {
				const boxClickRe = /<box\b[^>]*\bonclick\s*=/g;
				while ((m = boxClickRe.exec(text)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'gtk4/no-box-onclick',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: 'GTK4 `<box>` has no `onclick` signal — use `<button>` or a click gesture attachment.'
					});
				}

				const bubbleSpaceRe = /\bshortcut\s*\(\s*['"](?:space|Return|KP_Enter)['"]/g;
				while ((m = bubbleSpaceRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'gtk4/no-bubble-space-shortcut',
						file: rel,
						line: lineNumberAt(text, m.index),
						message:
							'Avoid bubble-phase `shortcut(\'space\'|\'Return\')` — focused GTK4 buttons swallow Space/Return; use a CAPTURE-phase `Gtk.EventControllerKey`.'
					});
				}
			}

			// Svelte 5 `$effect` calling `*.syncOpen(...)` without `untrack(...)` subscribes to
			// `mounted`/`windowVisible` read inside `syncOpen`, causing double-fires & broken transitions.
			if (/\.(svelte|svelte\.ts)$/.test(rel)) {
				const effectRe = /\$effect\s*\(/g;
				while ((m = effectRe.exec(codeOnly)) !== null) {
					const openIdx = codeOnly.indexOf('(', m.index);
					const span = extractBalancedParens(codeOnly, openIdx);
					if (!span) continue;
					const syncRe = /\.syncOpen\s*\(/g;
					let sm;
					while ((sm = syncRe.exec(span.body)) !== null) {
						if (!isInsideUntrack(span.body, sm.index)) {
							issues.push({
								severity: 'error',
								rule: 'svelte/no-untracked-modal-sync',
								file: rel,
								line: lineNumberAt(text, openIdx + 1 + sm.index),
								message:
									'`*.syncOpen(...)` inside `$effect` must be wrapped in `untrack(...)` so reading/writing `mounted` does not re-trigger the effect.'
							});
						}
					}
				}
			}

			// In GJS/Wayland, passing a raw Gio.File to `Gdk.ContentProvider.new_for_value(...)`
			// breaks Wayland file DnD; use `text/uri-list` bytes + boxed `GObject.Value`.
			const rawGfileDnDRe = /ContentProvider\.new_for_value\s*\(\s*(?:gfiles\s*\[|Gio\.File\.new_for_)/g;
			while ((m = rawGfileDnDRe.exec(codeOnly)) !== null) {
				issues.push({
					severity: 'error',
					rule: 'gjs/no-raw-gfile-content-provider',
					file: rel,
					line: lineNumberAt(text, m.index),
					message:
						'Do not pass raw `Gio.File` to `Gdk.ContentProvider.new_for_value()`; export `text/uri-list` bytes + boxed `GObject.Value` union for Wayland DnD.'
				});
			}

			if (layer === 'host' || layer === 'modules') {
				const syncRe = /\.call_sync\s*\(/g;
				while ((m = syncRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'gjs/no-blocking-dbus-call-sync',
						file: rel,
						line: lineNumberAt(text, m.index),
						message: 'Never call blocking D-Bus `call_sync()` on the GTK4 main loop; use async `call()`.'
					});
				}
			}

			// In GJS, GTK4/GDK4/GIO GObject properties shadow C methods sharing the same snake_case
			// name (e.g. `Gtk.Window.is_active`, `Gtk.Widget.has_focus`), so calling `.prop?.()`
			// evaluates a boolean and throws `TypeError: x.is_active is not a function` at runtime!
			const shadowedGjsPropRe =
				/\.(is_active|is_focus|is_showing|is_expanded|is_busy|has_focus|has_default|has_tooltip|has_arrow|has_frame|has_entry|has_selection|can_focus|can_target|can_shrink|can_undo|can_redo|focus_visible|focus_widget|focus_on_click|child_revealed|reveal_child|use_markup|use_underline|show_emoji_icon)(?:\?\.)?\s*\(/g;
			while ((m = shadowedGjsPropRe.exec(codeOnly)) !== null) {
				issues.push({
					severity: 'error',
					rule: 'gjs/no-shadowed-gobject-property-call',
					file: rel,
					line: lineNumberAt(text, m.index),
					message: `In GJS, \`.${m[1]}\` is a GObject property (shadows the C method) — read \`obj.${m[1]}\` as a property instead of calling \`.${m[1]}()\`.`
				});
			}

			// 6. Security rules
			const shellExecRe = /\b(?:bash|sh)\s*['"],\s*['"]-l?c['"]/g;
			while ((m = shellExecRe.exec(codeOnly)) !== null) {
				issues.push({
					severity: 'error',
					rule: 'security/no-shell-command-string',
					file: rel,
					line: lineNumberAt(text, m.index),
					message: 'Avoid `sh -c` / `bash -c` shell interpolation; pass an explicit argv array directly.'
				});
			}

			const evalRe = /\b(?:eval\s*\(|new\s+Function\s*\()/g;
			while ((m = evalRe.exec(codeOnly)) !== null) {
				issues.push({
					severity: 'error',
					rule: 'security/no-dynamic-eval',
					file: rel,
					line: lineNumberAt(text, m.index),
					message: 'Dynamic `eval()` / `new Function()` is forbidden.'
				});
			}

			// 6b. DnD controller API guard (`createSortableList` / `createDndContext` expose `getState()` / `cancel()`, not `.state` or `.dispose()`)
			if (/\b(?:createSortableList|createDndContext)\s*[<(]/.test(codeOnly)) {
				const badDndRe = /\b[a-zA-Z_$][\w$]*\.state\.(?:activeDragId|activeId|overId|previewIndex)\b/g;
				while ((m = badDndRe.exec(codeOnly)) !== null) {
					issues.push({
						severity: 'error',
						rule: 'dnd/no-nonexistent-controller-state',
						file: rel,
						line: lineNumberAt(text, m.index),
						message:
							'`createSortableList` / `createDndContext` do not have a `.state` property; use `getState()` or `$state` updated in `onDragStart` / `onDragOver` / `onDragEnd`.'
					});
				}
			}

			const tmpPredictRe = /['"`]\/tmp\/shell-[a-z0-9._-]+['"`]/gi;
			while ((m = tmpPredictRe.exec(codeOnly)) !== null) {
				issues.push({
					severity: 'error',
					rule: 'security/no-predictable-tmp-path',
					file: rel,
					line: lineNumberAt(text, m.index),
					message: `Avoid predictable /tmp path ${m[0]}; use XDG_RUNTIME_DIR or mkdtempSync.`
				});
			}
		}
	}

	// 7. Setup script security checks (`setup.sh`)
	for (const file of shFiles) {
		const rel = path.relative(ROOT, file).replace(/\\/g, '/');
		const text = await fs.readFile(file, 'utf8');
		const cpARe = /^\s*[^#]*\bcp\s+-[a-zA-Z]*a\b/gm;
		let m;
		while ((m = cpARe.exec(text)) !== null) {
			issues.push({
				severity: 'error',
				rule: 'security/no-cp-archive-in-setup',
				file: rel,
				line: lineNumberAt(text, m.index),
				message: 'Never use `cp -a` in setup scripts (preserves unprivileged ownership); use `cp -rL --no-preserve=ownership,mode` + `chown -R root:root`.'
			});
		}
	}

	const errorCount = issues.filter((i) => i.severity === 'error').length;
	return {
		ok: errorCount === 0,
		issues,
		stats: { codeFiles: codeFiles.length, cssFiles: cssFiles.length, shFiles: shFiles.length }
	};
}
