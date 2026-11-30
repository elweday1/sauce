#!/usr/bin/env node
/**
 * Automated Visual Regression & Telemetry Verification Gate for `shell`.
 *
 * Exercises live IPC overlays, captures grim screenshots, enforces 0 GLib warnings
 * in systemd journal, and enforces steady-state CPU budget (<3.5%).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const outDir = process.argv[2] || '/tmp/shell-visual-check';
fs.mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(cmd, args, opts = {}) {
	return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function ipc(...args) {
	return run('shell-ipc', args);
}

function ipcJson(...args) {
	return JSON.parse(ipc(...args));
}

function snap(name) {
	const file = path.join(outDir, name);
	run('grim', [file]);
	const size = fs.statSync(file).size;
	if (size < 10_000) throw new Error(`Screenshot ${name} unexpectedly small (${size} bytes)`);
	return { file, size };
}

function readCpuTicks(pid) {
	const raw = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
	const afterComm = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/);
	return Number(afterComm[11]) + Number(afterComm[12]);
}

const startedAt = `@${Math.floor(Date.now() / 1000)}`;
const checks = [];
const screenshots = {};

function assertGate(name, ok, detail) {
	checks.push({ name, ok: Boolean(ok), detail });
	if (!ok) {
		console.error(`FAIL [${name}]: ${detail}`);
	} else {
		console.log(`PASS [${name}]: ${detail}`);
	}
}

// 1. Core service health
const active = run('systemctl', ['--user', 'is-active', 'shell.service']);
assertGate('systemd-active', active === 'active', `shell.service=${active}`);

const polkit = ipcJson('call', 'polkit', 'status');
assertGate('polkit-registered', polkit.registered === true, JSON.stringify(polkit));

const logind = ipcJson('call', 'logind', 'status');
assertGate('logind-sleep-inhibitor', logind.hasSleepInhibitor === true, JSON.stringify(logind));

const idle = ipcJson('call', 'idle', 'status');
assertGate('idle-daemon', idle.running === true, JSON.stringify(idle));

const niri = ipcJson('call', 'niri', 'status');
assertGate('compositor-status', Boolean(niri.backend), JSON.stringify(niri));

// 2. Live visual scenarios
ipc('call', 'lock', 'demo');
await sleep(500);
screenshots.lockscreen = snap('v36_lockscreen.png');
ipc('call', 'lock', 'demo');
await sleep(250);

ipc('call', 'powermenu', 'open');
await sleep(400);
screenshots.powermenu = snap('v36_powermenu.png');
ipc('call', 'powermenu', 'close');
await sleep(250);

ipc('call', 'polkit', 'demo');
await sleep(400);
screenshots.polkit = snap('v38_polkit_compact.png');
ipc('call', 'polkit', 'cancel');
await sleep(250);

ipc('call', 'capture', 'toolbar', 'screenshot');
await sleep(400);
screenshots.captureToolbar = snap('v38_capture_toolbar.png');
ipc('call', 'capture', 'close');
await sleep(250);

ipc('call', 'control-center', 'open', 'displays');
await sleep(450);
screenshots.displays = snap('v38_displays.png');
ipc('call', 'control-center', 'close');
await sleep(250);

// Verify live brightness write + sysfs respect + clean restore!
const brBefore = ipcJson('call', 'brightness', 'status');
ipc('call', 'brightness', 'set', '75');
await sleep(250);
const brMid = ipcJson('call', 'brightness', 'status');
const sysMid = Number(fs.readFileSync(`/sys/class/backlight/${brBefore.device}/brightness`, 'utf8').trim());
const sysMax = Number(fs.readFileSync(`/sys/class/backlight/${brBefore.device}/max_brightness`, 'utf8').trim());
ipc('call', 'brightness', 'set', String(brBefore.brightness));
await sleep(200);
ipc('call', 'osd', 'hide');
assertGate('brightness-respected', brMid.brightness === 75 && sysMid < sysMax, `ui=${brMid.brightness}% sysfs=${sysMid}/${sysMax}`);

ipc('call', 'wallpaper', 'open');
await sleep(450);
screenshots.wallpapers = snap('v42_wallpapers_overlay.png');
ipc('call', 'wallpaper', 'close');
await sleep(250);

// 3. Test live dynamic wallpaper theme extract + hot-swap + clean reset
const extracted = ipcJson('call', 'theme', 'extract');
assertGate('dynamic-theme-extract', extracted.extracted === true, JSON.stringify(extracted.patch));
await sleep(300);
ipc('call', 'toast', 'dismiss');
await sleep(150);
ipc('call', 'control-center', 'open');
await sleep(450);
screenshots.dynamicTheme = snap('v36_dynamic_theme.png');
ipc('call', 'control-center', 'close');
await sleep(250);
ipc('call', 'theme', 'reset');
ipc('call', 'toast', 'dismiss');
await sleep(250);

// 4. Floating overlays (OSD + Toast + Inline-Reply Notification Popup)
ipc('call', 'osd', 'volume');
ipc('call', 'toast', 'info', 'CSS Variables Live', 'Zero-restart dynamic theming & scoped styles');
ipc('call', 'notifications', 'testReply', 'Inline Reply Supported', 'Click here to type & send directly via D-Bus', 'Write a reply…');
await sleep(450);
screenshots.overlays = snap('v37_overlays.png');
ipc('call', 'notifications', 'dismissAllPopups');
ipc('call', 'toast', 'dismiss');
ipc('call', 'osd', 'hide');
await sleep(2200);

// 5. Telemetry & GLib warning gates
const pid = Number(run('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', 'shell.service']));
const hz = Number(run('getconf', ['CLK_TCK'])) || 100;
const t1 = readCpuTicks(pid);
await sleep(4000);
const t2 = readCpuTicks(pid);
const cpuPct = +(((t2 - t1) / (4.0 * hz)) * 100).toFixed(2);
assertGate('steady-cpu-budget', cpuPct <= 3.5, `${cpuPct}% (budget <= 3.5%)`);

const journal = run('journalctl', ['--user', '-u', 'shell.service', '--since', startedAt, '--no-pager']);
const glibWarnings = journal
	.split('\n')
	.filter((l) => /CRITICAL|WARNING|assertion .* failed|invalid \(NULL\)|JS ERROR|TypeError|ReferenceError/.test(l));
assertGate('zero-glib-warnings', glibWarnings.length === 0, glibWarnings.length === 0 ? '0 warnings' : glibWarnings.join(' | '));

const failed = checks.filter((c) => !c.ok);
console.log(JSON.stringify({ passed: failed.length === 0, checks, screenshots, cpuPct }, null, 2));
process.exit(failed.length === 0 ? 0 : 1);
