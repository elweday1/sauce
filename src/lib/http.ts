/**
 * Native async HTTP client backed by libsoup 3.0 (`Soup.Session`), eliminating `curl` subprocess spawns.
 * Falls back to `curl` only when running in a non-Soup environment (e.g. unit tests).
 */

import { execAsync, getGI } from 'svelte-gjs';

let sharedSession: any = null;

function getSoupSession(): any {
	if (sharedSession) return sharedSession;
	const Soup = getGI('Soup', '3.0');
	if (!Soup?.Session) return null;
	try {
		sharedSession = new Soup.Session({ timeout: 8 });
		return sharedSession;
	} catch {
		return null;
	}
}

export async function fetchText(url: string, timeoutSec = 8): Promise<string> {
	const Soup = getGI('Soup', '3.0');
	const GLib = getGI('GLib', '2.0');
	const session = getSoupSession();

	if (session && Soup?.Message && GLib) {
		return new Promise<string>((resolve, reject) => {
			try {
				const msg = Soup.Message.new('GET', url);
				if (!msg) {
					reject(new Error(`Invalid URL: ${url}`));
					return;
				}
				session.timeout = timeoutSec;
				session.send_and_read_async(
					msg,
					GLib.PRIORITY_DEFAULT ?? 0,
					null,
					(_s: any, res: any) => {
						try {
							const bytes = session.send_and_read_finish(res);
							const status = msg.get_status?.() ?? 200;
							if (status < 200 || status >= 300) {
								reject(new Error(`HTTP ${status} for ${url}`));
								return;
							}
							const data = bytes?.get_data?.();
							resolve(data ? new TextDecoder('utf-8').decode(data) : '');
						} catch (err) {
							reject(err);
						}
					}
				);
			} catch (err) {
				reject(err);
			}
		});
	}

	return execAsync(['curl', '-fsS', '--max-time', String(timeoutSec), url]);
}

export async function fetchJson<T = any>(url: string, timeoutSec = 8): Promise<T> {
	const raw = await fetchText(url, timeoutSec);
	return JSON.parse(raw) as T;
}
