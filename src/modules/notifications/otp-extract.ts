/**
 * Gmail / AOSP-style One-Time Password (OTP / 2FA) extractor
 * (`src/modules/notifications/otp-extract.ts`).
 *
 * Combines WebOTP / service-prefix fast paths with keyword-proximity scoring
 * and hard false-positive filters (dates, times, currency, phone numbers,
 * order/tracking/issue/card-ending numbers, and bare years).
 *
 * Pure TypeScript with zero GTK/GJS imports so Node unit tests import it directly.
 */

export interface ExtractedOtp {
	/** Normalized copyable code (hyphens/spaces stripped for grouped codes). */
	readonly code: string;
	/** Human-readable token matched in notification text (e.g. `123-456` or `849201`). */
	readonly display: string;
	/** Confidence score in `[0, 1]`. */
	readonly confidence: number;
}

interface TextSpan {
	readonly start: number;
	readonly end: number;
}

interface KeywordMatch extends TextSpan {
	readonly strong: boolean;
}

interface CandidateMatch extends TextSpan {
	readonly display: string;
	readonly code: string;
	readonly grouped: boolean;
	readonly alphanumeric: boolean;
}

const MAX_SCAN_LEN = 2000;

// WebOTP origin-bound footer (`@example.com #123456`)
const WEBOTP_RE =
	/(?:^|[\s\n])@[a-z0-9.-]+\.[a-z]{2,}\s+#([A-Z0-9](?:[A-Z0-9-]{2,8}[A-Z0-9])?)(?=$|[\s.,;:)!?'"\]}])/i;

// Known SMS/auth prefixes (`G-482910`, `WA-123456`, `FB-12345`)
const PREFIXED_OTP_RE =
	/(?:^|[^A-Za-z0-9])((?:G|FB|WA|IG|TW|MS)-(\d{4,8}))(?![A-Za-z0-9-])/;

const SANITIZE_URL_EMAIL_TAG_RE =
	/https?:\/\/[^\s<>()]+|www\.[^\s<>()]+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|<[^>]+>/gi;

const STRONG_KEYWORD_RE =
	/\b(?:otp|passcode|2fa|two[-\s]?factor|verification\s+code|security\s+code|login\s+code|sign[-\s]?in\s+code|auth(?:entication)?\s+code|one[-\s]?time(?:\s+(?:password|passcode|code|pin))?|code|pin|token)\b|(?:رمز(?:\s+التحقق)?|كود(?:\s+التحقق)?|c[oó]digo|best[äa]tigungscode|code de v[ée]rification)/gi;

const MODERATE_KEYWORD_RE =
	/\b(?:verification|verify|log\s*in|sign[-\s]*in|signin|auth|authentication|confirm|confirmation)\b|تحقق/gi;

const EXCLUSION_SPAN_RE = new RegExp(
	[
		// ISO / slash / dotted / dashed calendar dates
		String.raw`\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}\b`,
		String.raw`\b\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}\b`,
		// Clocks / durations (`14:30`, `14:30:00`)
		String.raw`\b\d{1,2}:\d{2}(?::\d{2})?(?:\s*[ap]m)?\b`,
		// Phone numbers (`+1-555-234-5678`, `(555) 234-5678`, `+447911123456`)
		String.raw`(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)|\d{3})[\s.-]\d{3}[\s.-]\d{4}\b`,
		String.raw`\+\d{6,15}\b`,
		// Currency & decimal / comma-grouped amounts (`$5400.00`, `1,234`, `5400 USD`)
		String.raw`[$€£¥₹]\s*\d[\d,]*(?:\.\d+)?`,
		String.raw`\b\d[\d,]*\.\d{1,4}\b`,
		String.raw`\b\d{1,3}(?:,\d{3})+\b`,
		String.raw`\b\d+(?:\.\d+)?\s*(?:usd|eur|gbp|sar|aed|jpy|inr|krw|cad|aud|%)\b`
	].join('|'),
	'gi'
);

const GROUPED_CANDIDATE_RE =
	/(?:^|(?<=[\s:(#"'[{]))(\d{3}[-\s]\d{3}|\d{4}[-\s]\d{4}|\d{2}[-\s]\d{2}[-\s]\d{2})(?=$|[\s.,;:)!?'"\]}])/g;

const NUMERIC_CANDIDATE_RE =
	/(?:^|(?<=[\s:(#"'[{]))(\d{4,8})(?=$|[\s.,;:)!?'"\]}])/g;

const ALNUM_CANDIDATE_RE =
	/(?:^|(?<=[\s:(#"'[{]))([A-Z0-9]{6,8}|[A-Z0-9]{3,4}-[A-Z0-9]{3,4})(?=$|[\s.,;:)!?'"\]}])/g;

const NEGATIVE_BEFORE_RE =
	/(?:\b(?:order|invoice|tracking|shipment|shipping|package|delivery|receipt|account|card|ending(?:\s+in)?|last\s+4|balance|total|subtotal|price|amount|fee|charge|zip|postal|port|pid|issue|pr|pull\s+request|commit|ticket|ref|reference|ext|extension|call|tel|phone|fax|room|apt|suite|floor|year|born|dob|valid\s+until|expires?(?:\s+on|\s+in)?|until|before|after|since|copyright)\b\s*(?:no\.?|number|id|#|:|=)?\s*|#)\s*$/i;

const EXPLICIT_BEFORE_CUE_RE =
	/(?:\b(?:otp|code|pin|passcode|token|رمز|كود)\b\s*(?:is|are|:|=|-|هو)?\s*#?|[:=]\s*)$/i;

const NEGATIVE_AFTER_RE =
	/^\s*(?:usd|eur|gbp|sar|aed|jpy|inr|krw|cad|aud|dollars|euros|pounds|items|bytes|kb|mb|gb|px|ms|%)\b/i;

const HEX_PRECEDED_RE = /#\s*$/;

function collectSpans(re: RegExp, text: string): TextSpan[] {
	const out: TextSpan[] = [];
	const copy = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
	let match: RegExpExecArray | null;
	while ((match = copy.exec(text)) !== null) {
		out.push({ start: match.index, end: match.index + match[0].length });
	}
	return out;
}

function overlapsAny(span: TextSpan, spans: readonly TextSpan[]): boolean {
	for (const s of spans) {
		if (span.start < s.end && span.end > s.start) return true;
	}
	return false;
}

function collectKeywords(text: string): KeywordMatch[] {
	const keywords: KeywordMatch[] = [];
	for (const s of collectSpans(STRONG_KEYWORD_RE, text)) {
		keywords.push({ ...s, strong: true });
	}
	for (const s of collectSpans(MODERATE_KEYWORD_RE, text)) {
		keywords.push({ ...s, strong: false });
	}
	return keywords;
}

function collectCandidates(text: string): CandidateMatch[] {
	const raw: CandidateMatch[] = [];

	const pushGroup = (re: RegExp, grouped: boolean, alphanumeric: boolean) => {
		const copy = new RegExp(re.source, re.flags);
		let m: RegExpExecArray | null;
		while ((m = copy.exec(text)) !== null) {
			const token = m[1];
			if (!token) continue;
			const start = m.index + (m[0].length - token.length);
			const end = start + token.length;
			const normalized = token.replace(/[-\s]/g, '');
			if (alphanumeric) {
				if (!/[A-Z]/.test(normalized) || !/\d/.test(normalized)) continue;
				if (normalized.length < 6 || normalized.length > 8) continue;
			}
			raw.push({
				start,
				end,
				display: token,
				code: normalized,
				grouped,
				alphanumeric
			});
		}
	};

	pushGroup(GROUPED_CANDIDATE_RE, true, false);
	pushGroup(NUMERIC_CANDIDATE_RE, false, false);
	pushGroup(ALNUM_CANDIDATE_RE, false, true);

	// Deduplicate overlapping spans (prefer grouped/longer candidates first)
	raw.sort((a, b) => {
		if (a.grouped !== b.grouped) return a.grouped ? -1 : 1;
		const lenDiff = b.end - b.start - (a.end - a.start);
		if (lenDiff !== 0) return lenDiff;
		return a.start - b.start;
	});

	const kept: CandidateMatch[] = [];
	for (const cand of raw) {
		if (!overlapsAny(cand, kept)) {
			kept.push(cand);
		}
	}
	return kept;
}

function isIsolatedOnLine(text: string, start: number, end: number): boolean {
	const lineStart = text.lastIndexOf('\n', start - 1) + 1;
	const nextNl = text.indexOf('\n', end);
	const lineEnd = nextNl === -1 ? text.length : nextNl;
	const beforeOnLine = text.slice(lineStart, start).trim();
	const afterOnLine = text.slice(end, lineEnd).trim();
	return beforeOnLine.length === 0 && afterOnLine.length === 0;
}

/**
 * Extracts an OTP/2FA verification code from notification `summary` and `body`,
 * returning `null` if no trustworthy verification code is present.
 */
export function extractOtpCode(summary: string, body: string): ExtractedOtp | null {
	const rawCombined = [summary ?? '', body ?? '']
		.map((s) => s.trim())
		.filter(Boolean)
		.join('\n')
		.slice(0, MAX_SCAN_LEN);

	if (!rawCombined) return null;

	// Stage 0: WebOTP standard (`@domain.tld #code`) & explicit service prefixes (`G-123456`)
	const webOtp = WEBOTP_RE.exec(rawCombined);
	if (webOtp?.[1]) {
		const normalized = webOtp[1].replace(/-/g, '');
		if (/\d/.test(normalized) && normalized.length >= 4 && normalized.length <= 8) {
			return { code: normalized, display: webOtp[1], confidence: 1 };
		}
	}

	const prefixed = PREFIXED_OTP_RE.exec(rawCombined);
	if (prefixed?.[1] && prefixed[2]) {
		return { code: prefixed[2], display: prefixed[1], confidence: 0.98 };
	}

	// Stage 1: Sanitize URLs, emails, and HTML/Pango markup before scoring heuristics
	const text = rawCombined.replace(SANITIZE_URL_EMAIL_TAG_RE, (m) => ' '.repeat(m.length));
	const keywords = collectKeywords(text);
	if (keywords.length === 0) return null;

	// Stage 2 & 3: Gather hard-exclusion spans, extract candidates, reject false positives, score
	const excludedSpans = collectSpans(EXCLUSION_SPAN_RE, text);
	const candidates = collectCandidates(text);
	if (candidates.length === 0) return null;

	let best: ExtractedOtp | null = null;

	for (const cand of candidates) {
		if (overlapsAny(cand, excludedSpans)) continue;

		const lookBefore40 = text.slice(Math.max(0, cand.start - 40), cand.start);
		const lookAfter20 = text.slice(cand.end, Math.min(text.length, cand.end + 20));
		const immediateBefore20 = text.slice(Math.max(0, cand.start - 20), cand.start);

		if (NEGATIVE_AFTER_RE.test(lookAfter20)) continue;

		// Check negative context before candidate; note `#` alone is handled specially below
		const negMatch = NEGATIVE_BEFORE_RE.exec(lookBefore40);
		if (negMatch) {
			const matchedTrimmed = negMatch[0].trim();
			if (matchedTrimmed === '#') {
				// Allow `#482910` ONLY if an explicit code cue sits right before `#` (not `PR #` or `issue #`)
				const beforeHash = text.slice(Math.max(0, cand.start - 36), cand.start - 1);
				if (NEGATIVE_BEFORE_RE.test(beforeHash) || !EXPLICIT_BEFORE_CUE_RE.test(beforeHash)) {
					continue;
				}
			} else {
				continue;
			}
		}

		// Reject `#RRGGBB` hex literals directly preceded by `#`
		if (cand.alphanumeric && HEX_PRECEDED_RE.test(immediateBefore20) && /^[0-9A-F]{6}$/i.test(cand.code)) {
			continue;
		}

		// Reject bare 4-digit years (1990..2099) unless immediately introduced by an explicit code cue
		if (!cand.alphanumeric && cand.code.length === 4) {
			const n = Number(cand.code);
			if (n >= 1990 && n <= 2099 && !EXPLICIT_BEFORE_CUE_RE.test(immediateBefore20)) {
				continue;
			}
		}

		// Compute distance to nearest positive keyword (prioritizing preceding keywords)
		let minDist = Number.POSITIVE_INFINITY;
		let hasStrongNear = false;

		for (const kw of keywords) {
			let dist: number;
			if (kw.end <= cand.start) {
				dist = cand.start - kw.end;
			} else if (cand.end <= kw.start) {
				// Following keyword (`849201 is your verification code`)
				dist = (kw.start - cand.end) + 12;
			} else {
				dist = 0;
			}
			if (dist < minDist) minDist = dist;
			if (kw.strong && dist <= 40) hasStrongNear = true;
		}

		if (minDist > 120) continue;
		if (cand.alphanumeric && !hasStrongNear) continue;

		let score = 0.86 - Math.min(0.45, minDist / 220);
		if (hasStrongNear) score += 0.08;
		if (EXPLICIT_BEFORE_CUE_RE.test(immediateBefore20)) score += 0.14;
		if (isIsolatedOnLine(text, cand.start, cand.end)) score += 0.1;

		if (cand.alphanumeric) {
			score -= 0.08;
		} else if (cand.code.length === 6 || cand.grouped) {
			score += 0.08;
		} else if (cand.code.length >= 4 && cand.code.length <= 8) {
			score += 0.03;
		}

		const confidence = Math.max(0, Math.min(0.99, Number(score.toFixed(3))));
		if (confidence < 0.58) continue;

		if (!best || confidence > best.confidence) {
			best = { code: cand.code, display: cand.display, confidence };
		}
	}

	return best;
}
