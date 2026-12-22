import {
	type SettingFieldBase
} from './settings.ts';
import {
	FORBIDDEN_SETTING_SEGMENTS,
	cloneConfigValue,
	isPlainConfigObject,
	parseSettingSegments
} from './helpers.ts';
import { suggestClosest } from './ipc-router.ts';
import type { ShellHost } from './index.ts';

export function isKnownSettingKey(this: ShellHost, moduleId: string, cleanKey: string): boolean {
	if (this.findSettingField(moduleId, cleanKey)) return true;
	if (
		moduleId === 'theme' &&
		Object.hasOwn(this._config.theme as unknown as Record<string, unknown>, cleanKey)
	) {
		return true;
	}
	return this.getSetting(moduleId, cleanKey) !== undefined;
}

function suggestSettingIds(host: ShellHost, moduleId: string, fullId: string): string[] {
	const allIds = host.collectSettingDescriptors().map((d) => d.id);
	const sameMod = allIds.filter((id) => id.startsWith(`${moduleId}.`));
	const local = suggestClosest(fullId, sameMod, 3);
	return local.length > 0 ? local : suggestClosest(fullId, allIds, 3);
}

export function parseModuleAndKey(this: ShellHost, moduleOrDotKey: string, key?: string): { moduleId: string; key: string } {
	const a = String(moduleOrDotKey ?? '').trim();
	const b = typeof key === 'string' ? key.trim() : '';
	if (a.includes('.') && !b) {
		const dot = a.indexOf('.');
		return {
			moduleId: a.slice(0, dot).trim(),
			key: a.slice(dot + 1).trim()
		};
	}
	return { moduleId: a, key: b };
}

export function findSettingField(
	this: ShellHost,
	moduleId: string,
	key: string
): { pageId: string; field: SettingFieldBase<any> } | null {
	for (const rp of this.settings.getResolvedPages()) {
		for (const group of rp.groups) {
			if (group.mirroredFrom || group.moduleId !== moduleId) continue;
			for (const field of group.fields) {
				if (field.kind === 'action') continue;
				if (field.key === key) {
					return { pageId: rp.page.id, field };
				}
			}
		}
	}
	return null;
}

export function readSettingFieldValue(this: ShellHost, moduleId: string, field: SettingFieldBase<any>): unknown {
	if (field.get) {
		try {
			return field.get(this.getModuleContext(moduleId) as any);
		} catch {
			// fall through to owned setting store when live capability is inactive
		}
	}
	return this.getSetting(moduleId, field.key, field.defaultValue);
}

export function collectSettingDescriptors(this: ShellHost, filter?: string): Array<{
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly pageId?: string;
		readonly label: string;
		readonly description?: string;
		readonly kind: string;
		readonly source: 'owned' | 'live';
		readonly value: unknown;
		readonly defaultValue?: unknown;
		readonly min?: number;
		readonly max?: number;
		readonly step?: number;
		readonly unit?: string;
		readonly options?: readonly string[];
	}> {
	type Descriptor = {
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly pageId?: string;
		readonly label: string;
		readonly description?: string;
		readonly kind: string;
		readonly source: 'owned' | 'live';
		readonly value: unknown;
		readonly defaultValue?: unknown;
		readonly min?: number;
		readonly max?: number;
		readonly step?: number;
		readonly unit?: string;
		readonly options?: readonly string[];
	};
	const map = new Map<string, Descriptor>();

	for (const rp of this.settings.getResolvedPages()) {
		for (const group of rp.groups) {
			if (group.mirroredFrom) continue;
			for (const field of group.fields) {
				if (field.kind === 'action' || field.hidden) continue;
				const id = `${group.moduleId}.${field.key}`;
				if (map.has(id)) continue;
				const value = this.readSettingFieldValue(group.moduleId, field);
				map.set(id, {
					id,
					moduleId: group.moduleId,
					key: field.key,
					pageId: rp.page.id,
					label: field.label,
					...(field.description ? { description: field.description } : {}),
					kind: field.kind,
					source: field.source,
					value: value ?? null,
					...(field.defaultValue !== undefined ? { defaultValue: field.defaultValue } : {}),
					...(field.min !== undefined ? { min: field.min } : {}),
					...(field.max !== undefined ? { max: field.max } : {}),
					...(field.step !== undefined ? { step: field.step } : {}),
					...(field.unit ? { unit: field.unit } : {}),
					...(field.options?.length
						? { options: field.options.map((o) => String(o.value)) }
						: {})
				});
			}
		}
	}

	// Include persisted module & theme keys not yet surfaced by a settings contribution
	for (const [key, val] of Object.entries(this._config.theme as unknown as Record<string, unknown>)) {
		const id = `theme.${key}`;
		if (map.has(id) || val === undefined) continue;
		if (key === 'mode') {
			map.set(id, {
				id,
				moduleId: 'theme',
				key,
				label: 'Theme Mode',
				kind: 'select',
				source: 'owned',
				options: ['dark', 'light'],
				value: val ?? null
			});
			continue;
		}
		map.set(id, {
			id,
			moduleId: 'theme',
			key,
			label: key,
			kind: typeof val === 'boolean' ? 'toggle' : typeof val === 'number' ? 'number' : 'text',
			source: 'owned',
			value: val ?? null
		});
	}

	const pushNestedOptionDescriptors = (
		modId: string,
		obj: Record<string, unknown>,
		prefix: string
	): void => {
		for (const [key, val] of Object.entries(obj)) {
			if (FORBIDDEN_SETTING_SEGMENTS.has(key)) continue;
			const fullKey = prefix ? `${prefix}.${key}` : key;
			const id = `${modId}.${fullKey}`;
			if (map.has(id)) continue;
			if (isPlainConfigObject(val)) {
				pushNestedOptionDescriptors(modId, val, fullKey);
				continue;
			}
			map.set(id, {
				id,
				moduleId: modId,
				key: fullKey,
				label: fullKey,
				kind: 'unknown',
				source: 'owned',
				value: val !== undefined ? cloneConfigValue(val) : null
			});
		}
	};

	for (const [modId, entry] of Object.entries(this._config.modules)) {
		if (!entry?.options) continue;
		pushNestedOptionDescriptors(modId, entry.options, '');
	}

	let list = [...map.values()];
	const cleanFilter = filter?.trim().toLowerCase() ?? '';
	if (cleanFilter) {
		const exactModule = list.filter((d) => d.moduleId.toLowerCase() === cleanFilter);
		list =
			exactModule.length > 0
				? exactModule
				: list.filter(
						(d) =>
							d.id.toLowerCase().includes(cleanFilter) ||
							d.label.toLowerCase().includes(cleanFilter) ||
							(d.description?.toLowerCase().includes(cleanFilter) ?? false)
					);
	}
	return list.sort((a, b) => a.id.localeCompare(b.id));
}

export function formatSettingTypeSpec(
	this: ShellHost,
	d: {
		kind: string;
		min?: number;
		max?: number;
		unit?: string;
		options?: readonly string[];
	}
): string {
	if (d.kind === 'toggle') return 'bool';
	if (d.kind === 'slider' || d.kind === 'number') {
		if (d.min !== undefined || d.max !== undefined) {
			return `number ${d.min ?? ''}..${d.max ?? ''}${d.unit ?? ''}`;
		}
		return 'number';
	}
	if (d.kind === 'select' && d.options?.length) {
		return `select (${d.options.join('|')})`;
	}
	return d.kind;
}

export function formatSettingsTable(
	this: ShellHost,
	entries: ReturnType<ShellHost['collectSettingDescriptors']>
): string {
	if (entries.length === 0) {
		return "No matching settings found. Run 'sauce get' to list all settings.";
	}
	const maxId = Math.min(36, Math.max(12, ...entries.map((e) => e.id.length)));
	const vals = entries.map((e) => {
		const raw = JSON.stringify(e.value ?? null);
		return raw.length > 28 ? `${raw.slice(0, 25)}...` : raw;
	});
	const maxVal = Math.min(28, Math.max(6, ...vals.map((v) => v.length)));
	const specs = entries.map((e) => this.formatSettingTypeSpec(e));
	const maxSpec = Math.min(32, Math.max(6, ...specs.map((s) => s.length)));

	const lines: string[] = [];
	for (let i = 0; i < entries.length; i++) {
		const e = entries[i]!;
		const val = vals[i]!;
		const spec = specs[i]!;
		const idCol = e.id.length <= maxId ? e.id.padEnd(maxId + 2) : `${e.id}  `;
		const valCol = val.length <= maxVal ? val.padEnd(maxVal + 2) : `${val}  `;
		const specCol = spec.length <= maxSpec ? spec.padEnd(maxSpec + 2) : `${spec}  `;
		lines.push(`  ${idCol}${valCol}${specCol}${e.label}`);
	}
	lines.push('');
	lines.push("Tip: run 'sauce set <module.key> <value>' or 'sauce reset <module.key>'.");
	return lines.join('\n');
}

export async function applyValidatedSetting(
	this: ShellHost,
	moduleId: string,
	key: string,
	parsed: unknown,
	opts?: { allowUnknown?: boolean }
): Promise<{
		readonly ok: true;
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly previous: unknown;
		readonly value: unknown;
	}> {
	const segments = parseSettingSegments(key);
	if (!segments) {
		throw new Error(`Invalid setting key "${key}".`);
	}
	const cleanKey = segments.join('.');
	const id = `${moduleId}.${cleanKey}`;
	if (!opts?.allowUnknown && !this.isKnownSettingKey(moduleId, cleanKey)) {
		const suggestions = suggestSettingIds(this, moduleId, id);
		const didYouMean = suggestions.length > 0 ? ` Did you mean: ${suggestions.join(', ')}?` : '';
		throw new Error(
			`Unknown setting "${id}".${didYouMean} Run 'sauce get ${moduleId}' to inspect valid keys (or pass --force to write a custom key).`
		);
	}
	const found = this.findSettingField(moduleId, cleanKey);
	if (found) {
		const { field } = found;
		if (field.kind === 'toggle' && typeof parsed !== 'boolean') {
			throw new Error(
				`Invalid value for "${id}": expected boolean (true|false), got ${JSON.stringify(parsed)}.`
			);
		}
		if (field.kind === 'slider' || field.kind === 'number') {
			if (typeof parsed !== 'number' || !Number.isFinite(parsed)) {
				throw new Error(
					`Invalid value for "${id}": expected a finite number, got ${JSON.stringify(parsed)}.`
				);
			}
			if (
				(field.min !== undefined && parsed < field.min) ||
				(field.max !== undefined && parsed > field.max)
			) {
				throw new Error(
					`Invalid value for "${id}": ${parsed} is outside valid range ${field.min ?? '-inf'}..${field.max ?? 'inf'}${field.unit ?? ''}.`
				);
			}
		}
		if (field.kind === 'select' && field.options?.length) {
			if (!field.options.some((o) => o.value === parsed)) {
				const valid = field.options.map((o) => String(o.value));
				throw new Error(
					`Invalid value for "${id}": expected one of (${valid.join(', ')}), got ${JSON.stringify(parsed)}.`
				);
			}
		}
	}

	const previous = found
		? this.readSettingFieldValue(moduleId, found.field)
		: this.getSetting(moduleId, cleanKey);

	if (found?.field.set) {
		await found.field.set(parsed, this.getModuleContext(moduleId) as any);
	}
	if (!found || found.field.source === 'owned') {
		await this.setSetting(moduleId, cleanKey, parsed);
	}

	return {
		ok: true,
		id,
		moduleId,
		key: cleanKey,
		previous: previous ?? null,
		value: parsed
	};
}

export async function resetValidatedSetting(
	this: ShellHost,
	moduleId: string,
	key: string
): Promise<{
		readonly ok: true;
		readonly id: string;
		readonly moduleId: string;
		readonly key: string;
		readonly previous: unknown;
		readonly value: unknown;
	}> {
	const segments = parseSettingSegments(key);
	if (!segments) {
		throw new Error(`Invalid setting key "${key}".`);
	}
	const cleanKey = segments.join('.');
	const found = this.findSettingField(moduleId, cleanKey);
	const previous = found
		? this.readSettingFieldValue(moduleId, found.field)
		: this.getSetting(moduleId, cleanKey);
	await this.resetSetting(moduleId, cleanKey, found?.field.defaultValue);
	if (found?.field.set && found.field.defaultValue !== undefined) {
		await found.field.set(found.field.defaultValue, this.getModuleContext(moduleId) as any);
	}
	const value = found
		? this.readSettingFieldValue(moduleId, found.field)
		: this.getSetting(moduleId, cleanKey);
	return {
		ok: true,
		id: `${moduleId}.${cleanKey}`,
		moduleId,
		key: cleanKey,
		previous: previous ?? null,
		value: value ?? null
	};
}
