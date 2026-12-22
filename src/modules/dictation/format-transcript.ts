/**
 * Fast, deterministic dictation transcript formatting (`src/modules/dictation/format-transcript.ts`).
 *
 * - Preserves exact capitalization for custom dictionary words.
 * - Handles explicit spoken formatting commands (`new paragraph`, `new line`, `bullet point`).
 * - Optional zero-latency cleanup (`autoCleanup`): strips non-lexical fillers (`um`, `uh`, `er`,
 *   `erm`, `hmm`), collapses accidental stutters, normalizes punctuation spacing, and fixes
 *   sentence-start / standalone `I` capitalization without rewriting your words.
 */

import { applyDictionaryCasing } from './hotwords-bpe.ts';

const LEGIT_DOUBLES = new Set(['had', 'that', 'very', 'really', 'so', 'too', 'far', 'bye', 'ha', 'no', 'yes', 'go', 'wait']);

export function cleanTranscript(raw: string): string {
	let text = raw;

	// Strip isolated non-lexical filler sounds (never touches meaningful words like "like" or "so").
	// Preserve any sentence-ending punctuation before the filler.
	text = text.replace(
		/(^|[\s([—–-])(?:u+m+|u+h+|e+r+m*|a+h+|h+m+m*|m+h+m+)\b[\s,;:]*?(?=[.!?\n]|$|[A-Za-z0-9"'(\[])/gi,
		(match, lead: string, offset: number, whole: string) => {
			const nextChar = whole[offset + match.length] ?? '';
			if (!lead || lead === '\n') return '';
			if (nextChar && /[.!?\n]/.test(nextChar)) return '';
			return lead;
		}
	);

	// Collapse accidental word stutters (e.g. "the the" -> "the", "I I" -> "I").
	text = text.replace(/\b([A-Za-z']{1,12})\s+\1\b/gi, (full, word: string) => {
		if (LEGIT_DOUBLES.has(word.toLowerCase())) return full;
		return word;
	});

	// Fix punctuation spacing and stray duplicate punctuation (preserving ellipses "...").
	text = text
		.replace(/[ \t]+([,.;:!?])/g, '$1')
		.replace(/,\s*([.!?])/g, '$1')
		.replace(/,+/g, ',')
		.replace(/([.!?])[ \t]*,/g, '$1')
		.replace(/(?<!\.)\.\.(?!\.)/g, '.')
		.replace(/([,;:!?])(?=[A-Za-z0-9])/g, '$1 ')
		.replace(/[ \t]{2,}/g, ' ')
		.replace(/^[ \t,;:]+/, '')
		.replace(/[ \t]+$/gm, '')
		.replace(/^[ \t]+/gm, '');

	// Capitalize standalone "i" and common contractions.
	text = text.replace(/(?<![A-Za-z0-9_])i(?=(?:'(?:m|ve|ll|d))?(?![A-Za-z0-9_]))/g, 'I');

	// Capitalize start of text, after sentence-ending punctuation, and after newline / bullet prefix.
	text = text.replace(/(^|[.!?]\s+|\n(?:-\s+)?)[a-z]/g, (m) => m.toUpperCase());

	return text.trim();
}

export function formatStructuredTranscript(
	raw: string,
	opts?: { autoStructure?: boolean; autoCleanup?: boolean; dictionary?: readonly string[] }
): string {
	let text = raw.trim();
	if (!text) return '';

	if (opts?.autoStructure !== false) {
		text = text.replace(/[\s,.;:]*\bnew paragraph\b[\s,.;:]*/gi, '\n\n');
		text = text.replace(/[\s,.;:]*\bnew line\b[\s,.;:]*/gi, '\n');
		text = text.replace(/[\s,.;:]*\bbullet point\b[\s,.;:]*/gi, '\n- ');

		text = text
			.replace(/[ \t]*\n[ \t]*/g, '\n')
			.replace(/\n{3,}/g, '\n\n')
			.trim();
	}

	if (opts?.autoCleanup !== false) {
		text = cleanTranscript(text);
	}

	if (opts?.dictionary?.length) {
		text = applyDictionaryCasing(text, opts.dictionary);
	}

	return text;
}
