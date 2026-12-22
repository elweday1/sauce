/**
 * SentencePiece BPE hotword encoder & dictionary casing preservation for sherpa-onnx.
 *
 * Nemotron transducer models expect space-separated SentencePiece subword tokens matching
 * `tokens.txt` (e.g. `▁Way land` instead of `Wayland`). Encoding words via greedy
 * longest-match lets sherpa-onnx acoustically boost user dictionary words inside beam search.
 */

import { env } from '#sys/desktop';
import { readTextSync } from '#sys/fs';

interface VocabCache {
	tokens: Set<string>;
	maxLen: number;
}

const vocabByDir = new Map<string, VocabCache | null>();

export function getDefaultModelDir(): string {
	const home = env.get('HOME') ?? '';
	return `${home}/.local/share/sauce/models/sherpa-onnx-nemotron-speech-streaming-en-0.6b-80ms-int8-2026-04-25`;
}

function loadVocab(modelDir: string): VocabCache | null {
	if (vocabByDir.has(modelDir)) return vocabByDir.get(modelDir) ?? null;
	try {
		const raw = readTextSync(`${modelDir}/tokens.txt`);
		if (!raw) {
			vocabByDir.set(modelDir, null);
			return null;
		}
		const tokens = new Set<string>();
		let maxLen = 1;
		for (const line of raw.split(/\r?\n/)) {
			const trimmed = line.trim();
			if (!trimmed) continue;
			const sp = trimmed.search(/\s/);
			const tok = sp >= 0 ? trimmed.slice(0, sp) : trimmed;
			if (!tok) continue;
			tokens.add(tok);
			if (tok.length > maxLen) maxLen = tok.length;
		}
		const cache: VocabCache = { tokens, maxLen };
		vocabByDir.set(modelDir, cache);
		return cache;
	} catch {
		vocabByDir.set(modelDir, null);
		return null;
	}
}

function encodeWord(word: string, vocab: VocabCache): string[] | null {
	const exact = `\u2581${word}`;
	const lower = exact.toLowerCase();
	const pieces: string[] = [];
	let pos = 0;

	while (pos < exact.length) {
		const limit = Math.min(vocab.maxLen, exact.length - pos);
		let matched: string | null = null;
		for (let len = limit; len >= 1; len--) {
			const sub = exact.slice(pos, pos + len);
			if (vocab.tokens.has(sub)) {
				matched = sub;
				break;
			}
		}
		if (!matched) {
			for (let len = limit; len >= 1; len--) {
				const sub = lower.slice(pos, pos + len);
				if (vocab.tokens.has(sub)) {
					matched = sub;
					break;
				}
			}
		}
		if (!matched) return null;
		pieces.push(matched);
		pos += matched.length;
	}

	return pieces.length > 0 ? pieces : null;
}

/**
 * Encodes user dictionary words/phrases into sherpa-onnx hotwords lines (one entry per line,
 * space-separated subword tokens present in `tokens.txt`).
 */
export function encodeHotwordsForModel(
	words: readonly string[],
	modelDir: string = getDefaultModelDir()
): string {
	if (!words.length) return '';
	const vocab = loadVocab(modelDir);
	if (!vocab) return '';

	const lines: string[] = [];
	const seen = new Set<string>();
	for (const raw of words) {
		const cleaned = raw.trim();
		if (!cleaned) continue;
		const parts = cleaned.split(/\s+/).filter(Boolean);
		const allPieces: string[] = [];
		let ok = true;
		for (const part of parts) {
			const encoded = encodeWord(part, vocab);
			if (!encoded) {
				ok = false;
				break;
			}
			allPieces.push(...encoded);
		}
		if (!ok || allPieces.length === 0) continue;
		const line = allPieces.join(' ');
		if (!seen.has(line)) {
			seen.add(line);
			lines.push(line);
		}
	}
	return lines.join('\n');
}

function escapeRegExp(s: string): string {
	return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Applies the user's exact capitalization to dictionary words detected in transcripts
 * (whole-word/phrase case-insensitive matching, longest phrase first).
 */
export function applyDictionaryCasing(text: string, words: readonly string[]): string {
	if (!text || !words.length) return text;
	const deduped: string[] = [];
	const seen = new Set<string>();
	for (const w of words) {
		const trimmed = w.trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (!seen.has(key)) {
			seen.add(key);
			deduped.push(trimmed);
		}
	}
	deduped.sort((a, b) => b.length - a.length);

	let out = text;
	for (const word of deduped) {
		const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(word)}(?![A-Za-z0-9_])`, 'gi');
		out = out.replace(re, word);
	}
	return out;
}
