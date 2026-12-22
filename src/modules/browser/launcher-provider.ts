import { fuzzyScore } from '#sys/app-identity';
import { clipboard } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import type {
	BrowserAppManifest,
	BrowserBookmarkEntry,
	BrowserContract,
	BrowserDownloadInfo,
	BrowserHistoryEntry,
	BrowserManifestShortcut,
	BrowserProtocolResolution,
	BrowserSessionEntry,
	BrowserSharePayload,
	BrowserTabInfo
} from './types.ts';
import { ensureWebAppDesktopEntry } from './webapp-desktop.ts';

type KeyModifier = 'cmd' | 'ctrl' | 'opt' | 'alt' | 'shift' | 'super';
type Shortcut = { modifiers: KeyModifier[]; key: string };

interface ProviderAction {
	readonly kind: 'action';
	readonly id: string;
	readonly title: string;
	readonly icon?: string;
	readonly style?: 'regular' | 'destructive';
	readonly shortcut?: Shortcut;
	readonly actionType?: 'callback' | 'copyToClipboard';
	readonly content?: string;
	readonly onAction?: () => unknown;
}

interface ProviderActionSection {
	readonly kind: 'section';
	readonly id: string;
	readonly title?: string;
	readonly items: ReadonlyArray<ProviderAction>;
}

type ProviderActionEntry = ProviderAction | ProviderActionSection;
type ProviderAccessory = {
	readonly text?: string;
	readonly date?: string | Date;
	readonly tag?: string | { readonly value: string; readonly color?: string };
};

export interface BrowserLauncherResult {
	readonly id: string;
	readonly provider: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly copyValue?: string;
	readonly icon?: string;
	readonly irIcon?: string;
	readonly score: number;
	readonly category: string;
	readonly accessories?: ReadonlyArray<ProviderAccessory>;
	readonly actionPanel?: {
		readonly title?: string;
		readonly items: ReadonlyArray<ProviderActionEntry>;
	};
	activate(): void | Promise<void>;
}

export interface BrowserLauncherProvider {
	readonly id: string;
	readonly name: string;
	readonly categories: readonly string[];
	readonly priority?: number;
	readonly subProviders?: readonly BrowserLauncherProvider[];
	search(
		text: string,
		category?: string,
		signal?: AbortSignal
	): BrowserLauncherResult[] | Promise<BrowserLauncherResult[]>;
}

export interface LauncherRegistryBridge {
	registerProvider?(provider: BrowserLauncherProvider): () => void;
}

export interface BrowserLauncherProviderHooks {
	readonly closeLauncher?: () => void;
	readonly toggleDockPin?: (desktopId: string) => void;
}

type ScopeKind = 'all' | 'tabs' | 'bookmarks' | 'history' | 'closed' | 'downloads' | 'apps' | 'share';

const SCOPE_MAP: Record<string, ScopeKind> = {
	t: 'tabs', tab: 'tabs', tabs: 'tabs',
	bm: 'bookmarks', bookmark: 'bookmarks', bookmarks: 'bookmarks',
	h: 'history', hist: 'history', history: 'history',
	closed: 'closed', reopen: 'closed',
	dl: 'downloads', download: 'downloads', downloads: 'downloads',
	app: 'apps', apps: 'apps', wa: 'apps', webapp: 'apps',
	share: 'share'
};

const NON_DOMAIN_EXTS = new Set(
	'json ts tsx js jsx mjs cjs svelte css scss less md txt yaml yml toml ini conf log lock png jpg jpeg webp svg gif ico pdf zip tar gz xz py cpp hpp java kt bak tmp swp env'.split(' ')
);
const TRACKING_PARAMS = new Set(
	'fbclid gclid dclid msclkid mc_cid mc_eid igshid ref ref_src ref_url spm'.split(' ')
);

const SC_NEW_WIN: Shortcut = { modifiers: ['ctrl', 'shift'], key: 'return' };
const SC_COPY: Shortcut = { modifiers: ['ctrl'], key: 'c' };
const SC_BOOKMARK: Shortcut = { modifiers: ['ctrl'], key: 'd' };
const SC_CLOSE: Shortcut = { modifiers: ['ctrl'], key: 'x' };

function parseSearchScope(raw: string): { scope: ScopeKind; explicitPrefix: boolean; queryBody: string } {
	const trimmed = String(raw ?? '').trim();
	const m =
		/^(t|tab|tabs|bm|bookmark|bookmarks|h|hist|history|closed|reopen|dl|download|downloads|app|apps|wa|webapp|share):(.*)$/i.exec(
			trimmed
		);
	if (!m) return { scope: 'all', explicitPrefix: false, queryBody: trimmed };
	return { scope: SCOPE_MAP[m[1]!.toLowerCase()] ?? 'all', explicitPrefix: true, queryBody: (m[2] ?? '').trim() };
}

function isValidPort(rawPort: string | undefined): boolean {
	if (!rawPort) return true;
	const n = Number(rawPort);
	return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function looksLikeNavigableUrl(raw: string): string | null {
	const trimmed = String(raw ?? '').trim();
	if (!trimmed || /\s/.test(trimmed) || /^[/.~]/.test(trimmed)) return null;
	const proto = /^(https?):\/\/([^\s/?#]+)(?:([/?#]\S*))?$/i.exec(trimmed);
	if (proto) {
		const auth = proto[2]!;
		return auth && !auth.startsWith(':') && !auth.endsWith(':')
			? `${proto[1]!.toLowerCase()}://${trimmed.slice(proto[1]!.length + 3)}`
			: null;
	}
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return null;
	const localhost = /^localhost(?::(\d{1,5}))?([/?#]\S*)?$/i.exec(trimmed);
	if (localhost) return isValidPort(localhost[1]) ? `http://${trimmed}` : null;
	const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::(\d{1,5}))?([/?#]\S*)?$/.exec(trimmed);
	if (ipv4) {
		const validOctets = [ipv4[1], ipv4[2], ipv4[3], ipv4[4]].every((o) => Number(o) >= 0 && Number(o) <= 255);
		return validOctets && isValidPort(ipv4[5]) ? `http://${trimmed}` : null;
	}
	const colonIdx = trimmed.indexOf(':');
	const slashIdx = trimmed.search(/[/?#]/);
	const hostEnd = slashIdx >= 0 ? slashIdx : trimmed.length;
	if (colonIdx >= 0 && colonIdx < hostEnd && !/^\d{1,5}$/.test(trimmed.slice(colonIdx + 1, hostEnd))) {
		return null;
	}
	const dom =
		/^([a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+)(?::(\d{1,5}))?([/?#]\S*)?$/.exec(
			trimmed
		);
	if (!dom || !isValidPort(dom[2])) return null;
	const tld = dom[1]!.split('.').pop()!.toLowerCase();
	if (!/^[a-z]{2,24}$/.test(tld) || (!dom[2] && !dom[3] && NON_DOMAIN_EXTS.has(tld))) return null;
	return `https://${trimmed}`;
}

function formatCleanUrl(raw: string | null | undefined): string {
	const input = String(raw ?? '').trim();
	if (!input) return '';
	try {
		const u = new URL(input);
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return input;
		return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search || ''}`;
	} catch {
		return input.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
	}
}

function canonicalizeUrl(raw: string | null | undefined): string | null {
	const input = String(raw ?? '').trim();
	if (!input) return null;
	try {
		const u = new URL(input);
		if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
		const host = u.hostname.toLowerCase().replace(/^www\./, '');
		const defaultPort = (u.protocol === 'http:' && u.port === '80') || (u.protocol === 'https:' && u.port === '443');
		const port = defaultPort || !u.port ? '' : `:${u.port}`;
		const kept: Array<[string, string]> = [];
		u.searchParams.forEach((v, k) => {
			const lower = k.toLowerCase();
			if (!lower.startsWith('utm_') && !TRACKING_PARAMS.has(lower)) kept.push([k, v]);
		});
		kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
		const search = kept.length > 0 ? `?${new URLSearchParams(kept).toString()}` : '';
		return `${host}${port}${u.pathname.replace(/\/+$/, '')}${search}`;
	} catch {
		return null;
	}
}

function waitAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
	if (signal?.aborted) return Promise.resolve(false);
	if (ms <= 0) return Promise.resolve(true);
	return new Promise((resolve) => {
		let done = false;
		const finish = (ok: boolean) => {
			if (done) return;
			done = true;
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
			resolve(ok);
		};
		const onAbort = () => finish(false);
		const timer = setTimeout(() => finish(true), ms);
		signal?.addEventListener('abort', onAbort, { once: true });
	});
}

function safeIconPath(iconPath: string | null | undefined): string | undefined {
	if (typeof iconPath !== 'string') return undefined;
	const clean = iconPath.trim();
	return clean && existsSync(clean) ? clean : undefined;
}

async function readClipboardSharePayload(): Promise<BrowserSharePayload | null> {
	if (typeof clipboard.readText !== 'function') return null;
	const text = String((await clipboard.readText().catch(() => null)) ?? '').trim();
	if (!text) return null;
	return /^https?:\/\/\S+$/i.test(text) ? { url: text } : { text };
}

function isLikelyManifestWebApp(mf: BrowserAppManifest): boolean {
	return (
		(Boolean(mf.display) &&
			(mf.display === 'standalone' ||
				mf.display === 'minimal-ui' ||
				mf.display === 'fullscreen' ||
				mf.display === 'window-controls-overlay')) ||
		mf.shortcuts.length > 0 ||
		mf.shareTarget !== null ||
		Boolean(mf.protocolHandlers?.length)
	);
}

function bestFuzzy(query: string, ...fields: ReadonlyArray<readonly [string | null | undefined, number]>): number {
	let best = 0;
	for (const [value, weight] of fields) {
		if (!value) continue;
		const s = weight === 1 ? fuzzyScore(query, value) : Math.round(fuzzyScore(query, value) * weight);
		if (s > best) best = s;
	}
	return best;
}

// Compact action, result & ranking helpers shared by all browser providers
function cbAct(
	id: string,
	title: string,
	icon: string,
	onAction: () => unknown,
	opts?: { shortcut?: Shortcut; style?: 'regular' | 'destructive' }
): ProviderAction {
	return { kind: 'action', id, title, icon, actionType: 'callback', onAction, ...opts };
}

function copyAct(id: string, title: string, content: string): ProviderAction {
	return { kind: 'action', id, title, icon: 'CopyClipboard', shortcut: SC_COPY, actionType: 'copyToClipboard', content };
}

function sec(id: string, title: string, items: readonly ProviderAction[]): ProviderActionSection {
	return { kind: 'section', id, title, items };
}

function webResult(spec: {
	id: string;
	provider?: string;
	title: string;
	subtitle?: string;
	copyValue?: string;
	iconPath?: string | null;
	fallbackIcon: string;
	score: number;
	accessories: ReadonlyArray<ProviderAccessory>;
	panelTitle: string;
	panelItems: ReadonlyArray<ProviderActionEntry>;
	activate: () => void | Promise<void>;
}): BrowserLauncherResult {
	const icon = safeIconPath(spec.iconPath);
	return {
		id: spec.id,
		provider: spec.provider ?? 'browser',
		title: spec.title,
		subtitle: spec.subtitle,
		copyValue: spec.copyValue,
		...(icon ? { icon } : {}),
		irIcon: icon ?? spec.fallbackIcon,
		score: spec.score,
		category: 'web',
		accessories: spec.accessories,
		actionPanel: { title: spec.panelTitle, items: spec.panelItems },
		activate: spec.activate
	};
}

function rankTop<T>(
	items: readonly T[],
	limit: number,
	scoreOf: (item: T, index: number) => number,
	buildOf: (item: T, score: number, index: number) => BrowserLauncherResult
): BrowserLauncherResult[] {
	const scored: Array<{ item: T; score: number; index: number }> = [];
	for (let i = 0; i < items.length; i++) {
		const s = scoreOf(items[i]!, i);
		if (s > 0) scored.push({ item: items[i]!, score: s, index: i });
	}
	scored.sort((a, b) => b.score - a.score);
	return scored.slice(0, limit).map(({ item, score, index }) => buildOf(item, score, index));
}

/**
 * Consolidated dynamic launcher `SearchProvider` owned by the `browser` module:
 * Omnibox URLs, Open Tabs (`t:`), Recently Closed (`closed:`/`reopen:`), Downloads (`dl:`),
 * Web App Manifests (`apps:`/`wa:`), Shortcuts, Share Targets (`share:`), Protocol URIs, plus
 * streaming async `subProviders` for Bookmarks (`bm:`) and History (`h:`).
 */
export function createBrowserWebAppsLauncherProvider(
	browser: BrowserContract,
	hooks: BrowserLauncherProviderHooks = {}
): BrowserLauncherProvider {
	const closeAct = (
		id: string,
		title: string,
		icon: string,
		fn: () => unknown,
		shortcut?: Shortcut
	): ProviderAction =>
		cbAct(
			id,
			title,
			icon,
			() => {
				hooks.closeLauncher?.();
				return fn();
			},
			shortcut ? { shortcut } : undefined
		);

	const navPanel = (
		prefix: string,
		key: string,
		openTitle: string,
		url: string,
		tail: ProviderAction
	): ProviderAction[] => [
		closeAct(`${prefix}-open:${key}`, openTitle, 'Globe', () => browser.navigate(url)),
		closeAct(`${prefix}-win:${key}`, 'Open in New Window', 'AppWindow', () => browser.navigate(url, { newWindow: true }), SC_NEW_WIN),
		copyAct(`${prefix}-copy:${key}`, 'Copy URL', url),
		tail
	];

	const buildUrlResult = (url: string): BrowserLauncherResult =>
		webResult({
			id: `browser-url:${url}`,
			title: `Go to ${url}`,
			subtitle: 'Open URL in browser',
			copyValue: url,
			fallbackIcon: 'Globe',
			score: 1060,
			accessories: [{ tag: { value: 'URL', color: 'blue' } }],
			panelTitle: url,
			panelItems: navPanel(
				'browser-url',
				url,
				`Go to ${url}`,
				url,
				cbAct(`browser-url-bm:${url}`, 'Bookmark', 'Bookmark', () => browser.bookmarkAdd(url), { shortcut: SC_BOOKMARK })
			),
			activate: () => browser.navigate(url)
		});

	const buildTabResult = (tab: BrowserTabInfo, score: number): BrowserLauncherResult =>
		webResult({
			id: `browser-tab:${tab.id}`,
			title: tab.title || tab.hostname || tab.url,
			subtitle: formatCleanUrl(tab.url) || tab.hostname || tab.url,
			copyValue: tab.url,
			iconPath: tab.iconPath,
			fallbackIcon: 'Globe',
			score,
			accessories: [
				{ tag: { value: tab.focused ? 'Focused' : 'Open', color: 'blue' } },
				...(tab.muted
					? [{ tag: { value: 'Muted', color: 'orange' } }]
					: tab.audible
						? [{ tag: { value: 'Audible', color: 'green' } }]
						: [])
			],
			panelTitle: tab.title || tab.hostname || 'Browser Tab',
			panelItems: [
				closeAct(`browser-tab-focus:${tab.id}`, 'Focus Tab', 'AppWindow', () => browser.tabAction(tab.id, 'focus')),
				sec(`browser-tab-sec-controls:${tab.id}`, 'Tab Controls', [
					cbAct(
						`browser-tab-mute:${tab.id}`,
						tab.muted ? 'Unmute Tab' : 'Mute Tab',
						tab.muted ? 'SpeakerOn' : 'SpeakerOff',
						() => browser.tabAction(tab.id, 'mute_toggle'),
						{ shortcut: { modifiers: ['ctrl'], key: 'm' } }
					),
					cbAct(`browser-tab-reload:${tab.id}`, 'Reload Tab', 'ArrowClockwise', () => browser.tabAction(tab.id, 'reload'), {
						shortcut: { modifiers: ['ctrl'], key: 'r' }
					}),
					cbAct(`browser-tab-bm:${tab.id}`, 'Bookmark Page', 'Bookmark', () => browser.tabAction(tab.id, 'bookmark'), {
						shortcut: SC_BOOKMARK
					}),
					closeAct(`browser-tab-dup:${tab.id}`, 'Duplicate Window', 'AppWindow', () => browser.tabAction(tab.id, 'duplicate'))
				]),
				sec(`browser-tab-sec-manage:${tab.id}`, 'Manage', [
					copyAct(`browser-tab-copy:${tab.id}`, 'Copy URL', tab.url),
					cbAct(`browser-tab-close:${tab.id}`, 'Close Tab', 'XmarkCircle', () => browser.tabAction(tab.id, 'close'), {
						style: 'destructive',
						shortcut: SC_CLOSE
					})
				])
			],
			activate: () => browser.tabAction(tab.id, 'focus')
		});

	const buildBookmarkResult = (bm: BrowserBookmarkEntry, score: number): BrowserLauncherResult => {
		const key = bm.id || bm.url;
		const cleanUrl = formatCleanUrl(bm.url) || bm.url;
		return webResult({
			id: `browser-bm:${key}`,
			title: bm.title || cleanUrl,
			subtitle: bm.folder ? `${bm.folder} · ${cleanUrl}` : cleanUrl,
			copyValue: bm.url,
			iconPath: bm.iconPath,
			fallbackIcon: 'Bookmark',
			score,
			accessories: [{ tag: { value: 'Bookmark', color: 'yellow' } }, ...(bm.folder ? [{ text: bm.folder }] : [])],
			panelTitle: bm.title || bm.url,
			panelItems: navPanel(
				'browser-bm',
				key,
				'Open Bookmark',
				bm.url,
				cbAct(
					`browser-bm-rm:${key}`,
					'Remove Bookmark',
					'Trash',
					() => browser.bookmarkRemove(bm.id ? { id: bm.id, url: bm.url } : { url: bm.url }),
					{ style: 'destructive', shortcut: SC_CLOSE }
				)
			),
			activate: () => browser.navigate(bm.url)
		});
	};

	const buildHistoryResult = (entry: BrowserHistoryEntry, score: number): BrowserLauncherResult => {
		const key = entry.id || entry.url;
		const cleanUrl = formatCleanUrl(entry.url) || entry.hostname || entry.url;
		return webResult({
			id: `browser-hist:${key}`,
			title: entry.title || entry.hostname || cleanUrl,
			subtitle: cleanUrl,
			copyValue: entry.url,
			iconPath: entry.iconPath,
			fallbackIcon: 'Clock',
			score,
			accessories: [{ tag: 'History' }],
			panelTitle: entry.title || cleanUrl,
			panelItems: navPanel(
				'browser-hist',
				key,
				'Open in Current Tab',
				entry.url,
				cbAct(`browser-hist-bm:${key}`, 'Bookmark', 'Bookmark', () => browser.bookmarkAdd(entry.url, entry.title), {
					shortcut: SC_BOOKMARK
				})
			),
			activate: () => browser.navigate(entry.url)
		});
	};

	const buildSessionResult = (session: BrowserSessionEntry, score: number): BrowserLauncherResult => {
		const cleanUrl = formatCleanUrl(session.url) || session.hostname || session.url;
		return webResult({
			id: `browser-closed:${session.sessionId}`,
			title: session.title || session.hostname || cleanUrl,
			subtitle: cleanUrl,
			copyValue: session.url,
			iconPath: session.iconPath,
			fallbackIcon: 'RotateClockwise',
			score,
			accessories: [{ tag: 'Closed' }, ...(session.closedAtMs ? [{ date: new Date(session.closedAtMs) }] : [])],
			panelTitle: session.title || session.url,
			panelItems: [
				closeAct(`browser-closed-reopen:${session.sessionId}`, 'Reopen Tab', 'RotateClockwise', () =>
					browser.restoreSession(session.sessionId)
				),
				copyAct(`browser-closed-copy:${session.sessionId}`, 'Copy URL', session.url)
			],
			activate: () => browser.restoreSession(session.sessionId)
		});
	};

	const buildDownloadResult = (dl: BrowserDownloadInfo, score: number): BrowserLauncherResult => {
		const primary = dl.state === 'complete' ? 'open' : 'show';
		const pct = dl.progress !== null ? `${Math.round(dl.progress * 100)}%` : null;
		const status =
			dl.state === 'complete'
				? { label: 'Complete', tag: 'Complete', color: 'green' }
				: dl.state === 'interrupted'
					? { label: 'Interrupted', tag: 'Interrupted', color: 'red' }
					: dl.paused
						? { label: 'Paused', tag: 'Paused', color: 'orange' }
						: { label: pct ? `Downloading (${pct})` : 'Downloading', tag: pct ?? 'Active', color: 'blue' };
		const openAct = closeAct(`browser-dl-open:${dl.id}`, 'Open', 'Document', () => browser.downloadAction(dl.id, 'open'));
		const showAct = closeAct(`browser-dl-show:${dl.id}`, 'Show in Folder', 'Folder', () => browser.downloadAction(dl.id, 'show'));
		return webResult({
			id: `browser-dl:${dl.id}`,
			title: dl.basename || dl.filename || dl.url,
			subtitle: dl.filename ? `${status.label} · ${dl.filename}` : status.label,
			copyValue: dl.filename || dl.url,
			fallbackIcon: 'Download',
			score,
			accessories: [{ tag: { value: status.tag, color: status.color } }],
			panelTitle: dl.basename || dl.filename || 'Download',
			panelItems: [
				...(primary === 'open' ? [openAct, showAct] : [showAct, openAct]),
				...(dl.state === 'in_progress'
					? [
							cbAct(
								`browser-dl-toggle:${dl.id}`,
								dl.paused ? 'Resume Download' : 'Pause Download',
								dl.paused ? 'Play' : 'Pause',
								() => browser.downloadAction(dl.id, dl.paused ? 'resume' : 'pause'),
								{ shortcut: { modifiers: ['ctrl'], key: 'p' } }
							),
							cbAct(`browser-dl-cancel:${dl.id}`, 'Cancel Download', 'XmarkCircle', () => browser.downloadAction(dl.id, 'cancel'), {
								style: 'destructive',
								shortcut: SC_CLOSE
							})
						]
					: []),
				copyAct(`browser-dl-copy:${dl.id}`, 'Copy Path', dl.filename || dl.url)
			],
			activate: () => browser.downloadAction(dl.id, primary)
		});
	};

	const buildManifestAppResult = (mf: BrowserAppManifest, score: number): BrowserLauncherResult => {
		const appTitle = mf.shortName || mf.name;
		return webResult({
			id: `browser-app:${mf.origin}`,
			provider: 'browser-webapps',
			title: appTitle,
			subtitle: mf.description ? `${mf.hostname} · ${mf.description}` : mf.hostname,
			copyValue: mf.startUrl,
			iconPath: mf.iconPath,
			fallbackIcon: 'AppWindow',
			score,
			accessories: [
				...(mf.shortcuts.length > 0 ? [{ text: `${mf.shortcuts.length} shortcuts` }] : []),
				{ tag: { value: 'Web App', color: 'purple' } }
			],
			panelTitle: mf.name || appTitle,
			panelItems: [
				closeAct(`browser-app-open:${mf.origin}`, `Open ${appTitle}`, 'Globe', () => browser.launchManifestApp(mf)),
				closeAct(`browser-app-win:${mf.origin}`, 'Open as App Window', 'AppWindow', () => browser.openAppWindow(mf.startUrl), SC_NEW_WIN),
				...(mf.shortcuts.length > 0
					? [
							sec(
								`browser-app-sec-shortcuts:${mf.origin}`,
								'App Shortcuts',
								mf.shortcuts.slice(0, 10).map((sc, idx) =>
									closeAct(
										`browser-app-sc:${mf.origin}:${idx}`,
										sc.name,
										safeIconPath(sc.iconPath ?? mf.iconPath) ?? 'Bolt',
										() => browser.launchManifestApp(mf, { url: sc.url })
									)
								)
							)
						]
					: []),
				sec(`browser-app-sec-manage:${mf.origin}`, 'Manage', [
					cbAct(`browser-app-pin:${mf.origin}`, 'Pin Web App to Dock', 'Pin', () => {
						const desktopId = ensureWebAppDesktopEntry(mf);
						if (desktopId) hooks.toggleDockPin?.(desktopId);
						hooks.closeLauncher?.();
					}),
					copyAct(`browser-app-copy:${mf.origin}`, 'Copy App URL', mf.startUrl),
					...(mf.shareTarget
						? [
								cbAct(`browser-app-share:${mf.origin}`, `Share Clipboard to ${appTitle}`, 'ArrowUpRight', async () => {
									const payload = await readClipboardSharePayload();
									if (!payload) return;
									hooks.closeLauncher?.();
									await browser.shareToManifest(mf, payload);
								})
							]
						: [])
				])
			],
			activate: () => browser.launchManifestApp(mf)
		});
	};

	const buildManifestShortcutResult = (
		mf: BrowserAppManifest,
		sc: BrowserManifestShortcut,
		idx: number,
		score: number
	): BrowserLauncherResult => {
		const appLabel = mf.shortName || mf.name;
		return webResult({
			id: `browser-app-shortcut:${mf.origin}:${idx}:${sc.url}`,
			provider: 'browser-webapps',
			title: sc.name,
			subtitle: sc.description ? `${appLabel} · ${sc.description}` : `${appLabel} · ${mf.hostname}`,
			copyValue: sc.url,
			iconPath: sc.iconPath ?? mf.iconPath,
			fallbackIcon: 'Bolt',
			score,
			accessories: [{ tag: { value: 'Shortcut', color: 'green' } }],
			panelTitle: `${appLabel} · ${sc.name}`,
			panelItems: [
				closeAct(`browser-sc-run:${mf.origin}:${idx}`, `Open ${sc.name}`, 'Bolt', () => browser.launchManifestApp(mf, { url: sc.url })),
				closeAct(`browser-sc-win:${mf.origin}:${idx}`, 'Open in New Window', 'AppWindow', () => browser.launchManifestApp(mf, { url: sc.url, newWindow: true }), SC_NEW_WIN),
				closeAct(`browser-sc-app:${mf.origin}:${idx}`, `Open ${appLabel}`, 'Globe', () => browser.launchManifestApp(mf)),
				copyAct(`browser-sc-copy:${mf.origin}:${idx}`, 'Copy Shortcut URL', sc.url)
			],
			activate: () => browser.launchManifestApp(mf, { url: sc.url })
		});
	};

	const buildShareTargetResult = (mf: BrowserAppManifest, shareText: string, score: number): BrowserLauncherResult => {
		const appLabel = mf.shortName || mf.name;
		const cleanText = shareText.trim();
		const runShare = async (newWindow = false): Promise<void> => {
			const payload: BrowserSharePayload | null = cleanText
				? /^https?:\/\/\S+$/i.test(cleanText)
					? { url: cleanText }
					: { text: cleanText }
				: await readClipboardSharePayload();
			if (payload) await browser.shareToManifest(mf, payload, { newWindow });
		};
		return webResult({
			id: `browser-share:${mf.origin}`,
			provider: 'browser-webapps',
			title: `Share to ${appLabel}`,
			subtitle: cleanText
				? `Send "${cleanText.length > 60 ? `${cleanText.slice(0, 59)}…` : cleanText}"`
				: 'Send clipboard text or URL',
			copyValue: mf.startUrl,
			iconPath: mf.iconPath,
			fallbackIcon: 'ArrowUpRight',
			score,
			accessories: [{ tag: { value: 'Share', color: 'orange' } }],
			panelTitle: `Share to ${appLabel}`,
			panelItems: [
				closeAct(`browser-share-go:${mf.origin}`, `Share to ${appLabel}`, 'ArrowUpRight', () => runShare(false)),
				closeAct(`browser-share-win:${mf.origin}`, 'Share in New Window', 'AppWindow', () => runShare(true), SC_NEW_WIN)
			],
			activate: () => runShare(false)
		});
	};

	const buildProtocolResult = (rawUri: string, proto: BrowserProtocolResolution, score: number): BrowserLauncherResult => {
		const openProto = (newWindow = false) => browser.openProtocolUri(rawUri, { newWindow }).then(() => undefined);
		return webResult({
			id: `browser-proto:${proto.protocol}:${rawUri}`,
			provider: 'browser-webapps',
			title: `Open in ${proto.appName}`,
			subtitle: `${proto.protocol.toUpperCase()} · ${rawUri}`,
			copyValue: proto.url,
			iconPath: proto.iconPath,
			fallbackIcon: 'Globe',
			score,
			accessories: [{ tag: { value: proto.protocol, color: 'blue' } }],
			panelTitle: `${proto.protocol.toUpperCase()} · ${proto.appName}`,
			panelItems: [
				closeAct(`browser-proto-open:${rawUri}`, `Open in ${proto.appName}`, 'Globe', () => openProto(false)),
				closeAct(`browser-proto-win:${rawUri}`, 'Open as App Window', 'AppWindow', () => openProto(true), SC_NEW_WIN),
				copyAct(`browser-proto-copy-url:${rawUri}`, 'Copy Target URL', proto.url)
			],
			activate: () => openProto(false)
		});
	};

	const bookmarksSubProvider: BrowserLauncherProvider = {
		id: 'browser-bookmarks',
		name: 'Browser Bookmarks',
		categories: ['web'],
		priority: 85,
		search: async (text, _category, signal): Promise<BrowserLauncherResult[]> => {
			if (!browser.connected || signal?.aborted || typeof browser.listBookmarks !== 'function') return [];
			const { scope, queryBody } = parseSearchScope(text);
			if (scope !== 'bookmarks' && !(scope === 'all' && queryBody.length >= 2)) return [];
			const bookmarks = await browser.listBookmarks().catch(() => null);
			if (signal?.aborted || !Array.isArray(bookmarks)) return [];
			return rankTop(
				bookmarks,
				scope === 'bookmarks' ? 16 : 6,
				(bm, i) => {
					if (scope === 'bookmarks' && !queryBody) return 860 - i;
					const best = bestFuzzy(queryBody, [bm.title, 1], [bm.url, 0.88], [bm.folder, 0.8]);
					return best > 0 ? (scope === 'bookmarks' ? best + 180 : Math.round(best * 0.84)) : 0;
				},
				buildBookmarkResult
			);
		}
	};

	const historySubProvider: BrowserLauncherProvider = {
		id: 'browser-history',
		name: 'Browser History',
		categories: ['web'],
		priority: 85,
		search: async (text, _category, signal): Promise<BrowserLauncherResult[]> => {
			if (!browser.connected || signal?.aborted || typeof browser.searchHistory !== 'function') return [];
			const { scope, queryBody } = parseSearchScope(text);
			if (scope !== 'history' && !(scope === 'all' && queryBody.length >= 3)) return [];
			if (!(await waitAbortable(scope === 'history' ? 35 : 85, signal)) || signal?.aborted) return [];
			const entries = await browser.searchHistory(queryBody, 40).catch(() => null);
			if (signal?.aborted || !Array.isArray(entries)) return [];

			const deduped = new Map<string, BrowserHistoryEntry>();
			for (const entry of entries) {
				const key = canonicalizeUrl(entry.url) || entry.url;
				const prev = deduped.get(key);
				if (!prev) {
					deduped.set(key, entry);
					continue;
				}
				const prevTime = prev.lastVisitTime ?? 0;
				const curTime = entry.lastVisitTime ?? 0;
				const winner = curTime >= prevTime ? entry : prev;
				const loser = winner === entry ? prev : entry;
				deduped.set(key, {
					...winner,
					title: winner.title && winner.title !== winner.url ? winner.title : loser.title || winner.title,
					iconPath: winner.iconPath || loser.iconPath,
					visitCount: Math.max(prev.visitCount || 0, entry.visitCount || 0),
					lastVisitTime: Math.max(prevTime, curTime)
				});
			}

			const nowMs = Date.now();
			return rankTop(
				[...deduped.values()],
				scope === 'history' ? 16 : 6,
				(entry) => {
					const ageDays = entry.lastVisitTime && entry.lastVisitTime > 0 ? Math.max(0, (nowMs - entry.lastVisitTime) / 86_400_000) : 30;
					const recency = Math.round(60 * Math.exp(-ageDays / 10));
					const freq = Math.min(28, Math.round(Math.log2(1 + (entry.visitCount || 0)) * 6));
					if (!queryBody) return 760 + recency + Math.round(freq * 0.5);
					const best = bestFuzzy(queryBody, [entry.title, 1], [entry.hostname, 0.9], [formatCleanUrl(entry.url), 0.82]);
					if (best <= 0) return 0;
					const base = best + recency + freq;
					return scope === 'history' ? base + 150 : Math.round(base * 0.72);
				},
				buildHistoryResult
			);
		}
	};

	return {
		id: 'browser-webapps',
		name: 'Browser & Web Apps',
		categories: ['web', 'app'],
		priority: 85,
		subProviders: [bookmarksSubProvider, historySubProvider],
		search: (text: string, category?: string, signal?: AbortSignal): BrowserLauncherResult[] => {
			if (signal?.aborted || (category && category !== 'web' && category !== 'app')) return [];

			const trimmed = String(text ?? '').trim();
			const { scope, explicitPrefix, queryBody } = parseSearchScope(trimmed);
			const out: BrowserLauncherResult[] = [];

			// 1. Live Browser Omnibox URL, Open Tabs, Recently Closed Sessions, Downloads
			if ((!category || category === 'web') && browser.connected) {
				if (scope === 'all' && typeof browser.navigate === 'function') {
					const normalizedUrl = looksLikeNavigableUrl(trimmed);
					if (normalizedUrl) out.push(buildUrlResult(normalizedUrl));
				}

				if ((scope === 'tabs' || (scope === 'all' && queryBody.length >= 2)) && Array.isArray(browser.tabs)) {
					out.push(
						...rankTop(
							browser.tabs,
							explicitPrefix ? 24 : 8,
							(tab, i) => {
								if (!queryBody) return (tab.focused ? 960 : tab.active ? 920 : 880) - i;
								const best = bestFuzzy(queryBody, [tab.title, 1], [tab.siteName, 0.95], [tab.hostname, 0.92], [tab.url, 0.85]);
								return best > 0 ? (explicitPrefix ? best + 200 : Math.round(best * 0.92) + (tab.audible ? 20 : 0)) : 0;
							},
							buildTabResult
						)
					);
				}

				if ((scope === 'closed' || (scope === 'all' && queryBody.length >= 2)) && Array.isArray(browser.recentSessions)) {
					const reopenIntent =
						scope === 'all' && (/^reopen\b/i.test(queryBody) || fuzzyScore(queryBody, 'reopen closed tab') >= 620);
					out.push(
						...rankTop(
							browser.recentSessions,
							scope === 'closed' ? 16 : 4,
							(session, i) => {
								if (scope === 'closed' && !queryBody) return 880 - i * 10;
								if (reopenIntent) return 760 - i * 10;
								const best = bestFuzzy(queryBody, [session.title, 1], [session.hostname, 0.9], [session.url, 0.85]);
								return best > 0 ? (scope === 'closed' ? best + 180 : Math.round(best * 0.78)) : 0;
							},
							buildSessionResult
						)
					);
				}

				if (scope === 'downloads' && Array.isArray(browser.downloads)) {
					out.push(
						...rankTop(
							browser.downloads,
							16,
							(dl, i) => {
								if (!queryBody) return (dl.state === 'in_progress' ? 920 : 840) - i * 5;
								const best = bestFuzzy(queryBody, [dl.basename, 1], [dl.filename, 0.85], [dl.url, 0.7]);
								return best > 0 ? best + 190 : 0;
							},
							buildDownloadResult
						)
					);
				}
			}

			if (scope !== 'all' && scope !== 'apps' && scope !== 'share') return out;
			if (category === 'app' && scope === 'all' && queryBody.length < 2) return out;

			const manifests = Array.isArray(browser.manifests) ? browser.manifests : [];

			// 2. Protocol URI Routing (mailto:, webcal:, cal:, geo:, docs:, tel:, manifest handlers)
			if (scope === 'all' && trimmed.includes(':') && !/^https?:/i.test(trimmed) && typeof browser.resolveProtocolUri === 'function') {
				const protoRes = browser.resolveProtocolUri(trimmed);
				if (protoRes) out.push(buildProtocolResult(trimmed, protoRes, 1080));
			}

			// 3. Web App Manifests & Shortcuts (`app:`/`apps:`/`wa:`/`webapp:` or root query >= 2)
			if (manifests.length > 0 && (scope === 'apps' || (scope === 'all' && queryBody.length >= 2))) {
				out.push(
					...rankTop(
						manifests,
						scope === 'apps' ? 20 : 6,
						(mf, i) => {
							const boost = isLikelyManifestWebApp(mf) ? 50 : 0;
							if (scope === 'apps' && !queryBody) return 880 + boost - i * 4;
							const best = bestFuzzy(
								queryBody,
								[mf.name, 1],
								[mf.shortName, 1],
								[mf.hostname, 0.92],
								[mf.description, 0.75],
								[mf.categories.length > 0 ? mf.categories.join(' ') : null, 0.8]
							);
							return best > 0 ? (scope === 'apps' ? best + 210 : Math.round(best * 0.9)) + boost : 0;
						},
						buildManifestAppResult
					)
				);

				if (queryBody.length >= (scope === 'apps' ? 1 : 2)) {
					const shortcutEntries = manifests.flatMap((mf) => mf.shortcuts.map((sc, sIdx) => ({ mf, sc, sIdx })));
					out.push(
						...rankTop(
							shortcutEntries,
							scope === 'apps' ? 16 : 6,
							({ mf, sc }) => {
								const best = bestFuzzy(
									queryBody,
									[sc.name, 1],
									[sc.shortName, 1],
									[`${mf.shortName || mf.name} ${sc.name}`, 0.95],
									[sc.description, 0.72]
								);
								return best > 0 ? (scope === 'apps' ? best + 195 : Math.round(best * 0.86)) : 0;
							},
							({ mf, sc, sIdx }, score) => buildManifestShortcutResult(mf, sc, sIdx, score)
						)
					);
				}
			}

			// 4. Web Share Targets (`share:` prefix or `share <payload>`)
			const shareIntentMatch = /^share\s+(.+)$/i.exec(queryBody);
			if (manifests.length > 0 && (scope === 'share' || (scope === 'all' && Boolean(shareIntentMatch)))) {
				const shareText = scope === 'share' ? queryBody : (shareIntentMatch?.[1] ?? '').trim();
				out.push(
					...rankTop(
						manifests.filter((m) => m.shareTarget !== null),
						10,
						(mf, i) => {
							const base = (scope === 'share' ? 920 : 790) - i * 5;
							return base + (shareText ? Math.round(bestFuzzy(shareText, [mf.name, 1], [mf.shortName, 1]) * 0.25) : 0);
						},
						(mf, score) => buildShareTargetResult(mf, shareText, score)
					)
				);
			}

			return out;
		}
	};
}

/** Alias for {@link createBrowserWebAppsLauncherProvider}. */
export const createBrowserLauncherProvider = createBrowserWebAppsLauncherProvider;
