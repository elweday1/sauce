<script lang="ts">
	/**
	 * CUPS Printers & Print Queue Management (`src/modules/xdg/PrintersPane.svelte`).
	 */
	import { onDestroy, onMount } from 'svelte';
	import { apps } from '#sys/desktop';
	import { exec, which } from '#sys/process';
	import { MatIcon } from '#ui';
	import StatusBanner, { type PaneStatus } from './StatusBanner.svelte';

	const C_LOCALE_ENV = { LC_ALL: 'C', LANG: 'C' } as const;

	async function runCmd(argv: string[], useCLocale = false): Promise<string> {
		const res = await exec(argv, useCLocale ? { env: C_LOCALE_ENV } : undefined);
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
	let status = $state<PaneStatus | null>(null);
	let destroyed = false;
	let refreshSeq = 0;

	onDestroy(() => {
		destroyed = true;
	});

	async function refreshPrinters(keepStatus = false): Promise<void> {
		const seq = ++refreshSeq;
		busy = true;
		if (!keepStatus) status = null;
		try {
			if (!which('lpstat')) {
				if (destroyed || seq !== refreshSeq) return;
				cupsAvailable = false;
				printers = [];
				return;
			}

			const schedOut = await runCmd(['lpstat', '-r'], true);
			if (destroyed || seq !== refreshSeq) return;
			if (!/is running/i.test(schedOut)) {
				cupsAvailable = false;
				printers = [];
				return;
			}

			const [pOut, dOut, jOut] = await Promise.all([
				runCmd(['lpstat', '-p'], true).catch(() => ''),
				runCmd(['lpstat', '-d'], true).catch(() => ''),
				runCmd(['lpstat', '-o'], true).catch(() => '')
			]);
			if (destroyed || seq !== refreshSeq) return;

			const defaultName = dOut.match(/:\s*(\S+)/)?.[1] ?? '';

			const jobCounts = new Map<string, number>();
			for (const line of jOut.split('\n')) {
				const jobId = line.trim().split(/\s+/)[0] ?? '';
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
				const state: PrinterEntry['state'] =
					lower.includes('disabled') || lower.includes('paused')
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
		} catch (e: any) {
			if (destroyed || seq !== refreshSeq) return;
			cupsAvailable = false;
			printers = [];
			if (!keepStatus) {
				status = { tone: 'warn', text: 'Could not query CUPS scheduler', detail: String(e?.message ?? e) };
			}
		} finally {
			if (!destroyed && seq === refreshSeq) busy = false;
		}
	}

	async function runPrinterAction(argv: string[], okText: string, errText: string): Promise<void> {
		if (busy) return;
		busy = true;
		status = null;
		try {
			await runCmd(argv, true);
			if (destroyed) return;
			status = { tone: 'success', text: okText };
			await refreshPrinters(true);
		} catch (e: any) {
			if (!destroyed) {
				status = { tone: 'danger', text: errText, detail: String(e?.message ?? e) };
				busy = false;
			}
		}
	}

	const setDefault = (name: string) =>
		runPrinterAction(['lpoptions', '-d', name], `Default printer set to "${name}"`, `Failed to set default printer "${name}"`);

	const togglePause = (p: PrinterEntry) => {
		const resuming = p.state === 'paused';
		return runPrinterAction(
			[resuming ? 'cupsenable' : 'cupsdisable', p.name],
			`${resuming ? 'Resumed' : 'Paused'} printer "${p.name}"`,
			`Could not ${resuming ? 'resume' : 'pause'} "${p.name}"`
		);
	};

	const clearQueue = (p: PrinterEntry) =>
		runPrinterAction(['cancel', '-a', p.name], `Cleared print queue for "${p.name}"`, `Could not clear print queue for "${p.name}"`);

	async function openCupsWeb(): Promise<void> {
		const ok = await apps.openUri('http://localhost:631');
		if (!ok && !destroyed) {
			status = {
				tone: 'danger',
				text: 'Could not open CUPS web interface',
				detail: 'Verify that cups.service is running and a default browser is configured.'
			};
		}
	}

	function printerSubtitle(p: PrinterEntry): string {
		const stateLabel = p.state === 'paused' ? 'Paused' : p.state === 'printing' ? 'Printing' : 'Idle';
		return `${stateLabel}${p.jobs > 0 ? ` · ${p.jobs} job${p.jobs === 1 ? '' : 's'} queued` : ''}`;
	}

	onMount(() => {
		void refreshPrinters();
	});
</script>

{#snippet actionBtn(label: string, ariaLabel: string, onclick: () => void)}
	<button class="shell-btn" focusable aria-label={ariaLabel} sensitive={!busy} {onclick}>
		<label {label} />
	</button>
{/snippet}

<box orientation="vertical" spacing={16} hexpand={true}>
	<StatusBanner {status} ondismiss={() => (status = null)} />

	<adw-preferencesgroup
		title="Printers"
		description="CUPS printers, default destination, and active print queues"
	>
		<box type="header-suffix" spacing={6} valign="center">
			{#if cupsAvailable}
				<button
					class="shell-btn ghost"
					valign="center"
					focusable
					aria-label="Open CUPS web interface"
					tooltip="Open CUPS web administration (http://localhost:631)"
					onclick={() => void openCupsWeb()}
				>
					<box spacing={5} valign="center">
						<MatIcon name="open_in_new" size={14} />
						<label label="CUPS Web UI" />
					</box>
				</button>
			{/if}
			<button
				class="shell-btn"
				valign="center"
				focusable
				aria-label="Refresh printers"
				sensitive={!busy}
				onclick={() => void refreshPrinters()}
			>
				<box spacing={5} valign="center">
					<MatIcon name="refresh" size={14} />
					<label label="Refresh" />
				</box>
			</button>
		</box>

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
				<adw-actionrow title={p.name} subtitle={printerSubtitle(p)} tooltip={p.detail}>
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
							{@render actionBtn('Set Default', `Set ${p.name} as default printer`, () => void setDefault(p.name))}
						{/if}
						{#if p.jobs > 0}
							{@render actionBtn('Clear Queue', `Clear print queue for ${p.name}`, () => void clearQueue(p))}
						{/if}
						{@render actionBtn(
							p.state === 'paused' ? 'Resume' : 'Pause',
							`${p.state === 'paused' ? 'Resume' : 'Pause'} printer ${p.name}`,
							() => void togglePause(p)
						)}
					</box>
				</adw-actionrow>
			{/each}
		{/if}
	</adw-preferencesgroup>
</box>
