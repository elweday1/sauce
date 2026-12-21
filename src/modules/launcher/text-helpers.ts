/**
 * Pure, stateless text helpers for the unified launcher (fuzzy scoring, browser scope/URL
 * normalization, display formatting). No Svelte runes, no I/O.
 */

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

	if (qi < q.length) {
		// Small typo tolerance for >=4 char tokens against individual target words.
		if (q.length >= 4) {
			const words = t.split(/[\s\-_./]+/).filter(Boolean);
			for (const word of words) {
				if (Math.abs(word.length - q.length) > 1) continue;
				if (editDistanceAtMostOne(q, word)) return 300;
			}
		}
		return 0;
	}
	const spanPenalty = Math.min(120, Math.max(0, t.length - q.length) * 1.5);
	const startPenalty = Math.min(80, firstMatchIdx * 2);
	return Math.max(40, Math.min(580, Math.round(score - spanPenalty - startPenalty)));
}

function editDistanceAtMostOne(a: string, b: string): boolean {
	if (a === b) return true;
	const la = a.length;
	const lb = b.length;
	if (Math.abs(la - lb) > 1) return false;
	let i = 0;
	let j = 0;
	let edits = 0;
	while (i < la && j < lb) {
		if (a[i] === b[j]) {
			i++;
			j++;
			continue;
		}
		edits++;
		if (edits > 1) return false;
		if (la > lb) i++;
		else if (lb > la) j++;
		else {
			i++;
			j++;
		}
	}
	if (i < la || j < lb) edits++;
	return edits <= 1;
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
	| 'downloads'
	| 'apps'
	| 'share';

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
 * `bookmarks:`, `h:`, `hist:`, `history:`, `closed:`, `reopen:`, `dl:`, `download:`,
 * `downloads:`, `app:`, `apps:`, `wa:`, `webapp:`, `share:`).
 */
export function parseBrowserSearchScope(raw: string): BrowserSearchScope {
	const trimmed = String(raw ?? '').trim();
	const match =
		/^(t|tab|tabs|bm|bookmark|bookmarks|h|hist|history|closed|reopen|dl|download|downloads|app|apps|wa|webapp|share):(.*)$/i.exec(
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
	if (prefix === 'dl' || prefix === 'download' || prefix === 'downloads') {
		return { scope: 'downloads', explicitPrefix: true, queryBody };
	}
	if (prefix === 'app' || prefix === 'apps' || prefix === 'wa' || prefix === 'webapp') {
		return { scope: 'apps', explicitPrefix: true, queryBody };
	}
	return { scope: 'share', explicitPrefix: true, queryBody };
}

const TRACKING_QUERY_PARAMS = new Set([
	'fbclid',
	'gclid',
	'dclid',
	'msclkid',
	'mc_cid',
	'mc_eid',
	'igshid',
	'ref',
	'ref_src',
	'ref_url',
	'spm'
]);

/**
 * Produces a canonical comparison key for deduplicating HTTP(S) URLs across tabs,
 * bookmarks, history, closed sessions, and direct omnibox URLs.
 */
export function canonicalizeUrl(raw: string | null | undefined): string | null {
	const input = String(raw ?? '').trim();
	if (!input) return null;
	let url: URL;
	try {
		url = new URL(input);
	} catch {
		return null;
	}
	if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
	const host = url.hostname.toLowerCase().replace(/^www\./, '');
	const port =
		(url.protocol === 'http:' && url.port === '80') ||
		(url.protocol === 'https:' && url.port === '443')
			? ''
			: url.port
				? `:${url.port}`
				: '';
	const path = url.pathname.replace(/\/+$/, '') || '';
	const kept: Array<[string, string]> = [];
	url.searchParams.forEach((value, key) => {
		const lower = key.toLowerCase();
		if (lower.startsWith('utm_') || TRACKING_QUERY_PARAMS.has(lower)) return;
		kept.push([key, value]);
	});
	kept.sort((a, b) => a[0].localeCompare(b[0]) || a[1].localeCompare(b[1]));
	const search = kept.length > 0 ? `?${new URLSearchParams(kept).toString()}` : '';
	return `${host}${port}${path}${search}`;
}

/** Formats a URL cleanly for compact subtitles (`github.com/owner/repo`). */
export function formatCleanUrl(raw: string | null | undefined): string {
	const input = String(raw ?? '').trim();
	if (!input) return '';
	try {
		const url = new URL(input);
		if (url.protocol !== 'http:' && url.protocol !== 'https:') return input;
		const host = url.hostname.toLowerCase().replace(/^www\./, '');
		const path = url.pathname.replace(/\/+$/, '');
		const search = url.search || '';
		return `${host}${path}${search}`;
	} catch {
		return input.replace(/^https?:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '');
	}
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

export function makeSafeCodeFence(text: string, lang = ''): string {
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

export function detectFileTypeLabel(name: string, kind: 'file' | 'directory' | 'symlink' | 'other'): string {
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
