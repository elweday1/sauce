const GTK_CUSTOM_TAGS = new Set([
	'window',
	'box',
	'centerbox',
	'grid',
	'overlay',
	'fixed',
	'stack',
	'revealer',
	'scrolledwindow',
	'popover',
	'drawingarea',
	'separator',
	'progressbar',
	'spinner',
	'switch',
	'entry',
	'passwordentry',
	'searchentry',
	'scale',
	'spinbutton',
	'image',
	'picture',
	'flowbox',
	'listbox',
	'listboxrow',
	'notebook',
	'paned',
	'expander',
	'frame',
	'aspectframe',
	'actionbar',
	'headerbar',
	'menubutton',
	'togglebutton',
	'checkbutton',
	'dropdown',
	'calendar',
	'textview',
	'levelbar',
	'clamp',
	'statusbar',
	'widget'
]);

/** @type {{ compilerOptions: import('svelte/compiler').CompileOptions }} */
export default {
	compilerOptions: {
		runes: true,
		experimental: {
			async: true
		},
		warningFilter(warning) {
			// GTK4 `<label>` is a display text widget, not an HTML form `<label for="...">`.
			if (warning.code === 'a11y_label_has_associated_control') {
				return false;
			}
			// GTK4 custom-renderer leaf widgets (e.g. `<box />`, `<separator />`, `<drawingarea />`)
			// are intentionally self-closing rather than HTML non-void elements.
			if (warning.code === 'element_invalid_self_closing_tag') {
				return false;
			}
			// Suppress HTML static-element interaction false positives ONLY on GTK4 widget tags,
			// preserving genuine ARIA/role diagnostics (including `a11y_role_supports_aria_props_implicit`).
			if (warning.code === 'a11y_no_static_element_interactions') {
				const tagMatch = warning.message?.match(/<([a-z][a-z0-9-]*)\b/i);
				const tag = tagMatch?.[1]?.toLowerCase() ?? '';
				if (tag && (GTK_CUSTOM_TAGS.has(tag) || tag.includes('-'))) {
					return false;
				}
			}
			return true;
		}
	}
};
