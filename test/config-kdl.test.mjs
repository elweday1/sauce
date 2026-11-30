import test from 'node:test';
import assert from 'node:assert/strict';
import esbuild from 'esbuild';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

test('6. Niri-style KDL v2 shell config parses defaults, includes, flags, and validation diagnostics', async () => {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-kdl-'));
	const outFile = path.join(tmpDir, 'schema.mjs');
	await esbuild.build({
		entryPoints: [path.resolve('src/config/schema.ts')],
		outfile: outFile,
		bundle: true,
		format: 'esm',
		platform: 'node'
	});

	try {
		const { DEFAULT_CONFIG_KDL_TEMPLATE, parseShellKdl } = await import(pathToFileURL(outFile).href);

		// 1. Default template parses cleanly with zero errors & zero warnings
		const defRes = parseShellKdl(DEFAULT_CONFIG_KDL_TEMPLATE, {
			filePath: '/home/tester/.config/shell/config.kdl',
			homeDir: '/home/tester'
		});
		assert.equal(defRes.ok, true, `Default KDL template errors: ${JSON.stringify(defRes.errors)}`);
		assert.equal(defRes.warnings.length, 0, `Unexpected warnings: ${JSON.stringify(defRes.warnings)}`);
		assert.equal(defRes.config.style, null);
		assert.equal(defRes.config.idle.enabled, true);
		assert.equal(defRes.config.idle.lockTimeoutSec, 300);
		assert.equal(defRes.config.clock.format24h, true);
		assert.equal(defRes.config.memory.mode, 'bytes');
		assert.equal(defRes.config.media.hideDelaySec, 10);
		assert.deepEqual(defRes.config.launcher.command, ['vicinae', 'toggle']);

		// 2. Full custom KDL v2 document with bare flags, includes, slashdash, and overrides
		const files = new Map([
			[
				'/home/tester/.config/shell/extra.kdl',
				`
				prayer {
					method 4
					school hanafi
				}
				// Cyclic include back to root must be safely skipped with a warning
				include "config.kdl"
				`
			]
		]);

		const customKdl = `
			style "aurora"
			style-file "custom.css"
			theme {
				accent "#00e676"
				font "JetBrains Mono"
				font-size 13
				radius 6
			}
			include "extra.kdl"
			include "missing-optional.kdl" optional=#true

			wallpaper {
				engine swww
				auto-theme #false
				folders "~/Walls" "/usr/share/backgrounds"
			}

			idle {
				off
				lock-timeout 600
				lock-before-suspend #false
			}

			notifications {
				timeout-ms 3500
				max-popups 6
				privacy-mode #true
				mute "Slack" "Discord"
				dnd-bypass "Calendar"
			}

			clock {
				format-24h #false
				show-seconds
			}

			memory {
				mode percent
				show-swap #true
			}

			location {
				latitude 21.4225
				longitude 39.8262
				city "Makkah"
			}

			weather {
				unit fahrenheit
				refresh-minutes 30
			}

			capture {
				screenshots-dir "~/Shots"
				recorder wf-recorder
				ocr-lang "ara+eng"
			}

			media {
				hide-delay 25
			}

			on "theme-changed" {
				run "z13ctl" "apply" "solid" "$SHELL_PRIMARY"
			}

			/-launcher {
				command "ignored-slashdash"
			}
		`;

		const res = parseShellKdl(customKdl, {
			filePath: '/home/tester/.config/shell/config.kdl',
			homeDir: '/home/tester',
			readFile: (p) => files.get(p) ?? null
		});
		assert.equal(res.ok, true, `Unexpected errors: ${JSON.stringify(res.errors)}`);
		assert.deepEqual(res.includedFiles, ['/home/tester/.config/shell/extra.kdl']);
		assert.equal(res.config.style, 'aurora');
		assert.equal(res.config.styleFile, '/home/tester/.config/shell/custom.css');
		assert.equal(res.config.theme.accent, '#00e676');
		assert.equal(res.config.theme.font, 'JetBrains Mono');
		assert.equal(res.config.theme.fontSize, 13);
		assert.equal(res.config.theme.radius, 6);
		assert.equal(res.config.wallpaper.engine, 'swww');
		assert.equal(res.config.wallpaper.autoTheme, false);
		assert.deepEqual(res.config.wallpaper.folders, ['/home/tester/Walls', '/usr/share/backgrounds']);
		assert.equal(res.config.idle.enabled, false);
		assert.equal(res.config.idle.lockTimeoutSec, 600);
		assert.equal(res.config.idle.lockBeforeSuspend, false);
		assert.equal(res.config.notifications.timeoutMs, 3500);
		assert.equal(res.config.notifications.maxPopups, 6);
		assert.equal(res.config.notifications.privacyMode, true);
		assert.deepEqual(res.config.notifications.mutedApps, ['Slack', 'Discord']);
		assert.equal(res.config.clock.format24h, false);
		assert.equal(res.config.clock.showSeconds, true);
		assert.equal(res.config.memory.mode, 'percent');
		assert.equal(res.config.memory.showSwap, true);
		assert.equal(res.config.location.auto, false);
		assert.equal(res.config.location.latitude, 21.4225);
		assert.equal(res.config.location.city, 'Makkah');
		assert.equal(res.config.weather.unit, 'fahrenheit');
		assert.equal(res.config.prayer.method, 4);
		assert.equal(res.config.prayer.school, 'hanafi');
		assert.equal(res.config.capture.screenshotsDir, '/home/tester/Shots');
		assert.equal(res.config.capture.recorder, 'wf-recorder');
		assert.equal(res.config.capture.ocrLang, 'ara+eng');
		assert.equal(res.config.media.hideDelaySec, 25);
		assert.deepEqual(res.config.hooks['theme-changed'], [
			['z13ctl', 'apply', 'solid', '$SHELL_PRIMARY']
		]);
		assert.deepEqual(res.config.launcher.command, ['vicinae', 'toggle']); // slashdash skipped!
		assert.ok(res.warnings.some((w) => /cyclic include/i.test(w.message)));

		// 3. Invalid enum & syntax errors report structured diagnostics
		const badStyle = parseShellKdl('style "bad style!"');
		assert.equal(badStyle.ok, false);
		assert.match(badStyle.errors[0].message, /valid style name/);

		const badAccent = parseShellKdl('theme { accent "not-a-hex" }');
		assert.equal(badAccent.ok, false);
		assert.match(badAccent.errors[0].message, /hex color/);

		const badEnum = parseShellKdl('weather { unit kelvin }');
		assert.equal(badEnum.ok, false);
		assert.match(badEnum.errors[0].message, /celsius, fahrenheit/);

		const badSyntax = parseShellKdl('idle { unclosed');
		assert.equal(badSyntax.ok, false);
		assert.ok(badSyntax.errors.length > 0);
	} finally {
		fs.rmSync(tmpDir, { recursive: true, force: true });
	}
});
