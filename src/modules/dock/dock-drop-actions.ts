/* global AbortController, fetch */
/**
 * Unified Drop Payload Classifier & Action Dispatcher (`src/modules/dock/dock-drop-actions.ts`).
 *
 * Classifies any Wayland drop (`localFiles`, `remoteUrls`, `plainText`) once and dispatches
 * target-appropriate actions for Recents (copy local files, download URLs, copy text) and
 * Trash (move local files to Trash).
 */
import { clipboard } from '#sys/desktop';
import { copyNoClobber, trash, writeBytes } from '#sys/fs';
import type { NativeDropPayload } from '#ui/gestures';

export interface ClassifiedDrop {
	readonly localFiles: string[];
	readonly remoteUrls: string[];
	readonly plainText: string | null;
}

export interface DropActionResult {
	readonly handled: boolean;
	readonly summary?: string;
	readonly tone?: 'default' | 'error';
	readonly savedPaths?: string[];
	readonly destDir?: string;
	readonly isHtmlOnly?: boolean;
}

const HTTP_URL_RE = /^https?:\/\/\S+$/i;

function decodeHtmlEntities(s: string): string {
	return s
		.replace(/&amp;/gi, '&')
		.replace(/&lt;/gi, '<')
		.replace(/&gt;/gi, '>')
		.replace(/&quot;/gi, '"')
		.replace(/&#39;/gi, "'");
}

/**
 * Extracts the best direct image URL from a browser drag's `text/html` fragment
 * (e.g. `<a href=".../photo/1"><img src="https://pbs.twimg.com/media/..."></a>`).
 */
export function extractImageUrlFromHtml(html: string | null | undefined): string | null {
	if (!html) return null;
	const imgRe = /<img\b[^>]*\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/gi;
	let match: RegExpExecArray | null;
	while ((match = imgRe.exec(html)) !== null) {
		const raw = decodeHtmlEntities((match[1] ?? match[2] ?? match[3] ?? '').trim());
		if (!raw || raw.startsWith('data:') || raw.startsWith('blob:')) continue;
		if (HTTP_URL_RE.test(raw)) return raw;
	}
	return null;
}

export function classifyDropPayload(payload: NativeDropPayload): ClassifiedDrop {
	const localFiles: string[] = [];
	const remoteUrls: string[] = [];
	const textLines: string[] = [];

	const htmlImageUrl = extractImageUrlFromHtml(payload.html);
	if (htmlImageUrl) {
		remoteUrls.push(htmlImageUrl);
	}

	for (const item of payload.files ?? []) {
		const trimmed = item.trim();
		if (!trimmed) continue;
		if (trimmed.startsWith('/')) {
			localFiles.push(trimmed);
		} else if (/^file:\/\//i.test(trimmed)) {
			try {
				localFiles.push(decodeURIComponent(trimmed.replace(/^file:\/\//i, '')));
			} catch {
				localFiles.push(trimmed.replace(/^file:\/\//i, ''));
			}
		} else if (HTTP_URL_RE.test(trimmed)) {
			remoteUrls.push(trimmed);
		}
	}

	const rawText = (payload.text ?? '').trim();
	if (rawText) {
		for (const line of rawText.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			if (trimmed.startsWith('/')) {
				if (!localFiles.includes(trimmed)) localFiles.push(trimmed);
			} else if (/^file:\/\//i.test(trimmed)) {
				let decoded = trimmed.replace(/^file:\/\//i, '');
				try {
					decoded = decodeURIComponent(decoded);
				} catch {
					// keep raw
				}
				if (!localFiles.includes(decoded)) localFiles.push(decoded);
			} else if (HTTP_URL_RE.test(trimmed)) {
				// If the drag offered an `<img src="...">` in `text/html`, prefer that over the wrapping page link.
				if (!htmlImageUrl && !remoteUrls.includes(trimmed)) remoteUrls.push(trimmed);
			} else {
				textLines.push(line);
			}
		}
	}

	const plainText = textLines.length > 0 ? textLines.join('\n').trim() || null : null;
	return { localFiles, remoteUrls, plainText };
}

function extensionForMime(contentType: string): string {
	const mime = contentType.split(';')[0].trim().toLowerCase();
	if (mime === 'image/jpeg' || mime === 'image/jpg') return '.jpg';
	if (mime === 'image/png') return '.png';
	if (mime === 'image/webp') return '.webp';
	if (mime === 'image/avif') return '.avif';
	if (mime === 'image/gif') return '.gif';
	if (mime === 'image/svg+xml') return '.svg';
	if (mime === 'application/pdf') return '.pdf';
	if (mime === 'application/zip') return '.zip';
	if (mime === 'video/mp4') return '.mp4';
	if (mime === 'video/webm') return '.webm';
	if (mime === 'text/html') return '.html';
	return '';
}

function deriveSafeDownloadName(url: string): string {
	try {
		const u = new URL(url);
		const seg = u.pathname.split('/').filter(Boolean).pop() ?? '';
		const cleaned = decodeURIComponent(seg).replace(/[^a-zA-Z0-9._-]+/g, '_');
		if (cleaned && cleaned !== '.' && cleaned !== '..' && cleaned.length <= 120) {
			return cleaned;
		}
	} catch {
		// fall back to timestamp name
	}
	return `download-${Date.now()}`;
}

async function fetchRemoteBytes(
	url: string,
	timeoutMs = 60_000
): Promise<{ ok: true; bytes: Uint8Array; contentType: string } | { ok: false; error: string }> {
	let lastError = 'Unknown download error';
	for (let attempt = 0; attempt < 2; attempt++) {
		const ac = new AbortController();
		const timer = setTimeout(() => ac.abort(), timeoutMs);
		try {
			const resp = await fetch(url, {
				method: 'GET',
				headers: { 'User-Agent': 'Mozilla/5.0' },
				signal: ac.signal
			});
			if (!resp.ok) {
				lastError = `HTTP ${resp.status}`;
				if (resp.status >= 400 && resp.status < 500) break;
				continue;
			}
			const contentType = resp.headers?.get?.('content-type') ?? '';
			const buf = await resp.arrayBuffer();
			return { ok: true, bytes: new Uint8Array(buf), contentType };
		} catch (err) {
			lastError = String(err);
		} finally {
			clearTimeout(timer);
		}
	}
	return { ok: false, error: lastError };
}

export async function dispatchRecentsDrop(
	payload: NativeDropPayload,
	destDir: string
): Promise<DropActionResult> {
	const cleanDest = destDir.replace(/\/+$/, '');
	const folderName = cleanDest.slice(cleanDest.lastIndexOf('/') + 1) || 'Recents';
	const { localFiles, remoteUrls, plainText } = classifyDropPayload(payload);

	if (localFiles.length === 0 && remoteUrls.length === 0 && !plainText) {
		return { handled: false };
	}

	let copied = 0;
	let downloaded = 0;
	let downloadedHtml = 0;
	let failed = 0;
	const savedPaths: string[] = [];

	if (localFiles.length > 0 && cleanDest) {
		const results = await Promise.all(
			localFiles.map(async (src) => {
				const clean = src.replace(/\/+$/, '');
				const name = clean.slice(clean.lastIndexOf('/') + 1);
				if (!name) return null;
				const dest = `${cleanDest}/${name}`;
				const ok = await copyNoClobber(src, dest).catch(() => false);
				return ok ? dest : null;
			})
		);
		for (const p of results) {
			if (p) savedPaths.push(p);
		}
		copied = results.filter(Boolean).length;
		failed += localFiles.length - copied;
	}

	if (remoteUrls.length > 0 && cleanDest) {
		const results = await Promise.all(
			remoteUrls.map(async (url) => {
				const fileName = deriveSafeDownloadName(url);
				const outPath = `${cleanDest}/${fileName}`;
				const res = await fetchRemoteBytes(url);
				if (!res.ok) {
					console.warn(
						`[recents-drop] download failed for ${url} -> ${outPath}:`,
						res.error
					);
					return { ok: false, isHtml: false, finalPath: '' };
				}
				const contentType = res.contentType.trim();
				const isHtml = contentType.toLowerCase().startsWith('text/html');
				const hasExt = /\.[a-z0-9]{1,8}$/i.test(fileName);
				const ext = hasExt ? '' : extensionForMime(contentType);
				const finalPath = `${outPath}${ext}`;
				try {
					await writeBytes(finalPath, res.bytes, { atomic: true, mkdir: true });
				} catch (err) {
					console.warn(
						`[recents-drop] failed to write downloaded file ${finalPath}:`,
						err
					);
					return { ok: false, isHtml: false, finalPath: '' };
				}
				return { ok: true, isHtml, finalPath };
			})
		);
		for (const r of results) {
			if (r.ok && r.finalPath) savedPaths.push(r.finalPath);
		}
		downloaded = results.filter((r) => r.ok).length;
		downloadedHtml = results.filter((r) => r.ok && r.isHtml).length;
		failed += remoteUrls.length - downloaded;
	}

	let textCopied = false;
	if (plainText && localFiles.length === 0 && remoteUrls.length === 0) {
		try {
			await clipboard.writeText(plainText);
			textCopied = true;
		} catch {
			failed += 1;
		}
	}

	const parts: string[] = [];
	if (copied > 0) parts.push(`Copied ${copied} item${copied === 1 ? '' : 's'} to ${folderName}`);
	if (downloaded > 0) {
		if (downloadedHtml === downloaded) {
			parts.push(
				`Saved webpage (HTML) to ${folderName} — browser sent the link, not the image`
			);
		} else {
			parts.push(`Downloaded ${downloaded} file${downloaded === 1 ? '' : 's'} to ${folderName}`);
		}
	}
	if (textCopied) parts.push('Copied text to clipboard');
	if (failed > 0 && parts.length === 0) {
		return {
			handled: true,
			summary: `Could not handle dropped item`,
			tone: 'error',
			savedPaths,
			destDir: cleanDest
		};
	}
	return {
		handled: true,
		summary: parts.join(' · '),
		savedPaths,
		destDir: cleanDest,
		isHtmlOnly: downloaded > 0 && downloadedHtml === downloaded
	};
}

export async function dispatchTrashDrop(payload: NativeDropPayload): Promise<DropActionResult> {
	const { localFiles } = classifyDropPayload(payload);
	if (localFiles.length === 0) return { handled: false };

	const results = await Promise.all(localFiles.map((target) => trash(target).catch(() => false)));
	const moved = results.filter(Boolean).length;
	if (moved === 0) {
		return { handled: true, summary: 'Could not move item to Trash', tone: 'error' };
	}
	return {
		handled: true,
		summary: `Moved ${moved} item${moved === 1 ? '' : 's'} to Trash`
	};
}
