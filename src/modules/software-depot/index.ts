import { live, type ModuleBehavior } from '#host';
import { depotEngine } from './depot-engine.svelte.ts';

export const softwareDepotModule: ModuleBehavior = {
	surfaces: {
		inline: () => import('./DepotPill.svelte'),
		card: () => import('./DepotCard.svelte'),
		detail: () => import('./DepotPanel.svelte')
	},

	start(ctx) {
		return depotEngine.start(ctx);
	},

	settings: {
		moduleId: 'software-depot',
		page: 'system/software-depot',
		pages: [
			{
				id: 'system/software-depot',
				category: 'system',
				label: 'Software Depot',
				description: 'System RPM, Flatpak, and firmware updates with Flathub discovery',
				icon: 'deployed_code_update',
				order: 5
			}
		],
		groups: [
			{
				id: 'depot-actions',
				page: 'system/software-depot',
				title: 'Quick Actions',
				order: 10,
				fields: [
					live.action('refresh', {
						label: 'Check for Updates',
						description: 'Scan DNF5/DNF, Flatpak, and fwupd for available updates',
						icon: 'refresh',
						actionLabel: 'Check Now',
						onAction: async () => {
							await depotEngine.refresh(true);
						},
						keywords: ['software', 'updates', 'dnf', 'flatpak', 'firmware', 'depot']
					}),
					live.action('updateAll', {
						label: 'Install All Pending Updates',
						description: 'Apply all pending Flatpak, system, and firmware updates in-UI',
						icon: 'deployed_code_update',
						actionLabel: 'Update All',
						onAction: async () => {
							await depotEngine.updateAll();
						},
						keywords: ['upgrade', 'install', 'software', 'depot']
					})
				]
			}
		]
	},

	ipc() {
		return {
			status() {
				return {
					checking: depotEngine.checking,
					busy: depotEngine.busy,
					busyLabel: depotEngine.busyLabel,
					totalCount: depotEngine.totalCount,
					systemCount: depotEngine.systemCount,
					flatpakCount: depotEngine.flatpakCount,
					firmwareCount: depotEngine.firmwareCount,
					lastCheckedMs: depotEngine.lastCheckedMs
				};
			},
			async refresh() {
				const count = await depotEngine.refresh(true);
				return { totalCount: count };
			},
			async updateAll() {
				const ok = await depotEngine.updateAll();
				return { ok, remaining: depotEngine.totalCount };
			},
			async search(...words: string[]) {
				await depotEngine.searchFlathub(words.join(' '));
				return depotEngine.searchResults;
			}
		};
	}
};

export default softwareDepotModule;
