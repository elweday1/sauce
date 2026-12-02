/**
 * Rofi Script Modes (`-modi`) Adapter (`src/modules/launcher/providers/rofi-modi.ts`).
 *
 * Discovers executable Rofi script modes from:
 * - `~/.config/shell/launcher/rofi-modes/`
 * - `~/.config/rofi/scripts/`
 *
 * Maps Rofi's NUL-delimited script protocol (`\0prompt`, `\0message`, `\0data`,
 * `\0icon`, `\0info`, `\0meta`, `\0nonselectable`) directly into a stateful
 * Raycast-compatible `IRListView`!
 */

import { execAsync, getGI } from '#gtk';
import { getHomeDir } from '../../../host/env.ts';
import type { IRListItem, IRListView } from '../ir.ts';
import type { SearchProvider, SearchResult } from '../types.ts';

export interface RofiModeScript {
	readonly id: string;
	readonly name: string;
	readonly filePath: string;
}

export interface ParsedRofiOutput {
	prompt?: string;
	message?: string;
	data?: string;
	items: Array<{
		label: string;
		icon?: string;
		info?: string;
		meta?: string;
		nonselectable?: boolean;
	}>;
}

/** Parses Rofi script stdout (supports NUL `\x00` + unit-separator `\x1f` options). */
export function parseRofiScriptOutput(stdout: string): ParsedRofiOutput {
	const out: ParsedRofiOutput = { items: [] };
	if (!stdout) return out;

	for (const rawLine of stdout.split(/\r?\n/)) {
		if (!rawLine) continue;
		const nulIdx = rawLine.indexOf('\x00');
		if (nulIdx === 0) {
			// Global option line: \0key\x1fvalue
			const parts = rawLine.slice(1).split('\x1f');
			for (let i = 0; i < parts.length; i += 2) {
				const k = parts[i];
				const v = parts[i + 1] ?? '';
				if (k === 'prompt') out.prompt = v;
				else if (k === 'message') out.message = v;
				else if (k === 'data') out.data = v;
			}
			continue;
		}

		const label = (nulIdx > 0 ? rawLine.slice(0, nulIdx) : rawLine).trim();
		if (!label) continue;

		const item: ParsedRofiOutput['items'][number] = { label };
		if (nulIdx > 0) {
			const metaParts = rawLine.slice(nulIdx + 1).split('\x1f');
			for (let i = 0; i < metaParts.length; i += 2) {
				const k = metaParts[i];
				const v = metaParts[i + 1] ?? '';
				if (k === 'icon') item.icon = v;
				else if (k === 'info') item.info = v;
				else if (k === 'meta') item.meta = v;
				else if (k === 'nonselectable' && v === 'true') item.nonselectable = true;
			}
		}
		out.items.push(item);
	}
	return out;
}

export function discoverRofiModes(): RofiModeScript[] {
	const Gio = getGI('Gio', '2.0');
	if (!Gio) return [];

	const dirs = [
		`${getHomeDir()}/.config/shell/launcher/rofi-modes`,
		`${getHomeDir()}/.config/rofi/scripts`
	];
	const seen = new Set<string>();
	const out: RofiModeScript[] = [];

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
				if (!info.get_attribute_boolean('access::can-execute')) continue;
				if (seen.has(name)) continue;
				seen.add(name);
				const pretty = name
					.replace(/\.(sh|py|js|rb|pl)$/i, '')
					.replace(/[-_]+/g, ' ')
					.replace(/\b\w/g, (c) => c.toUpperCase());
				out.push({
					id: `rofi:${name}`,
					name: pretty,
					filePath: `${dirPath}/${name}`
				});
			}
			iter.close(null);
		} catch {
			// ignore missing dirs
		}
	}
	return out;
}

export function createRofiModesProvider(opts: {
	scoreText: (query: string, target: string) => number;
	onReplaceView?: (view: IRListView) => void;
	onClose?: () => void;
}): {
	provider: SearchProvider;
	refresh(): void;
} {
	let modes = discoverRofiModes();

	async function runModeStep(
		mode: RofiModeScript,
		selected?: string,
		envExtra?: Record<string, string>
	): Promise<IRListView | null> {
		const envArgs: string[] = [
			`ROFI_RETV=${selected !== undefined ? '1' : '0'}`,
			...Object.entries(envExtra ?? {}).map(([k, v]) => `${k}=${v}`)
		];
		const argv =
			selected !== undefined
				? ['env', ...envArgs, mode.filePath, selected]
				: ['env', ...envArgs, mode.filePath];
		let stdout: string;
		try {
			stdout = await execAsync(argv);
		} catch {
			return null;
		}

		const parsed = parseRofiScriptOutput(stdout);
		if (parsed.items.length === 0 && selected !== undefined) {
			opts.onClose?.();
			return null;
		}

		const items: IRListItem[] = parsed.items.map((it, idx) => ({
			id: `rofi-item-${idx}-${it.label}`,
			title: it.label,
			subtitle: it.meta,
			icon: it.icon || 'Terminal',
			keywords: it.meta ? it.meta.split(/\s+/) : undefined,
			actions: it.nonselectable
				? undefined
				: {
						title: it.label,
						items: [
							{
								kind: 'action',
								id: `rofi-select-${idx}`,
								title: 'Select',
								icon: 'ArrowRight',
								onAction: async () => {
									const nextEnv: Record<string, string> = {};
									if (it.info) nextEnv.ROFI_INFO = it.info;
									if (parsed.data) nextEnv.ROFI_DATA = parsed.data;
									const nextView = await runModeStep(mode, it.label, nextEnv);
									if (nextView) opts.onReplaceView?.(nextView);
								}
							}
						]
					}
		}));

		return {
			type: 'list',
			id: mode.id,
			navigationTitle: parsed.prompt || mode.name,
			searchBarPlaceholder: parsed.message || `Filter ${mode.name}…`,
			filtering: true,
			sections: [{ id: 'rofi-main', title: parsed.message, items }]
		};
	}

	const provider: SearchProvider = {
		id: 'rofi-modes',
		name: 'Rofi Modes',
		categories: ['rofi', 'action'],
		priority: 50,
		search(text: string): SearchResult[] {
			const q = text.trim();
			if (modes.length === 0) return [];
			const out: SearchResult[] = [];
			for (const mode of modes) {
				const score = q ? opts.scoreText(q, `${mode.name} rofi mode`) : 320;
				if (q && score <= 0) continue;
				out.push({
					id: mode.id,
					provider: 'rofi-modes',
					title: mode.name,
					subtitle: 'Rofi Script Mode',
					icon: 'terminal',
					irIcon: 'Terminal',
					score,
					category: 'rofi',
					accessories: [{ tag: 'Rofi' }],
					openView: async () => {
						const view = await runModeStep(mode);
						return (
							view ?? {
								type: 'list',
								id: mode.id,
								navigationTitle: mode.name,
								sections: [],
								emptyView: { title: 'No entries returned', icon: 'Terminal' }
							}
						);
					},
					activate() {
						// handled via openView
					}
				});
			}
			return out;
		}
	};

	return {
		provider,
		refresh() {
			modes = discoverRofiModes();
		}
	};
}
