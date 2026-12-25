/**
 * Strict Core Static Linter (`tools/lint-core.mjs`).
 *
 * Targets core shell layers (`src/gtk/`, `src/host/`, `src/sys/`, `src/ui/`, `src/styles/`,
 * `src/HostApp.svelte`) using TypeScript's AST parser (`ts.createSourceFile`) for JS/TS/Svelte
 * `<script>` blocks and fast regex/line scanners for GTK4 CSS footguns.
 *
 * Inline escape hatch (must include a non-empty reason):
 *   JS/TS/Svelte: `// sauce-lint-allow <rule-id>: <reason>` (same line or preceding line)
 *   CSS:          `/* sauce-lint-allow <rule-id>: <reason> *\/` (same line or preceding line)
 */

import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
import { ROOT } from './manifest.mjs';

export const CORE_DEFAULT_TARGETS = [
	path.join(ROOT, 'src', 'gtk'),
	path.join(ROOT, 'src', 'host'),
	path.join(ROOT, 'src', 'sys'),
	path.join(ROOT, 'src', 'ui'),
	path.join(ROOT, 'src', 'styles'),
	path.join(ROOT, 'src', 'HostApp.svelte')
];

/**
 * Rule registry distinguishing zero-tolerance (`hard`) rules from migration (`ratchet`) rules.
 * `runCoreLinter()` reports `hard` rules as `error` and `ratchet` rules as `warn` by default
 * (or `error` when `opts.strictRatchet` is true), while `test/core-invariants.test.mjs` enforces
 * 0 errors on `hard` rules and strict upper-bound baselines on `ratchet` rules.
 */
export const CORE_RULE_META = {
	'core/no-raw-glib-source-remove': { mode: 'hard' },
	'core/no-raw-remove-controller': { mode: 'hard' },
	'core/no-sync-io-or-subprocess': { mode: 'hard' },
	'core/no-shadowed-gobject-call': { mode: 'hard' },
	'core/no-empty-catch': { mode: 'hard' },
	'core/no-run-dispose-or-system-gc': { mode: 'hard' },
	'core/no-deprecated-glib-unix': { mode: 'hard' },
	'core/gtk-css-footguns': { mode: 'hard' },
	'core/svelte-lifecycle-hazards': { mode: 'hard' },
	'core/no-gobject-child-expando': { mode: 'ratchet' },
	'core/no-raw-glib-timers': { mode: 'ratchet' },
	'core/no-raw-js-timers': { mode: 'ratchet' },
	'core/no-unmanaged-connect': { mode: 'ratchet' },
	'core/no-console-or-print': { mode: 'ratchet' }
};

const ALLOWLISTS = {
	'core/no-raw-glib-source-remove': new Set(['src/gtk/runtime/signal-scope.ts']),
	'core/no-raw-remove-controller': new Set(['src/gtk/runtime/signal-scope.ts']),
	'core/no-deprecated-glib-unix': new Set(['src/gtk/app.ts']),
	'core/no-gobject-child-expando': new Set(['src/gtk/runtime/polyfills.ts']),
	'core/no-raw-glib-timers': new Set([
		'src/gtk/runtime/signal-scope.ts',
		'src/gtk/motion/animator.ts',
		'src/gtk/app.ts'
	]),
	'core/no-raw-js-timers': new Set([
		'src/gtk/runtime/signal-scope.ts',
		'src/gtk/runtime/polyfills.ts',
		'src/ui/lib/provider-lifecycle.ts',
		'src/sys/util.ts'
	]),
	'core/no-unmanaged-connect': new Set(['src/gtk/runtime/signal-scope.ts']),
	'core/no-console-or-print': new Set([
		'src/gtk/runtime/polyfills.ts',
		'src/gtk/runtime/log.ts'
	])
};

const SHADOWED_GOBJECT_PROPS = new Set([
	'is_active',
	'is_focus',
	'is_showing',
	'is_expanded',
	'is_busy',
	'has_focus',
	'has_default',
	'has_tooltip',
	'has_arrow',
	'has_frame',
	'has_entry',
	'has_selection',
	'can_focus',
	'can_target',
	'can_shrink',
	'can_undo',
	'can_redo',
	'focus_visible',
	'focus_widget',
	'focus_on_click',
	'child_revealed',
	'reveal_child',
	'use_markup',
	'use_underline',
	'show_emoji_icon'
]);

const SYNC_BLOCKING_METHODS = new Set([
	'wait_check',
	'call_sync',
	'call_with_unix_fd_list_sync',
	'load_contents',
	'replace_contents'
]);

const GLIB_TIMER_METHODS = new Set([
	'timeout_add',
	'timeout_add_seconds',
	'idle_add'
]);

const DEPRECATED_GLIB_UNIX_METHODS = new Set([
	'unix_signal_add',
	'unix_fd_add',
	'unix_signal_source_new'
]);

async function walkFiles(targetPath, predicate, out = []) {
	if (!fsSync.existsSync(targetPath)) return out;
	const st = await fs.stat(targetPath);
	if (st.isFile()) {
		if (predicate(targetPath)) out.push(targetPath);
		return out;
	}
	const entries = await fs.readdir(targetPath, { withFileTypes: true });
	for (const ent of entries) {
		if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.')) continue;
		const full = path.join(targetPath, ent.name);
		if (ent.isDirectory()) {
			await walkFiles(full, predicate, out);
		} else if (ent.isFile() && predicate(full)) {
			out.push(full);
		}
	}
	return out;
}

function lineNumberAt(text, index) {
	let line = 1;
	for (let i = 0; i < index; i++) {
		if (text.charCodeAt(i) === 10) line++;
	}
	return line;
}

/**
 * Checks whether `line` (1-based) or `line - 1` has a valid inline escape hatch:
 *   `sauce-lint-allow <rule-id>: <non-empty reason>`
 */
function hasAllowComment(lines, line, ruleId) {
	const check = (idx) => {
		if (idx < 0 || idx >= lines.length) return false;
		const text = lines[idx];
		const m = text.match(/sauce-lint-allow\s+([a-z0-9/-]+)\s*:\s*([^\n*]+)/i);
		if (!m) return false;
		return m[1] === ruleId && m[2].trim().length > 0;
	};
	return check(line - 1) || check(line - 2);
}

/**
 * Extracts `<script ...>...</script>` blocks from a `.svelte` file along with
 * their 1-based starting line offsets so AST diagnostics map to exact file lines.
 */
function extractSvelteScripts(source) {
	const blocks = [];
	const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
	let m;
	while ((m = re.exec(source)) !== null) {
		const openTagEnd = m.index + m[0].indexOf('>') + 1;
		const startLine = lineNumberAt(source, openTagEnd);
		blocks.push({ code: m[1], lineOffset: startLine - 1 });
	}
	return blocks;
}

/**
 * Extracts `<style ...>...</style>` blocks from a `.svelte` file.
 */
function extractSvelteStyles(source) {
	const blocks = [];
	const re = /<style\b[^>]*>([\s\S]*?)<\/style>/gi;
	let m;
	while ((m = re.exec(source)) !== null) {
		const openTagEnd = m.index + m[0].indexOf('>') + 1;
		const startLine = lineNumberAt(source, openTagEnd);
		blocks.push({ css: m[1], lineOffset: startLine - 1 });
	}
	return blocks;
}

function getPropertyName(expr) {
	if (ts.isPropertyAccessExpression(expr)) {
		return expr.name.text;
	}
	if (ts.isElementAccessExpression(expr) && expr.argumentExpression && ts.isStringLiteral(expr.argumentExpression)) {
		return expr.argumentExpression.text;
	}
	return null;
}

function getRootIdentifierText(expr) {
	let cur = expr;
	while (ts.isParenthesizedExpression(cur) || ts.isAsExpression(cur) || ts.isNonNullExpression(cur)) {
		cur = cur.expression;
	}
	if (ts.isIdentifier(cur)) return cur.text;
	return null;
}

function isInsideUntrackCall(node, stopAt) {
	let cur = node.parent;
	while (cur && cur !== stopAt) {
		if (
			ts.isCallExpression(cur) &&
			ts.isIdentifier(cur.expression) &&
			cur.expression.text === 'untrack'
		) {
			return true;
		}
		cur = cur.parent;
	}
	return false;
}

function isInsideNestedFunction(node, effectFn) {
	let cur = node.parent;
	while (cur && cur !== effectFn) {
		if (
			ts.isArrowFunction(cur) ||
			ts.isFunctionExpression(cur) ||
			ts.isFunctionDeclaration(cur) ||
			ts.isMethodDeclaration(cur)
		) {
			return true;
		}
		cur = cur.parent;
	}
	return false;
}

function hasReturnStatement(fnNode) {
	if (!ts.isBlock(fnNode.body)) return true; // concise arrow returns expression
	let found = false;
	const visit = (n) => {
		if (found) return;
		if (n !== fnNode && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))) {
			return;
		}
		if (ts.isReturnStatement(n) && n.expression) {
			found = true;
			return;
		}
		ts.forEachChild(n, visit);
	};
	ts.forEachChild(fnNode.body, visit);
	return found;
}

function collectReactiveVars(sf) {
	const reactive = new Set();
	const addBinding = (nameNode) => {
		if (ts.isIdentifier(nameNode)) {
			reactive.add(nameNode.text);
		} else if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
			for (const el of nameNode.elements) {
				if (ts.isBindingElement(el)) addBinding(el.name);
			}
		}
	};
	const visit = (n) => {
		if (ts.isVariableDeclaration(n) && n.initializer && ts.isCallExpression(n.initializer)) {
			const callee = n.initializer.expression;
			const isStateRune =
				(ts.isIdentifier(callee) && (callee.text === '$state' || callee.text === '$props')) ||
				(ts.isPropertyAccessExpression(callee) &&
					ts.isIdentifier(callee.expression) &&
					callee.expression.text === '$state' &&
					callee.name.text === 'raw');
			if (isStateRune) {
				addBinding(n.name);
			}
		}
		ts.forEachChild(n, visit);
	};
	ts.forEachChild(sf, visit);
	return reactive;
}

function analyzeEffectCallback(effectFn, sf, lineOffset, reactiveVars, report) {
	const directReads = new Set();
	const directWrites = new Map(); // name -> node
	const localDecls = new Set();
	let hasIntervalOrConnect = null;

	// Collect top-level local declarations inside the effect body so we don't flag local `let x = 0; x = x + 1`.
	const collectLocals = (n) => {
		if (n !== effectFn && (ts.isArrowFunction(n) || ts.isFunctionExpression(n) || ts.isFunctionDeclaration(n))) {
			return;
		}
		if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name)) {
			localDecls.add(n.name.text);
		}
		ts.forEachChild(n, collectLocals);
	};
	collectLocals(effectFn.body);

	const visit = (n) => {
		// 1. Untracked *.syncOpen(...) anywhere in the effect
		if (
			ts.isCallExpression(n) &&
			ts.isPropertyAccessExpression(n.expression) &&
			n.expression.name.text === 'syncOpen' &&
			!isInsideUntrackCall(n, effectFn)
		) {
			const line = sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1 + lineOffset;
			report(
				'core/svelte-lifecycle-hazards',
				line,
				'`*.syncOpen(...)` inside `$effect` must be wrapped in `untrack(...)` to prevent reactive self-retriggering.'
			);
		}

		// Skip nested function bodies for direct read/write cycle & direct timer/connect ownership checks
		if (isInsideNestedFunction(n, effectFn)) {
			return;
		}

		// 2. Direct setInterval / discarded .connect() inside $effect without cleanup return
		if (ts.isCallExpression(n)) {
			if (ts.isIdentifier(n.expression) && n.expression.text === 'setInterval') {
				hasIntervalOrConnect ??= { node: n, kind: 'setInterval()' };
			} else if (
				ts.isPropertyAccessExpression(n.expression) &&
				n.expression.name.text === 'connect' &&
				n.arguments.length === 2 &&
				ts.isExpressionStatement(n.parent)
			) {
				hasIntervalOrConnect ??= { node: n, kind: '.connect()' };
			}
		}

		// 3. Direct identifier write + read outside untrack (classic effect_update_depth_exceeded)
		if (!isInsideUntrackCall(n, effectFn)) {
			if (
				ts.isBinaryExpression(n) &&
				n.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
				n.operatorToken.kind <= ts.SyntaxKind.LastAssignment &&
				ts.isIdentifier(n.left)
			) {
				const name = n.left.text;
				if (!localDecls.has(name)) {
					if (n.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
						// Compound assignment like `x += 1` both reads and writes `x`
						directReads.add(name);
					}
					if (!directWrites.has(name)) directWrites.set(name, n);
				}
			} else if (
				(ts.isPostfixUnaryExpression(n) || ts.isPrefixUnaryExpression(n)) &&
				(n.operator === ts.SyntaxKind.PlusPlusToken || n.operator === ts.SyntaxKind.MinusMinusToken) &&
				ts.isIdentifier(n.operand)
			) {
				const name = n.operand.text;
				if (!localDecls.has(name)) {
					directReads.add(name);
					if (!directWrites.has(name)) directWrites.set(name, n);
				}
			} else if (ts.isIdentifier(n)) {
				const p = n.parent;
				const isWriteTarget =
					ts.isBinaryExpression(p) &&
					p.left === n &&
					p.operatorToken.kind === ts.SyntaxKind.EqualsToken;
				const isPropName = ts.isPropertyAccessExpression(p) && p.name === n;
				const isDeclName =
					(ts.isVariableDeclaration(p) || ts.isParameter(p) || ts.isPropertyAssignment(p)) &&
					p.name === n;
				if (!isWriteTarget && !isPropName && !isDeclName && !localDecls.has(n.text)) {
					directReads.add(n.text);
				}
			}
		}

		ts.forEachChild(n, visit);
	};

	ts.forEachChild(effectFn.body, visit);

	for (const [name, writeNode] of directWrites.entries()) {
		if (directReads.has(name) && reactiveVars.has(name)) {
			const line = sf.getLineAndCharacterOfPosition(writeNode.getStart(sf)).line + 1 + lineOffset;
			report(
				'core/svelte-lifecycle-hazards',
				line,
				`\`$effect\` both reads and writes reactive \`$state\` \`${name}\` outside \`untrack(...)\` — risks \`effect_update_depth_exceeded\`.`
			);
		}
	}

	if (hasIntervalOrConnect && !hasReturnStatement(effectFn)) {
		const line = sf.getLineAndCharacterOfPosition(hasIntervalOrConnect.node.getStart(sf)).line + 1 + lineOffset;
		report(
			'core/svelte-lifecycle-hazards',
			line,
			`\`$effect\` calls \`${hasIntervalOrConnect.kind}\` without returning a cleanup function.`
		);
	}
}

function lintScriptBlock(rel, code, lineOffset, report) {
	const sf = ts.createSourceFile(
		rel.endsWith('.svelte') ? `${rel}.ts` : rel,
		code,
		ts.ScriptTarget.Latest,
		true,
		ts.ScriptKind.TS
	);

	const isTestFile = rel.startsWith('test/');
	const isSvelte = rel.endsWith('.svelte') || rel.endsWith('.svelte.ts');
	const reactiveVars = isSvelte ? collectReactiveVars(sf) : new Set();

	const visit = (node) => {
		// 1. Empty catch blocks (zero statements AND zero comments inside `{ ... }`)
		if (ts.isCatchClause(node) && node.block.statements.length === 0) {
			const rawBlock = code.slice(node.block.getStart(sf) + 1, node.block.getEnd() - 1);
			if (!/\/\/|\/\*/.test(rawBlock)) {
				const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 + lineOffset;
				report(
					'core/no-empty-catch',
					line,
					'Empty `catch {}` swallows errors silently; log via structured logger or add an explanatory comment.'
				);
			}
		}

		// 2. Deprecated GLib.unix_signal_add / GLib.unix_fd_add
		if (
			ts.isPropertyAccessExpression(node) &&
			getRootIdentifierText(node.expression) === 'GLib' &&
			DEPRECATED_GLIB_UNIX_METHODS.has(node.name.text)
		) {
			const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 + lineOffset;
			report(
				'core/no-deprecated-glib-unix',
				line,
				`Avoid deprecated \`GLib.${node.name.text}\`; use \`GLibUnix.signal_add\` / \`GLibUnix.fd_add\` (gi://GLibUnix?version=2.0).`
			);
		}

		// 3. GObject child expandos (`__shell*` / `__svelte*` on non-globalThis targets)
		if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
			const prop = getPropertyName(node);
			if (prop && /^__(?:shell|svelte)/.test(prop)) {
				const targetRoot = getRootIdentifierText(node.expression);
				if (targetRoot !== 'globalThis' && targetRoot !== 'window') {
					const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 + lineOffset;
					report(
						'core/no-gobject-child-expando',
						line,
						`Avoid attaching expando property \`${prop}\` onto GObject/widget instances (forces toggle-ref cycles); store state in a \`WeakMap<object, T>\`.`
					);
				}
			}
		}

		// 4. Call expressions
		if (ts.isCallExpression(node)) {
			const expr = node.expression;

			// 4a. Member calls: `obj.method(...)` or `obj.method?.(...)`
			if (ts.isPropertyAccessExpression(expr)) {
				const method = expr.name.text;
				const receiver = expr.expression;
				const receiverRoot = getRootIdentifierText(receiver);
				const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 + lineOffset;

				// GLib.source_remove(...) or GLib.Source.remove(...)
				if (
					(receiverRoot === 'GLib' && method === 'source_remove') ||
					(ts.isPropertyAccessExpression(receiver) &&
						getRootIdentifierText(receiver.expression) === 'GLib' &&
						receiver.name.text === 'Source' &&
						method === 'remove')
				) {
					report(
						'core/no-raw-glib-source-remove',
						line,
						'Never call raw `GLib.source_remove` / `GLib.Source.remove`; use `safeRemoveSource(GLib, id)` from `#gtk` to prevent GLib-CRITICAL warnings.'
					);
				}

				// *.remove_controller(...)
				if (method === 'remove_controller') {
					report(
						'core/no-raw-remove-controller',
						line,
						'Never call raw `widget.remove_controller(ctrl)` (GTK4 crossing-event UAF); use `safeRemoveController(widget, ctrl)`.'
					);
				}

				// Sync blocking IO / subprocess / D-Bus
				if (SYNC_BLOCKING_METHODS.has(method)) {
					report(
						'core/no-sync-io-or-subprocess',
						line,
						`Never call blocking \`.${method}()\` on the GTK4 main loop; use the async counterpart.`
					);
				}

				// Shadowed GObject properties called as methods
				if (SHADOWED_GOBJECT_PROPS.has(method)) {
					report(
						'core/no-shadowed-gobject-call',
						line,
						`In GJS, \`.${method}\` is a GObject property (shadows the C method) — read \`obj.${method}\` instead of calling \`.${method}()\`.`
					);
				}

				// run_dispose() or System.gc() outside test/
				if (!isTestFile) {
					if (method === 'run_dispose') {
						report(
							'core/no-run-dispose-or-system-gc',
							line,
							'Avoid manual `.run_dispose()` in production code; release widget references via parent removal and scope cleanup.'
						);
					} else if (
						method === 'gc' &&
						(receiverRoot === 'System' || receiverRoot === 'system' || receiverRoot === 'systemMod')
					) {
						report(
							'core/no-run-dispose-or-system-gc',
							line,
							'Avoid manual `System.gc()` on the GTK4 main loop (causes multi-frame GC stalls).'
						);
					}
				}

				// Raw GLib.timeout_add / GLib.idle_add
				if (receiverRoot === 'GLib' && GLIB_TIMER_METHODS.has(method)) {
					report(
						'core/no-raw-glib-timers',
						line,
						`Avoid raw \`GLib.${method}()\`; schedule timers through \`SignalScope.timeout()\` / \`SignalScope.idle()\` so teardown cancels them.`
					);
				}

				// Unmanaged GObject .connect(signal, cb) whose return handler ID is discarded
				if (
					method === 'connect' &&
					node.arguments.length === 2 &&
					ts.isExpressionStatement(node.parent)
				) {
					report(
						'core/no-unmanaged-connect',
						line,
						'Discarded `.connect()` handler ID leaks GObject signal connections; use `scope.connect(obj, sig, fn)` or `connectManaged()`.'
					);
				}

				// console.error / console.warn / console.log
				if (receiverRoot === 'console' && (method === 'error' || method === 'warn' || method === 'log')) {
					report(
						'core/no-console-or-print',
						line,
						`Avoid raw \`console.${method}()\` in core layers; route diagnostics through structured logging / \`logError\`.`
					);
				}
			}

			// 4b. Bare calls: setTimeout, setInterval, print, $effect
			if (ts.isIdentifier(expr)) {
				const fnName = expr.text;
				const line = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1 + lineOffset;

				if (fnName === 'setTimeout' || fnName === 'setInterval') {
					report(
						'core/no-raw-js-timers',
						line,
						`Avoid raw \`${fnName}()\` in core layers; use \`SignalScope.timeout()\` or \`ProviderLifecycle\` for leak-free cancellation.`
					);
				} else if (fnName === 'print') {
					report(
						'core/no-console-or-print',
						line,
						'Avoid raw `print()` in core layers; use structured logging.'
					);
				} else if (fnName === '$effect' && isSvelte && node.arguments.length >= 1) {
					const cb = node.arguments[0];
					if (ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) {
						analyzeEffectCallback(cb, sf, lineOffset, reactiveVars, report);
					}
				}
			}
		}

		ts.forEachChild(node, visit);
	};

	ts.forEachChild(sf, visit);
}

function lintCssBlock(rel, cssText, lineOffset, report) {
	const cleaned = cssText.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
	const isA11yCss = rel === 'src/styles/a11y.css';

	const checks = [
		{
			re: /\b(backdrop-filter|pointer-events|z-index)\s*:/gi,
			msg: (m) => `Web-only CSS property \`${m[1]}\` is unsupported/no-op in GTK4 CSS.`
		},
		{
			re: /\bposition\s*:\s*(absolute|fixed|relative|sticky)\b/gi,
			msg: (m) => `Web-only \`position: ${m[1]}\` is unsupported in GTK4 CSS.`
		},
		{
			re: /\bdisplay\s*:\s*(flex|inline-flex|grid|inline-grid|block|inline-block|none)\b/gi,
			msg: (m) => `Web-only \`display: ${m[1]}\` is unsupported in GTK4 CSS.`
		},
		{
			re: /(?:^|[;{\s])gap\s*:/gim,
			msg: () => 'Web-only CSS `gap:` is unsupported in GTK4 CSS; use GTK widget `spacing` / `column-spacing` / `row-spacing`.'
		},
		{
			re: /\btransition\s*:\s*all\b/gi,
			msg: () => 'Avoid `transition: all` in GTK4 CSS (forces per-frame recalculation of every style property); transition explicit properties.'
		},
		{
			re: /\boutline\s*:\s*none\b/gi,
			msg: () => 'Avoid `outline: none` in GTK4 CSS; preserve keyboard focus visibility.'
		},
		{
			re: /\bborder-radius\s*:\s*([^;]*calc\([^;]*\s-\s[^;]*);/gi,
			msg: (m) => {
				if (m[1].includes('max(')) return null;
				return `Unclamped border-radius subtraction \`${m[1].trim()}\` goes negative on 0px themes; wrap in \`calc(max(0px, ...))\`.`;
			}
		}
	];

	for (const check of checks) {
		let m;
		while ((m = check.re.exec(cleaned)) !== null) {
			const msg = check.msg(m);
			if (!msg) continue;
			const line = lineNumberAt(cssText, m.index) + lineOffset;
			report('core/gtk-css-footguns', line, msg);
		}
	}

	if (!isA11yCss) {
		const universalRe = /^\s*\*\s*[,{]/gm;
		let m;
		while ((m = universalRe.exec(cleaned)) !== null) {
			const line = lineNumberAt(cssText, m.index) + lineOffset;
			report(
				'core/gtk-css-footguns',
				line,
				'Avoid universal `*` selector in GTK4 CSS (expensive across widget trees); target semantic classes.'
			);
		}
	}
}

/**
 * Runs the strict core static linter across `targets` (defaults to core layers).
 *
 * @param {string[]} targets Optional files/directories to check.
 * @param {{ strictRatchet?: boolean }} opts
 */
export async function runCoreLinter(targets = [], opts = {}) {
	const resolvedTargets =
		targets.length > 0 ? targets.map((t) => path.resolve(t)) : CORE_DEFAULT_TARGETS;

	const codeFiles = [];
	const cssFiles = [];

	for (const t of resolvedTargets) {
		await walkFiles(t, (f) => /\.(ts|svelte|mjs|js)$/.test(f) && !f.endsWith('.d.ts'), codeFiles);
		await walkFiles(t, (f) => f.endsWith('.css'), cssFiles);
	}

	const issues = [];
	const counts = Object.fromEntries(Object.keys(CORE_RULE_META).map((k) => [k, 0]));

	const makeReporter = (rel, lines) => (rule, line, message) => {
		const allow = ALLOWLISTS[rule];
		if (allow && allow.has(rel)) return;
		if (hasAllowComment(lines, line, rule)) return;

		const meta = CORE_RULE_META[rule] ?? { mode: 'hard' };
		const severity = meta.mode === 'hard' || opts.strictRatchet ? 'error' : 'warn';
		counts[rule] = (counts[rule] ?? 0) + 1;
		issues.push({ severity, rule, file: rel, line, message });
	};

	for (const file of codeFiles) {
		const rel = path.relative(ROOT, file).replace(/\\/g, '/');
		const text = await fs.readFile(file, 'utf8');
		const lines = text.split('\n');
		const report = makeReporter(rel, lines);

		if (rel.endsWith('.svelte')) {
			for (const block of extractSvelteScripts(text)) {
				lintScriptBlock(rel, block.code, block.lineOffset, report);
			}
			for (const block of extractSvelteStyles(text)) {
				lintCssBlock(rel, block.css, block.lineOffset, report);
			}
		} else {
			lintScriptBlock(rel, text, 0, report);
		}
	}

	for (const file of cssFiles) {
		const rel = path.relative(ROOT, file).replace(/\\/g, '/');
		const text = await fs.readFile(file, 'utf8');
		const lines = text.split('\n');
		const report = makeReporter(rel, lines);
		lintCssBlock(rel, text, 0, report);
	}

	const errorCount = issues.filter((i) => i.severity === 'error').length;
	return {
		ok: errorCount === 0,
		issues,
		counts,
		stats: {
			codeFiles: codeFiles.length,
			cssFiles: cssFiles.length
		}
	};
}
