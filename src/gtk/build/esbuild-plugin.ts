/**
 * esbuild plugin & bundler helper for compiling Svelte 5 components and `.svelte.ts` rune modules
 * targeting GJS + GTK4 with `svelte-gjs`.
 *
 * Features:
 * - Compiles `.svelte` files with `experimental.customRenderer` pointing to `svelte-gjs/renderer`
 * - Strips TypeScript from `<script lang="ts">` and `<script module lang="ts">` via esbuild
 * - Automatically injects scoped `<style>` CSS via `registerComponentCss(...)`
 * - Compiles `.svelte.ts` / `.svelte.js` rune modules via `compileModule()`
 * - Configures `svelte-custom-renderer` export condition and marks `gi://*` external for GJS
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild, { type BuildOptions, type Plugin } from 'esbuild';
import { compile, compileModule, preprocess, type CompileOptions } from 'svelte/compiler';
import {
	SHELL_RUNTIME_BRIDGE_RE,
	buildRuntimeBridgeModuleCode
} from '../../host/runtime-bridge.ts';
import { hoistStaticGtkProps } from '../renderer/hoist-transform.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GTK_ROOT = path.resolve(__dirname, '..');
const SRC_ROOT = path.resolve(GTK_ROOT, '..');
const REPO_ROOT = path.resolve(SRC_ROOT, '..');

export interface SvelteGjsPluginOptions {
	/** Custom renderer module specifier (defaults to `'#gtk/renderer'`). */
	rendererImport?: string;
	/** CSS registration import specifier (defaults to `'#gtk/css'`). */
	cssImport?: string;
	/** Enable Svelte dev mode warnings/checks and `$inspect` (defaults to `false`). */
	dev?: boolean;
	/** Enable Svelte's `experimental.async` (`await` in `<script>`, `$derived`, templates, `pending` boundaries). */
	async?: boolean;
	/** Automatically inject compiled `<style>` CSS via `registerComponentCss` (defaults to `true`). */
	injectCss?: boolean;
	/** Additional Svelte compiler options merged into `compile()`. */
	compilerOptions?: Partial<CompileOptions>;
	/** Optional repository root override (defaults to the shell repo root). */
	rootDir?: string;
}

/**
 * Svelte preprocessor that strips TypeScript inside `<script lang="ts">` using esbuild.
 */
const tsScriptPreprocessor = {
	name: 'svelte-gjs-ts',
	async script({
		content,
		attributes,
		filename
	}: {
		content: string;
		attributes: Record<string, string | boolean>;
		filename?: string;
	}) {
		if (attributes.lang !== 'ts' && attributes.lang !== 'typescript') {
			return undefined;
		}
		const transformed = await esbuild.transform(content, {
			loader: 'ts',
			sourcefile: filename,
			tsconfigRaw: {
				compilerOptions: {
					verbatimModuleSyntax: true
				}
			}
		});
		return {
			code: transformed.code,
			map: transformed.map || undefined
		};
	}
};

const UNSUPPORTED_GTK4_CSS_PROPS: Record<string, string> = {
	width: 'GTK4 CSS does not support width; use min-width or the widget width-request prop.',
	height: 'GTK4 CSS does not support height; use min-height or the widget height-request prop.',
	'backdrop-filter':
		'GTK4 CSS does not support backdrop-filter; use native Wayland ext-background-effect-v1 blur via runApp({ blur: true }) and {@attach blurTarget()}.',
	inset: 'GTK4 CSS does not support inset; use margin-* or <overlay> alignment props.',
	overflow: 'Use the GTK4 widget prop overflow="hidden" instead of CSS overflow.',
	display: 'GTK4 CSS does not support display; use GTK container widgets (<box>, <grid>, <stack>).',
	gap: 'GTK4 CSS does not support gap; use spacing={N} on <box> or column-spacing/row-spacing on <grid>.',
	'row-gap': 'Use row-spacing={N} on <grid>.',
	'column-gap': 'Use column-spacing={N} on <grid>.',
	flex: 'GTK4 CSS does not support flexbox; use hexpand/vexpand props on widgets.',
	'flex-direction': 'Use orientation="horizontal" | "vertical" on <box>.',
	'justify-content': 'Use halign/valign or <centerbox> instead of justify-content.',
	'align-items': 'Use halign/valign props on GTK widgets instead of align-items.',
	position: 'GTK4 CSS does not support position; use <overlay> or <fixed>.',
	'z-index': 'GTK4 CSS does not support z-index; use <overlay> child order.',
	cursor: 'GTK4 CSS does not support cursor; use the cursor="..." widget prop.',
	'white-space': 'Use wrap={true|false} on <label>.',
	'text-overflow': 'Use ellipsize="end" with max-width-chars={N} on <label>.',
	'max-width': 'GTK4 CSS has no max-width; constrain via max-width-chars, LayoutManager, or fixed DrawingArea.',
	'max-height': 'GTK4 CSS has no max-height; constrain via ScrolledWindow or LayoutManager.',
	'pointer-events': 'Use can-target={false} on the GTK widget instead of pointer-events.',
	'user-select': 'Use selectable={true|false} on <label>.',
	'box-sizing': 'GTK4 CSS does not support box-sizing.'
};

const UNSUPPORTED_GTK4_CSS_SELECTORS: Array<{ key: string; regex: RegExp; hint: string }> = [
	{
		key: ':has(',
		regex: /:has\s*\(/i,
		hint: 'GTK4 CSS does not support the :has() relational pseudo-class; toggle a class on the parent widget instead.'
	},
	{
		key: ':is(',
		regex: /:is\s*\(/i,
		hint: 'GTK4 CSS does not support the :is() selector list pseudo-class; expand into comma-separated selectors instead.'
	}
];

/** Scans compiled component CSS for web-only properties and selectors that GTK4's CSS parser rejects at runtime. */
export function findUnsupportedGtk4CssWarnings(css: string, file: string) {
	const found: Array<{ text: string; location: { file: string } }> = [];
	// Strip block comments and quoted string literals so content/url values don't false-positive
	const stripped = css
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/(["'])(?:\\.|(?!\1)[^\\\n])*\1/g, '""');

	const propRe = /(?:^|[{;\s])([a-z][a-z0-9-]*)\s*:/gi;
	const seen = new Set<string>();
	let m: RegExpExecArray | null;
	while ((m = propRe.exec(stripped)) !== null) {
		const prop = m[1].toLowerCase();
		if (prop in UNSUPPORTED_GTK4_CSS_PROPS && !seen.has(prop)) {
			seen.add(prop);
			found.push({
				text: `[gtk4-css] Unsupported GTK4 CSS property "${prop}". ${UNSUPPORTED_GTK4_CSS_PROPS[prop]}`,
				location: { file }
			});
		}
	}

	for (const sel of UNSUPPORTED_GTK4_CSS_SELECTORS) {
		if (sel.regex.test(stripped) && !seen.has(sel.key)) {
			seen.add(sel.key);
			found.push({
				text: `[gtk4-css] Unsupported GTK4 CSS selector "${sel.key}...)". ${sel.hint}`,
				location: { file }
			});
		}
	}

	return found;
}

async function isRegularFile(filePath: string): Promise<boolean> {
	try {
		const stat = await fs.stat(filePath);
		return stat.isFile();
	} catch {
		return false;
	}
}

async function resolveAliasFile(baseDir: string, subpath: string): Promise<string | null> {
	const cleaned = subpath.replace(/^\/+/, '');
	const candidates: string[] = [];

	if (!cleaned) {
		candidates.push(
			path.join(baseDir, 'index.ts'),
			path.join(baseDir, 'index.svelte.ts'),
			path.join(baseDir, 'index.js'),
			path.join(baseDir, 'index.svelte')
		);
	} else {
		const target = path.join(baseDir, cleaned);
		candidates.push(target);
		if (cleaned.endsWith('.js')) {
			const stem = cleaned.slice(0, -3);
			candidates.push(
				path.join(baseDir, `${stem}.ts`),
				path.join(baseDir, `${stem}.svelte.ts`),
				path.join(baseDir, `${stem}.svelte.js`)
			);
		} else {
			candidates.push(
				`${target}.ts`,
				`${target}.svelte.ts`,
				`${target}.js`,
				`${target}.svelte`,
				path.join(target, 'index.ts'),
				path.join(target, 'index.svelte.ts'),
				path.join(target, 'index.js'),
				path.join(target, 'index.svelte')
			);
		}
	}

	for (const candidate of candidates) {
		if (await isRegularFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

/**
 * Creates an esbuild plugin for `svelte-gjs` / `#gtk` with unified single-repo path aliases.
 */
export function svelteGjsPlugin(options: SvelteGjsPluginOptions = {}): Plugin {
	const repoRoot = options.rootDir ? path.resolve(options.rootDir) : REPO_ROOT;
	const srcRoot = path.join(repoRoot, 'src');
	const gtkRoot = path.join(srcRoot, 'gtk');

	const rendererImport = options.rendererImport ?? '#gtk/renderer';
	const cssImport = options.cssImport ?? '#gtk/css';
	const dev = options.dev ?? false;
	const asyncEnabled = options.async ?? options.compilerOptions?.experimental?.async ?? false;
	const injectCss = options.injectCss ?? true;
	const extraCompilerOptions = options.compilerOptions;

	const GTK_SUBPATH_MAP: Record<string, string> = {
		'': path.join(gtkRoot, 'index.ts'),
		renderer: path.join(gtkRoot, 'renderer', 'index.ts'),
		css: path.join(gtkRoot, 'css', 'index.ts'),
		motion: path.join(gtkRoot, 'motion', 'index.ts'),
		dnd: path.join(gtkRoot, 'dnd', 'index.ts'),
		dbus: path.join(gtkRoot, 'dbus', 'index.ts'),
		ipc: path.join(gtkRoot, 'ipc', 'index.ts'),
		gestures: path.join(gtkRoot, 'gestures', 'index.ts'),
		dialogs: path.join(gtkRoot, 'dialogs', 'index.ts'),
		storage: path.join(gtkRoot, 'storage', 'index.ts'),
		theme: path.join(gtkRoot, 'theme', 'index.ts'),
		'layer-shell': path.join(gtkRoot, 'layer-shell', 'index.ts'),
		'session-lock': path.join(gtkRoot, 'session-lock', 'index.ts'),
		'virtual-list': path.join(gtkRoot, 'virtual-list', 'index.ts'),
		attachments: path.join(gtkRoot, 'attachments', 'index.ts'),
		esbuild: path.join(gtkRoot, 'build', 'esbuild-plugin.ts')
	};

	const SRC_ALIAS_DIRS: Record<string, string> = {
		'#gtk': gtkRoot,
		'#host': path.join(srcRoot, 'host'),
		'#kit': path.join(srcRoot, 'kit'),
		'#modules': path.join(srcRoot, 'modules'),
		'#sys': path.join(srcRoot, 'sys'),
		'#ui': path.join(srcRoot, 'ui')
	};

	return {
		name: 'svelte-gjs',
		setup(build) {
			// Deduplicate `svelte` / `svelte/*` so external projects and merged modules
			// never bundle two copies of the Svelte 5 custom-renderer runtime.
			build.onResolve({ filter: /^svelte(\/.*)?$/ }, async (args) => {
				if (args.pluginData?.svelteDeduped) return null;
				const resolved = await build.resolve(args.path, {
					resolveDir: repoRoot,
					kind: args.kind,
					pluginData: { svelteDeduped: true }
				});
				return resolved.errors.length === 0 ? { path: resolved.path } : null;
			});

			// Resolve legacy `svelte-gjs` / `svelte-gjs/*` aliases directly into `src/gtk/*`
			build.onResolve({ filter: /^svelte-gjs(\/.*)?$/ }, async (args) => {
				const sub = args.path === 'svelte-gjs' ? '' : args.path.slice('svelte-gjs/'.length);
				const mapped = GTK_SUBPATH_MAP[sub];
				if (mapped && (await isRegularFile(mapped))) return { path: mapped };
				const resolved = await resolveAliasFile(gtkRoot, sub);
				return resolved ? { path: resolved } : null;
			});

			// Resolve merged single-repo `#gtk`, `#host`, `#kit`, `#modules`, `#sys`, `#ui` aliases
			build.onResolve(
				{ filter: /^#(gtk|host|kit|modules|sys|ui)(\/.*)?$/ },
				async (args) => {
					const slash = args.path.indexOf('/');
					const prefix = slash === -1 ? args.path : args.path.slice(0, slash);
					const sub = slash === -1 ? '' : args.path.slice(slash + 1);
					if (prefix === '#gtk') {
						const mapped = GTK_SUBPATH_MAP[sub];
						if (mapped && (await isRegularFile(mapped))) return { path: mapped };
					}
					const baseDir = SRC_ALIAS_DIRS[prefix];
					if (!baseDir) return null;
					let resolved = await resolveAliasFile(baseDir, sub);
					if (!resolved && prefix === '#ui') {
						resolved = await resolveAliasFile(path.join(baseDir, 'lib'), sub);
					}
					return resolved ? { path: resolved } : null;
				}
			);

			// Compile `.svelte` components
			build.onLoad({ filter: /\.svelte$/ }, async (args) => {
				const rawSource = await fs.readFile(args.path, 'utf8');
				const preprocessed = await preprocess(rawSource, [tsScriptPreprocessor], {
					filename: args.path
				});

				const compiled = compile(preprocessed.code, {
					...extraCompilerOptions,
					filename: args.path,
					generate: 'client',
					dev,
					css: 'external',
					experimental: {
						...extraCompilerOptions?.experimental,
						customRenderer: rendererImport,
						...(asyncEnabled ? { async: true } : {})
					}
				});

				let code = hoistStaticGtkProps(compiled.js.code);
				// Rewrite Svelte 5's `:where(.svelte-...)` scoping modifiers into plain `.svelte-...`
				// class selectors because GTK4's CSS parser rejects `:where(...)`.
				const normalizedCss = compiled.css?.code
					? compiled.css.code.replace(/:where\((\.svelte-[a-z0-9_-]+)\)/gi, '$1')
					: '';

				if (injectCss && normalizedCss.trim()) {
					const cssId = path.relative(repoRoot, args.path) || args.path;
					const injection =
						`import { registerComponentCss as __svelte_gjs_reg_css } from ${JSON.stringify(cssImport)};\n` +
						`__svelte_gjs_reg_css(${JSON.stringify(cssId)}, ${JSON.stringify(normalizedCss)});\n`;
					code = injection + code;
				}

				const warnings = [
					...compiled.warnings.map((w) => ({
						text: `[${w.code}] ${w.message}`,
						location: w.start
							? {
									file: args.path,
									line: w.start.line,
									column: w.start.column
								}
							: undefined
					})),
					...(normalizedCss ? findUnsupportedGtk4CssWarnings(normalizedCss, args.path) : [])
				];

				return {
					contents: code,
					loader: 'js',
					warnings
				};
			});

			// Load `.css` files as raw text (with GTK4 CSS lint diagnostics)
			build.onLoad({ filter: /\.css$/ }, async (args) => {
				const rawCss = await fs.readFile(args.path, 'utf8');
				const warnings = findUnsupportedGtk4CssWarnings(rawCss, args.path);
				return {
					contents: `export default ${JSON.stringify(rawCss)};\n`,
					loader: 'js',
					warnings
				};
			});

			// Compile `.svelte.ts` and `.svelte.js` rune modules
			build.onLoad({ filter: /\.svelte\.(ts|js)$/ }, async (args) => {
				let source = await fs.readFile(args.path, 'utf8');
				if (args.path.endsWith('.ts')) {
					const stripped = await esbuild.transform(source, {
						loader: 'ts',
						sourcefile: args.path,
						tsconfigRaw: {
							compilerOptions: {
								verbatimModuleSyntax: true
							}
						}
					});
					source = stripped.code;
				}

				const compiled = compileModule(source, {
					filename: args.path,
					generate: 'client',
					dev
				});

				return {
					contents: compiled.js.code,
					loader: 'js'
				};
			});
		}
	};
}

export interface BundleGjsOptions {
	/** Single entry point (use with `outfile` or `outdir`). */
	entryPoint?: string;
	/** Multi-entrypoint map or list for code-splitting ESM builds (use with `outdir`). */
	entryPoints?: BuildOptions['entryPoints'];
	/** Output file path for single-file ESM bundle builds. */
	outfile?: string;
	/** Output directory for multi-entrypoint code-splitting ESM builds. */
	outdir?: string;
	/** Enable ESM code splitting (defaults to `true` when `outdir` is specified). */
	splitting?: boolean;
	/** Chunk naming template when `splitting` is enabled (defaults to `'chunks/[name]-[hash]'`). */
	chunkNames?: string;
	/** Optional entry naming template when `outdir` is specified. */
	entryNames?: string;
	dev?: boolean;
	async?: boolean;
	minify?: boolean;
	sourcemap?: boolean | 'inline';
	pluginOptions?: SvelteGjsPluginOptions;
	extraPlugins?: Plugin[];
	esbuildOptions?: Partial<BuildOptions>;
}

/**
 * Bundles one or more Svelte 5 + GJS entry files into ESM scripts runnable with `gjs -m`.
 * Supports both single-file (`entryPoint` + `outfile`) and multi-entrypoint code-splitting
 * (`entryPoints` + `outdir` + `splitting: true` + `chunkNames: 'chunks/[name]-[hash]'`) builds.
 */
export async function buildGjsBundle(options: BundleGjsOptions): Promise<esbuild.BuildResult> {
	const repoRoot = options.pluginOptions?.rootDir
		? path.resolve(options.pluginOptions.rootDir)
		: REPO_ROOT;
	const polyfillsPath = path.join(repoRoot, 'src', 'gtk', 'runtime', 'polyfills.ts');
	const isDev = Boolean(options.dev ?? options.pluginOptions?.dev);
	const conditions = [
		'svelte-custom-renderer',
		'browser',
		...(isDev ? ['development'] : []),
		'module',
		'import',
		'default'
	];

	const entryPoints =
		options.entryPoints ?? (options.entryPoint ? [options.entryPoint] : undefined);
	if (!entryPoints) {
		throw new Error('[svelte-gjs/esbuild] buildGjsBundle requires either `entryPoint` or `entryPoints`.');
	}

	const isMultiOutput = Boolean(options.outdir);
	if (!isMultiOutput && !options.outfile && options.esbuildOptions?.write !== false) {
		throw new Error('[svelte-gjs/esbuild] buildGjsBundle requires either `outfile` or `outdir`.');
	}

	const splitting = isMultiOutput ? (options.splitting ?? true) : false;

	const outputConfig: Partial<BuildOptions> = isMultiOutput
		? {
				outdir: options.outdir,
				splitting,
				...(splitting ? { chunkNames: options.chunkNames ?? 'chunks/[name]-[hash]' } : {}),
				...(options.entryNames ? { entryNames: options.entryNames } : {})
			}
		: {
				outfile: options.outfile
			};

	return esbuild.build({
		entryPoints,
		...outputConfig,
		inject: [polyfillsPath],
		bundle: true,
		format: 'esm',
		target: 'es2022',
		platform: 'neutral',
		mainFields: ['svelte', 'module', 'main'],
		conditions,
		external: ['gi://*', 'resource://*', 'system', 'gettext', 'cairo'],
		minify: options.minify ?? false,
		sourcemap: options.sourcemap ?? false,
		plugins: [
			...(options.extraPlugins ?? []),
			svelteGjsPlugin({ dev: isDev, async: options.async, ...options.pluginOptions })
		],
		...options.esbuildOptions
	});
}

export interface BuildUserModuleOptions {
	/** Path to the user `.svelte` or `.ts` module entry file (e.g. `~/.config/shell/modules/foo.svelte`). */
	entryPoint: string;
	/** Destination ESM bundle path (optional when `write: false` or `outdir` is set). */
	outfile?: string;
	/** Output directory for code-split module builds (`index.mjs` + `chunks/*.mjs`). */
	outdir?: string;
	/** Enable ESM code splitting when `outdir` is specified (defaults to `true`). */
	splitting?: boolean;
	/** Chunk naming template when `splitting` is enabled (defaults to `'chunks/[name]-[hash]'`). */
	chunkNames?: string;
	/** Entry naming template when `outdir` is specified (defaults to `'index'`). */
	entryNames?: string;
	/** Write output to disk (default `true` when `outfile` or `outdir` is provided). */
	write?: boolean;
	dev?: boolean;
	async?: boolean;
	minify?: boolean;
	sourcemap?: boolean | 'inline';
	/** Global object name exposing shared shell runtime modules (defaults to `'__SHELL_RUNTIME__'`). */
	runtimeGlobal?: string;
	pluginOptions?: SvelteGjsPluginOptions;
	esbuildOptions?: Partial<BuildOptions>;
}

function createShellRuntimeBridgePlugin(runtimeGlobal = '__SHELL_RUNTIME__'): Plugin {
	const NAMESPACE = 'shell-runtime-bridge';

	return {
		name: 'shell-user-module-runtime-bridge',
		setup(build) {
			build.onResolve({ filter: SHELL_RUNTIME_BRIDGE_RE }, (args) => ({
				path: args.path,
				namespace: NAMESPACE
			}));

			build.onLoad({ filter: /.*/, namespace: NAMESPACE }, (args) => ({
				contents: buildRuntimeBridgeModuleCode(args.path, runtimeGlobal),
				loader: 'js'
			}));
		}
	};
}

/**
 * Compiles a custom user `.svelte` or `.ts` module (e.g. in `~/.config/shell/modules/`)
 * in ~15–30ms by externalizing `svelte`, `#gtk`, and `#host` to `globalThis.__SHELL_RUNTIME__`,
 * guaranteeing that dynamically loaded user modules share the exact same Svelte 5 runtime instance.
 */
export async function buildUserModule(options: BuildUserModuleOptions): Promise<esbuild.BuildResult> {
	const isDev = Boolean(options.dev ?? options.pluginOptions?.dev);
	const runtimeGlobal = options.runtimeGlobal ?? '__SHELL_RUNTIME__';
	const conditions = [
		'svelte-custom-renderer',
		'browser',
		...(isDev ? ['development'] : []),
		'module',
		'import',
		'default'
	];

	const isMultiOutput = Boolean(options.outdir);
	const splitting = isMultiOutput ? (options.splitting ?? true) : false;

	return esbuild.build({
		entryPoints: isMultiOutput
			? { [options.entryNames ?? 'index']: options.entryPoint }
			: [options.entryPoint],
		...(isMultiOutput
			? {
					outdir: options.outdir,
					splitting,
					outExtension: { '.js': '.mjs' },
					...(splitting ? { chunkNames: options.chunkNames ?? 'chunks/[name]-[hash]' } : {})
				}
			: options.outfile
				? { outfile: options.outfile }
				: {}),
		...(options.write !== undefined ? { write: options.write } : {}),
		bundle: true,
		format: 'esm',
		target: 'es2022',
		platform: 'neutral',
		mainFields: ['svelte', 'module', 'main'],
		conditions,
		external: ['gi://*', 'resource://*', 'system', 'gettext', 'cairo'],
		minify: options.minify ?? false,
		sourcemap: options.sourcemap ?? false,
		plugins: [
			createShellRuntimeBridgePlugin(runtimeGlobal),
			svelteGjsPlugin({
				dev: isDev,
				async: options.async,
				rendererImport: '#gtk/renderer',
				cssImport: '#gtk/css',
				...options.pluginOptions
			})
		],
		...options.esbuildOptions
	});
}
