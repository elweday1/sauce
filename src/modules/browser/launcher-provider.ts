import { clipboard } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import type {
	BrowserAppManifest,
	BrowserContract,
	BrowserManifestShortcut,
	BrowserProtocolResolution,
	BrowserSharePayload
} from './types.ts';
import { ensureWebAppDesktopEntry } from './webapp-desktop.ts';

type KeyModifier = 'cmd' | 'ctrl' | 'opt' | 'alt' | 'shift' | 'super';

interface ProviderAction {
	readonly kind: 'action';
	readonly id: string;
	readonly title: string;
	readonly icon?: string;
	readonly shortcut?: { modifiers: KeyModifier[]; key: string };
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
	readonly accessories?: ReadonlyArray<
		{ readonly text?: string; readonly tag?: { readonly value: string; readonly color?: string } }
	>;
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
	search(text: string, category?: string, signal?: AbortSignal): BrowserLauncherResult[];
}

export interface LauncherRegistryBridge {
	registerProvider?(provider: BrowserLauncherProvider): () => void;
}

export interface BrowserLauncherProviderHooks {
	readonly closeLauncher?: () => void;
	readonly toggleDockPin?: (desktopId: string) => void;
}

type WebAppScopeKind = 'all' | 'apps' | 'share' | 'builtin-browser-subscope';

function parseWebAppSearchScope(raw: string): {
	scope: WebAppScopeKind;
	queryBody: string;
} {
	const trimmed = String(raw ?? '').trim();
	const match =
		/^(t|tab|tabs|bm|bookmark|bookmarks|h|hist|history|closed|reopen|dl|download|downloads|app|apps|wa|webapp|share):(.*)$/i.exec(
			trimmed
		);
	if (!match) {
		return { scope: 'all', queryBody: trimmed };
	}
	const prefix = match[1]!.toLowerCase();
	const queryBody = (match[2] ?? '').trim();
	if (prefix === 'app' || prefix === 'apps' || prefix === 'wa' || prefix === 'webapp') {
		return { scope: 'apps', queryBody };
	}
	if (prefix === 'share') {
		return { scope: 'share', queryBody };
	}
	return { scope: 'builtin-browser-subscope', queryBody };
}

function scoreSingleToken(token: string, target: string): number {
	const q = token.toLowerCase();
	const t = target.toLowerCase();

	if (t === q) return 1000;
	if (t.startsWith(q)) return 860 - Math.min(80, t.length - q.length);

	const subIdx = t.indexOf(q);
	if (subIdx >= 0) {
		const prev = target[subIdx - 1];
		const isBoundary =
			prev === ' ' ||
			prev === '-' ||
			prev === '_' ||
			prev === '.' ||
			prev === '/' ||
			(target[subIdx] >= 'A' && target[subIdx] <= 'Z');
		return (isBoundary ? 740 : 620) - Math.min(100, subIdx * 2);
	}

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

function fuzzyScore(query: string, target: string): number {
	const trimmed = query.trim();
	if (!trimmed || !target) return 0;
	const tokens = trimmed.split(/\s+/).filter(Boolean);
	if (tokens.length === 1) {
		return scoreSingleToken(tokens[0]!, target);
	}
	let total = 0;
	for (const tok of tokens) {
		const s = scoreSingleToken(tok, target);
		if (s <= 0) return 0;
		total += s;
	}
	return Math.round(total / tokens.length);
}

function safeExistingIconPath(iconPath: string | null | undefined): string | undefined {
	if (typeof iconPath !== 'string') return undefined;
	const clean = iconPath.trim();
	if (!clean) return undefined;
	return existsSync(clean) ? clean : undefined;
}

async function readClipboardSharePayload(): Promise<BrowserSharePayload | null> {
	if (typeof clipboard.readText !== 'function') return null;
	const raw = await clipboard.readText().catch(() => null);
	const text = String(raw ?? '').trim();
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

function launchManifestTarget(
	browser: BrowserContract,
	manifest: BrowserAppManifest,
	opts?: { url?: string; newWindow?: boolean }
): Promise<void> {
	return browser.launchManifestApp(manifest, opts);
}

function buildManifestAppResult(
	browser: BrowserContract,
	hooks: BrowserLauncherProviderHooks,
	manifest: BrowserAppManifest,
	score: number
): BrowserLauncherResult {
	const safeIcon = safeExistingIconPath(manifest.iconPath);
	const appTitle = manifest.shortName || manifest.name;
	const subtitle = manifest.description
		? `${manifest.hostname} · ${manifest.description}`
		: manifest.hostname;

	const panelItems: ProviderActionEntry[] = [
		{
			kind: 'action',
			id: `browser-app-open:${manifest.origin}`,
			title: `Open ${appTitle}`,
			icon: 'Globe',
			actionType: 'callback',
			onAction: () => {
				hooks.closeLauncher?.();
				return launchManifestTarget(browser, manifest);
			}
		},
		{
			kind: 'action',
			id: `browser-app-win:${manifest.origin}`,
			title: 'Open as App Window',
			icon: 'AppWindow',
			shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
			actionType: 'callback',
			onAction: () => {
				hooks.closeLauncher?.();
				return browser.openAppWindow(manifest.startUrl);
			}
		}
	];

	if (manifest.shortcuts.length > 0) {
		panelItems.push({
			kind: 'section',
			id: `browser-app-sec-shortcuts:${manifest.origin}`,
			title: 'App Shortcuts',
			items: manifest.shortcuts.slice(0, 10).map((sc, idx) => {
				const scIcon = safeExistingIconPath(sc.iconPath ?? manifest.iconPath);
				return {
					kind: 'action' as const,
					id: `browser-app-sc:${manifest.origin}:${idx}`,
					title: sc.name,
					icon: scIcon ?? 'Bolt',
					actionType: 'callback' as const,
					onAction: () => {
						hooks.closeLauncher?.();
						return launchManifestTarget(browser, manifest, { url: sc.url });
					}
				};
			})
		});
	}

	const manageItems: ProviderAction[] = [
		{
			kind: 'action',
			id: `browser-app-pin:${manifest.origin}`,
			title: 'Pin Web App to Dock',
			icon: 'Pin',
			actionType: 'callback',
			onAction: () => {
				const desktopId = ensureWebAppDesktopEntry(manifest);
				if (desktopId) {
					hooks.toggleDockPin?.(desktopId);
				}
				hooks.closeLauncher?.();
			}
		},
		{
			kind: 'action',
			id: `browser-app-copy:${manifest.origin}`,
			title: 'Copy App URL',
			icon: 'CopyClipboard',
			shortcut: { modifiers: ['ctrl'], key: 'c' },
			actionType: 'copyToClipboard',
			content: manifest.startUrl
		}
	];
	if (manifest.shareTarget) {
		manageItems.push({
			kind: 'action',
			id: `browser-app-share:${manifest.origin}`,
			title: `Share Clipboard to ${appTitle}`,
			icon: 'ArrowUpRight',
			actionType: 'callback',
			onAction: async () => {
				const payload = await readClipboardSharePayload();
				if (!payload) return;
				hooks.closeLauncher?.();
				await browser.shareToManifest(manifest, payload);
			}
		});
	}
	panelItems.push({
		kind: 'section',
		id: `browser-app-sec-manage:${manifest.origin}`,
		title: 'Manage',
		items: manageItems
	});

	return {
		id: `browser-app:${manifest.origin}`,
		provider: 'browser-webapps',
		title: appTitle,
		subtitle,
		copyValue: manifest.startUrl,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'AppWindow',
		score,
		category: 'web',
		accessories: [
			...(manifest.shortcuts.length > 0
				? [{ text: `${manifest.shortcuts.length} shortcuts` }]
				: []),
			{ tag: { value: 'Web App', color: 'purple' } }
		],
		actionPanel: {
			title: manifest.name || appTitle,
			items: panelItems
		},
		activate: () => launchManifestTarget(browser, manifest)
	};
}

function buildManifestShortcutResult(
	browser: BrowserContract,
	hooks: BrowserLauncherProviderHooks,
	manifest: BrowserAppManifest,
	shortcut: BrowserManifestShortcut,
	idx: number,
	score: number
): BrowserLauncherResult {
	const safeIcon = safeExistingIconPath(shortcut.iconPath ?? manifest.iconPath);
	const appLabel = manifest.shortName || manifest.name;
	const subtitle = shortcut.description
		? `${appLabel} · ${shortcut.description}`
		: `${appLabel} · ${manifest.hostname}`;

	return {
		id: `browser-app-shortcut:${manifest.origin}:${idx}:${shortcut.url}`,
		provider: 'browser-webapps',
		title: shortcut.name,
		subtitle,
		copyValue: shortcut.url,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'Bolt',
		score,
		category: 'web',
		accessories: [{ tag: { value: 'Shortcut', color: 'green' } }],
		actionPanel: {
			title: `${appLabel} · ${shortcut.name}`,
			items: [
				{
					kind: 'action',
					id: `browser-sc-run:${manifest.origin}:${idx}`,
					title: `Open ${shortcut.name}`,
					icon: 'Bolt',
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return launchManifestTarget(browser, manifest, { url: shortcut.url });
					}
				},
				{
					kind: 'action',
					id: `browser-sc-win:${manifest.origin}:${idx}`,
					title: 'Open in New Window',
					icon: 'AppWindow',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return launchManifestTarget(browser, manifest, {
							url: shortcut.url,
							newWindow: true
						});
					}
				},
				{
					kind: 'action',
					id: `browser-sc-app:${manifest.origin}:${idx}`,
					title: `Open ${appLabel}`,
					icon: 'Globe',
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return launchManifestTarget(browser, manifest);
					}
				},
				{
					kind: 'action',
					id: `browser-sc-copy:${manifest.origin}:${idx}`,
					title: 'Copy Shortcut URL',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					actionType: 'copyToClipboard',
					content: shortcut.url
				}
			]
		},
		activate: () => launchManifestTarget(browser, manifest, { url: shortcut.url })
	};
}

function buildShareTargetResult(
	browser: BrowserContract,
	hooks: BrowserLauncherProviderHooks,
	manifest: BrowserAppManifest,
	shareText: string,
	score: number
): BrowserLauncherResult {
	const safeIcon = safeExistingIconPath(manifest.iconPath);
	const appLabel = manifest.shortName || manifest.name;
	const cleanText = shareText.trim();
	const subtitle = cleanText
		? `Send "${cleanText.length > 60 ? `${cleanText.slice(0, 59)}…` : cleanText}"`
		: 'Send clipboard text or URL';

	const runShare = async (newWindow = false): Promise<void> => {
		const payload: BrowserSharePayload | null = cleanText
			? /^https?:\/\/\S+$/i.test(cleanText)
				? { url: cleanText }
				: { text: cleanText }
			: await readClipboardSharePayload();
		if (!payload) return;
		await browser.shareToManifest(manifest, payload, { newWindow });
	};

	return {
		id: `browser-share:${manifest.origin}`,
		provider: 'browser-webapps',
		title: `Share to ${appLabel}`,
		subtitle,
		copyValue: manifest.startUrl,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'ArrowUpRight',
		score,
		category: 'web',
		accessories: [{ tag: { value: 'Share', color: 'orange' } }],
		actionPanel: {
			title: `Share to ${appLabel}`,
			items: [
				{
					kind: 'action',
					id: `browser-share-go:${manifest.origin}`,
					title: `Share to ${appLabel}`,
					icon: 'ArrowUpRight',
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return runShare(false);
					}
				},
				{
					kind: 'action',
					id: `browser-share-win:${manifest.origin}`,
					title: 'Share in New Window',
					icon: 'AppWindow',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return runShare(true);
					}
				}
			]
		},
		activate: () => runShare(false)
	};
}

function buildProtocolResult(
	browser: BrowserContract,
	hooks: BrowserLauncherProviderHooks,
	rawUri: string,
	proto: BrowserProtocolResolution,
	score: number
): BrowserLauncherResult {
	const safeIcon = safeExistingIconPath(proto.iconPath);
	const openProto = async (newWindow = false): Promise<void> => {
		await browser.openProtocolUri(rawUri, { newWindow });
	};

	return {
		id: `browser-proto:${proto.protocol}:${rawUri}`,
		provider: 'browser-webapps',
		title: `Open in ${proto.appName}`,
		subtitle: `${proto.protocol.toUpperCase()} · ${rawUri}`,
		copyValue: proto.url,
		...(safeIcon ? { icon: safeIcon } : {}),
		irIcon: safeIcon ?? 'Globe',
		score,
		category: 'web',
		accessories: [{ tag: { value: proto.protocol, color: 'blue' } }],
		actionPanel: {
			title: `${proto.protocol.toUpperCase()} · ${proto.appName}`,
			items: [
				{
					kind: 'action',
					id: `browser-proto-open:${rawUri}`,
					title: `Open in ${proto.appName}`,
					icon: 'Globe',
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return openProto(false);
					}
				},
				{
					kind: 'action',
					id: `browser-proto-win:${rawUri}`,
					title: 'Open as App Window',
					icon: 'AppWindow',
					shortcut: { modifiers: ['ctrl', 'shift'], key: 'return' },
					actionType: 'callback',
					onAction: () => {
						hooks.closeLauncher?.();
						return openProto(true);
					}
				},
				{
					kind: 'action',
					id: `browser-proto-copy-url:${rawUri}`,
					title: 'Copy Target URL',
					icon: 'CopyClipboard',
					shortcut: { modifiers: ['ctrl'], key: 'c' },
					actionType: 'copyToClipboard',
					content: proto.url
				}
			]
		},
		activate: () => openProto(false)
	};
}

/**
 * Creates a standalone dynamic launcher `SearchProvider` owned by the `browser` module for
 * Web App Manifests (`apps:`/`wa:`), App Shortcuts, Web Share Targets (`share:`), and Protocol URIs.
 */
export function createBrowserWebAppsLauncherProvider(
	browser: BrowserContract,
	hooks: BrowserLauncherProviderHooks = {}
): BrowserLauncherProvider {
	return {
		id: 'browser-webapps',
		name: 'Web Apps & Handlers',
		categories: ['web', 'app'],
		priority: 85,
		search: (text: string, category?: string, signal?: AbortSignal): BrowserLauncherResult[] => {
			if (signal?.aborted) return [];
			if (category && category !== 'web' && category !== 'app') return [];

			const trimmed = String(text ?? '').trim();
			const { scope, queryBody } = parseWebAppSearchScope(trimmed);
			if (scope === 'builtin-browser-subscope') return [];
			if (category === 'app' && scope === 'all' && queryBody.length < 2) return [];

			const manifests = Array.isArray(browser.manifests) ? browser.manifests : [];
			const out: BrowserLauncherResult[] = [];

			// 1. Protocol URI Routing (mailto:, webcal:, cal:, geo:, docs:, tel:, manifest handlers)
			if (
				scope === 'all' &&
				trimmed.includes(':') &&
				!/^https?:/i.test(trimmed)
			) {
				const protoRes = browser.resolveProtocolUri(trimmed);
				if (protoRes) {
					out.push(buildProtocolResult(browser, hooks, trimmed, protoRes, 1080));
				}
			}

			// 2. Web App Manifests & Shortcuts (`app:` / `apps:` / `wa:` / `webapp:` or root query >= 2)
			if (manifests.length > 0 && (scope === 'apps' || (scope === 'all' && queryBody.length >= 2))) {
				const appMatches: BrowserLauncherResult[] = [];
				const shortcutMatches: BrowserLauncherResult[] = [];
				for (let i = 0; i < manifests.length; i++) {
					const mf = manifests[i]!;
					const webAppBoost = isLikelyManifestWebApp(mf) ? 50 : 0;
					let appScore: number;
					if (scope === 'apps' && !queryBody) {
						appScore = 880 + webAppBoost - i * 4;
					} else {
						const nameScore = fuzzyScore(queryBody, mf.name);
						const shortScore = mf.shortName ? fuzzyScore(queryBody, mf.shortName) : 0;
						const hostScore = Math.round(fuzzyScore(queryBody, mf.hostname) * 0.92);
						const descScore = mf.description
							? Math.round(fuzzyScore(queryBody, mf.description) * 0.75)
							: 0;
						const catScore =
							mf.categories.length > 0
								? Math.round(fuzzyScore(queryBody, mf.categories.join(' ')) * 0.8)
								: 0;
						const best = Math.max(nameScore, shortScore, hostScore, descScore, catScore);
						appScore =
							best > 0
								? (scope === 'apps' ? best + 210 : Math.round(best * 0.9)) + webAppBoost
								: 0;
					}
					if (appScore > 0) {
						appMatches.push(buildManifestAppResult(browser, hooks, mf, appScore));
					}

					if (queryBody.length >= (scope === 'apps' ? 1 : 2) && mf.shortcuts.length > 0) {
						const appLabel = mf.shortName || mf.name;
						for (let sIdx = 0; sIdx < mf.shortcuts.length; sIdx++) {
							const sc = mf.shortcuts[sIdx]!;
							const sName = fuzzyScore(queryBody, sc.name);
							const sShort = sc.shortName ? fuzzyScore(queryBody, sc.shortName) : 0;
							const sCombined = Math.round(fuzzyScore(queryBody, `${appLabel} ${sc.name}`) * 0.95);
							const sDesc = sc.description
								? Math.round(fuzzyScore(queryBody, sc.description) * 0.72)
								: 0;
							const bestSc = Math.max(sName, sShort, sCombined, sDesc);
							if (bestSc <= 0) continue;
							const scScore = scope === 'apps' ? bestSc + 195 : Math.round(bestSc * 0.86);
							shortcutMatches.push(
								buildManifestShortcutResult(browser, hooks, mf, sc, sIdx, scScore)
							);
						}
					}
				}
				appMatches.sort((a, b) => b.score - a.score);
				shortcutMatches.sort((a, b) => b.score - a.score);
				out.push(...appMatches.slice(0, scope === 'apps' ? 20 : 6));
				out.push(...shortcutMatches.slice(0, scope === 'apps' ? 16 : 6));
			}

			// 3. Web Share Targets (`share:` prefix or `share <payload>`)
			const shareIntentMatch = /^share\s+(.+)$/i.exec(queryBody);
			if (
				manifests.length > 0 &&
				(scope === 'share' || (scope === 'all' && Boolean(shareIntentMatch)))
			) {
				const sharePayloadText =
					scope === 'share' ? queryBody : (shareIntentMatch?.[1] ?? '').trim();
				const shareMatches: BrowserLauncherResult[] = [];
				const shareables = manifests.filter((m) => m.shareTarget !== null);
				for (let i = 0; i < shareables.length; i++) {
					const mf = shareables[i]!;
					const base = (scope === 'share' ? 920 : 790) - i * 5;
					const nameBoost = sharePayloadText
						? Math.round(
								Math.max(
									fuzzyScore(sharePayloadText, mf.name),
									fuzzyScore(sharePayloadText, mf.shortName || '')
								) * 0.25
							)
						: 0;
					shareMatches.push(
						buildShareTargetResult(browser, hooks, mf, sharePayloadText, base + nameBoost)
					);
				}
				shareMatches.sort((a, b) => b.score - a.score);
				out.push(...shareMatches.slice(0, 10));
			}

			return out;
		}
	};
}
