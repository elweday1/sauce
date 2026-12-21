/**
 * Universal Launcher View IR (`src/modules/launcher/ir.ts`).
 *
 * Models the latest `@raycast/api` + `@vicinae/api` UI and command surface as a
 * pure, serializable intermediate representation (IR). Every launcher source —
 * Raycast/Vicinae React extensions, Script Commands, GNOME SearchProvider2,
 * KDE KRunner, Rofi script modes, Quicklinks, Snippets, and built-in shell
 * providers — compiles down to this single IR so GTK 4 renders one cohesive UI.
 */

// =============================================================================
// Icons, Colors & Keyboard Shortcuts
// =============================================================================

export type IRColor =
	| 'blue'
	| 'green'
	| 'magenta'
	| 'orange'
	| 'purple'
	| 'red'
	| 'yellow'
	| 'primary'
	| 'secondary'
	| 'primary-text'
	| 'secondary-text'
	| (string & {});

export type IRImageMask = 'circle' | 'roundedRectangle' | 'none';

export interface IRImageSource {
	source: string | { light: string; dark: string };
	fallback?: string;
	mask?: IRImageMask;
	tintColor?: IRColor;
}

export type IRIcon = string | IRImageSource;

export type IRKeyModifier = 'cmd' | 'ctrl' | 'opt' | 'alt' | 'shift' | 'super';

export interface IRKeyboardShortcut {
	modifiers: IRKeyModifier[];
	key: string;
}

// =============================================================================
// Actions & ActionPanel
// =============================================================================

export type IRActionStyle = 'regular' | 'destructive';

export interface IRAction {
	readonly kind: 'action';
	readonly id: string;
	readonly title: string;
	readonly icon?: IRIcon;
	readonly style?: IRActionStyle;
	readonly shortcut?: IRKeyboardShortcut;
	readonly autoFocus?: boolean;
	/** Built-in fast-path payloads (used by both native & worker actions). */
	readonly actionType?:
		| 'callback'
		| 'openInBrowser'
		| 'open'
		| 'copyToClipboard'
		| 'paste'
		| 'push'
		| 'pop'
		| 'showInFinder'
		| 'openWith'
		| 'submitForm'
		| 'runCommand'
		| 'toggleQuickLook';
	readonly url?: string;
	readonly target?: string;
	readonly content?: string;
	readonly concealed?: boolean;
	readonly onAction?: () => void | Promise<void>;
	/** For extension host callbacks */
	readonly handlerId?: string;
	/** For client-side Action.Push */
	readonly pushView?: () => IRViewNode | Promise<IRViewNode>;
}

export interface IRActionSubmenu {
	readonly kind: 'submenu';
	readonly id: string;
	readonly title: string;
	readonly icon?: IRIcon;
	readonly shortcut?: IRKeyboardShortcut;
	readonly isLoading?: boolean;
	readonly items: ReadonlyArray<IRActionEntry>;
	readonly onOpen?: () => void | Promise<void>;
	readonly handlerId?: string;
}

export interface IRActionSection {
	readonly kind: 'section';
	readonly id: string;
	readonly title?: string;
	readonly items: ReadonlyArray<IRAction | IRActionSubmenu>;
}

export type IRActionEntry = IRAction | IRActionSubmenu | IRActionSection;

export interface IRActionPanel {
	readonly title?: string;
	readonly items: ReadonlyArray<IRActionEntry>;
}

// =============================================================================
// Metadata (shared by Detail & List.Item.Detail)
// =============================================================================

export interface IRMetadataLabel {
	readonly kind: 'label';
	readonly title: string;
	readonly text?: string | { value: string; color?: IRColor };
	readonly icon?: IRIcon;
}

export interface IRMetadataLink {
	readonly kind: 'link';
	readonly title: string;
	readonly text: string;
	readonly target: string;
}

export interface IRMetadataTagList {
	readonly kind: 'tagList';
	readonly title: string;
	readonly tags: ReadonlyArray<{
		readonly text: string;
		readonly color?: IRColor;
		readonly icon?: IRIcon;
		readonly onAction?: () => void;
		readonly handlerId?: string;
	}>;
}

export interface IRMetadataSeparator {
	readonly kind: 'separator';
}

export type IRMetadataItem =
	| IRMetadataLabel
	| IRMetadataLink
	| IRMetadataTagList
	| IRMetadataSeparator;

// =============================================================================
// Accessories, Dropdown & EmptyView
// =============================================================================

export interface IRListAccessory {
	readonly text?: string | { value: string; color?: IRColor };
	readonly tag?: string | { value: string | Date; color?: IRColor };
	readonly date?: string | Date;
	readonly icon?: IRIcon;
	readonly tooltip?: string;
}

export interface IRDropdownOption {
	readonly title: string;
	readonly value: string;
	readonly icon?: IRIcon;
	readonly keywords?: readonly string[];
}

export interface IRDropdownSection {
	readonly title?: string;
	readonly items: ReadonlyArray<IRDropdownOption>;
}

export interface IRDropdown {
	readonly id?: string;
	readonly tooltip?: string;
	readonly placeholder?: string;
	readonly value?: string;
	readonly defaultValue?: string;
	readonly storeValue?: boolean;
	readonly isLoading?: boolean;
	readonly items: ReadonlyArray<IRDropdownOption | IRDropdownSection>;
	readonly onChange?: (value: string) => void;
	readonly handlerId?: string;
}

export interface IREmptyView {
	readonly title?: string;
	readonly description?: string;
	readonly icon?: IRIcon;
	readonly actions?: IRActionPanel;
}

// =============================================================================
// List View IR
// =============================================================================

export interface IRListItemDetail {
	readonly isLoading?: boolean;
	readonly markdown?: string;
	readonly metadata?: ReadonlyArray<IRMetadataItem>;
}

export interface IRListItem {
	readonly id: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly subtitleColor?: IRColor;
	readonly icon?: IRIcon;
	readonly keywords?: readonly string[];
	readonly accessories?: ReadonlyArray<IRListAccessory>;
	readonly detail?: IRListItemDetail;
	readonly actions?: IRActionPanel;
	/** Optional provider badge / score for root search ranking */
	readonly category?: string;
	readonly provider?: string;
	readonly score?: number;
	readonly quickSelectKey?: string;
}

export interface IRListSection {
	readonly id: string;
	readonly title?: string;
	readonly subtitle?: string;
	readonly items: ReadonlyArray<IRListItem>;
}

export interface IRListView {
	readonly type: 'list';
	readonly id?: string;
	readonly navigationTitle?: string;
	readonly searchBarPlaceholder?: string;
	readonly searchText?: string;
	readonly filtering?: boolean | { keepSectionOrder: boolean };
	readonly isLoading?: boolean;
	readonly isShowingDetail?: boolean;
	readonly throttle?: boolean;
	readonly selectedItemId?: string;
	readonly searchBarAccessory?: IRDropdown;
	readonly emptyView?: IREmptyView;
	readonly sections: ReadonlyArray<IRListSection>;
	readonly actions?: IRActionPanel;
	readonly onSearchTextChange?: (text: string) => void;
	readonly onSelectionChange?: (id: string | null) => void;
	readonly onSearchTextChangeHandlerId?: string;
	readonly onSelectionChangeHandlerId?: string;
	readonly pagination?: {
		readonly hasMore: boolean;
		readonly pageSize?: number;
		readonly onLoadMoreHandlerId?: string;
	};
}

// =============================================================================
// Grid View IR
// =============================================================================

export type IRGridAspectRatio = '1' | '3/2' | '2/3' | '4/3' | '3/4' | '16/9' | '9/16' | '21/9';
export type IRGridFit = 'contain' | 'fill';
export type IRGridInset = 'none' | 'zero' | 'small' | 'medium' | 'large';

export interface IRGridItem {
	readonly id: string;
	readonly title?: string;
	readonly subtitle?: string;
	readonly content:
		| IRIcon
		| { color: IRColor }
		| { value: IRIcon | { color: IRColor }; tooltip?: string };
	readonly keywords?: readonly string[];
	readonly accessory?: { icon?: IRIcon; tooltip?: string };
	readonly actions?: IRActionPanel;
}

export interface IRGridSection {
	readonly id: string;
	readonly title?: string;
	readonly subtitle?: string;
	readonly columns?: number;
	readonly aspectRatio?: IRGridAspectRatio;
	readonly fit?: IRGridFit;
	readonly inset?: IRGridInset;
	readonly items: ReadonlyArray<IRGridItem>;
}

export interface IRGridView {
	readonly type: 'grid';
	readonly id?: string;
	readonly navigationTitle?: string;
	readonly searchBarPlaceholder?: string;
	readonly searchText?: string;
	readonly filtering?: boolean | { keepSectionOrder: boolean };
	readonly isLoading?: boolean;
	readonly throttle?: boolean;
	readonly columns?: number;
	readonly aspectRatio?: IRGridAspectRatio;
	readonly fit?: IRGridFit;
	readonly inset?: IRGridInset;
	readonly selectedItemId?: string;
	readonly searchBarAccessory?: IRDropdown;
	readonly emptyView?: IREmptyView;
	readonly sections: ReadonlyArray<IRGridSection>;
	readonly actions?: IRActionPanel;
	readonly onSearchTextChange?: (text: string) => void;
	readonly onSelectionChange?: (id: string | null) => void;
	readonly onSearchTextChangeHandlerId?: string;
	readonly onSelectionChangeHandlerId?: string;
	readonly pagination?: {
		readonly hasMore: boolean;
		readonly pageSize?: number;
		readonly onLoadMoreHandlerId?: string;
	};
}

// =============================================================================
// Detail View IR
// =============================================================================

export interface IRDetailView {
	readonly type: 'detail';
	readonly id?: string;
	readonly navigationTitle?: string;
	readonly isLoading?: boolean;
	readonly markdown?: string;
	readonly metadata?: ReadonlyArray<IRMetadataItem>;
	readonly actions?: IRActionPanel;
}

// =============================================================================
// Form View IR
// =============================================================================

export type IRFormFieldKind =
	| 'textField'
	| 'passwordField'
	| 'textArea'
	| 'checkbox'
	| 'dropdown'
	| 'tagPicker'
	| 'datePicker'
	| 'filePicker'
	| 'linkAccessory'
	| 'separator'
	| 'description';

export interface IRFormLinkAccessory {
	readonly target: string;
	readonly text?: string;
}

export interface IRFormField {
	readonly kind: IRFormFieldKind;
	readonly id: string;
	readonly title?: string;
	readonly label?: string;
	readonly text?: string;
	readonly placeholder?: string;
	readonly info?: string;
	readonly error?: string;
	readonly value?: unknown;
	readonly defaultValue?: unknown;
	readonly required?: boolean;
	readonly autoFocus?: boolean;
	readonly badge?: string;
	readonly badgeTone?: 'default' | 'accent' | 'warn';
	readonly accessory?: IRFormLinkAccessory;
	readonly target?: string;
	readonly options?: ReadonlyArray<IRDropdownOption>;
	readonly allowMultipleSelection?: boolean;
	readonly canChooseDirectories?: boolean;
	readonly canChooseFiles?: boolean;
	readonly onChangeHandlerId?: string;
	readonly onBlurHandlerId?: string;
}

export interface IRFormView {
	readonly type: 'form';
	readonly id?: string;
	readonly navigationTitle?: string;
	readonly isLoading?: boolean;
	readonly enableDrafts?: boolean;
	readonly fields: ReadonlyArray<IRFormField>;
	readonly actions?: IRActionPanel;
}

export type IRViewNode = IRListView | IRGridView | IRDetailView | IRFormView;

// =============================================================================
// Toast, HUD, Alert & Navigation Stack
// =============================================================================

export type IRToastStyle = 'animated' | 'success' | 'failure';

export interface IRToast {
	readonly id: string;
	readonly style: IRToastStyle;
	readonly title: string;
	readonly message?: string;
	readonly sessionId?: string;
	readonly primaryAction?: { title: string; onAction?: () => void; handlerId?: string };
	readonly secondaryAction?: { title: string; onAction?: () => void; handlerId?: string };
}

export type IRAlertActionStyle = IRActionStyle | 'default' | 'cancel';

export interface IRAlertOptions {
	readonly title: string;
	readonly message?: string;
	readonly icon?: IRIcon;
	readonly primaryAction?: { title: string; style?: IRAlertActionStyle };
	readonly dismissAction?: { title: string; style?: IRAlertActionStyle };
}

export interface IRNavigationFrame {
	readonly id: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly icon?: IRIcon;
	readonly source: 'root' | 'native' | 'extension' | 'script' | 'rofi' | 'preferences';
	/** Active extension session ID when backed by the Node.js extension host */
	readonly sessionId?: string;
	/** Push/pop stack depth inside an extension session (0 = command root) */
	readonly depth?: number;
	readonly assetDir?: string;
	readonly view: IRViewNode;
	readonly onPop?: () => void;
}

// =============================================================================
// Extension, Command & Preference Metadata (Raycast + Vicinae compatible)
// =============================================================================

export interface IRPreferenceDef {
	readonly name: string;
	readonly type:
		| 'textfield'
		| 'password'
		| 'checkbox'
		| 'dropdown'
		| 'appPicker'
		| 'file'
		| 'directory';
	readonly title?: string;
	readonly label?: string;
	readonly description?: string;
	readonly placeholder?: string;
	readonly required?: boolean;
	readonly default?: unknown;
	readonly data?: ReadonlyArray<{ title: string; value: string }>;
}

export interface IRCommandArgumentDef {
	readonly name: string;
	readonly type: 'text' | 'password' | 'dropdown';
	readonly placeholder: string;
	readonly required?: boolean;
	readonly data?: ReadonlyArray<{ title: string; value: string }>;
}

export interface IRCommandManifest {
	readonly name: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly description?: string;
	readonly icon?: string;
	readonly mode: 'view' | 'no-view' | 'menu-bar';
	readonly keywords?: readonly string[];
	readonly arguments?: ReadonlyArray<IRCommandArgumentDef>;
	readonly preferences?: ReadonlyArray<IRPreferenceDef>;
	readonly disabledByDefault?: boolean;
}

export interface IRExtensionManifest {
	readonly id: string;
	readonly dirPath: string;
	readonly name: string;
	readonly title: string;
	readonly description?: string;
	readonly author?: string;
	readonly icon?: string;
	readonly categories?: readonly string[];
	readonly keywords?: readonly string[];
	readonly platforms?: readonly string[];
	readonly preferences?: ReadonlyArray<IRPreferenceDef>;
	readonly commands: ReadonlyArray<IRCommandManifest>;
	readonly source: 'vicinae' | 'raycast' | 'shell';
}

export interface IRQuicklink {
	readonly id: string;
	readonly name: string;
	readonly link: string;
	readonly icon?: IRIcon;
	readonly application?: string;
	readonly keywords?: readonly string[];
}

export interface IRSnippet {
	readonly id: string;
	readonly name: string;
	readonly text: string;
	readonly keyword?: string;
}

// =============================================================================
// Helper Constructors (for concise native/adapter IR building)
// =============================================================================

export interface IRGridRowRange {
	readonly start: number;
	readonly count: number;
	readonly cols: number;
}

/**
 * Computes row ranges for an `IRGridView` using the same `[2, 8]` clamp and
 * per-section `section.columns` rule as `GridView.svelte`, so keyboard vertical
 * navigation always lands on the visually adjacent row.
 */
export function buildGridRowRanges(view: IRGridView): IRGridRowRange[] {
	const defaultCols = Math.max(2, Math.min(8, view.columns ?? 5));
	const rows: IRGridRowRange[] = [];
	let flatIdx = 0;
	for (const section of view.sections) {
		const len = section.items.length;
		if (len === 0) continue;
		const cols = Math.max(2, Math.min(8, section.columns ?? defaultCols));
		for (let i = 0; i < len; i += cols) {
			rows.push({
				start: flatIdx + i,
				count: Math.min(cols, len - i),
				cols
			});
		}
		flatIdx += len;
	}
	return rows;
}

export function flattenActionPanel(panel?: IRActionPanel): IRAction[] {
	if (!panel?.items) return [];
	const out: IRAction[] = [];
	for (const entry of panel.items) {
		if (entry.kind === 'action') {
			out.push(entry);
		} else if (entry.kind === 'section') {
			for (const sub of entry.items) {
				if (sub.kind === 'action') out.push(sub);
			}
		}
	}
	return out;
}

/**
 * Collects all actions and submenu triggers (including actions nested inside
 * submenus) for keyboard shortcut matching without altering `flattenActionPanel`
 * primary-action ordering.
 */
export function collectActionPanelShortcuts(
	panel?: IRActionPanel
): Array<IRAction | IRActionSubmenu> {
	if (!panel?.items) return [];
	const out: Array<IRAction | IRActionSubmenu> = [];
	const walk = (items: ReadonlyArray<IRActionEntry>) => {
		for (const entry of items) {
			if (entry.kind === 'action') {
				out.push(entry);
			} else if (entry.kind === 'section') {
				walk(entry.items);
			} else if (entry.kind === 'submenu') {
				out.push(entry);
				walk(entry.items);
			}
		}
	};
	walk(panel.items);
	return out;
}

export function formatShortcutLabel(shortcut?: IRKeyboardShortcut): string {
	if (!shortcut) return '';
	const mods = (shortcut.modifiers ?? []).map((m) => {
		switch (m) {
			case 'cmd':
			case 'ctrl':
				return 'Ctrl';
			case 'super':
				return 'Super';
			case 'opt':
			case 'alt':
				return 'Alt';
			case 'shift':
				return 'Shift';
			default:
				return m;
		}
	});
	const keyMap: Record<string, string> = {
		return: '↵',
		enter: '↵',
		backspace: '⌫',
		delete: 'Del',
		escape: 'Esc',
		tab: '⇥',
		space: 'Space',
		arrowUp: '↑',
		arrowDown: '↓',
		arrowLeft: '←',
		arrowRight: '→'
	};
	const keyLabel = keyMap[shortcut.key] ?? shortcut.key.toUpperCase();
	return [...mods, keyLabel].join('+');
}
