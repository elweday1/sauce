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
	if (relPath.startsWith('src/host/')) return 'host';
	if (relPath.startsWith('src/ui/')) return 'ui';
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
 * Statically validates EVERY module under `src/modules/` directly from `manifest.json`:
 * 1. Every directory containing `index.{ts,svelte.ts}` has a valid `manifest.json`.
 * 2. Strict 3-color DFS cycle detection across `provides` / `requires.capabilities` / `optional.capabilities`.
 * 3. Module behavior files (`index.{ts,svelte.ts}`) do not duplicate static manifest fields (`apiVersion`, `provides`, `enhances`, `dbusServices`).
 */
async function checkManifestsAndCycles(manifests) {
	const issues = [];

	// 1. Ensure every module directory with an index entry has a manifest.json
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

	const helperNames = [...new Set(manifests.flatMap((m) => m.native.map((n) => n.name)))];
	const isolatedIds = [
		...new Set([
			...manifests.filter((m) => m.entry).map((m) => m.entry.name),
			...manifests.filter((m) => m.setup).map((m) => m.setup.id)
		])
	];

	// Forbidden upward-import patterns by layer
	const LAYER_IMPORT_BANS = {
		gtk: [/#host\b/, /#ui\b/, /#modules\b/, /\.\.\/(?:host|ui|modules)\//],
		host: [/#modules\b/, /\.\.\/modules\//],
		ui: [/#modules\b/, /\.\.\/modules\//]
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
					spec.startsWith('#providers/');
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

		// 3. Zero runtime cross-module imports (only erased `import type` from another module's `types.ts`)
		if (layer === 'modules') {
			const owner = getModuleOwnerKey(rel);
			if (owner) {
				const importStmtRe = /^\s*(import\s+type\b|import\b)[\s\S]*?from\s+['"]([^'"]+)['"]/gm;
				let m;
				while ((m = importStmtRe.exec(codeOnly)) !== null) {
					const isTypeOnly = m[1].startsWith('import type') || /^import\s+type\b/.test(m[1]);
					const spec = m[2];
					if (spec === '#modules/catalog' && rel.endsWith('/entry.ts')) continue;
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
			}
		}

		// 4. Opaque core enforcement: ZERO isolated module IDs, native helper names,
		//    or hardcoded desktop daemon/compositor names in core layers!
		const isCoreLayer =
			layer === 'host' ||
			layer === 'gtk' ||
			layer === 'ui' ||
			layer === 'core-c' ||
			layer === 'root' ||
			(layer === 'tools' && rel !== 'tools/lint-shell.mjs');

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
			for (const iso of isolatedIds) {
				const esc = iso.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
				const re = new RegExp(`(['"\`]${esc}['"\`]|--${esc}\\b)`);
				const match = re.exec(codeOnly);
				if (match) {
					if (rel === 'src/gtk/layer-shell/index.ts') continue;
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
