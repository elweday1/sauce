import { clipboard } from '#sys/desktop';
import { existsSync } from '#sys/fs';
import type {
	ContextMenuItem,
	WindowAudioDecoration,
	WindowDecoration,
	WindowDecorationTarget,
	WindowDecorator
} from '#ui';
import type { BrowserAppManifest, BrowserContract, BrowserTabInfo } from './types.ts';
import { ensureWebAppDesktopEntry } from './webapp-desktop.ts';

const KNOWN_SITE_NAMES: Record<string, string> = {
	youtube: 'YouTube',
	github: 'GitHub',
	gitlab: 'GitLab',
	linkedin: 'LinkedIn',
	chatgpt: 'ChatGPT',
	openai: 'OpenAI',
	whatsapp: 'WhatsApp',
	stackoverflow: 'Stack Overflow'
};

function normalizeHostname(rawHostname?: string | null, fallbackUrl?: string | null): string | null {
	let host = rawHostname?.trim().toLowerCase() || '';
	if (!host && fallbackUrl) {
		try {
			const parsed = new URL(fallbackUrl);
			if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
				host = parsed.hostname.toLowerCase();
			}
		} catch {
			return null;
		}
	}
	if (!host) return null;
	const stripped = host.replace(/^(www|m)\./, '').replace(/\.$/, '');
	return stripped || host;
}

function deriveSiteName(hostname: string, rawSiteName?: string | null): string {
	const cleanSiteName = rawSiteName?.trim();
	if (cleanSiteName && cleanSiteName.toLowerCase() !== hostname.toLowerCase()) {
		return cleanSiteName;
	}
	const primary = hostname.split('.')[0]?.toLowerCase() || '';
	if (!primary) return hostname || 'Web App';
	const known = KNOWN_SITE_NAMES[primary];
	if (known) return known;
	return primary
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(' ');
}

function synthesizeSiteManifest(tab: BrowserTabInfo): BrowserAppManifest | null {
	const rawUrl = tab.url?.trim();
	if (!rawUrl) return null;
	let parsed: URL;
	try {
		parsed = new URL(rawUrl);
	} catch {
		return null;
	}
	if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;

	const origin = parsed.origin;
	const hostname = normalizeHostname(tab.hostname, rawUrl) ?? parsed.hostname.toLowerCase();
	const siteName = deriveSiteName(hostname, tab.siteName);
	const rawTabIcon = tab.iconPath?.trim() || null;
	const iconPath = rawTabIcon && existsSync(rawTabIcon) ? rawTabIcon : null;

	return {
		origin,
		hostname,
		manifestUrl: '',
		id: origin,
		name: siteName,
		shortName: siteName,
		description: `${siteName} (${hostname})`,
		startUrl: origin,
		scope: `${origin}/`,
		display: 'standalone',
		themeColor: tab.themeColor ?? null,
		backgroundColor: null,
		iconUrl: tab.favIconUrl || '',
		iconPath,
		iconMaskable: false,
		categories: [],
		shortcuts: [],
		shareTarget: null,
		protocolHandlers: [],
		updatedAtMs: Date.now()
	};
}

function resolveTarget(
	browser: BrowserContract,
	win: WindowDecorationTarget
): { tab: BrowserTabInfo | null; manifest: BrowserAppManifest | null } {
	const hint = {
		id: win.id,
		...(win.title ? { title: win.title } : {}),
		...(win.appId ? { appId: win.appId } : {})
	};
	const tab = browser.connected ? browser.findTabForWindow(hint) : null;
	const manifest =
		(tab?.url ? browser.findManifestForUrl(tab.url) : null) ??
		browser.findManifestForWindow(hint);
	return { tab, manifest };
}

/**
 * Creates a `#ui` {@link WindowDecorator} owned by `browser` to expose page metadata, tab audio,
 * web app icons, theme tints, badges, Wake Lock indicators, page controls, and manifest actions
 * without any `browser` dependency in `dock` or `tab-bar`.
 */
export function createBrowserWindowDecorator(
	browser: BrowserContract,
	onPinDesktopApp?: (desktopId: string) => void
): WindowDecorator {
	return {
		id: 'browser',
		decorate(win: WindowDecorationTarget): WindowDecoration | null {
			void browser.manifests;
			void browser.tabs;

			const { tab, manifest } = resolveTarget(browser, win);
			if (!tab && !manifest) return null;

			const rawManifestIcon = manifest?.iconPath?.trim() || null;
			const manifestIcon = rawManifestIcon && existsSync(rawManifestIcon) ? rawManifestIcon : null;
			const rawTabIcon = tab?.iconPath?.trim() || null;
			const tabIcon = rawTabIcon && existsSync(rawTabIcon) ? rawTabIcon : null;
			const iconPath = manifestIcon || tabIcon || null;

			const subtitle =
				normalizeHostname(tab?.hostname, tab?.url) ||
				normalizeHostname(manifest?.hostname, manifest?.origin) ||
				null;
			const loading = Boolean(tab?.loading);
			const themeColor =
				browser.tabThemeTint !== false
					? (tab?.themeColor ?? manifest?.themeColor ?? null)
					: null;
			const badgeCount =
				typeof tab?.badgeCount === 'number' && tab.badgeCount > 0
					? Math.round(tab.badgeCount)
					: 0;
			const badgeDot = Boolean(tab?.badgeFlag && badgeCount === 0);
			const statusIcon = tab?.wakeLockActive ? 'visibility' : null;
			const statusTooltip = tab?.wakeLockActive
				? 'Keeping screen awake (Web Wake Lock)'
				: null;

			const audio: WindowAudioDecoration | null = tab
				? {
						owned: true,
						audible: Boolean(tab.audible),
						muted: Boolean(tab.muted),
						label: 'Tab',
						toggleMute: () => browser.tabAction(tab.id, 'mute_toggle')
					}
				: null;

			if (
				!iconPath &&
				!subtitle &&
				!loading &&
				!themeColor &&
				badgeCount === 0 &&
				!badgeDot &&
				!statusIcon &&
				!audio
			) {
				return null;
			}

			return {
				...(iconPath ? { iconPath } : {}),
				...(subtitle ? { subtitle } : {}),
				...(loading ? { loading } : {}),
				...(themeColor ? { themeColor } : {}),
				...(badgeCount > 0 ? { badgeCount } : {}),
				...(badgeDot ? { badgeDot } : {}),
				...(statusIcon ? { statusIcon, ...(statusTooltip ? { statusTooltip } : {}) } : {}),
				...(audio ? { audio } : {})
			};
		},

		menuItems(win: WindowDecorationTarget): ContextMenuItem[] {
			const { tab, manifest } = resolveTarget(browser, win);
			if (!tab && !manifest) return [];

			const items: ContextMenuItem[] = [];

			if (tab) {
				items.push(
					{ id: 'sep-page', label: '', separator: true },
					{ id: 'hdr-page', label: tab.hostname || 'Page', section: true },
					{
						id: 'page-back',
						label: 'Back',
						icon: 'arrow_back',
						action: () => void browser.tabAction(tab.id, 'back')
					},
					{
						id: 'page-forward',
						label: 'Forward',
						icon: 'arrow_forward',
						action: () => void browser.tabAction(tab.id, 'forward')
					},
					{
						id: 'page-reload',
						label: 'Reload',
						icon: 'refresh',
						action: () => void browser.tabAction(tab.id, 'reload')
					},
					{
						id: 'page-mute',
						label: tab.muted ? 'Unmute Tab' : 'Mute Tab',
						icon: tab.muted ? 'volume_up' : 'volume_off',
						action: () => void browser.tabAction(tab.id, 'mute_toggle')
					},
					{
						id: 'page-copy-url',
						label: 'Copy URL',
						icon: 'content_copy',
						disabled: !tab.url,
						action: () => {
							if (tab.url) clipboard.writeText(tab.url);
						}
					},
					{
						id: 'page-duplicate',
						label: 'Duplicate Window',
						icon: 'open_in_new',
						action: () => void browser.tabAction(tab.id, 'duplicate')
					},
					{
						id: 'page-bookmark',
						label: 'Bookmark Page',
						icon: 'bookmark',
						action: () => void browser.tabAction(tab.id, 'bookmark')
					},
					{
						id: 'page-toggle-chrome',
						label: 'Toggle Browser Chrome',
						icon: 'tab_unselected',
						action: () => void browser.tabAction(tab.id, 'toggle_chrome')
					}
				);
			}

			const pinManifest = manifest ?? (tab ? synthesizeSiteManifest(tab) : null);

			if (manifest) {
				const appLabel = manifest.shortName || manifest.name || 'Web App';
				if (manifest.shortcuts.length > 0) {
					items.push(
						{ id: 'sep-webapp-shortcuts', label: '', separator: true },
						{ id: 'hdr-webapp-shortcuts', label: `${appLabel} Shortcuts`, section: true }
					);
					for (let i = 0; i < Math.min(6, manifest.shortcuts.length); i++) {
						const sc = manifest.shortcuts[i]!;
						items.push({
							id: `webapp-shortcut-${i}`,
							label: sc.name,
							...(sc.description ? { subtitle: sc.description } : {}),
							icon: 'bolt',
							action: () => void browser.launchManifestApp(manifest, { url: sc.url })
						});
					}
				}

				if (manifest.shareTarget) {
					items.push({
						id: 'webapp-share-clipboard',
						label: `Share Clipboard to ${appLabel}`,
						icon: 'share',
						action: () => {
							void (async () => {
								const rawClip = await clipboard.readText().catch(() => null);
								const text = String(rawClip ?? '').trim();
								if (!text) return;
								const isUrl = /^https?:\/\/\S+$/i.test(text);
								await browser.shareToManifest(manifest, isUrl ? { url: text } : { text });
							})();
						}
					});
				}

				items.push({
					id: 'webapp-pin-dock',
					label: `Pin ${appLabel} to Dock`,
					icon: 'push_pin',
					action: () => {
						const desktopId = ensureWebAppDesktopEntry(manifest);
						if (desktopId) {
							onPinDesktopApp?.(desktopId);
						}
					}
				});
			} else if (pinManifest) {
				const siteLabel = pinManifest.shortName || pinManifest.name || 'Site';
				items.push(
					{ id: 'sep-webapp-pin', label: '', separator: true },
					{
						id: 'webapp-pin-dock',
						label: `Pin ${siteLabel} to Dock`,
						icon: 'push_pin',
						action: () => {
							const desktopId = ensureWebAppDesktopEntry(pinManifest);
							if (desktopId) {
								onPinDesktopApp?.(desktopId);
							}
						}
					}
				);
			}

			return items;
		}
	};
}
