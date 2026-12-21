import { getGI } from '#gtk';

export interface CanvasTextStyle {
	font?: string;
	color?: string;
	align?: 'left' | 'center' | 'right';
	maxWidth?: number;
	ellipsis?: boolean;
}

export interface CanvasTextMetrics {
	readonly width: number;
	readonly height: number;
}

export interface WrappedCanvasTextStyle {
	fontFamily?: string;
	fontWeight?: 'normal' | 'medium' | 'semibold' | 'bold';
	fontSizePx?: number;
	maxWidth: number;
	align?: 'left' | 'center' | 'right';
}

export interface WrappedTextLineMetric {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly charStart: number;
	readonly charEnd: number;
}

export interface WrappedTextLayoutHandle {
	readonly width: number;
	readonly height: number;
	readonly lineCount: number;
	readonly lines: readonly WrappedTextLineMetric[];
	draw(cr: any, x: number, y: number, color?: readonly [number, number, number, number] | string): void;
}

function applyCssColor(cr: any, colorStr: string): void {
	const raw = colorStr.trim();
	if (raw.startsWith('#')) {
		const hex = raw.slice(1);
		if (hex.length === 3 || hex.length === 4) {
			const r = parseInt(hex[0] + hex[0], 16) / 255;
			const g = parseInt(hex[1] + hex[1], 16) / 255;
			const b = parseInt(hex[2] + hex[2], 16) / 255;
			const a = hex.length === 4 ? parseInt(hex[3] + hex[3], 16) / 255 : 1;
			cr.setSourceRGBA?.(r, g, b, a);
			return;
		}
		if (hex.length === 6 || hex.length === 8) {
			const r = parseInt(hex.slice(0, 2), 16) / 255;
			const g = parseInt(hex.slice(2, 4), 16) / 255;
			const b = parseInt(hex.slice(4, 6), 16) / 255;
			const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
			cr.setSourceRGBA?.(r, g, b, a);
			return;
		}
	}
	const rgba = raw.match(/^rgba?\(\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)\s*[,\s]\s*([0-9.]+)(?:\s*[,/]\s*([0-9.]+%?))?\s*\)$/i);
	if (rgba) {
		const r = Math.min(1, Math.max(0, Number(rgba[1]) / 255));
		const g = Math.min(1, Math.max(0, Number(rgba[2]) / 255));
		const b = Math.min(1, Math.max(0, Number(rgba[3]) / 255));
		const aRaw = rgba[4];
		const a =
			aRaw === undefined
				? 1
				: aRaw.endsWith('%')
					? Math.min(1, Math.max(0, parseFloat(aRaw) / 100))
					: Math.min(1, Math.max(0, Number(aRaw)));
		cr.setSourceRGBA?.(r, g, b, a);
	}
}

function preparePangoLayout(cr: any, text: string, style?: CanvasTextStyle): { layout: any; width: number; height: number } | null {
	const PangoCairo = getGI('PangoCairo', '1.0');
	const Pango = getGI('Pango', '1.0');
	if (!PangoCairo?.create_layout || !Pango) return null;

	const layout = PangoCairo.create_layout(cr);
	layout.set_text(String(text), -1);

	if (style?.font && Pango.FontDescription?.from_string) {
		layout.set_font_description(Pango.FontDescription.from_string(style.font));
	}
	if (style?.maxWidth !== undefined && style.maxWidth > 0) {
		layout.set_width(Math.round(style.maxWidth * (Pango.SCALE ?? 1024)));
	}
	if (style?.ellipsis && Pango.EllipsizeMode?.END !== undefined) {
		layout.set_ellipsize(Pango.EllipsizeMode.END);
	}
	if (style?.align && Pango.Alignment) {
		const alignVal =
			style.align === 'center'
				? Pango.Alignment.CENTER
				: style.align === 'right'
					? Pango.Alignment.RIGHT
					: Pango.Alignment.LEFT;
		layout.set_alignment(alignVal);
	}

	const [w, h] = layout.get_pixel_size();
	return { layout, width: Number(w) || 0, height: Number(h) || 0 };
}

export function measureCanvasText(cr: any, text: string, style?: CanvasTextStyle): CanvasTextMetrics {
	const res = preparePangoLayout(cr, text, style);
	if (res) return { width: res.width, height: res.height };
	return { width: String(text).length * 7, height: 14 };
}

export function drawCanvasText(
	cr: any,
	text: string,
	x: number,
	y: number,
	style?: CanvasTextStyle
): CanvasTextMetrics {
	const PangoCairo = getGI('PangoCairo', '1.0');
	const res = preparePangoLayout(cr, text, style);
	if (!res || !PangoCairo?.show_layout) {
		return { width: 0, height: 0 };
	}

	let drawX = x;
	if (style?.maxWidth === undefined) {
		if (style?.align === 'center') drawX -= res.width / 2;
		else if (style?.align === 'right') drawX -= res.width;
	}

	cr.save?.();
	try {
		if (style?.color) applyCssColor(cr, style.color);
		cr.moveTo?.(drawX, y);
		PangoCairo.show_layout(cr, res.layout);
	} finally {
		cr.restore?.();
	}
	return { width: res.width, height: res.height };
}

/**
 * Enumerates installed system font families via PangoCairo (returns `[]` outside GJS).
 */
export function listSystemFontFamilies(): string[] {
	try {
		const PangoCairo = getGI('PangoCairo', '1.0');
		const fontMap = PangoCairo?.FontMap?.get_default?.();
		const families = fontMap?.list_families?.();
		if (!Array.isArray(families)) return [];
		const out = new Set<string>();
		for (const fam of families) {
			const name = fam?.get_name?.();
			if (typeof name === 'string' && name.trim()) out.add(name.trim());
		}
		return [...out].sort((a, b) => a.localeCompare(b));
	} catch {
		return [];
	}
}

const wrappedFontDescCache = new Map<string, any>();

function buildUtf8ByteToUtf16Map(str: string): Uint32Array {
	const bytes: number[] = [];
	for (let i = 0; i < str.length; i++) {
		const code = str.codePointAt(i) ?? 0;
		const charUnits = code > 0xffff ? 2 : 1;
		let byteLen = 1;
		if (code > 0xffff) byteLen = 4;
		else if (code > 0x7ff) byteLen = 3;
		else if (code > 0x7f) byteLen = 2;
		for (let b = 0; b < byteLen; b++) {
			bytes.push(i);
		}
		if (charUnits === 2) i++;
	}
	bytes.push(str.length);
	return Uint32Array.from(bytes);
}

function collectWrappedLineMetrics(
	layout: any,
	str: string,
	scale: number
): WrappedTextLineMetric[] {
	const lines: WrappedTextLineMetric[] = [];
	try {
		const iter = layout.get_iter?.();
		if (!iter) return lines;
		const byteToUtf16 = buildUtf8ByteToUtf16Map(str);
		const maxByte = byteToUtf16.length - 1;
		const mapByte = (raw: number): number => {
			if (!Number.isFinite(raw) || raw <= 0) return 0;
			if (raw >= maxByte) return str.length;
			return byteToUtf16[raw] ?? str.length;
		};
		do {
			const [, logicalRect] = iter.get_line_extents?.() ?? [null, null];
			const pLine = iter.get_line_readonly?.() ?? iter.get_line?.();
			const startByte = Number(pLine?.start_index ?? 0);
			const byteLen = Number(pLine?.length ?? 0);
			const charStart = mapByte(startByte);
			const charEnd = mapByte(startByte + Math.max(0, byteLen));
			lines.push({
				x: Number(logicalRect?.x ?? 0) / scale,
				y: Number(logicalRect?.y ?? 0) / scale,
				width: Number(logicalRect?.width ?? 0) / scale,
				height: Number(logicalRect?.height ?? 0) / scale,
				charStart,
				charEnd: Math.max(charStart, charEnd)
			});
		} while (iter.next_line?.());
	} catch {
		return [];
	}
	return lines;
}

/**
 * Creates a reusable word/char-wrapped text layout for multi-line canvas rendering (e.g. lyrics),
 * exposing measured dimensions, wrapped line count, and clipped/alpha-safe drawing without exposing Pango.
 */
export function createWrappedTextLayout(
	cr: any,
	text: string,
	style: WrappedCanvasTextStyle
): WrappedTextLayoutHandle | null {
	try {
		const PangoCairo = getGI('PangoCairo', '1.0');
		const Pango = getGI('Pango', '1.0');
		if (!PangoCairo?.create_layout || !PangoCairo?.show_layout || !Pango) return null;

		const family = style.fontFamily?.trim() || 'Adwaita Sans';
		const sizePt = Math.max(6, Math.round((style.fontSizePx ?? 16) * 0.76));
		const weight =
			style.fontWeight === 'bold'
				? 'Bold'
				: style.fontWeight === 'semibold'
					? 'SemiBold'
					: style.fontWeight === 'medium'
						? 'Medium'
						: '';
		const descStr = weight ? `${family} ${weight} ${sizePt}` : `${family} ${sizePt}`;
		let fd = wrappedFontDescCache.get(descStr);
		if (!fd && Pango.FontDescription?.from_string) {
			fd = Pango.FontDescription.from_string(descStr);
			if (wrappedFontDescCache.size > 64) wrappedFontDescCache.clear();
			wrappedFontDescCache.set(descStr, fd);
		}

		const layout = PangoCairo.create_layout(cr);
		if (fd) layout.set_font_description(fd);
		layout.set_width(Math.max(60, Math.floor(style.maxWidth)) * (Pango.SCALE ?? 1024));
		if (Pango.WrapMode?.WORD_CHAR !== undefined) {
			layout.set_wrap(Pango.WrapMode.WORD_CHAR);
		}
		if (Pango.Alignment) {
			const alignVal =
				style.align === 'center'
					? Pango.Alignment.CENTER
					: style.align === 'right'
						? Pango.Alignment.RIGHT
						: Pango.Alignment.LEFT;
			layout.set_alignment(alignVal);
		}
		const str = String(text);
		layout.set_text(str, -1);

		const [, logical] = layout.get_pixel_extents?.() ?? [null, null];
		const width = Number(logical?.width ?? 0) || 0;
		const height = Number(logical?.height ?? 0) || 0;
		const lineCount = Math.max(1, Number(layout.get_line_count?.() ?? 1));
		const scale = Number(Pango.SCALE ?? 1024) || 1024;
		const lines = collectWrappedLineMetrics(layout, str, scale);

		return {
			width,
			height,
			lineCount,
			lines,
			draw(targetCr, x, y, color) {
				targetCr.save?.();
				try {
					if (Array.isArray(color) && color.length >= 3) {
						targetCr.setSourceRGBA?.(
							Number(color[0]),
							Number(color[1]),
							Number(color[2]),
							color[3] === undefined ? 1 : Number(color[3])
						);
					} else if (typeof color === 'string') {
						applyCssColor(targetCr, color);
					}
					targetCr.moveTo?.(x, y);
					PangoCairo.show_layout(targetCr, layout);
				} finally {
					targetCr.restore?.();
				}
			}
		};
	} catch {
		return null;
	}
}
