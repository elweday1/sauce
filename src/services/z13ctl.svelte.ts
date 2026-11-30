/**
 * Auto-detected ASUS ROG Flow Z13 (`z13ctl`) Hardware Telemetry & Control Service.
 *
 * Zero-overhead when `z13ctl` is not installed; zero idle polling when installed
 * (refreshes on-demand when Battery popover maps, after user actions, or on wake from sleep).
 */

import { execAsync, getGI } from 'svelte-gjs';
import { toast } from './toast.svelte.ts';

export type Z13ProfileName = 'quiet' | 'balanced' | 'performance';

export interface Z13Status {
	apuTempC: number | null;
	fanRpm: number | null;
	fanMode: string;
	profile: string;
	tdpSummary: string;
	batteryLimit: number | null;
}

function parseZ13Status(text: string): Z13Status {
	const apuMatch = text.match(/APU:\s*(\d+)\s*°?C/i);
	const fanMatch = text.match(/Fans:\s*(\d+)\s*RPM(?:,\s*mode:\s*([^\n]+))?/i);
	const profMatch = text.match(/Profile:\s*([a-zA-Z0-9._-]+)/i);
	const tdpMatch = text.match(/TDP:\s*(\d+W)\s*\(PL1\)\s*\/\s*(\d+W)\s*\(PL2\)/i);
	const limMatch = text.match(/limit:\s*(\d+)%/i);

	return {
		apuTempC: apuMatch ? Number(apuMatch[1]) : null,
		fanRpm: fanMatch ? Number(fanMatch[1]) : null,
		fanMode: fanMatch?.[2]?.trim() ?? '',
		profile: profMatch?.[1]?.trim() ?? '',
		tdpSummary: tdpMatch ? `${tdpMatch[1]} / ${tdpMatch[2]}` : '',
		batteryLimit: limMatch ? Number(limMatch[1]) : null
	};
}

export class Z13CtlService {
	readonly available: boolean;
	status = $state<Z13Status>({
		apuTempC: null,
		fanRpm: null,
		fanMode: '',
		profile: '',
		tdpSummary: '',
		batteryLimit: null
	});
	busy = $state(false);

	constructor() {
		const GLib = getGI('GLib', '2.0');
		this.available = Boolean(GLib?.find_program_in_path?.('z13ctl'));
		if (this.available) {
			void this.refresh();
		}
	}

	async refresh(): Promise<void> {
		if (!this.available) return;
		try {
			const out = await execAsync(['z13ctl', 'status']);
			this.status = parseZ13Status(out);
		} catch {
			// ignore transient error
		}
	}

	async setBatteryLimit(limit: 80 | 100): Promise<void> {
		if (!this.available || this.busy) return;
		this.busy = true;
		const prev = this.status.batteryLimit;
		this.status = { ...this.status, batteryLimit: limit };
		try {
			await execAsync(['z13ctl', 'batterylimit', '--set', String(limit)]);
			toast.info(
				'Battery Charge Limit',
				limit < 100 ? `Capped at ${limit}% for battery health` : 'Charging to 100% (Full)',
				2200
			);
			await this.refresh();
		} catch {
			this.status = { ...this.status, batteryLimit: prev };
			toast.warn('Charge Limit', 'Failed to update z13ctl battery limit');
		} finally {
			this.busy = false;
		}
	}

	async toggleBatteryLimit(): Promise<void> {
		const next: 80 | 100 = (this.status.batteryLimit ?? 100) <= 85 ? 100 : 80;
		await this.setBatteryLimit(next);
	}

	async setProfile(profile: Z13ProfileName): Promise<void> {
		if (!this.available) return;
		this.status = { ...this.status, profile };
		try {
			await execAsync(['z13ctl', 'profile', '--set', profile]);
			await this.refresh();
		} catch {
			// ignore
		}
	}
}

export const z13 = new Z13CtlService();
