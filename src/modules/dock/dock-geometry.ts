/**
 * Pure, stateless geometry, layout, origin-rect, drop-target, and formatting helpers
 * for the Wayland App Dock (`src/modules/dock/DockSurface.svelte`).
 *
 * Zero Svelte runes, zero side effects, zero `#gtk` imports.
 */

import type { NativeDropPayload } from '#ui/gestures';
import type { CompositorOriginRect } from './deps.types.ts';
import type { DockAppEntry, DockPosition } from './dock-store.svelte.ts';

export interface BoundsRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface FloatingLabelLayoutInput {
	bounds: BoundsRect;
	pillWidth: number;
	pillHeight: number;
	stageWidth: number;
	stageHeight: number;
	iconSize: number;
	position: DockPosition;
}

export interface OriginRectFromBoundsInput {
	bounds: BoundsRect;
	winWidth: number;
	winHeight: number;
	outputWidth: number;
	outputHeight: number;
	position: DockPosition;
}

export interface EstimateOriginRectInput {
	totalEntries: number;
	entryIndex: number;
	iconSize: number;
	margin: number;
	outputWidth: number;
	outputHeight: number;
	position: DockPosition;
}

export function compositeSplitFirst(key: string): [string, string] {
	const sep = key.indexOf('\0');
	if (sep === -1) return [key, ''];
	return [key.slice(0, sep), key.slice(sep + 1)];
}

export function pruneRecordKeys<T>(rec: Record<string, T>, activeKeys: Set<string>): Record<string, T> {
	let dirty = false;
	for (const k of Object.keys(rec)) {
		if (!activeKeys.has(k)) {
			dirty = true;
			break;
		}
	}
	if (!dirty) return rec;
	const next: Record<string, T> = {};
	for (const k of Object.keys(rec)) {
		if (activeKeys.has(k)) next[k] = rec[k];
	}
	return next;
}

export function getRevealTransitionType(position: DockPosition): 'slide-right' | 'slide-left' | 'slide-up' {
	if (position === 'left') return 'slide-right';
	if (position === 'right') return 'slide-left';
	return 'slide-up';
}

export function getHotspotSwipeDirection(position: DockPosition): 'right' | 'left' | 'up' {
	if (position === 'left') return 'right';
	if (position === 'right') return 'left';
	return 'up';
}

export function computePopoverMagOffset(
	position: DockPosition,
	iconSize: number,
	extraPx = 0
): { x: number; y: number } {
	const dist = Math.round(iconSize * 0.28) + extraPx;
	if (position === 'left') return { x: dist, y: 0 };
	if (position === 'right') return { x: -dist, y: 0 };
	return { x: 0, y: -dist };
}

export function getFolderStackLabel(folderPath: string): string {
	const parts = folderPath.split('/').filter(Boolean);
	return parts[parts.length - 1] || folderPath || 'Folder';
}

export function parseBoundsResult(res: unknown): BoundsRect | null {
	const ok = Array.isArray(res) ? Boolean(res[0]) : false;
	const bounds = Array.isArray(res) ? (res[1] as Record<string, any> | null) : null;
	if (!ok || !bounds) return null;
	return {
		x: Number(bounds.origin?.x ?? bounds.get_x?.() ?? 0),
		y: Number(bounds.origin?.y ?? bounds.get_y?.() ?? 0),
		width: Number(bounds.size?.width ?? bounds.get_width?.() ?? 0),
		height: Number(bounds.size?.height ?? bounds.get_height?.() ?? 0)
	};
}

export function computeFloatingLabelPosition(input: FloatingLabelLayoutInput): { x: number; y: number } {
	const { bounds, pillWidth, pillHeight, stageWidth, stageHeight, iconSize, position } = input;
	const gap = Math.round(iconSize * 0.48 + 10);
	if (position === 'left') {
		const x = Math.round(bounds.x + bounds.width + gap);
		let y = Math.max(2, Math.round(bounds.y + bounds.height * 0.5 - pillHeight * 0.5));
		if (stageHeight > pillHeight + 4) y = Math.min(stageHeight - pillHeight - 2, y);
		return { x, y };
	}
	if (position === 'right') {
		const x = Math.max(2, Math.round(bounds.x - gap - pillWidth));
		let y = Math.max(2, Math.round(bounds.y + bounds.height * 0.5 - pillHeight * 0.5));
		if (stageHeight > pillHeight + 4) y = Math.min(stageHeight - pillHeight - 2, y);
		return { x, y };
	}
	let x = Math.max(2, Math.round(bounds.x + bounds.width * 0.5 - pillWidth * 0.5));
	if (stageWidth > pillWidth + 4) x = Math.min(stageWidth - pillWidth - 2, x);
	const y = Math.max(2, Math.round(bounds.y - gap - pillHeight));
	return { x, y };
}

export function computeOriginRectFromBounds(input: OriginRectFromBoundsInput): CompositorOriginRect {
	const { bounds, winWidth, winHeight, outputWidth, outputHeight, position } = input;
	let winX = 0;
	let winY = 0;
	if (position === 'bottom') {
		winX = (outputWidth - winWidth) * 0.5;
		winY = outputHeight - winHeight;
	} else if (position === 'left') {
		winX = 0;
		winY = (outputHeight - winHeight) * 0.5;
	} else if (position === 'right') {
		winX = outputWidth - winWidth;
		winY = (outputHeight - winHeight) * 0.5;
	}
	return {
		x: winX + bounds.x,
		y: winY + bounds.y,
		width: bounds.width,
		height: bounds.height
	};
}

export function estimateDockItemOutputRect(input: EstimateOriginRectInput): CompositorOriginRect {
	const { totalEntries, entryIndex, iconSize, margin, outputWidth, outputHeight, position } = input;
	const total = Math.max(1, totalEntries);
	const idx = Math.max(0, entryIndex);
	const step = iconSize + 14;
	if (position === 'left') {
		const totalH = total * step;
		return {
			x: margin + 8,
			y: (outputHeight - totalH) * 0.5 + idx * step + 7,
			width: iconSize,
			height: iconSize
		};
	}
	if (position === 'right') {
		const totalH = total * step;
		return {
			x: outputWidth - margin - iconSize - 8,
			y: (outputHeight - totalH) * 0.5 + idx * step + 7,
			width: iconSize,
			height: iconSize
		};
	}
	const totalW = total * step;
	return {
		x: (outputWidth - totalW) * 0.5 + idx * step + 7,
		y: outputHeight - margin - iconSize - 8,
		width: iconSize,
		height: iconSize
	};
}

export function formatOriginRectSig(rect: CompositorOriginRect): string {
	return `${Math.round(rect.x)},${Math.round(rect.y)},${Math.round(rect.width)},${Math.round(rect.height)}`;
}

export function collectOriginAppIds(entry: DockAppEntry): string[] {
	const ids = new Set<string>();
	const add = (raw?: string | null) => {
		const clean = String(raw ?? '').trim().replace(/\.desktop$/i, '');
		if (clean) {
			ids.add(clean);
			ids.add(clean.toLowerCase());
		}
	};
	add(entry.key);
	add(entry.appId);
	add(entry.desktopId);
	if (entry.windows.length > 0) {
		for (const w of entry.windows) add(w.appId);
	}
	const desktopStem = String(entry.desktopId ?? entry.appId ?? '')
		.trim()
		.replace(/\.desktop$/i, '');
	const dotIdx = desktopStem.lastIndexOf('.');
	if (dotIdx >= 0 && dotIdx + 1 < desktopStem.length) {
		add(desktopStem.slice(dotIdx + 1));
	}
	if (entry.name) {
		const cleanName = entry.name.trim();
		if (cleanName && !/\s/.test(cleanName)) add(cleanName);
		const slug = cleanName.toLowerCase().replace(/[^a-z0-9]+/g, '');
		if (slug.length >= 2) add(slug);
	}
	return Array.from(ids);
}

export function isPointerDraggedOutsideDock(
	position: DockPosition,
	bounds: BoundsRect,
	x: number,
	y: number,
	pad = 42
): boolean {
	if (position === 'bottom') {
		return y < bounds.y - pad;
	}
	if (position === 'left') {
		return x > bounds.x + bounds.width + pad;
	}
	if (position === 'right') {
		return x < bounds.x - pad;
	}
	return false;
}

export function extractDropTargets(payload: NativeDropPayload, allowAnyUri = false): string[] {
	const raw =
		payload.files.length > 0
			? payload.files
			: payload.text
				? payload.text
						.split(/\r?\n/)
						.map((line) => line.trim())
						.filter(Boolean)
				: [];

	const out: string[] = [];
	for (const item of raw) {
		if (item.startsWith('/')) {
			out.push(item);
		} else if (/^file:\/\//i.test(item)) {
			const stripped = item.replace(/^file:\/\//i, '');
			try {
				out.push(decodeURIComponent(stripped));
			} catch {
				out.push(stripped);
			}
		} else if (allowAnyUri && /^[a-z][a-z0-9+.-]*:\/\//i.test(item)) {
			out.push(item);
		}
	}
	return out;
}

export function computePreviewDimensions(visibleWindowCount: number): { width: number; height: number } {
	return {
		width: visibleWindowCount <= 2 ? 228 : 202,
		height: visibleWindowCount <= 2 ? 140 : 124
	};
}

export function formatDockItemAriaLabel(entry: DockAppEntry): string {
	return `${entry.name}${entry.runningCount > 0 ? `, ${entry.runningCount} open ${entry.runningCount === 1 ? 'window' : 'windows'}` : ''}${entry.badgeCount > 0 ? `, ${entry.badgeCount} unread` : ''}${entry.progress !== null ? `, ${Math.round(entry.progress * 100)}% progress` : ''}${entry.focused ? ', focused' : ''}${entry.urgent ? ', needs attention' : ''}`;
}
