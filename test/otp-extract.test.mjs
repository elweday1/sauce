import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

async function loadOtpExtractor() {
	const result = await esbuild.build({
		entryPoints: [path.join(root, 'src/modules/notifications/otp-extract.ts')],
		bundle: true,
		format: 'esm',
		platform: 'neutral',
		write: false
	});
	const tmpFile = path.join(os.tmpdir(), `otp-extract-${process.pid}-${Date.now()}.mjs`);
	fs.writeFileSync(tmpFile, result.outputFiles[0].text, 'utf8');
	try {
		return await import(pathToFileURL(tmpFile).href);
	} finally {
		fs.unlinkSync(tmpFile);
	}
}

const { extractOtpCode } = await loadOtpExtractor();

test('extracts WebOTP domain-bound codes cleanly', () => {
	const res = extractOtpCode('GitHub', 'Your GitHub code\n\n@github.com #482913');
	assert.ok(res);
	assert.equal(res.code, '482913');
	assert.equal(res.display, '482913');
	assert.ok(res.confidence >= 0.95);
});

test('extracts known service-prefixed codes (G-, WA-, FB-) stripping prefix for clipboard', () => {
	const google = extractOtpCode('Messages', 'G-482910 is your Google verification code.');
	assert.ok(google);
	assert.equal(google.code, '482910');
	assert.equal(google.display, 'G-482910');

	const wa = extractOtpCode('WhatsApp', 'WhatsApp code WA-719204');
	assert.ok(wa);
	assert.equal(wa.code, '719204');
	assert.equal(wa.display, 'WA-719204');
});

test('extracts contiguous and grouped numeric codes near verification context', () => {
	const std = extractOtpCode('Discord', 'Your verification code is 849201. Do not share it.');
	assert.equal(std?.code, '849201');

	const dashed = extractOtpCode('Signal', 'Enter verification code: 123-456');
	assert.equal(dashed?.code, '123456');
	assert.equal(dashed?.display, '123-456');

	const spaced = extractOtpCode('Apple ID', 'Use passcode 904 312 to sign in.');
	assert.equal(spaced?.code, '904312');
	assert.equal(spaced?.display, '904 312');

	const multiline = extractOtpCode('Security Alert', 'Your one-time code:\n\n731940\n\nExpires in 10 min');
	assert.equal(multiline?.code, '731940');

	const codeFirst = extractOtpCode('Auth', '552819 is your two-factor authentication code.');
	assert.equal(codeFirst?.code, '552819');
});

test('extracts mixed uppercase alphanumeric OTP only near strong cues', () => {
	const res = extractOtpCode('Stripe', 'Your login code: A7K9M2');
	assert.ok(res);
	assert.equal(res.code, 'A7K9M2');
});

test('extracts localized Arabic OTP notifications', () => {
	const res = extractOtpCode('رسالة تحقق', 'رمز التحقق الخاص بك هو 654321 للدخول');
	assert.ok(res);
	assert.equal(res.code, '654321');
});

test('ignores URL numeric IDs and still extracts real OTP in body', () => {
	const res = extractOtpCode(
		'Verify email',
		'Click https://example.com/u/99887766/verify or enter OTP 445566'
	);
	assert.ok(res);
	assert.equal(res.code, '445566');
});

test('ignores card ending / year noise while picking real OTP in same message', () => {
	const res = extractOtpCode(
		'Bank Security',
		'Card ending in 4821 attempted login in 2026. Your OTP is 918273.'
	);
	assert.ok(res);
	assert.equal(res.code, '918273');
});

test('rejects order, tracking, balance, date, phone, PR/issue, and bare year false positives', () => {
	assert.equal(
		extractOtpCode('Amazon', 'Your order #592031 has shipped. Verify delivery status online.'),
		null
	);
	assert.equal(
		extractOtpCode('DHL', 'Tracking number 83920145 for your shipment confirmation.'),
		null
	);
	assert.equal(
		extractOtpCode('Bank Alert', 'Your account balance is $5400.00 after confirmation.'),
		null
	);
	assert.equal(
		extractOtpCode('Bank Alert', 'Sign-in attempt with card ending in 4821 was blocked.'),
		null
	);
	assert.equal(
		extractOtpCode('Calendar Auth', 'Login confirmation at 14:30:00 on 2026-12-12 and 12/31/2026.'),
		null
	);
	assert.equal(
		extractOtpCode('Support Verification', 'Call +1-555-234-5678 ext 4021 to verify your account.'),
		null
	);
	assert.equal(
		extractOtpCode('GitHub', 'PR #4821 merged: fix login verification flow (issue #1234)'),
		null
	);
	assert.equal(
		extractOtpCode('Security Notice', 'Authentication code valid until 2026.'),
		null
	);
	assert.equal(
		extractOtpCode('Link', 'Verify via https://example.com/auth/123456/confirm'),
		null
	);
	assert.equal(
		extractOtpCode('Theme Updated', 'Primary color #FF5500 applied for pin'),
		null
	);
});
