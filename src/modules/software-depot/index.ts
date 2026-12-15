import { defineSettings, type ModuleBehavior } from '#host';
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

	settings: defineSettings({
		moduleId: 'software-depot',
		page: 'system/software-depot',
		pageSummary: () => {
			if (depotEngine.busy) return depotEngine.busyLabel || 'Updating software…';
			if (depotEngine.checking) return 'Checking for updates…';
			if (depotEngine.lastCheckedMs === null) return null;
			const count = depotEngine.totalCount;
			if (count === 0) return 'Up to date';
			return `${count} update${count === 1 ? '' : 's'} available`;
		},
		pages: [
			{
				id: 'system/software-depot',
				category: 'system',
				label: 'Software Depot',
				description: 'System RPM, Flatpak, and firmware updates with Flathub discovery',
				icon: 'deployed_code_update',
				order: 5,
				keywords: [
					'software',
					'software depot',
					'updates',
					'update',
					'upgrade',
					'packages',
					'dnf',
					'dnf5',
					'rpm',
					'flatpak',
					'flathub',
					'firmware',
					'fwupd',
					'install',
					'apps'
				],
				relatedPages: ['system/apps', 'system/modules']
			}
		],
		panes: [
			{
				id: 'software-depot-panel',
				page: 'system/software-depot',
				title: 'Software Depot',
				order: 10,
				searchEntries: [
					{
						id: 'check-updates',
						title: 'Check for Updates',
						description: 'Scan DNF5/DNF, Flatpak, and fwupd for available system, app, and firmware updates',
						keywords: ['check', 'refresh', 'scan', 'updates', 'dnf', 'dnf5', 'flatpak', 'firmware', 'fwupd', 'depot']
					},
					{
						id: 'update-all',
						title: 'Pending Updates & Update All',
						description: 'Filter by system, Flatpak, or firmware and install individual or all pending updates',
						keywords: ['update all', 'upgrade', 'install', 'pending', 'rpm', 'system', 'flatpak', 'firmware', 'software']
					},
					{
						id: 'flathub-discover',
						title: 'Discover Flathub Apps',
						description: 'Search Flathub and install Flatpak applications in one click',
						keywords: ['flathub', 'flatpak', 'discover', 'search', 'install', 'app store', 'applications']
					},
					{
						id: 'depot-log',
						title: 'Live Depot Activity Log',
						description: 'Streamed package manager output and active task cancellation',
						keywords: ['log', 'output', 'console', 'cancel', 'activity', 'stream']
					}
				],
				load: () => import('./DepotPanel.svelte').then((m) => m.default)
			}
		]
	}),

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
