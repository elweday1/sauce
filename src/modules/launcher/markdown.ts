/**
 * Safe Markdown -> GTK4 Structured Block & Pango Markup Parser (`src/modules/launcher/markdown.ts`).
 *
 * Powers `Detail` and `List.Item.Detail` views (e.g. AI answers, extension docs,
 * Bitwarden notes, Script Command `fullOutput`) with zero HTML/JS injection.
 */

export type MarkdownBlock =
	| { kind: 'heading'; level: 1 | 2 | 3; pango: string }
	| { kind: 'paragraph'; pango: string }
	| { kind: 'code'; lang: string; text: string }
	| { kind: 'quote'; pango: string }
	| { kind: 'list'; ordered: boolean; items: string[] }
	| { kind: 'image'; alt: string; src: string }
	| { kind: 'hr' };

export function escapePango(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;')
		.replace(/'/g, '&apos;');
}

/** Converts inline Markdown (**bold**, *italic*, `code`, ~~strike~~, [label](url)) into safe Pango markup. */
export function inlineMarkdownToPango(raw: string): string {
	const codeSpans: string[] = [];
	// Protect inline code spans first so inner syntax isn't formatted
	let s = raw.replace(/`([^`\n]+)`/g, (_m, code: string) => {
		const idx = codeSpans.length;
		codeSpans.push(`<tt>${escapePango(code)}</tt>`);
		return `\uE000CODE${idx}\uE001`;
	});

	// Extract links [label](url)
	const links: string[] = [];
	s = s.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g, (_m, label: string, url: string) => {
		const idx = links.length;
		const safeUrl = escapePango(url);
		const safeLabel = escapePango(label);
		links.push(`<a href="${safeUrl}">${safeLabel}</a>`);
		return `\uE000LINK${idx}\uE001`;
	});

	s = escapePango(s);

	// Bold + italic
	s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<b><i>$1</i></b>');
	// Bold
	s = s.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
	s = s.replace(/__([^_]+)__/g, '<b>$1</b>');
	// Italic
	s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<i>$2</i>');
	// Strikethrough
	s = s.replace(/~~([^~]+)~~/g, '<s>$1</s>');

	// Restore links & inline code spans
	s = s.replace(/\uE000LINK(\d+)\uE001/g, (_m, idx: string) => links[Number(idx)] ?? '');
	s = s.replace(/\uE000CODE(\d+)\uE001/g, (_m, idx: string) => codeSpans[Number(idx)] ?? '');
	return s;
}

export function parseMarkdownBlocks(markdown: string): MarkdownBlock[] {
	if (!markdown || !markdown.trim()) return [];
	const lines = markdown.replace(/\r\n/g, '\n').split('\n');
	const blocks: MarkdownBlock[] = [];

	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		const trimmed = line.trim();

		if (!trimmed) {
			i++;
			continue;
		}

		// Fenced code block (3+ backticks or tildes)
		const fenceMatch = /^(`{3,}|~{3,})([^\s`~]*)\s*$/.exec(trimmed);
		if (fenceMatch) {
			const fenceChar = fenceMatch[1][0];
			const fenceLen = fenceMatch[1].length;
			const lang = fenceMatch[2] ?? '';
			const codeLines: string[] = [];
			i++;
			while (i < lines.length) {
				const cand = lines[i].trim();
				if (cand.length >= fenceLen && [...cand].every((c) => c === fenceChar)) {
					break;
				}
				codeLines.push(lines[i]);
				i++;
			}
			if (i < lines.length) i++;
			blocks.push({ kind: 'code', lang, text: codeLines.join('\n') });
			continue;
		}

		// Horizontal rule
		if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
			blocks.push({ kind: 'hr' });
			i++;
			continue;
		}

		// Standalone image ![alt](src)
		const imgMatch = /^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)\s*$/.exec(trimmed);
		if (imgMatch) {
			blocks.push({ kind: 'image', alt: imgMatch[1] ?? '', src: imgMatch[2] ?? '' });
			i++;
			continue;
		}

		// Heading
		const headingMatch = /^(#{1,6})\s+(.+)$/.exec(trimmed);
		if (headingMatch) {
			const rawLevel = headingMatch[1].length;
			const level: 1 | 2 | 3 = rawLevel <= 1 ? 1 : rawLevel === 2 ? 2 : 3;
			blocks.push({ kind: 'heading', level, pango: inlineMarkdownToPango(headingMatch[2].trim()) });
			i++;
			continue;
		}

		// Blockquote
		if (trimmed.startsWith('>')) {
			const quoteLines: string[] = [];
			while (i < lines.length && lines[i].trim().startsWith('>')) {
				quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
				i++;
			}
			blocks.push({ kind: 'quote', pango: inlineMarkdownToPango(quoteLines.join('\n')) });
			continue;
		}

		// Unordered list
		if (/^[-*+]\s+/.test(trimmed)) {
			const items: string[] = [];
			while (i < lines.length && /^[-*+]\s+/.test(lines[i].trim())) {
				items.push(inlineMarkdownToPango(lines[i].trim().replace(/^[-*+]\s+/, '')));
				i++;
			}
			blocks.push({ kind: 'list', ordered: false, items });
			continue;
		}

		// Ordered list
		if (/^\d+\.\s+/.test(trimmed)) {
			const items: string[] = [];
			while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
				items.push(inlineMarkdownToPango(lines[i].trim().replace(/^\d+\.\s+/, '')));
				i++;
			}
			blocks.push({ kind: 'list', ordered: true, items });
			continue;
		}

		// Paragraph (coalesce consecutive non-special lines)
		const paraLines: string[] = [];
		while (
			i < lines.length &&
			lines[i].trim() !== '' &&
			(paraLines.length === 0 ||
				!/^(?:`{3,}|~{3,}|#{1,6}\s|[-*+]\s|\d+\.\s|>|!\[[^\]]*\]\([^)\s]+(?:\s+"[^"]*")?\)\s*$|([-*_])\1{2,}\s*$)/.test(
					lines[i].trim()
				))
		) {
			paraLines.push(lines[i].trim());
			i++;
		}
		if (paraLines.length > 0) {
			blocks.push({ kind: 'paragraph', pango: inlineMarkdownToPango(paraLines.join('\n')) });
		} else {
			// Safety guard: guarantee forward progress on any unrecognized line
			i++;
		}
	}

	return blocks;
}
