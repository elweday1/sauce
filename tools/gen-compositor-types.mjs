#!/usr/bin/env node
/**
 * Zero-dependency JSON Schema -> TypeScript generator for `sauce-compositor`.
 *
 * Reads `sauce-compositor-ipc/schema/config.schemars.json` and emits
 * `src/modules/sauce-compositor/generated-state-types.ts`.
 *
 * Usage:
 *   node tools/gen-compositor-types.mjs           # write generated file
 *   node tools/gen-compositor-types.mjs --check   # exit 1 if out of date
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SHELL_ROOT = path.resolve(__dirname, '..');
const DEFAULT_SCHEMA = path.resolve(
	SHELL_ROOT,
	'../sauce-compositor/sauce-compositor-ipc/schema/config.schemars.json'
);
const OUT_FILE = path.join(SHELL_ROOT, 'src/modules/sauce-compositor/generated-state-types.ts');

const checkMode = process.argv.includes('--check');
const schemaPath = process.env.SAUCE_COMPOSITOR_SCHEMA || DEFAULT_SCHEMA;

function identKey(k) {
	return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
}

function refName(ref) {
	return ref.split('/').pop();
}

function schemaToTs(schema, indent = 0) {
	if (!schema || typeof schema !== 'object') return 'unknown';
	if (schema === true) return 'unknown';
	if (schema === false) return 'never';

	if (schema.$ref) {
		return refName(schema.$ref);
	}

	if ('const' in schema) {
		return JSON.stringify(schema.const);
	}

	if (Array.isArray(schema.enum)) {
		return schema.enum.map((v) => JSON.stringify(v)).join(' | ');
	}

	if (Array.isArray(schema.oneOf)) {
		return schema.oneOf.map((s) => schemaToTs(s, indent)).join(' | ') || 'never';
	}

	if (Array.isArray(schema.anyOf)) {
		return schema.anyOf.map((s) => schemaToTs(s, indent)).join(' | ') || 'never';
	}

	if (Array.isArray(schema.allOf)) {
		return schema.allOf.map((s) => schemaToTs(s, indent)).join(' & ') || 'unknown';
	}

	if (Array.isArray(schema.type)) {
		const parts = schema.type.map((t) => schemaToTs({ ...schema, type: t }, indent));
		return [...new Set(parts)].join(' | ');
	}

	const t = schema.type;
	if (t === 'string') return 'string';
	if (t === 'integer' || t === 'number') return 'number';
	if (t === 'boolean') return 'boolean';
	if (t === 'null') return 'null';

	if (t === 'array') {
		if (Array.isArray(schema.prefixItems)) {
			const items = schema.prefixItems.map((s) => schemaToTs(s, indent));
			return `[${items.join(', ')}]`;
		}
		if (Array.isArray(schema.items)) {
			const items = schema.items.map((s) => schemaToTs(s, indent));
			return `[${items.join(', ')}]`;
		}
		const itemType = schema.items ? schemaToTs(schema.items, indent) : 'unknown';
		return itemType.includes('|') || itemType.includes('&')
			? `Array<${itemType}>`
			: `${itemType}[]`;
	}

	if (t === 'object' || schema.properties || schema.additionalProperties) {
		const props = schema.properties ?? {};
		const required = new Set(Array.isArray(schema.required) ? schema.required : []);
		const keys = Object.keys(props);
		const pad = '\t'.repeat(indent + 1);
		const closePad = '\t'.repeat(indent);

		if (keys.length === 0) {
			if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
				return `Record<string, ${schemaToTs(schema.additionalProperties, indent)}>`;
			}
			return 'Record<string, unknown>';
		}

		const lines = keys.map((k) => {
			const opt = required.has(k) ? '' : '?';
			return `${pad}${identKey(k)}${opt}: ${schemaToTs(props[k], indent + 1)};`;
		});
		if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
			lines.push(`${pad}[key: string]: ${schemaToTs(schema.additionalProperties, indent + 1)};`);
		}
		return `{\n${lines.join('\n')}\n${closePad}}`;
	}

	return 'unknown';
}

function generate(schema) {
	const defs = schema.$defs || schema.definitions || {};
	const lines = [
		'/**',
		' * AUTO-GENERATED from `sauce-compositor-ipc/schema/config.schemars.json`.',
		' * Do NOT edit by hand — run `node tools/gen-compositor-types.mjs` instead.',
		' */',
		'',
		`export type ${schema.title || 'CompositorState'} = ${schemaToTs(schema, 0)};`,
		''
	];

	for (const name of Object.keys(defs).sort()) {
		const ts = schemaToTs(defs[name], 0);
		lines.push(`export type ${name} = ${ts};`);
		lines.push('');
	}

	return lines.join('\n');
}

if (!fs.existsSync(schemaPath)) {
	console.error(`[gen-compositor-types] Schema not found: ${schemaPath}`);
	process.exit(1);
}

const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
const generated = generate(schema);

if (checkMode) {
	const current = fs.existsSync(OUT_FILE) ? fs.readFileSync(OUT_FILE, 'utf8') : '';
	if (current !== generated) {
		console.error(
			`[gen-compositor-types] ${path.relative(SHELL_ROOT, OUT_FILE)} is out of date. Run: node tools/gen-compositor-types.mjs`
		);
		process.exit(1);
	}
	console.log(`[gen-compositor-types] OK (${Object.keys(schema.$defs || {}).length} defs up to date)`);
	process.exit(0);
}

fs.writeFileSync(OUT_FILE, generated, 'utf8');
console.log(
	`[gen-compositor-types] Wrote ${path.relative(SHELL_ROOT, OUT_FILE)} (${Object.keys(schema.$defs || {}).length} defs)`
);
