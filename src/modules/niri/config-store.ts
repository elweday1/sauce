/**
 * Niri Filesystem Config Store & `niri validate` Safety Gate (`src/modules/niri/config-store.ts`).
 *
 * - Single source of truth for keybinds: edits/deletes directly inside the active Niri config's
 *   `binds {}` block (comment- & string-safe brace matching via `findBlockBodySpans`).
 * - Input & cursor changes write to `~/.config/niri/shell/input.kdl` (included via
 *   `include optional=true "shell/input.kdl"`), preserving `mod-key` and non-managed input settings.
 * - Every write is validated via `niri validate -c <configPath>` with automatic multi-file rollback.
 */

import { env, paths } from '#sys/desktop';
import { existsSync, readTextSync, remove, writeTextSync } from '#sys/fs';
import { exec, which } from '#sys/process';
import { findBlockBodySpans, parseKdlWithIncludes } from './kdl.ts';
import {
	buildInputKdl,
	DEFAULT_CURSOR_CONFIG,
	DEFAULT_INPUT_CONFIG,
	extractCursorConfig,
	extractInputConfig,
	extractKeybinds,
	formatBindLine,
	normalizeKeyCombo,
	type CompositorCursorConfig,
	type CompositorInputConfig,
	type CompositorKeybind,
	type KeybindOverrideSpec
} from './config-codec.ts';

export * from './config-codec.ts';

export interface NiriConfigPaths {
	readonly configPath: string;
	readonly niriDir: string;
	readonly inputKdlPath: string;
}

async function execAsync(argv: readonly string[]): Promise<string> {
	const res = await exec(argv);
	if (!res.ok) {
		throw new Error(res.stderr.trim() || `${argv[0] ?? 'command'} exited with status ${res.code}`);
	}
	return res.stdout;
}

export function resolveNiriConfigPaths(): NiriConfigPaths | null {
	const home = paths.home();
	if (!home) return null;
	const envCfg = String(env.get('NIRI_CONFIG') ?? '').trim();
	const defaultDir = paths.config('niri');
	const configPath = envCfg || `${defaultDir}/config.kdl`;
	const lastSlash = configPath.lastIndexOf('/');
	const niriDir = lastSlash > 0 ? configPath.slice(0, lastSlash) : defaultDir;
	return {
		configPath,
		niriDir,
		inputKdlPath: `${niriDir}/shell/input.kdl`
	};
}

function readTextFs(path: string): string | null {
	try {
		return readTextSync(path);
	} catch {
		return null;
	}
}

function writeTextFs(path: string, content: string): boolean {
	try {
		writeTextSync(path, content, { mkdir: true });
		return true;
	} catch {
		return false;
	}
}

async function removeFileFs(path: string): Promise<void> {
	try {
		await remove(path);
	} catch {
		// ignore
	}
}

function ensureOptionalInclude(configPath: string, relInclude: string): void {
	const raw = readTextFs(configPath);
	if (!raw) return;
	const escaped = relInclude.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`^\\s*include\\s+(?:optional=true\\s+)?"${escaped}"`, 'm');
	if (re.test(raw)) return;
	const suffix = raw.endsWith('\n') ? '' : '\n';
	writeTextFs(configPath, `${raw}${suffix}\ninclude optional=true "${relInclude}"\n`);
}

async function validateNiriConfig(configPath: string): Promise<boolean> {
	try {
		await execAsync(['niri', 'validate', '-c', configPath]);
		return true;
	} catch {
		return false;
	}
}

function findNiriCfgBin(): string | null {
	try {
		const found = which('niri-cfg');
		if (found) return found;
		const home = paths.home();
		if (home) {
			const candidate = paths.join(home, '.local', 'bin', 'niri-cfg');
			if (existsSync(candidate)) {
				return candidate;
			}
		}
	} catch {
		// Fall back to built-in TS config store
	}
	return null;
}

async function execNiriCfgJson<T>(bin: string, configPath: string, args: string[]): Promise<T | null> {
	try {
		const out = await execAsync([bin, '--config', configPath, '--json', ...args]);
		return JSON.parse(out) as T;
	} catch {
		return null;
	}
}

async function execNiriCfg(bin: string, configPath: string, args: string[]): Promise<boolean> {
	const parsed = await execNiriCfgJson<{ ok?: boolean }>(bin, configPath, args);
	return parsed?.ok === true;
}

interface NiriCfgDumpPayload {
	input?: Partial<CompositorInputConfig>;
	cursor?: Partial<CompositorCursorConfig>;
	binds?: Array<{
		key: string;
		action: string;
		title?: string;
		category?: string;
		allowWhenLocked?: boolean;
		repeat?: boolean;
		sourceFile?: string;
		hasConflict?: boolean;
	}>;
}

function mapNiriCfgBinds(raw: NiriCfgDumpPayload['binds']): CompositorKeybind[] {
	if (!Array.isArray(raw)) return [];
	return raw.map((b) => ({
		key: b.key,
		action: b.action,
		title: b.title ?? '',
		category: b.category ?? 'System',
		allowWhenLocked: Boolean(b.allowWhenLocked),
		repeat: b.repeat !== false,
		sourceFile: b.sourceFile ?? '',
		isOverride: false,
		hasConflict: Boolean(b.hasConflict)
	}));
}

/**
 * Surgically removes any bind matching `key` (normalized for aliases & modifier order)
 * from top-level `binds { ... }` blocks while preserving comments and surrounding lines.
 */
function removeBindFromKdlText(text: string, key: string): { next: string; removed: boolean } {
	const spans = findBlockBodySpans(text, 'binds');
	if (spans.length === 0) return { next: text, removed: false };

	const targetNorm = normalizeKeyCombo(key);
	const keyLineRe = /(^|\n)[ \t]*([^\s{};/][^\s{};]*)(?=[ \t{])/g;
	let out = text;
	let removed = false;

	for (let s = spans.length - 1; s >= 0; s--) {
		const { openBrace, closeBrace } = spans[s]!;
		const body = out.slice(openBrace + 1, closeBrace);
		const hits: Array<{ from: number; to: number }> = [];
		let km: RegExpExecArray | null;
		keyLineRe.lastIndex = 0;

		while ((km = keyLineRe.exec(body)) !== null) {
			const candidateKey = km[2] ?? '';
			if (normalizeKeyCombo(candidateKey) !== targetNorm) continue;
			const entryStart = km.index + (km[1] === '\n' ? 1 : 0);
			const braceStart = body.indexOf('{', entryStart);
			if (braceStart < 0) continue;

			let d = 0;
			let entryEnd = -1;
			let inStr = false;
			for (let j = braceStart; j < body.length; j++) {
				const ch = body[j]!;
				if (inStr) {
					if (ch === '\\') {
						j++;
						continue;
					}
					if (ch === '"') inStr = false;
					continue;
				}
				if (ch === '"') {
					inStr = true;
					continue;
				}
				if (ch === '{') d++;
				else if (ch === '}') {
					d--;
					if (d === 0) {
						entryEnd = j + 1;
						if (body[entryEnd] === ';') entryEnd++;
						if (body[entryEnd] === '\n') entryEnd++;
						break;
					}
				}
			}
			if (entryEnd > entryStart) hits.push({ from: entryStart, to: entryEnd });
		}

		if (hits.length > 0) {
			let updatedBody = body;
			for (let h = hits.length - 1; h >= 0; h--) {
				updatedBody = updatedBody.slice(0, hits[h]!.from) + updatedBody.slice(hits[h]!.to);
				removed = true;
			}
			out = out.slice(0, openBrace + 1) + updatedBody + out.slice(closeBrace);
		}
	}

	return { next: out, removed };
}

/** Inserts a formatted bind line cleanly before the closing `}` of the first `binds {}` block. */
function insertBindIntoKdlText(text: string, line: string): string {
	const spans = findBlockBodySpans(text, 'binds');
	if (spans.length === 0) {
		const suffix = text.endsWith('\n') ? '' : '\n';
		return `${text}${suffix}\nbinds {\n${line}\n}\n`;
	}
	const { closeBrace } = spans[0]!;
	const before = text.slice(0, closeBrace);
	const prefix = before.endsWith('\n') ? '' : '\n';
	return `${before}${prefix}${line}\n${text.slice(closeBrace)}`;
}

export class NiriConfigStore {
	#paths: NiriConfigPaths | null;
	#writeQueue: Promise<unknown> = Promise.resolve();

	constructor() {
		this.#paths = resolveNiriConfigPaths();
	}

	#enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const next = this.#writeQueue.then(fn, fn);
		this.#writeQueue = next.catch(() => {});
		return next;
	}

	get available(): boolean {
		return Boolean(this.#paths && readTextFs(this.#paths.configPath) !== null);
	}

	readAll(): {
		input: CompositorInputConfig;
		cursor: CompositorCursorConfig;
		binds: CompositorKeybind[];
	} {
		const paths = this.#paths;
		if (!paths) {
			return {
				input: { ...DEFAULT_INPUT_CONFIG, writable: false },
				cursor: { ...DEFAULT_CURSOR_CONFIG, writable: false },
				binds: []
			};
		}
		const { nodes } = parseKdlWithIncludes(paths.configPath, readTextFs);
		return {
			input: extractInputConfig(nodes),
			cursor: extractCursorConfig(nodes),
			binds: extractKeybinds(nodes)
		};
	}

	/**
	 * Reads input, cursor, and keybinds via `niri-cfg dump` (lossless Rust KDL engine),
	 * falling back to the built-in TS parser only if `niri-cfg` is not installed.
	 */
	async readAllAsync(): Promise<{
		input: CompositorInputConfig;
		cursor: CompositorCursorConfig;
		binds: CompositorKeybind[];
	}> {
		const paths = this.#paths;
		if (!paths) {
			return {
				input: { ...DEFAULT_INPUT_CONFIG, writable: false },
				cursor: { ...DEFAULT_CURSOR_CONFIG, writable: false },
				binds: []
			};
		}
		const niriCfg = findNiriCfgBin();
		if (niriCfg) {
			const dumped = await execNiriCfgJson<NiriCfgDumpPayload>(niriCfg, paths.configPath, ['dump']);
			if (dumped) {
				return {
					input: { ...DEFAULT_INPUT_CONFIG, ...(dumped.input ?? {}), backend: 'niri', writable: true },
					cursor: { ...DEFAULT_CURSOR_CONFIG, ...(dumped.cursor ?? {}), backend: 'niri', writable: true },
					binds: mapNiriCfgBinds(dumped.binds)
				};
			}
		}
		return this.readAll();
	}

	async listKeybindsAsync(): Promise<CompositorKeybind[]> {
		const paths = this.#paths;
		if (!paths) return [];
		const niriCfg = findNiriCfgBin();
		if (niriCfg) {
			const raw = await execNiriCfgJson<NiriCfgDumpPayload['binds']>(niriCfg, paths.configPath, [
				'binds',
				'list'
			]);
			if (raw) return mapNiriCfgBinds(raw);
		}
		return this.readAll().binds;
	}

	saveInputAndCursor(
		inputPatch?: Partial<CompositorInputConfig>,
		cursorPatch?: Partial<CompositorCursorConfig>
	): Promise<{ ok: boolean; input: CompositorInputConfig; cursor: CompositorCursorConfig }> {
		return this.#enqueue(async () => {
			const paths = this.#paths;
			if (!paths) {
				return {
					ok: false,
					input: { ...DEFAULT_INPUT_CONFIG, writable: false },
					cursor: { ...DEFAULT_CURSOR_CONFIG, writable: false }
				};
			}

			const niriCfg = findNiriCfgBin();
			if (niriCfg) {
				if (inputPatch && Object.keys(inputPatch).length > 0) {
					const ok = await execNiriCfg(niriCfg, paths.configPath, [
						'input',
						'set',
						'--patch',
						JSON.stringify(inputPatch)
					]);
					if (!ok) {
						const cur = await this.readAllAsync();
						return { ok: false, input: cur.input, cursor: cur.cursor };
					}
				}
				if (cursorPatch && Object.keys(cursorPatch).length > 0) {
					const ok = await execNiriCfg(niriCfg, paths.configPath, [
						'cursor',
						'set',
						'--patch',
						JSON.stringify(cursorPatch)
					]);
					if (!ok) {
						const cur = await this.readAllAsync();
						return { ok: false, input: cur.input, cursor: cur.cursor };
					}
				}
				const fresh = await this.readAllAsync();
				return { ok: true, input: fresh.input, cursor: fresh.cursor };
			}

			const current = this.readAll();
			const nextInput: CompositorInputConfig = {
				...current.input,
				...(inputPatch ?? {}),
				backend: 'niri',
				writable: true
			};
			const nextCursor: CompositorCursorConfig = {
				...current.cursor,
				...(cursorPatch ?? {}),
				backend: 'niri',
				writable: true
			};

			const prevInput = readTextFs(paths.inputKdlPath);
			const prevMain = readTextFs(paths.configPath);
			writeTextFs(paths.inputKdlPath, buildInputKdl(nextInput, nextCursor));
			ensureOptionalInclude(paths.configPath, 'shell/input.kdl');

			const valid = await validateNiriConfig(paths.configPath);
			if (!valid) {
				if (prevInput !== null) writeTextFs(paths.inputKdlPath, prevInput);
				else await removeFileFs(paths.inputKdlPath);
				if (prevMain !== null) writeTextFs(paths.configPath, prevMain);
				return { ok: false, input: current.input, cursor: current.cursor };
			}
			return { ok: true, input: nextInput, cursor: nextCursor };
		});
	}

	setKeybind(
		spec: KeybindOverrideSpec,
		replaceKey?: string
	): Promise<{ ok: boolean; binds: CompositorKeybind[] }> {
		return this.#enqueue(async () => {
			const paths = this.#paths;
			if (!paths) return { ok: false, binds: [] };

			const niriCfg = findNiriCfgBin();
			if (niriCfg) {
				const payload = {
					key: spec.key,
					action: spec.action,
					replaceKey: replaceKey || undefined,
					title: spec.title || undefined,
					allowWhenLocked: spec.allowWhenLocked,
					repeat: spec.repeat
				};
				const ok = await execNiriCfg(niriCfg, paths.configPath, [
					'binds',
					'set',
					'--spec',
					JSON.stringify(payload)
				]);
				return { ok, binds: await this.listKeybindsAsync() };
			}

			const backups = new Map<string, string | null>();
			const backupFile = (p: string) => {
				if (!backups.has(p)) backups.set(p, readTextFs(p));
			};
			const rollback = () => {
				for (const [p, content] of backups) {
					if (content !== null) writeTextFs(p, content);
				}
			};

			const keysToClear = new Set<string>([spec.key]);
			if (replaceKey && replaceKey !== spec.key) keysToClear.add(replaceKey);

			const { files } = parseKdlWithIncludes(paths.configPath, readTextFs);
			for (const filePath of files) {
				const raw = readTextFs(filePath);
				if (!raw) continue;
				let updated = raw;
				let changed = false;
				for (const k of keysToClear) {
					const res = removeBindFromKdlText(updated, k);
					if (res.removed) {
						updated = res.next;
						changed = true;
					}
				}
				if (changed) {
					backupFile(filePath);
					writeTextFs(filePath, updated);
				}
			}

			backupFile(paths.configPath);
			const mainNow = readTextFs(paths.configPath) ?? '';
			writeTextFs(paths.configPath, insertBindIntoKdlText(mainNow, formatBindLine(spec)));

			const valid = await validateNiriConfig(paths.configPath);
			if (!valid) {
				rollback();
				return { ok: false, binds: this.readAll().binds };
			}
			return { ok: true, binds: this.readAll().binds };
		});
	}

	deleteKeybind(key: string): Promise<{ ok: boolean; binds: CompositorKeybind[] }> {
		return this.#enqueue(async () => {
			const paths = this.#paths;
			if (!paths) return { ok: false, binds: [] };

			const niriCfg = findNiriCfgBin();
			if (niriCfg) {
				const ok = await execNiriCfg(niriCfg, paths.configPath, ['binds', 'delete', key]);
				return { ok, binds: await this.listKeybindsAsync() };
			}

			const backups = new Map<string, string | null>();
			const backupFile = (p: string) => {
				if (!backups.has(p)) backups.set(p, readTextFs(p));
			};
			const rollback = () => {
				for (const [p, content] of backups) {
					if (content !== null) writeTextFs(p, content);
				}
			};

			const { files } = parseKdlWithIncludes(paths.configPath, readTextFs);
			for (const filePath of files) {
				const raw = readTextFs(filePath);
				if (!raw) continue;
				const res = removeBindFromKdlText(raw, key);
				if (res.removed) {
					backupFile(filePath);
					writeTextFs(filePath, res.next);
				}
			}

			const valid = await validateNiriConfig(paths.configPath);
			if (!valid) {
				rollback();
				return { ok: false, binds: this.readAll().binds };
			}
			return { ok: true, binds: this.readAll().binds };
		});
	}

	saveOutputPatch(patch: {
		name: string;
		enabled?: boolean;
		mode?: string;
		scale?: number;
		x?: number;
		y?: number;
		transform?: string;
		vrr?: 'off' | 'on' | 'on-demand';
	}): Promise<boolean> {
		return this.#enqueue(async () => {
			const paths = this.#paths;
			if (!paths || !patch.name) return false;
			const niriCfg = findNiriCfgBin();
			if (!niriCfg) return false;
			return execNiriCfg(niriCfg, paths.configPath, [
				'outputs',
				'set',
				'--patch',
				JSON.stringify(patch)
			]);
		});
	}

	saveAnimationsPatch(patch: { off?: boolean; slowdown?: number }): Promise<boolean> {
		return this.#enqueue(async () => {
			const paths = this.#paths;
			if (!paths) return false;
			const niriCfg = findNiriCfgBin();
			if (!niriCfg) return false;
			return execNiriCfg(niriCfg, paths.configPath, [
				'animations',
				'set',
				'--patch',
				JSON.stringify(patch)
			]);
		});
	}

	async resetKeybind(key: string): Promise<{ ok: boolean; binds: CompositorKeybind[] }> {
		return this.deleteKeybind(key);
	}
}
