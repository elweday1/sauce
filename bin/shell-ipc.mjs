#!/usr/bin/env node
/**
 * Fast Unix Domain Socket IPC CLI client for `shell`.
 *
 * Usage:
 *   shell-ipc list
 *   shell-ipc ping
 *   shell-ipc status
 *   shell-ipc call <target> <function> [args...]
 */

import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

function getSocketPath() {
	if (process.env.SHELL_IPC_SOCK) return process.env.SHELL_IPC_SOCK;
	const runtimeDir = process.env.XDG_RUNTIME_DIR || os.tmpdir();
	return path.join(runtimeDir, 'shell.sock');
}

function sendIpc(payload) {
	return new Promise((resolve, reject) => {
		const sockPath = getSocketPath();
		const client = net.createConnection({ path: sockPath });
		let buf = '';

		const timer = setTimeout(() => {
			client.destroy();
			reject(new Error(`IPC timeout waiting for shell at ${sockPath}`));
		}, 4000);

		client.on('connect', () => {
			client.write(JSON.stringify(payload) + '\n');
		});

		client.on('data', (chunk) => {
			buf += chunk.toString('utf8');
			const nl = buf.indexOf('\n');
			if (nl !== -1) {
				clearTimeout(timer);
				const line = buf.slice(0, nl);
				client.end();
				try {
					resolve(JSON.parse(line));
				} catch (err) {
					reject(new Error(`Invalid IPC response: ${line}`));
				}
			}
		});

		client.on('error', (err) => {
			clearTimeout(timer);
			reject(new Error(`Cannot connect to shell IPC (${sockPath}): ${err.message}`));
		});
	});
}

function printUsage() {
	console.log(`Usage:
  shell-ipc list
  shell-ipc ping
  shell-ipc status
  shell-ipc call <target> <function> [args...]`);
}

async function main() {
	const args = process.argv.slice(2);
	const cmd = args[0];

	if (!cmd || cmd === '-h' || cmd === '--help' || cmd === 'help') {
		printUsage();
		process.exit(0);
	}

	let req;
	if (cmd === 'list') {
		req = { target: '__list__', fn: '' };
	} else if (cmd === 'ping') {
		req = { target: 'shell', fn: 'ping', args: [] };
	} else if (cmd === 'status') {
		req = { target: 'shell', fn: 'status', args: [] };
	} else if (cmd === 'call') {
		const target = args[1];
		const fn = args[2];
		if (!target || !fn) {
			printUsage();
			process.exit(2);
		}
		req = { target, fn, args: args.slice(3) };
	} else {
		// Shorthand: `shell-ipc <target> <fn> [args...]`
		const fn = args[1];
		if (!fn) {
			printUsage();
			process.exit(2);
		}
		req = { target: cmd, fn, args: args.slice(2) };
	}

	try {
		const resp = await sendIpc(req);
		if (!resp.ok) {
			console.error(resp.error || 'IPC call failed');
			process.exit(1);
		}
		if (cmd === 'list' && resp.result && typeof resp.result === 'object') {
			console.log('Usage: shell-ipc call <target> <function> [args...]\n\nTargets:');
			for (const [target, fns] of Object.entries(resp.result)) {
				console.log(`  ${target.padEnd(16)} ${Array.isArray(fns) ? fns.join(', ') : ''}`);
			}
		} else if (typeof resp.result === 'string') {
			console.log(resp.result);
		} else {
			console.log(JSON.stringify(resp.result, null, 2));
		}
	} catch (err) {
		console.error(err.message);
		process.exit(1);
	}
}

main();
