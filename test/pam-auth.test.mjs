import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

function hasGjs() {
	const res = spawnSync('gjs', ['--version'], { encoding: 'utf8' });
	return res.status === 0;
}

async function findLockChunk() {
	const chunksDir = path.join(root, 'dist', 'chunks');
	const entries = await fs.readdir(chunksDir);
	const match = entries.find((f) => /^lock-[A-Z0-9]+\.js$/.test(f));
	return match ? path.join(chunksDir, match) : null;
}

test('PAM conversation settles actual success, failure, 2FA, and cancellation in GJS', async (t) => {
	if (!hasGjs()) {
		t.skip('gjs binary not available in environment');
		return;
	}

	const lockChunk = await findLockChunk();
	if (!lockChunk) {
		t.skip('dist/chunks/lock-*.js not built yet (run npm run build first)');
		return;
	}

	const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sauce-pam-test-'));
	const nativeDir = path.join(tmpDir, 'native');
	await fs.mkdir(nativeDir, { recursive: true });

	const mockPamPath = path.join(nativeDir, 'pam');
	const driverPath = path.join(tmpDir, 'driver.mjs');

	try {
		// Mock shell-pam helper implementing the exact line-delimited JSON protocol
		const mockPamScript = `#!/usr/bin/env python3
import json, sys

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\\n")
    sys.stdout.flush()

emit({"type": "prompt", "style": "secret", "text": "Password: "})
pw = sys.stdin.readline()
if not pw:
    emit({"type": "result", "ok": False, "code": 5, "message": "EOF"})
    sys.exit(5)
pw = pw.rstrip("\\r\\n")

if pw == "good-password":
    emit({"type": "result", "ok": True, "code": 0, "message": ""})
    sys.exit(0)
elif pw == "two-factor":
    emit({"type": "info", "text": "Enter authenticator code"})
    emit({"type": "prompt", "style": "visible", "text": "OTP code: "})
    otp = sys.stdin.readline()
    if not otp:
        emit({"type": "result", "ok": False, "code": 5, "message": "EOF"})
        sys.exit(5)
    otp = otp.rstrip("\\r\\n")
    if otp == "123456":
        emit({"type": "result", "ok": True, "code": 0, "message": ""})
        sys.exit(0)
    emit({"type": "result", "ok": False, "code": 7, "message": "Invalid verification code"})
    sys.exit(1)
elif pw == "hang-for-cancel":
    sys.stdin.readline()
    sys.exit(0)
else:
    emit({"type": "result", "ok": False, "code": 7, "message": "Authentication failure"})
    sys.exit(1)
`;
		await fs.writeFile(mockPamPath, mockPamScript, { mode: 0o755 });

		const driverSource = `
import GLib from 'gi://GLib?version=2.0';
import { createPamFprintAuth } from ${JSON.stringify(pathToFileURL(lockChunk).href)};

const loop = new GLib.MainLoop(null, false);
const auth = createPamFprintAuth({ scope: { add() {} } });

async function run() {
	// 1. Valid password must settle ok=true, NOT "Authentication cancelled"
	const okStep = await auth.submitPamResponse('alice', 'good-password');
	if (okStep.done !== true || okStep.ok !== true || okStep.code !== 0) {
		throw new Error('Expected ok=true on valid password, got: ' + JSON.stringify(okStep));
	}

	// 2. Wrong password must preserve PAM failure message, NOT "Authentication cancelled"
	const badStep = await auth.submitPamResponse('alice', 'wrong-password');
	if (badStep.done !== true || badStep.ok !== false || badStep.code !== 7 || badStep.message !== 'Authentication failure') {
		throw new Error('Expected Authentication failure on wrong password, got: ' + JSON.stringify(badStep));
	}

	// 3. Multi-step 2FA conversation must surface second prompt and then succeed
	let seenInfo = '';
	const step1 = await auth.submitPamResponse('alice', 'two-factor', undefined, {
		onInfo: (txt) => { seenInfo = txt; }
	});
	if (step1.done !== false || step1.ok !== false || step1.promptStyle !== 'visible' || step1.promptText !== 'OTP code') {
		throw new Error('Expected second-factor prompt, got: ' + JSON.stringify(step1));
	}
	if (seenInfo !== 'Enter authenticator code') {
		throw new Error('Expected onInfo callback, got: ' + JSON.stringify(seenInfo));
	}
	const step2 = await auth.submitPamResponse('alice', '123456');
	if (step2.done !== true || step2.ok !== true || step2.code !== 0) {
		throw new Error('Expected ok=true after 2FA, got: ' + JSON.stringify(step2));
	}

	// 4. Explicit cancelPamConversation() must still resolve pending promise with "Authentication cancelled"
	const pending = auth.submitPamResponse('alice', 'hang-for-cancel');
	GLib.timeout_add(GLib.PRIORITY_DEFAULT, 80, () => {
		auth.cancelPamConversation();
		return GLib.SOURCE_REMOVE;
	});
	const cancelledStep = await pending;
	if (cancelledStep.done !== true || cancelledStep.ok !== false || cancelledStep.message !== 'Authentication cancelled') {
		throw new Error('Expected Authentication cancelled on explicit cancel, got: ' + JSON.stringify(cancelledStep));
	}

	print('PAM_AUTH_TEST_OK');
}

run()
	.then(() => loop.quit())
	.catch((err) => {
		printerr('PAM_AUTH_TEST_FAIL: ' + String(err) + '\\n' + (err?.stack || ''));
		loop.quit();
		imports.system.exit(1);
	});

loop.run();
`;
		await fs.writeFile(driverPath, driverSource, 'utf8');

		const res = spawnSync('gjs', ['-m', driverPath], {
			encoding: 'utf8',
			timeout: 15000,
			env: {
				...process.env,
				LD_PRELOAD: '',
				SHELL_NATIVE_DIR: nativeDir
			}
		});

		assert.equal(
			res.status,
			0,
			`GJS PAM auth test failed (exit ${res.status})\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
		);
		assert.doesNotMatch(
			String(res.stderr || ''),
			/(CRITICAL|assertion .* failed)/i,
			`Unexpected GLib/GJS assertion on stderr:\n${res.stderr}`
		);
		assert.match(String(res.stdout), /PAM_AUTH_TEST_OK/);
	} finally {
		await fs.rm(tmpDir, { recursive: true, force: true });
	}
});
