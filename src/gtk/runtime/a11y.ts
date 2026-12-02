/**
 * GTK4 Accessibility (`Gtk.Accessible`), WAI-ARIA attribute mapping, live-region
 * screen-reader announcements (`announce()`), and RTL (`Gtk.TextDirection`) helpers.
 */

import { getGI } from './gi.js';

export type AnnouncementPriority = 'low' | 'medium' | 'high';

/**
 * WAI-ARIA role names without hyphens/underscores mapped to GTK4 `Gtk.AccessibleRole` keys.
 */
const ACCESSIBLE_ROLE_ALIASES: Record<string, string> = {
	alertdialog: 'ALERT_DIALOG',
	blockquote: 'BLOCK_QUOTE',
	columnheader: 'COLUMN_HEADER',
	combobox: 'COMBO_BOX',
	gridcell: 'GRID_CELL',
	listbox: 'LIST_BOX',
	listitem: 'LIST_ITEM',
	menubar: 'MENU_BAR',
	menuitem: 'MENU_ITEM',
	menuitemcheckbox: 'MENU_ITEM_CHECKBOX',
	menuitemradio: 'MENU_ITEM_RADIO',
	progressbar: 'PROGRESS_BAR',
	radiogroup: 'RADIO_GROUP',
	rowgroup: 'ROW_GROUP',
	rowheader: 'ROW_HEADER',
	searchbox: 'SEARCH_BOX',
	sectionhead: 'SECTION_HEAD',
	spinbutton: 'SPIN_BUTTON',
	tablist: 'TAB_LIST',
	tabpanel: 'TAB_PANEL',
	textbox: 'TEXT_BOX',
	togglebutton: 'TOGGLE_BUTTON',
	treegrid: 'TREE_GRID',
	treeitem: 'TREE_ITEM',
	image: 'IMG'
};

/** Safely unwraps a `{ widget }` shadow wrapper without touching GtkDrawingArea's GObject `widget` C struct field! */
function unwrapGtkWidget(obj: any): any {
	if (!obj || typeof obj !== 'object') return obj;
	if (
		typeof obj.update_property === 'function' ||
		typeof obj.get_style_context === 'function' ||
		typeof obj.get_parent === 'function' ||
		typeof obj.announce === 'function'
	) {
		return obj;
	}
	try {
		return obj.widget ?? obj;
	} catch {
		return obj;
	}
}

/**
 * Announces a live message to assistive technologies (Orca / AT-SPI2) using GTK 4.14+
 * `Gtk.Accessible.announce()`. Safely no-ops on older GTK builds or headless mocks.
 */
export function announce(
	widget: any,
	message: string,
	priority: AnnouncementPriority = 'medium'
): boolean {
	const target = unwrapGtkWidget(widget);
	if (!target || typeof target.announce !== 'function') return false;
	const text = String(message ?? '').trim();
	if (!text) return false;

	const Gtk = getGI('Gtk', '4.0');
	const prioEnum = Gtk?.AccessibleAnnouncementPriority;
	const prioKey = priority.toUpperCase();
	const prioVal =
		prioEnum && prioKey in prioEnum
			? prioEnum[prioKey]
			: priority === 'high'
				? 2
				: priority === 'low'
					? 0
					: 1;

	try {
		target.announce(text, prioVal);
		return true;
	} catch {
		return false;
	}
}

/**
 * Coerces a friendly role string (e.g. `'button'`, `'alert-dialog'`, `'progressbar'`, `'textbox'`)
 * into a native `Gtk.AccessibleRole` enum value.
 */
export function coerceAccessibleRole(value: any): any {
	if (typeof value !== 'string') return value;
	const Gtk = getGI('Gtk', '4.0');
	const roles = Gtk?.AccessibleRole;
	if (!roles) return value;

	const raw = value.trim();
	if (!raw) return value;
	const normalized = raw.toUpperCase().replace(/[\s-]+/g, '_');
	if (normalized in roles) return roles[normalized];

	const compact = raw.toLowerCase().replace(/[\s_-]+/g, '');
	const aliased = ACCESSIBLE_ROLE_ALIASES[compact];
	if (aliased && aliased in roles) return roles[aliased];

	return value;
}

/**
 * Coerces `'ltr' | 'rtl' | 'auto' | 'none'` into `Gtk.TextDirection`.
 */
export function coerceTextDirection(value: any): any {
	if (typeof value !== 'string') return value;
	const Gtk = getGI('Gtk', '4.0');
	const dirs = Gtk?.TextDirection;
	if (!dirs) return value;

	const lower = value.trim().toLowerCase();
	if (lower === 'ltr') return dirs.LTR;
	if (lower === 'rtl') return dirs.RTL;
	if (lower === 'auto' || lower === 'none' || lower === '') return dirs.NONE;
	return value;
}

function makeTypedGValue(kind: 'double' | 'int' | 'boolean' | 'string', val: any): any {
	const GObject = getGI('GObject', '2.0');
	if (!GObject?.Value) {
		if (kind === 'double') return Number(val);
		if (kind === 'int') return Math.trunc(Number(val));
		if (kind === 'boolean') return Boolean(val);
		return String(val);
	}
	try {
		const gv = new GObject.Value();
		if (kind === 'double') {
			gv.init(GObject.TYPE_DOUBLE);
			gv.set_double(Number(val));
			return gv;
		}
		if (kind === 'int') {
			gv.init(GObject.TYPE_INT);
			gv.set_int(Math.trunc(Number(val)));
			return gv;
		}
		if (kind === 'boolean') {
			gv.init(GObject.TYPE_BOOLEAN);
			gv.set_boolean(Boolean(val));
			return gv;
		}
		gv.init(GObject.TYPE_STRING);
		gv.set_string(String(val));
		return gv;
	} catch {
		if (kind === 'double') return Number(val);
		if (kind === 'int') return Math.trunc(Number(val));
		if (kind === 'boolean') return Boolean(val);
		return String(val);
	}
}

function parseBoolAttr(value: any): boolean {
	if (value === '') return true;
	if (typeof value === 'string') {
		const lower = value.trim().toLowerCase();
		if (lower === 'false' || lower === '0') return false;
		if (lower === 'true' || lower === '1') return true;
	}
	return Boolean(value);
}

function coerceTristate(Gtk: any, value: any): number {
	const T = Gtk?.AccessibleTristate;
	const FALSE = T?.FALSE ?? 0;
	const TRUE = T?.TRUE ?? 1;
	const MIXED = T?.MIXED ?? 2;
	if (typeof value === 'number') return value;
	if (typeof value === 'string') {
		const lower = value.trim().toLowerCase();
		if (lower === 'mixed') return MIXED;
		if (lower === 'false' || lower === '0') return FALSE;
		if (lower === 'true' || lower === '1' || lower === '') return TRUE;
	}
	return value ? TRUE : FALSE;
}

function coerceInvalidState(Gtk: any, value: any): number {
	const I = Gtk?.AccessibleInvalidState;
	const FALSE = I?.FALSE ?? 0;
	const TRUE = I?.TRUE ?? 1;
	const GRAMMAR = I?.GRAMMAR ?? 2;
	const SPELLING = I?.SPELLING ?? 3;
	if (typeof value === 'number') return value;
	if (typeof value === 'string') {
		const lower = value.trim().toLowerCase();
		if (lower === 'grammar') return GRAMMAR;
		if (lower === 'spelling') return SPELLING;
		if (lower === 'false' || lower === '0') return FALSE;
		if (lower === 'true' || lower === '1' || lower === '') return TRUE;
	}
	return value ? TRUE : FALSE;
}

function normalizeKey(key: string): string {
	return key
		.replace(/([a-z0-9])([A-Z])/g, '$1-$2')
		.replace(/_/g, '-')
		.toLowerCase();
}

function unwrapWidgets(value: any): any[] {
	if (value == null) return [];
	const items = Array.isArray(value) ? value : [value];
	const out: any[] = [];
	for (const item of items) {
		if (!item) continue;
		const w = unwrapGtkWidget(item);
		if (w && typeof w === 'object') out.push(w);
	}
	return out;
}

const STRING_PROPS: Record<string, string> = {
	'aria-label': 'LABEL',
	'aria-description': 'DESCRIPTION',
	'aria-placeholder': 'PLACEHOLDER',
	'aria-valuetext': 'VALUE_TEXT',
	'aria-roledescription': 'ROLE_DESCRIPTION',
	'aria-keyshortcuts': 'KEY_SHORTCUTS'
};

const DOUBLE_PROPS: Record<string, string> = {
	'aria-valuenow': 'VALUE_NOW',
	'aria-valuemin': 'VALUE_MIN',
	'aria-valuemax': 'VALUE_MAX'
};

const INT_PROPS: Record<string, string> = {
	'aria-level': 'LEVEL'
};

const BOOL_PROPS: Record<string, string> = {
	'aria-required': 'REQUIRED',
	'aria-readonly': 'READ_ONLY',
	'aria-modal': 'MODAL',
	'aria-multiline': 'MULTI_LINE',
	'aria-multiselectable': 'MULTI_SELECTABLE',
	'aria-haspopup': 'HAS_POPUP'
};

const TRISTATE_STATES: Record<string, string> = {
	'aria-checked': 'CHECKED',
	'aria-pressed': 'PRESSED'
};

const INT_BOOL_STATES: Record<string, string> = {
	'aria-expanded': 'EXPANDED',
	'aria-selected': 'SELECTED'
};

const BOOL_STATES: Record<string, string> = {
	'aria-busy': 'BUSY',
	'aria-disabled': 'DISABLED',
	'aria-hidden': 'HIDDEN'
};

const INT_RELATIONS: Record<string, string> = {
	'aria-posinset': 'POS_IN_SET',
	'aria-setsize': 'SET_SIZE'
};

const LIST_RELATIONS: Record<string, string> = {
	'aria-labelledby': 'LABELLED_BY',
	'aria-describedby': 'DESCRIBED_BY',
	'aria-controls': 'CONTROLS',
	'aria-details': 'DETAILS',
	'aria-errormessage': 'ERROR_MESSAGE',
	'aria-flowto': 'FLOW_TO',
	'aria-owns': 'OWNS'
};

/**
 * Returns true if `key` is an ARIA / GTK Accessible / RTL direction attribute handled by `a11y.ts`.
 */
export function isAriaAttribute(key: string): boolean {
	const norm = normalizeKey(key);
	return norm === 'accessible-role' || norm === 'role' || norm === 'dir' || norm.startsWith('aria-');
}

/**
 * Applies a WAI-ARIA attribute, `accessible-role`, or `dir` to a GTK4 widget via
 * `Gtk.Accessible` (`update_property` / `update_state` / `update_relation`) or `set_direction`.
 *
 * Returns `true` if `key` was recognized and handled.
 */
export function applyAriaAttribute(widget: any, key: string, value: any): boolean {
	const norm = normalizeKey(key);
	if (!isAriaAttribute(norm)) return false;

	const target = unwrapGtkWidget(widget);
	if (!target) return true;

	if (value === null || value === undefined) {
		return resetAriaAttribute(target, norm);
	}

	const Gtk = getGI('Gtk', '4.0');

	// 1. accessible-role / WAI-ARIA role
	if (norm === 'accessible-role' || norm === 'role') {
		const role = coerceAccessibleRole(value);
		try {
			if ('accessible_role' in target) {
				target.accessible_role = role;
			} else if (typeof target.set_property === 'function') {
				target.set_property('accessible-role', role);
			} else {
				target.accessible_role = role;
			}
		} catch {
			// Some GTK widgets disallow changing role post-construction; ignore safely
		}
		return true;
	}

	// 2. RTL / TextDirection (`dir="ltr" | "rtl" | "auto"`)
	if (norm === 'dir') {
		const dir = coerceTextDirection(value);
		try {
			if (typeof target.set_direction === 'function') {
				target.set_direction(dir);
			} else {
				target.direction = dir;
			}
		} catch {
			// ignore
		}
		return true;
	}

	// 3. Gtk.AccessibleProperty (string)
	if (norm in STRING_PROPS) {
		const propKey = STRING_PROPS[norm];
		const propEnum = Gtk?.AccessibleProperty?.[propKey] ?? propKey;
		if (typeof target.update_property === 'function') {
			try {
				target.update_property([propEnum], [String(value)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = String(value);
		}
		return true;
	}

	// 4. Gtk.AccessibleProperty (double)
	if (norm in DOUBLE_PROPS) {
		const num = Number(value);
		if (Number.isNaN(num)) return resetAriaAttribute(target, norm);
		const propKey = DOUBLE_PROPS[norm];
		const propEnum = Gtk?.AccessibleProperty?.[propKey] ?? propKey;
		if (typeof target.update_property === 'function') {
			try {
				target.update_property([propEnum], [makeTypedGValue('double', num)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = num;
		}
		return true;
	}

	// 5. Gtk.AccessibleProperty (int)
	if (norm in INT_PROPS) {
		const num = Number(value);
		if (Number.isNaN(num)) return resetAriaAttribute(target, norm);
		const propKey = INT_PROPS[norm];
		const propEnum = Gtk?.AccessibleProperty?.[propKey] ?? propKey;
		if (typeof target.update_property === 'function') {
			try {
				target.update_property([propEnum], [makeTypedGValue('int', num)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = Math.trunc(num);
		}
		return true;
	}

	// 6. Gtk.AccessibleProperty (boolean)
	if (norm in BOOL_PROPS) {
		const boolVal = parseBoolAttr(value);
		const propKey = BOOL_PROPS[norm];
		const propEnum = Gtk?.AccessibleProperty?.[propKey] ?? propKey;
		if (typeof target.update_property === 'function') {
			try {
				target.update_property([propEnum], [makeTypedGValue('boolean', boolVal)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = boolVal;
		}
		return true;
	}

	// 7. Gtk.AccessibleState (tristate: checked, pressed)
	if (norm in TRISTATE_STATES) {
		const stateKey = TRISTATE_STATES[norm];
		const stateEnum = Gtk?.AccessibleState?.[stateKey] ?? stateKey;
		const triVal = coerceTristate(Gtk, value);
		if (typeof target.update_state === 'function') {
			try {
				target.update_state([stateEnum], [makeTypedGValue('int', triVal)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = triVal;
		}
		return true;
	}

	// 8. Gtk.AccessibleState (int-backed boolean: expanded, selected — GTK4 uses G_TYPE_INT!)
	if (norm in INT_BOOL_STATES) {
		const stateKey = INT_BOOL_STATES[norm];
		const stateEnum = Gtk?.AccessibleState?.[stateKey] ?? stateKey;
		const intVal = parseBoolAttr(value) ? 1 : 0;
		if (typeof target.update_state === 'function') {
			try {
				target.update_state([stateEnum], [makeTypedGValue('int', intVal)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = Boolean(intVal);
		}
		return true;
	}

	// 9. Gtk.AccessibleState (boolean: busy, disabled, hidden)
	if (norm in BOOL_STATES) {
		const stateKey = BOOL_STATES[norm];
		const stateEnum = Gtk?.AccessibleState?.[stateKey] ?? stateKey;
		const boolVal = parseBoolAttr(value);
		if (typeof target.update_state === 'function') {
			try {
				target.update_state([stateEnum], [makeTypedGValue('boolean', boolVal)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = boolVal;
		}
		return true;
	}

	// 10. Gtk.AccessibleState (invalid)
	if (norm === 'aria-invalid') {
		const stateEnum = Gtk?.AccessibleState?.INVALID ?? 'INVALID';
		const invVal = coerceInvalidState(Gtk, value);
		if (typeof target.update_state === 'function') {
			try {
				target.update_state([stateEnum], [makeTypedGValue('int', invVal)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = invVal;
		}
		return true;
	}

	// 11. Gtk.AccessibleRelation (int: posinset, setsize)
	if (norm in INT_RELATIONS) {
		const num = Number(value);
		if (Number.isNaN(num)) return resetAriaAttribute(target, norm);
		const relKey = INT_RELATIONS[norm];
		const relEnum = Gtk?.AccessibleRelation?.[relKey] ?? relKey;
		if (typeof target.update_relation === 'function') {
			try {
				target.update_relation([relEnum], [makeTypedGValue('int', num)]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = Math.trunc(num);
		}
		return true;
	}

	// 12. Gtk.AccessibleRelation (AccessibleList: labelledby, describedby, controls, ...)
	if (norm in LIST_RELATIONS) {
		const widgets = unwrapWidgets(value);
		if (widgets.length === 0) return resetAriaAttribute(target, norm);
		const relKey = LIST_RELATIONS[norm];
		const relEnum = Gtk?.AccessibleRelation?.[relKey] ?? relKey;
		if (typeof target.update_relation === 'function') {
			try {
				const relationVal =
					typeof Gtk?.AccessibleList?.new_from_list === 'function'
						? Gtk.AccessibleList.new_from_list(widgets)
						: widgets;
				target.update_relation([relEnum], [relationVal]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = widgets;
		}
		return true;
	}

	// 13. Gtk.AccessibleRelation (single Gtk.Accessible object: activedescendant)
	if (norm === 'aria-activedescendant') {
		const widgets = unwrapWidgets(value);
		if (widgets.length === 0) return resetAriaAttribute(target, norm);
		const relEnum = Gtk?.AccessibleRelation?.ACTIVE_DESCENDANT ?? 'ACTIVE_DESCENDANT';
		if (typeof target.update_relation === 'function') {
			try {
				target.update_relation([relEnum], [widgets[0]]);
			} catch {
				// ignore
			}
		} else {
			target[norm] = widgets[0];
		}
		return true;
	}

	return false;
}

/**
 * Resets a previously applied WAI-ARIA attribute, `accessible-role`, or `dir` on a GTK4 widget.
 */
export function resetAriaAttribute(widget: any, key: string): boolean {
	const norm = normalizeKey(key);
	if (!isAriaAttribute(norm)) return false;

	const target = unwrapGtkWidget(widget);
	if (!target) return true;

	const Gtk = getGI('Gtk', '4.0');

	if (norm === 'dir') {
		const noneDir = Gtk?.TextDirection?.NONE ?? 0;
		try {
			if (typeof target.set_direction === 'function') {
				target.set_direction(noneDir);
			} else {
				target.direction = noneDir;
			}
		} catch {
			// ignore
		}
		return true;
	}

	if (norm === 'accessible-role' || norm === 'role') {
		try {
			if (Gtk?.AccessibleRole?.GENERIC !== undefined && 'accessible_role' in target) {
				target.accessible_role = Gtk.AccessibleRole.GENERIC;
			}
		} catch {
			// ignore
		}
		return true;
	}

	const propKey = STRING_PROPS[norm] ?? DOUBLE_PROPS[norm] ?? INT_PROPS[norm] ?? BOOL_PROPS[norm];
	if (propKey) {
		const propEnum = Gtk?.AccessibleProperty?.[propKey] ?? propKey;
		try {
			target.reset_property?.(propEnum);
		} catch {
			// ignore
		}
		return true;
	}

	const stateKey =
		TRISTATE_STATES[norm] ??
		INT_BOOL_STATES[norm] ??
		BOOL_STATES[norm] ??
		(norm === 'aria-invalid' ? 'INVALID' : undefined);
	if (stateKey) {
		const stateEnum = Gtk?.AccessibleState?.[stateKey] ?? stateKey;
		try {
			target.reset_state?.(stateEnum);
		} catch {
			// ignore
		}
		return true;
	}

	const relKey =
		INT_RELATIONS[norm] ??
		LIST_RELATIONS[norm] ??
		(norm === 'aria-activedescendant' ? 'ACTIVE_DESCENDANT' : undefined);
	if (relKey) {
		const relEnum = Gtk?.AccessibleRelation?.[relKey] ?? relKey;
		try {
			target.reset_relation?.(relEnum);
		} catch {
			// ignore
		}
		return true;
	}

	return false;
}
