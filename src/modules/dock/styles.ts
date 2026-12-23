/**
 * Smooth Wayland App Dock Typed Style Rules (`src/modules/dock/styles.ts`).
 *
 * Replaces `style.css` with toolkit-agnostic typed declarations compiled via
 * `compileStyleRules()` from `#ui`. 100% GTK 4.22 valid, ZERO `outline: none`.
 */

import type { KeyframeRule, StyleRule } from '#ui';

export const dockKeyframes: readonly KeyframeRule[] = [
	{
		name: 'dock-urgent-pulse',
		frames: {
			'0%, 100%': { transform: 'translateY(0px) scale(1)' },
			'50%': { transform: 'translateY(-4px) scale(1.06)' }
		}
	},
	{
		name: 'dock-recents-bounce',
		frames: {
			'0%': { transform: 'translateY(0) scale(1)' },
			'32%': { transform: 'translateY(-7px) scale(1.06)' },
			'65%': { transform: 'translateY(1px) scale(0.98)' },
			'100%': { transform: 'translateY(0) scale(1)' }
		}
	},
	{
		name: 'dock-recents-badge-pulse',
		frames: {
			'0%': { transform: 'scale(1)' },
			'45%': { transform: 'scale(1.24)' },
			'100%': { transform: 'scale(1)' }
		}
	},
	{
		name: 'dock-dl-spin',
		frames: {
			from: { transform: 'rotate(0deg)' },
			to: { transform: 'rotate(360deg)' }
		}
	}
];

export const dockStyles: readonly StyleRule[] = [
	{
		selector: 'window.shell-dock-window, window.dock-edge-hotspot',
		style: { bg: 'transparent', bgImage: 'none', border: 'none', shadow: 'none' }
	},
	{
		selector: 'window.dock-stack-layer-window, window.dock-app-folder-window, .dock-viewport, .dock-revealer',
		style: { bg: 'transparent' }
	},
	{ selector: '.dock-edge-hotspot-zone', style: { bg: 'rgba(0, 0, 0, 0.004)' } },
	{ selector: '.dock-stage', style: { padding: '58px 26px 0px 26px' } },
	{ selector: '.dock-stage.dock-pos-left', style: { padding: '26px 58px 26px 4px' } },
	{ selector: '.dock-stage.dock-pos-right', style: { padding: '26px 4px 26px 58px' } },

	// === Frosted Dock Shelf & Items ===
	{
		selector: '.shell-dock-surface',
		style: {
			padding: '2px 8px 1px 8px',
			radius: 'var(--shell-radius-card)',
			bg: 'var(--shell-glass-bar)',
			bgImage: 'var(--shell-glass-sheen)',
			border: '1px solid var(--shell-glass-border, var(--shell-border))',
			shadow: 'var(--shell-shadow-bar)'
		}
	},
	{ selector: '.shell-dock-surface.vertical', style: { padding: '10px 4px 10px 3px' } },
	{
		selector: 'button.dock-item',
		style: {
			minWidth: 40,
			minHeight: 34,
			padding: '0 2px',
			radius: 'var(--shell-radius-control)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			transition: 'background-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1)'
		}
	},
	{
		selector: 'button.dock-item:focus-visible, button.dock-preview-btn:focus-visible, button.dock-preview-close:focus-visible',
		style: { outline: '2px solid var(--shell-focus-ring)', outlineOffset: 2 }
	},
	{
		selector:
			'button.dock-stack-open-btn:focus-visible, button.dock-stack-act-btn:focus-visible, button.dock-folder-title-btn:focus-visible, button.dock-folder-app-tile:focus-visible, button.dock-folder-picker-row:focus-visible',
		style: { outline: '2px solid var(--shell-focus-ring)', outlineOffset: 1 }
	},
	{
		selector: 'button.dock-item.dnd-drop-over',
		style: {
			bg: 'rgba(255, 255, 255, 0.12)',
			outlineWidth: 0,
			outlineColor: 'transparent',
			shadow: 'none'
		}
	},
	{
		selector:
			'window.shell-dock-window :drop(active), button.dock-item:drop(active), button.dock-preview-btn:drop(active), .dock-pinned-slot:drop(active)',
		style: { outlineWidth: 0, outlineColor: 'transparent', shadow: 'none', borderColor: 'transparent' }
	},
	{ selector: 'button.dock-item.dnd-drop-over .dock-icon-visual', style: { transform: 'scale(1.12)' } },
	{ selector: '.dock-pinned-slot', style: { transition: 'opacity calc(120ms * var(--shell-anim-scale)) ease' } },
	{ selector: '.dock-pinned-slot.dragging', style: { opacity: 0.96 } },
	{ selector: '.dock-pinned-slot.dragging.unpin-hint', style: { opacity: 0.42 } },
	{ selector: '.dock-icon-visual', style: { transform: 'none', transition: 'none' } },
	{
		selector: 'button.dock-item:active .dock-icon-visual',
		style: {
			transform: 'scale(0.91)',
			opacity: 0.85,
			transition: 'transform var(--shell-dur-micro) cubic-bezier(0.2, 0, 0, 1), opacity var(--shell-dur-micro) ease'
		}
	},
	{
		selector: 'button.dock-item.urgent .dock-icon-visual',
		style: { animation: 'dock-urgent-pulse calc(1500ms * var(--shell-anim-scale)) ease-in-out 3' }
	},

	// === Running Indicators, Badges & Separators ===
	{ selector: '.dock-dots', style: { minHeight: 4, minWidth: 4 } },
	{
		selector: '.dock-dot',
		style: {
			minWidth: 4,
			minHeight: 4,
			radius: 'var(--shell-radius-track)',
			bg: 'rgba(255, 255, 255, 0.88)',
			shadow: '0 0 3px rgba(0, 0, 0, 0.45)',
			transition: 'background-color var(--shell-dur-fast) ease, box-shadow var(--shell-dur-fast) ease'
		}
	},
	{
		selector: '.dock-dot.focused',
		style: { bg: '#ffffff', shadow: '0 0 5px rgba(255, 255, 255, 0.65)' }
	},
	{
		selector: '.dock-fallback-globe, .dock-app-folder-mini-globe',
		style: {
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-pill-bg)',
			border: '1px solid var(--shell-border)',
			fg: 'var(--shell-fg-muted)'
		}
	},
	{
		selector: '.dock-urgent-badge',
		style: {
			minWidth: 7,
			minHeight: 7,
			margin: 0,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-warn)',
			border: '1px solid var(--shell-surface-solid)'
		}
	},
	{
		selector: '.dock-count-badge, .dock-audio-badge, .dock-stack-count-badge',
		style: {
			minWidth: 14,
			minHeight: 14,
			padding: '0 3px',
			marginTop: -1,
			marginRight: -1,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-surface-solid)',
			fg: 'var(--shell-fg)',
			border: '1px solid var(--shell-border-strong)',
			shadow: '0 1px 3px rgba(0, 0, 0, 0.35)',
			fontSize: 9,
			fontWeight: 700,
			lineHeight: 1,
			transition:
				'background-color var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease, transform var(--shell-dur-fast) ease'
		}
	},
	{ selector: '.dock-audio-badge', style: { padding: 0 } },
	{ selector: '.dock-audio-badge.muted', style: { fg: 'var(--shell-fg-muted)', opacity: 0.85 } },
	{
		selector: '.dock-stack-count-badge.dock-recents-unseen',
		style: { bg: 'var(--shell-surface-solid)', fg: 'var(--shell-fg)', borderColor: 'var(--shell-accent)' }
	},
	{
		selector: 'button.dock-stack-btn.dock-recents-bounce .dock-stack-visual',
		style: { animation: 'dock-recents-bounce calc(380ms * var(--shell-anim-scale)) cubic-bezier(0.22, 1, 0.36, 1) 1' }
	},
	{
		selector: '.dock-recents-dl-badge',
		style: {
			minWidth: 15,
			minHeight: 15,
			marginTop: -1,
			marginRight: -1,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-surface-solid)',
			border: '1px solid var(--shell-accent)'
		}
	},
	{
		selector: '.dock-recents-dl-ring',
		style: { animation: 'dock-dl-spin calc(900ms * var(--shell-anim-scale)) linear infinite' }
	},
	{ selector: '.dock-recents-dl-arrow', style: { fg: 'var(--shell-fg)' } },
	{
		selector: '.dock-stack-count-badge.dock-recents-pulse',
		style: {
			animation: 'dock-recents-badge-pulse calc(340ms * var(--shell-anim-scale)) cubic-bezier(0.22, 1, 0.36, 1) 1'
		}
	},

	// === Folder Stacks & Popover Surfaces ===
	{
		selector:
			'.dock-stack-layer-body, .dock-app-folder-body, popover.shell-popover.dock-preview-popover > contents, popover.shell-popover.dock-preview-popover.background > contents',
		style: {
			radius: 'var(--shell-radius-card)',
			bg: 'var(--shell-surface-popover)',
			bgImage: 'var(--shell-glass-sheen)',
			border: '1px solid var(--shell-glass-border, var(--shell-border-strong))',
			fg: 'var(--shell-fg)'
		}
	},
	{ selector: '.dock-stack-layer-body', style: { padding: 10 } },
	{ selector: '.dock-app-folder-body', style: { padding: 12 } },
	{
		selector:
			'popover.shell-popover.dock-preview-popover > contents, popover.shell-popover.dock-preview-popover.background > contents',
		style: { margin: '6px 10px 8px 10px', padding: 5, shadow: 'none' }
	},
	{ selector: '.dock-stack-shelved', style: { padding: '2px 0 4px 0' } },
	{
		selector: '.dock-stack-shelved-row',
		style: {
			padding: '6px 8px',
			radius: 'var(--shell-radius-inner)',
			bg: 'var(--shell-well-bg)',
			border: '1px solid var(--shell-border)'
		}
	},
	{
		selector: '.dock-stack-shelved-track',
		style: { minHeight: 3, radius: 'var(--shell-radius-chip)', bg: 'var(--shell-pill-hover-bg)' }
	},
	{
		selector: '.dock-stack-shelved-fill',
		style: {
			minHeight: 3,
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-primary)',
			transition: 'width calc(160ms * var(--shell-anim-scale)) ease'
		}
	},
	{ selector: '.dock-stack-filters, .dock-folder-grid', style: { padding: '2px 0' } },
	{
		selector: 'button.dock-stack-filter-chip',
		style: {
			minHeight: 22,
			padding: '0 8px',
			bg: 'var(--shell-well-bg)',
			fg: 'var(--shell-fg-muted)',
			fontSize: 'var(--shell-text-xs)'
		}
	},
	{
		selector: 'button.dock-stack-filter-chip.active',
		style: {
			bg: 'var(--shell-primary-soft)',
			fg: 'var(--shell-primary)',
			borderColor: 'var(--shell-primary)'
		}
	},
	{
		selector: '.dock-stack-source-badge',
		style: {
			padding: '0 5px',
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-surface-solid)',
			fg: 'var(--shell-fg)',
			border: '1px solid var(--shell-border)',
			fontSize: 10,
			fontWeight: 600
		}
	},
	{ selector: '.dock-stack-popover-body', style: { minWidth: 0 } },
	{
		selector: '.dock-stack-header',
		style: { padding: '2px 2px 4px 2px', borderBottom: '1px solid var(--shell-border)' }
	},
	{
		selector: '.dock-stack-empty, .dock-folder-empty',
		style: {
			radius: 'var(--shell-radius-inner)',
			bg: 'var(--shell-well-bg)',
			border: '1px dashed var(--shell-border)'
		}
	},
	{ selector: '.dock-stack-empty', style: { padding: '18px 10px' } },
	{ selector: '.dock-folder-empty', style: { padding: '22px 12px' } },
	{
		selector: '.dock-stack-row',
		style: {
			padding: 2,
			radius: 'var(--shell-radius-inner)',
			transition: 'background-color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: '.dock-stack-row:hover, button.dock-folder-title-btn:hover, button.dock-folder-picker-row:hover',
		style: { bg: 'var(--shell-pill-hover-bg)' }
	},
	{
		selector: 'button.dock-stack-open-btn',
		style: {
			minHeight: 34,
			padding: '4px 6px',
			radius: 'var(--shell-radius-inner)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			fg: 'var(--shell-fg)'
		}
	},
	{
		selector: '.dock-stack-item-icon',
		style: {
			radius: 'var(--shell-radius-chip)',
			bg: 'var(--shell-well-bg)',
			border: '1px solid var(--shell-border)'
		}
	},
	{
		selector: '.dock-stack-item-name, .dock-folder-picker-name',
		style: { fontSize: 'var(--shell-text-sm)', fontWeight: 500, fg: 'var(--shell-fg)' }
	},
	{
		selector: 'button.dock-stack-act-btn',
		style: {
			minWidth: 26,
			minHeight: 26,
			padding: 0,
			radius: 'var(--shell-radius-chip)',
			bg: 'transparent',
			bgImage: 'none',
			border: '1px solid transparent',
			shadow: 'none',
			fg: 'var(--shell-fg-muted)',
			transition:
				'background-color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease, color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.dock-stack-act-btn:hover',
		style: { bg: 'var(--shell-pill-bg)', borderColor: 'var(--shell-border)', fg: 'var(--shell-fg)' }
	},
	{
		selector: 'button.dock-stack-act-btn.danger:hover',
		style: { bg: 'var(--shell-danger-bg)', borderColor: 'var(--shell-danger)', fg: 'var(--shell-danger)' }
	},
	{
		selector: '.dock-stack-header button.shell-chip.sm, .dock-folder-footer button.shell-chip.sm',
		style: { minHeight: 26, padding: '0 9px', fontSize: 'var(--shell-text-xs)' }
	},
	{
		selector:
			'.dock-stack-header button.shell-icon-btn.sm, .dock-folder-header button.shell-icon-btn.sm, .dock-folder-picker-bar button.shell-icon-btn.sm',
		style: { minWidth: 26, minHeight: 26 }
	},
	{ selector: 'progressbar.dock-progress-bar', style: { margin: '0 4px 5px 4px' } },
	{
		selector: 'progressbar.dock-progress-bar trough',
		style: {
			minHeight: 4,
			radius: 'var(--shell-radius-track)',
			bg: 'var(--shell-well-bg)',
			border: '1px solid var(--shell-border)'
		}
	},
	{
		selector: 'progressbar.dock-progress-bar progress',
		style: { minHeight: 4, radius: 'var(--shell-radius-track)', bg: 'var(--shell-secondary)' }
	},
	{
		selector: 'separator.dock-separator',
		style: {
			bg: 'rgba(255, 255, 255, 0.22)',
			minWidth: 1,
			minHeight: 1,
			margin: '8px 6px 10px 6px'
		}
	},
	{
		selector: '.shell-dock-surface.vertical separator.dock-separator',
		style: { margin: '6px 8px 6px 10px' }
	},
	{ selector: '.tablet-mode button.dock-item', style: { minWidth: 54, minHeight: 54 } },

	// === Floating Label Tooltip & Hover Window Preview ===
	{
		selector: '.dock-floating-label',
		style: {
			padding: '4px 11px',
			radius: 'var(--shell-radius-chip)',
			bg: 'rgba(28, 30, 38, 0.88)',
			bgImage: 'none',
			border: '1px solid rgba(255, 255, 255, 0.16)',
			fg: '#ffffff',
			shadow: '0 4px 14px rgba(0, 0, 0, 0.34)'
		}
	},
	{ selector: '.dock-label-text', style: { fontSize: 12, fontWeight: 500, fg: '#ffffff' } },
	{
		selector: 'button.dock-preview-btn',
		style: {
			padding: 0,
			radius: 'var(--shell-radius-pill)',
			bg: 'transparent',
			bgImage: 'none',
			border: '1.5px solid transparent',
			shadow: 'none',
			transition: 'border-color var(--shell-dur-fast) ease, transform var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1)'
		}
	},
	{ selector: 'button.dock-preview-btn:hover', style: { borderColor: 'var(--shell-border-strong)' } },
	{
		selector: 'button.dock-preview-btn.focused',
		style: { borderColor: 'color-mix(in srgb, var(--shell-secondary) 82%, transparent)' }
	},
	{ selector: 'button.dock-preview-btn:active', style: { opacity: 0.88 } },
	{
		selector: '.dock-preview-frame, .dock-preview-thumb',
		style: { radius: 'var(--shell-radius-inner)', bg: 'var(--shell-well-bg)', border: 'none' }
	},
	{
		selector: '.dock-preview-caption',
		style: {
			padding: '16px 8px 6px 8px',
			bgImage: 'linear-gradient(to top, rgba(6, 8, 14, 0.94) 0%, rgba(6, 8, 14, 0.72) 65%, rgba(6, 8, 14, 0.0) 100%)'
		}
	},
	{
		selector: '.dock-preview-focus-dot',
		style: { minWidth: 5, minHeight: 5, radius: 'var(--shell-radius-chip)', bg: 'var(--shell-secondary)' }
	},
	{
		selector: '.dock-preview-title',
		style: {
			fontSize: 'var(--shell-text-xs, 11px)',
			fontWeight: 600,
			fg: '#ffffff',
			textShadow: '0 1px 3px rgba(0, 0, 0, 0.92)'
		}
	},
	{
		selector: 'button.dock-preview-close',
		style: {
			minWidth: 28,
			minHeight: 28,
			padding: 0,
			radius: 'var(--shell-radius-chip)',
			bg: 'rgba(14, 16, 22, 0.84)',
			bgImage: 'none',
			border: '1px solid var(--shell-border-strong)',
			fg: '#ffffff',
			shadow: 'none',
			transition: 'background-color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.dock-preview-close:hover',
		style: { bg: 'var(--shell-danger)', borderColor: 'var(--shell-border-strong)', fg: 'var(--shell-on-danger)' }
	},

	// === 2x2 App Folders & Picker ===
	{
		selector: '.dock-app-folder-squircle',
		style: {
			padding: 2,
			radius: 'calc(var(--shell-radius-xs) * 1.125)',
			bg: 'color-mix(in srgb, var(--shell-fg) 14%, transparent)',
			bgImage: 'var(--shell-glass-sheen)',
			border: '1px solid color-mix(in srgb, var(--shell-fg) 24%, transparent)',
			shadow: 'inset 0 1px 0 color-mix(in srgb, var(--shell-fg) 16%, transparent)',
			transition:
				'background-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), border-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), box-shadow var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1)'
		}
	},
	{
		selector: 'button.dock-app-folder-btn:hover .dock-app-folder-squircle, .dock-app-folder-squircle.open',
		style: {
			bg: 'color-mix(in srgb, var(--shell-fg) 20%, transparent)',
			borderColor: 'color-mix(in srgb, var(--shell-fg) 36%, transparent)'
		}
	},
	{
		selector: 'button.dock-app-folder-btn.dnd-folder-target .dock-app-folder-squircle, .dock-app-folder-squircle.drop-target',
		style: {
			bg: 'var(--shell-primary-soft)',
			border: '1.5px solid var(--shell-accent)',
			shadow: '0 0 0 2px color-mix(in srgb, var(--shell-accent) 32%, transparent)'
		}
	},
	{
		selector: '.dock-folder-header',
		style: { padding: '0 2px 8px 2px', borderBottom: '1px solid var(--shell-border)' }
	},
	{
		selector: 'button.dock-folder-title-btn',
		style: {
			minHeight: 26,
			padding: '2px 6px',
			radius: 'var(--shell-radius-inner)',
			bg: 'transparent',
			bgImage: 'none',
			border: 'none',
			shadow: 'none',
			fg: 'var(--shell-fg)',
			transition: 'background-color var(--shell-dur-fast) ease'
		}
	},
	{ selector: '.dock-folder-edit-icon', style: { fg: 'var(--shell-fg-muted)', opacity: 0.65 } },
	{
		selector: 'button.dock-folder-title-btn:hover .dock-folder-edit-icon',
		style: { opacity: 1, fg: 'var(--shell-fg)' }
	},
	{
		selector: 'entry.dock-folder-rename-entry, entry.dock-folder-picker-search',
		style: {
			minHeight: 28,
			padding: '0 8px',
			radius: 'var(--shell-radius-xs, 8px)',
			outlineWidth: 0,
			outlineColor: 'transparent'
		}
	},
	{
		selector:
			'entry.dock-folder-rename-entry:focus, entry.dock-folder-rename-entry:focus-within, entry.dock-folder-rename-entry:focus-visible, entry.dock-folder-picker-search:focus, entry.dock-folder-picker-search:focus-within, entry.dock-folder-picker-search:focus-visible',
		style: {
			borderColor: 'var(--shell-focus-ring)',
			shadow: 'inset 0 0 0 0.5px var(--shell-focus-ring)',
			outlineWidth: 0,
			outlineColor: 'transparent'
		}
	},
	{
		selector: 'button.dock-folder-add-btn.active',
		style: { bg: 'var(--shell-primary-soft)', fg: 'var(--shell-primary)' }
	},
	{
		selector: 'button.dock-folder-app-tile',
		style: {
			minHeight: 82,
			padding: '8px 6px',
			radius: 'var(--shell-radius-inner)',
			bg: 'transparent',
			bgImage: 'none',
			border: '1px solid transparent',
			shadow: 'none',
			fg: 'var(--shell-fg)',
			transition:
				'background-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), border-color var(--shell-dur-fast) cubic-bezier(0.2, 0, 0, 1), transform var(--shell-dur-micro) cubic-bezier(0.2, 0, 0, 1)'
		}
	},
	{
		selector: 'button.dock-folder-app-tile:hover',
		style: { bg: 'var(--shell-pill-hover-bg)', borderColor: 'var(--shell-border)' }
	},
	{
		selector: 'button.dock-folder-app-tile:active',
		style: { bg: 'var(--shell-pill-active-bg)', transform: 'scale(0.95)' }
	},
	{
		selector: 'button.dock-folder-app-tile.dnd-drop-over',
		style: { bg: 'var(--shell-primary-soft)', borderColor: 'var(--shell-accent)' }
	},
	{
		selector: '.dock-folder-app-label',
		style: { fontSize: 'var(--shell-text-xs)', fontWeight: 500, fg: 'var(--shell-fg)' }
	},
	{
		selector: 'button.dock-folder-picker-row',
		style: {
			minHeight: 34,
			padding: '3px 8px',
			radius: 'var(--shell-radius-xs, 8px)',
			bg: 'transparent',
			bgImage: 'none',
			border: '1px solid transparent',
			shadow: 'none',
			fg: 'var(--shell-fg)',
			transition: 'background-color var(--shell-dur-fast) ease, border-color var(--shell-dur-fast) ease'
		}
	},
	{
		selector: 'button.dock-folder-picker-row.in-folder',
		style: {
			bg: 'var(--shell-primary-soft)',
			borderColor: 'color-mix(in srgb, var(--shell-accent) 40%, transparent)'
		}
	},
	{ selector: '.dock-folder-footer', style: { paddingTop: 2 } },
	{
		selector: '.dock-folder-count-label',
		style: { fontSize: 'var(--shell-text-xs)', fg: 'var(--shell-fg-muted)' }
	},

	// === Reduced Motion ===
	{
		selector: '.reduce-motion .dock-icon-visual, .reduce-motion button.dock-folder-app-tile:active',
		style: { transform: 'none' }
	}
];
