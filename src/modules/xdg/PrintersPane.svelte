<script lang="ts">
	/**
	 * CUPS Printers & Print Queue Management (`src/modules/xdg/PrintersPane.svelte`).
	 */
	import { onDestroy, onMount } from 'svelte';
	import { exec, which } from '#sys/process';
	import { MatIcon } from '#ui';
	import { scaleDuration } from '#ui/motion';

	async function runCmd(argv: string[]): Promise<string> {
		const res = await exec(argv);
		if (!res.ok) {
			throw new Error((res.stderr || res.stdout || `Command failed: ${argv.join(' ')}`).trim());
		}
		return res.stdout.trim();
	}

	interface PrinterEntry {
		readonly name: string;
		readonly state: 'idle' | 'printing' | 'paused';
		readonly detail: string;
		readonly isDefault: boolean;
		readonly jobs: number;
	}

	let printers = $state<PrinterEntry[]>([]);
	let cupsAvailable = $state(true);
	let busy = $state(false);
	let statusMsg = $state('');
	let destroyed = false;
	let refreshSeq = 0;

	onDestroy(() => {
		destroyed = true;
	});

	async function refreshPrinters(): Promise<void> {
		const seq = ++refreshSeq;
		busy = true;
		statusMsg = '';
		try {
			if (!which('lpstat')) {
				if (destroyed || seq !== refreshSeq) return;
				cupsAvailable = false;
				printers = [];
				return;
			}

			const schedOut = await runCmd(['lpstat', '-r']);
			if (destroyed || seq !== refreshSeq) return;
			if (!/is running/i.test(schedOut)) {
				cupsAvailable = false;
				printers = [];
				return;
			}

			const [pOut, dOut, jOut] = await Promise.all([
				runCmd(['lpstat', '-p']).catch(() => ''),
				runCmd(['lpstat', '-d']).catch(() => ''),
				runCmd(['lpstat', '-o']).catch(() => '')
			]);
			if (destroyed || seq !== refreshSeq) return;

			const defaultMatch = dOut.match(/:\s*(\S+)/);
			const defaultName = defaultMatch?.[1] ?? '';

			const jobCounts = new Map<string, number>();
			for (const line of jOut.split('\n')) {
				const trimmed = line.trim();
				if (!trimmed) continue;
				const jobId = trimmed.split(/\s+/)[0] ?? '';
				const lastDash = jobId.lastIndexOf('-');
				if (lastDash > 0) {
					const pName = jobId.slice(0, lastDash);
					jobCounts.set(pName, (jobCounts.get(pName) ?? 0) + 1);
				}
			}

			const parsed: PrinterEntry[] = [];
			for (const line of pOut.split('\n')) {
				const m = line.match(/^printer\s+(\S+)\s+(.+)$/i);
				if (!m) continue;
				const name = m[1]!;
				const rest = m[2]!.trim();
				const lower = rest.toLowerCase();
				const state: PrinterEntry['state'] = lower.includes('disabled')
					? 'paused'
					: lower.includes('printing')
						? 'printing'
						: 'idle';
				parsed.push({
					name,
					state,
					detail: rest.replace(/\.$/, ''),
					isDefault: name === defaultName,
					jobs: jobCounts.get(name) ?? 0
				});
			}
			printers = parsed;
			cupsAvailable = true;
		} catch {
			if (destroyed || seq !== refreshSeq) return;
			cupsAvailable = false;
			printers = [];
		} finally {
			if (!destroyed && seq === refreshSeq) {
				busy = false;
			}
		}
	}

	async function setDefault(name: string): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			await runCmd(['lpoptions', '-d', name]);
			if (!destroyed) await refreshPrinters();
		} catch (e: any) {
			if (!destroyed) {
				statusMsg = `Failed to set default printer: ${e?.message ?? e}`;
				busy = false;
			}
		}
	}

	async function togglePause(p: PrinterEntry): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			await runCmd([p.state === 'paused' ? 'cupsenable' : 'cupsdisable', p.name]);
			if (!destroyed) await refreshPrinters();
		} catch (e: any) {
			if (!destroyed) {
				statusMsg = `Could not update printer state: ${e?.message ?? e}`;
				busy = false;
			}
		}
	}

	async function clearQueue(name: string): Promise<void> {
		if (busy) return;
		busy = true;
		try {
			await runCmd(['cancel', '-a', name]);
			if (!destroyed) await refreshPrinters();
		} catch (e: any) {
			if (!destroyed) {
				statusMsg = `Could not clear print queue: ${e?.message ?? e}`;
				busy = false;
			}
		}
	}

	onMount(() => {
		void refreshPrinters();
	});
</script>

<box orientation="vertical" spacing={16} hexpand={true}>
	<adw-preferencesgroup
		title="Printers"
		description="CUPS printers, default destination, and active print queues"
	>
		<button
			type="header-suffix"
			class="m3-seg-btn"
			valign="center"
			focusable
			sensitive={!busy}
			onclick={() => void refreshPrinters()}
		>
			<box spacing={5} valign="center">
				<MatIcon name="refresh" size={14} />
				<label label="Refresh" />
			</box>
		</button>

		{#if busy && printers.length === 0}
			<box class="shell-card compact" orientation="vertical" spacing={8} halign="fill">
				<adw-spinner width-request={24} height-request={24} halign="center" />
				<label class="shell-pop-sub" halign="center">Checking CUPS printers…</label>
			</box>
		{:else if !cupsAvailable}
			<adw-statuspage
				class="compact"
				icon-name="printer-symbolic"
				title="CUPS Print Service Unavailable"
				description="Install and enable cups.service to manage printers."
			/>
		{:else if printers.length === 0}
			<adw-statuspage
				class="compact"
				icon-name="printer-symbolic"
				title="No Printers Configured"
				description="Connect a USB or network printer, or add one via CUPS (http://localhost:631)."
			/>
		{:else}
			{#each printers as p (p.name)}
				<adw-actionrow
					title={p.name}
					subtitle={`${p.state === 'paused' ? 'Paused' : p.state === 'printing' ? 'Printing' : 'Idle'}${p.jobs > 0 ? ` · ${p.jobs} job${p.jobs === 1 ? '' : 's'} queued` : ''}`}
				>
					<box
						type="prefix"
						class="m3-pref-icon-well"
						hexpand={false}
						vexpand={false}
						width-request={34}
						height-request={34}
						valign="center"
						halign="center"
					>
						<MatIcon name="print" size={17} center />
					</box>
					<box type="suffix" spacing={6} valign="center">
						{#if p.isDefault}
							<label label="Default" class="m3-prot-pill" />
						{:else}
							<button class="m3-seg-btn" focusable sensitive={!busy} onclick={() => void setDefault(p.name)}>
								<label label="Set Default" />
							</button>
						{/if}
						{#if p.jobs > 0}
							<button class="m3-seg-btn" focusable sensitive={!busy} onclick={() => void clearQueue(p.name)}>
								<label label="Clear Queue" />
							</button>
						{/if}
						<button class="m3-seg-btn" focusable sensitive={!busy} onclick={() => void togglePause(p)}>
							<label label={p.state === 'paused' ? 'Resume' : 'Pause'} />
						</button>
					</box>
				</adw-actionrow>
			{/each}
		{/if}
	</adw-preferencesgroup>

	<revealer
		reveal-child={Boolean(statusMsg)}
		transition-type="slide-down"
		transition-duration={scaleDuration(160)}
	>
		{#if statusMsg}
			<label label={statusMsg} xalign={0} class="m3-pref-desc" wrap />
		{/if}
	</revealer>
</box>
