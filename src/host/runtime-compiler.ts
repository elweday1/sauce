/**
 * Zero-Toolchain Userspace Drop-In Module Compiler (`src/host/runtime-compiler.ts`).
 *
 * Enables dropping raw `.svelte`, `.svelte.ts`, `.ts`, `.js`, `.css`, and `.json`
 * files straight into a userspace module directory (e.g. `~/.config/shell/modules/<id>/`)
 * without running Node, esbuild, or Vite manually:
 *
 * - Checks a fast directory fingerprint (`relPath:size:mtimeMs` + ABI stamp) before loading
 *   any compiler JS so warm boots pay ZERO compiler parse cost and run native `import()`.
 * - On cache miss, lazily invokes Svelte 5 (`dist/svelte-compiler.js`) directly inside GJS,
 *   compiles `.svelte` + `<script lang="ts">` + `.ts` / `.svelte.ts` / `.css`, generates
 *   native ESM bridge shims in `_bridge/`, and rewrites local & bridged imports cleanly.
 */

import {
	fileExistsSync,
	getHostGI,
	getNodeBuiltin,
	normalizePosixPath,
	readTextFileSync
} from './env.ts';
import {
	SHELL_RUNTIME_ABI_STAMP,
	SHELL_RUNTIME_BRIDGE_RE,
	SHELL_RUNTIME_BRIDGE_SPECIFIERS,
	buildRuntimeEsmBridgeCode,
	resolveRuntimeBridgeEntry
} from './runtime-bridge.ts';
import { hoistStaticGtkProps } from '../gtk/renderer/hoist-transform.ts';

export const DROPIN_ENTRY_CANDIDATES = [
	'index.mjs',
	'index.ts',
	'index.svelte.ts',
	'index.js',
	'index.svelte'
] as const;

export interface RuntimeCompilerFs {
	exists(filePath: string): boolean;
	isDir(dirPath: string): boolean;
	readText(filePath: string): string | null;
	writeText(filePath: string, content: string): void;
	mkdirp(dirPath: string): void;
	listDir(dirPath: string): string[];
	statMeta(filePath: string): { readonly size: number; readonly mtimeMs: number } | null;
	unlink?(filePath: string): void;
	rmTree?(dirPath: string): void;
}

export interface RuntimeSvelteCompileResult {
	readonly js: { readonly code: string };
	readonly css?: { readonly code: string } | null;
}

export interface RuntimeSvelteCompiler {
	compile(source: string, options: Record<string, unknown>): RuntimeSvelteCompileResult;
}

export interface CompileUserspaceModuleOptions {
	readonly moduleId: string;
	readonly moduleDir: string;
	readonly cacheDir: string;
	readonly loadCompiler: () => Promise<RuntimeSvelteCompiler>;
	readonly runtimeGlobal?: string;
	readonly dev?: boolean;
	readonly forceRecompile?: boolean;
	readonly fs?: RuntimeCompilerFs;
	readonly beforeBridgeResolve?: () => Promise<void> | void;
}

export interface CompileUserspaceModuleResult {
	readonly entryPath: string;
	readonly compiled: boolean;
	readonly cached: boolean;
	readonly fileCount: number;
	readonly fingerprint?: string;
	readonly importToken?: string;
	readonly cssIds?: readonly string[];
}

const SKIP_DIR_NAMES = new Set(['.git', 'node_modules', 'native', 'dist', '__pycache__']);
const writtenBridgeKeys = new Map<string, string>();
const bridgeSyncLocks = new Map<string, Promise<unknown>>();
const inFlightCompiles = new Map<string, Promise<unknown>>();
const bridgeSigCache = new WeakMap<object, string>();
const moduleComponentCssIds = new Map<string, Set<string>>();

/** Returns tracked component CSS IDs registered by a compiled userspace module. */
export function getModuleComponentCssIds(moduleId: string): readonly string[] {
	const set = moduleComponentCssIds.get(moduleId);
	return set ? [...set] : [];
}

function invokeUnregisterComponentCss(cssIds: Iterable<string>): void {
	const rt = (globalThis as Record<string, any>).__SHELL_RUNTIME__;
	const cssBridge = resolveRuntimeBridgeEntry(rt, '#gtk/css') as
		| { unregisterComponentCss?: (id: string) => boolean }
		| undefined;
	const unregister = cssBridge?.unregisterComponentCss;
	if (typeof unregister !== 'function') return;
	for (const cssId of cssIds) {
		try {
			unregister(cssId);
		} catch {
			// ignore cleanup errors during module stop/reload
		}
	}
}

/** Unregisters and clears all tracked component CSS IDs registered for `moduleId`. */
export function unregisterModuleComponentCssIds(moduleId: string): void {
	const set = moduleComponentCssIds.get(moduleId);
	if (!set) return;
	moduleComponentCssIds.delete(moduleId);
	invokeUnregisterComponentCss(set);
}
let atomicTmpSeq = 0;
let compileBustSeq = 0;
const runtimePidTag = (() => {
	const proc = (globalThis as { process?: { pid?: unknown } }).process;
	if (proc && typeof proc.pid === 'number') return String(proc.pid);
	return Math.floor(Math.random() * 0xffffffff).toString(16);
})();

async function runSerialized<T>(
	locks: Map<string, Promise<unknown>>,
	key: string,
	fn: () => Promise<T>
): Promise<T> {
	const prev = locks.get(key) ?? Promise.resolve();
	const next = prev.catch(() => {}).then(fn);
	locks.set(key, next);
	try {
		return await next;
	} finally {
		if (locks.get(key) === next) {
			locks.delete(key);
		}
	}
}
const SIGNATURE_SPECIFIERS = [
	'#ui',
	'#host',
	'#sys',
	'#gtk',
	'#kit',
	'#ui/motion',
	'#ui/gestures',
	'#ui/surface',
	'#ui/image',
	'#gtk/renderer'
] as const;

function fnv1a32Hex(input: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < input.length; i++) {
		hash ^= input.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash.toString(16).padStart(8, '0');
}

function computeRuntimeBridgeSignature(rt: Record<string, any> | null | undefined): string {
	if (!rt || typeof rt !== 'object') return '';
	const cached = bridgeSigCache.get(rt);
	if (cached !== undefined) return cached;

	const parts: string[] = [`abi:${SHELL_RUNTIME_ABI_STAMP}`];
	for (const spec of SIGNATURE_SPECIFIERS) {
		const target = resolveRuntimeBridgeEntry(rt, spec);
		if (!target || (typeof target !== 'object' && typeof target !== 'function')) continue;
		const keys = Object.keys(target).sort();
		if (keys.length === 0) continue;
		parts.push(`${spec}:${keys.join(',')}`);
	}

	const sig = parts.length > 0 ? fnv1a32Hex(parts.join('\n')) : '';
	bridgeSigCache.set(rt, sig);
	return sig;
}

/** Creates a dual-runtime GJS/Node filesystem adapter for runtime compilation. */
export function createDefaultCompilerFs(): RuntimeCompilerFs {
	const Gio = getHostGI('Gio', '2.0');
	const GLib = getHostGI('GLib', '2.0');
	const nodeFs = Gio?.File ? null : getNodeBuiltin<typeof import('node:fs')>('node:fs');
	const nodePath = Gio?.File ? null : getNodeBuiltin<typeof import('node:path')>('node:path');

	const mkdirp = (dirPath: string): void => {
		if (GLib?.mkdir_with_parents) {
			GLib.mkdir_with_parents(dirPath, 0o755);
			return;
		}
		nodeFs?.mkdirSync(dirPath, { recursive: true });
	};

	const rmTree = (dirPath: string): void => {
		if (Gio?.File) {
			try {
				const root = Gio.File.new_for_path(dirPath);
				if (!root.query_exists(null)) return;
				const removeRec = (file: any): void => {
					const type = file.query_file_type(Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS, null);
					if (type === Gio.FileType.DIRECTORY) {
						const en = file.enumerate_children(
							'standard::name',
							Gio.FileQueryInfoFlags.NOFOLLOW_SYMLINKS,
							null
						);
						while (true) {
							const info = en.next_file(null);
							if (!info) break;
							removeRec(file.get_child(info.get_name()));
						}
						en.close(null);
					}
					file.delete(null);
				};
				removeRec(root);
			} catch {
				// ignore
			}
			return;
		}
		try {
			nodeFs?.rmSync(dirPath, { recursive: true, force: true });
		} catch {
			// ignore
		}
	};

	return {
		exists: (p) => fileExistsSync(p),
		isDir: (p) => {
			if (GLib?.file_test) {
				try {
					return Boolean(GLib.file_test(p, GLib.FileTest.IS_DIR));
				} catch {
					return false;
				}
			}
			try {
				return Boolean(nodeFs?.statSync(p).isDirectory());
			} catch {
				return false;
			}
		},
		readText: (p) => readTextFileSync(p),
		writeText: (p, content) => {
			const slash = p.lastIndexOf('/');
			if (slash > 0) mkdirp(p.slice(0, slash));
			if (GLib?.file_set_contents && Gio?.File) {
				const tmp = `${p}.tmp.${runtimePidTag}.${Date.now()}.${++atomicTmpSeq}`;
				try {
					GLib.file_set_contents(tmp, content);
					Gio.File.new_for_path(tmp).move(
						Gio.File.new_for_path(p),
						Gio.FileCopyFlags.OVERWRITE,
						null,
						null
					);
				} catch (err) {
					try {
						const f = Gio.File.new_for_path(tmp);
						if (f.query_exists(null)) f.delete(null);
					} catch {
						// ignore cleanup failure
					}
					throw err;
				}
				return;
			}
			if (nodeFs && nodePath) {
				nodeFs.mkdirSync(nodePath.dirname(p), { recursive: true });
				const tmp = `${p}.tmp.${runtimePidTag}.${Date.now()}.${++atomicTmpSeq}`;
				try {
					nodeFs.writeFileSync(tmp, content, 'utf8');
					nodeFs.renameSync(tmp, p);
				} catch (err) {
					try {
						if (nodeFs.existsSync(tmp)) nodeFs.unlinkSync(tmp);
					} catch {
						// ignore cleanup failure
					}
					throw err;
				}
			}
		},
		unlink: (filePath) => {
			if (Gio?.File) {
				try {
					const f = Gio.File.new_for_path(filePath);
					if (f.query_exists(null)) f.delete(null);
				} catch {
					// ignore
				}
				return;
			}
			try {
				if (nodeFs?.existsSync(filePath)) nodeFs.unlinkSync(filePath);
			} catch {
				// ignore
			}
		},
		mkdirp,
		listDir: (dirPath) => {
			if (Gio?.File) {
				try {
					const dir = Gio.File.new_for_path(dirPath);
					if (!dir.query_exists(null)) return [];
					const en = dir.enumerate_children(
						'standard::name',
						Gio.FileQueryInfoFlags.NONE,
						null
					);
					const out: string[] = [];
					while (true) {
						const info = en.next_file(null);
						if (!info) break;
						out.push(String(info.get_name()));
					}
					en.close(null);
					return out;
				} catch {
					return [];
				}
			}
			try {
				return nodeFs ? nodeFs.readdirSync(dirPath) : [];
			} catch {
				return [];
			}
		},
		statMeta: (filePath) => {
			if (Gio?.File) {
				try {
					const file = Gio.File.new_for_path(filePath);
					if (!file.query_exists(null)) return null;
					const info = file.query_info(
						'standard::size,time::modified,time::modified-usec',
						Gio.FileQueryInfoFlags.NONE,
						null
					);
					const size = Number(info.get_size?.() ?? 0);
					const secs = Number(info.get_attribute_uint64?.('time::modified') ?? 0);
					const usec = Number(info.get_attribute_uint32?.('time::modified-usec') ?? 0);
					return { size, mtimeMs: secs * 1000 + Math.floor(usec / 1000) };
				} catch {
					return null;
				}
			}
			try {
				const st = nodeFs?.statSync(filePath);
				return st ? { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) } : null;
			} catch {
				return null;
			}
		},
		rmTree
	};
}

/** Resolves the highest-priority entrypoint filename inside a module directory, or `null`. */
export function resolveModuleEntryFile(
	moduleDir: string,
	fs: RuntimeCompilerFs = createDefaultCompilerFs()
): string | null {
	const dir = moduleDir.replace(/\/+$/, '');
	for (const candidate of DROPIN_ENTRY_CANDIDATES) {
		if (fs.exists(`${dir}/${candidate}`)) return candidate;
	}
	return null;
}

function hashFnv1a64(input: string): string {
	let h1 = 0x811c9dc5;
	let h2 = 0x9e3779b9;
	for (let i = 0; i < input.length; i++) {
		const c = input.charCodeAt(i);
		h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
		h2 = Math.imul(h2 ^ ((c + i) & 0xffff), 0x85ebca6b) >>> 0;
	}
	return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function collectFingerprintFiles(
	rootDir: string,
	relPrefix: string,
	fs: RuntimeCompilerFs,
	out: string[]
): void {
	const names = fs.listDir(relPrefix ? `${rootDir}/${relPrefix}` : rootDir).sort();
	for (const name of names) {
		if (!name || name.startsWith('.') || SKIP_DIR_NAMES.has(name)) continue;
		const rel = relPrefix ? `${relPrefix}/${name}` : name;
		const abs = `${rootDir}/${rel}`;
		if (fs.isDir(abs)) {
			collectFingerprintFiles(rootDir, rel, fs, out);
		} else {
			const st = fs.statMeta(abs);
			out.push(st ? `${rel}:${st.size}:${st.mtimeMs}` : `${rel}:0:0`);
		}
	}
}

function computeDirFingerprint(rootDir: string, entryRel: string, fs: RuntimeCompilerFs): string {
	const entries: string[] = [`abi:${SHELL_RUNTIME_ABI_STAMP}`, `entry:${entryRel}`];
	collectFingerprintFiles(rootDir, '', fs, entries);
	return hashFnv1a64(entries.join('\n'));
}

function bridgeSlug(specifier: string): string {
	return specifier.replace(/[^A-Za-z0-9._-]/g, '__');
}

function relativePosixPath(fromFile: string, toFile: string): string {
	const fromParts = normalizePosixPath(fromFile).split('/').slice(0, -1);
	const toParts = normalizePosixPath(toFile).split('/');
	let common = 0;
	while (common < fromParts.length && common < toParts.length && fromParts[common] === toParts[common]) {
		common++;
	}
	const ups = fromParts.length - common;
	const down = toParts.slice(common);
	const joined = [...Array(ups).fill('..'), ...down].join('/');
	if (!joined) return './';
	return joined.startsWith('.') ? joined : `./${joined}`;
}

const REGEX_BEFORE_KEYWORDS = new Set([
	'return',
	'throw',
	'case',
	'in',
	'of',
	'instanceof',
	'typeof',
	'void',
	'delete',
	'new',
	'yield',
	'await',
	'else',
	'do',
	'export',
	'default'
]);

function scanRegexLiteral(code: string, start: number): number {
	let j = start + 1;
	let inClass = false;
	while (j < code.length) {
		const c = code[j];
		if (c === '\\') {
			j += 2;
			continue;
		}
		if (c === '\n' || c === '\r') {
			return start + 1;
		}
		if (c === '[' && !inClass) {
			inClass = true;
		} else if (c === ']' && inClass) {
			inClass = false;
		} else if (c === '/' && !inClass) {
			j++;
			while (j < code.length && /[A-Za-z]/.test(code[j])) j++;
			return j;
		}
		j++;
	}
	return start + 1;
}

function skipTemplateExpression(code: string, start: number): number {
	let i = start;
	let depth = 1;
	let prevAllowsRegex = true;

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv !== null) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === '{') {
			depth++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			depth--;
			if (depth === 0) return i + 1;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if ((ch === '+' || ch === '-') && code[i + 1] === ch) {
			prevAllowsRegex = false;
			i += 2;
			continue;
		}
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		const tok = readIdentAt(code, i);
		if (tok) {
			prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(tok.ident);
			i = tok.end;
			continue;
		}
		if (/[0-9]/.test(ch)) {
			while (i < code.length && /[0-9A-Za-z_.]/.test(code[i])) i++;
			prevAllowsRegex = false;
			continue;
		}
		prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		i++;
	}
	return code.length;
}

function skipTemplateLiteral(code: string, start: number): number {
	let i = start + 1;
	while (i < code.length) {
		const c = code[i];
		if (c === '\\') {
			i += 2;
			continue;
		}
		if (c === '`') {
			return i + 1;
		}
		if (c === '$' && code[i + 1] === '{') {
			i = skipTemplateExpression(code, i + 2);
			continue;
		}
		i++;
	}
	return code.length;
}

function skipTrivia(
	code: string,
	i: number,
	prevAllowsRegex: boolean
): { next: number; kind: 'comment' | 'value' } | null {
	const ch = code[i];
	const next = code[i + 1];
	if (ch === '/' && next === '/') {
		const nl = code.indexOf('\n', i + 2);
		return { next: nl < 0 ? code.length : nl + 1, kind: 'comment' };
	}
	if (ch === '/' && next === '*') {
		const end = code.indexOf('*/', i + 2);
		return { next: end < 0 ? code.length : end + 2, kind: 'comment' };
	}
	if (ch === '/' && prevAllowsRegex) {
		const end = scanRegexLiteral(code, i);
		if (end > i + 1) {
			return { next: end, kind: 'value' };
		}
	}
	if (ch === '`') {
		return { next: skipTemplateLiteral(code, i), kind: 'value' };
	}
	if (ch === '\'' || ch === '"') {
		let j = i + 1;
		while (j < code.length) {
			if (code[j] === '\\') {
				j += 2;
				continue;
			}
			if (code[j] === ch) return { next: j + 1, kind: 'value' };
			j++;
		}
		return { next: code.length, kind: 'value' };
	}
	return null;
}

function skipWsAndComments(code: string, i: number): number {
	while (i < code.length) {
		const c = code[i];
		if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
			i++;
			continue;
		}
		if (c === '/' && code[i + 1] === '/') {
			const nl = code.indexOf('\n', i + 2);
			i = nl < 0 ? code.length : nl + 1;
			continue;
		}
		if (c === '/' && code[i + 1] === '*') {
			const end = code.indexOf('*/', i + 2);
			i = end < 0 ? code.length : end + 2;
			continue;
		}
		break;
	}
	return i;
}

function readIdentAt(code: string, i: number): { ident: string; end: number } | null {
	if (i >= code.length || !/[A-Za-z_$]/.test(code[i])) return null;
	let j = i + 1;
	while (j < code.length && /[A-Za-z0-9_$]/.test(code[j])) j++;
	return { ident: code.slice(i, j), end: j };
}

/**
 * Converts top-level `export default` declarations into a named local + tracks export identifier
 * so `.ts` / `.svelte.ts` sources compile cleanly inside `<script module lang="ts">`.
 */
function rewriteTopLevelExportDefault(source: string): { code: string; defaultIdent: string | null } {
	let braceDepth = 0;
	let i = 0;
	let out = '';
	let cursor = 0;
	let defaultIdent: string | null = null;
	let prevAllowsRegex = true;

	while (i < source.length) {
		const triv = skipTrivia(source, i, prevAllowsRegex);
		if (triv !== null) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = source[i];
		if (ch === '{') {
			braceDepth++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			braceDepth = Math.max(0, braceDepth - 1);
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		if ((ch === '+' || ch === '-') && source[i + 1] === ch) {
			prevAllowsRegex = false;
			i += 2;
			continue;
		}

		if (i === 0 || !/[A-Za-z0-9_$]/.test(source[i - 1])) {
			const tok = readIdentAt(source, i);
			if (tok) {
				if (braceDepth === 0 && tok.ident === 'export') {
					const p2 = skipWsAndComments(source, tok.end);
					const tok2 = readIdentAt(source, p2);
					if (tok2 && tok2.ident === 'default' && !defaultIdent) {
						const afterDef = skipWsAndComments(source, tok2.end);
						const nextTok = readIdentAt(source, afterDef);
						let declName: string | null = null;
						if (nextTok?.ident === 'class') {
							const namePos = skipWsAndComments(source, nextTok.end);
							const clsTok = readIdentAt(source, namePos);
							if (clsTok && clsTok.ident !== 'extends' && clsTok.ident !== 'implements') {
								declName = clsTok.ident;
							}
						} else if (nextTok?.ident === 'function') {
							const namePos = skipWsAndComments(source, nextTok.end);
							const fnTok = readIdentAt(source, namePos);
							if (fnTok) declName = fnTok.ident;
						} else if (nextTok?.ident === 'async') {
							const fnPos = skipWsAndComments(source, nextTok.end);
							const fnKw = readIdentAt(source, fnPos);
							if (fnKw?.ident === 'function') {
								const namePos = skipWsAndComments(source, fnKw.end);
								const fnTok = readIdentAt(source, namePos);
								if (fnTok) declName = fnTok.ident;
							}
						}

						out += source.slice(cursor, i);
						if (declName) {
							defaultIdent = declName;
							cursor = afterDef;
							i = afterDef;
							prevAllowsRegex = true;
							continue;
						}
						defaultIdent = '__sauce_default_export__';
						out += 'const __sauce_default_export__ = ';
						cursor = afterDef;
						i = afterDef;
						prevAllowsRegex = true;
						continue;
					}
				}
				prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(tok.ident);
				i = tok.end;
				continue;
			}
		}

		if (/[0-9]/.test(ch)) {
			while (i < source.length && /[0-9A-Za-z_.]/.test(source[i])) i++;
			prevAllowsRegex = false;
			continue;
		}
		prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		i++;
	}

	out += source.slice(cursor);
	return { code: out, defaultIdent };
}

function stripDummySvelteComponentExport(jsCode: string): string {
	return jsCode.replace(
		/\n?export default function\s+[A-Za-z0-9_$]+\s*\([^)]*\)\s*\{[\s\S]*$/m,
		'\n'
	);
}

/**
 * Compiles `.ts` / `.svelte.ts` / `.svelte.js` using Svelte 5's `<script module lang="ts">` compiler
 * (pure JS, works inside GJS with zero TypeScript compiler or esbuild binary).
 */
function compileTsOrRuneModule(
	source: string,
	filename: string,
	compiler: RuntimeSvelteCompiler,
	dev: boolean
): string {
	const safeBody = source.replace(/<\/script/gi, '<\\/script');
	const { code: rewrittenBody, defaultIdent } = rewriteTopLevelExportDefault(safeBody);
	const wrapped = `<script module lang="ts">\n${rewrittenBody}\n</script>\n`;
	const compiled = compiler.compile(wrapped, {
		filename,
		generate: 'client',
		dev,
		experimental: {
			customRenderer: '#gtk/renderer'
		}
	});
	let js = stripDummySvelteComponentExport(hoistStaticGtkProps(compiled.js.code));
	if (defaultIdent) {
		js = `${js.trimEnd()}\nexport default ${defaultIdent};\n`;
	}
	return js;
}

/**
 * Rewrites real ESM specifiers (`import ... from '...'`, `export ... from '...'`, `import '...'`,
 * and dynamic `import('...')`) outside comments and string literals.
 */
function rewriteModuleSpecifiers(code: string, rewrite: (specifier: string) => string): string {
	let out = '';
	let cursor = 0;
	let i = 0;
	let braceDepth = 0;
	let prevAllowsRegex = true;

	const replaceQuotedAt = (quoteIdx: number): number => {
		const quote = code[quoteIdx];
		let end = quoteIdx + 1;
		while (end < code.length) {
			if (code[end] === '\\') {
				end += 2;
				continue;
			}
			if (code[end] === quote) break;
			end++;
		}
		if (end >= code.length || quote === '`') return quoteIdx + 1;
		const spec = code.slice(quoteIdx + 1, end);
		const nextSpec = rewrite(spec);
		if (nextSpec !== spec) {
			out += code.slice(cursor, quoteIdx) + JSON.stringify(nextSpec);
			cursor = end + 1;
		}
		prevAllowsRegex = false;
		return end + 1;
	};

	while (i < code.length) {
		const triv = skipTrivia(code, i, prevAllowsRegex);
		if (triv !== null) {
			if (triv.kind === 'value') prevAllowsRegex = false;
			i = triv.next;
			continue;
		}
		const ch = code[i];
		if (ch === '{') {
			braceDepth++;
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === '}') {
			braceDepth = Math.max(0, braceDepth - 1);
			prevAllowsRegex = true;
			i++;
			continue;
		}
		if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
			i++;
			continue;
		}
		if ((ch === '+' || ch === '-') && code[i + 1] === ch) {
			prevAllowsRegex = false;
			i += 2;
			continue;
		}

		const isWordStart = i === 0 || !/[A-Za-z0-9_$]/.test(code[i - 1]);
		if (isWordStart) {
			const tok = readIdentAt(code, i);
			if (tok) {
				// Dynamic import('spec') at any depth (avoiding method declarations `import(`)
				if (tok.ident === 'import') {
					const afterKw = skipWsAndComments(code, tok.end);
					if (code[afterKw] === '(') {
						const argStart = skipWsAndComments(code, afterKw + 1);
						if (code[argStart] === '\'' || code[argStart] === '"') {
							i = replaceQuotedAt(argStart);
							continue;
						}
					}
					// Top-level side-effect `import 'spec'`
					if (braceDepth === 0 && (code[afterKw] === '\'' || code[afterKw] === '"')) {
						i = replaceQuotedAt(afterKw);
						continue;
					}
				}

				// Top-level `import ... from 'spec'` or `export { ... } / * [as ns] from 'spec'`
				if (braceDepth === 0 && (tok.ident === 'import' || tok.ident === 'export')) {
					const afterKw = skipWsAndComments(code, tok.end);
					let shouldScanFrom: boolean;
					if (tok.ident === 'import') {
						shouldScanFrom = code[afterKw] !== '.' && code[afterKw] !== '(';
					} else {
						let afterExp = afterKw;
						const subKw = readIdentAt(code, afterExp);
						if (subKw?.ident === 'type') {
							afterExp = skipWsAndComments(code, subKw.end);
						}
						shouldScanFrom = code[afterExp] === '{' || code[afterExp] === '*';
					}
					if (shouldScanFrom) {
						let scan = tok.end;
						let innerBrace = 0;
						let innerRegexOk = true;
						let stmtEnd = -1;
						while (scan < code.length) {
							const sk = skipTrivia(code, scan, innerRegexOk);
							if (sk !== null) {
								if (sk.kind === 'value') innerRegexOk = false;
								scan = sk.next;
								continue;
							}
							const sc = code[scan];
							if (sc === '{') {
								innerBrace++;
								innerRegexOk = true;
								scan++;
								continue;
							}
							if (sc === '}') {
								innerBrace = Math.max(0, innerBrace - 1);
								innerRegexOk = true;
								scan++;
								continue;
							}
							if (innerBrace === 0 && (sc === ';' || sc === '=' || sc === '(' || sc === ')')) {
								break;
							}
							if (
								innerBrace === 0 &&
								(scan === 0 || !/[A-Za-z0-9_$]/.test(code[scan - 1]))
							) {
								const sub = readIdentAt(code, scan);
								if (sub?.ident === 'from') {
									const afterFrom = skipWsAndComments(code, sub.end);
									if (code[afterFrom] === '\'' || code[afterFrom] === '"') {
										stmtEnd = replaceQuotedAt(afterFrom);
										break;
									}
								}
							}
							innerRegexOk = sc !== ')' && sc !== ']' && sc !== '.';
							scan++;
						}
						if (stmtEnd > i) {
							prevAllowsRegex = true;
							i = stmtEnd;
							continue;
						}
					}
				}

				prevAllowsRegex = REGEX_BEFORE_KEYWORDS.has(tok.ident);
				i = tok.end;
				continue;
			}
		}

		if (/[0-9]/.test(ch)) {
			while (i < code.length && /[0-9A-Za-z_.]/.test(code[i])) i++;
			prevAllowsRegex = false;
			continue;
		}
		prevAllowsRegex = ch !== ')' && ch !== ']' && ch !== '.';
		i++;
	}

	out += code.slice(cursor);
	return out;
}

function resolveLocalModuleFile(
	moduleDir: string,
	fromRel: string,
	specifier: string,
	fs: RuntimeCompilerFs
): string | null {
	const dirPrefix = fromRel.includes('/') ? fromRel.slice(0, fromRel.lastIndexOf('/')) : '';
	const joined = dirPrefix ? `${dirPrefix}/${specifier}` : specifier;
	const norm = normalizePosixPath(joined);
	if (norm.startsWith('..')) return null;

	const candidates: string[] = [norm];
	if (norm.endsWith('.js')) {
		const stem = norm.slice(0, -3);
		candidates.push(`${stem}.ts`, `${stem}.svelte.ts`, `${stem}.svelte.js`);
	} else if (!/\.[a-z0-9]+$/i.test(norm)) {
		candidates.push(
			`${norm}.ts`,
			`${norm}.svelte.ts`,
			`${norm}.js`,
			`${norm}.mjs`,
			`${norm}.svelte`,
			`${norm}/index.ts`,
			`${norm}/index.svelte.ts`,
			`${norm}/index.js`,
			`${norm}/index.mjs`,
			`${norm}/index.svelte`
		);
	}

	const root = moduleDir.replace(/\/+$/, '');
	for (const rel of candidates) {
		if (fs.exists(`${root}/${rel}`) && !fs.isDir(`${root}/${rel}`)) {
			return rel;
		}
	}
	return null;
}

function prebuiltBundleNeedsCompile(rawSource: string): boolean {
	// Prebuilt esbuild modules resolve bridge imports via `globalThis.__SHELL_RUNTIME__` directly
	// and have zero unresolved local `.svelte`/`.ts`/`.css` or `#ui`/`#host`/`svelte` specifiers.
	let needs = false;
	rewriteModuleSpecifiers(rawSource, (spec) => {
		if (
			SHELL_RUNTIME_BRIDGE_RE.test(spec) ||
			spec.endsWith('.svelte') ||
			spec.endsWith('.ts') ||
			spec.endsWith('.css')
		) {
			needs = true;
		}
		return spec;
	});
	return needs;
}

interface StoredModuleMeta {
	fingerprint?: string;
	importToken?: string;
	abiStamp?: string;
	bridgeSig?: string;
	entryOut?: string;
	fileCount?: number;
	bridgeSpecifiers?: string[];
	compiledRelFiles?: string[];
	cssIds?: string[];
}

function readStoredModuleMeta(fs: RuntimeCompilerFs, metaPath: string): StoredModuleMeta | null {
	const rawMeta = fs.readText(metaPath);
	if (!rawMeta) return null;
	try {
		const parsed = JSON.parse(rawMeta) as StoredModuleMeta;
		return parsed && typeof parsed === 'object' ? parsed : null;
	} catch {
		return null;
	}
}

/**
 * Compiles a userspace drop-in module directory (raw `.svelte`, `.ts`, `.svelte.ts`, `.css`, or `.mjs`)
 * into a hash-cached pure ESM directory ready for native GJS `import()`.
 */
export async function compileUserspaceModule(
	opts: CompileUserspaceModuleOptions
): Promise<CompileUserspaceModuleResult> {
	const fs = opts.fs ?? createDefaultCompilerFs();
	const moduleDir = opts.moduleDir.replace(/\/+$/, '');
	const entryRel = resolveModuleEntryFile(moduleDir, fs);
	if (!entryRel) {
		throw new Error(`No module entrypoint found in "${moduleDir}".`);
	}

	if (entryRel === 'index.mjs') {
		const rawEntry = fs.readText(`${moduleDir}/index.mjs`);
		if (
			rawEntry !== null &&
			(rawEntry.startsWith('/* @sauce-prebuilt */') || !prebuiltBundleNeedsCompile(rawEntry))
		) {
			return {
				entryPath: `${moduleDir}/index.mjs`,
				compiled: false,
				cached: false,
				fileCount: 1
			};
		}
	}

	const cacheDir = opts.cacheDir.replace(/\/+$/, '');
	const safeId = opts.moduleId.replace(/[^A-Za-z0-9._-]/g, '_');
	const modCacheDir = `${cacheDir}/${safeId}`;
	const metaPath = `${modCacheDir}/.meta.json`;
	const bridgeDir = `${cacheDir}/_bridge`;
	const runtimeGlobal = opts.runtimeGlobal ?? '__SHELL_RUNTIME__';

	if (opts.beforeBridgeResolve) {
		await opts.beforeBridgeResolve();
	}

	return runSerialized(inFlightCompiles, `${cacheDir}:${safeId}`, async () => {
		const fingerprint = computeDirFingerprint(moduleDir, entryRel, fs);
		const expectedEntryOut = `${modCacheDir}/${entryRel}.mjs`;
		const runtimeObj = (globalThis as Record<string, any>)[runtimeGlobal];
		const bridgeSig = computeRuntimeBridgeSignature(runtimeObj);
		const bridgeSigPath = `${bridgeDir}/.bridge-sig`;

		const ensureBridgeFile = (specifier: string): string => {
			const slug = bridgeSlug(specifier);
			const outRelFromCache = `_bridge/${slug}.mjs`;
			const cacheKey = `${bridgeDir}:${specifier}`;
			const stamp = `${SHELL_RUNTIME_ABI_STAMP}:${bridgeSig}:${runtimeGlobal}`;
			const outAbs = `${cacheDir}/${outRelFromCache}`;
			if (writtenBridgeKeys.get(cacheKey) !== stamp || !fs.exists(outAbs)) {
				const rt = (globalThis as Record<string, any>)[runtimeGlobal];
				const targetObj = resolveRuntimeBridgeEntry(rt, specifier);
				const exportKeys =
					targetObj && (typeof targetObj === 'object' || typeof targetObj === 'function')
						? Object.keys(targetObj)
						: [];
				const shimCode = buildRuntimeEsmBridgeCode(
					specifier,
					exportKeys,
					runtimeGlobal,
					SHELL_RUNTIME_ABI_STAMP
				);
				fs.writeText(outAbs, shimCode);
				writtenBridgeKeys.set(cacheKey, stamp);
			}
			return outRelFromCache;
		};

		await runSerialized(bridgeSyncLocks, bridgeDir, async () => {
			if (!fs.isDir(bridgeDir)) {
				fs.mkdirp(bridgeDir);
			}
			if (bridgeSig && fs.readText(bridgeSigPath)?.trim() !== bridgeSig) {
				const prefix = `${bridgeDir}:`;
				for (const key of [...writtenBridgeKeys.keys()]) {
					if (key.startsWith(prefix)) writtenBridgeKeys.delete(key);
				}
				// Atomically overwrite existing canonical shims without ever deleting `_bridge/`
				for (const spec of SHELL_RUNTIME_BRIDGE_SPECIFIERS) {
					const abs = `${bridgeDir}/${bridgeSlug(spec)}.mjs`;
					if (fs.exists(abs)) {
						ensureBridgeFile(spec);
					}
				}
				fs.writeText(bridgeSigPath, `${bridgeSig}\n`);
			}
		});

		const prevMeta = readStoredModuleMeta(fs, metaPath);

		if (!opts.forceRecompile && prevMeta) {
			const allRelsPresent =
				!Array.isArray(prevMeta.compiledRelFiles) ||
				prevMeta.compiledRelFiles.every((rel) => fs.exists(`${modCacheDir}/${rel}.mjs`));
			if (
				prevMeta.fingerprint === fingerprint &&
				prevMeta.abiStamp === SHELL_RUNTIME_ABI_STAMP &&
				(!bridgeSig || prevMeta.bridgeSig === bridgeSig) &&
				prevMeta.entryOut === expectedEntryOut &&
				Array.isArray(prevMeta.bridgeSpecifiers) &&
				allRelsPresent &&
				fs.exists(expectedEntryOut)
			) {
				for (const spec of prevMeta.bridgeSpecifiers) {
					ensureBridgeFile(spec);
				}
				const cachedCssIds = Array.isArray(prevMeta.cssIds) ? prevMeta.cssIds : [];
				if (cachedCssIds.length > 0) {
					moduleComponentCssIds.set(opts.moduleId, new Set(cachedCssIds));
				} else {
					moduleComponentCssIds.delete(opts.moduleId);
				}
				return {
					entryPath: expectedEntryOut,
					compiled: false,
					cached: true,
					fileCount: typeof prevMeta.fileCount === 'number' ? prevMeta.fileCount : 1,
					fingerprint,
					importToken: prevMeta.importToken || fingerprint,
					cssIds: cachedCssIds
				};
			}
		}

		// Stage 1: Load compiler & compile the entire dependency graph in memory BEFORE mutating disk cache.
		const compiler = await opts.loadCompiler();
		const importToken = opts.forceRecompile
			? `${fingerprint}-${Date.now().toString(36)}-${++compileBustSeq}`
			: fingerprint;

		const compiledFiles = new Set<string>();
		const pendingQueue: string[] = [entryRel];
		const stagedOutputs = new Map<string, string>();
		const usedBridgeSpecs = new Set<string>();
		const cssIds: string[] = [];

		while (pendingQueue.length > 0) {
			const relPath = pendingQueue.shift()!;
			if (compiledFiles.has(relPath)) continue;
			compiledFiles.add(relPath);

			const absPath = `${moduleDir}/${relPath}`;
			const rawSource = fs.readText(absPath);
			if (rawSource === null) {
				throw new Error(`Failed reading "${absPath}" while compiling module "${opts.moduleId}".`);
			}

			let jsCode: string;
			if (relPath.endsWith('.svelte')) {
				const compiled = compiler.compile(rawSource, {
					filename: absPath,
					generate: 'client',
					dev: Boolean(opts.dev),
					css: 'external',
					experimental: {
						customRenderer: '#gtk/renderer'
					}
				});
				jsCode = hoistStaticGtkProps(compiled.js.code);
				const normalizedCss = compiled.css?.code
					? compiled.css.code.replace(/:where\((\.svelte-[a-z0-9_-]+)\)/gi, '$1')
					: '';
				if (normalizedCss.trim()) {
					const cssId = `${opts.moduleId}:${relPath}`;
					cssIds.push(cssId);
					jsCode =
						`import { registerComponentCss as __svelte_gjs_reg_css } from '#gtk/css';\n` +
						`__svelte_gjs_reg_css(${JSON.stringify(cssId)}, ${JSON.stringify(normalizedCss)});\n` +
						jsCode;
				}
			} else if (relPath.endsWith('.ts') || relPath.endsWith('.svelte.js')) {
				jsCode = compileTsOrRuneModule(rawSource, absPath, compiler, Boolean(opts.dev));
			} else if (relPath.endsWith('.css')) {
				jsCode = `export default ${JSON.stringify(rawSource)};\n`;
			} else if (relPath.endsWith('.json')) {
				const parsedJson = JSON.parse(rawSource.trim() || 'null');
				jsCode = `export default ${JSON.stringify(parsedJson)};\n`;
			} else {
				jsCode = rawSource;
			}

			const curOutRelFromCache = `${safeId}/${relPath}.mjs`;
			const rewritten = rewriteModuleSpecifiers(jsCode, (spec) => {
				if (SHELL_RUNTIME_BRIDGE_RE.test(spec)) {
					usedBridgeSpecs.add(spec);
					return relativePosixPath(curOutRelFromCache, `_bridge/${bridgeSlug(spec)}.mjs`);
				}
				if (spec.startsWith('./') || spec.startsWith('../')) {
					const targetRel = resolveLocalModuleFile(moduleDir, relPath, spec, fs);
					if (!targetRel) {
						throw new Error(
							`Unresolved local import "${spec}" in "${absPath}" while compiling module "${opts.moduleId}".`
						);
					}
					if (!compiledFiles.has(targetRel)) {
						pendingQueue.push(targetRel);
					}
					return `${relativePosixPath(curOutRelFromCache, `${safeId}/${targetRel}.mjs`)}?v=${encodeURIComponent(importToken)}`;
				}
				return spec;
			});

			stagedOutputs.set(curOutRelFromCache, rewritten);
		}

		// Stage 2: Commit bridge shims, atomic module outputs, `.meta.json`, and clean obsolete files.
		fs.mkdirp(bridgeDir);
		for (const spec of usedBridgeSpecs) {
			ensureBridgeFile(spec);
		}
		fs.mkdirp(modCacheDir);
		for (const [outRelFromCache, rewritten] of stagedOutputs) {
			fs.writeText(`${cacheDir}/${outRelFromCache}`, rewritten);
		}

		const compiledRelFiles = [...compiledFiles];
		const bridgeSpecifiers = [...usedBridgeSpecs];
		fs.writeText(
			metaPath,
			JSON.stringify(
				{
					moduleId: opts.moduleId,
					fingerprint,
					importToken,
					abiStamp: SHELL_RUNTIME_ABI_STAMP,
					...(bridgeSig ? { bridgeSig } : {}),
					entryRel,
					entryOut: expectedEntryOut,
					fileCount: compiledFiles.size,
					bridgeSpecifiers,
					compiledRelFiles,
					cssIds
				},
				null,
				2
			) + '\n'
		);

		const nextCssIdSet = new Set(cssIds);
		if (Array.isArray(prevMeta?.cssIds)) {
			const staleCssIds = prevMeta.cssIds.filter((prevId) => !nextCssIdSet.has(prevId));
			if (staleCssIds.length > 0) {
				invokeUnregisterComponentCss(staleCssIds);
			}
		}
		if (nextCssIdSet.size > 0) {
			moduleComponentCssIds.set(opts.moduleId, nextCssIdSet);
		} else {
			moduleComponentCssIds.delete(opts.moduleId);
		}

		if (Array.isArray(prevMeta?.compiledRelFiles)) {
			for (const prevRel of prevMeta.compiledRelFiles) {
				if (!compiledFiles.has(prevRel)) {
					fs.unlink?.(`${modCacheDir}/${prevRel}.mjs`);
				}
			}
		}

		return {
			entryPath: expectedEntryOut,
			compiled: true,
			cached: false,
			fileCount: compiledFiles.size,
			fingerprint,
			importToken,
			cssIds
		};
	});
}
