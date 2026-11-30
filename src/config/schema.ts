/**
 * Niri-Style KDL v2 Configuration Schema, Parser, Include Resolver & Validator for `shell`.
 *
 * Strictly behavioral & functional configuration:
 * - Compositor/WM features stay in Niri (`~/.config/niri/config.kdl`).
 * - Visual styling stays in CSS (`~/.config/shell/style.css` + theme CSS variables).
 * - UI structure stays in Svelte.
 * - Runtime UI edits (dragged tiles, selected wallpaper, DND) stay in `~/.local/state/shell/`.
 */

import { parse, type Document, type Node } from 'kdljs';

export type WallpaperEnginePref = 'auto' | 'swww' | 'swaybg' | 'hyprpaper' | 'native';
export type TemperatureUnit = 'celsius' | 'fahrenheit';
export type PrayerSchool = 'shafi' | 'hanafi';
export type RecorderPref = 'auto' | 'gpu-screen-recorder' | 'wf-recorder';
export type MemoryMode = 'bytes' | 'percent';
export type BuiltinShellStyleName = 'glass' | 'monolith' | 'paper' | 'phosphor' | 'aurora';
export type ShellStyleName = BuiltinShellStyleName | (string & {});

export interface ShellThemeOverrides {
	accent: string | null;
	secondary: string | null;
	font: string | null;
	fontSize: number | null;
	radius: number | null;
}

export interface ShellKdlConfig {
	style: ShellStyleName | null;
	styleFile: string | null;
	theme: ShellThemeOverrides;
	hooks: Record<string, string[][]>;
	wallpaper: {
		folders: string[];
		engine: WallpaperEnginePref;
		autoTheme: boolean;
	};
	idle: {
		enabled: boolean;
		lockTimeoutSec: number;
		dpmsTimeoutSec: number;
		suspendTimeoutSec: number;
		lockBeforeSuspend: boolean;
	};
	notifications: {
		timeoutMs: number;
		maxPopups: number;
		privacyMode: boolean;
		mutedApps: string[];
		dndBypassApps: string[];
	};
	osd: {
		timeoutMs: number;
		volumeStep: number;
		brightnessStep: number;
	};
	clock: {
		format24h: boolean;
		showSeconds: boolean;
	};
	memory: {
		mode: MemoryMode;
		showSwap: boolean;
	};
	location: {
		auto: boolean;
		latitude: number | null;
		longitude: number | null;
		city: string;
	};
	weather: {
		unit: TemperatureUnit;
		refreshMinutes: number;
	};
	prayer: {
		method: number;
		school: PrayerSchool;
	};
	capture: {
		screenshotsDir: string;
		recordingsDir: string;
		recorder: RecorderPref;
		ocrLang: string;
	};
	media: {
		lyrics: boolean;
		providers: string[];
		hideDelaySec: number;
	};
	launcher: {
		command: string[];
	};
}

export interface ConfigDiagnostic {
	file: string;
	line?: number;
	message: string;
}

export interface ParseShellKdlOptions {
	filePath?: string;
	homeDir?: string;
	readFile?: (filePath: string) => string | null;
}

export interface ParseShellKdlResult {
	ok: boolean;
	config: ShellKdlConfig;
	errors: ConfigDiagnostic[];
	warnings: ConfigDiagnostic[];
	includedFiles: string[];
}

export function createDefaultKdlConfig(): ShellKdlConfig {
	return {
		style: null,
		styleFile: null,
		theme: {
			accent: null,
			secondary: null,
			font: null,
			fontSize: null,
			radius: null
		},
		hooks: {},
		wallpaper: {
			folders: [],
			engine: 'auto',
			autoTheme: true
		},
		idle: {
			enabled: true,
			lockTimeoutSec: 300,
			dpmsTimeoutSec: 420,
			suspendTimeoutSec: 900,
			lockBeforeSuspend: true
		},
		notifications: {
			timeoutMs: 5000,
			maxPopups: 4,
			privacyMode: false,
			mutedApps: [],
			dndBypassApps: []
		},
		osd: {
			timeoutMs: 1600,
			volumeStep: 5,
			brightnessStep: 5
		},
		clock: {
			format24h: true,
			showSeconds: false
		},
		memory: {
			mode: 'bytes',
			showSwap: false
		},
		location: {
			auto: true,
			latitude: null,
			longitude: null,
			city: ''
		},
		weather: {
			unit: 'celsius',
			refreshMinutes: 15
		},
		prayer: {
			method: 2,
			school: 'shafi'
		},
		capture: {
			screenshotsDir: '~/Pictures/Screenshots',
			recordingsDir: '~/Videos/Recordings',
			recorder: 'auto',
			ocrLang: 'eng'
		},
		media: {
			lyrics: true,
			providers: ['lrclib', 'netease'],
			hideDelaySec: 10
		},
		launcher: {
			command: ['vicinae', 'toggle']
		}
	};
}

/**
 * Niri-faithful default KDL v2 configuration auto-created at `~/.config/shell/config.kdl`
 * on first launch when absent.
 */
export const DEFAULT_CONFIG_KDL_TEMPLATE = `// Shell behavioral configuration (KDL v2)
// Inspired by Niri's config.kdl:
// - Compositor features stay in Niri (~/.config/niri/config.kdl)
// - Visual styling stays in CSS (~/.config/shell/style.css)
// - UI structure stays in Svelte
// - Interactive UI state (dragged tiles, active wallpaper, DND) stays in ~/.local/state/shell/
//
// Save this file to hot-reload automatically. Use \`include "extra.kdl"\` to split configs.

// Built-in styles: "glass" (default), "monolith", "paper", "phosphor", "aurora"
// Or drop any custom .css file in ~/.config/shell/themes/<name>.css and reference it by name.
/-style "monolith"
/-style-file "style.css"
/-include "local.kdl"

/-theme {
    // Quick overrides applied on top of any active style
    accent "#ff5a1f"
    secondary "#ff8c42"
    font "Adwaita Mono"
    font-size 12
    radius 6
}

// Event hooks: fullscreen, resume, suspend, theme-changed, monitor-hotplug, lock, unlock
/-on "theme-changed" {
    run "z13ctl" "apply" "solid" "$SHELL_PRIMARY"
}

wallpaper {
    // Preferred backend: auto, swww, swaybg, hyprpaper, native
    engine auto
    auto-theme #true
    /-folders "~/Pictures/Wallpapers" "~/Wallpapers"
}

idle {
    // Uncomment \`off\` to disable automatic idle timeouts
    /-off
    lock-timeout 300
    dpms-timeout 420
    suspend-timeout 900
    lock-before-suspend #true
}

notifications {
    timeout-ms 5000
    max-popups 4
    privacy-mode #false
    /-mute "Discord" "Slack"
    /-dnd-bypass "Calendar" "Clock"
}

osd {
    timeout-ms 1600
    volume-step 5
    brightness-step 5
}

clock {
    format-24h #true
    show-seconds #false
}

memory {
    // bytes or percent
    mode bytes
    show-swap #false
}

location {
    auto #true
    /-latitude 21.4225
    /-longitude 39.8262
    /-city "Makkah"
}

weather {
    // celsius or fahrenheit
    unit celsius
    refresh-minutes 15
}

prayer {
    // AlAdhan calculation method (2=ISNA, 3=MWL, 4=Umm al-Qura, 5=Egyptian)
    method 2
    // shafi or hanafi
    school shafi
}

capture {
    screenshots-dir "~/Pictures/Screenshots"
    recordings-dir "~/Videos/Recordings"
    // auto, gpu-screen-recorder, or wf-recorder
    recorder auto
    ocr-lang "eng"
}

media {
    lyrics #true
    providers "lrclib" "netease"
    // Seconds to keep the media pill visible after playback stops (prevents flicker between tracks; 0 = instant)
    hide-delay 10
}

launcher {
    command "vicinae" "toggle"
}
`;

export function expandTilde(input: string, homeDir: string): string {
	if (!input) return input;
	if (input === '~') return homeDir;
	if (input.startsWith('~/')) return `${homeDir}/${input.slice(2)}`;
	return input;
}

function resolveRelativePath(baseFile: string, target: string, homeDir: string): string {
	const expanded = expandTilde(target, homeDir);
	if (expanded.startsWith('/')) return expanded;
	const slash = baseFile.lastIndexOf('/');
	const dir = slash >= 0 ? baseFile.slice(0, slash) : '.';
	return `${dir}/${expanded}`;
}

function asBool(node: Node, errors: ConfigDiagnostic[], file: string): boolean | null {
	if (node.values.length === 0) return true; // Niri-style bare flag node (e.g. `show-seconds`)
	const v = node.values[0];
	if (typeof v === 'boolean') return v;
	if (v === 'on' || v === 'true') return true;
	if (v === 'off' || v === 'false') return false;
	errors.push({ file, message: `Node "${node.name}" expects a boolean (#true/#false)` });
	return null;
}

function asNumber(
	node: Node,
	errors: ConfigDiagnostic[],
	file: string,
	min?: number,
	max?: number
): number | null {
	const v = node.values[0];
	if (typeof v !== 'number' || !Number.isFinite(v)) {
		errors.push({ file, message: `Node "${node.name}" expects a number` });
		return null;
	}
	if (min !== undefined && v < min) {
		errors.push({ file, message: `Node "${node.name}" must be >= ${min} (got ${v})` });
		return null;
	}
	if (max !== undefined && v > max) {
		errors.push({ file, message: `Node "${node.name}" must be <= ${max} (got ${v})` });
		return null;
	}
	return v;
}

function asString(node: Node, errors: ConfigDiagnostic[], file: string): string | null {
	const v = node.values[0];
	if (typeof v !== 'string') {
		errors.push({ file, message: `Node "${node.name}" expects a string` });
		return null;
	}
	return v;
}

function asStringList(node: Node, errors: ConfigDiagnostic[], file: string): string[] | null {
	if (node.values.length === 0) {
		errors.push({ file, message: `Node "${node.name}" expects one or more strings` });
		return null;
	}
	const out: string[] = [];
	for (const v of node.values) {
		if (typeof v !== 'string') {
			errors.push({ file, message: `Node "${node.name}" expects only string arguments` });
			return null;
		}
		out.push(v);
	}
	return out;
}

function asEnum<T extends string>(
	node: Node,
	allowed: readonly T[],
	errors: ConfigDiagnostic[],
	file: string
): T | null {
	const s = asString(node, errors, file);
	if (s === null) return null;
	if ((allowed as readonly string[]).includes(s)) return s as T;
	errors.push({
		file,
		message: `Node "${node.name}" must be one of: ${allowed.join(', ')} (got "${s}")`
	});
	return null;
}

/**
 * Parses and validates a Niri-style KDL v2 shell config document, resolving `include` files
 * recursively with cycle protection.
 */
export function parseShellKdl(
	sourceText: string,
	options: ParseShellKdlOptions = {}
): ParseShellKdlResult {
	const rootFile = options.filePath ?? 'config.kdl';
	const homeDir = options.homeDir ?? '/home';
	const config = createDefaultKdlConfig();
	const errors: ConfigDiagnostic[] = [];
	const warnings: ConfigDiagnostic[] = [];
	const includedFiles: string[] = [];
	const visited = new Set<string>([rootFile]);

	function applyDocument(doc: Document, file: string) {
		for (const node of doc) {
			switch (node.name) {
				case 'include': {
					const incPath = asString(node, errors, file);
					if (!incPath) break;
					const resolved = resolveRelativePath(file, incPath, homeDir);
					const optional = node.properties?.optional === true;
					if (visited.has(resolved)) {
						warnings.push({ file, message: `Skipping cyclic include "${incPath}"` });
						break;
					}
					visited.add(resolved);
					const text = options.readFile?.(resolved) ?? null;
					if (text === null) {
						if (!optional) {
							errors.push({ file, message: `Included file not found: "${resolved}"` });
						}
						break;
					}
					includedFiles.push(resolved);
					const sub = parse(text);
					if (sub.errors.length > 0 || !sub.output) {
						for (const err of sub.errors) {
							errors.push({
								file: resolved,
								line: err.token?.startLine ?? undefined,
								message: err.message || 'KDL syntax error'
							});
						}
						break;
					}
					applyDocument(sub.output, resolved);
					break;
				}

				case 'style': {
					const raw = asString(node, errors, file);
					if (raw !== null) {
						const trimmed = raw.trim();
						if (!trimmed || !/^[a-zA-Z0-9._-]+$/.test(trimmed)) {
							errors.push({
								file,
								message: `Node "style" expects a valid style name (e.g. glass, monolith, paper, phosphor, aurora, or a custom theme filename)`
							});
						} else {
							config.style = trimmed;
						}
					}
					break;
				}

				case 'theme': {
					for (const child of node.children) {
						switch (child.name) {
							case 'style': {
								const raw = asString(child, errors, file);
								if (raw !== null && /^[a-zA-Z0-9._-]+$/.test(raw.trim())) {
									config.style = raw.trim();
								} else if (raw !== null) {
									errors.push({ file, message: `Invalid theme style name "${raw}"` });
								}
								break;
							}
							case 'accent': {
								const raw = asString(child, errors, file);
								if (raw !== null) {
									if (/^#[0-9a-fA-F]{6}$/.test(raw.trim())) {
										config.theme.accent = raw.trim();
									} else {
										errors.push({ file, message: `Node "accent" expects a 6-digit hex color like "#ff5a1f" (got "${raw}")` });
									}
								}
								break;
							}
							case 'secondary': {
								const raw = asString(child, errors, file);
								if (raw !== null) {
									if (/^#[0-9a-fA-F]{6}$/.test(raw.trim())) {
										config.theme.secondary = raw.trim();
									} else {
										errors.push({ file, message: `Node "secondary" expects a 6-digit hex color like "#ff8c42" (got "${raw}")` });
									}
								}
								break;
							}
							case 'font': {
								const raw = asString(child, errors, file);
								if (raw !== null && raw.trim()) config.theme.font = raw.trim();
								break;
							}
							case 'font-size': {
								const val = asNumber(child, errors, file, 9, 20);
								if (val !== null) config.theme.fontSize = val;
								break;
							}
							case 'radius': {
								const val = asNumber(child, errors, file, 0, 32);
								if (val !== null) config.theme.radius = Math.round(val);
								break;
							}
							default:
								warnings.push({ file, message: `Unknown theme option "${child.name}"` });
						}
					}
					break;
				}

				case 'style-file': {
					const raw = asString(node, errors, file);
					if (raw !== null) {
						config.styleFile = resolveRelativePath(file, raw, homeDir);
					}
					break;
				}

				case 'wallpaper': {
					for (const child of node.children) {
						switch (child.name) {
							case 'folders':
							case 'folder': {
								const list = asStringList(child, errors, file);
								if (list) {
									const expanded = list.map((p) => expandTilde(p, homeDir));
									config.wallpaper.folders =
										child.name === 'folder'
											? [...config.wallpaper.folders, ...expanded]
											: expanded;
								}
								break;
							}
							case 'engine': {
								const val = asEnum(
									child,
									['auto', 'swww', 'swaybg', 'hyprpaper', 'native'] as const,
									errors,
									file
								);
								if (val) config.wallpaper.engine = val;
								break;
							}
							case 'auto-theme': {
								const val = asBool(child, errors, file);
								if (val !== null) config.wallpaper.autoTheme = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown wallpaper option "${child.name}"` });
						}
					}
					break;
				}

				case 'idle': {
					for (const child of node.children) {
						switch (child.name) {
							case 'off':
								config.idle.enabled = false;
								break;
							case 'on':
								config.idle.enabled = true;
								break;
							case 'enabled': {
								const val = asBool(child, errors, file);
								if (val !== null) config.idle.enabled = val;
								break;
							}
							case 'lock-timeout': {
								const val = asNumber(child, errors, file, 0, 86400);
								if (val !== null) config.idle.lockTimeoutSec = Math.round(val);
								break;
							}
							case 'dpms-timeout': {
								const val = asNumber(child, errors, file, 0, 86400);
								if (val !== null) config.idle.dpmsTimeoutSec = Math.round(val);
								break;
							}
							case 'suspend-timeout': {
								const val = asNumber(child, errors, file, 0, 86400);
								if (val !== null) config.idle.suspendTimeoutSec = Math.round(val);
								break;
							}
							case 'lock-before-suspend': {
								const val = asBool(child, errors, file);
								if (val !== null) config.idle.lockBeforeSuspend = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown idle option "${child.name}"` });
						}
					}
					break;
				}

				case 'notifications': {
					for (const child of node.children) {
						switch (child.name) {
							case 'timeout-ms': {
								const val = asNumber(child, errors, file, 500, 60000);
								if (val !== null) config.notifications.timeoutMs = Math.round(val);
								break;
							}
							case 'max-popups': {
								const val = asNumber(child, errors, file, 1, 12);
								if (val !== null) config.notifications.maxPopups = Math.round(val);
								break;
							}
							case 'privacy-mode': {
								const val = asBool(child, errors, file);
								if (val !== null) config.notifications.privacyMode = val;
								break;
							}
							case 'mute': {
								const list = asStringList(child, errors, file);
								if (list) config.notifications.mutedApps = [...config.notifications.mutedApps, ...list];
								break;
							}
							case 'dnd-bypass': {
								const list = asStringList(child, errors, file);
								if (list) {
									config.notifications.dndBypassApps = [
										...config.notifications.dndBypassApps,
										...list
									];
								}
								break;
							}
							default:
								warnings.push({ file, message: `Unknown notifications option "${child.name}"` });
						}
					}
					break;
				}

				case 'osd': {
					for (const child of node.children) {
						switch (child.name) {
							case 'timeout-ms': {
								const val = asNumber(child, errors, file, 300, 10000);
								if (val !== null) config.osd.timeoutMs = Math.round(val);
								break;
							}
							case 'volume-step': {
								const val = asNumber(child, errors, file, 1, 25);
								if (val !== null) config.osd.volumeStep = Math.round(val);
								break;
							}
							case 'brightness-step': {
								const val = asNumber(child, errors, file, 1, 25);
								if (val !== null) config.osd.brightnessStep = Math.round(val);
								break;
							}
							default:
								warnings.push({ file, message: `Unknown osd option "${child.name}"` });
						}
					}
					break;
				}

				case 'clock': {
					for (const child of node.children) {
						switch (child.name) {
							case 'format-24h': {
								const val = asBool(child, errors, file);
								if (val !== null) config.clock.format24h = val;
								break;
							}
							case 'show-seconds': {
								const val = asBool(child, errors, file);
								if (val !== null) config.clock.showSeconds = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown clock option "${child.name}"` });
						}
					}
					break;
				}

				case 'memory': {
					for (const child of node.children) {
						switch (child.name) {
							case 'mode': {
								const val = asEnum(child, ['bytes', 'percent'] as const, errors, file);
								if (val) config.memory.mode = val;
								break;
							}
							case 'show-swap': {
								const val = asBool(child, errors, file);
								if (val !== null) config.memory.showSwap = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown memory option "${child.name}"` });
						}
					}
					break;
				}

				case 'location': {
					for (const child of node.children) {
						switch (child.name) {
							case 'auto': {
								const val = asBool(child, errors, file);
								if (val !== null) config.location.auto = val;
								break;
							}
							case 'latitude': {
								const val = asNumber(child, errors, file, -90, 90);
								if (val !== null) {
									config.location.latitude = val;
									config.location.auto = false;
								}
								break;
							}
							case 'longitude': {
								const val = asNumber(child, errors, file, -180, 180);
								if (val !== null) {
									config.location.longitude = val;
									config.location.auto = false;
								}
								break;
							}
							case 'city': {
								const val = asString(child, errors, file);
								if (val !== null) config.location.city = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown location option "${child.name}"` });
						}
					}
					break;
				}

				case 'weather': {
					for (const child of node.children) {
						switch (child.name) {
							case 'unit': {
								const val = asEnum(child, ['celsius', 'fahrenheit'] as const, errors, file);
								if (val) config.weather.unit = val;
								break;
							}
							case 'refresh-minutes': {
								const val = asNumber(child, errors, file, 1, 180);
								if (val !== null) config.weather.refreshMinutes = Math.round(val);
								break;
							}
							default:
								warnings.push({ file, message: `Unknown weather option "${child.name}"` });
						}
					}
					break;
				}

				case 'prayer': {
					for (const child of node.children) {
						switch (child.name) {
							case 'method': {
								const val = asNumber(child, errors, file, 0, 23);
								if (val !== null) config.prayer.method = Math.round(val);
								break;
							}
							case 'school': {
								const val = asEnum(child, ['shafi', 'hanafi'] as const, errors, file);
								if (val) config.prayer.school = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown prayer option "${child.name}"` });
						}
					}
					break;
				}

				case 'capture': {
					for (const child of node.children) {
						switch (child.name) {
							case 'screenshots-dir': {
								const val = asString(child, errors, file);
								if (val !== null) config.capture.screenshotsDir = expandTilde(val, homeDir);
								break;
							}
							case 'recordings-dir': {
								const val = asString(child, errors, file);
								if (val !== null) config.capture.recordingsDir = expandTilde(val, homeDir);
								break;
							}
							case 'recorder': {
								const val = asEnum(
									child,
									['auto', 'gpu-screen-recorder', 'wf-recorder'] as const,
									errors,
									file
								);
								if (val) config.capture.recorder = val;
								break;
							}
							case 'ocr-lang': {
								const val = asString(child, errors, file);
								if (val !== null) config.capture.ocrLang = val;
								break;
							}
							default:
								warnings.push({ file, message: `Unknown capture option "${child.name}"` });
						}
					}
					break;
				}

				case 'media': {
					for (const child of node.children) {
						switch (child.name) {
							case 'lyrics': {
								const val = asBool(child, errors, file);
								if (val !== null) config.media.lyrics = val;
								break;
							}
							case 'providers': {
								const list = asStringList(child, errors, file);
								if (list) config.media.providers = list;
								break;
							}
							case 'hide-delay':
							case 'hide-delay-sec': {
								const val = asNumber(child, errors, file, 0, 3600);
								if (val !== null) config.media.hideDelaySec = Math.round(val);
								break;
							}
							default:
								warnings.push({ file, message: `Unknown media option "${child.name}"` });
						}
					}
					break;
				}

				case 'on': {
					const eventName = asEnum(
						node,
						[
							'fullscreen',
							'resume',
							'suspend',
							'theme-changed',
							'monitor-hotplug',
							'lock',
							'unlock',
							'battery-low',
							'power-source',
							'tablet-mode',
							'timer-done',
							'drive-event'
						] as const,
						errors,
						file
					);
					if (!eventName) break;
					const cmds: string[][] = [];
					for (const child of node.children) {
						if (child.name === 'run') {
							const list = asStringList(child, errors, file);
							if (list) cmds.push(list);
						} else {
							warnings.push({ file, message: `Unknown hook directive "${child.name}" inside on "${eventName}"` });
						}
					}
					if (cmds.length > 0) {
						config.hooks[eventName] = [...(config.hooks[eventName] ?? []), ...cmds];
					}
					break;
				}

				case 'launcher': {
					for (const child of node.children) {
						if (child.name === 'command') {
							const list = asStringList(child, errors, file);
							if (list) config.launcher.command = list;
						} else {
							warnings.push({ file, message: `Unknown launcher option "${child.name}"` });
						}
					}
					break;
				}

				default:
					warnings.push({ file, message: `Unknown top-level config block "${node.name}"` });
			}
		}
	}

	const parsed = parse(sourceText);
	if (parsed.errors.length > 0 || !parsed.output) {
		for (const err of parsed.errors) {
			errors.push({
				file: rootFile,
				line: err.token?.startLine ?? undefined,
				message: err.message || 'KDL syntax error'
			});
		}
		return { ok: false, config, errors, warnings, includedFiles };
	}

	applyDocument(parsed.output, rootFile);

	return {
		ok: errors.length === 0,
		config,
		errors,
		warnings,
		includedFiles
	};
}
