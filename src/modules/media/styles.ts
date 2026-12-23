/**
 * Media Applet Typed Style Rules (`src/modules/media/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic typed declarations compiled via
 * `compileStyleRules()` from `#ui`. 100% GTK 4.22 valid, ZERO `outline: none`.
 */

import type { StyleRule } from '#ui';

export const mediaStyles: readonly StyleRule[] = [
	// === Top Bar Media Pill ===
	{
		selector: 'box.shell-pill.media-applet-pill, box.media-pill',
		style: {
			minHeight: 28,
			padding: '0 4px 0 7px',
			transition:
				'background-color var(--shell-dur-fast) var(--shell-ease-standard), border-color var(--shell-dur-fast) var(--shell-ease-standard)'
		}
	},
	{
		selector: 'box.shell-pill.media-applet-pill:hover, box.media-pill:hover',
		style: { bg: 'var(--shell-pill-hover-bg)', borderColor: 'var(--shell-pill-hover-border)' }
	},
	{
		selector: 'box.shell-pill.media-applet-pill.open, box.media-pill.open',
		style: {
			bg: 'var(--shell-pill-active-bg)',
			borderColor: 'color-mix(in srgb, var(--shell-primary) 55%, transparent)'
		}
	},
	{
		selector: 'button.media-pill-main-btn',
		style: {
			minWidth: 0,
			minHeight: 0,
			padding: '0 2px',
			margin: 0,
			radius: 'var(--shell-radius-xs)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			fg: 'var(--shell-fg)',
			transition: 'background-color var(--shell-dur-fast) ease'
		}
	},
	{ selector: 'button.media-pill-main-btn:hover', style: { bg: 'transparent' } },
	{ selector: '.media-info-strip', style: { padding: '0 2px' } },
	{
		selector: '.media-pill-summary, .media-summary',
		style: { fontWeight: 500, fg: 'var(--shell-fg)' }
	},
	{
		selector: '.media-pill-art-wrap',
		style: { transition: 'opacity var(--shell-dur-fast) var(--shell-ease-standard)' }
	},
	{ selector: '.media-pill.paused .media-pill-art-wrap', style: { opacity: 0.82 } },
	{
		selector: '.media-pill-art-fallback',
		style: { radius: 'var(--shell-radius-xs, 8px)', bg: 'var(--shell-tint-2)' }
	},
	{ selector: '.media-pill-stack', style: { minWidth: 0 } },
	{
		selector: '.media-pill-title',
		style: { fontSize: '12.5px', fontWeight: 600, fg: 'var(--shell-fg)', lineHeight: 1.15 }
	},
	{
		selector: '.media-pill-artist',
		style: { fontSize: 11, fontWeight: 500, fg: 'var(--shell-fg-muted)', lineHeight: 1.1 }
	},
	{
		selector: 'button.media-bar-action-btn',
		style: {
			minWidth: 32,
			minHeight: 32,
			padding: 0,
			margin: 0,
			radius: 'var(--shell-radius-xs, 8px)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			fg: 'var(--shell-fg)',
			transition:
				'background-color var(--shell-dur-fast) var(--shell-ease-standard), color var(--shell-dur-fast) ease, transform var(--shell-dur-micro) var(--shell-ease-standard)'
		}
	},
	{
		selector: 'button.media-bar-action-btn.compact',
		style: { minWidth: 26, minHeight: 22, radius: 'var(--shell-radius-chip)' }
	},
	{ selector: 'button.media-bar-action-btn:hover', style: { bg: 'var(--shell-tint-2)' } },
	{
		selector: 'button.media-bar-action-btn.playing',
		style: { bg: 'var(--shell-primary)', fg: 'var(--shell-on-primary)' }
	},
	{
		selector: 'button.media-bar-action-btn.playing:hover, button.mp-play-btn:hover',
		style: { bg: 'var(--shell-secondary)', fg: 'var(--shell-on-secondary)' }
	},
	{ selector: '.media-empty-state', style: { padding: '22px 16px' } },

	// === Album-Art Media Popover ===
	{
		selector: 'popover.media-applet-popover > contents, popover.media-popover > contents',
		style: { padding: 0 }
	},
	{
		selector: '.mp-card',
		style: { radius: 'var(--shell-radius-popover)', border: 'none' }
	},
	{
		selector: '.mp-tint-layer',
		style: {
			radius: 'var(--shell-radius-popover)',
			fg: 'var(--shell-fg)',
			bg: 'transparent',
			bgImage: 'none'
		}
	},
	{ selector: '.mp-header', style: { padding: '14px 14px 8px 14px' } },
	{
		selector: '.mp-art-thumb',
		style: {
			radius: 'var(--shell-radius-control)',
			border: '1px solid var(--shell-border)',
			bg: 'var(--shell-well-bg)'
		}
	},
	{
		selector: 'button.mp-hdr-icon-btn, button.mp-ghost-btn',
		style: {
			minWidth: 28,
			minHeight: 28,
			padding: 0,
			radius: 'var(--shell-radius-icon)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			fg: 'var(--shell-fg-muted)',
			transition:
				'background-color var(--shell-dur-fast) var(--shell-ease-standard), color var(--shell-dur-fast) ease, transform var(--shell-dur-micro) var(--shell-ease-standard)'
		}
	},
	{
		selector: 'button.mp-ghost-btn.mp-rate-btn',
		style: { minWidth: 34, padding: '0 7px' }
	},
	{
		selector: 'button.mp-hdr-icon-btn:hover, button.mp-ghost-btn:hover, button.mp-mini-icon-btn:hover',
		style: { bg: 'var(--shell-tint-2)', fg: 'var(--shell-fg)' }
	},
	{ selector: 'button.mp-ghost-btn:disabled', style: { opacity: 0.4 } },
	{
		selector: 'button.mp-hdr-icon-btn.on, button.mp-ghost-btn.on',
		style: {
			fg: 'var(--shell-primary)',
			bg: 'color-mix(in srgb, var(--shell-primary) 20%, var(--shell-tint-2))'
		}
	},
	{
		selector:
			'button.media-bar-action-btn:active, button.mp-hdr-icon-btn:active, button.mp-ghost-btn:active, button.mp-play-btn:active, button.media-tile-2d-btn:active, button.media-tile-2d-play:active',
		style: { opacity: 0.86 }
	},
	{
		selector: '.mp-title',
		style: { fontSize: 'var(--shell-text-lg)', fontWeight: 700, fg: 'var(--shell-fg)' }
	},
	{
		selector: '.mp-artist',
		style: { fontSize: 'var(--shell-text-sm)', fg: 'var(--shell-fg-muted)' }
	},
	{
		selector: '.mp-time',
		style: { fontSize: 'var(--shell-text-xs)', fg: 'var(--shell-fg-muted)' }
	},
	{
		selector: '.mp-lyrics-stage',
		style: { margin: '4px 0', bg: 'transparent' }
	},
	{
		selector: '.mp-lyrics-stage .media-lyrics-stage',
		style: { bg: 'transparent', border: 'none' }
	},
	{ selector: '.mp-deck', style: { padding: '6px 14px 14px 14px' } },
	{
		selector: 'button.mp-play-btn',
		style: {
			minWidth: 38,
			minHeight: 38,
			padding: 0,
			radius: 'var(--shell-radius-control)',
			bg: 'var(--shell-primary)',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			fg: 'var(--shell-on-primary)',
			transition:
				'border-radius var(--shell-dur-med) var(--shell-ease-enter), background-color var(--shell-dur-fast) ease, transform var(--shell-dur-micro) var(--shell-ease-standard)'
		}
	},
	{
		selector: 'button.mp-play-btn.playing',
		style: { radius: 'var(--shell-radius-icon)' }
	},
	{
		selector: 'button.mp-mini-icon-btn',
		style: {
			minWidth: 26,
			minHeight: 26,
			padding: 0,
			radius: 'var(--shell-radius-icon)',
			bg: 'var(--shell-well-bg)',
			bgImage: 'none',
			border: '1px solid var(--shell-border)',
			shadow: 'none',
			fg: 'var(--shell-fg)',
			transition: 'background-color var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.mp-mini-icon-btn.on',
		style: {
			fg: 'var(--shell-primary)',
			bg: 'color-mix(in srgb, var(--shell-primary) 18%, var(--shell-well-bg))',
			borderColor: 'color-mix(in srgb, var(--shell-primary) 42%, transparent)'
		}
	},
	{
		selector: '.mp-sheet',
		style: { padding: '10px 12px 12px 12px', fg: 'var(--shell-fg)' }
	},

	// === Accessibility Overrides ===
	{
		selector: '.reduce-transparency .mp-sheet button.shell-list-btn',
		style: { bg: 'var(--shell-card-bg)', borderColor: 'var(--shell-border)', fg: 'var(--shell-fg)' }
	},
	{
		selector: '.reduce-transparency .mp-sheet button.shell-list-btn:hover',
		style: {
			bg: 'var(--shell-card-hover)',
			borderColor: 'var(--shell-border-strong)'
		}
	},
	{
		selector: '.reduce-transparency .mp-sheet button.shell-list-btn.selected',
		style: {
			bg: 'color-mix(in srgb, var(--shell-primary) 22%, var(--shell-card-bg))',
			borderColor: 'var(--shell-primary)',
			fg: 'var(--shell-fg)'
		}
	},
	{ selector: '.reduce-transparency button.mp-ghost-btn', style: { fg: 'var(--shell-fg)' } },
	{
		selector: '.high-contrast .mp-tint-layer',
		style: { bg: '#000000', bgImage: 'none', border: '2px solid #ffffff', fg: '#ffffff' }
	},
	{
		selector: '.high-contrast button.mp-play-btn',
		style: { bg: '#ffe600', fg: '#000000', border: '2px solid #ffffff' }
	},
	{
		selector: '.high-contrast button.mp-ghost-btn.on, .high-contrast button.mp-hdr-icon-btn.on',
		style: { bg: '#001d29', fg: '#70e1ff', border: '1px solid #70e1ff' }
	},
	{
		selector:
			'.tablet-mode button.mp-hdr-icon-btn, .tablet-mode button.mp-ghost-btn, .tablet-mode button.mp-mini-icon-btn',
		style: { minWidth: 40, minHeight: 40 }
	},
	{
		selector: '.tablet-mode button.mp-play-btn',
		style: { minWidth: 46, minHeight: 46 }
	},

	// === 2D Control Center Media Tile ===
	{
		selector: '.media-lyrics-stage',
		style: { bg: 'transparent', radius: 'var(--shell-radius-control)' }
	},
	{
		selector: '.media-tile-2d',
		style: {
			radius: 'var(--shell-radius-card)',
			border: '1px solid var(--shell-border)',
			bg: 'var(--shell-card-bg)',
			shadow: 'var(--shell-rim-highlight)'
		}
	},
	{ selector: '.media-tile-2d-fallback', style: { bg: 'transparent' } },
	{
		selector: '.media-tile-2d-idle-icon',
		style: { fg: 'color-mix(in srgb, var(--shell-fg-muted) 42%, transparent)' }
	},
	{
		selector: 'button.media-tile-2d-backdrop',
		style: {
			radius: 'var(--shell-radius-card)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			transition: 'background-color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.media-tile-2d-backdrop:hover',
		style: { bg: 'rgba(255, 255, 255, 0.05)' }
	},
	{
		selector: '.media-tile-2d-badge',
		style: {
			padding: '2px 7px',
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-tint-2)',
			fg: 'var(--shell-fg-muted)',
			fontSize: 'var(--shell-text-xs)',
			fontWeight: 600
		}
	},
	{
		selector: '.media-tile-2d-badge.on-art',
		style: { bg: 'rgba(12, 15, 22, 0.56)', fg: 'rgba(255, 255, 255, 0.92)' }
	},
	{
		selector: '.media-tile-2d-chevron-pill',
		style: {
			minWidth: 22,
			minHeight: 22,
			radius: 'var(--shell-radius-icon)',
			bg: 'transparent',
			fg: 'var(--shell-fg-subtle)'
		}
	},
	{
		selector: '.media-tile-2d-chevron-pill.on-art',
		style: { bg: 'rgba(12, 15, 22, 0.45)', fg: 'rgba(255, 255, 255, 0.88)' }
	},
	{
		selector: '.media-tile-2d-title',
		style: { fontSize: 'var(--shell-text-md)', fontWeight: 700, fg: 'var(--shell-fg)' }
	},
	{
		selector: '.media-tile-2d-title.on-art',
		style: { fg: '#ffffff', textShadow: '0 1px 4px rgba(0, 0, 0, 0.6)' }
	},
	{
		selector: '.media-tile-2d-artist',
		style: { fontSize: 'var(--shell-text-xs)', fontWeight: 500, fg: 'var(--shell-fg-muted)' }
	},
	{
		selector: '.media-tile-2d-artist.on-art',
		style: { fg: 'rgba(255, 255, 255, 0.84)', textShadow: '0 1px 3px rgba(0, 0, 0, 0.55)' }
	},
	{
		selector: 'button.media-tile-2d-btn, button.media-tile-2d-play',
		style: {
			minWidth: 0,
			minHeight: 0,
			padding: 0,
			radius: 'var(--shell-radius-icon)',
			transition: 'background-color var(--shell-dur-fast) ease, transform var(--shell-dur-micro) ease'
		}
	},
	{
		selector: 'button.media-tile-2d-btn',
		style: {
			bg: 'var(--shell-tint-2)',
			bgImage: 'none',
			border: '1px solid var(--shell-border)',
			shadow: 'none',
			fg: 'var(--shell-fg)'
		}
	},
	{
		selector: 'button.media-tile-2d-btn.on-art',
		style: {
			bg: 'color-mix(in srgb, var(--shell-surface-solid) 62%, transparent)',
			borderColor: 'rgba(255, 255, 255, 0.22)',
			fg: '#ffffff'
		}
	},
	{ selector: 'button.media-tile-2d-btn:hover', style: { bg: 'var(--shell-tint-4)' } },
	{
		selector: 'button.media-tile-2d-btn.on-art:hover',
		style: { bg: 'rgba(28, 34, 48, 0.8)' }
	},
	{
		selector: 'button.media-tile-2d-play',
		style: {
			bg: 'var(--shell-primary)',
			bgImage: 'var(--shell-control-sheen)',
			border: '1px solid color-mix(in srgb, var(--shell-secondary) 48%, transparent)',
			shadow: '0 2px 8px rgba(0, 0, 0, 0.25)',
			fg: 'var(--shell-on-primary)'
		}
	},
	{
		selector: 'button.media-tile-2d-play:hover',
		style: { bg: 'color-mix(in srgb, var(--shell-primary) 88%, white)' }
	},

	// === Native ScrolledWindow Lyrics View ===
	{
		selector: '.lyrics-scroller',
		style: { bg: 'transparent', border: 'none', shadow: 'none' }
	},
	{ selector: '.lyrics-list', style: { padding: '0 12px' } },
	{
		selector: 'button.lyrics-row',
		style: {
			minWidth: 0,
			minHeight: 0,
			padding: '5px 8px',
			margin: 0,
			radius: 'var(--shell-radius-sm)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			transition: 'background-color var(--shell-dur-fast) ease, opacity var(--shell-dur-fast) ease'
		}
	},
	{ selector: 'button.lyrics-row:hover', style: { bg: 'var(--shell-tint-1)' } },
	{ selector: 'button.lyrics-row:active', style: { bg: 'var(--shell-tint-2)' } },
	{
		selector: '.lyrics-row-text',
		style: {
			fontSize: 15,
			fontWeight: 600,
			fg: 'var(--shell-fg)',
			opacity: 0.42,
			transition: 'opacity var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease'
		}
	},
	{ selector: '.lyrics-row.past .lyrics-row-text', style: { opacity: 0.48 } },
	{ selector: '.lyrics-row.manual .lyrics-row-text', style: { opacity: 0.74 } },
	{
		selector: '.lyrics-row.active .lyrics-row-text, .lyrics-row-text.active',
		style: { opacity: 1 }
	},
	{
		selector: '.lyrics-row-text.bg',
		style: { fontSize: 12, fontWeight: 500 }
	},
	{
		selector: '.lyrics-row-text.plain',
		style: { fontSize: 13, fontWeight: 500, opacity: 0.88 }
	},
	{
		selector: '.lyrics-break-dot',
		style: {
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-fg-muted)',
			opacity: 0.35,
			transition: 'background-color var(--shell-dur-fast) ease, opacity var(--shell-dur-fast) ease'
		}
	},
	{
		selector: '.lyrics-break-dot.lit',
		style: { bg: 'var(--shell-primary)', opacity: 0.96 }
	},
	{
		selector: '.lyrics-attribution',
		style: { fontSize: 11, fg: 'var(--shell-fg-muted)', opacity: 0.6 }
	}
];
