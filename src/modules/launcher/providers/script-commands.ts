/**
 * Raycast & Vicinae Script Commands Provider (`src/modules/launcher/providers/script-commands.ts`).
 *
 * Discovers executable scripts with `@raycast.*` metadata comments from:
 * - `~/.config/shell/launcher/scripts/`
 * - `~/.local/share/vicinae/scripts/`
 * - `~/.config/vicinae/scripts/`
 *
 * Maps `@raycast.mode` directly into the Universal View IR:
 * - `fullOutput` -> pushes `IRDetailView` with captured stdout/stderr
 * - `compact` / `inline` / `silent` -> runs async and reports via `onToast` / `onHud`
 * - `@raycast.argument1..3` -> inline command arguments or Form prompt
 */

import { copyToClipboard, execAsync, getGI } from '#gtk';
import { getHomeDir, readTextFileSync } from '../../../host/env.ts';
import type { IRCommandArgumentDef, IRDetailView, IRToast } from '../ir.ts';
import type { SearchProvider, SearchResult } from '../types.ts';

export interface ScriptCommandMeta {
	readonly id: string;
	readonly filePath: string;
	readonly title: string;
	readonly mode: 'compact' | 'fullOutput' | 'inline' | 'silent';
	readonly packageName?: string;
	readonly description?: string;
	readonly icon?: string;
	readonly needsConfirmation?: boolean;
	readonly arguments: ReadonlyArray<IRCommandArgumentDef>;
}

export function parseScriptCommandMetadata(
	filePath: string,
	content: string
): ScriptCommandMeta | null {
	const lines = content.split(/\r?\n/).slice(0, 60);
	const tags: Record<string, string> = {};
	const argDefs: Array<{ idx: number; def: IRCommandArgumentDef }> = [];

	for (const line of lines) {
		const m = /@raycast\.([a-zA-Z0-9_]+)\s+(.+)$/.exec(line);
		if (!m) continue;
		const key = m[1];
		const val = m[2].trim();
		if (/^argument[1-3]$/.test(key)) {
			try {
				const parsed = JSON.parse(val) as Record<string, unknown>;
				const rawType = String(parsed.type ?? 'text');
				const type: 'text' | 'password' | 'dropdown' =
					rawType === 'password' ? 'password' : rawType === 'dropdown' ? 'dropdown' : 'text';
				argDefs.push({
					idx: Number(key.slice(-1)),
					def: {
						name: key,
						type,
						placeholder: String(parsed.placeholder ?? key),
						required: parsed.optional !== true,
						data: Array.isArray(parsed.data)
							? (parsed.data as Array<{ title: string; value: string }>)
							: undefined
					}
				});
			} catch {
				// ignore malformed argument JSON
			}
		} else {
			tags[key] = val;
		}
	}

	if (!tags.title && !tags.schemaVersion) return null;

	const rawMode = tags.mode ?? 'compact';
	const mode: ScriptCommandMeta['mode'] =
		rawMode === 'fullOutput' || rawMode === 'inline' || rawMode === 'silent'
			? rawMode
			: 'compact';

	argDefs.sort((a, b) => a.idx - b.idx);
	const baseName = filePath.split('/').pop() ?? 'script';

	return {
		id: `script:${baseName}`,
		filePath,
		title: tags.title || baseName,
		mode,
		packageName: tags.packageName,
		description: tags.description,
		icon: tags.icon,
		needsConfirmation: tags.needsConfirmation === 'true',
		arguments: argDefs.map((a) => a.def)
	};
}

export function discoverScriptCommands(): ScriptCommandMeta[] {
	const Gio = getGI('Gio', '2.0');
	if (!Gio) return [];

	const dirs = [
		`${getHomeDir()}/.config/shell/launcher/scripts`,
		`${getHomeDir()}/.local/share/vicinae/scripts`,
		`${getHomeDir()}/.config/vicinae/scripts`
	];
	const seen = new Set<string>();
	const out: ScriptCommandMeta[] = [];

	for (const dirPath of dirs) {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			if (!dir.query_exists(null)) continue;
			const iter = dir.enumerate_children(
				'standard::name,standard::type,access::can-execute',
				Gio.FileQueryInfoFlags.NONE,
				null
			);
			let info: any;
			while ((info = iter.next_file(null)) !== null) {
				const name = String(info.get_name() ?? '');
				if (!name || name.startsWith('.')) continue;
				if (info.get_file_type() !== Gio.FileType.REGULAR) continue;
				const fullPath = `${dirPath}/${name}`;
				if (seen.has(name)) continue;
				const content = readTextFileSync(fullPath);
				if (!content) continue;
				const meta = parseScriptCommandMetadata(fullPath, content);
				if (!meta) continue;
				seen.add(name);
				out.push(meta);
			}
			iter.close(null);
		} catch {
			// ignore missing dirs
		}
	}
	return out;
}

export function createScriptCommandsProvider(opts: {
	scoreText: (query: string, target: string) => number;
	onToast?: (toast: IRToast) => void;
	onHud?: (title: string) => void;
}): {
	provider: SearchProvider;
	refresh(): void;
} {
	let scripts = discoverScriptCommands();

	async function executeScript(
		meta: ScriptCommandMeta,
		args?: Record<string, string>
	): Promise<{ output: string; ok: boolean }> {
		const argv = [meta.filePath];
		for (const def of meta.arguments) {
			argv.push(args?.[def.name] ?? '');
		}
		try {
			const output = await execAsync(argv);
			return { output: String(output ?? '').trim(), ok: true };
		} catch (err) {
			return {
				output: err instanceof Error ? err.message : String(err),
				ok: false
			};
		}
	}

	const provider: SearchProvider = {
		id: 'script-commands',
		name: 'Script Commands',
		categories: ['script', 'action'],
		priority: 55,
		search(text: string): SearchResult[] {
			const q = text.trim();
			if (scripts.length === 0) return [];
			const out: SearchResult[] = [];

			for (const sc of scripts) {
				const hay = `${sc.title} ${sc.packageName ?? ''} ${sc.description ?? ''}`.trim();
				const score = q ? opts.scoreText(q, hay) : 340;
				if (q && score <= 0) continue;

				const runFullOutput = async (args?: Record<string, string>): Promise<IRDetailView> => {
					const res = await executeScript(sc, args);
					return {
						type: 'detail',
						id: `script-out:${sc.id}`,
						navigationTitle: sc.title,
						markdown: res.ok
							? `## ${sc.title}\n\n\`\`\`\n${res.output || '(no output)'}\n\`\`\``
							: `## ${sc.title} (Failed)\n\n\`\`\`\n${res.output}\n\`\`\``,
						actions: {
							title: sc.title,
							items: [
								{
									kind: 'action',
									id: `copy-${sc.id}`,
									title: 'Copy Output',
									icon: 'CopyClipboard',
									onAction: () => {
										void copyToClipboard(res.output);
									}
								}
							]
						}
					};
				};

				out.push({
					id: sc.id,
					provider: 'script-commands',
					title: sc.title,
					subtitle: sc.packageName || sc.description || 'Script Command',
					icon: sc.icon || 'terminal',
					irIcon: sc.icon || 'Terminal',
					score,
					category: 'script',
					accessories: [{ tag: sc.mode === 'fullOutput' ? 'Output' : 'Script' }],
					arguments: sc.arguments.length > 0 ? sc.arguments : undefined,
					openView: sc.mode === 'fullOutput' ? () => runFullOutput() : undefined,
					actionPanel: {
						title: sc.title,
						items: [
							{
								kind: 'action',
								id: `run-${sc.id}`,
								title: 'Run Script',
								icon: 'Play',
								onAction: async () => {
									const res = await executeScript(sc);
									if (sc.mode === 'silent') {
										opts.onHud?.(res.output || sc.title);
									} else {
										opts.onToast?.({
											id: `script-${Date.now()}`,
											style: res.ok ? 'success' : 'failure',
											title: sc.title,
											message: res.output || (res.ok ? 'Completed' : 'Failed')
										});
									}
								}
							},
							{
								kind: 'action',
								id: `copy-path-${sc.id}`,
								title: 'Copy Script Path',
								icon: 'CopyClipboard',
								onAction: () => {
									void copyToClipboard(sc.filePath);
								}
							}
						]
					},
					async activate(args) {
						const res = await executeScript(sc, args);
						if (sc.mode === 'silent') {
							opts.onHud?.(res.output || sc.title);
						} else {
							opts.onToast?.({
								id: `script-${Date.now()}`,
								style: res.ok ? 'success' : 'failure',
								title: sc.title,
								message: res.output || (res.ok ? 'Completed' : 'Failed')
							});
						}
					}
				});
			}
			return out;
		}
	};

	return {
		provider,
		refresh() {
			scripts = discoverScriptCommands();
		}
	};
}
