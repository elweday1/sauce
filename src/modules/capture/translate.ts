/* global AbortController, fetch */
/**
 * On-demand In-Place Translation Client (`src/modules/capture/translate.ts`).
 *
 * Strictly opt-in (only invoked when the user explicitly clicks Translate or presses `T`).
 * ZERO AI backends, ZERO `bash -c`, ZERO `curl`, works identically in GJS and Node tests.
 */

import type { CtsLineTranslation, CtsTextLine } from './cts-analysis.ts';

export interface TranslateLanguageOption {
	readonly code: string;
	readonly name: string;
	readonly nativeName: string;
}

export const TRANSLATE_LANGUAGES: readonly TranslateLanguageOption[] = [
	{ code: 'en', name: 'English', nativeName: 'English' },
	{ code: 'ar', name: 'Arabic', nativeName: 'العربية' },
	{ code: 'es', name: 'Spanish', nativeName: 'Español' },
	{ code: 'fr', name: 'French', nativeName: 'Français' },
	{ code: 'de', name: 'German', nativeName: 'Deutsch' },
	{ code: 'ja', name: 'Japanese', nativeName: '日本語' },
	{ code: 'zh-CN', name: 'Chinese (Simplified)', nativeName: '简体中文' },
	{ code: 'ko', name: 'Korean', nativeName: '한국어' },
	{ code: 'pt', name: 'Portuguese', nativeName: 'Português' },
	{ code: 'it', name: 'Italian', nativeName: 'Italiano' },
	{ code: 'ru', name: 'Russian', nativeName: 'Русский' },
	{ code: 'tr', name: 'Turkish', nativeName: 'Türkçe' },
	{ code: 'nl', name: 'Dutch', nativeName: 'Nederlands' },
	{ code: 'pl', name: 'Polish', nativeName: 'Polski' },
	{ code: 'hi', name: 'Hindi', nativeName: 'हिन्दी' },
	{ code: 'sv', name: 'Swedish', nativeName: 'Svenska' },
	{ code: 'uk', name: 'Ukrainian', nativeName: 'Українська' },
	{ code: 'id', name: 'Indonesian', nativeName: 'Bahasa Indonesia' }
];

/** Filters `TRANSLATE_LANGUAGES` by language code, English name, or native name. */
export function filterTranslateLanguages(query: string): readonly TranslateLanguageOption[] {
	const q = query.trim().toLowerCase();
	if (!q) return TRANSLATE_LANGUAGES;
	return TRANSLATE_LANGUAGES.filter(
		(lang) =>
			lang.code.toLowerCase().includes(q) ||
			lang.name.toLowerCase().includes(q) ||
			lang.nativeName.toLowerCase().includes(q)
	);
}

export interface TranslateResult {
	readonly ok: boolean;
	readonly translations: CtsLineTranslation[];
	readonly translatedFullText: string;
	readonly detectedSourceLang: string;
	readonly error?: string;
}

export interface TranslateRequestOptions {
	signal?: AbortSignal;
	timeoutMs?: number;
}

/**
 * Aligns translated lines 1-to-1 back onto original `CtsTextLine` boxes (or distributes
 * words proportionally if the translator merged/split line breaks).
 */
export function alignTranslationsToLines(
	lines: readonly CtsTextLine[],
	translatedLines: readonly string[]
): CtsLineTranslation[] {
	if (lines.length === 0) return [];
	if (translatedLines.length === lines.length) {
		return lines.map((l, i) => ({
			lineId: l.id,
			original: l.text,
			translated: translatedLines[i]?.trim() || l.text
		}));
	}
	const combined = translatedLines.join(' ').replace(/\s+/g, ' ').trim();
	if (!combined) return [];
	if (lines.length === 1) {
		return [{ lineId: lines[0].id, original: lines[0].text, translated: combined }];
	}
	const words = combined.split(' ');
	const totalSrcLen = lines.reduce((acc, l) => acc + Math.max(1, l.text.length), 0);
	let cursor = 0;
	return lines.map((l, idx) => {
		if (idx === lines.length - 1) {
			const tail = words.slice(cursor).join(' ').trim();
			return { lineId: l.id, original: l.text, translated: tail };
		}
		const share = Math.max(1, Math.round((Math.max(1, l.text.length) / totalSrcLen) * words.length));
		const end = Math.min(words.length, cursor + share);
		const slice = words.slice(cursor, end).join(' ').trim();
		cursor = end;
		return { lineId: l.id, original: l.text, translated: slice };
	});
}

function createLinkedAbort(signal?: AbortSignal, timeoutMs = 8_000): {
	signal: AbortSignal;
	didTimeout: () => boolean;
	dispose: () => void;
} {
	const ac = new AbortController();
	let timedOut = false;
	const onAbort = () => ac.abort();
	if (signal) {
		if (signal.aborted) ac.abort();
		else signal.addEventListener('abort', onAbort, { once: true });
	}
	const timer = setTimeout(() => {
		timedOut = true;
		ac.abort();
	}, Math.max(200, timeoutMs));

	return {
		signal: ac.signal,
		didTimeout: () => timedOut,
		dispose: () => {
			clearTimeout(timer);
			signal?.removeEventListener('abort', onAbort);
		}
	};
}

/**
 * Translates OCR lines cleanly via native libsoup `fetch()` while preserving line alignment
 * for in-place canvas overlay rendering.
 */
export async function translateLines(
	lines: readonly CtsTextLine[],
	targetLang: string,
	opts?: TranslateRequestOptions
): Promise<TranslateResult> {
	const nonEmpty = lines.filter((l) => l.text.trim().length > 0);
	if (nonEmpty.length === 0) {
		return {
			ok: false,
			translations: [],
			translatedFullText: '',
			detectedSourceLang: '',
			error: 'No readable text detected to translate.'
		};
	}

	const tl = (targetLang || 'en').trim() || 'en';
	const joined = nonEmpty.map((l) => l.text.trim()).join('\n');
	const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(joined)}`;
	const linked = createLinkedAbort(opts?.signal, opts?.timeoutMs ?? 8_000);

	try {
		const resp = await fetch(url, { method: 'GET', signal: linked.signal });
		if (!resp.ok) {
			return {
				ok: false,
				translations: [],
				translatedFullText: '',
				detectedSourceLang: '',
				error: `Translate service returned HTTP ${resp.status}`
			};
		}
		const data = await resp.json();
		const segs = Array.isArray(data?.[0]) ? data[0] : [];
		const translatedRaw = segs
			.map((s: any) => (Array.isArray(s) && typeof s[0] === 'string' ? s[0] : ''))
			.join('')
			.trim();
		const detectedSourceLang = typeof data?.[2] === 'string' ? data[2] : '';

		if (!translatedRaw) {
			return {
				ok: false,
				translations: [],
				translatedFullText: '',
				detectedSourceLang,
				error: 'Translator returned empty output.'
			};
		}
		const outLines = translatedRaw.split(/\r?\n/).map((s: string) => s.trim());
		const mapped = alignTranslationsToLines(nonEmpty, outLines);
		return {
			ok: true,
			translations: mapped,
			translatedFullText: translatedRaw,
			detectedSourceLang
		};
	} catch (err) {
		return {
			ok: false,
			translations: [],
			translatedFullText: '',
			detectedSourceLang: '',
			error: linked.didTimeout()
				? 'Translation request timed out.'
				: err instanceof Error
					? err.message
					: 'Translation failed.'
		};
	} finally {
		linked.dispose();
	}
}
