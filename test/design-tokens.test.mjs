import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'src');

/**
 * Ratchet baselines captured 2026-12-24 (see docs/CONSISTENCY_AUDIT.md).
 * Lower these numbers as drift is cleaned up; never raise them.
 */
const BASELINE = {
	cssHexRgba: 389,
	unapprovedBezier: 7,
	halfPxFont: 0,
	modulePrintCalls: 3
};

const APPROVED_BEZIER = /(?:0\.2,\s*0,\s*0,\s*1|0\.22,\s*1,\s*0\.36,\s*1|0\.16,\s*1,\s*0\.3,\s*1)/;

function walk(dir, match, out = []) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(full, match, out);
		else if (match(entry.name)) out.push(full);
	}
	return out;
}

test('design-token ratchet: no new raw CSS colors, unapproved easings, half-px fonts, or print()', () => {
	const cssFiles = walk(SRC, (n) => n.endsWith('.css'));
	const codeFiles = walk(SRC, (n) => n.endsWith('.ts') || n.endsWith('.svelte'));
	const moduleFiles = walk(path.join(SRC, 'modules'), (n) => /\.(ts|svelte|js|mjs)$/.test(n));

	let cssHexRgba = 0;
	let halfPxFont = 0;
	for (const file of cssFiles) {
		const text = fs.readFileSync(file, 'utf8');
		const colorMatches = text.match(/#[0-9a-fA-F]{3,8}\b|rgba?\([^)]+\)/g);
		if (colorMatches) cssHexRgba += colorMatches.length;
		const fontMatches = text.match(/font-size:\s*[0-9]+\.5px/g);
		if (fontMatches) halfPxFont += fontMatches.length;
	}

	let unapprovedBezier = 0;
	for (const file of [...cssFiles, ...codeFiles]) {
		const text = fs.readFileSync(file, 'utf8');
		const beziers = text.match(/cubic-bezier\([^)]+\)/g);
		if (!beziers) continue;
		for (const b of beziers) {
			if (!APPROVED_BEZIER.test(b)) unapprovedBezier += 1;
		}
	}

	let modulePrintCalls = 0;
	for (const file of moduleFiles) {
		const text = fs.readFileSync(file, 'utf8');
		const matches = text.match(/(?:^|[^\w.])print\(/gm);
		if (matches) modulePrintCalls += matches.length;
	}

	assert.ok(
		cssHexRgba <= BASELINE.cssHexRgba,
		`Raw CSS #hex/rgba() count regressed: ${cssHexRgba} > ${BASELINE.cssHexRgba}`
	);
	assert.ok(
		unapprovedBezier <= BASELINE.unapprovedBezier,
		`Unapproved cubic-bezier() count regressed: ${unapprovedBezier} > ${BASELINE.unapprovedBezier}`
	);
	assert.ok(
		halfPxFont <= BASELINE.halfPxFont,
		`Half-pixel font-size count regressed: ${halfPxFont} > ${BASELINE.halfPxFont}`
	);
	assert.ok(
		modulePrintCalls <= BASELINE.modulePrintCalls,
		`print() call count in src/modules/ regressed: ${modulePrintCalls} > ${BASELINE.modulePrintCalls}`
	);
});
