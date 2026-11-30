import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildGjsBundle } from 'svelte-gjs/esbuild';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');

const distDir = path.join(root, 'dist');
await fs.mkdir(distDir, { recursive: true });

const dev = process.argv.includes('--dev');

// 1. Build main Svelte 5 + GJS shell bundle
await buildGjsBundle({
	entryPoint: path.join(root, 'src', 'main.ts'),
	outfile: path.join(distDir, 'shell.js'),
	dev,
	async: true
});
console.log(`Built shell bundle: dist/shell.js${dev ? ' (dev)' : ''}`);

// 2. Compile tiny native Wayland ext-idle-notify-v1 helper (0.00% CPU idle monitor)
const idleXml = '/usr/share/wayland-protocols/staging/ext-idle-notify/ext-idle-notify-v1.xml';
try {
	await fs.access(idleXml);
	const nativeOut = path.join(distDir, 'native');
	const genDir = path.join(nativeOut, 'gen');
	await fs.mkdir(genDir, { recursive: true });

	const hdr = path.join(genDir, 'ext-idle-notify-v1-client-protocol.h');
	const src = path.join(genDir, 'ext-idle-notify-v1-protocol.c');
	await execFileAsync('wayland-scanner', ['client-header', idleXml, hdr]);
	await execFileAsync('wayland-scanner', ['private-code', idleXml, src]);

	const { stdout: cflagsStr } = await execFileAsync('pkg-config', ['--cflags', 'wayland-client']);
	const { stdout: libsStr } = await execFileAsync('pkg-config', ['--libs', 'wayland-client']);

	await execFileAsync('gcc', [
		'-O2',
		'-Wall',
		'-Wextra',
		`-I${genDir}`,
		...cflagsStr.trim().split(/\s+/).filter(Boolean),
		path.join(root, 'native', 'shell_idle.c'),
		src,
		'-o',
		path.join(nativeOut, 'shell-idle'),
		...libsStr.trim().split(/\s+/).filter(Boolean)
	]);
	console.log('Built native idle helper: dist/native/shell-idle');
} catch (err) {
	console.warn('[shell] Skipping native shell-idle build:', err.message);
}

// 3. Compile tiny native libpam verifier (dist/native/shell-pam)
try {
	const nativeOut = path.join(distDir, 'native');
	await fs.mkdir(nativeOut, { recursive: true });
	await execFileAsync('gcc', [
		'-O2',
		'-Wall',
		'-Wextra',
		path.join(root, 'native', 'shell_pam.c'),
		'-o',
		path.join(nativeOut, 'shell-pam'),
		'-ldl'
	]);
	console.log('Built native PAM helper: dist/native/shell-pam');
} catch (err) {
	console.warn('[shell] Skipping native shell-pam build:', err.message);
}

// 4. Compile tiny native Wayland zwlr_gamma_control_manager_v1 brightness & Night Light helper (dist/native/shell-gamma)
try {
	const gammaXml = path.join(root, 'native', 'protocols', 'wlr-gamma-control-unstable-v1.xml');
	await fs.access(gammaXml);
	const nativeOut = path.join(distDir, 'native');
	const genDir = path.join(nativeOut, 'gen');
	await fs.mkdir(genDir, { recursive: true });

	const hdr = path.join(genDir, 'wlr-gamma-control-unstable-v1-client-protocol.h');
	const src = path.join(genDir, 'wlr-gamma-control-unstable-v1-protocol.c');
	await execFileAsync('wayland-scanner', ['client-header', gammaXml, hdr]);
	await execFileAsync('wayland-scanner', ['private-code', gammaXml, src]);

	const { stdout: cflagsStr } = await execFileAsync('pkg-config', ['--cflags', 'wayland-client']);
	const { stdout: libsStr } = await execFileAsync('pkg-config', ['--libs', 'wayland-client']);

	await execFileAsync('gcc', [
		'-O2',
		'-Wall',
		'-Wextra',
		`-I${genDir}`,
		...cflagsStr.trim().split(/\s+/).filter(Boolean),
		path.join(root, 'native', 'shell_gamma.c'),
		src,
		'-o',
		path.join(nativeOut, 'shell-gamma'),
		...libsStr.trim().split(/\s+/).filter(Boolean),
		'-lm'
	]);
	console.log('Built native gamma helper: dist/native/shell-gamma');
} catch (err) {
	console.warn('[shell] Skipping native shell-gamma build:', err.message);
}

// 5. Compile native C `shell-ipc` CLI client (~1.5ms startup vs ~140ms for Node.js)
try {
	const ipcSrc = path.join(root, 'bin', 'shell-ipc.c');
	await fs.access(ipcSrc);
	await execFileAsync('gcc', ['-O2', '-Wall', '-Wextra', ipcSrc, '-o', path.join(root, 'bin', 'shell-ipc')]);
	console.log('Built native IPC client: bin/shell-ipc');
} catch (err) {
	console.warn('[shell] Skipping native shell-ipc build:', err.message);
}
