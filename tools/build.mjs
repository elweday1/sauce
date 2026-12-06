/**
 * Incremental, Manifest-Driven Shell Builder (`tools/build.mjs`).
 *
 * Architectural guarantees:
 * - Zero hardcoded module entries or provider native helper names!
 * - Core C builds `dist/shell` (`core/*.c`) and `dist/native/libwayland_blur.so`
 *   (`src/gtk/blur/wayland_blur.c`).
 * - Every other entry bundle, native C helper, setup script, and asset is discovered
 *   automatically from `src/{modules,providers}/**\/manifest.json`.
 * - Caches `wayland-scanner` generated protocols and skips unchanged C compilations via
 *   `dist/.build-cache.json` (mtime + compiler-args SHA-256) for sub-second warm rebuilds.
 * - Emits compiled `dist/manifest.json` consumed at runtime by the native C `shell` CLI
 *   and `src/host/checker.ts`.
 * - Compiles user modules & user providers (`shell module build` / `shell provider build`),
 *   including any `manifest.json` `native[]` C helpers they ship!
 */

import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildGjsBundle, buildUserModule } from '../src/gtk/build/esbuild-plugin.ts';
import {
	ROOT,
	discoverManifests,
	filterManifestsByConfig,
	loadManifestFile
} from './manifest.mjs';

const execFileAsync = promisify(execFile);

class IncrementalBuildContext {
	constructor(cachePath, genDir, force = false) {
		this.cachePath = cachePath;
		this.genDir = genDir;
		this.force = force;
		this.cache = this._loadCache();
		this.pkgCache = new Map();
		this.wpDirPromise = null;
		this.protoPromises = new Map();
		this.dirty = false;
	}

	_loadCache() {
		if (this.force) return {};
		try {
			const raw = fsSync.readFileSync(this.cachePath, 'utf8');
			const parsed = JSON.parse(raw);
			return parsed && typeof parsed === 'object' ? parsed : {};
		} catch {
			return {};
		}
	}

	async saveCache() {
		if (!this.dirty) return;
		await fs.mkdir(path.dirname(this.cachePath), { recursive: true });
		await fs.writeFile(this.cachePath, JSON.stringify(this.cache, null, 2) + '\n', 'utf8');
		this.dirty = false;
	}

	async pkgConfig(args) {
		const key = args.join('\0');
		if (!this.pkgCache.has(key)) {
			this.pkgCache.set(
				key,
				execFileAsync('pkg-config', args).then(({ stdout }) => stdout.trim())
			);
		}
		return this.pkgCache.get(key);
	}

	async pkgFlags(flag, pkgs) {
		if (!pkgs || pkgs.length === 0) return [];
		const out = await this.pkgConfig([flag, ...pkgs]);
		return out.split(/\s+/).filter(Boolean);
	}

	async waylandProtocolsDir() {
		if (!this.wpDirPromise) {
			this.wpDirPromise = this.pkgConfig(['--variable=pkgdatadir', 'wayland-protocols']);
		}
		return this.wpDirPromise;
	}

	async computeInputSignature(inputPaths, extraParts) {
		const h = crypto.createHash('sha256');
		for (const part of extraParts) {
			h.update(String(part));
			h.update('\0');
		}
		for (const p of [...inputPaths].sort()) {
			const st = await fs.stat(p);
			h.update(`${p}:${st.size}:${Math.trunc(st.mtimeMs)}\n`);
		}
		return h.digest('hex');
	}

	async generateWaylandProtocol(xmlPath) {
		const stem = path.basename(xmlPath, '.xml');
		if (this.protoPromises.has(stem)) {
			return this.protoPromises.get(stem);
		}
		const promise = (async () => {
			await fs.access(xmlPath);
			await fs.mkdir(this.genDir, { recursive: true });
			const hdr = path.join(this.genDir, `${stem}-client-protocol.h`);
			const src = path.join(this.genDir, `${stem}-protocol.c`);

			const sig = await this.computeInputSignature([xmlPath], ['wayland-scanner', stem]);
			const cacheKey = `proto:${stem}`;
			const upToDate =
				!this.force &&
				this.cache[cacheKey] === sig &&
				fsSync.existsSync(hdr) &&
				fsSync.existsSync(src);

			if (!upToDate) {
				await Promise.all([
					execFileAsync('wayland-scanner', ['client-header', xmlPath, hdr]),
					execFileAsync('wayland-scanner', ['private-code', xmlPath, src])
				]);
				this.cache[cacheKey] = sig;
				this.dirty = true;
			}
			return { hdr, src, xmlPath };
		})();
		this.protoPromises.set(stem, promise);
		return promise;
	}

	async compileC({ label, outputPath, inputFiles, gccArgs }) {
		await fs.mkdir(path.dirname(outputPath), { recursive: true });
		const fullArgs = ['-O2', '-Wall', '-Wextra', '-Werror', ...gccArgs];
		const sig = await this.computeInputSignature(inputFiles, ['gcc', ...fullArgs]);
		const cacheKey = `cc:${outputPath}`;

		if (!this.force && this.cache[cacheKey] === sig && fsSync.existsSync(outputPath)) {
			return { rebuilt: false, label, outputPath };
		}

		try {
			await execFileAsync('gcc', fullArgs);
		} catch (err) {
			const detail = err.stderr || err.stdout || err.message;
			throw new Error(`[shell] Failed compiling ${label}:\n${detail}`, { cause: err });
		}
		this.cache[cacheKey] = sig;
		this.dirty = true;
		return { rebuilt: true, label, outputPath };
	}

	async compileManifestNativeTarget(target, outDir) {
		const wpDir = target.protocols.length > 0 ? await this.waylandProtocolsDir() : null;
		const protoXmls = [
			...target.protocols.map((rel) => path.join(wpDir, rel)),
			...target.localProtocolsAbs
		];
		const generatedProtos = await Promise.all(
			protoXmls.map((xml) => this.generateWaylandProtocol(xml))
		);

		const [pcCflags, pcLibs] = await Promise.all([
			this.pkgFlags('--cflags', target.pkgConfig),
			this.pkgFlags('--libs', target.pkgConfig)
		]);

		const outputPath = path.join(outDir, target.name);
		const gccArgs = [
			...(target.shared ? ['-shared', '-fPIC'] : []),
			...(generatedProtos.length > 0 ? [`-I${this.genDir}`] : []),
			...target.cflags,
			...pcCflags,
			...target.sourcesAbs,
			...generatedProtos.map((p) => p.src),
			'-o',
			outputPath,
			...pcLibs,
			...target.libs
		];

		const inputFiles = [
			...target.sourcesAbs,
			...generatedProtos.flatMap((p) => [p.xmlPath, p.hdr, p.src])
		];

		return this.compileC({
			label: `${target.name} (${target.owner})`,
			outputPath,
			inputFiles,
			gccArgs
		});
	}
}

function parseBuildArgs(args) {
	const opts = {
		dev: false,
		force: false,
		onlyJs: false,
		onlyNative: false,
		fromConfig: null
	};
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--dev') opts.dev = true;
		else if (a === '--force' || a === '-f') opts.force = true;
		else if (a === '--only-js' || a === '--skip-native') opts.onlyJs = true;
		else if (a === '--only-native' || a === '--native-only') opts.onlyNative = true;
		else if (a === '--from-config') {
			const next = args[i + 1];
			if (next && !next.startsWith('-')) {
				opts.fromConfig = next;
				i++;
			} else {
				opts.fromConfig = path.join(os.homedir(), '.config', 'shell', 'settings.json');
			}
		} else if (a.startsWith('--from-config=')) {
			opts.fromConfig = a.slice('--from-config='.length);
		}
	}
	return opts;
}

/**
 * Virtual esbuild plugin providing `#modules/catalog` directly from discovered `src/modules/**\/manifest.json`
 * files — eliminating any hand-maintained central module list in git.
 */
export function createModuleCatalogPlugin(manifests) {
	const NAMESPACE = 'shell-module-catalog';
	return {
		name: 'shell-module-catalog',
		setup(build) {
			build.onResolve({ filter: /^#modules\/catalog$/ }, () => ({
				path: '#modules/catalog',
				namespace: NAMESPACE
			}));

			build.onLoad({ filter: /.*/, namespace: NAMESPACE }, async () => {
				const entries = [];
				const ids = [];
				for (const m of manifests) {
					if (!m.behaviorFileAbs) continue;
					const relImport = `./${path.relative(ROOT, m.behaviorFileAbs).replace(/\\/g, '/')}`;
					ids.push(m.id);
					const detectedSurfaces = [];
					try {
						const srcText = await fs.readFile(m.behaviorFileAbs, 'utf8');
						const surfMatch = srcText.match(/\bsurfaces\s*:\s*\{([\s\S]*?)\}/);
						if (surfMatch) {
							for (const key of ['inline', 'pill', 'card', 'tile', 'detail', 'panel', 'overlay']) {
								if (new RegExp(`\\b${key}\\s*:`).test(surfMatch[1])) {
									detectedSurfaces.push(key);
								}
							}
						}
					} catch {
						// ignore
					}
					const runtimeManifest =
						detectedSurfaces.length > 0
							? { ...m.runtimeManifest, declaredSurfaces: detectedSurfaces }
							: m.runtimeManifest;
					entries.push(
						`\t${JSON.stringify(m.id)}: {\n` +
							`\t\tmanifest: ${JSON.stringify(runtimeManifest)},\n` +
							`\t\tload: () => import(${JSON.stringify(relImport)}).then((m) => m.default)\n` +
							`\t}`
					);
				}
				const contents =
					`export const REGISTERED_MODULES = Object.freeze({\n${entries.join(',\n')}\n});\n` +
					`export const REGISTERED_MODULE_IDS = Object.freeze(${JSON.stringify(ids.sort())});\n` +
					`export const BUILTIN_MODULES = REGISTERED_MODULES;\n` +
					`export const BUILTIN_MODULE_IDS = REGISTERED_MODULE_IDS;\n` +
					`export function registerModules(loader) {\n` +
					`\tloader.registerModules(REGISTERED_MODULES);\n` +
					`}\n` +
					`export const registerBuiltinModules = registerModules;\n`;
				return {
					contents,
					loader: 'js',
					resolveDir: ROOT
				};
			});
		}
	};
}

/**
 * Full repository build:
 * 1. Discovers all `src/modules/**\/manifest.json`
 * 2. Builds code-split GJS bundles (`dist/shell.js` + every manifest `build.entry`) with virtual `#modules/catalog`
 * 3. Incrementally compiles core `dist/shell`, `dist/native/libwayland_blur.so`, and all manifest `build.native[]` targets
 * 4. Copies declared `build.setup.script` & `build.assets[]` into `dist/modules/<id>/`
 * 5. Writes `dist/manifest.json` consumed by `dist/shell` & `runHostChecker()`
 */
export async function cmdBuild(rawArgs = []) {
	const t0 = performance.now();
	const opts = parseBuildArgs(rawArgs);

	const distDir = path.join(ROOT, 'dist');
	const nativeOut = path.join(distDir, 'native');
	const genDir = path.join(nativeOut, 'gen');
	const cachePath = path.join(distDir, '.build-cache.json');
	await fs.mkdir(genDir, { recursive: true });

	let manifests = await discoverManifests(ROOT);
	if (opts.fromConfig) {
		manifests = filterManifestsByConfig(manifests, opts.fromConfig);
	}

	const ctx = new IncrementalBuildContext(cachePath, genDir, opts.force);

	// -------------------------------------------------------------------------
	// 1. GJS Code-Split JS Bundles (main `shell` + every discovered `entry`)
	// -------------------------------------------------------------------------
	const compiledEntries = [];
	if (!opts.onlyNative) {
		fsSync.rmSync(path.join(distDir, 'chunks'), { recursive: true, force: true });

		const entryPoints = {
			shell: path.join(ROOT, 'src', 'main.ts')
		};
		for (const m of manifests) {
			if (!m.entry) continue;
			entryPoints[m.entry.name] = m.entry.sourceAbs;
			compiledEntries.push({
				name: m.entry.name,
				owner: m.owner,
				bundle: `dist/${m.entry.name}.js`,
				args: m.entry.args,
				blurRadius: m.entry.blurRadius,
				...(m.entry.env ? { env: m.entry.env } : {}),
				...(m.entry.demoEnv ? { demoEnv: m.entry.demoEnv } : {})
			});
		}

		const catalogPlugin = createModuleCatalogPlugin(manifests);
		const entryNames = Object.keys(entryPoints);
		const minify = !opts.dev;
		const prodEsbuildOptions = minify ? { keepNames: true } : undefined;
		if (entryNames.length > 1) {
			await buildGjsBundle({
				entryPoints,
				outdir: distDir,
				splitting: true,
				dev: opts.dev,
				minify,
				async: true,
				extraPlugins: [catalogPlugin],
				esbuildOptions: prodEsbuildOptions
			});
			console.log(
				`Built code-split bundles: dist/{${entryNames.join(',')}}.js${opts.dev ? ' (dev)' : ' (minified)'}`
			);
		} else {
			await buildGjsBundle({
				entryPoint: entryPoints.shell,
				outfile: path.join(distDir, 'shell.js'),
				dev: opts.dev,
				minify,
				async: true,
				extraPlugins: [catalogPlugin],
				esbuildOptions: prodEsbuildOptions
			});
			console.log(`Built shell bundle: dist/shell.js${opts.dev ? ' (dev)' : ' (minified)'}`);
		}
	} else {
		for (const m of manifests) {
			if (!m.entry) continue;
			compiledEntries.push({
				name: m.entry.name,
				owner: m.owner,
				bundle: `dist/${m.entry.name}.js`,
				args: m.entry.args,
				blurRadius: m.entry.blurRadius,
				...(m.entry.env ? { env: m.entry.env } : {}),
				...(m.entry.demoEnv ? { demoEnv: m.entry.demoEnv } : {})
			});
		}
	}

	// -------------------------------------------------------------------------
	// 2. Core Native Binaries (`dist/shell` + `dist/native/libwayland_blur.so`)
	//    & Manifest-Declared Provider/Module Native Helpers (Incremental!)
	// -------------------------------------------------------------------------
	const compiledNativeMeta = [];
	const allManifestNative = manifests.flatMap((m) => m.native);
	for (const nt of allManifestNative) {
		compiledNativeMeta.push({
			name: nt.name,
			owner: nt.owner,
			path: `dist/native/${nt.name}`,
			optional: nt.optional,
			...(nt.description ? { description: nt.description } : {})
		});
	}

	if (!opts.onlyJs) {
		const wpDir = await ctx.waylandProtocolsDir();
		const [blurProto, alphaProto, gtkWlCflags, gtkWlLibs] = await Promise.all([
			ctx.generateWaylandProtocol(
				path.join(wpDir, 'staging', 'ext-background-effect', 'ext-background-effect-v1.xml')
			),
			ctx.generateWaylandProtocol(
				path.join(wpDir, 'staging', 'alpha-modifier', 'alpha-modifier-v1.xml')
			),
			ctx.pkgFlags('--cflags', ['gtk4', 'wayland-client']),
			ctx.pkgFlags('--libs', ['gtk4', 'wayland-client'])
		]);

		const coreDir = path.join(ROOT, 'core');
		const coreMakefile = await fs.readFile(path.join(coreDir, 'Makefile'), 'utf8');
		const cflagsMatch = coreMakefile.match(/^CFLAGS\s*\??=\s*(.+)$/m);
		const coreCflags = cflagsMatch
			? cflagsMatch[1].trim().split(/\s+/).filter(Boolean)
			: ['-O2', '-Wall', '-Wextra', '-Werror', '-std=c11', '-D_POSIX_C_SOURCE=200809L'];
		const coreFiles = (await fs.readdir(coreDir)).sort();
		const coreCSources = coreFiles
			.filter((f) => f.endsWith('.c'))
			.map((f) => path.join(coreDir, f));
		const coreHeaders = coreFiles
			.filter((f) => f.endsWith('.h'))
			.map((f) => path.join(coreDir, f));

		const pkgJson = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
		const pkgVersion =
			typeof pkgJson.version === 'string' && /^[0-9A-Za-z.+-]+$/.test(pkgJson.version)
				? pkgJson.version
				: '0.2.0';

		const blurSource = path.join(ROOT, 'src', 'gtk', 'blur', 'wayland_blur.c');

		const nativeJobs = [
			ctx.compileC({
				label: 'dist/sauce (core C entrypoint & IPC)',
				outputPath: path.join(distDir, 'sauce'),
				inputFiles: [
					...coreCSources,
					...coreHeaders,
					path.join(coreDir, 'Makefile'),
					path.join(ROOT, 'package.json')
				],
				gccArgs: [
					...coreCflags,
					`-DSAUCE_VERSION="${pkgVersion}"`,
					`-I${coreDir}`,
					...coreCSources,
					'-o',
					path.join(distDir, 'sauce')
				]
			}),
			ctx.compileC({
				label: 'dist/native/libwayland_blur.so (GTK Wayland blur + alpha)',
				outputPath: path.join(nativeOut, 'libwayland_blur.so'),
				inputFiles: [
					blurSource,
					blurProto.xmlPath,
					blurProto.hdr,
					blurProto.src,
					alphaProto.xmlPath,
					alphaProto.hdr,
					alphaProto.src
				],
				gccArgs: [
					'-shared',
					'-fPIC',
					`-I${genDir}`,
					...gtkWlCflags,
					blurSource,
					blurProto.src,
					alphaProto.src,
					'-o',
					path.join(nativeOut, 'libwayland_blur.so'),
					...gtkWlLibs,
					'-lm'
				]
			}),
			...allManifestNative.map((nt) => ctx.compileManifestNativeTarget(nt, nativeOut))
		];

		const results = await Promise.all(nativeJobs);
		const rebuilt = results.filter((r) => r.rebuilt);
		const cached = results.length - rebuilt.length;
		for (const r of rebuilt) {
			console.log(`Built ${r.label}`);
		}
		if (cached > 0) {
			console.log(`Skipped ${cached} up-to-date native target(s) (use --force to rebuild)`);
		}
	}

	// -------------------------------------------------------------------------
	// 3. Stage Setup Scripts & Assets into `dist/modules/<id>/`
	// -------------------------------------------------------------------------
	const compiledSetups = [];
	for (const m of manifests) {
		const stageDir = path.join(distDir, 'modules', m.id);
		if (m.setup || m.assets.length > 0) {
			await fs.mkdir(stageDir, { recursive: true });
		}
		if (m.setup) {
			const dstScript = path.join(stageDir, m.setup.script);
			await fs.mkdir(path.dirname(dstScript), { recursive: true });
			await fs.copyFile(m.setup.scriptAbs, dstScript);
			await fs.chmod(dstScript, 0o755);
			compiledSetups.push({
				id: m.setup.id,
				owner: m.owner,
				script: path.posix.join('dist', 'modules', m.id, m.setup.script),
				needsRoot: m.setup.needsRoot,
				actions: m.setup.actions,
				description: m.setup.description
			});
		}
		for (const asset of m.assets) {
			const dstAsset = path.join(stageDir, asset.rel);
			await fs.mkdir(path.dirname(dstAsset), { recursive: true });
			await fs.copyFile(asset.abs, dstAsset);
		}
	}

	// -------------------------------------------------------------------------
	// 4. Emit Compiled Runtime Manifest (`dist/manifest.json`) & Save Cache
	// -------------------------------------------------------------------------
	const compiledManifest = {
		version: 1,
		entries: compiledEntries,
		setups: compiledSetups,
		native: compiledNativeMeta
	};
	await fs.writeFile(
		path.join(distDir, 'manifest.json'),
		JSON.stringify(compiledManifest, null, 2) + '\n',
		'utf8'
	);
	await ctx.saveCache();

	const elapsed = ((performance.now() - t0) / 1000).toFixed(2);
	console.log(
		`Build complete in ${elapsed}s (${compiledEntries.length} entry, ${compiledSetups.length} setup, ${compiledNativeMeta.length} module native helpers).`
	);
}

/**
 * Compiles a custom user module (`.svelte` / `.ts` / directory),
 * plus any `manifest.json` `native[]` C helpers it declares!
 *
 * @param {string[]} args
 */
export async function cmdBuildUserTarget(args) {
	let target = '';
	let outfile = '';
	let nativeOutDir = '';
	let force = false;

	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === '--force' || a === '-f') force = true;
		else if (a === '--native-out' && i + 1 < args.length) nativeOutDir = path.resolve(args[++i]);
		else if (a.startsWith('--native-out=')) nativeOutDir = path.resolve(a.slice('--native-out='.length));
		else if (!target) target = a;
		else if (!outfile) outfile = path.resolve(a);
	}

	if (!target) {
		throw new Error('Usage: shell module build <path-to-module-dir-or-entry> [outfile] [--native-out <dir>]');
	}

	const resolvedTarget = path.resolve(target);
	const stat = await fs.stat(resolvedTarget);
	const targetDir = stat.isDirectory() ? resolvedTarget : path.dirname(resolvedTarget);

	let entryPoint = resolvedTarget;
	if (stat.isDirectory()) {
		let found = false;
		for (const candidate of ['index.ts', 'index.svelte.ts', 'index.svelte', 'index.js']) {
			const p = path.join(resolvedTarget, candidate);
			if (fsSync.existsSync(p)) {
				entryPoint = p;
				found = true;
				break;
			}
		}
		if (!found) {
			throw new Error(`No index.{ts,svelte.ts,svelte,js} found in ${resolvedTarget}`);
		}
		if (!outfile) {
			outfile = path.join(resolvedTarget, 'index.mjs');
		}
	} else if (!outfile) {
		outfile = resolvedTarget.replace(/\.(svelte\.ts|svelte|ts|js)$/, '.mjs');
	}

	const t0 = performance.now();
	await buildUserModule({
		entryPoint,
		outfile,
		async: true
	});
	const dt = (performance.now() - t0).toFixed(1);
	console.log(`Built user module: ${outfile} (${dt} ms)`);

	// If this user module ships its own `manifest.json` with `native[]`, compile them too!
	const localManifestPath = path.join(targetDir, 'manifest.json');
	if (fsSync.existsSync(localManifestPath)) {
		const manifest = await loadManifestFile(localManifestPath, targetDir);
		if (manifest.native.length > 0) {
			const destNative =
				nativeOutDir || path.join(os.homedir(), '.config', 'shell', 'native');
			const genDir = path.join(destNative, 'gen');
			const cachePath = path.join(destNative, '.build-cache.json');
			const ctx = new IncrementalBuildContext(cachePath, genDir, force);
			for (const nt of manifest.native) {
				const res = await ctx.compileManifestNativeTarget(nt, destNative);
				console.log(
					res.rebuilt
						? `Built module native helper: ${res.outputPath}`
						: `Up-to-date module native helper: ${res.outputPath}`
				);
			}
			await ctx.saveCache();
		}
	}
}
