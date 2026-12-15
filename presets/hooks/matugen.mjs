/**
 * Sauce runtime hook: Matugen 4.2 bridge (external — zero host coupling).
 *
 * Listens to `host:theme-changed` and passes Sauce's full 10-axis Theme Pack metadata
 * (`surface`, `typography`, `geometry`, `motion`, `icons`, `assets`, `palette`) into
 * `matugen` via `--import-json-string`. Debounced (250ms) so live slider drags never
 * spawn overlapping matugen runs.
 */

function stripHex(hex, fallback = '1c1c20') {
	const clean = String(hex ?? '').trim().replace(/^#/, '');
	return /^[0-9a-fA-F]{6}$/.test(clean) ? clean.toLowerCase() : fallback;
}

function withAlphaHex(hex, alpha01) {
	const rgb = stripHex(hex);
	const a = Math.max(0, Math.min(255, Math.round(alpha01 * 255)))
		.toString(16)
		.padStart(2, '0');
	return `#${rgb}${a}`;
}

function toArgb(hex, alphaHex = 'ff') {
	return `#${alphaHex}${stripHex(hex)}`;
}

function mixHex(hex, targetHex, amount) {
	const a = stripHex(hex);
	const b = stripHex(targetHex);
	const ch = (i) => {
		const va = parseInt(a.slice(i, i + 2), 16);
		const vb = parseInt(b.slice(i, i + 2), 16);
		return Math.max(0, Math.min(255, Math.round(va + (vb - va) * amount)))
			.toString(16)
			.padStart(2, '0');
	};
	return `#${ch(0)}${ch(2)}${ch(4)}`;
}

function normalizeMatugenScheme(raw) {
	const clean = String(raw ?? '').trim().toLowerCase();
	if (!clean) return 'scheme-tonal-spot';
	return clean.startsWith('scheme-') ? clean : `scheme-${clean}`;
}

let debounceTimer = null;
let latestRun = null;

async function runMatugen(event, sauce) {
	const pal = event?.palette ?? {};
	const surf = event?.surface ?? {};
	const typo = event?.typography ?? {};
	const geom = event?.geometry ?? {};
	const wpCfg = event?.wallpaperConfig ?? {};
	const icons = event?.icons ?? {};

	const isLight = Boolean(event?.isLight);
	const opaque = Boolean(surf.opaque ?? event?.opaque);
	const opacity = Number.isFinite(Number(surf.opacity ?? event?.opacity))
		? Math.max(0.1, Math.min(1, Number(surf.opacity ?? event?.opacity)))
		: opaque
			? 1.0
			: 0.65;
	const opacityPct = Math.round(opacity * 100);
	const blur = typeof surf.blur === 'boolean' ? surf.blur : !opaque;
	const blurRadius = Number.isFinite(Number(surf.blurRadius)) ? Number(surf.blurRadius) : blur ? 6 : 0;
	const blurNoise = Number.isFinite(Number(surf.blurNoise)) ? Number(surf.blurNoise) : blur ? 0.015 : 0;
	const blurSaturation = Number.isFinite(Number(surf.blurSaturation))
		? Number(surf.blurSaturation)
		: blur
			? 1.5
			: 1.0;

	const style = String(event?.style ?? 'glass');
	const font = String(typo.font ?? event?.font ?? 'Adwaita Sans');
	const monoFont = String(typo.monoFont ?? event?.monoFont ?? 'Adwaita Mono');
	const fontSize = Number.isFinite(Number(typo.fontSize ?? event?.fontSize))
		? Number(typo.fontSize ?? event?.fontSize)
		: 13;
	const radius = Number.isFinite(Number(geom.radius ?? event?.radius))
		? Number(geom.radius ?? event?.radius)
		: 14;
	const strokeWidth = Number.isFinite(Number(geom.strokeWidth)) ? Number(geom.strokeWidth) : 1;
	const corner = String(geom.corner ?? 'rounded');
	const finish = String(surf.finish ?? (opaque ? 'matte' : 'glass'));
	const elevation = String(geom.elevation ?? (opaque ? 'shadow' : 'glass-rim'));

	const bg = pal.background || (isLight ? '#eef2f8' : '#1c1c20');
	const surface = pal.surface || (isLight ? '#f5f7fb' : '#222226');
	const card = pal.surfaceVariant || (isLight ? '#e8edf5' : '#2e2e32');
	const fg = pal.surfaceText || (isLight ? '#14171f' : '#ffffff');
	const muted = pal.surfaceVariantText || (isLight ? '#444b5a' : '#bababa');
	const primary = event?.primary || pal.primary || '#5b6f82';
	const onPrimary = pal.onPrimary || '#ffffff';
	const primaryContainer = pal.primaryContainer || (isLight ? '#dce7fa' : '#2e2e32');
	const secondary = event?.secondary || pal.secondary || '#bbd1e5';
	const border = pal.outline || (isLight ? '#bcc4d4' : '#485260');
	const error = pal.error || '#c01c28';
	const warning = pal.warning || '#f5c211';
	const info = pal.info || secondary;
	const success = pal.info || '#22c55e';

	const liftTarget = isLight ? '#000000' : '#ffffff';
	const surfaceAlpha = Math.min(1, opacity + 0.06);
	const cardAlpha = Math.min(1, opacity + 0.14);

	const tokens = {
		sauce: {
			style,
			finish,
			corner,
			elevation,
			hard_shadow: elevation === 'offset',
			stroke_width: strokeWidth,
			icon_theme: String(icons.gtkTheme ?? ''),
			cursor_theme: String(icons.cursorTheme ?? ''),
			is_light: isLight,
			opaque,
			opacity: Number(opacity.toFixed(2)),
			opacity_pct: opacityPct,
			surface_opacity_pct: Math.round(surfaceAlpha * 100),
			card_opacity_pct: Math.round(cardAlpha * 100),
			blur,
			blur_radius: blurRadius,
			blur_noise: blurNoise,
			blur_saturation: blurSaturation,
			font,
			mono_font: monoFont,
			font_size: fontSize,
			radius,
			bg,
			bg_strip: stripHex(bg),
			bg_argb: toArgb(bg),
			bg_glass: withAlphaHex(bg, opacity),
			bg_dark: mixHex(bg, '#000000', 0.25),
			bg_dark_argb: toArgb(mixHex(bg, '#000000', 0.25)),
			surface,
			surface_strip: stripHex(surface),
			surface_argb: toArgb(surface),
			surface_glass: withAlphaHex(surface, surfaceAlpha),
			card,
			card_strip: stripHex(card),
			card_argb: toArgb(card),
			card_glass: withAlphaHex(card, cardAlpha),
			card_hi: mixHex(card, liftTarget, 0.14),
			card_hi_argb: toArgb(mixHex(card, liftTarget, 0.14)),
			fg,
			fg_strip: stripHex(fg),
			fg_argb: toArgb(fg),
			muted,
			muted_strip: stripHex(muted),
			muted_argb: toArgb(muted),
			muted_argb80: toArgb(muted, '80'),
			primary,
			primary_strip: stripHex(primary),
			primary_argb: toArgb(primary),
			primary_rgba: withAlphaHex(primary, 0.9),
			primary_hi: mixHex(primary, liftTarget, 0.18),
			primary_hi_strip: stripHex(mixHex(primary, liftTarget, 0.18)),
			primary_dark: mixHex(primary, '#000000', 0.2),
			on_primary: onPrimary,
			on_primary_strip: stripHex(onPrimary),
			on_primary_argb: toArgb(onPrimary),
			primary_container: primaryContainer,
			primary_container_strip: stripHex(primaryContainer),
			primary_container_argb: toArgb(primaryContainer),
			secondary,
			secondary_strip: stripHex(secondary),
			secondary_argb: toArgb(secondary),
			secondary_hi: mixHex(secondary, liftTarget, 0.18),
			secondary_hi_strip: stripHex(mixHex(secondary, liftTarget, 0.18)),
			border,
			border_strip: stripHex(border),
			border_argb: toArgb(border),
			border_rgba: withAlphaHex(border, 0.72),
			error,
			error_strip: stripHex(error),
			error_hi_strip: stripHex(mixHex(error, liftTarget, 0.18)),
			error_bg: mixHex(error, bg, 0.78),
			warning,
			warning_strip: stripHex(warning),
			warning_hi_strip: stripHex(mixHex(warning, liftTarget, 0.18)),
			success,
			success_strip: stripHex(success),
			success_hi_strip: stripHex(mixHex(success, liftTarget, 0.18)),
			success_bg: mixHex(success, bg, 0.78),
			info,
			info_strip: stripHex(info),
			info_hi_strip: stripHex(mixHex(info, liftTarget, 0.18)),
			bright0_strip: stripHex(mixHex(bg, liftTarget, 0.22)),
			assets: event?.assets ?? {}
		}
	};

	const mode = isLight ? 'light' : 'dark';
	const scheme = normalizeMatugenScheme(wpCfg.scheme);
	const wallpaper = typeof event?.wallpaper === 'string' ? event.wallpaper.trim() : '';
	const useImage = Boolean(wallpaper && wpCfg.dynamic !== false && event?.extracted);
	const argv = useImage
		? ['matugen', 'image', wallpaper, '-m', mode, '-t', scheme, '--import-json-string', JSON.stringify(tokens)]
		: [
				'matugen',
				'color',
				'hex',
				primary,
				'-m',
				mode,
				'-t',
				scheme,
				'--import-json-string',
				JSON.stringify(tokens)
			];

	try {
		await sauce.exec(argv);
	} catch (err) {
		sauce.log(`matugen failed: ${err}`);
	}
}

export default {
	on: 'host:theme-changed',
	run(event, sauce) {
		latestRun = { event, sauce };
		if (debounceTimer) clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			const cur = latestRun;
			latestRun = null;
			if (cur) void runMatugen(cur.event, cur.sauce);
		}, 250);
	}
};
