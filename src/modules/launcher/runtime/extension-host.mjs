/**
 * Self-Contained Zero-Dependency Raycast & Vicinae Extension Host
 * (`src/modules/launcher/runtime/extension-host.mjs`).
 *
 * Runs compiled CommonJS Raycast (`@raycast/api`) & Vicinae (`@vicinae/api`)
 * extensions inside an isolated Node.js worker process, translating their
 * React component trees into Universal Launcher View IR JSON over NDJSON stdio.
 *
 * Design highlights:
 * - Zero external npm dependencies (ships as a single asset in `dist/modules/launcher/runtime/`).
 * - Built-in React 18/19 reconciler supporting functional & class components,
 *   full hook semantics (`useState`, `useEffect`, `useLayoutEffect`, `useMemo`,
 *   `useCallback`, `useRef`, `useReducer`, `useContext`, `useId`, `useSyncExternalStore`),
 *   `Fragment`, `Suspense`, `memo`, `forwardRef`, `createContext`, `Children`,
 *   and automatic `react/jsx-runtime`.
 * - Full `@raycast/api` (latest) and `@vicinae/api` runtime compatibility shims:
 *   `List`, `Grid`, `Detail`, `Form`, `ActionPanel`, `Action`, `Icon`, `Color`,
 *   `Image`, `Keyboard`, `Toast`, `Alert`, `LaunchType`, `PopToRootType`,
 *   `Clipboard`, `LocalStorage`, `Cache`, `OAuth`, `AI`, `WindowManagement`,
 *   `environment`, `getPreferenceValues`, `useNavigation`, `showToast`, `showHUD`,
 *   `confirmAlert`, `closeMainWindow`, `popToRoot`, `open`, `getApplications`, etc.
 */

import Module from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import * as childProcess from 'node:child_process';
import readline from 'node:readline';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

// =============================================================================
// NDJSON IPC Transport (stdout = protocol, stderr = diagnostics)
// =============================================================================

const execFile = childProcess.execFile;

let transportSend = (msg) => {
	try {
		process.stdout.write(`${JSON.stringify(msg)}\n`);
	} catch {
		// stdout closed
	}
};

function sendMsg(msg) {
	try {
		transportSend(msg);
	} catch {
		// transport closed
	}
}

let nextRpcId = 1;
const pendingRpc = new Map();

// Large repeated render strings (inline SVG/data-URI icons etc.) are sent once to the UI
// process and referenced by a tiny marker afterwards so rerenders/duplicate icons do not
// reserialize the same payload over the worker IPC boundary.
const RENDER_PAYLOAD_PREFIX = '\u0000sauce-payload:';
const RENDER_PAYLOAD_SUFFIX = '\u0000';
const RENDER_PAYLOAD_MIN_LENGTH = 48;
const sentRenderPayloadIds = new Set();

function encodeRenderPayloadStrings(value) {
	if (typeof value === 'string') {
		if (value.length < RENDER_PAYLOAD_MIN_LENGTH) return value;
		const id = crypto.createHash('sha1').update(value).digest('hex').slice(0, 20);
		if (!sentRenderPayloadIds.has(id)) {
			sentRenderPayloadIds.add(id);
			sendMsg({ type: 'payload', id, value });
		}
		return `${RENDER_PAYLOAD_PREFIX}${id}${RENDER_PAYLOAD_SUFFIX}`;
	}
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++) {
			value[i] = encodeRenderPayloadStrings(value[i]);
		}
		return value;
	}
	if (value && typeof value === 'object') {
		for (const key of Object.keys(value)) {
			value[key] = encodeRenderPayloadStrings(value[key]);
		}
		return value;
	}
	return value;
}

function callHostRpc(method, payload = {}) {
	const id = `rpc-${nextRpcId++}`;
	return new Promise((resolve, reject) => {
		pendingRpc.set(id, { resolve, reject });
		sendMsg({ type: 'rpc', id, method, payload });
	});
}

// =============================================================================
// Built-In React 18/19 Runtime + Tree Reconciler (Zero External Dependencies)
// =============================================================================

const REACT_ELEMENT_TYPE = Symbol.for('react.element');
const REACT_FRAGMENT_TYPE = Symbol.for('react.fragment');
const REACT_SUSPENSE_TYPE = Symbol.for('react.suspense');
const REACT_PROVIDER_TYPE = Symbol.for('react.provider');
const REACT_CONTEXT_TYPE = Symbol.for('react.context');
const REACT_MEMO_TYPE = Symbol.for('react.memo');
const REACT_FORWARD_REF_TYPE = Symbol.for('react.forward_ref');

function createElement(type, config, ...children) {
	const props = {};
	let key = null;
	let ref = null;
	if (config != null) {
		if (config.key !== undefined) key = String(config.key);
		if (config.ref !== undefined) ref = config.ref;
		for (const k of Object.keys(config)) {
			if (k !== 'key' && k !== 'ref' && k !== '__self' && k !== '__source') {
				props[k] = config[k];
			}
		}
	}
	if (children.length === 1) {
		props.children = children[0];
	} else if (children.length > 1) {
		props.children = children;
	}
	return { $$typeof: REACT_ELEMENT_TYPE, type, key, ref, props };
}

function jsx(type, config, maybeKey) {
	const props = {};
	let key = maybeKey !== undefined ? String(maybeKey) : null;
	let ref = null;
	if (config != null) {
		if (key === null && config.key !== undefined) key = String(config.key);
		if (config.ref !== undefined) ref = config.ref;
		for (const k of Object.keys(config)) {
			if (k !== 'key' && k !== 'ref') {
				props[k] = config[k];
			}
		}
	}
	return { $$typeof: REACT_ELEMENT_TYPE, type, key, ref, props };
}

function cloneElement(element, config, ...children) {
	if (!element || typeof element !== 'object') return element;
	const props = { ...element.props, ...(config || {}) };
	let key = element.key;
	if (config && config.key !== undefined) key = String(config.key);
	delete props.key;
	if (children.length === 1) props.children = children[0];
	else if (children.length > 1) props.children = children;
	return { $$typeof: REACT_ELEMENT_TYPE, type: element.type, key, ref: config?.ref ?? element.ref, props };
}

function isValidElement(obj) {
	return Boolean(obj && typeof obj === 'object' && obj.$$typeof === REACT_ELEMENT_TYPE);
}

function flattenChildren(children, out = []) {
	if (children == null || typeof children === 'boolean') return out;
	if (Array.isArray(children)) {
		for (const c of children) flattenChildren(c, out);
	} else {
		out.push(children);
	}
	return out;
}

const Children = {
	map(children, fn, ctx) {
		if (children == null) return children;
		return flattenChildren(children).map((c, i) => fn.call(ctx, c, i));
	},
	forEach(children, fn, ctx) {
		if (children == null) return;
		flattenChildren(children).forEach((c, i) => fn.call(ctx, c, i));
	},
	count(children) {
		return flattenChildren(children).length;
	},
	toArray(children) {
		return flattenChildren(children);
	},
	only(children) {
		const arr = flattenChildren(children);
		if (arr.length !== 1) throw new Error('React.Children.only expected a single React element.');
		return arr[0];
	}
};

class Component {
	constructor(props, context) {
		this.props = props;
		this.context = context;
		this.state = {};
		this.refs = {};
		this._updater = null;
	}
	setState(partial, cb) {
		const next = typeof partial === 'function' ? partial(this.state, this.props) : partial;
		if (next != null) {
			this.state = { ...this.state, ...next };
		}
		if (this._updater) this._updater();
		if (typeof cb === 'function') cb();
	}
	forceUpdate(cb) {
		if (this._updater) this._updater();
		if (typeof cb === 'function') cb();
	}
}
Component.prototype.isReactComponent = {};

class PureComponent extends Component {}

function createContext(defaultValue) {
	const context = {
		$$typeof: REACT_CONTEXT_TYPE,
		_currentValue: defaultValue,
		Provider: null,
		Consumer: null
	};
	context.Provider = { $$typeof: REACT_PROVIDER_TYPE, _context: context };
	context.Consumer = (props) =>
		typeof props.children === 'function' ? props.children(useContext(context)) : null;
	return context;
}

function memo(type, compare) {
	return { $$typeof: REACT_MEMO_TYPE, type, compare: compare ?? null };
}

function forwardRef(render) {
	return { $$typeof: REACT_FORWARD_REF_TYPE, render };
}

// Active render context for hooks
let currentRenderCtx = null;

function depsChanged(prev, next) {
	if (!prev || !next) return true;
	if (prev.length !== next.length) return true;
	for (let i = 0; i < prev.length; i++) {
		if (!Object.is(prev[i], next[i])) return true;
	}
	return false;
}

function getHookSlot() {
	if (!currentRenderCtx) {
		throw new Error('Invalid hook call outside of component render.');
	}
	const { instance } = currentRenderCtx;
	const idx = currentRenderCtx.hookIndex++;
	return { instance, idx };
}

function useState(initial) {
	const { instance, idx } = getHookSlot();
	const session = currentRenderCtx.session;
	if (instance.hooks.length <= idx) {
		const initVal = typeof initial === 'function' ? initial() : initial;
		const slot = { value: initVal };
		const setState = (action) => {
			const nextVal = typeof action === 'function' ? action(slot.value) : action;
			if (!Object.is(slot.value, nextVal)) {
				slot.value = nextVal;
				session.scheduleRender();
			}
		};
		slot.setter = setState;
		instance.hooks.push(slot);
	}
	const slot = instance.hooks[idx];
	return [slot.value, slot.setter];
}

function useReducer(reducer, initialArg, init) {
	const { instance, idx } = getHookSlot();
	const session = currentRenderCtx.session;
	if (instance.hooks.length <= idx) {
		const initVal = typeof init === 'function' ? init(initialArg) : initialArg;
		const slot = { value: initVal, reducer };
		slot.dispatch = (action) => {
			const nextVal = slot.reducer(slot.value, action);
			if (!Object.is(slot.value, nextVal)) {
				slot.value = nextVal;
				session.scheduleRender();
			}
		};
		instance.hooks.push(slot);
	} else {
		instance.hooks[idx].reducer = reducer;
	}
	return [instance.hooks[idx].value, instance.hooks[idx].dispatch];
}

function useRef(initialValue) {
	const { instance, idx } = getHookSlot();
	if (instance.hooks.length <= idx) {
		instance.hooks.push({ current: initialValue });
	}
	return instance.hooks[idx];
}

function useMemo(factory, deps) {
	const { instance, idx } = getHookSlot();
	if (instance.hooks.length <= idx) {
		const val = factory();
		instance.hooks.push({ value: val, deps });
		return val;
	}
	const slot = instance.hooks[idx];
	if (depsChanged(slot.deps, deps)) {
		slot.value = factory();
		slot.deps = deps;
	}
	return slot.value;
}

function useCallback(fn, deps) {
	return useMemo(() => fn, deps);
}

function useEffect(effect, deps) {
	const { instance, idx } = getHookSlot();
	const session = currentRenderCtx.session;
	if (instance.hooks.length <= idx) {
		const slot = { effect, deps, cleanup: null, pending: true };
		instance.hooks.push(slot);
		session.pendingEffects.push(slot);
	} else {
		const slot = instance.hooks[idx];
		if (depsChanged(slot.deps, deps)) {
			slot.effect = effect;
			slot.deps = deps;
			slot.pending = true;
			session.pendingEffects.push(slot);
		}
	}
}

function useContext(context) {
	const { contextMap } = currentRenderCtx;
	if (contextMap.has(context)) return contextMap.get(context);
	return context._currentValue;
}

let globalUseIdCounter = 1;
function useId() {
	const { instance, idx } = getHookSlot();
	if (instance.hooks.length <= idx) {
		instance.hooks.push(`:r${globalUseIdCounter++}:`);
	}
	return instance.hooks[idx];
}

function useSyncExternalStore(subscribe, getSnapshot) {
	const [val, setVal] = useState(() => getSnapshot());
	useEffect(() => {
		const check = () => setVal(getSnapshot());
		check();
		return subscribe(check);
	}, [subscribe]);
	return val;
}

function useTransition() {
	return [false, (fn) => fn()];
}

function useDeferredValue(val) {
	return val;
}

function useImperativeHandle(ref, createHandle, deps) {
	useEffect(() => {
		const val = createHandle();
		if (typeof ref === 'function') ref(val);
		else if (ref && typeof ref === 'object') ref.current = val;
		return () => {
			if (typeof ref === 'function') ref(null);
			else if (ref && typeof ref === 'object') ref.current = null;
		};
	}, deps);
}

const ReactShim = {
	version: '18.3.1',
	Fragment: REACT_FRAGMENT_TYPE,
	Suspense: REACT_SUSPENSE_TYPE,
	StrictMode: REACT_FRAGMENT_TYPE,
	Component,
	PureComponent,
	createElement,
	cloneElement,
	isValidElement,
	createContext,
	memo,
	forwardRef,
	Children,
	useState,
	useReducer,
	useRef,
	useMemo,
	useCallback,
	useEffect,
	useLayoutEffect: useEffect,
	useContext,
	useId,
	useSyncExternalStore,
	useTransition,
	useDeferredValue,
	useImperativeHandle,
	startTransition: (fn) => fn(),
	default: null
};
ReactShim.default = ReactShim;

const ReactJsxRuntime = {
	Fragment: REACT_FRAGMENT_TYPE,
	jsx,
	jsxs: jsx,
	jsxDEV: jsx
};

// =============================================================================
// Intrinsic Raycast / Vicinae Component Tags & API Shim
// =============================================================================

function makeTagComponent(tag) {
	const fn = (props) => createElement(tag, props);
	fn._irTag = tag;
	fn.displayName = tag;
	return fn;
}

// List
const List = makeTagComponent('List');
List.Section = makeTagComponent('List.Section');
List.Item = makeTagComponent('List.Item');
List.Item.Detail = makeTagComponent('List.Item.Detail');
List.Item.Detail.Metadata = makeTagComponent('Metadata');
List.Item.Detail.Metadata.Label = makeTagComponent('Metadata.Label');
List.Item.Detail.Metadata.Link = makeTagComponent('Metadata.Link');
List.Item.Detail.Metadata.Separator = makeTagComponent('Metadata.Separator');
List.Item.Detail.Metadata.TagList = makeTagComponent('Metadata.TagList');
List.Item.Detail.Metadata.TagList.Item = makeTagComponent('Metadata.TagList.Item');
List.Dropdown = makeTagComponent('Dropdown');
List.Dropdown.Section = makeTagComponent('Dropdown.Section');
List.Dropdown.Item = makeTagComponent('Dropdown.Item');
List.EmptyView = makeTagComponent('EmptyView');

// Grid
const Grid = makeTagComponent('Grid');
Grid.Section = makeTagComponent('Grid.Section');
Grid.Item = makeTagComponent('Grid.Item');
Grid.Dropdown = makeTagComponent('Dropdown');
Grid.Dropdown.Section = makeTagComponent('Dropdown.Section');
Grid.Dropdown.Item = makeTagComponent('Dropdown.Item');
Grid.EmptyView = makeTagComponent('EmptyView');
Grid.Inset = { Zero: 'zero', Small: 'small', Medium: 'medium', Large: 'large' };
Grid.Fit = { Contain: 'contain', Fill: 'fill' };
Grid.ItemSize = { Small: 'small', Medium: 'medium', Large: 'large' };

// Detail
const Detail = makeTagComponent('Detail');
Detail.Metadata = makeTagComponent('Metadata');
Detail.Metadata.Label = makeTagComponent('Metadata.Label');
Detail.Metadata.Link = makeTagComponent('Metadata.Link');
Detail.Metadata.Separator = makeTagComponent('Metadata.Separator');
Detail.Metadata.TagList = makeTagComponent('Metadata.TagList');
Detail.Metadata.TagList.Item = makeTagComponent('Metadata.TagList.Item');

// Form
const Form = makeTagComponent('Form');
Form.TextField = makeTagComponent('Form.TextField');
Form.PasswordField = makeTagComponent('Form.PasswordField');
Form.TextArea = makeTagComponent('Form.TextArea');
Form.Checkbox = makeTagComponent('Form.Checkbox');
Form.Dropdown = makeTagComponent('Form.Dropdown');
Form.Dropdown.Section = makeTagComponent('Dropdown.Section');
Form.Dropdown.Item = makeTagComponent('Dropdown.Item');
Form.TagPicker = makeTagComponent('Form.TagPicker');
Form.TagPicker.Item = makeTagComponent('Dropdown.Item');
Form.DatePicker = makeTagComponent('Form.DatePicker');
Form.DatePicker.Type = { Date: 'date', DateTime: 'dateTime' };
Form.FilePicker = makeTagComponent('Form.FilePicker');
Form.Separator = makeTagComponent('Form.Separator');
Form.Description = makeTagComponent('Form.Description');
Form.LinkAccessory = makeTagComponent('Form.LinkAccessory');

// ActionPanel & Action
const ActionPanel = makeTagComponent('ActionPanel');
ActionPanel.Section = makeTagComponent('ActionPanel.Section');
ActionPanel.Submenu = makeTagComponent('ActionPanel.Submenu');

const Action = makeTagComponent('Action');
Action.Style = { Regular: 'regular', Destructive: 'destructive' };
Action.OpenInBrowser = makeTagComponent('Action.OpenInBrowser');
Action.Open = makeTagComponent('Action.Open');
Action.OpenWith = makeTagComponent('Action.OpenWith');
Action.ShowInFinder = makeTagComponent('Action.ShowInFinder');
Action.ShowInFileBrowser = Action.ShowInFinder;
Action.CopyToClipboard = makeTagComponent('Action.CopyToClipboard');
Action.Paste = makeTagComponent('Action.Paste');
Action.Push = makeTagComponent('Action.Push');
Action.SubmitForm = makeTagComponent('Action.SubmitForm');
Action.CreateQuicklink = makeTagComponent('Action.CreateQuicklink');
Action.ToggleQuickLook = makeTagComponent('Action.ToggleQuickLook');
Action.Trash = makeTagComponent('Action.Trash');

// Icon proxy: supports every Raycast & Vicinae Icon.* name automatically
const Icon = new Proxy(
	{},
	{
		get(_target, prop) {
			if (typeof prop === 'symbol') return undefined;
			return String(prop);
		}
	}
);

const Color = {
	Blue: 'blue',
	Green: 'green',
	Magenta: 'magenta',
	Orange: 'orange',
	Purple: 'purple',
	Red: 'red',
	Yellow: 'yellow',
	PrimaryText: 'primary-text',
	SecondaryText: 'secondary-text'
};

const Image = {
	Mask: {
		Circle: 'circle',
		RoundedRectangle: 'roundedRectangle'
	}
};

const Keyboard = {
	Shortcut: {
		Common: {
			Copy: { modifiers: ['ctrl'], key: 'c' },
			CopyName: { modifiers: ['ctrl', 'shift'], key: 'c' },
			CopyPath: { modifiers: ['ctrl', 'shift'], key: '.' },
			Edit: { modifiers: ['ctrl'], key: 'e' },
			MoveDown: { modifiers: ['ctrl', 'shift'], key: 'arrowDown' },
			MoveUp: { modifiers: ['ctrl', 'shift'], key: 'arrowUp' },
			New: { modifiers: ['ctrl'], key: 'n' },
			Open: { modifiers: ['ctrl'], key: 'o' },
			OpenWith: { modifiers: ['ctrl', 'shift'], key: 'o' },
			Pin: { modifiers: ['ctrl', 'shift'], key: 'p' },
			Refresh: { modifiers: ['ctrl'], key: 'r' },
			Remove: { modifiers: ['ctrl'], key: 'x' },
			RemoveAll: { modifiers: ['ctrl', 'shift'], key: 'x' },
			ToggleQuickLook: { modifiers: ['ctrl'], key: 'y' }
		}
	}
};

const ToastStyle = {
	Success: 'success',
	Failure: 'failure',
	Animated: 'animated'
};

class Toast {
	static Style = ToastStyle;
	constructor(opts = {}) {
		this.id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
		this._style = opts.style ?? ToastStyle.Success;
		this._title = opts.title ?? '';
		this._message = opts.message;
		this._primaryAction = opts.primaryAction;
		this._secondaryAction = opts.secondaryAction;
		this._shown = false;
	}
	get style() {
		return this._style;
	}
	set style(v) {
		this._style = v;
		if (this._shown) void this.update();
	}
	get title() {
		return this._title;
	}
	set title(v) {
		this._title = v;
		if (this._shown) void this.update();
	}
	get message() {
		return this._message;
	}
	set message(v) {
		this._message = v;
		if (this._shown) void this.update();
	}
	get primaryAction() {
		return this._primaryAction;
	}
	set primaryAction(v) {
		this._primaryAction = v;
		if (this._shown) void this.update();
	}
	get secondaryAction() {
		return this._secondaryAction;
	}
	set secondaryAction(v) {
		this._secondaryAction = v;
		if (this._shown) void this.update();
	}
	_serializeAction(action) {
		if (!action || typeof action !== 'object') return undefined;
		const fn = action.onAction ?? action.action;
		return {
			title: String(action.title ?? 'Action'),
			handlerId:
				typeof fn === 'function' ? activeSession?.registerPersistentHandler(fn) : undefined
		};
	}
	_emitToast() {
		sendMsg({
			type: 'toast',
			sessionId: activeSession?.id,
			toast: {
				id: this.id,
				sessionId: activeSession?.id,
				style: this._style,
				title: this._title,
				message: this._message,
				primaryAction: this._serializeAction(this._primaryAction),
				secondaryAction: this._serializeAction(this._secondaryAction)
			}
		});
	}
	async show() {
		this._shown = true;
		this._emitToast();
	}
	async update() {
		this._emitToast();
	}
	async hide() {
		this._shown = false;
		sendMsg({ type: 'toastHide', id: this.id });
	}
}

const Alert = {
	ActionStyle: {
		Default: 'default',
		Destructive: 'destructive',
		Cancel: 'cancel'
	}
};

const LaunchType = {
	UserInitiated: 'userInitiated',
	Background: 'background'
};

const PopToRootType = {
	Default: 'default',
	Immediate: 'immediate',
	Suspended: 'suspended'
};

// Active extension session context
let activeSession = null;

function getStorageFile(extName) {
	const dir = path.join(os.homedir(), '.local', 'share', 'shell', 'launcher', 'storage');
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	return path.join(dir, `${extName.replace(/[^a-zA-Z0-9._-]/g, '_')}.json`);
}

function getCacheFile(extName, namespace = 'default') {
	const dir = path.join(os.homedir(), '.cache', 'shell', 'launcher', 'cache');
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const safe = `${extName}_${namespace}`.replace(/[^a-zA-Z0-9._-]/g, '_');
	return path.join(dir, `${safe}.json`);
}

function readJsonFileSafe(filePath, fallback = {}) {
	try {
		return JSON.parse(fs.readFileSync(filePath, 'utf8'));
	} catch {
		return fallback;
	}
}

function writeJsonFileSafe(filePath, data) {
	try {
		fs.writeFileSync(filePath, JSON.stringify(data), { mode: 0o600 });
	} catch {
		// ignore disk errors
	}
}

function readStorageValue(extName, key) {
	const data = readJsonFileSafe(getStorageFile(extName), {});
	return Object.prototype.hasOwnProperty.call(data, key) ? data[key] : undefined;
}

function writeStorageValue(extName, key, value) {
	const file = getStorageFile(extName);
	const data = readJsonFileSafe(file, {});
	data[key] = value;
	writeJsonFileSafe(file, data);
}

const LocalStorage = {
	async getItem(key) {
		const ext = activeSession?.extName ?? 'default';
		return readStorageValue(ext, key);
	},
	async setItem(key, value) {
		const ext = activeSession?.extName ?? 'default';
		writeStorageValue(ext, key, value);
	},
	async removeItem(key) {
		const ext = activeSession?.extName ?? 'default';
		const file = getStorageFile(ext);
		const data = readJsonFileSafe(file, {});
		delete data[key];
		writeJsonFileSafe(file, data);
	},
	async allItems() {
		const ext = activeSession?.extName ?? 'default';
		return readJsonFileSafe(getStorageFile(ext), {});
	},
	async clear() {
		const ext = activeSession?.extName ?? 'default';
		writeJsonFileSafe(getStorageFile(ext), {});
	}
};

class Cache {
	constructor(options = {}) {
		this.namespace = options.namespace ?? 'default';
		this.capacity = options.capacity ?? 10 * 1024 * 1024;
		this.ttl = typeof options.ttl === 'number' && options.ttl > 0 ? options.ttl : undefined;
		this._subs = new Set();
		this.get = this.get.bind(this);
		this.has = this.has.bind(this);
		this.set = this.set.bind(this);
		this.remove = this.remove.bind(this);
		this.clear = this.clear.bind(this);
		this.subscribe = this.subscribe.bind(this);
	}
	_file() {
		return getCacheFile(activeSession?.extName ?? 'default', this.namespace);
	}
	_isExpired(entry) {
		if (!this.ttl || !entry || typeof entry !== 'object') return false;
		if (typeof entry.t !== 'number') return false;
		return Date.now() - entry.t > this.ttl;
	}
	get storageDirectory() {
		return path.dirname(this._file());
	}
	get isEmpty() {
		const data = readJsonFileSafe(this._file(), {});
		return Object.keys(data).length === 0;
	}
	get(key) {
		const data = readJsonFileSafe(this._file(), {});
		const raw = data[key];
		if (typeof raw === 'string') return raw;
		if (raw && typeof raw === 'object' && typeof raw.v === 'string') {
			if (this._isExpired(raw)) {
				delete data[key];
				writeJsonFileSafe(this._file(), data);
				return undefined;
			}
			return raw.v;
		}
		return undefined;
	}
	has(key) {
		const data = readJsonFileSafe(this._file(), {});
		if (!Object.prototype.hasOwnProperty.call(data, key)) return false;
		const raw = data[key];
		if (raw && typeof raw === 'object' && this._isExpired(raw)) {
			delete data[key];
			writeJsonFileSafe(this._file(), data);
			return false;
		}
		return true;
	}
	set(key, value) {
		const file = this._file();
		const data = readJsonFileSafe(file, {});
		const str = String(value);
		data[key] = this.ttl ? { v: str, t: Date.now() } : str;
		writeJsonFileSafe(file, data);
		for (const cb of this._subs) {
			try {
				cb(key, str);
			} catch {
				// isolate subscriber errors
			}
		}
	}
	remove(key) {
		const file = this._file();
		const data = readJsonFileSafe(file, {});
		const existed = Object.prototype.hasOwnProperty.call(data, key);
		delete data[key];
		writeJsonFileSafe(file, data);
		if (existed) {
			for (const cb of this._subs) {
				try {
					cb(key, undefined);
				} catch {
					// isolate
				}
			}
		}
		return existed;
	}
	clear(options) {
		writeJsonFileSafe(this._file(), {});
		if (options?.notifySubscribers !== false) {
			for (const cb of this._subs) {
				try {
					cb(undefined, undefined);
				} catch {
					// isolate
				}
			}
		}
	}
	subscribe(cb) {
		this._subs.add(cb);
		return () => this._subs.delete(cb);
	}
}

const Clipboard = {
	async copy(content, options) {
		const text =
			typeof content === 'string'
				? content
				: typeof content === 'number'
					? String(content)
					: String(content?.text ?? content?.html ?? content?.file ?? '');
		sendMsg({ type: 'clipboard', op: 'copy', text, concealed: Boolean(options?.concealed) });
	},
	async paste(content) {
		const text =
			typeof content === 'string'
				? content
				: typeof content === 'number'
					? String(content)
					: String(content?.text ?? content?.html ?? content?.file ?? '');
		sendMsg({ type: 'clipboard', op: 'paste', text });
	},
	async readText(options) {
		const res = await callHostRpc('clipboardReadText', { offset: options?.offset ?? 0 });
		return typeof res?.text === 'string' ? res.text : '';
	},
	async read(options) {
		const text = await Clipboard.readText(options);
		return { text };
	},
	async readHistory() {
		const res = await callHostRpc('clipboardReadHistory', {});
		return Array.isArray(res?.entries) ? res.entries : [];
	},
	async clear() {
		sendMsg({ type: 'clipboard', op: 'clear' });
	}
};

class PKCEClient {
	constructor(options) {
		this.options = options ?? {};
		this._port = 43819;
		this._tokenKey = `oauth_tokens_${this.options.providerId ?? this.options.providerName ?? 'default'}`;
	}
	getRedirectURI() {
		return `http://127.0.0.1:${this._port}/oauth/callback`;
	}
	async authorizationRequest(opts) {
		const codeVerifier = crypto.randomBytes(32).toString('base64url');
		const codeChallenge = crypto.createHash('sha256').update(codeVerifier).digest('base64url');
		const state = crypto.randomBytes(16).toString('hex');
		const port = this._port;
		const redirectURI = this.getRedirectURI();
		const url = new URL(opts.endpoint);
		url.searchParams.set('client_id', opts.clientId);
		url.searchParams.set('redirect_uri', redirectURI);
		url.searchParams.set('response_type', 'code');
		url.searchParams.set('scope', opts.scope ?? '');
		url.searchParams.set('state', state);
		url.searchParams.set('code_challenge', codeChallenge);
		url.searchParams.set('code_challenge_method', 'S256');
		if (opts.extraParameters) {
			for (const [k, v] of Object.entries(opts.extraParameters)) {
				url.searchParams.set(k, String(v));
			}
		}
		return { toURL: () => url.toString(), state, codeVerifier, codeChallenge, redirectURI, _port: port };
	}
	async authorize(req) {
		const url =
			typeof req === 'string'
				? req
				: typeof req?.toURL === 'function'
					? req.toURL()
					: String(req?.url ?? req ?? '');
		return new Promise((resolve, reject) => {
			let settled = false;
			let timer = null;
			const finish = (err, val) => {
				if (settled) return;
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				try {
					server.close();
				} catch {
					// ignore
				}
				if (err) reject(err);
				else resolve(val);
			};
			const server = http.createServer((httpReq, httpRes) => {
				try {
					const parsed = new URL(httpReq.url || '/', 'http://127.0.0.1');
					const code = parsed.searchParams.get('code');
					const err = parsed.searchParams.get('error');
					httpRes.writeHead(200, { 'Content-Type': 'text/html' });
					httpRes.end('<html><body><h3>Authorization complete. You may close this tab.</h3></body></html>');
					if (err) finish(new Error(err));
					else finish(null, { authorizationCode: code ?? '' });
				} catch (e) {
					finish(e);
				}
			});
			server.on('error', (err) => {
				finish(err);
			});
			server.listen(req?._port ?? this._port, '127.0.0.1', () => {
				sendMsg({ type: 'open', target: url });
			});
			timer = setTimeout(() => {
				finish(new Error('OAuth authorization timed out'));
			}, 120_000);
		});
	}
	async setTokens(tokens = {}) {
		const normalized = {
			...tokens,
			accessToken: tokens.accessToken ?? tokens.access_token,
			refreshToken: tokens.refreshToken ?? tokens.refresh_token,
			idToken: tokens.idToken ?? tokens.id_token,
			expiresIn: tokens.expiresIn ?? tokens.expires_in,
			scope: tokens.scope,
			updatedAt: Date.now()
		};
		await LocalStorage.setItem(this._tokenKey, JSON.stringify(normalized));
	}
	async getTokens() {
		const raw = await LocalStorage.getItem(this._tokenKey);
		if (!raw) return undefined;
		try {
			const parsed = JSON.parse(raw);
			const updatedMs = typeof parsed.updatedAt === 'number' ? parsed.updatedAt : Date.parse(parsed.updatedAt) || Date.now();
			const expiresIn = parsed.expiresIn ?? parsed.expires_in;
			return {
				...parsed,
				accessToken: parsed.accessToken ?? parsed.access_token,
				refreshToken: parsed.refreshToken ?? parsed.refresh_token,
				idToken: parsed.idToken ?? parsed.id_token,
				expiresIn,
				updatedAt: new Date(updatedMs),
				isExpired: () =>
					typeof expiresIn === 'number' ? Date.now() > updatedMs + expiresIn * 1000 : false
			};
		} catch {
			return undefined;
		}
	}
	async removeTokens() {
		await LocalStorage.removeItem(this._tokenKey);
	}
}

const OAuth = {
	RedirectMethod: { Web: 'web', App: 'app', AppURI: 'appURI' },
	PKCEClient
};

const environment = new Proxy(
	{},
	{
		get(_target, prop) {
			const s = activeSession;
			switch (prop) {
				case 'extensionName':
					return s?.extName ?? '';
				case 'commandName':
					return s?.commandName ?? '';
				case 'commandMode':
					return s?.mode ?? 'view';
				case 'assetsPath':
					return s ? path.join(s.extensionDir, 'assets') : '';
				case 'supportPath': {
					const dir = path.join(
						os.homedir(),
						'.local',
						'share',
						'shell',
						'launcher',
						'support',
						s?.extName ?? 'default'
					);
					fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
					return dir;
				}
				case 'isDevelopment':
					return false;
				case 'appearance':
					return 'dark';
				case 'theme':
					return 'dark';
				case 'launchType':
					return s?.launchType ?? LaunchType.UserInitiated;
				case 'launchContext':
					return s?.launchContext;
				case 'raycastVersion':
					return '1.85.0';
				case 'vicinaeVersion':
					return { tag: '0.16.0', commit: 'sauce' };
				case 'ownerOrAuthorName':
					return s?.ownerOrAuthorName ?? '';
				case 'isRaycast':
					return false;
				case 'textSize':
					return 'medium';
				case 'canAccess':
					return () => true;
				default:
					return undefined;
			}
		}
	}
);

function getPreferenceValues() {
	return { ...(activeSession?.preferences ?? {}) };
}

async function showToast(optionsOrStyle, title, message) {
	const opts =
		typeof optionsOrStyle === 'object' && optionsOrStyle !== null
			? optionsOrStyle
			: { style: optionsOrStyle, title: title ?? '', message };
	const toast = new Toast(opts);
	await toast.show();
	return toast;
}

async function showHUD(title) {
	sendMsg({ type: 'hud', title: String(title ?? '') });
}

async function closeMainWindow(options) {
	sendMsg({ type: 'closeMainWindow', clearRootSearch: Boolean(options?.clearRootSearch) });
}

async function popToRoot(options) {
	if (activeSession) {
		activeSession.navStack = activeSession.navStack.slice(0, 1);
		activeSession.scheduleRender();
	}
	sendMsg({ type: 'popToRoot', clearSearchBar: Boolean(options?.clearSearchBar) });
}

async function confirmAlert(options) {
	const res = await callHostRpc('confirmAlert', {
		title: options?.title ?? 'Confirm',
		message: options?.message,
		icon: normalizeIcon(options?.icon),
		primaryAction: options?.primaryAction
			? { title: options.primaryAction.title, style: options.primaryAction.style }
			: undefined,
		dismissAction: options?.dismissAction
			? { title: options.dismissAction.title, style: options.dismissAction.style }
			: undefined
	});
	const confirmed = Boolean(res?.confirmed);
	if (confirmed && typeof options?.primaryAction?.onAction === 'function') {
		await options.primaryAction.onAction();
	} else if (!confirmed && typeof options?.dismissAction?.onAction === 'function') {
		await options.dismissAction.onAction();
	}
	return confirmed;
}

async function open(target, application) {
	sendMsg({ type: 'open', target: String(target ?? ''), application });
}

async function showInFinder(targetPath) {
	const raw = String(targetPath ?? '').trim();
	if (!raw) return;
	const dir = path.dirname(raw);
	if (!dir || dir === '.') return;
	sendMsg({ type: 'open', target: dir });
}

const showInFileBrowser = showInFinder;

function randomId() {
	return crypto.randomUUID();
}

const MenuBarExtra = makeTagComponent('MenuBarExtra');
MenuBarExtra.Section = makeTagComponent('MenuBarExtra.Section');
MenuBarExtra.Item = makeTagComponent('MenuBarExtra.Item');
MenuBarExtra.Submenu = makeTagComponent('MenuBarExtra.Submenu');
MenuBarExtra.Separator = makeTagComponent('MenuBarExtra.Separator');

const BrowserExtension = {
	async getTabs() {
		return [];
	},
	async getContent() {
		return '';
	}
};

const FileSearch = {
	async search(query) {
		return new Promise((resolve) => {
			execFile(
				'fd',
				['--max-results', '30', '--max-depth', '5', '--ignore-case', String(query ?? ''), os.homedir()],
				{ timeout: 2500 },
				(err, stdout) => {
					if (err || !stdout) return resolve([]);
					resolve(
						stdout
							.split(/\r?\n/)
							.map((s) => s.trim())
							.filter(Boolean)
							.map((p) => ({ path: p, name: path.basename(p), mimeType: '' }))
					);
				}
			);
		});
	}
};

function unsupported(name) {
	return () => {
		throw new Error(`API "${name}" is not supported on this platform.`);
	};
}

async function openExtensionPreferences() {
	sendMsg({ type: 'openPreferences', extensionId: activeSession?.extId });
}

async function openCommandPreferences() {
	sendMsg({
		type: 'openPreferences',
		extensionId: activeSession?.extId,
		commandName: activeSession?.commandName
	});
}

async function getApplications() {
	const res = await callHostRpc('getApplications', {});
	return Array.isArray(res?.applications) ? res.applications : [];
}

function execText(cmd, args, timeout = 1500) {
	return new Promise((resolve) => {
		execFile(cmd, args, { encoding: 'utf8', timeout }, (err, stdout) => {
			resolve(err ? '' : String(stdout ?? '').trim());
		});
	});
}

function findDesktopFile(desktopId) {
	if (!desktopId || desktopId.includes('/') || desktopId.includes('..')) return null;
	const xdgDataHome = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
	const xdgDataDirs = (process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share')
		.split(':')
		.filter(Boolean);
	for (const base of [xdgDataHome, ...xdgDataDirs]) {
		const candidate = path.join(base, 'applications', desktopId);
		try {
			if (fs.existsSync(candidate)) return candidate;
		} catch {
			// ignore unreadable dir
		}
	}
	return null;
}

function resolveExecutablePath(execLine) {
	const trimmed = String(execLine ?? '').trim();
	if (!trimmed) return '';
	// Extract first token, handling simple quotes
	const match = trimmed.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/);
	const bin = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').replace(/%[fFuUdDnNickvm]/g, '').trim();
	if (!bin) return '';
	if (path.isAbsolute(bin)) return bin;
	for (const dir of (process.env.PATH || '').split(':').filter(Boolean)) {
		const full = path.join(dir, bin);
		try {
			fs.accessSync(full, fs.constants.X_OK);
			return full;
		} catch {
			// continue searching PATH
		}
	}
	return bin;
}

function parseDesktopEntry(desktopPath, desktopId) {
	try {
		const content = fs.readFileSync(desktopPath, 'utf8');
		let inDesktopEntry = false;
		let name = '';
		let exec = '';
		for (const rawLine of content.split(/\r?\n/)) {
			const line = rawLine.trim();
			if (!line || line.startsWith('#')) continue;
			if (line.startsWith('[')) {
				inDesktopEntry = line === '[Desktop Entry]';
				continue;
			}
			if (!inDesktopEntry) continue;
			if (!name && line.startsWith('Name=')) name = line.slice(5).trim();
			else if (!exec && line.startsWith('Exec=')) exec = line.slice(5).trim();
			if (name && exec) break;
		}
		const execPath = resolveExecutablePath(exec);
		if (!name && !execPath) return null;
		return {
			name: name || desktopId.replace(/\.desktop$/i, ''),
			path: execPath || '/usr/bin/xdg-open',
			bundleId: desktopId.replace(/\.desktop$/i, '')
		};
	} catch {
		return null;
	}
}

async function getDefaultApplication(filePath) {
	const fallback = { name: 'Default', path: '/usr/bin/xdg-open' };
	const raw = String(filePath ?? '').trim();
	if (!raw) return fallback;

	try {
		let mime = '';
		const schemeMatch = raw.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\//);
		if (schemeMatch && schemeMatch[1].toLowerCase() !== 'file') {
			mime = `x-scheme-handler/${schemeMatch[1].toLowerCase()}`;
		} else {
			const localPath = raw.startsWith('file://') ? fileURLToPath(raw) : raw;
			mime = await execText('xdg-mime', ['query', 'filetype', localPath]);
			if (!mime) {
				const gioOut = await execText('gio', ['info', '--attributes=standard::content-type', localPath]);
				const m = gioOut.match(/standard::content-type:\s*(\S+)/);
				if (m) mime = m[1];
			}
		}

		if (!mime) return fallback;
		let desktopId = await execText('xdg-mime', ['query', 'default', mime]);
		if (!desktopId) {
			const gioMime = await execText('gio', ['mime', mime]);
			const m = gioMime.match(/Default application for .*?:\s*(\S+\.desktop)/i);
			if (m) desktopId = m[1];
		}
		if (!desktopId) return fallback;

		const desktopPath = findDesktopFile(desktopId);
		if (desktopPath) {
			const parsed = parseDesktopEntry(desktopPath, desktopId);
			if (parsed) return parsed;
		}
		return {
			name: desktopId.replace(/\.desktop$/i, ''),
			path: '/usr/bin/xdg-open',
			bundleId: desktopId.replace(/\.desktop$/i, '')
		};
	} catch {
		return fallback;
	}
}

async function getFrontmostApplication() {
	const res = await callHostRpc('getFrontmostApplication', {});
	return res?.application ?? { name: 'Desktop', path: '' };
}

async function getSelectedText() {
	return new Promise((resolve) => {
		execFile('wl-paste', ['--primary', '--no-newline'], { encoding: 'utf8', timeout: 800 }, (err, stdout) => {
			resolve(err ? '' : String(stdout ?? ''));
		});
	});
}

async function getSelectedFinderItems() {
	return [];
}

async function trash(paths) {
	const list = Array.isArray(paths) ? paths : [paths];
	for (const p of list) {
		await new Promise((resolve) => {
			execFile('gio', ['trash', String(p)], () => resolve());
		});
	}
}

async function clearSearchBar() {
	sendMsg({ type: 'clearSearchBar', sessionId: activeSession?.id });
}

async function launchCommand(options) {
	if (!options || typeof options !== 'object' || !options.name) return;
	sendMsg({
		type: 'launchCommand',
		sessionId: activeSession?.id,
		options: {
			name: String(options.name),
			extensionName: typeof options.extensionName === 'string' ? options.extensionName : undefined,
			type: options.type === LaunchType.Background ? LaunchType.Background : LaunchType.UserInitiated,
			arguments: options.arguments && typeof options.arguments === 'object' ? options.arguments : undefined,
			context: options.context && typeof options.context === 'object' ? options.context : undefined,
			fallbackText: typeof options.fallbackText === 'string' ? options.fallbackText : undefined
		}
	});
}

async function updateCommandMetadata(metadata) {
	sendMsg({ type: 'updateCommandMetadata', sessionId: activeSession?.id, metadata });
}

function captureException(err) {
	process.stderr.write(`[extension-host] captureException: ${err?.stack ?? err}\n`);
}

function useNavigation() {
	const session = activeSession;
	return {
		push(element) {
			if (!session) return;
			session.pushElement(element);
		},
		pop() {
			if (!session) return;
			session.popElement();
		}
	};
}

function windowIdOf(win) {
	return typeof win === 'object' && win !== null ? win.id : win;
}

function workspaceRefOf(workspace) {
	if (typeof workspace === 'object' && workspace !== null) {
		return workspace.id ?? workspace.idx ?? workspace.index ?? workspace.name;
	}
	return workspace;
}

async function windowAction(action, payload = {}) {
	try {
		const res = await callHostRpc('windowAction', { action, ...payload });
		return res ?? {};
	} catch {
		return {};
	}
}

const WindowManagement = {
	async getWindows() {
		const res = await callHostRpc('getWindows', {});
		return Array.isArray(res?.windows) ? res.windows : [];
	},
	async getActiveWindow() {
		const wins = await WindowManagement.getWindows();
		return wins.find((w) => w.focused) ?? wins[0];
	},
	async getFocusedWindow() {
		return WindowManagement.getActiveWindow();
	},
	async getScreens() {
		const res = await callHostRpc('getScreens', {});
		return Array.isArray(res?.screens) ? res.screens : [];
	},
	async focusWindow(win) {
		await windowAction('focus', { windowId: windowIdOf(win) });
	},
	async closeWindow(win) {
		await windowAction('close', { windowId: windowIdOf(win) });
	},
	async toggleFullscreen(win) {
		await windowAction('toggleFullscreen', { windowId: windowIdOf(win) });
	},
	async toggleWindowFullscreen(win) {
		return WindowManagement.toggleFullscreen(win);
	},
	async toggleFloating(win) {
		await windowAction('toggleFloating', { windowId: windowIdOf(win) });
	},
	async toggleWindowFloating(win) {
		return WindowManagement.toggleFloating(win);
	},
	async moveToWorkspace(win, workspace) {
		await windowAction('moveToWorkspace', {
			windowId: windowIdOf(win),
			workspaceIdOrIdx: workspaceRefOf(workspace)
		});
	},
	async moveWindowToWorkspace(win, workspace) {
		return WindowManagement.moveToWorkspace(win, workspace);
	},
	async setWindowBounds(win, bounds) {
		await windowAction('setBounds', { windowId: windowIdOf(win), bounds });
	},
	async moveWindow(win, bounds) {
		return WindowManagement.setWindowBounds(win, bounds);
	},
	async resizeWindow(win, bounds) {
		return WindowManagement.setWindowBounds(win, bounds);
	},
	async getWindowBounds(win) {
		const res = await windowAction('getBounds', { windowId: windowIdOf(win) });
		return res?.bounds ?? null;
	}
};

const AI = {
	Model: {
		'OpenAI_GPT4o': 'gpt-4o',
		'Anthropic_Claude_Sonnet': 'claude-sonnet',
		'Google_Gemini_2.5_Flash': 'gemini-2.5-flash'
	},
	async ask() {
		throw new Error('Built-in Raycast AI is not configured; use an extension with your own API key.');
	}
};

const RaycastApiShim = {
	List,
	Grid,
	Detail,
	Form,
	ActionPanel,
	Action,
	Icon,
	Color,
	Image,
	Keyboard,
	Toast,
	ToastStyle,
	Alert,
	LaunchType,
	PopToRootType,
	LocalStorage,
	Cache,
	Clipboard,
	OAuth,
	AI,
	WindowManagement,
	environment,
	getPreferenceValues,
	showToast,
	showHUD,
	closeMainWindow,
	popToRoot,
	confirmAlert,
	open,
	showInFinder,
	showInFileBrowser,
	randomId,
	MenuBarExtra,
	BrowserExtension,
	FileSearch,
	unsupported,
	openExtensionPreferences,
	openCommandPreferences,
	getApplications,
	getDefaultApplication,
	getFrontmostApplication,
	getSelectedText,
	getSelectedFinderItems,
	trash,
	clearSearchBar,
	launchCommand,
	updateCommandMetadata,
	captureException,
	useNavigation,
	// Vicinae-specific aliases
	getFavicon: (url) => {
		try {
			const host = new URL(String(url)).hostname;
			return `https://www.google.com/s2/favicons?sz=64&domain=${encodeURIComponent(host)}`;
		} catch {
			return 'Globe';
		}
	}
};

// Inject global JSX helpers (matches Vicinae's patch-require.ts for older Raycast bundles)
function safeGlobalJsx(type, props, ...rest) {
	const p = props ?? {};
	const isKey = (v) => v === undefined || typeof v === 'string' || typeof v === 'number';
	const classic = rest.length > 1 || (rest.length === 1 && !isKey(rest[0])) || 'key' in p;
	if (classic) return createElement(type, p, ...rest);
	return jsx(type, p, rest[0]);
}
globalThis._jsx = safeGlobalJsx;
globalThis._jsxs = safeGlobalJsx;
globalThis._jsxFragment = REACT_FRAGMENT_TYPE;

// Intercept require() for react, react/jsx-runtime, @raycast/api, @vicinae/api
const MODULE_INTEROP_KEYS = new Set(['__esModule', 'default', 'then']);
const RaycastCompatProxy = new Proxy(RaycastApiShim, {
	get(target, prop, receiver) {
		if (typeof prop === 'symbol' || prop in target) return Reflect.get(target, prop, receiver);
		if (MODULE_INTEROP_KEYS.has(prop)) return undefined;
		return unsupported(String(prop));
	}
});

const origLoad = Module._load;

// macOS -> Linux child_process command shims (pbcopy, pbpaste, open)
function mapMacCommand(file, args) {
	// Last-resort extension-compat shim only (macOS pbcopy/pbpaste have no native equivalent for child_process);
	// shell runtime paths use the native clipboard helper / Gdk.Clipboard instead.
	if (file === 'pbcopy') return ['wl-copy', args];
	if (file === 'pbpaste') return ['wl-paste', args];
	if (file === 'open') return ['xdg-open', args];
	return [file, args];
}

const shimmedChildProcess = {
	...childProcess,
	execFile(file, args, options, callback) {
		const [mapped] = mapMacCommand(file, args);
		return childProcess.execFile(mapped, args, options, callback);
	},
	execFileSync(file, args, options) {
		const [mapped] = mapMacCommand(file, args);
		return childProcess.execFileSync(mapped, args, options);
	},
	spawn(file, args, options) {
		const [mapped] = mapMacCommand(file, args);
		return childProcess.spawn(mapped, args, options);
	},
	spawnSync(file, args, options) {
		const [mapped] = mapMacCommand(file, args);
		return childProcess.spawnSync(mapped, args, options);
	}
};

// Generic data-driven module contract overrides for extension bundles.
// No extension is referenced by name — only the public runtime API packages
// that Raycast/Vicinae bundles import.
const EXTENSION_MODULE_SHIMS = new Map([
	['react', ReactShim],
	['react/jsx-runtime', ReactJsxRuntime],
	['react/jsx-dev-runtime', ReactJsxRuntime],
	['@vicinae/api', RaycastApiShim],
	['@raycast/api', RaycastCompatProxy],
	['child_process', shimmedChildProcess],
	['node:child_process', shimmedChildProcess]
]);

function resolveExtensionModuleShim(request) {
	return EXTENSION_MODULE_SHIMS.get(request);
}

Module._load = function patchedLoad(request, parent, isMain) {
	const shim = resolveExtensionModuleShim(request);
	if (shim !== undefined) return shim;
	return origLoad.call(this, request, parent, isMain);
};

// Bun's `Module.createRequire` bypasses `Module._load` hooks, so execute extension
// CommonJS bundles through an explicit loader that injects the registered shims.
const extensionModuleCache = new Map();

function loadExtensionFile(filename, extensionDir) {
	const resolved = path.resolve(filename);
	const cached = extensionModuleCache.get(resolved);
	if (cached) return cached.exports;
	const ext = path.extname(resolved).toLowerCase();
	const nativeRequire = Module.createRequire(
		path.join(extensionDir, 'package.json')
	);
	if (ext === '.json') {
		const json = JSON.parse(fs.readFileSync(resolved, 'utf8'));
		extensionModuleCache.set(resolved, { exports: json, loaded: true });
		return json;
	}
	if (ext === '.node') return nativeRequire(resolved);

	const code = fs.readFileSync(resolved, 'utf8');
	const mod = new Module(resolved, null);
	mod.filename = resolved;
	mod.paths = Module._nodeModulePaths?.(path.dirname(resolved)) ?? [];
	mod.loaded = false;
	extensionModuleCache.set(resolved, mod);

	const localRequire = (request) => {
		const shim = resolveExtensionModuleShim(request);
		if (shim !== undefined) return shim;
		if (request.startsWith('.') || request.startsWith('/')) {
			const target = nativeRequire.resolve(request);
			if (target.endsWith('.node')) return nativeRequire(target);
			return loadExtensionFile(target, extensionDir);
		}
		return nativeRequire(request);
	};
	localRequire.resolve = (request) => {
		if (EXTENSION_MODULE_SHIMS.has(request)) return request;
		return nativeRequire.resolve(request);
	};
	localRequire.cache = nativeRequire.cache;
	localRequire.main = nativeRequire.main;
	localRequire.extensions = nativeRequire.extensions;
	mod.require = localRequire;

	try {
		const wrapper = vm.runInThisContext(
			`(function (exports, require, module, __filename, __dirname) {${code}\n})`,
			{ filename: resolved }
		);
		wrapper.call(mod.exports, mod.exports, localRequire, mod, resolved, path.dirname(resolved));
		mod.loaded = true;
	} catch (err) {
		extensionModuleCache.delete(resolved);
		throw err;
	}
	return mod.exports;
}

// =============================================================================
// Tree Reconciler & IR Serializer
// =============================================================================

function normalizeIcon(icon) {
	if (!icon) return undefined;
	if (typeof icon === 'string') return icon;
	if (typeof icon === 'object') {
		if (icon.source !== undefined) {
			return {
				source: icon.source,
				fallback: icon.fallback,
				mask: icon.mask,
				tintColor: icon.tintColor
			};
		}
		if (icon.fileIcon) return icon.fileIcon;
		if ('value' in icon) return normalizeIcon(icon.value);
	}
	return undefined;
}

function extractLinkAccessory(node) {
	if (!node || typeof node !== 'object') return undefined;
	if (Array.isArray(node)) {
		for (const child of node) {
			const found = extractLinkAccessory(child);
			if (found) return found;
		}
		return undefined;
	}
	if (node._tag === 'Form.LinkAccessory') {
		const props = node.props ?? {};
		const target = String(props.target ?? props.url ?? '').trim();
		if (!target) return undefined;
		return {
			target,
			text: props.text !== undefined && props.text !== null ? String(props.text) : undefined
		};
	}
	if (Array.isArray(node.children)) {
		for (const child of node.children) {
			const found = extractLinkAccessory(child);
			if (found) return found;
		}
	}
	return undefined;
}

function normalizeAccessoryValue(value) {
	if (value === undefined || value === null) return undefined;
	if (typeof value === 'object') {
		const raw = value.value instanceof Date ? value.value.toISOString() : value.value;
		return {
			value: raw === undefined || raw === null ? '' : String(raw),
			color: value.color
		};
	}
	return String(value);
}

class ExtensionSession {
	constructor(opts) {
		this.id = opts.sessionId;
		this.extId = opts.extensionId;
		this.extName = opts.extensionName;
		this.extensionDir = opts.extensionDir;
		this.commandName = opts.commandName;
		this.mode = opts.mode ?? 'view';
		this.preferences = this._mergeManifestDefaults(opts.extensionDir, opts.commandName, opts.preferences ?? {});
		this.arguments = opts.arguments ?? {};
		this.ownerOrAuthorName = opts.ownerOrAuthorName ?? '';
		this.launchType = opts.launchType ?? LaunchType.UserInitiated;
		this.launchContext = opts.launchContext;
		this.fallbackText = opts.fallbackText;

		this.navStack = [];
		this.handlers = new Map();
		this.nextHandlerId = 1;
		this.pendingEffects = [];
		this.renderScheduled = false;
		this.disposed = false;
		this.formValidators = new Map();
		this.formErrors = new Map();
		this.storedDropdownSynced = new Set();
		this.pendingStoredDropdownSync = [];
		this.persistentHandlers = new Map();
		this.nextPersistentHandlerId = 1;
	}

	registerPersistentHandler(fn) {
		if (typeof fn !== 'function') return undefined;
		const id = `p-${this.nextPersistentHandlerId++}`;
		this.persistentHandlers.set(id, fn);
		return id;
	}

	async _validateForm(values) {
		const errors = new Map();
		for (const [fieldId, validate] of this.formValidators.entries()) {
			try {
				let result = validate(values[fieldId], values);
				if (result && typeof result.then === 'function') {
					result = await result;
				}
				if (result instanceof Error) {
					errors.set(fieldId, result.message || 'Invalid value');
				} else if (typeof result === 'string' && result.trim()) {
					errors.set(fieldId, result.trim());
				}
			} catch (err) {
				errors.set(fieldId, err instanceof Error ? err.message : String(err));
			}
		}
		this.formErrors = errors;
		if (errors.size > 0) {
			this.scheduleRender();
			return false;
		}
		return true;
	}

	_mergeManifestDefaults(extDir, cmdName, provided) {
		const out = {};
		try {
			const pkg = JSON.parse(fs.readFileSync(path.join(extDir, 'package.json'), 'utf8'));
			const cmd = Array.isArray(pkg.commands)
				? pkg.commands.find((c) => c.name === cmdName)
				: undefined;
			const defs = [
				...(Array.isArray(pkg.preferences) ? pkg.preferences : []),
				...(Array.isArray(cmd?.preferences) ? cmd.preferences : [])
			];
			for (const def of defs) {
				if (!def?.name) continue;
				if (def.default !== undefined) out[def.name] = def.default;
				else if (def.type === 'checkbox') out[def.name] = false;
				else out[def.name] = '';
			}
		} catch {
			// ignore missing package.json
		}
		return { ...out, ...provided };
	}

	registerHandler(fn) {
		if (typeof fn !== 'function') return undefined;
		const id = `h-${this.nextHandlerId++}`;
		this.handlers.set(id, fn);
		return id;
	}

	pushElement(element) {
		this.navStack.push({ element, instances: new Map() });
		this.scheduleRender();
	}

	popElement() {
		if (this.navStack.length <= 1) {
			sendMsg({ type: 'pop', sessionId: this.id });
			return;
		}
		const removed = this.navStack.pop();
		this._cleanupFrame(removed);
		this.scheduleRender();
	}

	_cleanupFrame(frame) {
		if (!frame) return;
		for (const inst of frame.instances.values()) {
			for (const h of inst.hooks) {
				if (typeof h?.cleanup === 'function') {
					try {
						h.cleanup();
					} catch {
						// ignore cleanup errors
					}
				}
			}
		}
		frame.instances.clear();
	}

	dispose() {
		this.disposed = true;
		for (const frame of this.navStack) this._cleanupFrame(frame);
		this.navStack = [];
		this.handlers.clear();
		this.persistentHandlers.clear();
	}

	scheduleRender() {
		if (this.disposed || this.renderScheduled) return;
		this.renderScheduled = true;
		queueMicrotask(() => {
			this.renderScheduled = false;
			if (!this.disposed) this.renderNow();
		});
	}

	_reconcileNode(node, pathKey, frame, visited, contextMap) {
		if (node == null || typeof node === 'boolean') return null;
		if (typeof node === 'string' || typeof node === 'number') return String(node);
		if (Array.isArray(node)) {
			const out = [];
			for (let i = 0; i < node.length; i++) {
				const child = node[i];
				const k = isValidElement(child) && child.key != null ? `k:${child.key}` : `i:${i}`;
				const res = this._reconcileNode(child, `${pathKey}.${k}`, frame, visited, contextMap);
				if (res !== null) {
					if (Array.isArray(res)) out.push(...res);
					else out.push(res);
				}
			}
			return out;
		}
		if (!isValidElement(node)) return null;

		const { type, props } = node;

		// Fragment / Suspense
		if (type === REACT_FRAGMENT_TYPE || type === REACT_SUSPENSE_TYPE) {
			return this._reconcileNode(props.children, `${pathKey}.frag`, frame, visited, contextMap);
		}

		// Context.Provider
		if (type && typeof type === 'object' && type.$$typeof === REACT_PROVIDER_TYPE) {
			const nextCtx = new Map(contextMap);
			nextCtx.set(type._context, props.value);
			return this._reconcileNode(props.children, `${pathKey}.ctx`, frame, visited, nextCtx);
		}

		// Memo / ForwardRef
		if (type && typeof type === 'object' && type.$$typeof === REACT_MEMO_TYPE) {
			return this._reconcileNode({ ...node, type: type.type }, pathKey, frame, visited, contextMap);
		}
		if (type && typeof type === 'object' && type.$$typeof === REACT_FORWARD_REF_TYPE) {
			return this._reconcileNode(
				{ ...node, type: (p) => type.render(p, node.ref) },
				pathKey,
				frame,
				visited,
				contextMap
			);
		}

		// Intrinsic IR tag component
		if (typeof type === 'function' && type._irTag) {
			const tag = type._irTag;
			const resolvedProps = { ...props };
			delete resolvedProps.children;
			// Reconcile element-valued props (actions, detail, searchBarAccessory, metadata, emptyView, etc.)
			for (const propKey of [
				'actions',
				'detail',
				'searchBarAccessory',
				'metadata',
				'emptyView',
				'accessory'
			]) {
				const propValue = resolvedProps[propKey];
				if (propValue && isValidElement(propValue)) {
					resolvedProps[propKey] = this._reconcileNode(
						propValue,
						`${pathKey}.p:${propKey}`,
						frame,
						visited,
						contextMap
					);
				} else if (Array.isArray(propValue)) {
					resolvedProps[propKey] = propValue.map((entry, idx) =>
						isValidElement(entry)
							? this._reconcileNode(
									entry,
									`${pathKey}.p:${propKey}:${idx}`,
									frame,
									visited,
									contextMap
								)
							: entry
					);
				}
			}
			const children = this._reconcileNode(props.children, `${pathKey}.c`, frame, visited, contextMap);
			return {
				_tag: tag,
				props: resolvedProps,
				children: children == null ? [] : Array.isArray(children) ? children : [children]
			};
		}

		// String host element (rare)
		if (typeof type === 'string') {
			const children = this._reconcileNode(props.children, `${pathKey}.c`, frame, visited, contextMap);
			return {
				_tag: type,
				props,
				children: children == null ? [] : Array.isArray(children) ? children : [children]
			};
		}

		// Functional or Class Component
		if (typeof type === 'function') {
			let inst = frame.instances.get(pathKey);
			if (!inst || inst.type !== type) {
				if (inst) {
					for (const h of inst.hooks) {
						if (typeof h?.cleanup === 'function') {
							try {
								h.cleanup();
							} catch {
								// ignore
							}
						}
					}
				}
				inst = { type, hooks: [], classInst: null };
				frame.instances.set(pathKey, inst);
			}
			visited.add(pathKey);

			let rendered;
			if (type.prototype && type.prototype.isReactComponent) {
				if (!inst.classInst) {
					inst.classInst = new type(props);
					inst.classInst._updater = () => this.scheduleRender();
					if (typeof inst.classInst.componentDidMount === 'function') {
						this.pendingEffects.push({
							pending: true,
							effect: () => inst.classInst.componentDidMount(),
							cleanup: null
						});
					}
				} else {
					inst.classInst.props = props;
				}
				rendered = inst.classInst.render();
			} else {
				const prevCtx = currentRenderCtx;
				currentRenderCtx = { session: this, instance: inst, hookIndex: 0, contextMap };
				try {
					rendered = type(props);
				} finally {
					currentRenderCtx = prevCtx;
				}
			}
			return this._reconcileNode(rendered, `${pathKey}.r`, frame, visited, contextMap);
		}

		return null;
	}

	_serializeActionEntry(node, idx) {
		if (!node || typeof node !== 'object' || !node._tag) return null;
		const p = node.props ?? {};

		if (node._tag === 'ActionPanel.Section') {
			const items = node.children
				.map((c, i) => this._serializeActionEntry(c, i))
				.filter(Boolean);
			return {
				kind: 'section',
				id: `sec-${idx}-${p.title ?? ''}`,
				title: p.title,
				items
			};
		}

		if (node._tag === 'ActionPanel.Submenu') {
			const items = node.children
				.map((c, i) => this._serializeActionEntry(c, i))
				.filter(Boolean);
			return {
				kind: 'submenu',
				id: `sub-${idx}-${p.title ?? ''}`,
				title: String(p.title ?? 'Submenu'),
				icon: normalizeIcon(p.icon),
				shortcut: p.shortcut,
				isLoading: Boolean(p.isLoading),
				handlerId: this.registerHandler(p.onOpen),
				items
			};
		}

		if (node._tag === 'Action' || node._tag.startsWith('Action.')) {
			const base = {
				kind: 'action',
				id: `act-${idx}-${p.title ?? node._tag}`,
				title: String(p.title ?? ''),
				icon: normalizeIcon(p.icon),
				style: p.style === 'destructive' ? 'destructive' : 'regular',
				shortcut: p.shortcut,
				autoFocus: Boolean(p.autoFocus)
			};

			switch (node._tag) {
				case 'Action.OpenInBrowser':
					return {
						...base,
						title: base.title || 'Open in Browser',
						icon: base.icon ?? 'Globe',
						actionType: 'openInBrowser',
						url: String(p.url ?? p.href ?? ''),
						handlerId: this.registerHandler(p.onOpen)
					};
				case 'Action.Open':
					return {
						...base,
						title: base.title || 'Open',
						icon: base.icon ?? 'ArrowNe',
						actionType: 'open',
						target: String(p.target ?? p.path ?? p.url ?? ''),
						handlerId: this.registerHandler(p.onOpen)
					};
				case 'Action.ShowInFinder':
					return {
						...base,
						title: base.title || 'Show in Files',
						icon: base.icon ?? 'Finder',
						actionType: 'showInFinder',
						target: String(
							p.path ??
								p.target ??
								(Array.isArray(p.paths) ? p.paths[0] : undefined) ??
								''
						),
						handlerId: this.registerHandler(p.onShow ?? p.onOpen)
					};
				case 'Action.CopyToClipboard': {
					const rawContent = p.content;
					const content =
						typeof rawContent === 'string' || typeof rawContent === 'number'
							? String(rawContent)
							: String(rawContent?.text ?? rawContent?.html ?? rawContent?.file ?? '');
					return {
						...base,
						title: base.title || 'Copy to Clipboard',
						icon: base.icon ?? 'CopyClipboard',
						actionType: 'copyToClipboard',
						content,
						concealed: Boolean(p.concealed),
						handlerId: this.registerHandler(p.onCopy)
					};
				}
				case 'Action.Paste': {
					const rawContent = p.content;
					const content =
						typeof rawContent === 'string' || typeof rawContent === 'number'
							? String(rawContent)
							: String(rawContent?.text ?? rawContent?.html ?? rawContent?.file ?? '');
					return {
						...base,
						title: base.title || 'Paste',
						icon: base.icon ?? 'Clipboard',
						actionType: 'paste',
						content,
						handlerId: this.registerHandler(p.onPaste)
					};
				}
				case 'Action.Push': {
					const targetEl = p.target;
					return {
						...base,
						title: base.title || 'Open',
						icon: base.icon ?? 'ArrowRight',
						actionType: 'callback',
						handlerId: this.registerHandler(() => {
							if (typeof p.onPush === 'function') p.onPush();
							if (targetEl) this.pushElement(targetEl);
						})
					};
				}
				case 'Action.SubmitForm': {
					const submit = p.onSubmit;
					return {
						...base,
						title: base.title || 'Submit',
						icon: base.icon ?? 'CheckCircle',
						actionType: 'submitForm',
						handlerId: this.registerHandler(async (values) => {
							const submitted =
								values && typeof values === 'object' && !Array.isArray(values) ? values : {};
							if (!(await this._validateForm(submitted))) return;
							if (typeof submit === 'function') await submit(submitted);
						})
					};
				}
				case 'Action.ToggleQuickLook':
					return {
						...base,
						title: base.title || 'Quick Look',
						icon: base.icon ?? 'Eye',
						actionType: 'toggleQuickLook',
						target: String(p.path ?? p.target ?? p.url ?? ''),
						handlerId: this.registerHandler(p.onAction ?? p.onToggle)
					};
				case 'Action.Trash':
					return {
						...base,
						title: base.title || 'Move to Trash',
						icon: base.icon ?? 'Trash',
						style: 'destructive',
						actionType: 'callback',
						handlerId: this.registerHandler(async () => {
							await trash(p.paths ?? p.path);
							if (typeof p.onTrash === 'function') p.onTrash(p.paths ?? p.path);
						})
					};
				case 'Action.OpenWith':
					return {
						...base,
						title: base.title || 'Open With…',
						icon: base.icon ?? 'ArrowNe',
						actionType: 'open',
						target: String(p.path ?? p.target ?? p.url ?? ''),
						handlerId: this.registerHandler(p.onOpen)
					};
				case 'Action.CreateQuicklink':
					return {
						...base,
						title: base.title || 'Create Quicklink',
						icon: base.icon ?? 'Link',
						actionType: 'callback',
						handlerId: this.registerHandler(() => {
							const ql = p.quicklink && typeof p.quicklink === 'object' ? { ...p.quicklink } : {};
							if (ql.application && typeof ql.application === 'object') {
								ql.application = ql.application.name ?? ql.application.bundleId ?? ql.application.path;
							}
							sendMsg({ type: 'createQuicklink', quicklink: ql });
						})
					};
				default:
					return {
						...base,
						title: base.title || 'Run Action',
						actionType: 'callback',
						handlerId: this.registerHandler(p.onAction)
					};
			}
		}

		return null;
	}

	_serializeActionPanel(node) {
		if (!node || node._tag !== 'ActionPanel') return undefined;
		const items = node.children
			.map((c, i) => this._serializeActionEntry(c, i))
			.filter(Boolean);
		if (items.length === 0) return undefined;
		return { title: node.props?.title, items };
	}

	_serializeMetadata(node) {
		if (!node) return undefined;
		const nodes = [];
		const pushMetadataNode = (entry) => {
			if (!entry || typeof entry !== 'object') return;
			if (entry._tag === 'Metadata') {
				for (const child of entry.children ?? []) nodes.push(child);
			} else if (typeof entry._tag === 'string' && entry._tag.startsWith('Metadata.')) {
				nodes.push(entry);
			} else if (Array.isArray(entry)) {
				for (const item of entry) pushMetadataNode(item);
			}
		};
		if (Array.isArray(node)) {
			for (const entry of node) pushMetadataNode(entry);
		} else {
			pushMetadataNode(node);
		}
		if (nodes.length === 0) return undefined;
		const out = [];
		for (const child of nodes) {
			if (!child?._tag) continue;
			const p = child.props ?? {};
			if (child._tag === 'Metadata.Separator') {
				out.push({ kind: 'separator' });
			} else if (child._tag === 'Metadata.Label') {
				const rawText = p.text;
				const normalizedText =
					rawText && typeof rawText === 'object'
						? { value: String(rawText.value ?? ''), color: rawText.color }
						: rawText === undefined || rawText === null
							? undefined
							: String(rawText);
				out.push({
					kind: 'label',
					title: String(p.title ?? ''),
					text: normalizedText,
					icon: normalizeIcon(p.icon)
				});
			} else if (child._tag === 'Metadata.Link') {
				out.push({
					kind: 'link',
					title: String(p.title ?? ''),
					text: String(p.text ?? p.target ?? ''),
					target: String(p.target ?? '')
				});
			} else if (child._tag === 'Metadata.TagList') {
				const tags = (child.children ?? [])
					.filter((t) => t?._tag === 'Metadata.TagList.Item')
					.map((t) => ({
						text: String(t.props?.text ?? ''),
						color: t.props?.color,
						icon: normalizeIcon(t.props?.icon),
						handlerId: this.registerHandler(t.props?.onAction)
					}));
				out.push({ kind: 'tagList', title: String(p.title ?? ''), tags });
			}
		}
		return out;
	}

	_serializeDropdown(node) {
		if (!node || node._tag !== 'Dropdown') return undefined;
		const p = node.props ?? {};
		const items = [];
		const flattenItems = (list) => {
			for (const c of list ?? []) {
				if (!c?._tag) continue;
				if (c._tag === 'Dropdown.Item') {
					items.push({
						title: String(c.props?.title ?? ''),
						value: String(c.props?.value ?? c.props?.title ?? ''),
						icon: normalizeIcon(c.props?.icon),
						keywords: c.props?.keywords
					});
				} else if (c._tag === 'Dropdown.Section') {
					items.push({
						title: c.props?.title,
						items: (c.children ?? [])
							.filter((sc) => sc?._tag === 'Dropdown.Item')
							.map((sc) => ({
								title: String(sc.props?.title ?? ''),
								value: String(sc.props?.value ?? sc.props?.title ?? ''),
								icon: normalizeIcon(sc.props?.icon),
								keywords: sc.props?.keywords
							}))
					});
				}
			}
		};
		flattenItems(node.children);
		const firstOptionValue = (() => {
			for (const item of items) {
				if ('items' in item && Array.isArray(item.items)) {
					if (item.items[0]?.value !== undefined) return item.items[0].value;
				} else if (item.value !== undefined) {
					return item.value;
				}
			}
			return undefined;
		})();
		const session = activeSession;
		const storageKey =
			p.storeValue && session
				? `dropdown:${session.commandName ?? ''}:${String(p.id ?? p.tooltip ?? 'default')}`
				: '';
		let storedValue;
		if (storageKey) {
			storedValue = readStorageValue(session.extName, storageKey);
			if (storedValue !== undefined) storedValue = String(storedValue);
		}
		const currentValue =
			storedValue !== undefined
				? storedValue
				: p.value !== undefined
					? String(p.value)
					: p.defaultValue !== undefined
						? String(p.defaultValue)
						: firstOptionValue;
		if (
			storageKey &&
			storedValue !== undefined &&
			typeof p.onChange === 'function' &&
			session &&
			!session.storedDropdownSynced.has(storageKey)
		) {
			session.storedDropdownSynced.add(storageKey);
			const renderedValue = p.value !== undefined ? String(p.value) : p.defaultValue !== undefined ? String(p.defaultValue) : '';
			if (renderedValue !== storedValue) {
				session.pendingStoredDropdownSync.push(() => p.onChange(storedValue));
			}
		}
		const onChange = p.onChange;
		const handlerId = this.registerHandler(async (value) => {
			const next = String(value ?? '');
			if (storageKey && session) writeStorageValue(session.extName, storageKey, next);
			if (typeof onChange === 'function') return onChange(next);
			return undefined;
		});
		return {
			id: p.id,
			tooltip: p.tooltip,
			placeholder: p.placeholder,
			value: currentValue,
			defaultValue: p.defaultValue,
			storeValue: Boolean(p.storeValue),
			isLoading: Boolean(p.isLoading),
			items,
			handlerId
		};
	}

	_serializeListItem(node, idx) {
		const p = node.props ?? {};
		const detailNode = p.detail;
		const detail =
			detailNode && detailNode._tag === 'List.Item.Detail'
				? {
						isLoading: Boolean(detailNode.props?.isLoading),
						markdown: detailNode.props?.markdown,
						metadata: this._serializeMetadata(detailNode.props?.metadata)
					}
				: undefined;
		return {
			id: String(p.id ?? `item-${idx}-${p.title ?? ''}`),
			title: typeof p.title === 'object' ? String(p.title?.value ?? '') : String(p.title ?? ''),
			subtitle:
				typeof p.subtitle === 'object' ? String(p.subtitle?.value ?? '') : p.subtitle ? String(p.subtitle) : undefined,
			subtitleColor:
				p.subtitle && typeof p.subtitle === 'object' ? p.subtitle.color : undefined,
			icon: normalizeIcon(p.icon),
			keywords: Array.isArray(p.keywords) ? p.keywords.map(String) : undefined,
			accessories: Array.isArray(p.accessories)
				? p.accessories.map((a) => ({
						text: normalizeAccessoryValue(a?.text),
						tag: normalizeAccessoryValue(a?.tag),
						date: a?.date instanceof Date ? a.date.toISOString() : a?.date,
						icon: normalizeIcon(a?.icon),
						tooltip: a?.tooltip
					}))
				: undefined,
			detail,
			actions: this._serializeActionPanel(p.actions)
		};
	}

	_serializeGridItem(node, idx) {
		const p = node.props ?? {};
		let content = p.content;
		if (typeof content === 'string') {
			content = normalizeIcon(content);
		} else if (content && typeof content === 'object') {
			if (content.value !== undefined) {
				content = { value: normalizeIcon(content.value), tooltip: content.tooltip };
			} else if (content.source !== undefined) {
				content = normalizeIcon(content);
			}
		}
		return {
			id: String(p.id ?? `gitem-${idx}-${p.title ?? ''}`),
			title: p.title ? String(p.title) : undefined,
			subtitle: p.subtitle ? String(p.subtitle) : undefined,
			content,
			keywords: Array.isArray(p.keywords) ? p.keywords.map(String) : undefined,
			accessory: p.accessory
				? { icon: normalizeIcon(p.accessory.icon), tooltip: p.accessory.tooltip }
				: undefined,
			actions: this._serializeActionPanel(p.actions)
		};
	}

	_serializeRootView(root) {
		if (!root || typeof root !== 'object' || !root._tag) {
			return {
				type: 'detail',
				navigationTitle: this.commandName,
				markdown: root ? String(root) : ''
			};
		}
		const p = root.props ?? {};
		if (root._tag !== 'Form') {
			this.formValidators = new Map();
			this.formErrors = new Map();
		}

		if (root._tag === 'List') {
			const sections = [];
			let looseItems = [];
			let emptyView = undefined;
			let itemIdx = 0;

			const flushLoose = () => {
				if (looseItems.length > 0) {
					sections.push({ id: `sec-${sections.length}`, items: looseItems });
					looseItems = [];
				}
			};

			for (const child of root.children) {
				if (!child?._tag) continue;
				if (child._tag === 'EmptyView') {
					emptyView = {
						title: child.props?.title,
						description: child.props?.description,
						icon: normalizeIcon(child.props?.icon),
						actions: this._serializeActionPanel(child.props?.actions)
					};
				} else if (child._tag === 'List.Section') {
					flushLoose();
					const items = child.children
						.filter((c) => c?._tag === 'List.Item')
						.map((c) => this._serializeListItem(c, itemIdx++));
					sections.push({
						id: `sec-${sections.length}-${child.props?.title ?? ''}`,
						title: child.props?.title,
						subtitle: child.props?.subtitle,
						items
					});
				} else if (child._tag === 'List.Item') {
					looseItems.push(this._serializeListItem(child, itemIdx++));
				}
			}
			flushLoose();

			return {
				type: 'list',
				navigationTitle: p.navigationTitle,
				searchBarPlaceholder: p.searchBarPlaceholder,
				searchText: p.searchText,
				filtering: p.filtering !== undefined ? p.filtering : p.onSearchTextChange ? false : true,
				isLoading: Boolean(p.isLoading),
				isShowingDetail: Boolean(p.isShowingDetail),
				throttle: Boolean(p.throttle),
				selectedItemId: p.selectedItemId,
				searchBarAccessory: this._serializeDropdown(p.searchBarAccessory),
				emptyView,
				sections,
				actions: this._serializeActionPanel(p.actions),
				onSearchTextChangeHandlerId: this.registerHandler(p.onSearchTextChange),
				onSelectionChangeHandlerId: this.registerHandler(p.onSelectionChange),
				pagination: p.pagination
					? {
							hasMore: Boolean(p.pagination.hasMore),
							pageSize: p.pagination.pageSize,
							onLoadMoreHandlerId: this.registerHandler(p.pagination.onLoadMore)
						}
					: undefined
			};
		}

		if (root._tag === 'Grid') {
			const sections = [];
			let looseItems = [];
			let emptyView = undefined;
			let itemIdx = 0;

			const flushLoose = () => {
				if (looseItems.length > 0) {
					sections.push({ id: `gsec-${sections.length}`, items: looseItems });
					looseItems = [];
				}
			};

			for (const child of root.children) {
				if (!child?._tag) continue;
				if (child._tag === 'EmptyView') {
					emptyView = {
						title: child.props?.title,
						description: child.props?.description,
						icon: normalizeIcon(child.props?.icon),
						actions: this._serializeActionPanel(child.props?.actions)
					};
				} else if (child._tag === 'Grid.Section') {
					flushLoose();
					const items = child.children
						.filter((c) => c?._tag === 'Grid.Item')
						.map((c) => this._serializeGridItem(c, itemIdx++));
					sections.push({
						id: `gsec-${sections.length}-${child.props?.title ?? ''}`,
						title: child.props?.title,
						subtitle: child.props?.subtitle,
						columns: child.props?.columns,
						aspectRatio: child.props?.aspectRatio,
						fit: child.props?.fit,
						inset: child.props?.inset,
						items
					});
				} else if (child._tag === 'Grid.Item') {
					looseItems.push(this._serializeGridItem(child, itemIdx++));
				}
			}
			flushLoose();

			return {
				type: 'grid',
				navigationTitle: p.navigationTitle,
				searchBarPlaceholder: p.searchBarPlaceholder,
				searchText: p.searchText,
				filtering: p.filtering !== undefined ? p.filtering : p.onSearchTextChange ? false : true,
				isLoading: Boolean(p.isLoading),
				columns: p.columns ?? 5,
				aspectRatio: p.aspectRatio ?? '1',
				fit: p.fit ?? 'contain',
				inset: p.inset ?? 'none',
				selectedItemId: p.selectedItemId,
				searchBarAccessory: this._serializeDropdown(p.searchBarAccessory),
				emptyView,
				sections,
				actions: this._serializeActionPanel(p.actions),
				onSearchTextChangeHandlerId: this.registerHandler(p.onSearchTextChange),
				onSelectionChangeHandlerId: this.registerHandler(p.onSelectionChange),
				pagination: p.pagination
					? {
							hasMore: Boolean(p.pagination.hasMore),
							pageSize: p.pagination.pageSize,
							onLoadMoreHandlerId: this.registerHandler(p.pagination.onLoadMore)
						}
					: undefined
			};
		}

		if (root._tag === 'Detail') {
			return {
				type: 'detail',
				navigationTitle: p.navigationTitle,
				isLoading: Boolean(p.isLoading),
				markdown: String(p.markdown ?? ''),
				metadata: this._serializeMetadata(p.metadata),
				actions: this._serializeActionPanel(p.actions)
			};
		}

		if (root._tag === 'Form') {
			const fields = [];
			const validators = new Map();
			const tagToKind = {
				'Form.TextField': 'textField',
				'Form.PasswordField': 'passwordField',
				'Form.TextArea': 'textArea',
				'Form.Checkbox': 'checkbox',
				'Form.Dropdown': 'dropdown',
				'Form.TagPicker': 'tagPicker',
				'Form.DatePicker': 'datePicker',
				'Form.FilePicker': 'filePicker',
				'Form.LinkAccessory': 'linkAccessory',
				'Form.Separator': 'separator',
				'Form.Description': 'description'
			};
			for (let i = 0; i < root.children.length; i++) {
				const c = root.children[i];
				if (!c?._tag || !(c._tag in tagToKind)) continue;
				const cp = c.props ?? {};
				const fieldId = String(cp.id ?? `field-${i}`);
				if (typeof cp.validate === 'function') validators.set(fieldId, cp.validate);
				const options =
					c._tag === 'Form.Dropdown' || c._tag === 'Form.TagPicker'
						? c.children
								.flatMap((opt) => (opt?._tag === 'Dropdown.Section' ? opt.children : [opt]))
								.filter((opt) => opt?._tag === 'Dropdown.Item')
								.map((opt) => ({
									title: String(opt.props?.title ?? ''),
									value: String(opt.props?.value ?? ''),
									icon: normalizeIcon(opt.props?.icon)
								}))
						: undefined;
				const originalOnChange = cp.onChange;
				let onChangeHandlerId;
				if (typeof originalOnChange === 'function') {
					onChangeHandlerId = this.registerHandler((val) => {
						if (this.formErrors.delete(fieldId)) this.scheduleRender();
						return originalOnChange(val);
					});
				} else if (this.formErrors.has(fieldId)) {
					onChangeHandlerId = this.registerHandler(() => {
						if (this.formErrors.delete(fieldId)) this.scheduleRender();
					});
				}
				const accessory =
					extractLinkAccessory(cp.accessory) ??
					extractLinkAccessory(c.children);
				fields.push({
					kind: tagToKind[c._tag],
					id: fieldId,
					title: cp.title,
					label: cp.label,
					text: cp.text,
					placeholder: cp.placeholder,
					info: cp.info,
					error: cp.error ?? this.formErrors.get(fieldId),
					value: cp.value,
					defaultValue: cp.defaultValue,
					required: Boolean(cp.required),
					autoFocus: Boolean(cp.autoFocus),
					badge: cp.badge !== undefined && cp.badge !== null ? String(cp.badge) : undefined,
					badgeTone: cp.badgeTone,
					accessory,
					target: cp.target !== undefined ? String(cp.target) : cp.url !== undefined ? String(cp.url) : undefined,
					options,
					allowMultipleSelection: cp.allowMultipleSelection,
					canChooseDirectories: cp.canChooseDirectories,
					canChooseFiles: cp.canChooseFiles,
					onChangeHandlerId,
					onBlurHandlerId: this.registerHandler(cp.onBlur)
				});
			}
			this.formValidators = validators;
			for (const fieldId of [...this.formErrors.keys()]) {
				if (!validators.has(fieldId)) this.formErrors.delete(fieldId);
			}
			return {
				type: 'form',
				id: p.id,
				navigationTitle: p.navigationTitle,
				isLoading: Boolean(p.isLoading),
				enableDrafts: Boolean(p.enableDrafts),
				fields,
				actions: this._serializeActionPanel(p.actions)
			};
		}

		return {
			type: 'detail',
			navigationTitle: this.commandName,
			markdown: `Unsupported view type: ${root._tag}`
		};
	}

	renderNow() {
		if (this.disposed || this.navStack.length === 0) return;
		const frame = this.navStack[this.navStack.length - 1];
		const prevSession = activeSession;
		activeSession = this;
		this.handlers.clear();
		this.nextHandlerId = 1;
		this.pendingEffects = [];

		const visited = new Set();
		let view;
		try {
			const reconciled = this._reconcileNode(frame.element, 'root', frame, visited, new Map());
			// Cleanup unmounted component instances
			for (const [key, inst] of frame.instances.entries()) {
				if (!visited.has(key)) {
					for (const h of inst.hooks) {
						if (typeof h?.cleanup === 'function') {
							try {
								h.cleanup();
							} catch {
								// ignore
							}
						}
					}
					frame.instances.delete(key);
				}
			}
			const rootNode = Array.isArray(reconciled) ? reconciled.find((n) => n && n._tag) : reconciled;
			view = this._serializeRootView(rootNode);
		} catch (err) {
			view = {
				type: 'detail',
				navigationTitle: `${this.extName} — Error`,
				markdown: `## Extension Error\n\n\`\`\`\n${err?.stack ?? String(err)}\n\`\`\``
			};
		}

		sendMsg({
			type: 'render',
			sessionId: this.id,
			depth: this.navStack.length,
			view: encodeRenderPayloadStrings(view)
		});

		const effectsToRun = this.pendingEffects;
		this.pendingEffects = [];
		for (const slot of effectsToRun) {
			if (!slot.pending) continue;
			slot.pending = false;
			if (typeof slot.cleanup === 'function') {
				try {
					slot.cleanup();
				} catch {
					// ignore
				}
				slot.cleanup = null;
			}
			try {
				const ret = slot.effect();
				if (typeof ret === 'function') slot.cleanup = ret;
			} catch (err) {
				process.stderr.write(`[extension-host] effect error: ${err?.stack ?? err}\n`);
			}
		}

		const storedSyncs = this.pendingStoredDropdownSync;
		this.pendingStoredDropdownSync = [];
		for (const sync of storedSyncs) {
			queueMicrotask(() => {
				try {
					const result = sync();
					if (result && typeof result.catch === 'function') result.catch(() => {});
				} catch (err) {
					process.stderr.write(`[extension-host] stored dropdown sync error: ${err?.stack ?? err}\n`);
				}
			});
		}

		// Keep activeSession set to this session if prevSession was null so async callbacks
		// (fetch/Promise/setTimeout) still resolve environment & preferences cleanly.
		if (prevSession) activeSession = prevSession;
	}

	async invokeHandler(handlerId, args = []) {
		const fn = this.handlers.get(handlerId) ?? this.persistentHandlers.get(handlerId);
		if (!fn) return;
		const prevSession = activeSession;
		activeSession = this;
		try {
			await fn(...args);
		} catch (err) {
			sendMsg({
				type: 'toast',
				toast: {
					id: `err-${Date.now()}`,
					style: 'failure',
					title: 'Action failed',
					message: err instanceof Error ? err.message : String(err)
				}
			});
		} finally {
			if (prevSession) activeSession = prevSession;
		}
	}
}

// =============================================================================
// Session Manager & Command Dispatcher
// =============================================================================

const sessions = new Map();

async function handleRun(msg) {
	const session = new ExtensionSession(msg);
	sessions.set(session.id, session);
	activeSession = session;

	try {
		const extRequire = Module.createRequire(path.join(msg.extensionDir, 'package.json'));
		// Clear cache entry so re-running picks up fresh module state
		const resolvedPath = extRequire.resolve(msg.commandFile);
		extensionModuleCache.delete(path.resolve(resolvedPath));
		const mod = loadExtensionFile(resolvedPath, msg.extensionDir);
		const entry = mod?.default ?? mod;

		if (typeof entry !== 'function') {
			throw new Error(`Command "${msg.commandName}" did not export a default function.`);
		}

		const launchProps = {
			arguments: msg.arguments ?? {},
			launchType: msg.launchType ?? LaunchType.UserInitiated,
			fallbackText: msg.fallbackText,
			launchContext: msg.launchContext
		};

		if (msg.mode === 'no-view') {
			await entry(launchProps);
			sendMsg({ type: 'done', sessionId: session.id });
			session.dispose();
			sessions.delete(session.id);
			return;
		}

		session.pushElement(createElement(entry, launchProps));
	} catch (err) {
		sendMsg({
			type: 'render',
			sessionId: session.id,
			depth: 1,
			view: {
				type: 'detail',
				navigationTitle: `${msg.extensionName} — Load Error`,
				markdown: `## Failed to load command \`${msg.commandName}\`\n\n\`\`\`\n${err?.stack ?? String(err)}\n\`\`\``
			}
		});
		sendMsg({ type: 'done', sessionId: session.id, error: err?.message ?? String(err) });
	}
}

function handleHostMessage(msg) {
	if (!msg || typeof msg !== 'object') return false;

	if (msg.type === 'rpcReply') {
		const pending = pendingRpc.get(msg.id);
		if (pending) {
			pendingRpc.delete(msg.id);
			if (msg.error) pending.reject(new Error(msg.error));
			else pending.resolve(msg.result);
		}
		return true;
	}

	if (msg.type === 'run') {
		void handleRun(msg);
		return true;
	}

	if (msg.type === 'event') {
		const s = sessions.get(msg.sessionId);
		if (s) void s.invokeHandler(msg.handlerId, msg.args ?? []);
		return true;
	}

	if (msg.type === 'pop') {
		const s = sessions.get(msg.sessionId);
		if (s) s.popElement();
		return true;
	}

	if (msg.type === 'stop') {
		const s = sessions.get(msg.sessionId);
		if (s) {
			s.dispose();
			sessions.delete(msg.sessionId);
		}
		return true;
	}

	if (msg.type === 'shutdown') {
		for (const s of sessions.values()) s.dispose();
		sessions.clear();
		pendingRpc.clear();
		extensionModuleCache.clear();
		return true;
	}

	return false;
}

function disposeExtensionHost() {
	for (const s of sessions.values()) {
		try {
			s.dispose();
		} catch {
			// ignore teardown errors
		}
	}
	sessions.clear();
	pendingRpc.clear();
	extensionModuleCache.clear();
}

/**
 * Attaches the extension host as an in-process service (used by the `sauce-core`
 * worker daemon) without spawning a separate Node child process or reading stdin.
 */
export function attachExtensionHost(options = {}) {
	if (typeof options.send === 'function') {
		transportSend = options.send;
	}
	return {
		handleMessage(msg) {
			return handleHostMessage(msg);
		},
		dispose() {
			disposeExtensionHost();
		}
	};
}

async function runCli() {
	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on('line', (line) => {
		const trimmed = line.trim();
		if (!trimmed) return;
		let msg;
		try {
			msg = JSON.parse(trimmed);
		} catch {
			return;
		}
		const wasShutdown = msg?.type === 'shutdown';
		handleHostMessage(msg);
		if (wasShutdown) process.exit(0);
	});
	sendMsg({
		type: 'ready',
		nodeVersion: process.version,
		bunVersion: process.versions?.bun
	});
}

const isCliEntry = (() => {
	try {
		const argv1 = process.argv[1];
		return Boolean(argv1) && path.resolve(argv1) === fileURLToPath(import.meta.url);
	} catch {
		return false;
	}
})();

if (isCliEntry) {
	void runCli();
}
