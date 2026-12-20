const React = require('react');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const {
	Grid,
	Detail,
	Form,
	ActionPanel,
	Action,
	Icon,
	Toast,
	showToast,
	confirmAlert,
	useNavigation
} = require('@vicinae/api');

const execFileAsync = promisify(execFile);
const EXT_DIR = path.join(os.homedir(), '.local', 'share', 'vicinae', 'extensions');
const SHELL_EXT_DIR = path.join(os.homedir(), '.config', 'shell', 'launcher', 'extensions');
const LAUNCHER_DIR = path.join(os.homedir(), '.config', 'shell', 'launcher');
const DISABLED_FILE = path.join(LAUNCHER_DIR, 'extensions-disabled.json');
const PREFERENCES_FILE = path.join(LAUNCHER_DIR, 'preferences.json');
const VICINAE_SETTINGS_FILE = path.join(os.homedir(), '.config', 'vicinae', 'settings.json');
const META_FILE = path.join(EXT_DIR, '.sauce-store-meta.json');

function readJson(filePath, fallback) {
	try {
		if (!fs.existsSync(filePath)) return fallback;
		return JSON.parse(fs.readFileSync(filePath, 'utf8'));
	} catch {
		return fallback;
	}
}

function stripJsonComments(raw) {
	let out = '';
	let inStr = false;
	let escaped = false;
	let i = 0;
	while (i < raw.length) {
		const ch = raw[i];
		const next = raw[i + 1];
		if (inStr) {
			out += ch;
			if (escaped) escaped = false;
			else if (ch === '\\') escaped = true;
			else if (ch === '"') inStr = false;
			i++;
			continue;
		}
		if (ch === '"') {
			inStr = true;
			out += ch;
			i++;
			continue;
		}
		if (ch === '/' && next === '/') {
			i += 2;
			while (i < raw.length && raw[i] !== '\n') i++;
			continue;
		}
		if (ch === '/' && next === '*') {
			i += 2;
			while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
			i += 2;
			continue;
		}
		out += ch;
		i++;
	}
	return out.replace(/,\s*([}\]])/g, '$1');
}

function readJsonc(filePath, fallback) {
	try {
		if (!fs.existsSync(filePath)) return fallback;
		return JSON.parse(stripJsonComments(fs.readFileSync(filePath, 'utf8')));
	} catch {
		return fallback;
	}
}

function writeJson(filePath, value) {
	try {
		fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
		fs.writeFileSync(filePath, JSON.stringify(value, null, 2));
	} catch {
		// best effort
	}
}

function readStoreMeta() {
	return readJson(META_FILE, {});
}

function writeStoreMeta(meta) {
	writeJson(META_FILE, meta);
}

function readDisabledState() {
	return readJson(DISABLED_FILE, {});
}

function writeDisabledState(state) {
	writeJson(DISABLED_FILE, state);
}

function normalizeCategories(raw) {
	if (!Array.isArray(raw)) return [];
	return raw
		.map((c) => (typeof c === 'string' ? c : c?.name || c?.title || c?.id || ''))
		.map((s) => String(s).trim())
		.filter(Boolean);
}

function extensionIdFor(pkg, dirName) {
	const author = typeof pkg?.author === 'string' ? pkg.author.trim() : '';
	return author ? `@${author}/${dirName}` : dirName;
}

function preferenceCandidateKeys(pkg, dirName) {
	const author = typeof pkg?.author === 'string' ? pkg.author.trim() : '';
	const name = String(pkg?.name || dirName);
	const id = author ? `@${author}/${dirName}` : dirName;
	return [
		author ? `@${author}/${dirName}` : '',
		author ? `@${author}/${name}` : '',
		id,
		dirName,
		name
	].filter((key, idx, all) => Boolean(key) && all.indexOf(key) === idx);
}

const KNOWN_PREF_TYPES = new Set([
	'textfield',
	'password',
	'checkbox',
	'dropdown',
	'appPicker',
	'file',
	'directory'
]);
const SHELL_ENTRYPOINTS_KEY = '$entrypoints';

function getPreferenceDefs(pkg) {
	const defs = [];
	const seenFieldIds = new Set();
	let seq = 0;
	const add = (def, scope, group) => {
		if (!def || typeof def !== 'object' || !def.name) return;
		const name = String(def.name);
		const commandName = scope || '';
		const fieldId = commandName ? `cmd:${commandName}:${name}` : name;
		if (seenFieldIds.has(fieldId)) return;
		seenFieldIds.add(fieldId);
		defs.push({
			...def,
			name,
			type: String(def.type || 'textfield').toLowerCase(),
			__scope: commandName,
			__group: group || '',
			__fieldId: fieldId,
			__index: seq++
		});
	};
	for (const def of Array.isArray(pkg?.preferences) ? pkg.preferences : []) add(def, '', '');
	for (const cmd of Array.isArray(pkg?.commands) ? pkg.commands : []) {
		const commandName = String(cmd?.name || '').trim();
		if (!commandName) continue;
		const label = String(cmd?.title || commandName);
		for (const def of Array.isArray(cmd?.preferences) ? cmd.preferences : []) {
			add(def, commandName, label);
		}
	}
	return defs;
}

function getPreferenceDefsForScope(pkg, commandName) {
	if (!commandName) return Array.isArray(pkg?.preferences) ? pkg.preferences : [];
	const cmd = (Array.isArray(pkg?.commands) ? pkg.commands : []).find(
		(c) => String(c?.name || '') === commandName
	);
	return Array.isArray(cmd?.preferences) ? cmd.preferences : [];
}

function manifestDefaultValue(def) {
	if (def?.default !== undefined) return def.default;
	if (String(def?.type || '').toLowerCase() === 'checkbox') return false;
	if (String(def?.type || '').toLowerCase() === 'dropdown') {
		const options = Array.isArray(def?.data) ? def.data : [];
		return options[0]?.value ?? '';
	}
	return '';
}

function resolvePreferenceScope(pkg, dirName, commandName) {
	const values = {};
	const sources = {};
	const setValue = (name, value, source) => {
		values[name] = value;
		sources[name] = source;
	};
	for (const def of getPreferenceDefsForScope(pkg, '')) {
		if (!def?.name) continue;
		setValue(
			String(def.name),
			manifestDefaultValue(def),
			def.default !== undefined ? 'Manifest default' : 'Default'
		);
	}
	if (commandName) {
		for (const def of getPreferenceDefsForScope(pkg, commandName)) {
			if (!def?.name) continue;
			setValue(
				String(def.name),
				manifestDefaultValue(def),
				def.default !== undefined ? 'Manifest default' : 'Default'
			);
		}
	}
	const settings = readJsonc(VICINAE_SETTINGS_FILE, {});
	const providers =
		settings && typeof settings.providers === 'object' && settings.providers
			? settings.providers
			: {};
	const keys = preferenceCandidateKeys(pkg, dirName);
	for (const key of keys) {
		const provider = providers[key];
		if (!provider || typeof provider !== 'object') continue;
		if (provider.preferences && typeof provider.preferences === 'object') {
			for (const [name, value] of Object.entries(provider.preferences)) {
				setValue(name, value, 'Vicinae setting');
			}
		}
		if (commandName) {
			const entrypointPrefs = provider.entrypoints?.[commandName]?.preferences;
			if (entrypointPrefs && typeof entrypointPrefs === 'object') {
				for (const [name, value] of Object.entries(entrypointPrefs)) {
					setValue(name, value, 'Vicinae setting');
				}
			}
		}
	}
	const overrides = readJson(PREFERENCES_FILE, {});
	for (const key of keys) {
		const entry = overrides[key];
		if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
		for (const [name, value] of Object.entries(entry)) {
			if (name === SHELL_ENTRYPOINTS_KEY) continue;
			setValue(name, value, 'Sauce override');
		}
		if (commandName) {
			const entrypointOverrides = entry[SHELL_ENTRYPOINTS_KEY]?.[commandName];
			if (
				entrypointOverrides &&
				typeof entrypointOverrides === 'object' &&
				!Array.isArray(entrypointOverrides)
			) {
				for (const [name, value] of Object.entries(entrypointOverrides)) {
					setValue(name, value, 'Sauce override');
				}
			}
		}
	}
	return { values, sources };
}

function resolvePreferenceFieldValues(pkg, dirName) {
	const extensionScope = resolvePreferenceScope(pkg, dirName, '');
	const commandScopes = new Map();
	for (const cmd of Array.isArray(pkg?.commands) ? pkg.commands : []) {
		const commandName = String(cmd?.name || '').trim();
		if (!commandName) continue;
		if (getPreferenceDefsForScope(pkg, commandName).length > 0) {
			commandScopes.set(commandName, resolvePreferenceScope(pkg, dirName, commandName));
		}
	}
	const fields = {};
	for (const def of getPreferenceDefs(pkg)) {
		const scope = def.__scope ? commandScopes.get(def.__scope) : extensionScope;
		fields[def.__fieldId] = {
			value: scope?.values?.[def.name],
			source: scope?.sources?.[def.name] || 'Default'
		};
	}
	return fields;
}

function saveExtensionPreferenceOverrides(ext, payload) {
	const pkg = ext.pkg || {};
	const dirName = ext.dirName || ext.localDirName || path.basename(ext.dirPath || '');
	const extensionValues =
		payload && typeof payload === 'object' && payload.extension && typeof payload.extension === 'object'
			? payload.extension
			: {};
	const commandValues =
		payload && typeof payload === 'object' && payload.commands && typeof payload.commands === 'object'
			? payload.commands
			: {};
	const keys = preferenceCandidateKeys(pkg, dirName);
	const canonicalKey = ext.id || dirName;
	const all = readJson(PREFERENCES_FILE, {});
	const existingKeys = keys.filter(
		(key) => all[key] && typeof all[key] === 'object' && !Array.isArray(all[key])
	);
	if (!existingKeys.includes(canonicalKey)) existingKeys.push(canonicalKey);
	for (const key of existingKeys) {
		const current =
			all[key] && typeof all[key] === 'object' && !Array.isArray(all[key]) ? { ...all[key] } : {};
		const entrypoints =
			current[SHELL_ENTRYPOINTS_KEY] &&
			typeof current[SHELL_ENTRYPOINTS_KEY] === 'object' &&
			!Array.isArray(current[SHELL_ENTRYPOINTS_KEY])
				? { ...current[SHELL_ENTRYPOINTS_KEY] }
				: {};
		for (const [name, value] of Object.entries(extensionValues)) {
			current[name] = value;
		}
		for (const [commandName, values] of Object.entries(commandValues)) {
			if (!values || typeof values !== 'object' || Array.isArray(values)) continue;
			const existingCommand =
				entrypoints[commandName] &&
				typeof entrypoints[commandName] === 'object' &&
				!Array.isArray(entrypoints[commandName])
					? entrypoints[commandName]
					: {};
			entrypoints[commandName] = { ...existingCommand, ...values };
		}
		if (Object.keys(entrypoints).length > 0) current[SHELL_ENTRYPOINTS_KEY] = entrypoints;
		else delete current[SHELL_ENTRYPOINTS_KEY];
		all[key] = current;
	}
	writeJson(PREFERENCES_FILE, all);
}

function resetExtensionPreferenceOverridesToDefaults(ext) {
	const pkg = ext.pkg || {};
	const extensionValues = {};
	const commandValues = {};
	for (const def of getPreferenceDefs(pkg)) {
		const value = manifestDefaultValue(def);
		if (def.__scope) {
			if (!commandValues[def.__scope]) commandValues[def.__scope] = {};
			commandValues[def.__scope][def.name] = value;
		} else {
			extensionValues[def.name] = value;
		}
	}
	saveExtensionPreferenceOverrides(ext, { extension: extensionValues, commands: commandValues });
}

function normalizeSubmittedPreference(def, raw, fallback) {
	let value = raw === undefined ? fallback : raw;
	if (def.type === 'checkbox') return Boolean(value);
	if (!KNOWN_PREF_TYPES.has(def.type)) {
		if (typeof value === 'string') {
			try {
				return JSON.parse(value);
			} catch {
				return value;
			}
		}
		return value;
	}
	if (value === undefined || value === null) return '';
	if (def.type === 'dropdown') return String(value);
	if (def.type === 'file' || def.type === 'directory') {
		if (Array.isArray(value)) return value.join(', ');
		return String(value);
	}
	return String(value);
}

function ExtensionPreferencesForm({ ext, onSaved }) {
	const pkg = ext.pkg || {};
	const dirName = ext.dirName || ext.localDirName || path.basename(ext.dirPath || '');
	const defs = React.useMemo(() => getPreferenceDefs(pkg), [pkg]);
	const resolved = React.useMemo(
		() => resolvePreferenceFieldValues(pkg, dirName),
		[pkg, dirName]
	);
	const [filter, setFilter] = React.useState('');
	const showFilter = defs.length > 6;
	const q = filter.trim().toLowerCase();
	const visibleDefs = React.useMemo(() => {
		if (!q) return defs;
		return defs.filter((def) => {
			const hay = `${def.title || ''} ${def.name} ${def.description || ''} ${def.__group || ''} ${def.type || ''}`.toLowerCase();
			return hay.includes(q);
		});
	}, [defs, q]);

	const children = [];
	if (showFilter) {
		children.push(
			React.createElement(Form.TextField, {
				key: '__filter',
				id: '__filter',
				title: 'Filter',
				placeholder: 'Filter preferences…',
				info: `${visibleDefs.length} of ${defs.length} preferences shown`,
				value: filter,
				onChange: (value) => setFilter(String(value || ''))
			})
		);
	}
	let lastGroup = '';
	for (const def of visibleDefs) {
		if (def.__group && def.__group !== lastGroup) {
			if (children.length > (showFilter ? 1 : 0)) {
				children.push(React.createElement(Form.Separator, { key: `sep:${def.__group}` }));
			}
			children.push(
				React.createElement(Form.Description, {
					key: `group:${def.__group}`,
					title: def.__group,
					text: 'Command preferences'
				})
			);
			lastGroup = def.__group;
		}
		const id = def.__fieldId;
		const title = String(def.title || def.name);
		const label = String(def.label || title);
		const source = resolved[id]?.source || 'Default';
		const info = def.description ? String(def.description) : undefined;
		const placeholder = String(
			def.placeholder || (def.type === 'file' || def.type === 'directory' ? '/path/...' : '')
		);
		const required = Boolean(def.required);
		const rawValue = resolved[id]?.value;
		const stringValue = rawValue === undefined || rawValue === null ? '' : String(rawValue);
		const badge = source;
		const badgeTone = source === 'Sauce override' ? 'accent' : source === 'Vicinae setting' ? 'warn' : 'default';
		const validate = (value) => {
			if (required && def.type !== 'checkbox') {
				const missing =
					value === undefined ||
					value === null ||
					(Array.isArray(value) ? value.length === 0 : String(value).trim() === '');
				if (missing) return `${title} is required`;
			}
			if (!KNOWN_PREF_TYPES.has(def.type) && typeof value === 'string') {
				try {
					JSON.parse(value);
				} catch (err) {
					return `Invalid JSON: ${err?.message || String(err)}`;
				}
			}
			return undefined;
		};
		const common = {
			key: id,
			id,
			title,
			info,
			badge,
			badgeTone,
			validate
		};
		if (def.type === 'checkbox') {
			const checked = rawValue === undefined ? Boolean(def.default) : Boolean(rawValue);
			children.push(
				React.createElement(Form.Checkbox, {
					...common,
					label,
					value: checked,
					defaultValue: Boolean(def.default)
				})
			);
		} else if (def.type === 'dropdown') {
			const options = Array.isArray(def.data) ? def.data : [];
			const fallback =
				def.default !== undefined ? String(def.default) : String(options[0]?.value ?? '');
			const current = stringValue || fallback;
			children.push(
				React.createElement(
					Form.Dropdown,
					{
						...common,
						value: current,
						defaultValue: def.default !== undefined ? String(def.default) : undefined
					},
					options.map((opt) =>
						React.createElement(Form.Dropdown.Item, {
							key: String(opt.value),
							title: String(opt.title || opt.value),
							value: String(opt.value)
						})
					)
				)
			);
		} else if (def.type === 'password') {
			children.push(
				React.createElement(Form.PasswordField, {
					...common,
					placeholder,
					value: stringValue
				})
			);
		} else if (!KNOWN_PREF_TYPES.has(def.type)) {
			const jsonValue = JSON.stringify(rawValue === undefined ? manifestDefaultValue(def) : rawValue, null, 2);
			children.push(
				React.createElement(Form.TextArea, {
					...common,
					info: `${info ? `${info} ` : ''}Unsupported preference type "${def.type}" — edit as JSON.`,
					placeholder: 'JSON value',
					value: jsonValue
				})
			);
		} else {
			children.push(
				React.createElement(Form.TextField, {
					...common,
					placeholder,
					value: stringValue
				})
			);
		}
	}
	if (visibleDefs.length === 0) {
		children.push(
			React.createElement(Form.Description, {
				key: 'no-matches',
				title: 'No matches',
				text: `No preferences match "${filter.trim()}".`
			})
		);
	}
	const actions = React.createElement(
		ActionPanel,
		null,
		React.createElement(Action.SubmitForm, {
			title: 'Save Preferences',
			icon: Icon.CheckCircle,
			onSubmit: async (submitted) => {
				const extensionValues = {};
				const commandValues = {};
				for (const def of defs) {
					const raw = submitted && Object.prototype.hasOwnProperty.call(submitted, def.__fieldId)
						? submitted[def.__fieldId]
						: resolved[def.__fieldId]?.value;
					const normalized = normalizeSubmittedPreference(def, raw, manifestDefaultValue(def));
					if (def.__scope) {
						if (!commandValues[def.__scope]) commandValues[def.__scope] = {};
						commandValues[def.__scope][def.name] = normalized;
					} else {
						extensionValues[def.name] = normalized;
					}
				}
				saveExtensionPreferenceOverrides(ext, {
					extension: extensionValues,
					commands: commandValues
				});
				await showToast({
					style: Toast.Style.Success,
					title: `Saved ${ext.title} preferences`
				});
				if (typeof onSaved === 'function') onSaved();
			}
		}),
		React.createElement(Action, {
			title: 'Reset to Defaults',
			icon: Icon.ArrowClockwise,
			onAction: async () => {
				resetExtensionPreferenceOverridesToDefaults(ext);
				await showToast({
					style: Toast.Style.Success,
					title: `Reset ${ext.title} to defaults`
				});
				if (typeof onSaved === 'function') onSaved();
			}
		})
	);
	return React.createElement(
		Form,
		{
			id: `prefs:${ext.id || dirName}`,
			navigationTitle: `${ext.title} Preferences`,
			actions
		},
		...children
	);
}

function buildPreferencesForm(ext, onSaved) {
	return React.createElement(ExtensionPreferencesForm, { ext, onSaved });
}
function listInstalledExtensions() {
	const out = [];
	const seenIds = new Set();
	const disabled = readDisabledState();
	const roots = [
		{ dir: SHELL_EXT_DIR, label: 'Shell' },
		{ dir: EXT_DIR, label: '' }
	];
	for (const root of roots) {
		if (!fs.existsSync(root.dir)) continue;
		let entries = [];
		try {
			entries = fs.readdirSync(root.dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const ent of entries) {
			if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
			const dirPath = path.join(root.dir, ent.name);
			const pkg = readJson(path.join(dirPath, 'package.json'), null);
			if (!pkg || !Array.isArray(pkg.commands)) continue;
			const id = extensionIdFor(pkg, ent.name);
			if (seenIds.has(id)) continue;
			seenIds.add(id);
			const schema = String(pkg.$schema || '');
			const source = root.label || (schema.includes('raycast.com') ? 'Raycast' : 'Vicinae');
			const iconRaw = typeof pkg.icon === 'string' ? pkg.icon : '';
			let icon = Icon.Plug;
			if (iconRaw && fs.existsSync(path.join(dirPath, 'assets', iconRaw))) {
				icon = path.join(dirPath, 'assets', iconRaw);
			} else if (iconRaw && fs.existsSync(path.join(dirPath, iconRaw))) {
				icon = path.join(dirPath, iconRaw);
			}
			out.push({
				key: `installed:${id}`,
				id,
				dirId: ent.name,
				dirName: ent.name,
				dirPath,
				pkg,
				title: String(pkg.title || pkg.name || ent.name),
				description: typeof pkg.description === 'string' ? pkg.description : '',
				author: typeof pkg.author === 'string' ? pkg.author : '',
				icon,
				source,
				disabled: Boolean(disabled[id] || disabled[ent.name]),
				commands: pkg.commands,
				categories: normalizeCategories(pkg.categories),
				downloads: 0,
				updatedAtMs: 0,
				sourceUrl: '',
				downloadUrl: '',
				installed: true,
				isLocal: true
			});
		}
	}
	return out.sort((a, b) => a.title.localeCompare(b.title));
}

function buildDetailView(ext) {
	const lines = [`# ${ext.title}`, '', ext.description || 'No description provided.'];
	if (ext.commands?.length) {
		lines.push('', '## Commands', '');
		for (const c of ext.commands) {
			lines.push(`- **${c.title || c.name}**${c.description ? ` — ${c.description}` : ''}`);
		}
	}
	const meta = [
		React.createElement(Detail.Metadata.Label, {
			title: 'Author',
			text: ext.author || 'Unknown'
		}),
		React.createElement(Detail.Metadata.Label, { title: 'Source', text: ext.source || 'Store' }),
		React.createElement(Detail.Metadata.Label, {
			title: 'Status',
			text: ext.installed ? (ext.disabled ? 'Installed · Disabled' : 'Installed') : 'Not Installed'
		})
	];
	if (ext.downloads > 0) {
		meta.push(
			React.createElement(Detail.Metadata.Label, {
				title: 'Downloads',
				text: Number(ext.downloads).toLocaleString()
			})
		);
	}
	if (ext.updatedAtMs > 0) {
		meta.push(
			React.createElement(Detail.Metadata.Label, {
				title: 'Updated',
				text: new Date(ext.updatedAtMs).toISOString().slice(0, 10)
			})
		);
	}
	if (ext.sourceUrl) {
		meta.push(
			React.createElement(Detail.Metadata.Link, {
				title: 'Source',
				text: 'Repository',
				target: ext.sourceUrl
			})
		);
	}
	return React.createElement(Detail, {
		navigationTitle: ext.title,
		markdown: lines.join('\n'),
		metadata: React.createElement(Detail.Metadata, null, meta.filter(Boolean))
	});
}

async function installArchive(dirId, downloadUrl, meta) {
	fs.mkdirSync(EXT_DIR, { recursive: true, mode: 0o700 });
	const tmpDir = fs.mkdtempSync(path.join(EXT_DIR, '.vici-store-'));
	const archive = path.join(tmpDir, 'pkg.archive');
	const extracted = path.join(tmpDir, 'out');
	fs.mkdirSync(extracted, { recursive: true });
	try {
		await execFileAsync('curl', ['-fsSL', '--max-time', '30', '-o', archive, downloadUrl]);
		try {
			await execFileAsync('unzip', ['-qo', archive, '-d', extracted]);
		} catch {
			await execFileAsync('tar', ['-xf', archive, '-C', extracted]);
		}
		let src = extracted;
		if (!fs.existsSync(path.join(extracted, 'package.json'))) {
			for (const ent of fs.readdirSync(extracted, { withFileTypes: true })) {
				if (ent.isDirectory() && fs.existsSync(path.join(extracted, ent.name, 'package.json'))) {
					src = path.join(extracted, ent.name);
					break;
				}
			}
		}
		if (!fs.existsSync(path.join(src, 'package.json'))) {
			throw new Error('Archive does not contain a valid extension package.json');
		}
		const target = path.join(EXT_DIR, dirId);
		fs.rmSync(target, { recursive: true, force: true });
		try {
			fs.renameSync(src, target);
		} catch (err) {
			if (err?.code !== 'EXDEV') throw err;
			fs.cpSync(src, target, { recursive: true });
			fs.rmSync(src, { recursive: true, force: true });
		}
		const allMeta = readStoreMeta();
		allMeta[dirId] = {
			installedAtMs: Date.now(),
			updatedAtMs: Number(meta?.updatedAtMs) || 0,
			source: meta?.source || ''
		};
		writeStoreMeta(allMeta);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
}

function uninstallExtension(dirId, dirPath) {
	fs.rmSync(dirPath || path.join(EXT_DIR, dirId), { recursive: true, force: true });
	const meta = readStoreMeta();
	if (dirId) delete meta[dirId];
	writeStoreMeta(meta);
}

function hasUpdate(dirId, updatedAtMs) {
	if (!updatedAtMs || !fs.existsSync(path.join(EXT_DIR, dirId))) return false;
	const meta = readStoreMeta()[dirId];
	if (meta?.updatedAtMs) return updatedAtMs > Number(meta.updatedAtMs) + 60_000;
	try {
		const st = fs.statSync(path.join(EXT_DIR, dirId));
		return updatedAtMs > st.mtimeMs + 60_000;
	} catch {
		return false;
	}
}

function normalizeRemote(source, raw) {
	return {
		key: `${source}:${raw.name}`,
		id: `${source}:${raw.name}`,
		dirId: `store.${source}.${raw.name}`,
		dirName: `store.${source}.${raw.name}`,
		dirPath: '',
		name: raw.name,
		title: raw.title || raw.name,
		description: raw.description || '',
		author: raw.author || '',
		downloads: Number(raw.downloads) || 0,
		updatedAtMs: Number(raw.updatedAtMs) || 0,
		icon: raw.icon || Icon.Plug,
		categories: raw.categories || [],
		commands: raw.commands || [],
		sourceUrl: raw.sourceUrl || '',
		downloadUrl: raw.downloadUrl || '',
		source: source === 'raycast' ? 'Raycast' : 'Vicinae',
		sourceKey: source,
		installed: false,
		updateAvailable: false,
		disabled: false,
		isLocal: false
	};
}

function normalizeRaycastList(json) {
	const rawList = Array.isArray(json?.data) ? json.data : [];
	return rawList.map((e) =>
		normalizeRemote('raycast', {
			name: e.name,
			title: e.title || e.name,
			description: e.description || '',
			author: e.author?.handle ? `@${e.author.handle}` : e.author?.name || '',
			downloads: Number(e.download_count) || 0,
			updatedAtMs: Number(e.updated_at) > 1e12 ? Number(e.updated_at) : Number(e.updated_at) * 1000,
			icon: e.icons?.dark || e.icons?.light || Icon.Plug,
			categories: normalizeCategories(e.categories),
			commands: Array.isArray(e.commands) ? e.commands : [],
			sourceUrl: e.source_url,
			downloadUrl: e.download_url
		})
	);
}

function normalizeVicinaeList(json) {
	const rawList = Array.isArray(json?.extensions) ? json.extensions : [];
	return rawList.map((e) =>
		normalizeRemote('vicinae', {
			name: e.name,
			title: e.title || e.name,
			description: e.description || '',
			author: e.author?.handle ? `@${e.author.handle}` : e.author?.name || e.author || '',
			downloads: Number(e.downloadCount) || 0,
			updatedAtMs: e.updatedAt ? Date.parse(e.updatedAt) || 0 : 0,
			icon: e.icons?.dark || e.icons?.light || Icon.Plug,
			categories: normalizeCategories(e.categories),
			commands: Array.isArray(e.commands) ? e.commands : [],
			sourceUrl: e.sourceUrl,
			downloadUrl: e.downloadUrl
		})
	);
}

async function fetchStore(source, query, signal) {
	const q = query.trim();
	const url =
		source === 'vicinae'
			? q
				? `https://api.vicinae.com/v1/store/search?q=${encodeURIComponent(q)}`
				: 'https://api.vicinae.com/v1/store/list?page=1&limit=40'
			: q
				? `https://backend.raycast.com/api/v1/store_listings/search?q=${encodeURIComponent(q)}`
				: 'https://backend.raycast.com/api/v1/store_listings?page=1&per_page=30';
	const res = await fetch(url, {
		headers: { Accept: 'application/json', 'User-Agent': 'vicinae/0.16.0' },
		...(signal ? { signal } : {})
	});
	if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText || ''}`.trim());
	const json = await res.json();
	return source === 'vicinae' ? normalizeVicinaeList(json) : normalizeRaycastList(json);
}

function matchesQuery(item, q) {
	if (!q) return true;
	const hay = `${item.title} ${item.description} ${item.author} ${item.name || ''} ${item.dirName || ''} ${(item.categories || []).join(' ')}`.toLowerCase();
	return hay.includes(q);
}

function matchesFilter(item, filter) {
	if (filter === 'installed') return item.installed;
	if (filter === 'updates') return item.updateAvailable;
	if (filter === 'raycast') return item.sourceKey === 'raycast' || item.source === 'Raycast';
	if (filter === 'vicinae') return item.sourceKey === 'vicinae' || item.source === 'Vicinae';
	if (filter.startsWith('cat:')) {
		const cat = filter.slice(4).toLowerCase();
		return (item.categories || []).some((c) => c.toLowerCase() === cat);
	}
	return true;
}

function mergeRemoteState(remoteItems, localByDirId) {
	const disabled = readDisabledState();
	return remoteItems.map((item) => {
		const local = localByDirId.get(item.dirId);
		const installed = Boolean(local) || fs.existsSync(path.join(EXT_DIR, item.dirId));
		return {
			...item,
			installed,
			disabled: Boolean(local?.disabled || disabled[item.id] || disabled[item.dirId]),
			updateAvailable: hasUpdate(item.dirId, item.updatedAtMs),
			dirPath: local?.dirPath || path.join(EXT_DIR, item.dirId),
			localId: local?.id || item.id,
			localDirName: local?.dirName || item.dirId
		};
	});
}

function makeExtensionManagerCommand() {
	return function ExtensionManagerCommand() {
		const navigation = useNavigation();
		const [query, setQuery] = React.useState('');
		const [filter, setFilter] = React.useState('all');
		const [raycast, setRaycast] = React.useState([]);
		const [vicinae, setVicinae] = React.useState([]);
		const [errors, setErrors] = React.useState({ raycast: '', vicinae: '' });
		const [loading, setLoading] = React.useState(true);
		const [installingIds, setInstallingIds] = React.useState([]);
		const [rev, setRev] = React.useState(0);
		const [localRev, setLocalRev] = React.useState(0);

		const local = React.useMemo(() => listInstalledExtensions(), [localRev, rev]);

		React.useEffect(() => {
			let cancelled = false;
			let controller = null;
			try {
				controller = new AbortController();
			} catch {
				controller = null;
			}
			setLoading(true);
			const q = query;
			Promise.all([
				fetchStore('raycast', q, controller?.signal).catch((err) => ({
					items: [],
					error: String(err?.message || err || 'Network error')
				})),
				fetchStore('vicinae', q, controller?.signal).catch((err) => ({
					items: [],
					error: String(err?.message || err || 'Network error')
				}))
			]).then(([rRes, vRes]) => {
				if (cancelled) return;
				const rItems = Array.isArray(rRes) ? rRes : rRes.items || [];
				const vItems = Array.isArray(vRes) ? vRes : vRes.items || [];
				setRaycast(rItems);
				setVicinae(vItems);
				setErrors({
					raycast: Array.isArray(rRes) ? '' : rRes.error || '',
					vicinae: Array.isArray(vRes) ? '' : vRes.error || ''
				});
				setLocalRev((r) => r + 1);
				setLoading(false);
			});
			return () => {
				cancelled = true;
				try {
					controller?.abort();
				} catch {
					// ignore
				}
			};
		}, [query, rev]);

		const localByDirId = React.useMemo(() => {
			const map = new Map();
			for (const item of local) {
				map.set(item.dirName, item);
				if (item.dirId) map.set(item.dirId, item);
			}
			return map;
		}, [local]);

		const remoteAll = React.useMemo(
			() => mergeRemoteState([...raycast, ...vicinae], localByDirId),
			[raycast, vicinae, localByDirId]
		);
		const remoteByDirId = React.useMemo(() => {
			const map = new Map();
			for (const item of remoteAll) map.set(item.dirId, item);
			return map;
		}, [remoteAll]);

		const installedItems = React.useMemo(() => {
			const disabled = readDisabledState();
			return local.map((item) => {
				const remote = remoteByDirId.get(item.dirName) || remoteByDirId.get(item.dirId);
				const merged = remote
					? {
							...remote,
							...item,
							description: item.description || remote.description,
							icon: item.icon && item.icon !== Icon.Plug ? item.icon : remote.icon,
							downloads: remote.downloads,
							updatedAtMs: remote.updatedAtMs,
							sourceUrl: remote.sourceUrl || item.sourceUrl,
							downloadUrl: remote.downloadUrl || item.downloadUrl,
							source: item.source === 'Shell' ? item.source : remote.source,
							sourceKey: remote.sourceKey,
							categories: item.categories?.length ? item.categories : remote.categories,
							installed: true,
							dirPath: item.dirPath,
							disabled: Boolean(disabled[item.id] || disabled[item.dirName] || disabled[item.dirId])
						}
					: item;
				return {
					...merged,
					installed: true,
					updateAvailable: remote ? hasUpdate(remote.dirId, remote.updatedAtMs) : false,
					dirPath: item.dirPath,
					dirName: item.dirName,
					dirId: item.dirName
				};
			});
		}, [local, remoteByDirId]);

		const categories = React.useMemo(() => {
			const set = new Set();
			for (const item of [...remoteAll, ...installedItems]) {
				for (const c of item.categories || []) if (c) set.add(c);
			}
			return [...set].sort((a, b) => a.localeCompare(b));
		}, [remoteAll, installedItems]);

		const filterOptions = React.useMemo(
			() => [
				{ title: 'All Sources', value: 'all' },
				{ title: 'Installed', value: 'installed' },
				{ title: 'Raycast Store', value: 'raycast' },
				{ title: 'Vicinae Store', value: 'vicinae' },
				{ title: 'Updates Available', value: 'updates' },
				{ title: 'Most Downloaded', value: 'popular' },
				{ title: 'Recently Updated', value: 'recent' },
				...categories.map((c) => ({ title: `Category: ${c}`, value: `cat:${c}` }))
			],
			[categories]
		);
		const effectiveFilter = filterOptions.some((o) => o.value === filter) ? filter : 'all';
		const q = query.trim().toLowerCase();

		const sections = React.useMemo(() => {
			const out = [];
			const sortItems = (items, mode) => {
				const list = [...items];
				if (mode === 'popular') list.sort((a, b) => b.downloads - a.downloads);
				else if (mode === 'recent') list.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
				else list.sort((a, b) => a.title.localeCompare(b.title));
				return list;
			};
			const installedFiltered = installedItems.filter(
				(item) => matchesQuery(item, q) && matchesFilter(item, effectiveFilter)
			);
			const raycastFiltered = remoteAll
				.filter((i) => i.sourceKey === 'raycast')
				.filter((item) => matchesQuery(item, q) && matchesFilter(item, effectiveFilter));
			const vicinaeFiltered = remoteAll
				.filter((i) => i.sourceKey === 'vicinae')
				.filter((item) => matchesQuery(item, q) && matchesFilter(item, effectiveFilter));

			if (effectiveFilter === 'all') {
				const installedKeys = new Set(installedItems.map((i) => i.dirName));
				if (installedFiltered.length > 0) {
					out.push({ id: 'installed', title: `Installed (${installedFiltered.length})`, items: sortItems(installedFiltered) });
				}
				const rAvail = raycastFiltered.filter(
					(i) => !installedKeys.has(i.dirId) && !i.installed
				);
				const vAvail = vicinaeFiltered.filter(
					(i) => !installedKeys.has(i.dirId) && !i.installed
				);
				if (rAvail.length > 0) {
					out.push({ id: 'raycast', title: `Raycast Store (${rAvail.length})`, items: sortItems(rAvail) });
				}
				if (vAvail.length > 0) {
					out.push({ id: 'vicinae', title: `Vicinae Store (${vAvail.length})`, items: sortItems(vAvail) });
				}
			} else if (effectiveFilter === 'installed' || effectiveFilter === 'updates' || effectiveFilter.startsWith('cat:')) {
				const inst = installedFiltered.filter((i) =>
					effectiveFilter === 'updates' ? i.updateAvailable : true
				);
				if (inst.length > 0) {
					out.push({ id: 'installed', title: `Installed (${inst.length})`, items: sortItems(inst) });
				}
				if (effectiveFilter.startsWith('cat:')) {
					if (raycastFiltered.length > 0) {
						out.push({ id: 'raycast', title: `Raycast Store (${raycastFiltered.length})`, items: sortItems(raycastFiltered) });
					}
					if (vicinaeFiltered.length > 0) {
						out.push({ id: 'vicinae', title: `Vicinae Store (${vicinaeFiltered.length})`, items: sortItems(vicinaeFiltered) });
					}
				}
			} else if (effectiveFilter === 'raycast') {
				if (raycastFiltered.length > 0) {
					out.push({ id: 'raycast', title: `Raycast Store (${raycastFiltered.length})`, items: sortItems(raycastFiltered) });
				}
			} else if (effectiveFilter === 'vicinae') {
				if (vicinaeFiltered.length > 0) {
					out.push({ id: 'vicinae', title: `Vicinae Store (${vicinaeFiltered.length})`, items: sortItems(vicinaeFiltered) });
				}
			} else if (effectiveFilter === 'popular' || effectiveFilter === 'recent') {
				const allRemote = remoteAll.filter((item) => matchesQuery(item, q));
				const combined = sortItems(allRemote, effectiveFilter).slice(0, 60);
				if (combined.length > 0) {
					out.push({
						id: effectiveFilter,
						title: effectiveFilter === 'popular' ? 'Most Downloaded' : 'Recently Updated',
						items: combined
					});
				}
			}
			return out;
		}, [installedItems, remoteAll, effectiveFilter, q]);

		const totalItems = sections.reduce((sum, s) => sum + s.items.length, 0);

		const filterDropdown = React.createElement(
			Grid.Dropdown,
			{
				tooltip: 'Filter extensions',
				value: effectiveFilter,
				onChange: setFilter,
				children: filterOptions.map((opt) =>
					React.createElement(Grid.Dropdown.Item, {
						key: opt.value,
						title: opt.title,
						value: opt.value
					})
				)
			}
		);

		const refreshActions = React.createElement(
			ActionPanel,
			null,
			React.createElement(Action, {
				title: 'Refresh All Sources',
				icon: Icon.ArrowClockwise,
				onAction: () => setRev((r) => r + 1)
			})
		);

		const errorSummary = [errors.raycast && `Raycast: ${errors.raycast}`, errors.vicinae && `Vicinae: ${errors.vicinae}`]
			.filter(Boolean)
			.join(' · ');

		const emptyView = React.createElement(Grid.EmptyView, {
			title: loading
				? 'Loading extensions…'
				: errorSummary && totalItems === 0
					? 'Extension sources unavailable'
					: 'No extensions found',
			description: loading
				? 'Fetching Raycast, Vicinae, and installed extensions.'
				: errorSummary && totalItems === 0
					? `${errorSummary}. Check your connection and choose Retry.`
					: 'Try a different search or filter.',
			icon: errorSummary && totalItems === 0 ? Icon.Warning : Icon.MagnifyingGlass,
			actions: React.createElement(
				ActionPanel,
				null,
				React.createElement(Action, {
					title: errorSummary ? 'Retry' : 'Refresh',
					icon: Icon.ArrowClockwise,
					onAction: () => setRev((r) => r + 1)
				})
			)
		});

		const renderItem = (ext) => {
			const installing = installingIds.includes(ext.dirId);
			const canInstall = Boolean(ext.downloadUrl);
			const label = installing
				? 'Installing…'
				: ext.updateAvailable
					? 'Update Extension'
					: ext.installed
						? 'Reinstall Extension'
						: 'Install Extension';
			const actions = [];
			if (canInstall) {
				actions.push(
					React.createElement(Action, {
						key: 'install',
						title: label,
						icon: ext.updateAvailable ? Icon.ArrowClockwise : Icon.Download,
						onAction: async () => {
							if (!ext.downloadUrl || installing) return;
							setInstallingIds((ids) => [...ids, ext.dirId]);
							await showToast({
								style: Toast.Style.Animated,
								title: `${ext.updateAvailable ? 'Updating' : ext.installed ? 'Reinstalling' : 'Installing'} ${ext.title}…`
							});
							try {
								await installArchive(ext.dirId, ext.downloadUrl, {
									updatedAtMs: ext.updatedAtMs,
									source: ext.sourceKey || ext.source
								});
								setLocalRev((r) => r + 1);
								await showToast({
									style: Toast.Style.Success,
									title: `${ext.updateAvailable ? 'Updated' : 'Installed'} ${ext.title}`
								});
							} catch (err) {
								await showToast({
									style: Toast.Style.Failure,
									title: `${ext.updateAvailable ? 'Update' : 'Install'} failed`,
									message: String(err?.message || err)
								});
							} finally {
								setInstallingIds((ids) => ids.filter((id) => id !== ext.dirId));
							}
						}
					})
				);
			}
			if (ext.installed) {
				const disabled = Boolean(ext.disabled);
				actions.push(
					React.createElement(Action, {
						key: 'toggle',
						title: disabled ? 'Enable Extension' : 'Disable Extension',
						icon: disabled ? Icon.CheckCircle : Icon.XmarkCircle,
						onAction: async () => {
							const state = readDisabledState();
							const id = ext.id || ext.localId;
							const dirName = ext.dirName || ext.localDirName;
							if (disabled) {
								delete state[id];
								delete state[dirName];
							} else {
								state[id] = true;
							}
							writeDisabledState(state);
							setLocalRev((r) => r + 1);
							await showToast({
								style: Toast.Style.Success,
								title: `${disabled ? 'Enabled' : 'Disabled'} ${ext.title}`
							});
						}
					})
				);
				if (getPreferenceDefs(ext.pkg).length > 0) {
					actions.push(
						React.createElement(Action.Push, {
							key: 'preferences',
							title: 'Configure Preferences',
							icon: Icon.Gear,
							target: buildPreferencesForm(ext, () => {
								try {
									navigation?.pop?.();
								} catch {
									// ignore navigation errors
								}
							})
						})
					);
				}
			}
			actions.push(
				React.createElement(Action.Push, {
					key: 'details',
					title: 'View Details',
					icon: Icon.Eye,
					target: buildDetailView(ext)
				})
			);
			if (ext.installed && ext.dirPath) {
				actions.push(
					React.createElement(Action.Open, {
						key: 'folder',
						title: 'Open Extension Folder',
						icon: Icon.Folder,
						target: ext.dirPath
					})
				);
			}
			if (ext.installed) {
				actions.push(
					React.createElement(Action, {
						key: 'uninstall',
						title: 'Uninstall Extension',
						icon: Icon.Trash,
						style: Action.Style.Destructive,
						shortcut: { modifiers: ['ctrl'], key: 'x' },
						onAction: async () => {
							const ok = await confirmAlert({
								title: `Uninstall ${ext.title}?`,
								message: 'Removes this extension from disk.'
							});
							if (!ok) return;
							try {
								uninstallExtension(ext.dirId || ext.dirName, ext.dirPath);
								setLocalRev((r) => r + 1);
								await showToast({
									style: Toast.Style.Success,
									title: `Uninstalled ${ext.title}`
								});
							} catch (err) {
								await showToast({
									style: Toast.Style.Failure,
									title: 'Uninstall failed',
									message: String(err?.message || err)
								});
							}
						}
					})
				);
			}
			if (ext.sourceUrl) {
				actions.push(
					React.createElement(Action.OpenInBrowser, {
						key: 'source',
						title: 'Open Source in Browser',
						url: ext.sourceUrl
					})
				);
			}
			actions.push(
				React.createElement(Action, {
					key: 'refresh',
					title: 'Refresh All Sources',
					icon: Icon.ArrowClockwise,
					onAction: () => setRev((r) => r + 1)
				})
			);

			const subtitleParts = [
				ext.author,
				ext.installed ? (ext.disabled ? 'Disabled' : 'Installed') : ext.source
			].filter(Boolean);

			return React.createElement(Grid.Item, {
				key: ext.key || `${ext.sourceKey || ext.source}:${ext.dirId || ext.id}`,
				id: ext.key || `${ext.sourceKey || ext.source}:${ext.dirId || ext.id}`,
				title: ext.title,
				subtitle: subtitleParts.join(' · ') || ext.source,
				content: ext.icon || Icon.Plug,
				accessory: ext.updateAvailable
					? { icon: Icon.ArrowClockwise, tooltip: 'Update available' }
					: ext.installed
						? ext.disabled
							? { icon: Icon.XmarkCircle, tooltip: 'Disabled' }
							: { icon: Icon.CheckCircle, tooltip: 'Installed' }
						: undefined,
				actions: React.createElement(ActionPanel, null, actions)
			});
		};

		return React.createElement(
			Grid,
			{
				navigationTitle: 'Extensions',
				searchBarPlaceholder: 'Search Raycast, Vicinae, and installed extensions…',
				searchText: query,
				onSearchTextChange: setQuery,
				throttle: true,
				isLoading: loading,
				columns: 4,
				aspectRatio: '1',
				fit: 'contain',
				inset: 'small',
				searchBarAccessory: filterDropdown,
				actions: refreshActions
			},
			emptyView,
			(errorSummary && totalItems > 0
				? React.createElement(Grid.Section, { key: 'errors', title: `Partial outage — ${errorSummary}` }, [])
				: null),
			...sections.map((sec) =>
				React.createElement(
					Grid.Section,
					{ key: sec.id, title: sec.title },
					sec.items.map((item) => renderItem(item))
				)
			)
		);
	};
}

module.exports = { makeExtensionManagerCommand };
