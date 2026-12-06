/**
 * Pure, Zero-Dependency KDL Parser, Recursive Include Resolver & Serializer (`src/modules/niri/kdl.ts`).
 *
 * Designed specifically for Niri KDL configs (KDL v1 & v2 compatible):
 * - Line (`//`), nested block (`/* ... *\/`), and slashdash (`/-`) comments
 * - Quoted strings (`"..."`), raw strings (`r#"..."#`), numbers, booleans (`true`/`#true`), `null`
 * - Positional arguments, `key=value` properties, `;` terminators, `\` line continuations, and `{ ... }` children
 * - Recursive `include [optional=true] "path"` resolution with cycle protection & per-node `sourceFile` tagging
 * - 100% pure TypeScript (zero GTK/GJS imports) so it is fully unit-testable in Node.
 */

export type KdlValue = string | number | boolean | null;

export interface KdlNode {
	name: string;
	args: KdlValue[];
	props: Record<string, KdlValue>;
	children: KdlNode[];
	/** Source file path tagged during recursive include resolution. */
	sourceFile?: string;
}

type TokenKind =
	| 'ident'
	| 'string'
	| 'number'
	| 'bool'
	| 'null'
	| 'equals'
	| 'lbrace'
	| 'rbrace'
	| 'semi'
	| 'newline'
	| 'slashdash'
	| 'eof';

interface Token {
	kind: TokenKind;
	value: KdlValue;
	raw: string;
}

const IDENT_STOP = new Set([' ', '\t', '\r', '\n', '{', '}', ';', '=', '"', '(', ')', '[', ']', '\\']);

function isWs(ch: string): boolean {
	return ch === ' ' || ch === '\t' || ch === '\r';
}

function tokenize(input: string): Token[] {
	const tokens: Token[] = [];
	const n = input.length;
	let i = 0;

	while (i < n) {
		const ch = input[i]!;

		// Horizontal whitespace
		if (isWs(ch)) {
			i++;
			continue;
		}

		// Line continuation: backslash followed by optional ws/comment + newline
		if (ch === '\\') {
			let j = i + 1;
			while (j < n && isWs(input[j]!)) j++;
			if (j + 1 < n && input[j] === '/' && input[j + 1] === '/') {
				while (j < n && input[j] !== '\n') j++;
			}
			if (j < n && input[j] === '\n') {
				i = j + 1;
				continue;
			}
			i++;
			continue;
		}

		// Newline
		if (ch === '\n') {
			tokens.push({ kind: 'newline', value: '\n', raw: '\n' });
			i++;
			continue;
		}

		// Line comment //
		if (ch === '/' && input[i + 1] === '/') {
			i += 2;
			while (i < n && input[i] !== '\n') i++;
			continue;
		}

		// Nested block comment /* ... */
		if (ch === '/' && input[i + 1] === '*') {
			i += 2;
			let depth = 1;
			while (i < n && depth > 0) {
				if (input[i] === '/' && input[i + 1] === '*') {
					depth++;
					i += 2;
				} else if (input[i] === '*' && input[i + 1] === '/') {
					depth--;
					i += 2;
				} else {
					i++;
				}
			}
			continue;
		}

		// Slashdash /-
		if (ch === '/' && input[i + 1] === '-') {
			tokens.push({ kind: 'slashdash', value: '/-', raw: '/-' });
			i += 2;
			continue;
		}

		// Structural punctuation
		if (ch === '{') {
			tokens.push({ kind: 'lbrace', value: '{', raw: '{' });
			i++;
			continue;
		}
		if (ch === '}') {
			tokens.push({ kind: 'rbrace', value: '}', raw: '}' });
			i++;
			continue;
		}
		if (ch === ';') {
			tokens.push({ kind: 'semi', value: ';', raw: ';' });
			i++;
			continue;
		}
		if (ch === '=') {
			tokens.push({ kind: 'equals', value: '=', raw: '=' });
			i++;
			continue;
		}

		// Type annotations (e.g. `(u32)123`) — skip annotation prefix cleanly
		if (ch === '(') {
			const end = input.indexOf(')', i + 1);
			if (end > i) {
				i = end + 1;
				continue;
			}
		}

		// Raw string: r#"..."# or r"..." (KDL v1) or #"..."# (KDL v2)
		if (
			(ch === 'r' && (input[i + 1] === '"' || input[i + 1] === '#')) ||
			(ch === '#' && (input[i + 1] === '"' || input[i + 1] === '#'))
		) {
			let j = ch === 'r' ? i + 1 : i;
			let hashes = 0;
			while (j < n && input[j] === '#') {
				hashes++;
				j++;
			}
			if (j < n && input[j] === '"') {
				j++; // skip opening quote
				const start = j;
				const closeSeq = `"${'#'.repeat(hashes)}`;
				const end = input.indexOf(closeSeq, j);
				if (end >= 0) {
					const val = input.slice(start, end);
					tokens.push({ kind: 'string', value: val, raw: input.slice(i, end + closeSeq.length) });
					i = end + closeSeq.length;
					continue;
				}
			}
		}

		// Quoted string "..."
		if (ch === '"') {
			i++;
			let out = '';
			while (i < n && input[i] !== '"') {
				if (input[i] === '\\' && i + 1 < n) {
					const esc = input[i + 1]!;
					if (esc === 'n') out += '\n';
					else if (esc === 'r') out += '\r';
					else if (esc === 't') out += '\t';
					else if (esc === '"') out += '"';
					else if (esc === '\\') out += '\\';
					else if (esc === '/') out += '/';
					else out += esc;
					i += 2;
				} else {
					out += input[i]!;
					i++;
				}
			}
			if (i < n && input[i] === '"') i++;
			tokens.push({ kind: 'string', value: out, raw: `"${out}"` });
			continue;
		}

		// Bare identifier, keyword, or number
		const start = i;
		while (i < n) {
			const c = input[i]!;
			if (IDENT_STOP.has(c)) break;
			if (c === '/' && (input[i + 1] === '/' || input[i + 1] === '*' || input[i + 1] === '-')) break;
			i++;
		}
		const word = input.slice(start, i);
		if (!word) {
			i++;
			continue;
		}

		if (word === 'true' || word === '#true') {
			tokens.push({ kind: 'bool', value: true, raw: word });
		} else if (word === 'false' || word === '#false') {
			tokens.push({ kind: 'bool', value: false, raw: word });
		} else if (word === 'null' || word === '#null') {
			tokens.push({ kind: 'null', value: null, raw: word });
		} else if (/^[+-]?\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?[\d_]+)?$/.test(word)) {
			const num = Number(word.replace(/_/g, ''));
			tokens.push({ kind: 'number', value: num, raw: word });
		} else {
			tokens.push({ kind: 'ident', value: word, raw: word });
		}
	}

	tokens.push({ kind: 'eof', value: null, raw: '' });
	return tokens;
}

/** Parses a KDL document string into an array of top-level `KdlNode`s. */
export function parseKdl(input: string, sourceFile?: string): KdlNode[] {
	const tokens = tokenize(input);
	let pos = 0;

	const peek = (offset = 0): Token => tokens[pos + offset] ?? tokens[tokens.length - 1]!;
	const next = (): Token => tokens[pos++] ?? tokens[tokens.length - 1]!;

	const skipBreaks = () => {
		while (peek().kind === 'newline' || peek().kind === 'semi') next();
	};

	function parseNode(): KdlNode | null {
		skipBreaks();
		let commentedOut = false;
		if (peek().kind === 'slashdash') {
			next();
			while (peek().kind === 'newline') next();
			commentedOut = true;
		}

		const t = peek();
		if (t.kind === 'eof' || t.kind === 'rbrace') return null;

		if (t.kind !== 'ident' && t.kind !== 'string') {
			// Skip stray token cleanly rather than stalling
			next();
			return null;
		}

		const nameTok = next();
		const node: KdlNode = {
			name: String(nameTok.value ?? nameTok.raw),
			args: [],
			props: {},
			children: [],
			...(sourceFile ? { sourceFile } : {})
		};

		while (true) {
			const cur = peek();
			if (cur.kind === 'eof' || cur.kind === 'newline' || cur.kind === 'semi' || cur.kind === 'rbrace') {
				if (cur.kind === 'newline' || cur.kind === 'semi') next();
				break;
			}

			if (cur.kind === 'slashdash') {
				next();
				while (peek().kind === 'newline') next();
				const skipped = peek();
				if (skipped.kind === 'lbrace') {
					parseChildren(); // discard commented child block
				} else if (
					(skipped.kind === 'ident' || skipped.kind === 'string') &&
					peek(1).kind === 'equals'
				) {
					next();
					next();
					next();
				} else if (skipped.kind !== 'eof' && skipped.kind !== 'rbrace') {
					next();
				}
				continue;
			}

			if (cur.kind === 'lbrace') {
				node.children.push(...parseChildren());
				continue;
			}

			// Property: key=value
			if ((cur.kind === 'ident' || cur.kind === 'string') && peek(1).kind === 'equals') {
				const keyTok = next();
				next(); // '='
				const valTok = next();
				node.props[String(keyTok.value ?? keyTok.raw)] = valTok.value;
				continue;
			}

			// Positional argument
			const argTok = next();
			node.args.push(argTok.value);
		}

		return commentedOut ? null : node;
	}

	function parseChildren(): KdlNode[] {
		if (peek().kind !== 'lbrace') return [];
		next(); // '{'
		const kids: KdlNode[] = [];
		while (true) {
			skipBreaks();
			const cur = peek();
			if (cur.kind === 'eof' || cur.kind === 'rbrace') {
				if (cur.kind === 'rbrace') next();
				break;
			}
			const child = parseNode();
			if (child) kids.push(child);
		}
		return kids;
	}

	const nodes: KdlNode[] = [];
	while (true) {
		skipBreaks();
		if (peek().kind === 'eof') break;
		if (peek().kind === 'rbrace') {
			next();
			continue;
		}
		const node = parseNode();
		if (node) nodes.push(node);
	}
	return nodes;
}

/** Resolves a relative include path against a base directory (pure string helper). */
export function resolveIncludePath(baseFile: string, includeTarget: string): string {
	if (includeTarget.startsWith('/')) return includeTarget;
	const slash = baseFile.lastIndexOf('/');
	const dir = slash >= 0 ? baseFile.slice(0, slash) : '.';
	const parts = `${dir}/${includeTarget}`.split('/');
	const stack: string[] = [];
	for (const p of parts) {
		if (!p || p === '.') continue;
		if (p === '..') stack.pop();
		else stack.push(p);
	}
	return baseFile.startsWith('/') ? `/${stack.join('/')}` : stack.join('/');
}

/**
 * Recursively parses a KDL entry file and expands all `include` nodes in-place,
 * preserving declaration order and tagging every node with its originating `sourceFile`.
 */
export function parseKdlWithIncludes(
	entryPath: string,
	readFile: (path: string) => string | null,
	visited = new Set<string>()
): { nodes: KdlNode[]; files: string[] } {
	if (visited.has(entryPath)) return { nodes: [], files: [] };
	visited.add(entryPath);

	const text = readFile(entryPath);
	if (text === null) return { nodes: [], files: [] };

	const rawNodes = parseKdl(text, entryPath);
	const out: KdlNode[] = [];
	const files: string[] = [entryPath];

	for (const node of rawNodes) {
		if (node.name === 'include' && typeof node.args[0] === 'string') {
			const target = resolveIncludePath(entryPath, node.args[0]);
			const nested = parseKdlWithIncludes(target, readFile, visited);
			out.push(...nested.nodes);
			files.push(...nested.files);
		} else {
			out.push(node);
		}
	}

	return { nodes: out, files };
}

/** Formats a single KDL value safely. */
export function formatKdlValue(val: KdlValue): string {
	if (val === null) return 'null';
	if (typeof val === 'boolean') return val ? 'true' : 'false';
	if (typeof val === 'number') return Number.isFinite(val) ? String(val) : '0';
	const escaped = String(val)
		.replace(/\\/g, '\\\\')
		.replace(/"/g, '\\"')
		.replace(/\n/g, '\\n')
		.replace(/\r/g, '\\r')
		.replace(/\t/g, '\\t');
	return `"${escaped}"`;
}

/** Formats a node identifier (quotes only if it contains whitespace or KDL delimiters). */
export function formatKdlIdent(name: string): string {
	if (!name) return '""';
	for (let i = 0; i < name.length; i++) {
		if (IDENT_STOP.has(name[i]!)) return formatKdlValue(name);
	}
	return name;
}

/**
 * Finds the exact `{ ... }` body span (indices of `{` and `}`) of every top-level block named `blockName`,
 * safely ignoring braces inside quoted strings (`"..."`), raw strings (`r#"..."#`), and comments (`//`, `/* ... *\/`).
 */
export function findBlockBodySpans(
	text: string,
	blockName: string
): Array<{ openBrace: number; closeBrace: number }> {
	const spans: Array<{ openBrace: number; closeBrace: number }> = [];
	const escapedName = blockName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
	const re = new RegExp(`(^|\\n)[ \\t]*${escapedName}[ \\t]*\\{`, 'g');
	let m: RegExpExecArray | null;

	while ((m = re.exec(text)) !== null) {
		const openBrace = text.indexOf('{', m.index);
		if (openBrace < 0) continue;

		let depth = 0;
		let i = openBrace;
		const n = text.length;
		let closeBrace = -1;

		while (i < n) {
			const ch = text[i]!;
			if (ch === '/' && text[i + 1] === '/') {
				while (i < n && text[i] !== '\n') i++;
				continue;
			}
			if (ch === '/' && text[i + 1] === '*') {
				i += 2;
				let cd = 1;
				while (i < n && cd > 0) {
					if (text[i] === '/' && text[i + 1] === '*') {
						cd++;
						i += 2;
					} else if (text[i] === '*' && text[i + 1] === '/') {
						cd--;
						i += 2;
					} else {
						i++;
					}
				}
				continue;
			}
			if (
				(ch === 'r' && (text[i + 1] === '#' || text[i + 1] === '"')) ||
				(ch === '#' && (text[i + 1] === '#' || text[i + 1] === '"'))
			) {
				let j = ch === 'r' ? i + 1 : i;
				let hashes = 0;
				while (j < n && text[j] === '#') {
					hashes++;
					j++;
				}
				if (j < n && text[j] === '"') {
					const endSeq = `"${'#'.repeat(hashes)}`;
					const end = text.indexOf(endSeq, j + 1);
					if (end >= 0) {
						i = end + endSeq.length;
						continue;
					}
				}
			}
			if (ch === '"') {
				i++;
				while (i < n && text[i] !== '"') {
					if (text[i] === '\\' && i + 1 < n) i += 2;
					else i++;
				}
				if (i < n) i++;
				continue;
			}
			if (ch === '{') depth++;
			else if (ch === '}') {
				depth--;
				if (depth === 0) {
					closeBrace = i;
					break;
				}
			}
			i++;
		}

		if (closeBrace > openBrace) {
			spans.push({ openBrace, closeBrace });
			re.lastIndex = closeBrace + 1;
		}
	}

	return spans;
}

/** Serializes an array of `KdlNode`s back into clean, human-readable KDL text. */
export function serializeKdl(nodes: readonly KdlNode[], indentLevel = 0): string {
	const pad = '    '.repeat(indentLevel);
	const lines: string[] = [];

	for (const node of nodes) {
		const parts: string[] = [formatKdlIdent(node.name)];
		for (const arg of node.args) {
			parts.push(formatKdlValue(arg));
		}
		for (const [k, v] of Object.entries(node.props)) {
			parts.push(`${formatKdlIdent(k)}=${formatKdlValue(v)}`);
		}

		if (node.children.length > 0) {
			// Keep compact single-leaf child blocks on one line (ideal for `Mod+T { spawn "foot"; }`)
			const first = node.children[0]!;
			if (
				node.children.length === 1 &&
				first.children.length === 0 &&
				Object.keys(first.props).length === 0
			) {
				const childParts = [formatKdlIdent(first.name), ...first.args.map(formatKdlValue)];
				lines.push(`${pad}${parts.join(' ')} { ${childParts.join(' ')}; }`);
			} else {
				lines.push(`${pad}${parts.join(' ')} {`);
				lines.push(serializeKdl(node.children, indentLevel + 1));
				lines.push(`${pad}}`);
			}
		} else {
			lines.push(`${pad}${parts.join(' ')}`);
		}
	}

	return lines.join('\n');
}
