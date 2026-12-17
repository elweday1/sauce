/**
 * Unified Sub-16 ms Fuzzy Launcher Backend (`src/modules/launcher/unified.svelte.ts`).
 *
 * - Zero import-time side effects: indexes desktop apps, watches app directories,
 *   and discovers `org.gnome.Shell.SearchProvider2` `.ini` manifests ONLY in `start()`,
 *   and cleanly cancels/disconnects every watcher, abort controller, and timer in `stop()`.
 * - Per-keystroke cancellation via generation counter + `AbortController`.
 * - Built-in Search Providers:
 *   1. Apps (`Gio.AppInfo.get_all()` + live `apps.watchInstalled` auto-reindex)
 *   2. Safe Calculator & Unit Converter (pure recursive-descent parser — ZERO `eval()`)
 *   3. Open Windows (`'compositor'`)
 *   4. Clipboard History (`'clipboard'`)
 *   5. Curated 200+ Emoji & NerdFont / Material Symbol Quick Search
 *   6. Shell Actions (Lock, Suspend, Reboot, Power Off, DND, Night Light, Theme, Screenshot, Color Picker, Doctor)
 *   7. Federated `org.gnome.Shell.SearchProvider2` D-Bus providers (`/usr/share/gnome-shell/search-providers/*.ini`)
 *   8. Optional external launcher bridge (`vicinae` / `fuzzel`) when configured
 */

import { call, hasDbusBus, t, type DbusCodec } from '#sys/dbus';
import { apps, clipboard, env, paths } from '#sys/desktop';
import { existsSync, listDir, listDirSync, readText, readTextSync, stat } from '#sys/fs';
import { exec, which } from '#sys/process';
import {
	launchDesktopActionInScope,
	launchDesktopAppInScope,
	openUriInAppScope,
	parseCommandArgv,
	spawnInAppScope
} from './app-scope.ts';
import type {
	BrowserBookmarkEntry,
	BrowserContract,
	BrowserDownloadInfo,
	BrowserHistoryEntry,
	BrowserSessionEntry,
	BrowserTabInfo,
	ClipboardContract,
	CompositorContract,
	NetworkContract,
	NightLightContract,
	NotificationsContract,
	SessionContract
} from './deps.types.ts';
import type {
	IRAction,
	IRActionPanel,
	IRListAccessory,
	IRListItemDetail,
	IRMetadataItem
} from './ir.ts';
import type {
	LauncherService,
	SearchCategory,
	SearchProvider,
	SearchResult
} from './types.ts';
import { createShellStore } from '#host/state-store';
import type { ModuleContext, Unsubscribe } from '#host';

const GNOME_SEARCH_IFACE = 'org.gnome.Shell.SearchProvider2';
const GNOME_SEARCH_TIMEOUT_MS = 350;

// =============================================================================
// Fast In-Memory Fuzzy Scoring Engine
// =============================================================================

function scoreSingleToken(token: string, target: string): number {
	if (!token || !target) return 0;
	const q = token.toLowerCase();
	const t = target.toLowerCase();

	if (t === q) return 1000;
	if (t.startsWith(q)) return 860 - Math.min(80, t.length - q.length);

	const subIdx = t.indexOf(q);
	if (subIdx >= 0) {
		const prev = target[subIdx - 1];
		const isBoundary =
			prev === ' ' || prev === '-' || prev === '_' || prev === '.' || prev === '/' ||
			(target[subIdx] >= 'A' && target[subIdx] <= 'Z');
		return (isBoundary ? 740 : 620) - Math.min(100, subIdx * 2);
	}

	// Subsequence fuzzy match with consecutive-run & word-boundary bonuses
	let qi = 0;
	let score = 0;
	let run = 0;
	let firstMatchIdx = -1;

	for (let ti = 0; ti < t.length && qi < q.length; ti++) {
		if (t[ti] === q[qi]) {
			if (firstMatchIdx === -1) firstMatchIdx = ti;
			run++;
			const prev = ti > 0 ? target[ti - 1] : ' ';
			const boundary =
				ti === 0 ||
				prev === ' ' ||
				prev === '-' ||
				prev === '_' ||
				prev === '.' ||
				prev === '/' ||
				(target[ti] >= 'A' && target[ti] <= 'Z');
			score += 18 + run * 12 + (boundary ? 24 : 0);
			qi++;
		} else {
			run = 0;
		}
	}

	if (qi < q.length) return 0;
	const spanPenalty = Math.min(120, Math.max(0, t.length - q.length) * 1.5);
	const startPenalty = Math.min(80, firstMatchIdx * 2);
	return Math.max(40, Math.min(580, Math.round(score - spanPenalty - startPenalty)));
}

/** Multi-token fuzzy matcher returning `0` on non-match and `1..1000` on match. */
export function fuzzyScore(query: string, target: string): number {
	const trimmed = query.trim();
	if (!trimmed || !target) return 0;
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length === 1) {
		return scoreSingleToken(tokens[0], target);
	}

	let total = 0;
	for (const tok of tokens) {
		const s = scoreSingleToken(tok, target);
		if (s <= 0) return 0;
		total += s;
	}
	return Math.round(total / tokens.length);
}

// =============================================================================
// Browser Omnibox & Search Scope Helpers (Pure, Zero-I/O)
// =============================================================================

export type BrowserSearchScopeKind =
	| 'all'
	| 'tabs'
	| 'bookmarks'
	| 'history'
	| 'closed'
	| 'downloads';

export interface BrowserSearchScope {
	readonly scope: BrowserSearchScopeKind;
	readonly explicitPrefix: boolean;
	readonly queryBody: string;
}

const NON_DOMAIN_FILE_EXTS = new Set([
	'json',
	'ts',
	'tsx',
	'js',
	'jsx',
	'mjs',
	'cjs',
	'svelte',
	'css',
	'scss',
	'less',
	'md',
	'txt',
	'yaml',
	'yml',
	'toml',
	'ini',
	'conf',
	'log',
	'lock',
	'png',
	'jpg',
	'jpeg',
	'webp',
	'svg',
	'gif',
	'ico',
	'pdf',
	'zip',
	'tar',
	'gz',
	'xz',
	'py',
	'cpp',
	'hpp',
	'java',
	'kt',
	'bak',
	'tmp',
	'swp',
	'env'
]);

function isValidPortStr(rawPort: string | undefined): boolean {
	if (!rawPort) return true;
	const n = Number(rawPort);
	return Number.isInteger(n) && n >= 1 && n <= 65535;
}

/**
 * Parses browser-scoped launcher prefixes (`t:`, `tab:`, `tabs:`, `bm:`, `bookmark:`,
 * `bookmarks:`, `h:`, `hist:`, `history:`, `closed:`, `reopen:`, `dl:`, `download:`, `downloads:`).
 */
export function parseBrowserSearchScope(raw: string): BrowserSearchScope {
	const trimmed = String(raw ?? '').trim();
	const match =
		/^(t|tab|tabs|bm|bookmark|bookmarks|h|hist|history|closed|reopen|dl|download|downloads):(.*)$/i.exec(
			trimmed
		);
	if (!match) {
		return { scope: 'all', explicitPrefix: false, queryBody: trimmed };
	}
	const prefix = match[1]!.toLowerCase();
	const queryBody = (match[2] ?? '').trim();
	if (prefix === 't' || prefix === 'tab' || prefix === 'tabs') {
		return { scope: 'tabs', explicitPrefix: true, queryBody };
	}
	if (prefix === 'bm' || prefix === 'bookmark' || prefix === 'bookmarks') {
		return { scope: 'bookmarks', explicitPrefix: true, queryBody };
	}
	if (prefix === 'h' || prefix === 'hist' || prefix === 'history') {
		return { scope: 'history', explicitPrefix: true, queryBody };
	}
	if (prefix === 'closed' || prefix === 'reopen') {
		return { scope: 'closed', explicitPrefix: true, queryBody };
	}
	return { scope: 'downloads', explicitPrefix: true, queryBody };
}

/**
 * Recognizes explicit HTTP(S) URLs, `localhost[:port][/path]`, IPv4 addresses, or bare
 * domains (`x.com`, `github.com/foo`) and returns a normalized navigable URL, or `null`.
 */
export function looksLikeNavigableUrl(raw: string): string | null {
	const trimmed = String(raw ?? '').trim();
	if (!trimmed || /\s/.test(trimmed)) return null;
	if (trimmed.startsWith('/') || trimmed.startsWith('~') || trimmed.startsWith('.')) {
		return null;
	}

	const explicitProto = /^(https?):\/\/([^\s/?#]+)(?:([/?#]\S*))?$/i.exec(trimmed);
	if (explicitProto) {
		const scheme = explicitProto[1]!.toLowerCase();
		const authority = explicitProto[2]!;
		if (!authority || authority.startsWith(':') || authority.endsWith(':')) return null;
		return `${scheme}://${trimmed.slice(explicitProto[1]!.length + 3)}`;
	}

	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
		return null;
	}

	const localhostMatch = /^localhost(?::(\d{1,5}))?([/?#]\S*)?$/i.exec(trimmed);
	if (localhostMatch) {
		if (!isValidPortStr(localhostMatch[1])) return null;
		return `http://${trimmed}`;
	}

	const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?([/?#]\S*)?$/.exec(
		trimmed
	);
	if (ipv4Match) {
		const octets = [ipv4Match[1], ipv4Match[2], ipv4Match[3], ipv4Match[4]].map(Number);
		if (octets.some((o) => !Number.isInteger(o) || o < 0 || o > 255)) return null;
		if (!isValidPortStr(ipv4Match[5])) return null;
		return `http://${trimmed}`;
	}

	const colonIdx = trimmed.indexOf(':');
	const slashIdx = trimmed.search(/[/?#]/);
	const hostEnd = slashIdx >= 0 ? slashIdx : trimmed.length;
	if (colonIdx >= 0 && colonIdx < hostEnd) {
		const afterColon = trimmed.slice(colonIdx + 1, hostEnd);
		if (!/^\d{1,5}$/.test(afterColon)) return null;
	}

	const domainMatch =
		/^([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)(?::(\d{1,5}))?([/?#]\S*)?$/.exec(
			trimmed
		);
	if (!domainMatch) return null;

	const host = domainMatch[1]!;
	const port = domainMatch[2];
	const suffix = domainMatch[3] ?? '';
	if (!isValidPortStr(port)) return null;

	const labels = host.split('.');
	const tld = labels[labels.length - 1]!.toLowerCase();
	if (!/^[a-z]{2,24}$/.test(tld)) return null;
	if (!port && !suffix && NON_DOMAIN_FILE_EXTS.has(tld)) return null;

	return `https://${trimmed}`;
}

function safeExistingIconPath(iconPath: string | null | undefined): string | undefined {
	if (typeof iconPath !== 'string') return undefined;
	const clean = iconPath.trim();
	if (!clean) return undefined;
	return existsSync(clean) ? clean : undefined;
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	if (ms <= 0) return Promise.resolve(true);
	return new Promise((resolve) => {
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			if (timer !== null) clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(ok);
		};
		const onAbort = () => finish(false);
		timer = setTimeout(() => finish(true), ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function buildBrowserUrlResult(
	ctx: ModuleContext<any>,
	browser: BrowserContract,
	url: string
): LauncherSearchResult {
	return {
		id: `browser-url:${url}`,
		provider: 'browser',
		title: `Go to ${url}`,
		subtitle: 'Open URL in browser',
		copyValue: url,
		irIcon: 'Globe',
		score: 1060,
		category: 'web',
		accessories: [{ tag: { value: 'URL', color: 'blue' } }],
		actionPanel: {
			title: url,
			items: [
				{
					kind: 'action',
					id: `browser-url-go:${url}`,
					title: `Go to ${url}`,
					icon: 'Globe',
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.navigate(url);
					}
				},
				{
					kind: 'action',
					id: `browser-url-win:${url}`,
					title: 'Open in New Window',
					icon: 'AppWindow',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.navigate(url, { newWindow: true });
					}
				},
				{
					kind: 'action',
					id: `browser-url-copy:${url}`,
					title: 'Copy URL',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					actionType: 'copyToClipboard',
					content: url
				},
				{
					kind: 'action',
					id: `browser-url-bm:${url}`,
					title: 'Bookmark',
					icon: 'Bookmark',
					shortcut: { modifiers: ['ctrl'], key: 'd' },
					actionType: 'callback',
					onAction: () => browser.bookmarkAdd(url)
				}
			]
		},
		activate: () => browser.navigate(url)
	};
}

function buildBrowserTabResult(
	ctx: ModuleContext<any>,
	browser: BrowserContract,
	tab: BrowserTabInfo,
	score: number
): LauncherSearchResult {
	const safeIcon = safeExistingIconPath(tab.iconPath);
	const subtitle =
		[tab.siteName, tab.hostname]
			.filter((part, idx, arr) => Boolean(part) && arr.indexOf(part) === idx)
			.join(' · ') || tab.url;

	const accessories: IRListAccessory[] = [];
	if (tab.muted) {
		accessories.push({ tag: { value: 'Muted', color: 'orange' } });
	} else if (tab.audible) {
		accessories.push({ tag: { value: 'Audible', color: 'green' } });
	}
	if (tab.focused) {
		accessories.push({ tag: { value: 'Focused', color: 'blue' } });
	}
	if (accessories.length === 0) {
		accessories.push({ text: 'Tab' });
	}

	return {
		id: `browser-tab:${tab.id}`,
		provider: 'browser',
		title: tab.title || tab.hostname || tab.url,
		subtitle,
		copyValue: tab.url,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'Globe',
		score,
		category: 'web',
		accessories,
		actionPanel: {
			title: tab.title || tab.hostname || 'Browser Tab',
			items: [
				{
					kind: 'action',
					id: `browser-tab-focus:${tab.id}`,
					title: 'Focus Tab',
					icon: 'AppWindow',
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.tabAction(tab.id, 'focus');
					}
				},
				{
					kind: 'section',
					id: `browser-tab-sec-controls:${tab.id}`,
					title: 'Tab Controls',
					items: [
						{
							kind: 'action',
							id: `browser-tab-mute:${tab.id}`,
							title: tab.muted ? 'Unmute Tab' : 'Mute Tab',
							icon: tab.muted ? 'SpeakerOn' : 'SpeakerOff',
							shortcut: { modifiers: ['ctrl'], key: 'm' },
							actionType: 'callback',
							onAction: () => browser.tabAction(tab.id, 'mute_toggle')
						},
						{
							kind: 'action',
							id: `browser-tab-reload:${tab.id}`,
							title: 'Reload Tab',
							icon: 'ArrowClockwise',
							shortcut: { modifiers: ['ctrl'], key: 'r' },
							actionType: 'callback',
							onAction: () => browser.tabAction(tab.id, 'reload')
						},
						{
							kind: 'action',
							id: `browser-tab-bm:${tab.id}`,
							title: 'Bookmark Page',
							icon: 'Bookmark',
							shortcut: { modifiers: ['ctrl'], key: 'd' },
							actionType: 'callback',
							onAction: () => browser.tabAction(tab.id, 'bookmark')
						},
						{
							kind: 'action',
							id: `browser-tab-dup:${tab.id}`,
							title: 'Duplicate Window',
							icon: 'AppWindow',
							actionType: 'callback',
							onAction: () => {
								ctx.emit('launcher:close');
								return browser.tabAction(tab.id, 'duplicate');
							}
						}
					]
				},
				{
					kind: 'section',
					id: `browser-tab-sec-manage:${tab.id}`,
					title: 'Manage',
					items: [
						{
							kind: 'action',
							id: `browser-tab-copy:${tab.id}`,
							title: 'Copy URL',
							icon: 'CopyClipboard',
							shortcut: { modifiers: ['ctrl'], key: 'c' },
							actionType: 'copyToClipboard',
							content: tab.url
						},
						{
							kind: 'action',
							id: `browser-tab-close:${tab.id}`,
							title: 'Close Tab',
							icon: 'XmarkCircle',
							style: 'destructive',
							shortcut: { modifiers: ['ctrl'], key: 'x' },
							actionType: 'callback',
							onAction: () => browser.tabAction(tab.id, 'close')
						}
					]
				}
			]
		},
		activate: () => browser.tabAction(tab.id, 'focus')
	};
}

function buildBrowserBookmarkResult(
	ctx: ModuleContext<any>,
	browser: BrowserContract,
	bm: BrowserBookmarkEntry,
	score: number
): LauncherSearchResult {
	const safeIcon = safeExistingIconPath(bm.iconPath);
	const key = bm.id || bm.url;
	return {
		id: `browser-bm:${key}`,
		provider: 'browser',
		title: bm.title || bm.url,
		subtitle: bm.folder ? `${bm.folder} · ${bm.url}` : bm.url,
		copyValue: bm.url,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'Bookmark',
		score,
		category: 'web',
		accessories: [
			{ tag: { value: 'Bookmark', color: 'yellow' } },
			...(bm.folder ? [{ text: bm.folder }] : [])
		],
		actionPanel: {
			title: bm.title || bm.url,
			items: [
				{
					kind: 'action',
					id: `browser-bm-open:${key}`,
					title: 'Open Bookmark',
					icon: 'Globe',
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.navigate(bm.url);
					}
				},
				{
					kind: 'action',
					id: `browser-bm-win:${key}`,
					title: 'Open in New Window',
					icon: 'AppWindow',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.navigate(bm.url, { newWindow: true });
					}
				},
				{
					kind: 'action',
					id: `browser-bm-copy:${key}`,
					title: 'Copy URL',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					actionType: 'copyToClipboard',
					content: bm.url
				},
				{
					kind: 'action',
					id: `browser-bm-rm:${key}`,
					title: 'Remove Bookmark',
					icon: 'Trash',
					style: 'destructive',
					shortcut: { modifiers: ['ctrl'], key: 'x' },
					actionType: 'callback',
					onAction: () =>
						browser.bookmarkRemove(bm.id ? { id: bm.id, url: bm.url } : { url: bm.url })
				}
			]
		},
		activate: () => browser.navigate(bm.url)
	};
}

function buildBrowserHistoryResult(
	ctx: ModuleContext<any>,
	browser: BrowserContract,
	entry: BrowserHistoryEntry,
	score: number
): LauncherSearchResult {
	const safeIcon = safeExistingIconPath(entry.iconPath);
	const key = entry.id || entry.url;
	return {
		id: `browser-hist:${key}`,
		provider: 'browser',
		title: entry.title || entry.hostname || entry.url,
		subtitle: entry.hostname ? `${entry.hostname} · ${entry.url}` : entry.url,
		copyValue: entry.url,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'Clock',
		score,
		category: 'web',
		accessories: [
			{ tag: 'History' },
			...(entry.visitCount > 1 ? [{ text: `${entry.visitCount} visits` }] : [])
		],
		actionPanel: {
			title: entry.title || entry.url,
			items: [
				{
					kind: 'action',
					id: `browser-hist-open:${key}`,
					title: 'Open in Current Tab',
					icon: 'Globe',
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.navigate(entry.url);
					}
				},
				{
					kind: 'action',
					id: `browser-hist-win:${key}`,
					title: 'Open in New Window',
					icon: 'AppWindow',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.navigate(entry.url, { newWindow: true });
					}
				},
				{
					kind: 'action',
					id: `browser-hist-copy:${key}`,
					title: 'Copy URL',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					actionType: 'copyToClipboard',
					content: entry.url
				}
			]
		},
		activate: () => browser.navigate(entry.url)
	};
}

function buildBrowserSessionResult(
	ctx: ModuleContext<any>,
	browser: BrowserContract,
	session: BrowserSessionEntry,
	score: number
): LauncherSearchResult {
	const safeIcon = safeExistingIconPath(session.iconPath);
	return {
		id: `browser-closed:${session.sessionId}`,
		provider: 'browser',
		title: session.title || session.hostname || session.url,
		subtitle: `Reopen closed tab · ${session.hostname || session.url}`,
		copyValue: session.url,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'RotateClockwise',
		score,
		category: 'web',
		accessories: [
			{ tag: 'Closed' },
			...(session.closedAtMs ? [{ date: new Date(session.closedAtMs) }] : [])
		],
		actionPanel: {
			title: session.title || session.url,
			items: [
				{
					kind: 'action',
					id: `browser-closed-reopen:${session.sessionId}`,
					title: 'Reopen Tab',
					icon: 'RotateClockwise',
					actionType: 'callback',
					onAction: () => {
						ctx.emit('launcher:close');
						return browser.restoreSession(session.sessionId);
					}
				},
				{
					kind: 'action',
					id: `browser-closed-copy:${session.sessionId}`,
					title: 'Copy URL',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					actionType: 'copyToClipboard',
					content: session.url
				}
			]
		},
		activate: () => browser.restoreSession(session.sessionId)
	};
}

function buildBrowserDownloadResult(
	ctx: ModuleContext<any>,
	browser: BrowserContract,
	dl: BrowserDownloadInfo,
	score: number
): LauncherSearchResult {
	const primaryAction = dl.state === 'complete' ? 'open' : 'show';
	const pct = dl.progress !== null ? `${Math.round(dl.progress * 100)}%` : null;
	const statusLabel =
		dl.state === 'complete'
			? 'Complete'
			: dl.state === 'interrupted'
				? 'Interrupted'
				: dl.paused
					? 'Paused'
					: pct
						? `Downloading (${pct})`
						: 'Downloading';

	const openAct: IRAction = {
		kind: 'action',
		id: `browser-dl-open:${dl.id}`,
		title: 'Open',
		icon: 'Document',
		actionType: 'callback',
		onAction: () => {
			ctx.emit('launcher:close');
			return browser.downloadAction(dl.id, 'open');
		}
	};
	const showAct: IRAction = {
		kind: 'action',
		id: `browser-dl-show:${dl.id}`,
		title: 'Show in Folder',
		icon: 'Folder',
		actionType: 'callback',
		onAction: () => {
			ctx.emit('launcher:close');
			return browser.downloadAction(dl.id, 'show');
		}
	};

	const panelItems: IRAction[] =
		primaryAction === 'open' ? [openAct, showAct] : [showAct, openAct];
	if (dl.state === 'in_progress') {
		panelItems.push(
			{
				kind: 'action',
				id: `browser-dl-toggle:${dl.id}`,
				title: dl.paused ? 'Resume Download' : 'Pause Download',
				icon: dl.paused ? 'Play' : 'Pause',
				shortcut: { modifiers: ['ctrl'], key: 'p' },
				actionType: 'callback',
				onAction: () => browser.downloadAction(dl.id, dl.paused ? 'resume' : 'pause')
			},
			{
				kind: 'action',
				id: `browser-dl-cancel:${dl.id}`,
				title: 'Cancel Download',
				icon: 'XmarkCircle',
				style: 'destructive',
				shortcut: { modifiers: ['ctrl'], key: 'x' },
				actionType: 'callback',
				onAction: () => browser.downloadAction(dl.id, 'cancel')
			}
		);
	}
	panelItems.push({
		kind: 'action',
		id: `browser-dl-copy:${dl.id}`,
		title: 'Copy Path',
		icon: 'CopyClipboard',
		shortcut: { modifiers: ['ctrl'], key: 'c' },
		actionType: 'copyToClipboard',
		content: dl.filename || dl.url
	});

	const tagColor =
		dl.state === 'complete'
			? 'green'
			: dl.state === 'interrupted'
				? 'red'
				: dl.paused
					? 'orange'
					: 'blue';
	const tagValue =
		dl.state === 'complete'
			? 'Complete'
			: dl.state === 'interrupted'
				? 'Interrupted'
				: dl.paused
					? 'Paused'
					: (pct ?? 'Active');

	return {
		id: `browser-dl:${dl.id}`,
		provider: 'browser',
		title: dl.basename || dl.filename || dl.url,
		subtitle: dl.filename ? `${statusLabel} · ${dl.filename}` : statusLabel,
		copyValue: dl.filename || dl.url,
		irIcon: 'Download',
		score,
		category: 'web',
		accessories: [{ tag: { value: tagValue, color: tagColor } }],
		actionPanel: {
			title: dl.basename || dl.filename || 'Download',
			items: panelItems
		},
		activate: () => browser.downloadAction(dl.id, primaryAction)
	};
}

// =============================================================================
// Pure Recursive-Descent Math & Unit Converter (ZERO eval()!)
// =============================================================================

type MathToken =
	| { type: 'num'; value: number }
	| { type: 'ident'; value: string }
	| { type: 'op'; value: string }
	| { type: 'lparen' }
	| { type: 'rparen' }
	| { type: 'comma' };

const MATH_CONSTANTS: Record<string, number> = {
	pi: Math.PI,
	e: Math.E,
	tau: Math.PI * 2
};

const MATH_FUNCS: Record<string, (...args: number[]) => number> = {
	sqrt: (x) => Math.sqrt(x),
	cbrt: (x) => Math.cbrt(x),
	abs: (x) => Math.abs(x),
	sin: (x) => Math.sin(x),
	cos: (x) => Math.cos(x),
	tan: (x) => Math.tan(x),
	asin: (x) => Math.asin(x),
	acos: (x) => Math.acos(x),
	atan: (x) => Math.atan(x),
	ln: (x) => Math.log(x),
	log: (x) => Math.log10(x),
	log10: (x) => Math.log10(x),
	log2: (x) => Math.log2(x),
	exp: (x) => Math.exp(x),
	floor: (x) => Math.floor(x),
	ceil: (x) => Math.ceil(x),
	round: (x) => Math.round(x),
	pow: (a, b) => Math.pow(a, b),
	min: (...xs) => Math.min(...xs),
	max: (...xs) => Math.max(...xs)
};

function tokenizeMath(raw: string): MathToken[] | null {
	const src = raw
		.replace(/×/g, '*')
		.replace(/÷/g, '/')
		.replace(/[−–—]/g, '-')
		.trim();
	if (!src) return null;

	const tokens: MathToken[] = [];
	let i = 0;

	while (i < src.length) {
		const ch = src[i];
		if (ch === ' ' || ch === '\t') {
			i++;
			continue;
		}
		if (ch === '(') {
			tokens.push({ type: 'lparen' });
			i++;
			continue;
		}
		if (ch === ')') {
			tokens.push({ type: 'rparen' });
			i++;
			continue;
		}
		if (ch === ',') {
			tokens.push({ type: 'comma' });
			i++;
			continue;
		}
		if ('+-*/%^'.includes(ch)) {
			// Handle `**` as power operator `^`
			if (ch === '*' && src[i + 1] === '*') {
				tokens.push({ type: 'op', value: '^' });
				i += 2;
				continue;
			}
			tokens.push({ type: 'op', value: ch });
			i++;
			continue;
		}

		// Hex / binary / octal / decimal numbers
		if ((ch >= '0' && ch <= '9') || (ch === '.' && i + 1 < src.length && src[i + 1] >= '0' && src[i + 1] <= '9')) {
			if (ch === '0' && (src[i + 1] === 'x' || src[i + 1] === 'X')) {
				let j = i + 2;
				while (j < src.length && /[0-9a-fA-F_]/.test(src[j])) j++;
				const hexStr = src.slice(i + 2, j).replace(/_/g, '');
				if (!hexStr) return null;
				tokens.push({ type: 'num', value: Number.parseInt(hexStr, 16) });
				i = j;
				continue;
			}
			if (ch === '0' && (src[i + 1] === 'b' || src[i + 1] === 'B')) {
				let j = i + 2;
				while (j < src.length && /[01_]/.test(src[j])) j++;
				const binStr = src.slice(i + 2, j).replace(/_/g, '');
				if (!binStr) return null;
				tokens.push({ type: 'num', value: Number.parseInt(binStr, 2) });
				i = j;
				continue;
			}
			if (ch === '0' && (src[i + 1] === 'o' || src[i + 1] === 'O')) {
				let j = i + 2;
				while (j < src.length && /[0-7_]/.test(src[j])) j++;
				const octStr = src.slice(i + 2, j).replace(/_/g, '');
				if (!octStr) return null;
				tokens.push({ type: 'num', value: Number.parseInt(octStr, 8) });
				i = j;
				continue;
			}

			let j = i;
			let hasDot = false;
			while (j < src.length && ((src[j] >= '0' && src[j] <= '9') || src[j] === '_' || (src[j] === '.' && !hasDot))) {
				if (src[j] === '.') hasDot = true;
				j++;
			}
			if (j < src.length && (src[j] === 'e' || src[j] === 'E')) {
				let k = j + 1;
				if (k < src.length && (src[k] === '+' || src[k] === '-')) k++;
				const expStart = k;
				while (k < src.length && src[k] >= '0' && src[k] <= '9') k++;
				if (k > expStart) j = k;
			}
			const num = Number(src.slice(i, j).replace(/_/g, ''));
			if (!Number.isFinite(num)) return null;
			tokens.push({ type: 'num', value: num });
			i = j;
			continue;
		}

		// Identifiers (functions / constants)
		if ((ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
			let j = i;
			while (j < src.length && /[a-zA-Z0-9]/.test(src[j])) j++;
			tokens.push({ type: 'ident', value: src.slice(i, j).toLowerCase() });
			i = j;
			continue;
		}

		return null;
	}

	return tokens.length > 0 ? tokens : null;
}

function evaluatePureMath(raw: string): number | null {
	const tokens = tokenizeMath(raw);
	if (!tokens) return null;

	// Must look like an expression (avoid treating a lone plain number like "2026" as calc unless hex/bin/op/func)
	const hasMathFeature =
		tokens.length > 1 ||
		/^0[xbo]/i.test(raw.trim()) ||
		tokens.some((t) => t.type === 'op' || t.type === 'ident' || t.type === 'lparen');
	if (!hasMathFeature) return null;

	let pos = 0;
	const peek = (): MathToken | undefined => tokens[pos];
	const next = (): MathToken | undefined => tokens[pos++];

	const parseExpression = (): number => parseAddSub();

	const parseAddSub = (): number => {
		let left = parseMulDiv();
		while (true) {
			const tok = peek();
			if (tok?.type === 'op' && (tok.value === '+' || tok.value === '-')) {
				next();
				const right = parseMulDiv();
				left = tok.value === '+' ? left + right : left - right;
			} else {
				break;
			}
		}
		return left;
	};

	const parseMulDiv = (): number => {
		let left = parsePower();
		while (true) {
			const tok = peek();
			if (tok?.type === 'op' && (tok.value === '*' || tok.value === '/' || tok.value === '%')) {
				next();
				const right = parsePower();
				if (tok.value === '*') left *= right;
				else if (tok.value === '/') {
					if (right === 0) throw new Error('Division by zero');
					left /= right;
				} else {
					if (right === 0) throw new Error('Modulo by zero');
					left %= right;
				}
			} else if (tok && (tok.type === 'lparen' || tok.type === 'ident')) {
				// Implicit multiplication (e.g. `2pi`, `2(3+4)`)
				left *= parsePower();
			} else {
				break;
			}
		}
		return left;
	};

	const parsePower = (): number => {
		const base = parseUnary();
		const tok = peek();
		if (tok?.type === 'op' && tok.value === '^') {
			next();
			const exp = parsePower(); // right-associative
			return Math.pow(base, exp);
		}
		return base;
	};

	const parseUnary = (): number => {
		const tok = peek();
		if (tok?.type === 'op' && tok.value === '+') {
			next();
			return parseUnary();
		}
		if (tok?.type === 'op' && tok.value === '-') {
			next();
			return -parseUnary();
		}
		return parsePrimary();
	};

	const parsePrimary = (): number => {
		const tok = next();
		if (!tok) throw new Error('Unexpected end of expression');

		if (tok.type === 'num') return tok.value;

		if (tok.type === 'lparen') {
			const val = parseExpression();
			const close = next();
			if (close?.type !== 'rparen') throw new Error('Missing closing parenthesis');
			return val;
		}

		if (tok.type === 'ident') {
			if (tok.value in MATH_CONSTANTS) {
				return MATH_CONSTANTS[tok.value];
			}
			const fn = MATH_FUNCS[tok.value];
			if (!fn) throw new Error(`Unknown identifier: ${tok.value}`);
			const lp = next();
			if (lp?.type !== 'lparen') throw new Error(`Expected '(' after ${tok.value}`);
			const args: number[] = [];
			if (peek()?.type !== 'rparen') {
				args.push(parseExpression());
				while (peek()?.type === 'comma') {
					next();
					args.push(parseExpression());
				}
			}
			const rp = next();
			if (rp?.type !== 'rparen') throw new Error(`Expected ')' after ${tok.value}(...)`);
			if (args.length === 0) throw new Error(`Function ${tok.value} requires arguments`);
			return fn(...args);
		}

		throw new Error('Unexpected token');
	};

	try {
		const val = parseExpression();
		if (pos !== tokens.length) return null;
		return Number.isFinite(val) ? val : null;
	} catch {
		return null;
	}
}

interface LinearUnitSpec {
	group: string;
	factorToBase: number;
	display: string;
}

const LINEAR_UNITS: Record<string, LinearUnitSpec> = {
	// Length (base: meter)
	mm: { group: 'length', factorToBase: 0.001, display: 'mm' },
	cm: { group: 'length', factorToBase: 0.01, display: 'cm' },
	m: { group: 'length', factorToBase: 1, display: 'm' },
	meter: { group: 'length', factorToBase: 1, display: 'm' },
	meters: { group: 'length', factorToBase: 1, display: 'm' },
	km: { group: 'length', factorToBase: 1000, display: 'km' },
	in: { group: 'length', factorToBase: 0.0254, display: 'in' },
	inch: { group: 'length', factorToBase: 0.0254, display: 'in' },
	inches: { group: 'length', factorToBase: 0.0254, display: 'in' },
	ft: { group: 'length', factorToBase: 0.3048, display: 'ft' },
	foot: { group: 'length', factorToBase: 0.3048, display: 'ft' },
	feet: { group: 'length', factorToBase: 0.3048, display: 'ft' },
	yd: { group: 'length', factorToBase: 0.9144, display: 'yd' },
	yard: { group: 'length', factorToBase: 0.9144, display: 'yd' },
	yards: { group: 'length', factorToBase: 0.9144, display: 'yd' },
	mi: { group: 'length', factorToBase: 1609.344, display: 'mi' },
	mile: { group: 'length', factorToBase: 1609.344, display: 'mi' },
	miles: { group: 'length', factorToBase: 1609.344, display: 'mi' },
	nmi: { group: 'length', factorToBase: 1852, display: 'nmi' },
	// Mass (base: gram)
	mg: { group: 'mass', factorToBase: 0.001, display: 'mg' },
	g: { group: 'mass', factorToBase: 1, display: 'g' },
	kg: { group: 'mass', factorToBase: 1000, display: 'kg' },
	oz: { group: 'mass', factorToBase: 28.349523125, display: 'oz' },
	lb: { group: 'mass', factorToBase: 453.59237, display: 'lb' },
	lbs: { group: 'mass', factorToBase: 453.59237, display: 'lb' },
	st: { group: 'mass', factorToBase: 6350.29318, display: 'st' },
	t: { group: 'mass', factorToBase: 1_000_000, display: 't' },
	tonne: { group: 'mass', factorToBase: 1_000_000, display: 't' },
	// Digital data (base: byte)
	b: { group: 'data', factorToBase: 1, display: 'B' },
	byte: { group: 'data', factorToBase: 1, display: 'B' },
	bytes: { group: 'data', factorToBase: 1, display: 'B' },
	bit: { group: 'data', factorToBase: 0.125, display: 'bit' },
	bits: { group: 'data', factorToBase: 0.125, display: 'bit' },
	kb: { group: 'data', factorToBase: 1e3, display: 'KB' },
	mb: { group: 'data', factorToBase: 1e6, display: 'MB' },
	gb: { group: 'data', factorToBase: 1e9, display: 'GB' },
	tb: { group: 'data', factorToBase: 1e12, display: 'TB' },
	pb: { group: 'data', factorToBase: 1e15, display: 'PB' },
	kib: { group: 'data', factorToBase: 1024, display: 'KiB' },
	mib: { group: 'data', factorToBase: 1024 ** 2, display: 'MiB' },
	gib: { group: 'data', factorToBase: 1024 ** 3, display: 'GiB' },
	tib: { group: 'data', factorToBase: 1024 ** 4, display: 'TiB' },
	kbit: { group: 'data', factorToBase: 125, display: 'kbit' },
	mbit: { group: 'data', factorToBase: 125_000, display: 'Mbit' },
	gbit: { group: 'data', factorToBase: 125_000_000, display: 'Gbit' },
	// Volume (base: liter)
	ml: { group: 'volume', factorToBase: 0.001, display: 'mL' },
	l: { group: 'volume', factorToBase: 1, display: 'L' },
	liter: { group: 'volume', factorToBase: 1, display: 'L' },
	liters: { group: 'volume', factorToBase: 1, display: 'L' },
	tsp: { group: 'volume', factorToBase: 0.00492892, display: 'tsp' },
	tbsp: { group: 'volume', factorToBase: 0.0147868, display: 'tbsp' },
	floz: { group: 'volume', factorToBase: 0.0295735, display: 'fl oz' },
	cup: { group: 'volume', factorToBase: 0.236588, display: 'cup' },
	cups: { group: 'volume', factorToBase: 0.236588, display: 'cups' },
	pt: { group: 'volume', factorToBase: 0.473176, display: 'pt' },
	qt: { group: 'volume', factorToBase: 0.946353, display: 'qt' },
	gal: { group: 'volume', factorToBase: 3.785411784, display: 'gal' },
	// Speed (base: m/s)
	'm/s': { group: 'speed', factorToBase: 1, display: 'm/s' },
	mps: { group: 'speed', factorToBase: 1, display: 'm/s' },
	'km/h': { group: 'speed', factorToBase: 1 / 3.6, display: 'km/h' },
	kmh: { group: 'speed', factorToBase: 1 / 3.6, display: 'km/h' },
	kph: { group: 'speed', factorToBase: 1 / 3.6, display: 'km/h' },
	mph: { group: 'speed', factorToBase: 0.44704, display: 'mph' },
	kn: { group: 'speed', factorToBase: 0.514444, display: 'kn' },
	knot: { group: 'speed', factorToBase: 0.514444, display: 'kn' },
	knots: { group: 'speed', factorToBase: 0.514444, display: 'kn' },
	// Time (base: second)
	ms: { group: 'time', factorToBase: 0.001, display: 'ms' },
	s: { group: 'time', factorToBase: 1, display: 's' },
	sec: { group: 'time', factorToBase: 1, display: 's' },
	secs: { group: 'time', factorToBase: 1, display: 's' },
	min: { group: 'time', factorToBase: 60, display: 'min' },
	mins: { group: 'time', factorToBase: 60, display: 'min' },
	h: { group: 'time', factorToBase: 3600, display: 'h' },
	hr: { group: 'time', factorToBase: 3600, display: 'h' },
	hrs: { group: 'time', factorToBase: 3600, display: 'h' },
	hour: { group: 'time', factorToBase: 3600, display: 'h' },
	hours: { group: 'time', factorToBase: 3600, display: 'h' },
	d: { group: 'time', factorToBase: 86400, display: 'd' },
	day: { group: 'time', factorToBase: 86400, display: 'days' },
	days: { group: 'time', factorToBase: 86400, display: 'days' },
	wk: { group: 'time', factorToBase: 604800, display: 'wk' },
	week: { group: 'time', factorToBase: 604800, display: 'weeks' },
	weeks: { group: 'time', factorToBase: 604800, display: 'weeks' },
	// Area (base: m²)
	mm2: { group: 'area', factorToBase: 1e-6, display: 'mm²' },
	cm2: { group: 'area', factorToBase: 1e-4, display: 'cm²' },
	m2: { group: 'area', factorToBase: 1, display: 'm²' },
	sqm: { group: 'area', factorToBase: 1, display: 'm²' },
	km2: { group: 'area', factorToBase: 1e6, display: 'km²' },
	ha: { group: 'area', factorToBase: 1e4, display: 'ha' },
	ft2: { group: 'area', factorToBase: 0.09290304, display: 'ft²' },
	sqft: { group: 'area', factorToBase: 0.09290304, display: 'ft²' },
	ac: { group: 'area', factorToBase: 4046.8564224, display: 'acres' },
	acre: { group: 'area', factorToBase: 4046.8564224, display: 'acres' },
	acres: { group: 'area', factorToBase: 4046.8564224, display: 'acres' },
	// CSS / Typography (base: px, 1rem = 16px)
	px: { group: 'css', factorToBase: 1, display: 'px' },
	rem: { group: 'css', factorToBase: 16, display: 'rem' },
	em: { group: 'css', factorToBase: 16, display: 'em' }
};

function normalizeTempUnit(u: string): 'c' | 'f' | 'k' | null {
	const k = u.toLowerCase().replace(/^°/, '');
	if (k === 'c' || k === 'celsius' || k === 'degc') return 'c';
	if (k === 'f' || k === 'fahrenheit' || k === 'degf') return 'f';
	if (k === 'k' || k === 'kelvin') return 'k';
	return null;
}

function formatNumberClean(n: number): string {
	if (!Number.isFinite(n)) return '';
	if (Number.isInteger(n) && Math.abs(n) < 1e15) return String(n);
	const rounded = Number(n.toPrecision(10));
	return String(rounded);
}

export interface CalcEvaluation {
	result: string;
	expression: string;
}

/**
 * Pure safe math & unit conversion evaluator (ZERO `eval()`!).
 */
export function evaluateMathOrUnit(rawInput: string): CalcEvaluation | null {
	let q = rawInput.trim();
	if (!q) return null;
	if (q.startsWith('=')) q = q.slice(1).trim();
	if (!q) return null;

	// 1. Percentage phrases: "50% of 240", "200 + 15%", "200 - 20%"
	const pctOfMatch = q.match(/^([+-]?\d+(?:\.\d+)?)\s*%\s+of\s+(.+)$/i);
	if (pctOfMatch) {
		const pct = Number(pctOfMatch[1]);
		const baseVal = Number.isFinite(Number(pctOfMatch[2]))
			? Number(pctOfMatch[2])
			: evaluatePureMath(pctOfMatch[2]);
		if (Number.isFinite(pct) && baseVal !== null && Number.isFinite(baseVal)) {
			const res = (pct / 100) * baseVal;
			return { result: formatNumberClean(res), expression: `${pct}% of ${formatNumberClean(baseVal)}` };
		}
	}

	const pctDeltaMatch = q.match(/^([+-]?\d+(?:\.\d+)?)\s*([+-])\s*(\d+(?:\.\d+)?)\s*%$/);
	if (pctDeltaMatch) {
		const base = Number(pctDeltaMatch[1]);
		const op = pctDeltaMatch[2];
		const pct = Number(pctDeltaMatch[3]);
		if (Number.isFinite(base) && Number.isFinite(pct)) {
			const res = op === '+' ? base * (1 + pct / 100) : base * (1 - pct / 100);
			return { result: formatNumberClean(res), expression: q };
		}
	}

	// 2. Radix conversions: "255 to hex", "0xff to bin", "42 in oct"
	const radixMatch = q.match(/^((?:0[xbo][0-9a-f_]+)|\d+)\s+(?:to|in)\s+(hex|bin|oct|dec)$/i);
	if (radixMatch) {
		const rawNum = radixMatch[1].replace(/_/g, '');
		let val: number;
		if (/^0x/i.test(rawNum)) val = Number.parseInt(rawNum.slice(2), 16);
		else if (/^0b/i.test(rawNum)) val = Number.parseInt(rawNum.slice(2), 2);
		else if (/^0o/i.test(rawNum)) val = Number.parseInt(rawNum.slice(2), 8);
		else val = Number.parseInt(rawNum, 10);

		if (Number.isSafeInteger(val)) {
			const target = radixMatch[2].toLowerCase();
			const formatted =
				target === 'hex'
					? `0x${val.toString(16).toUpperCase()}`
					: target === 'bin'
						? `0b${val.toString(2)}`
						: target === 'oct'
							? `0o${val.toString(8)}`
							: String(val);
			return { result: formatted, expression: `${rawNum} → ${target}` };
		}
	}

	// 2b. Unix epoch / timestamp conversions: "unix now", "epoch", "1733100000 to date", "epoch 1733100000"
	const lowerQ = q.toLowerCase();
	if (lowerQ === 'unix' || lowerQ === 'epoch' || lowerQ === 'unix now' || lowerQ === 'timestamp') {
		const nowSec = Math.floor(Date.now() / 1000);
		return {
			result: String(nowSec),
			expression: `Unix epoch (${new Date(nowSec * 1000).toISOString()})`
		};
	}
	const epochToDate =
		q.match(/^(\d{10}|\d{13})\s+(?:to|in|->|=>)\s+(?:date|iso|utc|time)$/i) ??
		q.match(/^(?:epoch|unix|ts)\s+(\d{10}|\d{13})$/i);
	if (epochToDate) {
		const rawTs = Number(epochToDate[1]);
		const ms = epochToDate[1].length === 13 ? rawTs : rawTs * 1000;
		const dt = new Date(ms);
		if (Number.isFinite(dt.getTime())) {
			const iso = dt.toISOString();
			return {
				result: iso,
				expression: `Epoch ${epochToDate[1]} → UTC`
			};
		}
	}

	// 3. Unit conversions: "100 km to mi", "72 f to c", "2.5 gb to mb", "24px to rem"
	const unitMatch = q.match(
		/^([+-]?\d+(?:\.\d+)?)\s*(°?[a-zA-Z][a-zA-Z0-9/]*)\s+(?:to|in|->|=>)\s+(°?[a-zA-Z][a-zA-Z0-9/]*)$/i
	);
	if (unitMatch) {
		const value = Number(unitMatch[1]);
		const fromRaw = unitMatch[2].toLowerCase();
		const toRaw = unitMatch[3].toLowerCase();

		if (Number.isFinite(value)) {
			const tFrom = normalizeTempUnit(fromRaw);
			const tTo = normalizeTempUnit(toRaw);
			if (tFrom && tTo) {
				let c = value;
				if (tFrom === 'f') c = ((value - 32) * 5) / 9;
				else if (tFrom === 'k') c = value - 273.15;

				let out = c;
				let suffix = '°C';
				if (tTo === 'f') {
					out = (c * 9) / 5 + 32;
					suffix = '°F';
				} else if (tTo === 'k') {
					out = c + 273.15;
					suffix = 'K';
				}
				return {
					result: `${formatNumberClean(Math.round(out * 100) / 100)} ${suffix}`,
					expression: `${value} ${tFrom.toUpperCase()} → ${suffix}`
				};
			}

			const uFrom = LINEAR_UNITS[fromRaw];
			const uTo = LINEAR_UNITS[toRaw];
			if (uFrom && uTo && uFrom.group === uTo.group) {
				const converted = (value * uFrom.factorToBase) / uTo.factorToBase;
				return {
					result: `${formatNumberClean(converted)} ${uTo.display}`,
					expression: `${value} ${uFrom.display} → ${uTo.display}`
				};
			}
		}
	}

	// 4. General pure recursive-descent math expression
	const numeric = evaluatePureMath(q);
	if (numeric !== null) {
		return { result: formatNumberClean(numeric), expression: q };
	}
	return null;
}

// =============================================================================
// Curated 200+ Emoji & NerdFont Symbol Catalog
// =============================================================================

interface GlyphEntry {
	glyph: string;
	name: string;
	tags: string;
}

const EMOJI_AND_SYMBOLS: readonly GlyphEntry[] = [
	// Smileys & Emotions
	{ glyph: '😀', name: 'Grinning Face', tags: 'smile happy joy grin' },
	{ glyph: '😃', name: 'Smiling Face Big Eyes', tags: 'happy smile joy' },
	{ glyph: '😄', name: 'Grinning Smiling Eyes', tags: 'happy laugh smile' },
	{ glyph: '😁', name: 'Beaming Face', tags: 'grin smile teeth happy' },
	{ glyph: '😂', name: 'Face with Tears of Joy', tags: 'laugh lol haha funny cry' },
	{ glyph: '🤣', name: 'Rolling on Floor Laughing', tags: 'rofl lol haha funny' },
	{ glyph: '😊', name: 'Smiling Face Blush', tags: 'warm happy blush smile' },
	{ glyph: '😇', name: 'Smiling Face Halo', tags: 'angel innocent good' },
	{ glyph: '🙂', name: 'Slightly Smiling Face', tags: 'smile ok fine' },
	{ glyph: '😉', name: 'Winking Face', tags: 'wink flirt joke' },
	{ glyph: '😌', name: 'Relieved Face', tags: 'calm peace relaxed' },
	{ glyph: '😍', name: 'Heart Eyes', tags: 'love crush adore' },
	{ glyph: '🥰', name: 'Smiling Face with Hearts', tags: 'love warm adore' },
	{ glyph: '😘', name: 'Face Blowing Kiss', tags: 'kiss love' },
	{ glyph: '😋', name: 'Face Savoring Food', tags: 'yum delicious tasty' },
	{ glyph: '😎', name: 'Smiling Face Sunglasses', tags: 'cool shades awesome' },
	{ glyph: '🤩', name: 'Star Struck', tags: 'wow amazing star excited' },
	{ glyph: '🥳', name: 'Partying Face', tags: 'party celebrate birthday' },
	{ glyph: '😏', name: 'Smirking Face', tags: 'smirk smug sly' },
	{ glyph: '🤔', name: 'Thinking Face', tags: 'think hmm wonder question' },
	{ glyph: '🤨', name: 'Raised Eyebrow', tags: 'skeptical doubt hmm' },
	{ glyph: '😐', name: 'Neutral Face', tags: 'meh flat poker' },
	{ glyph: '😑', name: 'Expressionless Face', tags: 'blank deadpan' },
	{ glyph: '😶', name: 'Face Without Mouth', tags: 'silent quiet speechless' },
	{ glyph: '🙄', name: 'Face Rolling Eyes', tags: 'eyeroll annoyed whatever' },
	{ glyph: '😬', name: 'Grimacing Face', tags: 'awkward yikes cringe' },
	{ glyph: '😮', name: 'Face Open Mouth', tags: 'surprised shock wow' },
	{ glyph: '😲', name: 'Astonished Face', tags: 'shocked amazed gasp' },
	{ glyph: '😳', name: 'Flushed Face', tags: 'embarrassed shy blush' },
	{ glyph: '🥺', name: 'Pleading Face', tags: 'please puppy eyes cute' },
	{ glyph: '😢', name: 'Crying Face', tags: 'sad tear cry' },
	{ glyph: '😭', name: 'Loudly Crying Face', tags: 'sob sad cry tears' },
	{ glyph: '😤', name: 'Face with Steam', tags: 'angry triumph huff' },
	{ glyph: '😠', name: 'Angry Face', tags: 'mad angry annoyed' },
	{ glyph: '😡', name: 'Pouting Face', tags: 'rage furious mad' },
	{ glyph: '🤯', name: 'Exploding Head', tags: 'mindblown shock wow' },
	{ glyph: '😱', name: 'Face Screaming in Fear', tags: 'scared omg horror' },
	{ glyph: '🥵', name: 'Hot Face', tags: 'heat sweat warm' },
	{ glyph: '🥶', name: 'Cold Face', tags: 'freeze ice chill' },
	{ glyph: '😴', name: 'Sleeping Face', tags: 'sleep tired zzz nap' },
	{ glyph: '🥱', name: 'Yawning Face', tags: 'tired bored sleepy' },
	{ glyph: '🤒', name: 'Face with Thermometer', tags: 'sick ill fever' },
	{ glyph: '🤕', name: 'Head Bandage', tags: 'hurt injured ouch' },
	{ glyph: '🤢', name: 'Nauseated Face', tags: 'sick gross yuck' },
	{ glyph: '🤧', name: 'Sneezing Face', tags: 'achoo cold tissue' },
	{ glyph: '🫡', name: 'Saluting Face', tags: 'salute respect yes sir' },
	{ glyph: '🫠', name: 'Melting Face', tags: 'melt awkward heat' },
	{ glyph: '🤫', name: 'Shushing Face', tags: 'shh quiet secret' },
	{ glyph: '🤭', name: 'Hand Over Mouth', tags: 'oops giggle' },
	{ glyph: '🤗', name: 'Hugging Face', tags: 'hug warm welcome' },
	{ glyph: '😈', name: 'Smiling Devil', tags: 'evil mischievous horns' },
	{ glyph: '💀', name: 'Skull', tags: 'dead death lmao skeleton' },
	{ glyph: '👻', name: 'Ghost', tags: 'spooky halloween boo' },
	{ glyph: '👽', name: 'Alien', tags: 'ufo space extraterrestrial' },
	{ glyph: '🤖', name: 'Robot', tags: 'bot ai tech cyborg' },
	{ glyph: '💩', name: 'Pile of Poo', tags: 'poop crap' },
	{ glyph: '🤡', name: 'Clown Face', tags: 'clown silly joke' },
	// Hands & Gestures
	{ glyph: '👍', name: 'Thumbs Up', tags: 'yes ok good approve like +1' },
	{ glyph: '👎', name: 'Thumbs Down', tags: 'no bad dislike -1' },
	{ glyph: '👏', name: 'Clapping Hands', tags: 'clap applause bravo congrats' },
	{ glyph: '🙌', name: 'Raising Hands', tags: 'hooray praise celebrate' },
	{ glyph: '🙏', name: 'Folded Hands', tags: 'please thanks pray namaste' },
	{ glyph: '🤝', name: 'Handshake', tags: 'deal agree partner meet' },
	{ glyph: '👋', name: 'Waving Hand', tags: 'hello hi bye wave' },
	{ glyph: '✌️', name: 'Victory Hand', tags: 'peace two v' },
	{ glyph: '🤞', name: 'Crossed Fingers', tags: 'luck hope wish' },
	{ glyph: '👌', name: 'OK Hand', tags: 'ok perfect nice' },
	{ glyph: '🤙', name: 'Call Me Hand', tags: 'shaka chill call' },
	{ glyph: '💪', name: 'Flexed Biceps', tags: 'strong muscle gym power' },
	{ glyph: '✍️', name: 'Writing Hand', tags: 'write note edit sign' },
	{ glyph: '👀', name: 'Eyes', tags: 'look watch see peek' },
	{ glyph: '🧠', name: 'Brain', tags: 'smart think idea mind' },
	{ glyph: '🫶', name: 'Heart Hands', tags: 'love appreciate' },
	{ glyph: '🎉', name: 'Party Popper', tags: 'tada celebrate congrats launch' },
	{ glyph: '🎊', name: 'Confetti Ball', tags: 'celebrate party' },
	{ glyph: '🏆', name: 'Trophy', tags: 'win award champion prize' },
	{ glyph: '🥇', name: '1st Place Medal', tags: 'gold win first' },
	{ glyph: '🎯', name: 'Direct Hit', tags: 'target goal bullseye focus' },
	// Hearts & Status
	{ glyph: '❤️', name: 'Red Heart', tags: 'love like heart' },
	{ glyph: '🧡', name: 'Orange Heart', tags: 'love orange heart' },
	{ glyph: '💛', name: 'Yellow Heart', tags: 'love yellow heart' },
	{ glyph: '💚', name: 'Green Heart', tags: 'love green heart' },
	{ glyph: '💙', name: 'Blue Heart', tags: 'love blue heart' },
	{ glyph: '💜', name: 'Purple Heart', tags: 'love purple heart' },
	{ glyph: '🖤', name: 'Black Heart', tags: 'dark black heart' },
	{ glyph: '🤍', name: 'White Heart', tags: 'pure white heart' },
	{ glyph: '💔', name: 'Broken Heart', tags: 'sad breakup heart' },
	{ glyph: '🔥', name: 'Fire', tags: 'hot lit flame burn trending' },
	{ glyph: '✨', name: 'Sparkles', tags: 'magic shine stars clean new' },
	{ glyph: '⭐', name: 'Star', tags: 'favorite star rating' },
	{ glyph: '🌟', name: 'Glowing Star', tags: 'shine bright star' },
	{ glyph: '⚡', name: 'High Voltage', tags: 'lightning fast zap energy power' },
	{ glyph: '💥', name: 'Collision', tags: 'boom crash bang' },
	{ glyph: '💯', name: 'Hundred Points', tags: '100 perfect score agree' },
	{ glyph: '✅', name: 'Check Mark Button', tags: 'done yes ok pass green check' },
	{ glyph: '❌', name: 'Cross Mark', tags: 'no error fail wrong cancel x' },
	{ glyph: '⚠️', name: 'Warning', tags: 'alert caution danger warn' },
	{ glyph: '🚫', name: 'Prohibited', tags: 'no ban block forbidden' },
	{ glyph: '❓', name: 'Question Mark', tags: 'help what ask' },
	{ glyph: '❗', name: 'Exclamation Mark', tags: 'important alert notice' },
	{ glyph: '💡', name: 'Light Bulb', tags: 'idea tip bright smart' },
	{ glyph: '📌', name: 'Pushpin', tags: 'pin save sticky' },
	{ glyph: '📍', name: 'Round Pushpin', tags: 'location map pin' },
	{ glyph: '🏷️', name: 'Label', tags: 'tag price category' },
	{ glyph: '🔔', name: 'Bell', tags: 'notification alert ring' },
	{ glyph: '🔕', name: 'Bell with Slash', tags: 'mute silent dnd' },
	{ glyph: '🟢', name: 'Green Circle', tags: 'online ok status dot' },
	{ glyph: '🟡', name: 'Yellow Circle', tags: 'away warn status dot' },
	{ glyph: '🔴', name: 'Red Circle', tags: 'busy error record dot' },
	{ glyph: '🔵', name: 'Blue Circle', tags: 'info status dot' },
	// Tech, Dev & Work
	{ glyph: '💻', name: 'Laptop', tags: 'computer dev code pc' },
	{ glyph: '🖥️', name: 'Desktop Computer', tags: 'monitor screen workstation' },
	{ glyph: '⌨️', name: 'Keyboard', tags: 'type input keys' },
	{ glyph: '🖱️', name: 'Computer Mouse', tags: 'click cursor' },
	{ glyph: '📱', name: 'Mobile Phone', tags: 'smartphone cell' },
	{ glyph: '🔋', name: 'Battery', tags: 'power energy charge' },
	{ glyph: '🔌', name: 'Electric Plug', tags: 'power cable adapter' },
	{ glyph: '📡', name: 'Satellite Antenna', tags: 'signal network broadcast' },
	{ glyph: '🌐', name: 'Globe with Meridians', tags: 'web internet world url' },
	{ glyph: '🔒', name: 'Locked', tags: 'security private lock pad' },
	{ glyph: '🔓', name: 'Unlocked', tags: 'open security unlock' },
	{ glyph: '🔑', name: 'Key', tags: 'password auth ssh token' },
	{ glyph: '🛡️', name: 'Shield', tags: 'security protect firewall' },
	{ glyph: '⚙️', name: 'Gear', tags: 'settings config preferences' },
	{ glyph: '🔧', name: 'Wrench', tags: 'tool fix repair' },
	{ glyph: '🔨', name: 'Hammer', tags: 'build tool work' },
	{ glyph: '🛠️', name: 'Hammer and Wrench', tags: 'tools dev build fix' },
	{ glyph: '🧪', name: 'Test Tube', tags: 'experiment test science lab' },
	{ glyph: '🔬', name: 'Microscope', tags: 'inspect debug research' },
	{ glyph: '🐛', name: 'Bug', tags: 'issue defect debug insect' },
	{ glyph: '🚀', name: 'Rocket', tags: 'launch deploy ship fast space' },
	{ glyph: '📦', name: 'Package', tags: 'box release bundle npm' },
	{ glyph: '📁', name: 'File Folder', tags: 'dir directory files' },
	{ glyph: '📂', name: 'Open File Folder', tags: 'dir open files' },
	{ glyph: '📄', name: 'Page Facing Up', tags: 'doc document file' },
	{ glyph: '📝', name: 'Memo', tags: 'note write edit docs' },
	{ glyph: '📋', name: 'Clipboard', tags: 'paste copy list' },
	{ glyph: '📊', name: 'Bar Chart', tags: 'stats analytics graph metrics' },
	{ glyph: '📈', name: 'Chart Increasing', tags: 'growth stonks up metrics' },
	{ glyph: '📉', name: 'Chart Decreasing', tags: 'down drop decline' },
	{ glyph: '📅', name: 'Calendar', tags: 'date schedule meeting event' },
	{ glyph: '⏰', name: 'Alarm Clock', tags: 'time wake timer' },
	{ glyph: '⏱️', name: 'Stopwatch', tags: 'timer speed benchmark' },
	{ glyph: '⏳', name: 'Hourglass', tags: 'wait loading time' },
	{ glyph: '🔍', name: 'Magnifying Glass', tags: 'search find lookup zoom' },
	{ glyph: '🔗', name: 'Link', tags: 'url chain hyper' },
	{ glyph: '📧', name: 'E-Mail', tags: 'mail inbox message' },
	{ glyph: '💬', name: 'Speech Balloon', tags: 'chat message comment' },
	{ glyph: '🗑️', name: 'Wastebasket', tags: 'trash delete remove bin' },
	// Media & Creative
	{ glyph: '🎵', name: 'Musical Note', tags: 'music song audio' },
	{ glyph: '🎶', name: 'Musical Notes', tags: 'music melody song' },
	{ glyph: '🎧', name: 'Headphone', tags: 'audio listen music' },
	{ glyph: '🎤', name: 'Microphone', tags: 'mic voice record podcast' },
	{ glyph: '🔊', name: 'Speaker High Volume', tags: 'sound loud audio' },
	{ glyph: '🔇', name: 'Muted Speaker', tags: 'silent mute audio' },
	{ glyph: '🎬', name: 'Clapper Board', tags: 'movie film video' },
	{ glyph: '📸', name: 'Camera with Flash', tags: 'photo screenshot snap' },
	{ glyph: '🎨', name: 'Artist Palette', tags: 'design color theme paint' },
	{ glyph: '🎮', name: 'Video Game', tags: 'controller gaming play' },
	// Nature, Weather & Food
	{ glyph: '☀️', name: 'Sun', tags: 'sunny day bright weather' },
	{ glyph: '🌤️', name: 'Sun Behind Small Cloud', tags: 'partly cloudy weather' },
	{ glyph: '☁️', name: 'Cloud', tags: 'cloudy weather' },
	{ glyph: '🌧️', name: 'Cloud with Rain', tags: 'rain weather storm' },
	{ glyph: '⛈️', name: 'Cloud with Lightning and Rain', tags: 'thunderstorm weather' },
	{ glyph: '❄️', name: 'Snowflake', tags: 'snow winter cold' },
	{ glyph: '🌙', name: 'Crescent Moon', tags: 'night sleep dark mode' },
	{ glyph: '🌈', name: 'Rainbow', tags: 'color pride weather' },
	{ glyph: '🌍', name: 'Globe Europe-Africa', tags: 'earth world planet' },
	{ glyph: '🌱', name: 'Seedling', tags: 'plant grow green spring' },
	{ glyph: '🌲', name: 'Evergreen Tree', tags: 'forest nature pine' },
	{ glyph: '🌸', name: 'Cherry Blossom', tags: 'flower sakura spring' },
	{ glyph: '🐱', name: 'Cat Face', tags: 'kitty pet animal' },
	{ glyph: '🐶', name: 'Dog Face', tags: 'puppy pet animal' },
	{ glyph: '🦊', name: 'Fox', tags: 'animal firefox' },
	{ glyph: '🐧', name: 'Penguin', tags: 'linux tux animal' },
	{ glyph: '🦀', name: 'Crab', tags: 'rust ferris animal' },
	{ glyph: '🐍', name: 'Snake', tags: 'python animal' },
	{ glyph: '☕', name: 'Hot Beverage', tags: 'coffee tea cafe break' },
	{ glyph: '🍵', name: 'Teacup', tags: 'tea matcha green' },
	{ glyph: '🍕', name: 'Pizza', tags: 'food slice lunch' },
	{ glyph: '🍔', name: 'Hamburger', tags: 'burger food lunch' },
	{ glyph: '🍣', name: 'Sushi', tags: 'food japanese' },
	{ glyph: '🍜', name: 'Steaming Bowl', tags: 'ramen noodles soup' },
	{ glyph: '🍰', name: 'Shortcake', tags: 'cake dessert birthday' },
	{ glyph: '🍎', name: 'Red Apple', tags: 'fruit food' },
	// Arrows, Math & Typography
	{ glyph: '→', name: 'Right Arrow', tags: 'arrow next right' },
	{ glyph: '←', name: 'Left Arrow', tags: 'arrow back left' },
	{ glyph: '↑', name: 'Up Arrow', tags: 'arrow up' },
	{ glyph: '↓', name: 'Down Arrow', tags: 'arrow down' },
	{ glyph: '↔', name: 'Left Right Arrow', tags: 'arrow bidirectional' },
	{ glyph: '⇒', name: 'Double Right Arrow', tags: 'implies arrow fat' },
	{ glyph: '✓', name: 'Check Mark', tags: 'check tick ok' },
	{ glyph: '✗', name: 'Ballot X', tags: 'cross fail x' },
	{ glyph: '•', name: 'Bullet', tags: 'dot list point' },
	{ glyph: '—', name: 'Em Dash', tags: 'dash typography' },
	{ glyph: '…', name: 'Horizontal Ellipsis', tags: 'dots more' },
	{ glyph: '±', name: 'Plus-Minus Sign', tags: 'math approx' },
	{ glyph: '×', name: 'Multiplication Sign', tags: 'math times multiply' },
	{ glyph: '÷', name: 'Division Sign', tags: 'math divide' },
	{ glyph: '≠', name: 'Not Equal To', tags: 'math compare' },
	{ glyph: '≤', name: 'Less-Than or Equal To', tags: 'math compare' },
	{ glyph: '≥', name: 'Greater-Than or Equal To', tags: 'math compare' },
	{ glyph: '≈', name: 'Almost Equal To', tags: 'math approx' },
	{ glyph: '∞', name: 'Infinity', tags: 'math forever loop' },
	{ glyph: '°', name: 'Degree Sign', tags: 'temp angle math' },
	{ glyph: 'µ', name: 'Micro Sign', tags: 'mu unit math' },
	{ glyph: 'λ', name: 'Greek Small Letter Lambda', tags: 'lambda functional math' },
	{ glyph: 'π', name: 'Greek Small Letter Pi', tags: 'pi math circle' },
	{ glyph: '∑', name: 'N-Ary Summation', tags: 'sigma sum math' },
	{ glyph: '⌘', name: 'Command Key', tags: 'cmd super meta key' },
	{ glyph: '⌥', name: 'Option Key', tags: 'alt key' },
	{ glyph: '⇧', name: 'Shift Key', tags: 'shift key' },
	{ glyph: '⏎', name: 'Return Symbol', tags: 'enter newline key' },
	// NerdFont Symbols (nf-dev / nf-fa / nf-md)
	{ glyph: '\uf17c', name: 'NerdFont Linux', tags: 'nf linux tux os' },
	{ glyph: '\uf303', name: 'NerdFont Arch Linux', tags: 'nf arch linux distro' },
	{ glyph: '\uf30a', name: 'NerdFont Fedora', tags: 'nf fedora linux distro' },
	{ glyph: '\uf31b', name: 'NerdFont Ubuntu', tags: 'nf ubuntu linux distro' },
	{ glyph: '\uf313', name: 'NerdFont NixOS', tags: 'nf nix nixos linux' },
	{ glyph: '\ue7a8', name: 'NerdFont Rust', tags: 'nf rust cargo dev' },
	{ glyph: '\ue628', name: 'NerdFont TypeScript', tags: 'nf ts typescript js dev' },
	{ glyph: '\ue73c', name: 'NerdFont Python', tags: 'nf py python dev' },
	{ glyph: '\ue627', name: 'NerdFont Go', tags: 'nf golang go dev' },
	{ glyph: '\ue702', name: 'NerdFont Git', tags: 'nf git branch commit' },
	{ glyph: '\uf408', name: 'NerdFont GitHub', tags: 'nf github repo git' },
	{ glyph: '\uf308', name: 'NerdFont Docker', tags: 'nf docker container' },
	{ glyph: '\ue62b', name: 'NerdFont Neovim', tags: 'nf nvim vim editor' },
	{ glyph: '\uf120', name: 'NerdFont Terminal', tags: 'nf terminal shell bash' },
	{ glyph: '\uf1eb', name: 'NerdFont Wi-Fi', tags: 'nf wifi network wireless' },
	{ glyph: '\uf293', name: 'NerdFont Bluetooth', tags: 'nf bluetooth bt' },
	{ glyph: '\uf240', name: 'NerdFont Battery Full', tags: 'nf battery power' },
	{ glyph: '\uf028', name: 'NerdFont Volume High', tags: 'nf audio speaker volume' },
	{ glyph: '\uf023', name: 'NerdFont Lock', tags: 'nf lock security' },
	{ glyph: '\uf011', name: 'NerdFont Power', tags: 'nf power shutdown' },
	{ glyph: '\uf013', name: 'NerdFont Settings Gear', tags: 'nf gear config settings' },
	{ glyph: '\uf002', name: 'NerdFont Search', tags: 'nf search find' },
	{ glyph: '\uf07c', name: 'NerdFont Folder Open', tags: 'nf folder dir files' },
	{ glyph: '\uf0e7', name: 'NerdFont Bolt', tags: 'nf lightning fast power' }
];

// =============================================================================
// Indexed Desktop App & GNOME SearchProvider2 Types
// =============================================================================

export interface DesktopAppAction {
	readonly id: string;
	readonly label: string;
	activate(): void;
}

export interface LauncherSearchResult extends SearchResult {
	readonly actions?: readonly DesktopAppAction[];
	readonly imagePath?: string;
}

export interface ColorSwatchInfo {
	readonly css: string;
	readonly hex: string;
	readonly rgb: string;
	readonly hsl: string;
	readonly contrastFg: string;
}

function srgbToLinear(c: number): number {
	const v = c / 255;
	return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function formatRgbToHsl(r: number, g: number, b: number): string {
	const rn = r / 255;
	const gn = g / 255;
	const bn = b / 255;
	const max = Math.max(rn, gn, bn);
	const min = Math.min(rn, gn, bn);
	const l = (max + min) / 2;
	let h = 0;
	let s = 0;
	if (max !== min) {
		const d = max - min;
		s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
		if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
		else if (max === gn) h = (bn - rn) / d + 2;
		else h = (rn - gn) / d + 4;
		h /= 6;
	}
	return `hsl(${Math.round(h * 360)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
}

function hslToRgb255(h: number, sPct: number, lPct: number): [number, number, number] {
	const hn = (((h % 360) + 360) % 360) / 360;
	const s = Math.max(0, Math.min(1, sPct / 100));
	const l = Math.max(0, Math.min(1, lPct / 100));
	if (s === 0) {
		const v = Math.round(l * 255);
		return [v, v, v];
	}
	const hue2rgb = (p: number, q: number, t: number) => {
		let tn = t;
		if (tn < 0) tn += 1;
		if (tn > 1) tn -= 1;
		if (tn < 1 / 6) return p + (q - p) * 6 * tn;
		if (tn < 1 / 2) return q;
		if (tn < 2 / 3) return p + (q - p) * (2 / 3 - tn) * 6;
		return p;
	};
	const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
	const p = 2 * l - q;
	return [
		Math.round(hue2rgb(p, q, hn + 1 / 3) * 255),
		Math.round(hue2rgb(p, q, hn) * 255),
		Math.round(hue2rgb(p, q, hn - 1 / 3) * 255)
	];
}

function makeSwatchFromRgb(r: number, g: number, b: number, a?: number, rawCss?: string): ColorSwatchInfo {
	const cr = Math.max(0, Math.min(255, Math.round(r)));
	const cg = Math.max(0, Math.min(255, Math.round(g)));
	const cb = Math.max(0, Math.min(255, Math.round(b)));
	const toHex = (n: number) => n.toString(16).padStart(2, '0');
	const hexBase = `#${toHex(cr)}${toHex(cg)}${toHex(cb)}`.toUpperCase();
	const alphaClean = a !== undefined && Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : undefined;
	const hex =
		alphaClean !== undefined && alphaClean < 0.999
			? `${hexBase}${toHex(Math.round(alphaClean * 255)).toUpperCase()}`
			: hexBase;
	const rgb =
		alphaClean !== undefined && alphaClean < 0.999
			? `rgba(${cr}, ${cg}, ${cb}, ${Number(alphaClean.toFixed(2))})`
			: `rgb(${cr}, ${cg}, ${cb})`;
	const hsl = formatRgbToHsl(cr, cg, cb);
	const lum = 0.2126 * srgbToLinear(cr) + 0.7152 * srgbToLinear(cg) + 0.0722 * srgbToLinear(cb);
	const contrastFg = lum > 0.36 ? '#0b1018' : '#ffffff';
	return { css: rawCss ?? rgb, hex, rgb, hsl, contrastFg };
}

/** Parses hex (`#RGB`, `#RRGGBB`, `#RRGGBBAA`), `rgb(...)`, `hsl(...)`, or `oklch(...)` strings. */
export function parseColorSwatch(raw: string): ColorSwatchInfo | null {
	const trimmed = raw.trim();
	if (!trimmed || trimmed.length > 64 || trimmed.includes('\n')) return null;

	const hexMatch = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(trimmed);
	if (hexMatch) {
		const body = hexMatch[1];
		const expanded =
			body.length <= 4
				? [...body].map((c) => c + c).join('')
				: body;
		const r = Number.parseInt(expanded.slice(0, 2), 16);
		const g = Number.parseInt(expanded.slice(2, 4), 16);
		const b = Number.parseInt(expanded.slice(4, 6), 16);
		const a = expanded.length === 8 ? Number.parseInt(expanded.slice(6, 8), 16) / 255 : undefined;
		return makeSwatchFromRgb(r, g, b, a, trimmed);
	}

	const rgbMatch =
		/^rgba?\(\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)\s*[,\s]\s*([0-9.]+%?)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
			trimmed
		);
	if (rgbMatch) {
		const parseChan = (s: string) =>
			s.endsWith('%') ? (Number.parseFloat(s) / 100) * 255 : Number.parseFloat(s);
		const parseAlpha = (s?: string) =>
			!s ? undefined : s.endsWith('%') ? Number.parseFloat(s) / 100 : Number.parseFloat(s);
		const r = parseChan(rgbMatch[1]);
		const g = parseChan(rgbMatch[2]);
		const b = parseChan(rgbMatch[3]);
		const a = parseAlpha(rgbMatch[4]);
		if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && r <= 255 && g <= 255 && b <= 255) {
			return makeSwatchFromRgb(r, g, b, a, trimmed);
		}
	}

	const hslMatch =
		/^hsla?\(\s*([+-]?[0-9.]+)(?:deg)?\s*[,\s]\s*([0-9.]+)%\s*[,\s]\s*([0-9.]+)%(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i.exec(
			trimmed
		);
	if (hslMatch) {
		const h = Number.parseFloat(hslMatch[1]);
		const s = Number.parseFloat(hslMatch[2]);
		const l = Number.parseFloat(hslMatch[3]);
		const a = hslMatch[4]
			? hslMatch[4].endsWith('%')
				? Number.parseFloat(hslMatch[4]) / 100
				: Number.parseFloat(hslMatch[4])
			: undefined;
		if (Number.isFinite(h) && Number.isFinite(s) && Number.isFinite(l)) {
			const [r, g, b] = hslToRgb255(h, s, l);
			return makeSwatchFromRgb(r, g, b, a, trimmed);
		}
	}

	const oklchMatch = /^oklch\(\s*([0-9.]+%?)\s+([0-9.]+)\s+([0-9.]+)(?:\s*\/\s*([0-9.]+%?))?\s*\)$/i.exec(trimmed);
	if (oklchMatch) {
		const rawL = oklchMatch[1];
		const lVal = rawL.endsWith('%') ? Number.parseFloat(rawL) / 100 : Number.parseFloat(rawL);
		if (Number.isFinite(lVal)) {
			return {
				css: trimmed,
				hex: trimmed,
				rgb: trimmed,
				hsl: trimmed,
				contrastFg: lVal > 0.68 ? '#0b1018' : '#ffffff'
			};
		}
	}

	return null;
}

export function formatFileSize(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
	if (bytes < 1024) return `${Math.round(bytes)} B`;
	if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
	if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
	return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function formatRelativeTime(tsMs: number): string {
	if (!Number.isFinite(tsMs) || tsMs <= 0) return '';
	const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
	if (diffSec < 60) return 'Just now';
	if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`;
	if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h ago`;
	if (diffSec < 30 * 86400) return `${Math.floor(diffSec / 86400)}d ago`;
	try {
		return new Date(tsMs).toISOString().slice(0, 10);
	} catch {
		return '';
	}
}

function makeSafeCodeFence(text: string, lang = ''): string {
	let maxRun = 2;
	let curRun = 0;
	for (let i = 0; i < text.length; i++) {
		if (text[i] === '`') {
			curRun++;
			if (curRun > maxRun) maxRun = curRun;
		} else {
			curRun = 0;
		}
	}
	const fence = '`'.repeat(maxRun + 1);
	return `${fence}${lang}\n${text}\n${fence}`;
}

const IMAGE_FILE_RE = /\.(?:png|jpe?g|webp|gif|svg|bmp|ico|avif)$/i;
const TEXT_FILE_RE =
	/\.(?:txt|md|markdown|json|jsonc|kdl|ts|tsx|js|jsx|mjs|cjs|svelte|py|rs|go|c|h|cpp|hpp|css|scss|html|xml|sh|bash|zsh|fish|toml|yaml|yml|ini|conf|service|desktop|env|log|sql)$/i;

const FILE_TYPE_NAMES: Record<string, string> = {
	ts: 'TypeScript',
	tsx: 'TypeScript JSX',
	js: 'JavaScript',
	mjs: 'ES Module',
	svelte: 'Svelte Component',
	json: 'JSON',
	jsonc: 'JSONC',
	md: 'Markdown',
	py: 'Python',
	rs: 'Rust',
	go: 'Go',
	c: 'C Source',
	h: 'C Header',
	css: 'Stylesheet',
	html: 'HTML',
	sh: 'Shell Script',
	kdl: 'KDL Config',
	toml: 'TOML Config',
	yaml: 'YAML',
	yml: 'YAML',
	txt: 'Plain Text',
	pdf: 'PDF Document',
	png: 'PNG Image',
	jpg: 'JPEG Image',
	jpeg: 'JPEG Image',
	webp: 'WebP Image',
	svg: 'SVG Image',
	gif: 'GIF Image'
};

function detectFileTypeLabel(name: string, kind: 'file' | 'directory' | 'symlink' | 'other'): string {
	if (kind === 'directory') return 'Folder';
	if (kind === 'symlink') return 'Symbolic Link';
	const dot = name.lastIndexOf('.');
	if (dot > 0 && dot < name.length - 1) {
		const ext = name.slice(dot + 1).toLowerCase();
		if (ext in FILE_TYPE_NAMES) return `${FILE_TYPE_NAMES[ext]} (.${ext})`;
		return `${ext.toUpperCase()} File`;
	}
	return 'File';
}

const TERMINAL_EMULATOR_IDS = new Set([
	'foot',
	'footclient',
	'kitty',
	'ghostty',
	'alacritty',
	'wezterm',
	'xterm',
	'konsole',
	'gnome-terminal',
	'kgx',
	'tilix',
	'terminator',
	'st',
	'urxvt'
]);

const TERMINAL_FRIENDLY_CATEGORIES = new Set([
	'ConsoleOnly',
	'Development',
	'IDE',
	'Debugger',
	'RevisionControl',
	'System',
	'Monitor',
	'PackageManager',
	'Utility'
]);

const TERMINAL_CANDIDATES = ['foot', 'ghostty', 'kitty', 'wezterm', 'alacritty', 'xterm'];

interface IndexedDesktopApp {
	id: string;
	name: string;
	description: string;
	executable: string;
	keywords: string;
	categories: readonly string[];
	terminal: boolean;
	iconName?: string;
	desktopActions: readonly { id: string; label: string }[];
}

function shouldOfferLaunchInTerminal(app: IndexedDesktopApp): boolean {
	if (!app.executable) return false;
	const execParts = parseCommandArgv(app.executable);
	const execBase = (execParts[0]?.split('/').pop() ?? '').toLowerCase();
	const idBase = app.id.replace(/\.desktop$/i, '').split('.').pop()?.toLowerCase() ?? '';
	if (TERMINAL_EMULATOR_IDS.has(execBase) || TERMINAL_EMULATOR_IDS.has(idBase)) {
		return false;
	}
	if (app.terminal) return true;
	if (app.categories.some((c) => TERMINAL_FRIENDLY_CATEGORIES.has(c))) return true;
	return /\b(?:cli|tui|terminal|console|shell)\b/i.test(app.keywords);
}

function buildTerminalLaunchArgv(executable: string): string[] | null {
	const rawArgv = parseCommandArgv(executable).filter((tok) => !/^%[uUfFick]$/.test(tok));
	if (rawArgv.length === 0) return null;

	const envTerm = (env.get('TERMINAL') ?? '').trim();
	const candidates = envTerm ? [envTerm, ...TERMINAL_CANDIDATES] : TERMINAL_CANDIDATES;
	for (const term of candidates) {
		const bin = which(term);
		if (!bin) continue;
		const base = term.split('/').pop() ?? term;
		if (base === 'wezterm') return [bin, 'start', '--', ...rawArgv];
		if (base === 'kitty') return [bin, '--', ...rawArgv];
		return [bin, '-e', ...rawArgv];
	}
	return null;
}

interface PersistedLauncherFrecency {
	counts: Record<string, number>;
	lastUsed?: Record<string, number>;
}

interface GnomeSearchManifest {
	desktopId: string;
	busName: string;
	objectPath: string;
	defaultDisabled: boolean;
}

function parseSimpleIni(content: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const line of content.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';') || trimmed.startsWith('[')) {
			continue;
		}
		const eq = trimmed.indexOf('=');
		if (eq > 0) {
			out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
		}
	}
	return out;
}

function listIniFilesInDir(dirPath: string): string[] {
	try {
		if (!existsSync(dirPath)) return [];
		return listDirSync(dirPath)
			.filter((entry) => entry.name.endsWith('.ini'))
			.map((entry) => entry.path);
	} catch {
		return [];
	}
}

async function callSessionDbusCancellable<T = any>(
	busName: string,
	objectPath: string,
	iface: string,
	method: string,
	codecs: readonly DbusCodec<any>[],
	args: readonly unknown[],
	signal: AbortSignal | null,
	timeoutMs = GNOME_SEARCH_TIMEOUT_MS
): Promise<T | null> {
	if (!hasDbusBus('session')) return null;
	try {
		const timeoutSignal = AbortSignal.timeout(timeoutMs);
		const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
		const res = await call(
			{ bus: 'session', name: busName, path: objectPath, iface },
			method,
			args,
			codecs,
			combinedSignal
		);
		return (res ?? null) as T | null;
	} catch {
		return null;
	}
}

// =============================================================================
// Unified Launcher Backend Implementation
// =============================================================================

class UnifiedLauncher implements LauncherService {
	readonly id = 'unified';
	readonly apiVersion = 1 as const;

	#ctx: ModuleContext<any>;
	#started = false;
	#initialized = false;
	#deferredInitTimer: ReturnType<typeof setTimeout> | null = null;
	#eventUnsubs: Unsubscribe[] = [];
	#providers = new Map<string, SearchProvider>();
	#builtinUnsubscribes: Unsubscribe[] = [];

	#apps: IndexedDesktopApp[] = [];
	#appsSyncedToWorker = false;
	#usageCounts = new Map<string, number>();
	#usageLastUsed = new Map<string, number>();
	#frecencyStore: ReturnType<typeof createShellStore<PersistedLauncherFrecency>> | null = null;
	#appWatchUnsub: Unsubscribe | null = null;
	#reindexTimer: ReturnType<typeof setTimeout> | null = null;

	#gnomeProviders: GnomeSearchManifest[] = [];
	#enableGnomeSearch: boolean;
	#externalCmd: string | null;

	// Per-keystroke cancellation tracking
	#querySeq = 0;
	#activeAbort: AbortController | null = null;

	constructor(ctx: ModuleContext<any>) {
		this.#ctx = ctx;
		this.#enableGnomeSearch = true;
		this.#externalCmd = null;
		this.#applyLiveConfig();
	}

	/** Re-reads `gnomeSearch` / `externalCommand` from the live module config (settings UI + `config.kdl`). */
	#applyLiveConfig(): void {
		const cfg = (this.#ctx.config ?? {}) as Record<string, unknown>;
		this.#enableGnomeSearch = cfg.gnomeSearch !== false && cfg['gnome-search'] !== false;
		const rawExt = cfg.externalCommand ?? cfg.external ?? cfg.command;
		const extRaw = Array.isArray(rawExt)
			? rawExt.map(String).join(' ').trim()
			: String(rawExt ?? '').trim();
		this.#externalCmd = extRaw || null;
		if (this.#initialized && this.#enableGnomeSearch && this.#gnomeProviders.length === 0) {
			this.#discoverGnomeSearchProviders();
		}
	}

	#ensureInitialized(): void {
		if (!this.#started || this.#initialized) return;
		this.#initialized = true;
		if (this.#deferredInitTimer !== null) {
			clearTimeout(this.#deferredInitTimer);
			this.#deferredInitTimer = null;
		}

		this.#loadFrecency();
		this.#reindexApps();
		this.#watchApplicationDirs();

		if (this.#enableGnomeSearch) {
			this.#discoverGnomeSearchProviders();
		}

		this.#registerBuiltinProviders();
	}

	async start(): Promise<void> {
		if (this.#started) return;
		this.#started = true;

		if (typeof this.#ctx.on === 'function') {
			this.#eventUnsubs.push(
				this.#ctx.on('launcher:open', () => {
					this.#ensureInitialized();
				}),
				this.#ctx.on('launcher:omnibox', () => {
					this.#ensureInitialized();
				}),
				this.#ctx.on('launcher:toggle', () => {
					this.#ensureInitialized();
				}),
				this.#ctx.on('launcher:state', (payload: unknown) => {
					if (payload && typeof payload === 'object' && (payload as { open?: unknown }).open === true) {
						this.#ensureInitialized();
					}
				}),
				this.#ctx.on('host:setting-changed', (ev) => {
					if (ev.moduleId === 'launcher') this.#applyLiveConfig();
				}),
				this.#ctx.on('host:config-applied', () => {
					this.#applyLiveConfig();
				}),
				this.#ctx.on('worker:ready', () => {
					this.#appsSyncedToWorker = false;
					this.#syncAppsToWorker();
				})
			);
		}

		// Defer heavy desktop app indexing & GNOME SearchProvider discovery past shell startup
		this.#deferredInitTimer = setTimeout(() => {
			this.#deferredInitTimer = null;
			this.#ensureInitialized();
		}, 4_000);
	}

	stop(): void {
		if (!this.#started) return;
		this.#started = false;
		this.#initialized = false;

		if (this.#deferredInitTimer !== null) {
			clearTimeout(this.#deferredInitTimer);
			this.#deferredInitTimer = null;
		}

		for (const unsub of this.#eventUnsubs) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#eventUnsubs = [];

		this.#querySeq++;
		if (this.#activeAbort) {
			try {
				this.#activeAbort.abort();
			} catch {
				// ignore
			}
			this.#activeAbort = null;
		}

		if (this.#reindexTimer !== null) {
			clearTimeout(this.#reindexTimer);
			this.#reindexTimer = null;
		}

		if (this.#appWatchUnsub) {
			try {
				this.#appWatchUnsub();
			} catch {
				// ignore
			}
			this.#appWatchUnsub = null;
		}

		for (const unsub of this.#builtinUnsubscribes) {
			try {
				unsub();
			} catch {
				// ignore
			}
		}
		this.#builtinUnsubscribes = [];
		this.#providers.clear();
		this.#apps = [];
		this.#appsSyncedToWorker = false;
		this.#gnomeProviders = [];
		if (this.#frecencyStore) {
			try {
				this.#frecencyStore.destroy();
			} catch {
				// ignore
			}
			this.#frecencyStore = null;
		}
	}

	#loadFrecency(): void {
		try {
			this.#frecencyStore = createShellStore<PersistedLauncherFrecency>(
				'launcher_frecency.json',
				{ counts: {}, lastUsed: {} },
				{ debounceMs: 80 }
			);
			const rawStore = this.#frecencyStore as unknown as {
				current?: PersistedLauncherFrecency;
				load?: () => PersistedLauncherFrecency;
			};
			const data = rawStore.current ?? rawStore.load?.();
			const savedCounts = data?.counts;
			if (savedCounts && typeof savedCounts === 'object') {
				for (const [id, rawCount] of Object.entries(savedCounts)) {
					const n = Number(rawCount);
					if (id && Number.isFinite(n) && n > 0) {
						this.#usageCounts.set(id, Math.round(n));
					}
				}
			}
			const savedLast = data?.lastUsed;
			if (savedLast && typeof savedLast === 'object') {
				for (const [id, rawTs] of Object.entries(savedLast)) {
					const ts = Number(rawTs);
					if (id && Number.isFinite(ts) && ts > 0) {
						this.#usageLastUsed.set(id, Math.round(ts));
					}
				}
			}
		} catch {
			this.#frecencyStore = null;
		}
	}

	#getFrecencyBoost(id: string): number {
		const count = this.#usageCounts.get(id) ?? 0;
		if (count <= 0) return 0;
		const freqScore = Math.min(100, Math.round(Math.log2(1 + count) * 28));
		const ts = this.#usageLastUsed.get(id) ?? 0;
		const ageMs = ts > 0 ? Math.max(0, Date.now() - ts) : Number.POSITIVE_INFINITY;
		const recencyBonus =
			ageMs < 3_600_000
				? 75
				: ageMs < 86_400_000
					? 48
					: ageMs < 7 * 86_400_000
						? 24
						: ageMs < 30 * 86_400_000
							? 10
							: 0;
		return freqScore + recencyBonus;
	}

	recordUsage(itemId: string): void {
		const key = String(itemId ?? '').trim();
		if (!key || key.startsWith('calc:') || key.startsWith('clip:') || key.startsWith('win:')) return;
		const normKey = key.startsWith('app:') ? key.slice(4) : key;
		this.#usageCounts.set(normKey, (this.#usageCounts.get(normKey) ?? 0) + 1);
		this.#usageLastUsed.set(normKey, Date.now());
		if (!this.#frecencyStore) return;
		try {
			const entries = [...this.#usageCounts.keys()]
				.map((k) => [k, this.#getFrecencyBoost(k)] as const)
				.sort((a, b) => b[1] - a[1])
				.slice(0, 256);
			const counts: Record<string, number> = {};
			const lastUsed: Record<string, number> = {};
			for (const [k] of entries) {
				const c = this.#usageCounts.get(k);
				if (c !== undefined) counts[k] = c;
				const t = this.#usageLastUsed.get(k);
				if (t !== undefined) lastUsed[k] = t;
			}
			const rawStore = this.#frecencyStore as unknown as {
				set?: (v: PersistedLauncherFrecency) => void;
				save?: (v: PersistedLauncherFrecency) => void;
			};
			if (typeof rawStore.set === 'function') {
				rawStore.set({ counts, lastUsed });
			} else {
				rawStore.save?.({ counts, lastUsed });
			}
		} catch {
			// ignore persistence error
		}
	}

	registerProvider(provider: SearchProvider): Unsubscribe {
		this.#providers.set(provider.id, provider);
		let active = true;
		return () => {
			if (!active) return;
			active = false;
			if (this.#providers.get(provider.id) === provider) {
				this.#providers.delete(provider.id);
			}
		};
	}

	/** Optional helper to open the configured external launcher (`vicinae` / `fuzzel`). */
	async openExternal(): Promise<boolean> {
		if (!this.#externalCmd) return false;
		const parts = parseCommandArgv(this.#externalCmd);
		if (parts.length === 0) return false;
		const bin = which(parts[0]);
		if (!bin) return false;
		const argv = [bin, ...parts.slice(1)];
		if (spawnInAppScope('external-launcher', argv)) {
			return true;
		}
		try {
			const res = await exec(argv);
			return res.ok;
		} catch {
			return false;
		}
	}

	#reindexApps(): void {
		try {
			const all = apps.list();
			const indexed: IndexedDesktopApp[] = [];
			const seen = new Set<string>();

			for (const info of all) {
				try {
					const id = info.id.trim();
					const name = info.name.trim();
					if (!name) continue;
					const key = id || name.toLowerCase();
					if (seen.has(key)) continue;
					seen.add(key);

					const description = info.description.trim();
					const executable = String(info.executable ?? '').trim();
					const keywords = info.keywords.join(' ');
					const categories = Array.isArray(info.categories) ? info.categories : [];
					const terminal = Boolean(info.terminal);
					const iconName = info.icon?.trim() || undefined;
					const desktopActions = (info.actions ?? []).map((act) => ({
						id: act.id,
						label: act.name
					}));

					indexed.push({
						id: key,
						name,
						description,
						executable,
						keywords,
						categories,
						terminal,
						iconName,
						desktopActions
					});
				} catch {
					// skip broken desktop entry
				}
			}
			indexed.sort((a, b) => a.name.localeCompare(b.name));
			this.#apps = indexed;
			this.#syncAppsToWorker();
		} catch {
			this.#apps = [];
			this.#appsSyncedToWorker = false;
		}
	}

	#syncAppsToWorker(): void {
		const bridge = this.#ctx.worker;
		if (!bridge?.running || this.#apps.length === 0) return;
		const slim = this.#apps.map((a) => ({
			id: a.id,
			name: a.name,
			...(a.executable ? { executable: a.executable } : {}),
			...(a.keywords ? { keywords: a.keywords } : {}),
			...(a.description ? { description: a.description } : {})
		}));
		void bridge
			.call('launcher', 'setAppCatalog', slim)
			.then(() => {
				if (this.#started) this.#appsSyncedToWorker = true;
			})
			.catch(() => {
				this.#appsSyncedToWorker = false;
			});
	}

	#watchApplicationDirs(): void {
		this.#appWatchUnsub?.();
		this.#appWatchUnsub = apps.watchInstalled(() => {
			if (!this.#started) return;
			if (this.#reindexTimer !== null) clearTimeout(this.#reindexTimer);
			this.#reindexTimer = setTimeout(() => {
				this.#reindexTimer = null;
				if (this.#started) this.#reindexApps();
			}, 400);
		});
	}

	#discoverGnomeSearchProviders(): void {
		const dirs = [
			'/usr/share/gnome-shell/search-providers',
			paths.data('gnome-shell', 'search-providers')
		];

		const manifests: GnomeSearchManifest[] = [];
		const seenBus = new Set<string>();

		for (const dir of dirs) {
			for (const filePath of listIniFilesInDir(dir)) {
				let raw: string;
				try {
					raw = readTextSync(filePath);
				} catch {
					continue;
				}
				if (!raw) continue;
				const kv = parseSimpleIni(raw);
				const busName = kv.BusName ?? '';
				const objectPath = kv.ObjectPath ?? '';
				const desktopId = kv.DesktopId ?? '';
				const version = Number(kv.Version ?? 2);
				const defaultDisabled = kv.DefaultDisabled?.toLowerCase() === 'true';
				if (!busName || !objectPath || version !== 2 || defaultDisabled) continue;
				if (seenBus.has(`${busName}:${objectPath}`)) continue;
				seenBus.add(`${busName}:${objectPath}`);
				manifests.push({ desktopId, busName, objectPath, defaultDisabled });
			}
		}

		this.#gnomeProviders = manifests;
	}

	#registerBuiltinProviders(): void {
		const add = (p: SearchProvider) => {
			this.#builtinUnsubscribes.push(this.registerProvider(p));
		};

		// 1. Desktop Applications
		add({
			id: 'apps',
			name: 'Applications',
			categories: ['app'],
			priority: 90,
			search: (text) => {
				const q = text.trim();
				const buildLegacyActions = (app: IndexedDesktopApp): readonly DesktopAppAction[] | undefined =>
					app.desktopActions.length > 0
						? app.desktopActions.map((act) => ({
								id: act.id,
								label: act.label,
								activate: () => this.#launchAppAction(app, act.id)
							}))
						: undefined;

				const buildAppActionPanel = (app: IndexedDesktopApp): IRActionPanel => {
					const items: IRActionPanel['items'][number][] = [
						{
							kind: 'action',
							id: `app-open:${app.id}`,
							title: 'Launch Application',
							icon: 'Play',
							actionType: 'callback',
							onAction: () => {
								this.#ctx.emit('launcher:close');
								this.#launchApp(app);
							}
						}
					];
					if (shouldOfferLaunchInTerminal(app)) {
						items.push({
							kind: 'action',
							id: `app-term:${app.id}`,
							title: 'Launch in Terminal',
							icon: 'Terminal',
							shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
							actionType: 'callback',
							onAction: () => {
								this.#ctx.emit('launcher:close');
								this.#launchAppInTerminal(app);
							}
						});
					}
					if (app.desktopActions.length > 0) {
						items.push({
							kind: 'section',
							id: `app-sec-acts:${app.id}`,
							title: 'App Actions',
							items: app.desktopActions.map(
								(act): IRAction => ({
									kind: 'action',
									id: `app-act:${app.id}:${act.id}`,
									title: act.label,
									icon: 'ArrowRight',
									actionType: 'callback',
									onAction: () => {
										this.#ctx.emit('launcher:close');
										this.#launchAppAction(app, act.id);
									}
								})
							)
						});
					}
					const copyItems: IRAction[] = [];
					if (app.executable) {
						copyItems.push({
							kind: 'action',
							id: `app-copy-exec:${app.id}`,
							title: 'Copy Executable',
							icon: 'Terminal',
							shortcut: { modifiers: ['ctrl', 'shift'], key: 'e' },
							actionType: 'copyToClipboard',
							content: app.executable
						});
					}
					copyItems.push({
						kind: 'action',
						id: `app-copy-id:${app.id}`,
						title: 'Copy Desktop ID',
						icon: 'CopyClipboard',
						shortcut: { modifiers: ['ctrl', 'shift'], key: 'c' },
						actionType: 'copyToClipboard',
						content: app.id
					});
					items.push({
						kind: 'section',
						id: `app-sec-copy:${app.id}`,
						title: 'Copy',
						items: copyItems
					});
					return { title: app.name, items };
				};

				const toAppResult = (app: IndexedDesktopApp, score: number): LauncherSearchResult => ({
					id: `app:${app.id}`,
					provider: 'apps',
					title: app.name,
					subtitle: app.description || app.executable || undefined,
					copyValue: app.executable || app.id,
					icon: app.iconName,
					score,
					category: 'app',
					accessories: app.terminal ? [{ tag: 'Terminal' }] : [{ text: 'Application' }],
					actions: buildLegacyActions(app),
					actionPanel: buildAppActionPanel(app),
					activate: () => this.#launchApp(app)
				});

				if (!q) {
					const ranked = [...this.#apps].sort(
						(a, b) =>
							this.#getFrecencyBoost(b.id) - this.#getFrecencyBoost(a.id) ||
							a.name.localeCompare(b.name)
					);
					return ranked.slice(0, 16).map((app, i) => toAppResult(app, 500 + this.#getFrecencyBoost(app.id) - i));
				}

				const scoreAppsLocally = (): LauncherSearchResult[] => {
					const localOut: LauncherSearchResult[] = [];
					for (const app of this.#apps) {
						const nameScore = fuzzyScore(q, app.name);
						const execScore = app.executable ? Math.round(fuzzyScore(q, app.executable) * 0.85) : 0;
						const kwScore = app.keywords ? Math.round(fuzzyScore(q, app.keywords) * 0.78) : 0;
						const descScore = app.description ? Math.round(fuzzyScore(q, app.description) * 0.6) : 0;
						const best = Math.max(nameScore, execScore, kwScore, descScore);
						if (best <= 0) continue;
						const boost = Math.min(140, this.#getFrecencyBoost(app.id));
						localOut.push(toAppResult(app, best + boost));
					}
					return localOut;
				};

				if (this.#appsSyncedToWorker && this.#ctx.worker?.running) {
					return (async (): Promise<LauncherSearchResult[]> => {
						try {
							const hits = await this.#ctx.worker!.call<
								Array<{ readonly id: string; readonly score: number }>
							>('launcher', 'searchApps', q, 48);
							if (Array.isArray(hits)) {
								const byId = new Map<string, IndexedDesktopApp>();
								for (const a of this.#apps) byId.set(a.id, a);
								const out: LauncherSearchResult[] = [];
								for (const h of hits) {
									const app = byId.get(h.id);
									if (!app) continue;
									const boost = Math.min(140, this.#getFrecencyBoost(app.id));
									out.push(toAppResult(app, h.score + boost));
								}
								return out;
							}
						} catch {
							this.#appsSyncedToWorker = false;
						}
						return scoreAppsLocally();
					})();
				}

				return scoreAppsLocally();
			}
		});

		// 2. Safe Calculator & Unit Converter (ZERO eval()!)
		add({
			id: 'calc',
			name: 'Calculator',
			categories: ['calc'],
			priority: 100,
			search: (text) => {
				const evalRes = evaluateMathOrUnit(text);
				if (!evalRes) return [];

				const intMatch = /^-?\d+$/.exec(evalRes.result);
				const intVal = intMatch ? Number(evalRes.result) : Number.NaN;
				const isSafeInt = Number.isSafeInteger(intVal);
				const hexVal = isSafeInt ? `0x${(intVal >>> 0).toString(16).toUpperCase()}` : undefined;
				const binVal = isSafeInt && Math.abs(intVal) <= 0xffffffff ? `0b${(intVal >>> 0).toString(2)}` : undefined;

				const metadata: IRMetadataItem[] = [
					{ kind: 'label', title: 'Expression', text: evalRes.expression },
					{
						kind: 'label',
						title: 'Result',
						text: { value: evalRes.result, color: 'green' },
						icon: 'Calculator'
					}
				];
				if (hexVal) {
					metadata.push({ kind: 'label', title: 'Hexadecimal', text: hexVal });
				}
				if (binVal) {
					metadata.push({ kind: 'label', title: 'Binary', text: binVal });
				}
				metadata.push(
					{ kind: 'separator' },
					{ kind: 'label', title: 'Copy', text: 'Enter or Ctrl+C' }
				);

				const panelItems: IRActionPanel['items'][number][] = [
					{
						kind: 'action',
						id: 'calc-copy-result',
						title: 'Copy Result',
						icon: 'CopyClipboard',
						shortcut: { modifiers: ['ctrl'], key: 'c' },
						actionType: 'copyToClipboard',
						content: evalRes.result
					},
					{
						kind: 'action',
						id: 'calc-copy-expr',
						title: 'Copy Expression & Result',
						icon: 'Document',
						shortcut: { modifiers: ['ctrl', 'shift'], key: 'c' },
						actionType: 'copyToClipboard',
						content: `${evalRes.expression} = ${evalRes.result}`
					}
				];

				if (hexVal || binVal) {
					const fmtItems: IRAction[] = [];
					if (hexVal) {
						fmtItems.push({
							kind: 'action',
							id: 'calc-copy-hex',
							title: `Copy Hex (${hexVal})`,
							icon: 'Code',
							actionType: 'copyToClipboard',
							content: hexVal
						});
					}
					if (binVal) {
						fmtItems.push({
							kind: 'action',
							id: 'calc-copy-bin',
							title: `Copy Binary (${binVal})`,
							icon: 'Code',
							actionType: 'copyToClipboard',
							content: binVal
						});
					}
					panelItems.push({
						kind: 'submenu',
						id: 'calc-formats',
						title: 'Other Formats',
						icon: 'Code',
						items: fmtItems
					});
				}

				return [
					{
						id: `calc:${evalRes.result}`,
						provider: 'calc',
						title: evalRes.result,
						subtitle: `${evalRes.expression} — Press Enter to copy`,
						copyValue: evalRes.result,
						icon: 'accessories-calculator',
						irIcon: 'Calculator',
						score: 1200,
						category: 'calc',
						accessories: [{ tag: { value: 'Result', color: 'blue' } }, { text: '↵ Copy' }],
						detail: {
							markdown: `# ${evalRes.result}\n\n> ${evalRes.expression}`,
							metadata
						},
						actionPanel: {
							title: evalRes.result,
							items: panelItems
						},
						activate: () => {
							clipboard.writeText(evalRes.result);
						}
					}
				];
			}
		});

		// 3. Open Windows & Workspaces (via optional 'compositor' provider)
		add({
			id: 'windows',
			name: 'Open Windows',
			categories: ['window'],
			priority: 85,
			search: (text, category) => {
				const comp = this.#ctx.useOptional<CompositorContract>('compositor');
				if (!comp) return [];
				const trimmed = text.trim();
				const wsPrefix = /^(?:ws:|workspace\s+)/i.test(trimmed);
				const winPrefix = /^(?:w|win):/i.test(trimmed);
				const q = wsPrefix
					? trimmed.replace(/^(?:ws:|workspace\s+)/i, '').trim()
					: winPrefix
						? trimmed.replace(/^(?:w|win):/i, '').trim()
						: trimmed;

				const out: LauncherSearchResult[] = [];
				const wsById = new Map((comp.workspaces ?? []).map((ws) => [ws.id, ws]));

				// Direct workspace jump ("ws:2", "ws:dock", "workspace 3")
				if (wsPrefix && Array.isArray(comp.workspaces)) {
					for (const ws of comp.workspaces) {
						const wsTitle = ws.name ? `Workspace ${ws.idx}: ${ws.name}` : `Workspace ${ws.idx}`;
						const hay = `${ws.idx} ${ws.name ?? ''} ${ws.output ?? ''}`;
						const score = !q ? (ws.focused ? 960 : 900 - ws.idx) : fuzzyScore(q, hay);
						if (q && score <= 0) continue;

						const wsMeta: IRMetadataItem[] = [
							{ kind: 'label', title: 'Workspace', text: String(ws.idx), icon: 'AppWindowGrid2x2' }
						];
						if (ws.name) wsMeta.push({ kind: 'label', title: 'Name', text: ws.name });
						if (ws.output) wsMeta.push({ kind: 'label', title: 'Display', text: ws.output, icon: 'Monitor' });
						if (Number.isFinite(ws.windowCount)) {
							wsMeta.push({ kind: 'label', title: 'Windows', text: String(ws.windowCount) });
						}
						wsMeta.push({
							kind: 'tagList',
							title: 'Status',
							tags: [
								ws.focused
									? { text: 'Focused', color: 'green' }
									: ws.active
										? { text: 'Active', color: 'blue' }
										: { text: 'Inactive', color: 'secondary' },
								...(ws.urgent ? [{ text: 'Urgent', color: 'red' as const }] : [])
							]
						});

						out.push({
							id: `ws:${ws.id}`,
							provider: 'windows',
							title: wsTitle,
							subtitle: ws.output
								? `${ws.output}${ws.focused ? ' · Active' : ''}`
								: ws.focused
									? 'Active workspace'
									: 'Switch workspace',
							icon: 'view-grid',
							irIcon: 'AppWindowGrid2x2',
							score: q ? score + 220 : score,
							category: 'window',
							accessories: [
								...(ws.focused ? [{ tag: { value: 'Active', color: 'green' as const } }] : []),
								...(ws.output ? [{ text: ws.output }] : [])
							],
							detail: {
								markdown: `### ${wsTitle}\n\nJump to workspace${ws.output ? ` on **${ws.output}**` : ''}.`,
								metadata: wsMeta
							},
							actionPanel: {
								title: wsTitle,
								items: [
									{
										kind: 'action',
										id: `ws-focus:${ws.id}`,
										title: 'Switch to Workspace',
										icon: 'ArrowRight',
										actionType: 'callback',
										onAction: () => {
											this.#ctx.emit('launcher:close');
											return comp.focusWorkspace(ws.name || ws.idx);
										}
									}
								]
							},
							activate: () => comp.focusWorkspace(ws.name || ws.idx)
						});
					}
					return out;
				}

				if (!Array.isArray(comp.windows) || comp.windows.length === 0) return [];
				for (const win of comp.windows) {
					const label = win.title || win.appId || `Window ${win.id}`;
					let score: number;
					if (!q) {
						if (!winPrefix && category !== 'window') continue;
						score = win.focused ? 780 : 700;
					} else {
						const titleScore = fuzzyScore(q, win.title);
						const appScore = Math.round(fuzzyScore(q, win.appId) * 0.9);
						score = Math.max(titleScore, appScore);
						if (score <= 0) continue;
						score = winPrefix ? score + 160 : Math.round(score * 0.96);
					}
					const ws = win.workspaceId !== null ? wsById.get(win.workspaceId) : undefined;
					const wsTag = ws ? (ws.name ? ws.name : `WS ${ws.idx}`) : undefined;
					const subParts = [win.appId, wsTag, win.output].filter(Boolean);

					const stateTags: Array<{ text: string; color?: string }> = [
						win.focused ? { text: 'Focused', color: 'green' } : { text: 'Background', color: 'secondary' },
						win.floating ? { text: 'Floating', color: 'blue' } : { text: 'Tiled', color: 'secondary' }
					];
					if (win.fullscreen) stateTags.push({ text: 'Fullscreen', color: 'purple' });
					if (win.urgent) stateTags.push({ text: 'Urgent', color: 'red' });

					const winMeta: IRMetadataItem[] = [
						{ kind: 'label', title: 'Application', text: win.appId || 'Unknown', icon: win.appId || 'AppWindow' },
						{ kind: 'label', title: 'Workspace', text: wsTag ?? 'Unassigned', icon: 'AppWindowGrid2x2' },
						{ kind: 'label', title: 'Display', text: win.output ?? 'Default', icon: 'Monitor' },
						{ kind: 'separator' },
						{ kind: 'tagList', title: 'State', tags: stateTags }
					];
					if (win.pid !== undefined) {
						winMeta.push({ kind: 'label', title: 'PID', text: String(win.pid) });
					}

					const winAccessories: LauncherSearchResult['accessories'] = [
						...(win.focused
							? [{ tag: { value: 'Focused', color: 'green' as const } }]
							: win.urgent
								? [{ tag: { value: 'Urgent', color: 'red' as const } }]
								: []),
						...(wsTag ? [{ text: wsTag }] : [])
					];

					out.push({
						id: `win:${win.id}`,
						provider: 'windows',
						title: label,
						subtitle: subParts.length > 0 ? subParts.join(' · ') : undefined,
						copyValue: win.title || win.appId,
						icon: win.iconName || win.appId || 'window',
						score,
						category: 'window',
						accessories: winAccessories.length > 0 ? winAccessories : [{ text: 'Window' }],
						detail: {
							markdown: `### ${label}${win.appId ? `\n\n\`${win.appId}\`` : ''}`,
							metadata: winMeta
						},
						actions: [
							{
								id: `win-float:${win.id}`,
								label: win.floating ? 'Tile Window' : 'Toggle Floating',
								activate: () => comp.toggleWindowFloating(win.id)
							},
							{
								id: `win-fs:${win.id}`,
								label: win.fullscreen ? 'Exit Fullscreen' : 'Toggle Fullscreen',
								activate: () => comp.toggleWindowFullscreen(win.id)
							},
							{
								id: `win-close:${win.id}`,
								label: 'Close Window',
								activate: () => comp.closeWindow(win.id)
							}
						],
						actionPanel: {
							title: label,
							items: [
								{
									kind: 'action',
									id: `win-focus:${win.id}`,
									title: 'Focus Window',
									icon: 'AppWindow',
									actionType: 'callback',
									onAction: () => {
										this.#ctx.emit('launcher:close');
										return comp.focusWindow(win.id);
									}
								},
								{
									kind: 'section',
									id: `win-sec-layout:${win.id}`,
									title: 'Layout',
									items: [
										{
											kind: 'action',
											id: `win-float:${win.id}`,
											title: win.floating ? 'Tile Window' : 'Toggle Floating',
											icon: 'Layers',
											shortcut: { modifiers: ['ctrl'], key: 'f' },
											actionType: 'callback',
											onAction: () => comp.toggleWindowFloating(win.id)
										},
										{
											kind: 'action',
											id: `win-fs:${win.id}`,
											title: win.fullscreen ? 'Exit Fullscreen' : 'Toggle Fullscreen',
											icon: 'Monitor',
											shortcut: { modifiers: ['ctrl', 'shift'], key: 'f' },
											actionType: 'callback',
											onAction: () => comp.toggleWindowFullscreen(win.id)
										}
									]
								},
								{
									kind: 'section',
									id: `win-sec-manage:${win.id}`,
									title: 'Manage',
									items: [
										{
											kind: 'action',
											id: `win-copy:${win.id}`,
											title: 'Copy Window Title',
											icon: 'CopyClipboard',
											shortcut: { modifiers: ['ctrl'], key: 'c' },
											actionType: 'copyToClipboard',
											content: label
										},
										{
											kind: 'action',
											id: `win-close:${win.id}`,
											title: 'Close Window',
											icon: 'XmarkCircle',
											style: 'destructive',
											shortcut: { modifiers: ['ctrl'], key: 'x' },
											actionType: 'callback',
											onAction: () => comp.closeWindow(win.id)
										}
									]
								}
							]
						},
						activate: () => comp.focusWindow(win.id)
					});
				}
				return out;
			}
		});

		// 4. Clipboard History (via optional 'clipboard' provider)
		add({
			id: 'clipboard',
			name: 'Clipboard',
			categories: ['clipboard'],
			priority: 70,
			search: (text, category) => {
				const clip = this.#ctx.useOptional<ClipboardContract>('clipboard');
				if (!clip || !Array.isArray(clip.entries) || clip.entries.length === 0) return [];

				const trimmed = text.trim();
				const explicitPrefix = /^(?:cb|clip):/i.test(trimmed);
				const queryBody = explicitPrefix ? trimmed.replace(/^(?:cb|clip):/i, '').trim() : trimmed;

				if (!explicitPrefix && category !== 'clipboard' && queryBody.length < 2) {
					return [];
				}

				const out: SearchResult[] = [];
				for (let i = 0; i < clip.entries.length; i++) {
					const entry = clip.entries[i];
					const hay = entry.preview || entry.text || entry.mime;
					let score: number;
					if (!queryBody) {
						score = (entry.pinned ? 820 : 700) - i;
					} else {
						const s = fuzzyScore(queryBody, hay);
						if (s <= 0) continue;
						score = explicitPrefix || category === 'clipboard' ? s + 100 : Math.round(s * 0.72);
					}
					const imgPath =
						entry.kind === 'image' && typeof entry.imagePath === 'string' && entry.imagePath.trim()
							? entry.imagePath.trim()
							: undefined;
					const rawText = entry.text ?? entry.preview ?? '';
					const trimmedText = rawText.trim();
					const swatch = entry.kind === 'text' ? parseColorSwatch(trimmedText) : null;
					const isUrl = entry.kind === 'text' && /^https?:\/\/\S+$/i.test(trimmedText);
					const relTime = formatRelativeTime(entry.timestamp);

					let detail: IRListItemDetail;
					if (imgPath) {
						detail = {
							markdown: `![Clipboard Image](${imgPath})`,
							metadata: [
								{ kind: 'label', title: 'Type', text: entry.mime || 'Image', icon: 'Image' },
								{ kind: 'label', title: 'Size', text: formatFileSize(entry.size) },
								...(relTime ? [{ kind: 'label' as const, title: 'Copied', text: relTime, icon: 'Clock' }] : []),
								{
									kind: 'tagList',
									title: 'Status',
									tags: [
										entry.pinned
											? { text: 'Pinned', color: 'yellow', icon: 'Pin' }
											: { text: 'Recent', color: 'secondary' }
									]
								},
								{ kind: 'label', title: 'Path', text: imgPath }
							]
						};
					} else if (swatch) {
						detail = {
							markdown: makeSafeCodeFence(trimmedText),
							metadata: [
								{
									kind: 'label',
									title: 'Color',
									text: { value: swatch.hex, color: swatch.css },
									icon: { source: 'Circle', tintColor: swatch.css }
								},
								{ kind: 'label', title: 'RGB', text: swatch.rgb },
								{ kind: 'label', title: 'HSL', text: swatch.hsl },
								...(relTime ? [{ kind: 'label' as const, title: 'Copied', text: relTime, icon: 'Clock' }] : []),
								{
									kind: 'tagList',
									title: 'Status',
									tags: [
										entry.pinned
											? { text: 'Pinned', color: 'yellow', icon: 'Pin' }
											: { text: 'Recent', color: 'secondary' }
									]
								}
							]
						};
					} else {
						const lineCount = rawText ? rawText.split(/\r?\n/).length : 0;
						const wordCount = trimmedText ? trimmedText.split(/\s+/).length : 0;
						const snippet = rawText.slice(0, 2400);
						const md = isUrl
							? `[${trimmedText}](${trimmedText})\n\n${makeSafeCodeFence(snippet)}`
							: makeSafeCodeFence(snippet);
						const clipMeta: IRMetadataItem[] = [
							{
								kind: 'label',
								title: 'Type',
								text: isUrl ? 'URL' : lineCount > 1 ? 'Multi-line Text' : 'Text',
								icon: isUrl ? 'Globe' : 'Text'
							},
							{ kind: 'label', title: 'Length', text: `${rawText.length} chars · ${wordCount} words` }
						];
						if (lineCount > 1) {
							clipMeta.push({ kind: 'label', title: 'Lines', text: String(lineCount) });
						}
						if (relTime) {
							clipMeta.push({ kind: 'label', title: 'Copied', text: relTime, icon: 'Clock' });
						}
						clipMeta.push({
							kind: 'tagList',
							title: 'Status',
							tags: [
								entry.pinned
									? { text: 'Pinned', color: 'yellow', icon: 'Pin' }
									: { text: 'Recent', color: 'secondary' }
							]
						});
						detail = { markdown: md, metadata: clipMeta };
					}

					const clipPanelItems: IRActionPanel['items'][number][] = [
						{
							kind: 'action',
							id: `clip-copy:${entry.id}`,
							title: 'Copy to Clipboard',
							icon: 'CopyClipboard',
							actionType: 'callback',
							onAction: () => {
								this.#ctx.emit('launcher:close');
								return clip.select(entry.id);
							}
						},
						{
							kind: 'action',
							id: `clip-paste:${entry.id}`,
							title: 'Paste',
							icon: 'Clipboard',
							shortcut: { modifiers: ['ctrl', 'shift'], key: 'v' },
							actionType: 'callback',
							onAction: () => {
								this.#ctx.emit('launcher:close');
								return clip.select(entry.id);
							}
						}
					];
					if (isUrl) {
						clipPanelItems.push({
							kind: 'action',
							id: `clip-open-url:${entry.id}`,
							title: 'Open URL in Browser',
							icon: 'Globe',
							actionType: 'openInBrowser',
							url: trimmedText
						});
					}
					if (swatch) {
						clipPanelItems.push({
							kind: 'submenu',
							id: `clip-color-fmts:${entry.id}`,
							title: 'Copy Color Format',
							icon: 'Brush',
							items: [
								{
									kind: 'action',
									id: `clip-hex:${entry.id}`,
									title: `Copy Hex (${swatch.hex})`,
									icon: 'CopyClipboard',
									actionType: 'copyToClipboard',
									content: swatch.hex
								},
								{
									kind: 'action',
									id: `clip-rgb:${entry.id}`,
									title: `Copy RGB (${swatch.rgb})`,
									icon: 'CopyClipboard',
									actionType: 'copyToClipboard',
									content: swatch.rgb
								},
								{
									kind: 'action',
									id: `clip-hsl:${entry.id}`,
									title: `Copy HSL (${swatch.hsl})`,
									icon: 'CopyClipboard',
									actionType: 'copyToClipboard',
									content: swatch.hsl
								}
							]
						});
					}
					clipPanelItems.push({
						kind: 'section',
						id: `clip-sec-manage:${entry.id}`,
						title: 'Manage',
						items: [
							{
								kind: 'action',
								id: `clip-pin:${entry.id}`,
								title: entry.pinned ? 'Unpin Entry' : 'Pin Entry',
								icon: 'Pin',
								shortcut: { modifiers: ['ctrl', 'shift'], key: 'p' },
								actionType: 'callback',
								onAction: () => clip.togglePin(entry.id)
							},
							{
								kind: 'action',
								id: `clip-rm:${entry.id}`,
								title: 'Delete Entry',
								icon: 'Trash',
								style: 'destructive',
								shortcut: { modifiers: ['ctrl'], key: 'x' },
								actionType: 'callback',
								onAction: () => clip.remove(entry.id)
							}
						]
					});

					const clipAccessories: NonNullable<LauncherSearchResult['accessories']> = [
						...(entry.pinned ? [{ icon: 'Pin', tag: { value: 'Pinned', color: 'yellow' as const } }] : []),
						...(swatch ? [{ tag: { value: swatch.hex, color: swatch.css } }] : []),
						...(entry.timestamp ? [{ date: new Date(entry.timestamp) }] : [])
					];

					const clipItem: LauncherSearchResult = {
						id: `clip:${entry.id}`,
						provider: 'clipboard',
						title: entry.preview || (entry.kind === 'image' ? 'Image' : 'Clipboard Entry'),
						subtitle: entry.pinned ? `Pinned · ${entry.mime}` : entry.mime,
						copyValue: entry.text || entry.preview,
						icon: imgPath ?? (entry.kind === 'image' ? 'image-x-generic' : 'edit-paste'),
						irIcon: swatch
							? { source: 'Circle', tintColor: swatch.css }
							: imgPath ?? (entry.kind === 'image' ? 'Image' : isUrl ? 'Globe' : 'Clipboard'),
						imagePath: imgPath,
						score,
						category: 'clipboard',
						accessories: clipAccessories,
						detail,
						actionPanel: {
							title: entry.kind === 'image' ? 'Clipboard Image' : 'Clipboard Entry',
							items: clipPanelItems
						},
						actions: [
							{
								id: `clip-pin:${entry.id}`,
								label: entry.pinned ? 'Unpin Entry' : 'Pin Entry',
								activate: () => clip.togglePin(entry.id)
							},
							{
								id: `clip-rm:${entry.id}`,
								label: 'Delete Entry',
								activate: () => clip.remove(entry.id)
							}
						],
						activate: () => clip.select(entry.id)
					};
					out.push(clipItem);
				}
				return out.slice(0, explicitPrefix || category === 'clipboard' ? 16 : 6);
			}
		});

		// 5. Files & Path Search (non-blocking fd + directory browser)
		add({
			id: 'files',
			name: 'Files',
			categories: ['file'],
			priority: 68,
			search: async (text, category, signal) => {
				const trimmed = text.trim();
				const explicitPrefix = /^(?:f|file):/i.test(trimmed);
				const isPathQuery = trimmed.startsWith('/') || trimmed.startsWith('~/') || trimmed === '~';
				if (!explicitPrefix && !isPathQuery && category !== 'file') {
					if (trimmed.length < 3) return [];
					if (/^(?:cb|clip|w|win|ws|workspace|:|emoji:|icon:|nf:)/i.test(trimmed)) return [];
					if (evaluateMathOrUnit(trimmed) !== null) return [];
				}

				const home = paths.home();
				const candidates: Array<{ fullPath: string; name: string; kindHint: 'file' | 'directory' | 'symlink' | 'other'; score: number }> = [];

				if (isPathQuery) {
					const expanded =
						trimmed === '~' ? `${home}/` : trimmed.startsWith('~/') ? `${home}/${trimmed.slice(2)}` : trimmed;
					const lastSlash = expanded.lastIndexOf('/');
					const dir = lastSlash <= 0 ? '/' : expanded.slice(0, lastSlash);
					const leaf = expanded.slice(lastSlash + 1);
					try {
						const entries = await listDir(dir);
						if (signal?.aborted) return [];
						for (const ent of entries) {
							if (!leaf && ent.name.startsWith('.')) continue;
							const s = leaf ? fuzzyScore(leaf, ent.name) : ent.kind === 'directory' ? 860 : 820;
							if (leaf && s <= 0) continue;
							candidates.push({
								fullPath: ent.path,
								name: ent.name,
								kindHint: ent.kind,
								score: s + 120
							});
						}
					} catch {
						// ignore missing or unreadable directory
					}
				} else {
					const qBody = explicitPrefix ? trimmed.replace(/^(?:f|file):/i, '').trim() : trimmed;
					if (!qBody) {
						try {
							const entries = await listDir(home);
							if (signal?.aborted) return [];
							for (const ent of entries) {
								if (ent.name.startsWith('.')) continue;
								candidates.push({
									fullPath: ent.path,
									name: ent.name,
									kindHint: ent.kind,
									score: ent.kind === 'directory' ? 760 : 720
								});
							}
						} catch {
							// ignore
						}
					} else {
						const fdBin = which('fd');
						if (!fdBin) return [];
						const maxResults = explicitPrefix || category === 'file' ? '12' : '6';
						try {
							const res = await exec(
								[fdBin, '--max-results', maxResults, '--max-depth', '5', '--ignore-case', '--', qBody, home],
								{ signal, timeoutMs: 450, isolate: false }
							);
							if (signal?.aborted || !res.ok || !res.stdout) return [];
							for (const rawLine of res.stdout.split(/\r?\n/)) {
								const cleanPath = rawLine.trim().replace(/\/+$/, '');
								if (!cleanPath) continue;
								const name = cleanPath.split('/').pop() ?? cleanPath;
								const nameScore = fuzzyScore(qBody, name);
								const pathScore = Math.round(fuzzyScore(qBody, cleanPath) * 0.72);
								const base = Math.max(nameScore, pathScore, 320);
								const score =
									explicitPrefix || category === 'file'
										? base + 120
										: Math.min(460, Math.round(base * 0.58));
								candidates.push({
									fullPath: cleanPath,
									name,
									kindHint: rawLine.trim().endsWith('/') ? 'directory' : 'file',
									score
								});
							}
						} catch {
							return [];
						}
					}
				}

				candidates.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
				const top = candidates.slice(0, explicitPrefix || isPathQuery || category === 'file' ? 12 : 6);

				const enriched = await Promise.all(
					top.map(async (cand): Promise<SearchResult | null> => {
						if (signal?.aborted) return null;
						const st = await stat(cand.fullPath, { signal }).catch(() => null);
						if (signal?.aborted) return null;

						const kind = st?.kind ?? cand.kindHint;
						const isDir = kind === 'directory';
						const isImg = !isDir && IMAGE_FILE_RE.test(cand.name);
						const isText = !isDir && TEXT_FILE_RE.test(cand.name);
						const slash = cand.fullPath.lastIndexOf('/');
						const parentDir = slash > 0 ? cand.fullPath.slice(0, slash) : '/';
						const displayPath = cand.fullPath.startsWith(home)
							? `~${cand.fullPath.slice(home.length)}`
							: cand.fullPath;
						const relDir = parentDir.startsWith(home)
							? (parentDir.length === home.length ? '~' : `~${parentDir.slice(home.length)}`)
							: parentDir;
						const typeLabel = detectFileTypeLabel(cand.name, kind);
						const sizeStr = !isDir && st ? formatFileSize(st.size) : '';
						const modStr = st?.mtimeMs ? formatRelativeTime(st.mtimeMs) : '';

						let markdown = `### ${cand.name}\n\n\`${displayPath}\``;
						if (isImg) {
							markdown = `![${cand.name}](${cand.fullPath})`;
						} else if (isText && st && st.size > 0 && st.size <= 131_072) {
							try {
								const raw = await readText(cand.fullPath, { signal });
								if (raw) {
									const ext = cand.name.includes('.') ? cand.name.split('.').pop()?.toLowerCase() ?? '' : '';
									markdown = makeSafeCodeFence(raw.slice(0, 1400), ext);
								}
							} catch {
								// keep summary markdown
							}
						}

						const fileMeta: IRMetadataItem[] = [
							{ kind: 'label', title: 'Name', text: cand.name },
							{ kind: 'label', title: 'Type', text: typeLabel },
							...(sizeStr ? [{ kind: 'label' as const, title: 'Size', text: sizeStr }] : []),
							...(modStr ? [{ kind: 'label' as const, title: 'Modified', text: modStr, icon: 'Clock' }] : []),
							{ kind: 'label', title: 'Path', text: displayPath },
							...(st?.readonly
								? [{ kind: 'tagList' as const, title: 'Permissions', tags: [{ text: 'Read-only', color: 'orange' as const }] }]
								: [])
						];

						return {
							id: `file:${cand.fullPath}`,
							provider: 'files',
							title: cand.name,
							subtitle: relDir,
							copyValue: cand.fullPath,
							icon: isDir ? 'folder' : isImg ? cand.fullPath : 'text-x-generic',
							irIcon: isDir ? 'Folder' : isImg ? cand.fullPath : 'Document',
							score: cand.score,
							category: 'file',
							accessories: [
								{ tag: isDir ? 'Folder' : typeLabel.split(' ')[0] },
								...(sizeStr ? [{ text: sizeStr }] : [])
							],
							detail: {
								markdown,
								metadata: fileMeta
							},
							actionPanel: {
								title: cand.name,
								items: [
									{
										kind: 'action',
										id: `file-open:${cand.fullPath}`,
										title: isDir ? 'Open Folder' : 'Open File',
										icon: isDir ? 'Folder' : 'ArrowNe',
										actionType: 'open',
										target: cand.fullPath
									},
									{
										kind: 'action',
										id: `file-parent:${cand.fullPath}`,
										title: 'Open Parent Folder',
										icon: 'Finder',
										shortcut: { modifiers: ['ctrl', 'shift'], key: 'o' },
										actionType: 'showInFinder',
										target: cand.fullPath
									},
									{
										kind: 'section',
										id: `file-sec-copy:${cand.fullPath}`,
										title: 'Copy',
										items: [
											{
												kind: 'action',
												id: `file-copy-path:${cand.fullPath}`,
												title: 'Copy Path',
												icon: 'CopyClipboard',
												shortcut: { modifiers: ['ctrl', 'shift'], key: '.' },
												actionType: 'copyToClipboard',
												content: cand.fullPath
											},
											{
												kind: 'action',
												id: `file-copy-name:${cand.fullPath}`,
												title: 'Copy Name',
												icon: 'Text',
												shortcut: { modifiers: ['ctrl', 'shift'], key: 'c' },
												actionType: 'copyToClipboard',
												content: cand.name
											}
										]
									}
								]
							},
							activate: () => {
								openUriInAppScope(cand.fullPath);
							}
						};
					})
				);

				return enriched.filter((r): r is SearchResult => r !== null);
			}
		});

		// 6. Curated 200+ Emoji & NerdFont Quick Search
		add({
			id: 'emoji',
			name: 'Emoji & Symbols',
			categories: ['emoji'],
			priority: 65,
			search: (text, category) => {
				const trimmed = text.trim();
				const explicitPrefix = /^(?::|emoji:|icon:|nf:)/i.test(trimmed);
				const q = explicitPrefix ? trimmed.replace(/^(?::|emoji:|icon:|nf:)/i, '').trim() : trimmed;

				if (!explicitPrefix && category !== 'emoji' && q.length < 2) {
					return [];
				}

				const out: SearchResult[] = [];
				for (let i = 0; i < EMOJI_AND_SYMBOLS.length; i++) {
					const item = EMOJI_AND_SYMBOLS[i];
					let score: number;
					if (!q) {
						score = 600 - i;
					} else {
						const nameScore = fuzzyScore(q, item.name);
						const tagScore = Math.round(fuzzyScore(q, item.tags) * 0.92);
						const best = Math.max(nameScore, tagScore);
						if (best <= 0) continue;
						score = explicitPrefix || category === 'emoji' ? best + 120 : Math.round(best * 0.5);
					}
					out.push({
						id: `emoji:${i}:${item.name}`,
						provider: 'emoji',
						title: `${item.glyph}  ${item.name}`,
						subtitle: 'Copy to clipboard',
						copyValue: item.glyph,
						icon: item.glyph,
						score,
						category: 'emoji',
						actionPanel: {
							title: item.name,
							items: [
								{
									kind: 'action',
									id: `emoji-copy:${i}`,
									title: 'Copy Symbol',
									icon: 'CopyClipboard',
									actionType: 'copyToClipboard',
									content: item.glyph
								},
								{
									kind: 'action',
									id: `emoji-copy-name:${i}`,
									title: 'Copy Name',
									icon: 'Text',
									actionType: 'copyToClipboard',
									content: item.name
								}
							]
						},
						activate: () => {
							clipboard.writeText(item.glyph);
						}
					});
				}
				return out
					.sort((a, b) => b.score - a.score)
					.slice(0, explicitPrefix || category === 'emoji' ? 20 : 4);
			}
		});

		// 7. Shell Actions (plus optional external launcher bridge)
		add({
			id: 'actions',
			name: 'Shell Actions',
			categories: ['action'],
			priority: 80,
			search: (text, category) => {
				const q = text.trim();
				const actions = this.#buildShellActions();
				const out: SearchResult[] = [];

				for (let i = 0; i < actions.length; i++) {
					const act = actions[i];
					let score: number;
					if (!q) {
						if (category !== 'action') continue;
						score = 680 - i;
					} else {
						const titleScore = fuzzyScore(q, act.title);
						const kwScore = Math.round(fuzzyScore(q, act.keywords) * 0.88);
						const best = Math.max(titleScore, kwScore);
						if (best <= 0) continue;
						score = best;
					}
					out.push({
						id: `action:${act.id}`,
						provider: 'actions',
						title: act.title,
						subtitle: act.subtitle,
						icon: act.icon,
						score,
						category: 'action',
						activate: act.run
					});
				}
				return out;
			}
		});

		// 8. Live Browser Integration (Omnibox URLs, Open Tabs, Bookmarks, History, Closed Sessions, Downloads)
		add({
			id: 'browser',
			name: 'Browser',
			categories: ['web'],
			priority: 85,
			search: (text, category) => {
				const browser = this.#ctx.useOptional<BrowserContract>('browser');
				if (!browser || !browser.connected) {
					return [];
				}

				const trimmed = text.trim();
				const { scope, explicitPrefix, queryBody } = parseBrowserSearchScope(trimmed);

				const out: LauncherSearchResult[] = [];

				// 8a. Direct URL / Omnibox navigation
				if (scope === 'all' && (!category || category === 'web')) {
					const normalizedUrl = looksLikeNavigableUrl(trimmed);
					if (normalizedUrl) {
						out.push(buildBrowserUrlResult(this.#ctx, browser, normalizedUrl));
					}
				}

				// 8b. Open Tabs
				if (
					(scope === 'tabs' || (scope === 'all' && queryBody.length >= 2)) &&
					Array.isArray(browser.tabs)
				) {
					const tabMatches: LauncherSearchResult[] = [];
					for (let i = 0; i < browser.tabs.length; i++) {
						const tab = browser.tabs[i];
						let score: number;
						if (!queryBody) {
							score = (tab.focused ? 960 : tab.active ? 920 : 880) - i;
						} else {
							const titleScore = fuzzyScore(queryBody, tab.title);
							const siteScore = tab.siteName
								? Math.round(fuzzyScore(queryBody, tab.siteName) * 0.95)
								: 0;
							const hostScore = tab.hostname
								? Math.round(fuzzyScore(queryBody, tab.hostname) * 0.92)
								: 0;
							const urlScore = Math.round(fuzzyScore(queryBody, tab.url) * 0.85);
							const best = Math.max(titleScore, siteScore, hostScore, urlScore);
							if (best <= 0) continue;
							score = explicitPrefix
								? best + 200
								: Math.round(best * 0.92) + (tab.audible ? 20 : 0);
						}
						tabMatches.push(buildBrowserTabResult(this.#ctx, browser, tab, score));
					}
					tabMatches.sort((a, b) => b.score - a.score);
					out.push(...tabMatches.slice(0, explicitPrefix ? 24 : 8));
				}

				// 8c. Recently Closed Sessions
				if (
					(scope === 'closed' || (scope === 'all' && queryBody.length >= 2)) &&
					Array.isArray(browser.recentSessions)
				) {
					const reopenIntent =
						scope === 'all' &&
						(/^reopen\b/i.test(queryBody) ||
							fuzzyScore(queryBody, 'reopen closed tab') >= 620);
					const sessionMatches: LauncherSearchResult[] = [];
					for (let i = 0; i < browser.recentSessions.length; i++) {
						const session = browser.recentSessions[i];
						let score: number;
						if (scope === 'closed' && !queryBody) {
							score = 880 - i * 10;
						} else if (reopenIntent) {
							score = 760 - i * 10;
						} else {
							const titleScore = fuzzyScore(queryBody, session.title);
							const hostScore = session.hostname
								? Math.round(fuzzyScore(queryBody, session.hostname) * 0.9)
								: 0;
							const urlScore = Math.round(fuzzyScore(queryBody, session.url) * 0.85);
							const best = Math.max(titleScore, hostScore, urlScore);
							if (best <= 0) continue;
							score = scope === 'closed' ? best + 180 : Math.round(best * 0.78);
						}
						sessionMatches.push(buildBrowserSessionResult(this.#ctx, browser, session, score));
					}
					sessionMatches.sort((a, b) => b.score - a.score);
					out.push(...sessionMatches.slice(0, scope === 'closed' ? 16 : 4));
				}

				// 8d. Downloads (`dl:` / `download:` / `downloads:` prefix)
				if (scope === 'downloads' && Array.isArray(browser.downloads)) {
					const dlMatches: LauncherSearchResult[] = [];
					for (let i = 0; i < browser.downloads.length; i++) {
						const dl = browser.downloads[i];
						let score: number;
						if (!queryBody) {
							score = (dl.state === 'in_progress' ? 920 : 840) - i * 5;
						} else {
							const baseScore = fuzzyScore(queryBody, dl.basename);
							const fileScore = Math.round(fuzzyScore(queryBody, dl.filename) * 0.85);
							const urlScore = Math.round(fuzzyScore(queryBody, dl.url) * 0.7);
							const best = Math.max(baseScore, fileScore, urlScore);
							if (best <= 0) continue;
							score = best + 190;
						}
						dlMatches.push(buildBrowserDownloadResult(this.#ctx, browser, dl, score));
					}
					dlMatches.sort((a, b) => b.score - a.score);
					out.push(...dlMatches.slice(0, 16));
				}

				return out;
			}
		});

		add({
			id: 'browser-bookmarks',
			name: 'Browser Bookmarks',
			categories: ['web'],
			priority: 85,
			search: async (text, _category, signal) => {
				const browser = this.#ctx.useOptional<BrowserContract>('browser');
				if (!browser || !browser.connected || signal?.aborted) return [];

				const { scope, queryBody } = parseBrowserSearchScope(text);
				if (scope !== 'bookmarks' && !(scope === 'all' && queryBody.length >= 2)) {
					return [];
				}

				let bookmarks: BrowserBookmarkEntry[];
				try {
					bookmarks = await browser.listBookmarks();
				} catch {
					return [];
				}
				if (signal?.aborted || !Array.isArray(bookmarks)) return [];

				const matches: LauncherSearchResult[] = [];
				for (let i = 0; i < bookmarks.length; i++) {
					const bm = bookmarks[i];
					let score: number;
					if (scope === 'bookmarks' && !queryBody) {
						score = 860 - i;
					} else {
						const titleScore = fuzzyScore(queryBody, bm.title);
						const urlScore = Math.round(fuzzyScore(queryBody, bm.url) * 0.88);
						const folderScore = bm.folder
							? Math.round(fuzzyScore(queryBody, bm.folder) * 0.8)
							: 0;
						const best = Math.max(titleScore, urlScore, folderScore);
						if (best <= 0) continue;
						score = scope === 'bookmarks' ? best + 180 : Math.round(best * 0.84);
					}
					matches.push(buildBrowserBookmarkResult(this.#ctx, browser, bm, score));
				}
				matches.sort((a, b) => b.score - a.score);
				return matches.slice(0, scope === 'bookmarks' ? 16 : 6);
			}
		});

		add({
			id: 'browser-history',
			name: 'Browser History',
			categories: ['web'],
			priority: 85,
			search: async (text, _category, signal) => {
				const browser = this.#ctx.useOptional<BrowserContract>('browser');
				if (!browser || !browser.connected || signal?.aborted) return [];

				const { scope, queryBody } = parseBrowserSearchScope(text);
				if (scope !== 'history' && !(scope === 'all' && queryBody.length >= 3)) {
					return [];
				}

				const delayMs = scope === 'history' ? 35 : 85;
				const ready = await waitAbortable(delayMs, signal);
				if (!ready || signal?.aborted) return [];

				let entries: BrowserHistoryEntry[];
				try {
					entries = await browser.searchHistory(queryBody, 12);
				} catch {
					return [];
				}
				if (signal?.aborted || !Array.isArray(entries)) return [];

				const matches: LauncherSearchResult[] = [];
				for (let i = 0; i < entries.length; i++) {
					const entry = entries[i];
					let score: number;
					if (!queryBody) {
						score = 820 - i * 10;
					} else {
						const titleScore = fuzzyScore(queryBody, entry.title);
						const hostScore = entry.hostname
							? Math.round(fuzzyScore(queryBody, entry.hostname) * 0.9)
							: 0;
						const urlScore = Math.round(fuzzyScore(queryBody, entry.url) * 0.82);
						const best = Math.max(titleScore, hostScore, urlScore);
						if (scope === 'all' && best <= 0) continue;
						const freqBonus = Math.min(60, Math.round(Math.log2(1 + (entry.visitCount || 0)) * 12));
						const base = Math.max(best, 420 - i * 10) + freqBonus;
						score = scope === 'history' ? base + 150 : Math.round(base * 0.72);
					}
					matches.push(buildBrowserHistoryResult(this.#ctx, browser, entry, score));
				}
				matches.sort((a, b) => b.score - a.score);
				return matches.slice(0, scope === 'history' ? 12 : 6);
			}
		});
	}

	#launchApp(app: IndexedDesktopApp): void {
		this.recordUsage(app.id);
		if (launchDesktopAppInScope(app.id, undefined)) {
			return;
		}
		const execArgv = app.executable ? parseCommandArgv(app.executable) : [];
		if (execArgv.length > 0 && spawnInAppScope(app.id, execArgv)) {
			return;
		}
		if (apps.launch(app.id)) {
			return;
		}
		if (execArgv.length > 0) {
			void exec(execArgv).catch(() => {});
		}
	}

	#launchAppInTerminal(app: IndexedDesktopApp): void {
		this.recordUsage(app.id);
		const termArgv = app.executable ? buildTerminalLaunchArgv(app.executable) : null;
		if (termArgv && termArgv.length > 0) {
			if (spawnInAppScope(`${app.id}-term`, termArgv)) {
				return;
			}
			void exec(termArgv).catch(() => {});
			return;
		}
		this.#launchApp(app);
	}

	#launchAppAction(app: IndexedDesktopApp, actionId: string): void {
		this.recordUsage(app.id);
		if (launchDesktopActionInScope(app.id, undefined, actionId)) {
			return;
		}
		if (apps.launchAction?.(app.id, actionId)) {
			return;
		}
		this.#launchApp(app);
	}

	#buildShellActions(): Array<{
		id: string;
		title: string;
		subtitle: string;
		icon: string;
		keywords: string;
		run: () => void | Promise<void>;
	}> {
		const session = this.#ctx.useOptional<SessionContract>('session');
		const comp = this.#ctx.useOptional<CompositorContract>('compositor');
		const notifs = this.#ctx.useOptional<NotificationsContract>('notifications');
		const nightLight = this.#ctx.useOptional<NightLightContract>('night-light');
		const net = this.#ctx.useOptional<NetworkContract>('network');

		const list: Array<{
			id: string;
			title: string;
			subtitle: string;
			icon: string;
			keywords: string;
			run: () => void | Promise<void>;
		}> = [
			{
				id: 'lock',
				title: 'Lock Session',
				subtitle: 'Engage Wayland session lockscreen',
				icon: 'system-lock-screen',
				keywords: 'lock screen sleep secure',
				run: () => {
					this.#ctx.emit('lock:engage');
				}
			},
			{
				id: 'suspend',
				title: 'Suspend',
				subtitle: 'Put the computer to sleep',
				icon: 'system-suspend',
				keywords: 'suspend sleep standby',
				run: () => session?.suspend()
			},
			{
				id: 'reboot',
				title: 'Reboot',
				subtitle: 'Restart the system',
				icon: 'system-reboot',
				keywords: 'reboot restart power',
				run: () => session?.reboot()
			},
			{
				id: 'poweroff',
				title: 'Power Off',
				subtitle: 'Shut down the computer',
				icon: 'system-shutdown',
				keywords: 'power off shutdown halt',
				run: () => session?.powerOff()
			},
			{
				id: 'toggle-dnd',
				title: notifs?.dnd ? 'Disable Do Not Disturb' : 'Enable Do Not Disturb',
				subtitle: 'Toggle desktop notification popups',
				icon: 'notifications-disabled',
				keywords: 'dnd do not disturb mute notifications quiet focus',
				run: () => notifs?.setDnd(!notifs.dnd)
			},
			{
				id: 'toggle-night-light',
				title: nightLight?.enabled ? 'Disable Night Light' : 'Enable Night Light',
				subtitle: 'Toggle warm display color temperature',
				icon: 'night-light',
				keywords: 'night light blue filter gamma temperature warm redshift',
				run: () => nightLight?.setEnabled(!nightLight.enabled)
			},
			{
				id: 'switch-theme',
				title: 'Switch Theme',
				subtitle: 'Cycle shell color scheme / aesthetic skin',
				icon: 'preferences-desktop-theme',
				keywords: 'theme dark light style skin color appearance',
				run: () => {
					this.#ctx.emit('shell:switch-theme');
				}
			},
			{
				id: 'screenshot',
				title: 'Screenshot',
				subtitle: 'Capture screen or region',
				icon: 'applets-screenshooter',
				keywords: 'screenshot capture snip screen region',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'screenshot', scope: 'region' });
				}
			},
			{
				id: 'screen-record',
				title: 'Record Screen',
				subtitle: 'Start screen or region recording',
				icon: 'camera-video',
				keywords: 'record video screencast capture screen',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'record', scope: 'region' });
				}
			},
			{
				id: 'capture-ocr',
				title: 'OCR Text Capture',
				subtitle: 'Extract text from a screen region to clipboard',
				icon: 'accessories-text-editor',
				keywords: 'ocr extract text scan copy screenshot',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'ocr', scope: 'region' });
				}
			},
			{
				id: 'capture-lens',
				title: 'Visual Lens',
				subtitle: 'Search or inspect a selected screen region',
				icon: 'system-search',
				keywords: 'lens visual search image inspect capture',
				run: () => {
					this.#ctx.emit('capture:open', { mode: 'lens', scope: 'region' });
				}
			},
			{
				id: 'color-picker',
				title: 'Color Picker',
				subtitle: 'Sample pixel color from screen',
				icon: 'color-select',
				keywords: 'color picker eyedropper hex rgb sample',
				run: () => {
					this.#ctx.emit('color-picker:pick');
				}
			},
			{
				id: 'settings',
				title: 'Shell Settings',
				subtitle: 'Configure appearance, bar, dock, and modules',
				icon: 'preferences-system',
				keywords: 'settings preferences config shell customize',
				run: () => {
					this.#ctx.emit('host:settings-open', {});
				}
			},
			{
				id: 'wallpapers',
				title: 'Wallpapers',
				subtitle: 'Browse and switch desktop wallpapers',
				icon: 'preferences-desktop-wallpaper',
				keywords: 'wallpaper background theme photo gallery',
				run: () => {
					this.#ctx.emit('wallpaper:open');
				}
			},
			{
				id: 'next-wallpaper',
				title: 'Next Wallpaper',
				subtitle: 'Cycle to the next wallpaper in the active folder',
				icon: 'media-skip-forward',
				keywords: 'next wallpaper cycle random background',
				run: () => {
					this.#ctx.emit('wallpaper:next', {});
				}
			},
			{
				id: 'control-center',
				title: 'Control Center',
				subtitle: 'Open quick settings, Wi-Fi, Bluetooth, and audio',
				icon: 'preferences-other',
				keywords: 'control center quick settings wifi bluetooth audio',
				run: () => {
					this.#ctx.emit('panel:toggle', { capability: 'control-center' });
				}
			},
			{
				id: 'dashboard',
				title: 'Dashboard',
				subtitle: 'Open calendar, weather, media, and widgets',
				icon: 'x-office-calendar',
				keywords: 'dashboard calendar agenda weather widgets dash',
				run: () => {
					this.#ctx.emit('panel:toggle', { capability: 'dash' });
				}
			},
			{
				id: 'notifications',
				title: 'Notification Center',
				subtitle: 'Toggle notification history drawer',
				icon: 'preferences-system-notifications',
				keywords: 'notifications history alerts drawer',
				run: () => {
					this.#ctx.emit('notifications:toggle');
				}
			},
			{
				id: 'window-switcher',
				title: 'Window Switcher',
				subtitle: 'Open live-preview window switcher',
				icon: 'preferences-system-windows',
				keywords: 'window switcher alt tab open windows',
				run: () => {
					this.#ctx.emit('window-switcher:open');
				}
			},
			{
				id: 'keybinds-hud',
				title: 'Keybind Cheat Sheet',
				subtitle: 'Browse compositor and shell keyboard shortcuts',
				icon: 'input-keyboard',
				keywords: 'keybinds shortcuts hotkeys cheat sheet hud',
				run: () => {
					this.#ctx.emit('keybinds-hud:open');
				}
			},
			{
				id: 'power-menu',
				title: 'Power Menu',
				subtitle: 'Open session power actions overlay',
				icon: 'system-shutdown',
				keywords: 'power menu logout shutdown reboot suspend lock',
				run: () => {
					this.#ctx.emit('powermenu:open');
				}
			},
			{
				id: 'doctor',
				title: 'Shell Doctor',
				subtitle: 'Run environment, daemon, and security diagnostics',
				icon: 'utilities-system-monitor',
				keywords: 'doctor diagnostics health check debug status',
				run: () => {
					this.#ctx.emit('shell:doctor');
				}
			}
		];

		if (net) {
			list.push({
				id: 'airplane-mode',
				title: net.airplaneMode ? 'Disable Airplane Mode' : 'Enable Airplane Mode',
				subtitle: 'Toggle Wi-Fi and Bluetooth radios together',
				icon: 'airplane-mode',
				keywords: 'airplane flight mode radio wifi bluetooth offline',
				run: () => net.setAirplaneMode(!net.airplaneMode)
			});
		}

		if (comp?.overview) {
			list.push({
				id: 'overview',
				title: 'Toggle Workspace Overview',
				subtitle: 'Open or close compositor overview',
				icon: 'view-grid',
				keywords: 'overview workspaces windows expose',
				run: () => comp.overview?.toggle()
			});
		}

		if (this.#externalCmd) {
			list.push({
				id: 'external-launcher',
				title: `Open ${this.#externalCmd}`,
				subtitle: 'Launch configured external launcher bridge',
				icon: 'system-search',
				keywords: `external launcher ${this.#externalCmd} vicinae fuzzel`,
				run: async () => {
					await this.openExternal();
				}
			});
		}

		return list;
	}

	async #queryGnomeSearchProviders(
		text: string,
		seq: number,
		signal: AbortSignal,
		onProviderResults?: (batch: SearchResult[]) => void
	): Promise<SearchResult[]> {
		if (!this.#enableGnomeSearch || this.#gnomeProviders.length === 0) return [];
		const terms = text.trim().split(/\s+/).filter(Boolean);
		if (terms.length === 0 || text.trim().length < 2) return [];
		if (!hasDbusBus('session')) return [];

		const perProvider = await Promise.all(
			this.#gnomeProviders.map(async (manifest): Promise<SearchResult[]> => {
				if (this.#querySeq !== seq) return [];
				const rawIds = await callSessionDbusCancellable<string[]>(
					manifest.busName,
					manifest.objectPath,
					GNOME_SEARCH_IFACE,
					'GetInitialResultSet',
					[t.array(t.str)],
					[terms],
					signal
				);
				if (this.#querySeq !== seq || !Array.isArray(rawIds) || rawIds.length === 0) return [];

				const topIds = rawIds.slice(0, 5).map(String);
				const metas = await callSessionDbusCancellable<Array<Record<string, any>>>(
					manifest.busName,
					manifest.objectPath,
					GNOME_SEARCH_IFACE,
					'GetResultMetas',
					[t.array(t.str)],
					[topIds],
					signal
				);
				if (this.#querySeq !== seq || !Array.isArray(metas)) return [];

				const results: SearchResult[] = [];
				for (let i = 0; i < metas.length; i++) {
					const meta = metas[i];
					if (!meta || typeof meta !== 'object') continue;
					const resultId = String(meta.id ?? topIds[i] ?? '');
					const name = String(meta.name ?? '').trim();
					if (!resultId || !name) continue;
					const description = String(meta.description ?? '').trim();
					const gicon = typeof meta.gicon === 'string' ? meta.gicon : undefined;
					const providerTag = manifest.desktopId || manifest.busName;

					let localPath: string | undefined;
					if (resultId.startsWith('file://')) {
						try {
							localPath = decodeURIComponent(resultId.slice('file://'.length));
						} catch {
							localPath = resultId.slice('file://'.length);
						}
					} else if (resultId.startsWith('/')) {
						localPath = resultId;
					}

					const activateResult = async () => {
						const ts = Math.floor(Date.now() / 1000);
						await callSessionDbusCancellable(
							manifest.busName,
							manifest.objectPath,
							GNOME_SEARCH_IFACE,
							'ActivateResult',
							[t.str, t.array(t.str), t.u32],
							[resultId, terms, ts],
							null,
							2000
						);
					};

					let detail: IRListItemDetail | undefined;
					let actionPanel: IRActionPanel | undefined;
					if (localPath) {
						const slashIdx = localPath.lastIndexOf('/');
						const parentDir = slashIdx > 0 ? localPath.slice(0, slashIdx) : '/';
						detail = {
							markdown: `### ${name}\n\n\`${localPath}\`${description ? `\n\n${description}` : ''}`,
							metadata: [
								{ kind: 'label', title: 'Path', text: localPath },
								{ kind: 'label', title: 'Source', text: providerTag }
							]
						};
						actionPanel = {
							items: [
								{
									kind: 'action',
									id: `gnome-open:${resultId}`,
									title: 'Open',
									icon: 'OpenInNew',
									actionType: 'callback',
									onAction: activateResult
								},
								{
									kind: 'action',
									id: `gnome-parent:${resultId}`,
									title: 'Open Parent Folder',
									icon: 'Folder',
									shortcut: { modifiers: ['cmd', 'shift'], key: 'o' },
									actionType: 'callback',
									onAction: () => {
										openUriInAppScope(`file://${encodeURI(parentDir)}`);
									}
								},
								{
									kind: 'action',
									id: `gnome-copy-path:${resultId}`,
									title: 'Copy Path',
									icon: 'CopyClipboard',
									shortcut: { modifiers: ['cmd', 'shift'], key: '.' },
									actionType: 'copyToClipboard',
									content: localPath
								}
							]
						};
					}

					results.push({
						id: `gnome:${manifest.busName}:${resultId}`,
						provider: `gnome:${providerTag}`,
						title: name,
						subtitle: description || localPath || providerTag,
						icon: gicon,
						score: 480 - i * 10,
						category: 'file',
						copyValue: localPath,
						detail,
						actionPanel,
						activate: activateResult
					});
				}
				if (results.length > 0 && this.#querySeq === seq) {
					onProviderResults?.(results);
				}
				return results;
			})
		);

		return perProvider.flat();
	}

	#mergeResults(batches: readonly (readonly SearchResult[])[]): SearchResult[] {
		const merged: SearchResult[] = [];
		const seenIds = new Set<string>();
		for (const batch of batches) {
			for (const item of batch) {
				if (seenIds.has(item.id)) continue;
				seenIds.add(item.id);
				merged.push(item);
			}
		}
		merged.sort((a, b) => b.score - a.score || a.title.localeCompare(b.title));
		return merged;
	}

	async query(
		text: string,
		category?: SearchCategory,
		onProgress?: (results: SearchResult[], complete: boolean) => void
	): Promise<SearchResult[]> {
		this.#ensureInitialized();
		const seq = ++this.#querySeq;

		// Cancel any in-flight federated search or subprocess scan from the previous keystroke immediately
		if (this.#activeAbort) {
			try {
				this.#activeAbort.abort();
			} catch {
				// ignore
			}
			this.#activeAbort = null;
		}

		const abort = new AbortController();
		this.#activeAbort = abort;

		const matchingProviders = [...this.#providers.values()].filter(
			(p) => !category || p.categories.includes(category)
		);

		const isStreamingAsyncProvider = (id: string) =>
			id === 'files' ||
			id === 'browser-bookmarks' ||
			id === 'browser-history' ||
			id.startsWith('krunner') ||
			id.startsWith('rofi');

		const fastProviders = matchingProviders.filter((p) => !isStreamingAsyncProvider(p.id));
		const asyncProviders = matchingProviders.filter((p) => isStreamingAsyncProvider(p.id));

		const runProvider = async (p: SearchProvider): Promise<SearchResult[]> => {
			try {
				const res = await p.search(text, category, abort.signal);
				if (this.#querySeq !== seq) return [];
				const weight = (p.priority ?? 0) * 0.01;
				return res
					.filter((r) => !category || r.category === category)
					.map((r) => {
						const boost = r.provider === 'apps' ? 0 : this.#getFrecencyBoost(r.id);
						return { ...r, score: r.score + weight + boost };
					});
			} catch {
				return [];
			}
		};

		const shouldQueryGnome =
			this.#enableGnomeSearch &&
			this.#gnomeProviders.length > 0 &&
			text.trim().length >= 2 &&
			(!category || category === 'file' || category === 'app' || category === 'web');

		const progressiveAsyncBatches: SearchResult[][] = [];
		let localReady = false;
		let localBatches: SearchResult[][] = [];

		const emitProgressive = () => {
			if (this.#querySeq !== seq || !localReady || !onProgress) return;
			onProgress(this.#mergeResults([...localBatches, ...progressiveAsyncBatches]), false);
		};

		const backgroundTasks: Promise<SearchResult[]>[] = asyncProviders.map(async (p) => {
			const batch = await runProvider(p);
			if (this.#querySeq === seq && batch.length > 0) {
				progressiveAsyncBatches.push(batch);
				emitProgressive();
			}
			return batch;
		});

		if (shouldQueryGnome) {
			backgroundTasks.push(
				this.#queryGnomeSearchProviders(text, seq, abort.signal, (batch) => {
					if (this.#querySeq !== seq || batch.length === 0) return;
					progressiveAsyncBatches.push(batch);
					emitProgressive();
				})
			);
		}

		// 1. Emit instant local results (apps, calc, windows, clipboard, emoji, actions, scripts) immediately
		localBatches = await Promise.all(fastProviders.map(runProvider));
		if (this.#querySeq !== seq) return [];
		localReady = true;

		const hasBackgroundWork = backgroundTasks.length > 0;
		const initialMerged = this.#mergeResults([...localBatches, ...progressiveAsyncBatches]);
		if (onProgress) {
			onProgress(initialMerged, !hasBackgroundWork);
		}

		if (!hasBackgroundWork) {
			if (this.#activeAbort === abort) {
				this.#activeAbort = null;
			}
			return initialMerged;
		}

		// 2. Merge streaming async providers (files/fd, KRunner, Rofi, GNOME SearchProvider2) as they settle
		const settledBackground = await Promise.all(backgroundTasks);
		if (this.#querySeq !== seq) return [];
		if (this.#activeAbort === abort) {
			this.#activeAbort = null;
		}

		const finalMerged = this.#mergeResults([...localBatches, ...settledBackground]);
		if (onProgress) {
			onProgress(finalMerged, true);
		}
		return finalMerged;
	}
}

/** Creates a unified sub-16ms fuzzy launcher backend bound to `ctx`. */
export function createUnifiedLauncher(ctx: ModuleContext<any>): LauncherService {
	return new UnifiedLauncher(ctx);
}
