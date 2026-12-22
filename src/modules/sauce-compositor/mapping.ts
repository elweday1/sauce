/**
 * Pure state-mapping and keybind-action helpers for `sauce-compositor`.
 * Shared Niri-protocol mappers and equality comparators live in `#ui/lib/compositor-base.ts`.
 */

import type { BindAction } from './types.ts';

export { boolMapsEqual, rgbFloatsToHex } from '#sys/util';
export {
	normalizeNiriTransform as normalizeTransform,
	toNiriTransformEnum as toTransformEnum,
	isInternalShellCaptureCast,
	toCastSessionInfo,
	columnsEqual,
	stringArraysEqual,
	castsEqual,
	outputsEqual,
	recomputeColumns as computeColumns,
	recomputeOutputLayoutFlags as computeOutputLayoutFlags,
	buildNiriWindowInfos as buildWindowInfos,
	buildNiriWorkspaceInfos as buildWorkspaceInfos,
	buildNiriOutputInfos as buildOutputInfos
} from '#ui/lib/compositor-base.ts';

export function formatBindAction(action: BindAction): { label: string; category: string } {
	if ('Spawn' in action && Array.isArray(action.Spawn)) {
		return { label: `spawn ${action.Spawn.join(' ')}`, category: 'Apps' };
	}
	if ('SpawnSh' in action && typeof action.SpawnSh === 'string') {
		return { label: `spawn-sh ${action.SpawnSh}`, category: 'Apps' };
	}
	if ('Emit' in action && typeof action.Emit === 'string') {
		return { label: `emit ${action.Emit}`, category: 'Shell' };
	}
	if ('Action' in action && action.Action && typeof action.Action === 'object') {
		const name = Object.keys(action.Action)[0] ?? 'Action';
		return { label: name, category: 'Window Manager' };
	}
	return { label: 'custom', category: 'System' };
}

export function parseBindActionFromString(actionStr: string): BindAction {
	const trimmed = actionStr.trim();
	if (trimmed.startsWith('emit ')) {
		return { Emit: trimmed.slice(5).trim() };
	}
	if (trimmed.startsWith('spawn-sh ')) {
		return { SpawnSh: trimmed.slice(9).trim() };
	}
	if (trimmed.startsWith('spawn ')) {
		const parts = trimmed
			.slice(6)
			.trim()
			.split(/\s+/)
			.filter(Boolean);
		return parts.length > 0 ? { Spawn: parts } : { SpawnSh: trimmed };
	}
	const pascal = trimmed.includes('-')
		? trimmed
				.split('-')
				.filter(Boolean)
				.map((s) => s.charAt(0).toUpperCase() + s.slice(1))
				.join('')
		: trimmed;
	return { Action: { [pascal]: {} } };
}
