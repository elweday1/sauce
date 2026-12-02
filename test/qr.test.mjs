import assert from 'node:assert/strict';
import test from 'node:test';
import esbuild from 'esbuild';

async function loadTsModule(entryPath) {
	const out = await esbuild.build({
		entryPoints: [entryPath],
		bundle: true,
		format: 'esm',
		write: false,
		platform: 'node'
	});
	const code = out.outputFiles[0].text;
	const b64 = Buffer.from(code).toString('base64');
	return await import(`data:text/javascript;base64,${b64}`);
}

test('9. Pure-TS QR encoder builds valid ISO-18004 matrices and escapes Wi-Fi payloads', async () => {
	const { generateQrMatrix, buildWifiQrString } = await loadTsModule('src/ui/lib/qr.ts');

	const payload = buildWifiQrString('Glide_Resident', 'My;Pass:Word', 'WPA2');
	assert.equal(payload, 'WIFI:T:WPA;S:Glide_Resident;P:My\\;Pass\\:Word;;');

	const openPayload = buildWifiQrString('CafeWifi', '', '');
	assert.equal(openPayload, 'WIFI:T:nopass;S:CafeWifi;;');

	const qr = generateQrMatrix(payload);
	assert.ok(qr, 'Expected QR matrix to be generated');
	assert.ok(qr.size >= 25 && (qr.size - 17) % 4 === 0, 'Valid QR version size');
	assert.equal(qr.modules.length, qr.size);
	assert.equal(qr.modules[0].length, qr.size);

	// Verify 7x7 finder corners are solid dark outer rings & center 3x3
	assert.equal(qr.modules[0][0], true);
	assert.equal(qr.modules[3][3], true);
	assert.equal(qr.modules[1][1], false);
	assert.equal(qr.modules[0][qr.size - 1], true);
	assert.equal(qr.modules[qr.size - 1][0], true);
	// Fixed dark module at (size - 8, 8)
	assert.equal(qr.modules[qr.size - 8][8], true);
});
