/**
 * KDE KRunner D-Bus Provider Adapter (`org.kde.krunner1`) (`src/modules/launcher/providers/krunner.ts`).
 *
 * Discovers installed KRunner D-Bus plugins from:
 * - `/usr/share/krunner/dbusplugins/*.desktop`
 * - `~/.local/share/krunner/dbusplugins/*.desktop`
 *
 * Queries each plugin asynchronously via `Match(s)` (ZERO `call_sync()`),
 * and maps matches + secondary actions into the universal Launcher IR.
 */

import { getGI } from '#gtk';
import { getDbusConnection, packVariant, unpackVariant } from '#gtk/dbus';
import { getHomeDir, readTextFileSync } from '../../../host/env.ts';
import type { IRAction, IRActionPanel } from '../ir.ts';
import type { SearchProvider, SearchResult } from '../types.ts';

const KRUNNER_IFACE = 'org.kde.krunner1';
const KRUNNER_TIMEOUT_MS = 350;

export interface KRunnerPluginMeta {
	readonly id: string;
	readonly name: string;
	readonly service: string;
	readonly objectPath: string;
	readonly icon?: string;
	readonly minLetterCount: number;
}

interface KRunnerAction {
	id: string;
	text: string;
	icon: string;
}

function parseDesktopKeyValues(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	let inDesktopEntry = false;
	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith('#')) continue;
		if (line.startsWith('[') && line.endsWith(']')) {
			inDesktopEntry = line === '[Desktop Entry]';
			continue;
		}
		if (!inDesktopEntry) continue;
		const eq = line.indexOf('=');
		if (eq <= 0) continue;
		const key = line.slice(0, eq).trim();
		const val = line.slice(eq + 1).trim();
		if (!(key in out)) out[key] = val;
	}
	return out;
}

export function discoverKRunnerPlugins(): KRunnerPluginMeta[] {
	const Gio = getGI('Gio', '2.0');
	if (!Gio) return [];

	const dirs = [
		`${getHomeDir()}/.local/share/krunner/dbusplugins`,
		'/usr/share/krunner/dbusplugins'
	];
	const seen = new Set<string>();
	const plugins: KRunnerPluginMeta[] = [];

	for (const dirPath of dirs) {
		try {
			const dir = Gio.File.new_for_path(dirPath);
			if (!dir.query_exists(null)) continue;
			const iter = dir.enumerate_children(
				'standard::name',
				Gio.FileQueryInfoFlags.NONE,
				null
			);
			let info: any;
			while ((info = iter.next_file(null)) !== null) {
				const name = String(info.get_name() ?? '');
				if (!name.endsWith('.desktop')) continue;
				const content = readTextFileSync(`${dirPath}/${name}`);
				if (!content) continue;
				const kv = parseDesktopKeyValues(content);
				const service = kv['X-Plasma-DBusRunner-Service']?.trim();
				const objectPath = kv['X-Plasma-DBusRunner-Path']?.trim();
				if (!service || !objectPath) continue;
				const key = `${service}:${objectPath}`;
				if (seen.has(key)) continue;
				seen.add(key);

				const minLetters = Number.parseInt(kv['X-Plasma-Runner-Min-Letter-Count'] ?? '2', 10);
				plugins.push({
					id: name.replace(/\.desktop$/, ''),
					name: kv['Name'] ?? name.replace(/\.desktop$/, ''),
					service,
					objectPath,
					icon: kv['Icon'] || undefined,
					minLetterCount: Number.isFinite(minLetters) ? Math.max(1, minLetters) : 2
				});
			}
			iter.close(null);
		} catch {
			// ignore missing dirs
		}
	}
	return plugins;
}

function callDbusAsync(
	bus: any,
	service: string,
	objectPath: string,
	method: string,
	params: any,
	timeoutMs = KRUNNER_TIMEOUT_MS
): Promise<unknown> {
	const Gio = getGI('Gio', '2.0');
	if (!bus || !Gio) return Promise.resolve(null);
	return new Promise((resolve) => {
		try {
			bus.call(
				service,
				objectPath,
				KRUNNER_IFACE,
				method,
				params,
				null,
				Gio.DBusCallFlags.NONE,
				timeoutMs,
				null,
				(conn: any, res: any) => {
					try {
						const out = conn.call_finish(res);
						resolve(unpackVariant(out));
					} catch {
						resolve(null);
					}
				}
			);
		} catch {
			resolve(null);
		}
	});
}

export function createKRunnerProvider(): {
	provider: SearchProvider;
	refresh(): void;
} {
	let plugins: KRunnerPluginMeta[] = discoverKRunnerPlugins();
	const actionsCache = new Map<string, KRunnerAction[]>();

	async function getPluginActions(bus: any, plugin: KRunnerPluginMeta): Promise<KRunnerAction[]> {
		const cached = actionsCache.get(plugin.id);
		if (cached) return cached;
		const raw = await callDbusAsync(bus, plugin.service, plugin.objectPath, 'Actions', null, 250);
		const list: KRunnerAction[] = [];
		const arr = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : [];
		for (const item of arr) {
			if (Array.isArray(item) && item.length >= 2) {
				list.push({
					id: String(item[0] ?? ''),
					text: String(item[1] ?? ''),
					icon: String(item[2] ?? '')
				});
			}
		}
		actionsCache.set(plugin.id, list);
		return list;
	}

	async function runKRunnerMatch(
		plugin: KRunnerPluginMeta,
		matchId: string,
		actionId = ''
	): Promise<void> {
		const bus = getDbusConnection('session');
		if (!bus) return;
		const params = packVariant('(ss)', [matchId, actionId]);
		await callDbusAsync(bus, plugin.service, plugin.objectPath, 'Run', params, 2000);
	}

	const provider: SearchProvider = {
		id: 'krunner',
		name: 'KRunner',
		categories: ['krunner', 'action'],
		priority: 45,
		async search(text: string): Promise<SearchResult[]> {
			const q = text.trim();
			if (q.length < 2 || plugins.length === 0) return [];
			const bus = getDbusConnection('session');
			if (!bus) return [];

			const eligible = plugins.filter((p) => q.length >= p.minLetterCount);
			if (eligible.length === 0) return [];

			const settled = await Promise.all(
				eligible.map(async (plugin): Promise<SearchResult[]> => {
					const params = packVariant('(s)', [q]);
					const raw = await callDbusAsync(bus, plugin.service, plugin.objectPath, 'Match', params);
					const tuples = Array.isArray(raw) && Array.isArray(raw[0]) ? raw[0] : [];
					if (tuples.length === 0) return [];

					const extraActions = await getPluginActions(bus, plugin);
					const out: SearchResult[] = [];
					for (const tuple of tuples) {
						if (!Array.isArray(tuple) || tuple.length < 5) continue;
						const matchId = String(tuple[0] ?? '');
						const title = String(tuple[1] ?? '').trim();
						const icon = String(tuple[2] ?? plugin.icon ?? 'bolt');
						const relevance = Number(tuple[4] ?? 0.5);
						const props = (tuple[5] && typeof tuple[5] === 'object' ? tuple[5] : {}) as Record<
							string,
							unknown
						>;
						const subtext =
							typeof props.subtext === 'string' && props.subtext.trim()
								? props.subtext.trim()
								: plugin.name;
						if (!matchId || !title) continue;

						const panelItems: IRAction[] = [
							{
								kind: 'action',
								id: `krunner-run-${plugin.id}-${matchId}`,
								title: 'Run',
								icon: 'Play',
								onAction: () => runKRunnerMatch(plugin, matchId, '')
							},
							...extraActions.map(
								(act): IRAction => ({
									kind: 'action',
									id: `krunner-act-${plugin.id}-${matchId}-${act.id}`,
									title: act.text || act.id,
									icon: act.icon || 'Bolt',
									onAction: () => runKRunnerMatch(plugin, matchId, act.id)
								})
							)
						];
						const actions: IRActionPanel = {
							title,
							items: panelItems
						};

						out.push({
							id: `krunner:${plugin.id}:${matchId}`,
							provider: `krunner:${plugin.id}`,
							title,
							subtitle: subtext,
							icon,
							irIcon: icon,
							score: Math.max(120, Math.min(820, Math.round(400 + relevance * 380))),
							category: 'krunner',
							accessories: [{ tag: plugin.name }],
							actionPanel: actions,
							activate: () => runKRunnerMatch(plugin, matchId, '')
						});
					}
					return out;
				})
			);

			return settled.flat();
		}
	};

	return {
		provider,
		refresh() {
			plugins = discoverKRunnerPlugins();
			actionsCache.clear();
		}
	};
}
