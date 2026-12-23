/**
 * Control Center Typed Style Rules (`src/modules/control-center/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic typed declarations compiled via
 * `compileStyleRules()` from `#ui`. Shared EditableGridStage rules live in `src/styles/primitives.css`.
 */

import type { StyleRule } from '#ui';

export const controlCenterStyles: readonly StyleRule[] = [
	{ selector: '.cc-panel-root', style: { minWidth: 280 } },
	{ selector: '.cc-panel-root.standalone', style: { padding: 12 } },

	{
		selector: '.cc-pill .cc-pill-glyph.on',
		style: { fg: 'color-mix(in srgb, var(--shell-fg) 68%, var(--shell-secondary))' }
	},
	{ selector: '.cc-pill .cc-pill-glyph.off', style: { fg: 'var(--shell-fg-muted)' } },

	// === Root Header Bar & Inline Toast Banner ===
	{
		selector: '.cc-header-bar',
		style: {
			minHeight: 40,
			padding: '0 2px 2px 2px',
			margin: 0,
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			borderBottom: '1px solid transparent',
			shadow: 'none',
			transition: 'padding var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: '.cc-header-bar.editing',
		style: {
			padding: '0 2px 6px 2px',
			marginBottom: 2,
			borderBottomColor: 'color-mix(in srgb, var(--shell-primary) 28%, var(--shell-border))'
		}
	},
	{
		selector: '.cc-user-avatar',
		style: {
			minWidth: 40,
			minHeight: 40,
			padding: 0,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-tint-2)',
			border: '1px solid var(--shell-tint-3)'
		}
	},
	{
		selector: '.cc-user-avatar.photo',
		style: {
			bg: 'transparent',
			borderColor: 'color-mix(in srgb, var(--shell-fg) 20%, transparent)'
		}
	},
	{
		selector: '.cc-user-avatar.editing',
		style: {
			bg: 'color-mix(in srgb, var(--shell-primary) 10%, var(--shell-tint-2))',
			borderColor: 'color-mix(in srgb, var(--shell-primary) 32%, transparent)'
		}
	},
	{
		selector: '.cc-avatar-icon, .cc-badge-icon',
		style: { fg: 'color-mix(in srgb, var(--shell-fg) 42%, var(--shell-primary))' }
	},
	{
		selector: '.cc-panel-root button.cc-power-btn',
		style: { fg: 'color-mix(in srgb, var(--shell-error) 86%, var(--shell-fg))' }
	},
	{
		selector: '.cc-panel-root button.cc-power-btn:hover',
		style: { fg: 'var(--shell-on-danger)' }
	},
	{
		selector: '.cc-toast-banner',
		style: {
			padding: '7px 10px',
			radius: 'var(--shell-radius-card)',
			bg: 'color-mix(in srgb, var(--shell-primary) 8%, var(--shell-card-bg))',
			border: '1px solid color-mix(in srgb, var(--shell-primary) 26%, var(--shell-border))',
			shadow: 'none'
		}
	},
	{
		selector: '.cc-toast-label',
		style: { fontSize: 'var(--shell-text-sm)', fontWeight: 600, fg: 'var(--shell-fg)' }
	},
	{ selector: 'button.cc-toast-undo', style: { minHeight: 24, padding: '2px 10px' } },
	{
		selector: 'button.cc-toast-dismiss, button.cc-inline-btn',
		style: { minWidth: 26, minHeight: 26, padding: 0, radius: 'var(--shell-radius-chip)' }
	},

	// === Subpage Container, Add-Tile Picker & Tile Ergonomics ===
	{ selector: '.cc-subpage-wrap', style: { minHeight: 180 } },
	{ selector: '.cc-add-list', style: { padding: 4 } },
	{ selector: '.cc-add-empty', style: { padding: 16 } },
	{
		selector: 'button.cc-add-row',
		style: { padding: '8px 10px', radius: 'var(--shell-radius-card)' }
	},
	{
		selector: '.cc-icon-badge',
		style: {
			minWidth: 34,
			minHeight: 34,
			radius: 'var(--shell-radius-icon)',
			bg: 'var(--shell-tint-2)',
			border: '1px solid var(--shell-border)'
		}
	},
	{
		selector: '.cc-panel-root centerbox > .tile-subtitle',
		style: { fontWeight: 600, fg: 'var(--shell-fg)' }
	},
	{
		selector: '.cc-panel-root .tile-value.dragging, .tile-capsule-val.dragging',
		style: { fg: 'color-mix(in srgb, var(--shell-fg) 62%, var(--shell-primary))' }
	},
	{
		selector: '.cc-panel-root .tile-meter-host:hover',
		style: { borderColor: 'var(--shell-border-strong)' }
	},
	{
		selector: '.cc-panel-root .tile.interactive:hover .tile-chevron',
		style: { fg: 'var(--shell-fg)', transform: 'translateX(2px)' }
	},
	{
		selector: '.cc-panel-root .tile.interactive:dir(rtl):hover .tile-chevron',
		style: { transform: 'translateX(-2px)' }
	},

	// === Control Center Edit-Mode Extras ===
	{
		selector: '.cc-tile-wrap.editing .tile-chevron, .cc-tile-wrap.editing .tile-capsule-expand-btn',
		style: { opacity: 0 }
	},
	{ selector: '.cc-tile-wrap.compact .cc-edit-capsule', style: { padding: '1px 2px' } },
	{ selector: '.cc-edit-capsule.has-pinned', style: { opacity: 0.92 } },
	{
		selector: '.cc-tile-wrap.compact button.cc-edit-remove, .cc-tile-wrap.compact button.cc-edit-pin',
		style: { minWidth: 16, minHeight: 16 }
	},
	{
		selector: 'button.cc-edit-pin:hover',
		style: { bg: 'var(--shell-tint-3)', fg: 'var(--shell-fg)' }
	},
	{
		selector: 'button.cc-edit-pin.pinned',
		style: { bg: 'var(--shell-primary)', fg: 'var(--shell-on-primary)' }
	},
	{
		selector: 'button.cc-edit-pin.pinned:hover',
		style: { bg: 'color-mix(in srgb, var(--shell-primary) 86%, var(--shell-fg))' }
	},
	{
		selector: '.cc-tile-wrap.compact .cc-resize-handle-zone',
		style: { minWidth: 14, paddingRight: 3 }
	},
	{ selector: '.cc-tile-wrap.compact .cc-resize-pill', style: { minHeight: 14 } },
	{
		selector: '.cc-tile-wrap.compact .cc-resize-corner-grip',
		style: { minWidth: 8, minHeight: 8 }
	},
	{
		selector: '.cc-drag-overlay .tile, .cc-drag-overlay button.tile',
		style: { borderColor: 'color-mix(in srgb, var(--shell-fg) 26%, transparent)' }
	},
	{ selector: '.cc-drag-overlay.settling', style: { shadow: 'var(--shell-shadow-bar)' } },
	{
		selector: '.tablet-mode button.cc-toast-dismiss, .tablet-mode button.cc-edit-remove, .tablet-mode button.cc-edit-pin',
		style: { minWidth: 44, minHeight: 44 }
	},

	// === Capsule Slider Overlay Typography & Action ===
	{
		selector: '.tile-capsule-title',
		style: {
			fontSize: 'var(--shell-text-md)',
			fontWeight: 600,
			fg: 'var(--shell-fg)',
			textShadow: 'none'
		}
	},
	{
		selector: '.tile-capsule-val',
		style: {
			fontSize: 'var(--shell-text-sm)',
			fontWeight: 600,
			fg: 'var(--shell-fg-muted)',
			textShadow: 'none'
		}
	},
	{
		selector: '.tile-icon-circle.tile-capsule-icon, button.tile-icon-circle.tile-capsule-icon',
		style: {
			bg: 'var(--shell-tint-2)',
			bgImage: 'none',
			borderColor: 'transparent',
			fg: 'var(--shell-fg-muted)',
			shadow: 'none'
		}
	},
	{
		selector: '.tile-icon-circle.tile-capsule-icon.active, button.tile-icon-circle.tile-capsule-icon.active',
		style: {
			bg: 'var(--shell-tint-2)',
			bgImage: 'none',
			borderColor: 'transparent',
			fg: 'var(--shell-primary)',
			shadow: 'none'
		}
	},
	{
		selector: 'button.tile-icon-circle.tile-capsule-icon:hover, button.tile-icon-circle.tile-capsule-icon.active:hover',
		style: { bg: 'var(--shell-tint-4)' }
	},
	{
		selector: '.tile-vertical-pct-pill',
		style: {
			padding: 0,
			marginLeft: 0,
			bg: 'transparent',
			fg: 'color-mix(in srgb, var(--shell-fg) 76%, var(--shell-fg-muted))',
			fontSize: 'var(--shell-text-sm)',
			fontWeight: 600,
			textShadow: 'none'
		}
	},
	{
		selector: 'button.tile-capsule-expand-btn',
		style: {
			minWidth: 28,
			minHeight: 28,
			padding: 0,
			radius: 'var(--shell-radius-icon)',
			bg: 'transparent',
			bgImage: 'none',
			border: '1px solid transparent',
			shadow: 'none',
			fg: 'var(--shell-fg-muted)',
			transition: 'background-color var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.tile-capsule-expand-btn:hover',
		style: { bg: 'var(--shell-tint-2)', fg: 'var(--shell-fg)' }
	},
	{ selector: 'button.tile-capsule-expand-btn:active', style: { opacity: 0.86 } },

	// === Inline Quick-Expand Drawer ===
	{
		selector: '.cc-tile-wrap.inline-active',
		style: {
			radius: 'var(--shell-radius-card)',
			outline: '1px solid color-mix(in srgb, var(--shell-primary) 55%, var(--shell-border-strong))',
			outlineOffset: -1
		}
	},
	{ selector: '.cc-inline-revealer', style: { margin: 0 } },
	{
		selector: '.cc-inline-drawer',
		style: {
			padding: '8px 10px 10px 10px',
			marginTop: 2,
			borderColor: 'var(--shell-border-strong)',
			shadow: 'none'
		}
	},
	{
		selector: '.cc-inline-header',
		style: { minHeight: 28, paddingBottom: 6, borderBottom: '1px solid var(--shell-border)' }
	},
	{
		selector: '.cc-inline-title',
		style: { fontSize: 'var(--shell-text-sm)', fontWeight: 700, fg: 'var(--shell-fg)' }
	},
	{
		selector: '.cc-inline-scroll',
		style: { bg: 'transparent', opacity: 1, transition: 'opacity var(--shell-dur-fast) ease' }
	},
	{ selector: '.cc-inline-scroll.switching', style: { opacity: 0.25, transition: 'none' } },

	// === Multi-Page Indicators & Cross-Page Drop Targets ===
	{
		selector: '.cc-page-stack',
		style: {
			bg: 'transparent',
			transition: 'transform var(--shell-dur-fast) cubic-bezier(0.22, 1, 0.36, 1)'
		}
	},
	{ selector: '.cc-page-stack.bounce-left', style: { transform: 'translateX(10px)' } },
	{ selector: '.cc-page-stack.bounce-right', style: { transform: 'translateX(-10px)' } },
	{ selector: '.cc-page-dots', style: { padding: 0, marginTop: -3, marginBottom: 0 } },
	{
		selector: 'button.cc-page-dot',
		style: {
			minWidth: 0,
			minHeight: 0,
			padding: '4px 3px',
			margin: 0,
			radius: 'var(--shell-radius-chip)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none'
		}
	},
	{
		selector: '.cc-page-dot-pill',
		style: {
			minWidth: 6,
			minHeight: 6,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-tint-4)',
			transition:
				'min-width var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), min-height var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), background-color var(--shell-dur-fast) ease, box-shadow var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.cc-page-dot:hover .cc-page-dot-pill',
		style: { bg: 'color-mix(in srgb, var(--shell-fg) 56%, transparent)' }
	},
	{
		selector: 'button.cc-page-dot.active .cc-page-dot-pill',
		style: { minWidth: 20, bg: 'var(--shell-primary)' }
	},
	{
		selector: 'button.cc-page-dot.drop-target .cc-page-dot-pill',
		style: {
			minWidth: 24,
			minHeight: 8,
			bg: 'var(--shell-primary)',
			shadow: '0 0 0 2px color-mix(in srgb, var(--shell-primary) 35%, transparent)'
		}
	},
	{
		selector: 'button.cc-page-dot.cc-page-dot-add',
		style: {
			minWidth: 18,
			minHeight: 18,
			padding: 0,
			marginLeft: 2,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-tint-2)',
			border: '1px solid var(--shell-border)',
			fg: 'var(--shell-fg-muted)',
			transition:
				'background-color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease, box-shadow var(--shell-dur-fast) ease, transform var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.cc-page-dot.cc-page-dot-add:hover',
		style: { bg: 'var(--shell-tint-3)', fg: 'var(--shell-fg)' }
	},
	{
		selector: 'button.cc-page-dot.cc-page-dot-add.drop-target',
		style: {
			bg: 'color-mix(in srgb, var(--shell-primary) 28%, var(--shell-card-bg))',
			borderColor: 'var(--shell-primary)',
			fg: 'var(--shell-fg)',
			shadow: '0 0 0 2px color-mix(in srgb, var(--shell-primary) 35%, transparent)',
			transform: 'scale(1.12)'
		}
	},
	{
		selector: '.cc-edge-drop-hint',
		style: {
			minWidth: 56,
			padding: '8px 6px',
			radius: 'var(--shell-radius-card)',
			bg: 'color-mix(in srgb, var(--shell-primary) 22%, var(--shell-surface-elevated))',
			border: '1.5px solid var(--shell-primary)',
			fg: 'var(--shell-fg)',
			shadow: 'var(--shell-shadow-bar)'
		}
	},
	{
		selector: '.cc-edge-drop-label',
		style: { fontSize: 'var(--shell-text-xs)', fontWeight: 700, fg: 'var(--shell-fg)' }
	},
	{
		selector: '.cc-empty-page-zone',
		style: {
			minHeight: 112,
			padding: 16,
			radius: 'var(--shell-radius-card)',
			border: '1.5px dashed color-mix(in srgb, var(--shell-primary) 42%, var(--shell-border-strong))',
			bg: 'color-mix(in srgb, var(--shell-primary) 5%, transparent)'
		}
	}
];
