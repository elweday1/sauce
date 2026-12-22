/**
 * Standalone Hardened Capture Module (`src/modules/capture/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { captureEngine } from './capture-engine.svelte.ts';
import { colorPickerModule, getColorPickerStore } from './color-picker/index.ts';
import { TRANSLATE_LANGUAGES } from './translate.ts';

function isCaptureSurfaceActive(): boolean {
	return Boolean(
		captureEngine.toolbarOpen ||
			captureEngine.countdownRemaining > 0 ||
			captureEngine.recording ||
			captureEngine.thumbnail !== null ||
			captureEngine.feedback !== null ||
			captureEngine.pinnedSnips.length > 0 ||
			captureEngine.lensUploading
	);
}

function watchCaptureFields(
	fields: readonly (keyof typeof captureEngine)[],
	onChange: () => void
): () => void {
	const restores: Array<() => void> = [];
	const proto = Object.getPrototypeOf(captureEngine) as object | null;
	for (const key of fields) {
		const ownDesc = Object.getOwnPropertyDescriptor(captureEngine, key);
		const protoDesc = proto ? Object.getOwnPropertyDescriptor(proto, key) : undefined;
		if (protoDesc && protoDesc.configurable && (protoDesc.get || protoDesc.set)) {
			Object.defineProperty(captureEngine, key, {
				configurable: true,
				enumerable: protoDesc.enumerable,
				...(protoDesc.get ? { get: () => protoDesc.get!.call(captureEngine) } : {}),
				...(protoDesc.set
					? {
							set: (value: unknown) => {
								protoDesc.set!.call(captureEngine, value);
								onChange();
							}
						}
					: {})
			});
			restores.push(() => {
				if (ownDesc) Object.defineProperty(captureEngine, key, ownDesc);
				else Reflect.deleteProperty(captureEngine, key);
			});
		} else if (ownDesc && ownDesc.configurable && 'value' in ownDesc && ownDesc.writable) {
			let current = ownDesc.value;
			Object.defineProperty(captureEngine, key, {
				configurable: true,
				enumerable: ownDesc.enumerable,
				get: () => current,
				set: (value: unknown) => {
					current = value;
					onChange();
				}
			});
			restores.push(() => Object.defineProperty(captureEngine, key, ownDesc));
		}
	}
	return () => {
		for (let i = restores.length - 1; i >= 0; i--) restores[i]!();
	};
}

export const captureModule: ModuleBehavior = {
	surfaces: {
		overlay: () => import('./CaptureOverlay.svelte'),
		tile: () => import('./CaptureTile.svelte')
	},

	style: () => import('./style.css').then((m) => m.default),

	settings: defineSettings({
		moduleId: 'capture',
		page: 'workspace/capture',
		pages: [
			{
				id: 'workspace/capture',
				category: 'workspace',
				label: 'Screenshots & Recording',
				description: 'Screenshots, screen recording, and Scan (Live Text OCR, Translate, QR & Lens)',
				icon: 'screenshot_region',
				order: 50,
				keywords: [
					'capture',
					'lens',
					'visual lens',
					'live text',
					'translate',
					'pin',
					'screenshot',
					'screenshots',
					'screen recording',
					'video',
					'ocr',
					'tesseract',
					'qr',
					'region',
					'annotate'
				],
				relatedPages: ['workspace/notifications', 'hardware/storage', 'workspace/shortcuts']
			}
		],
		groups: [
			{
				id: 'capture-screenshots',
				page: 'workspace/capture',
				title: 'Screenshots',
				description: 'Where region, window, and full-screen captures are saved (applies to the next capture)',
				order: 10,
				fields: [
					owned.path('screenshotsDir', '~/Pictures/Screenshots', {
						label: 'Screenshots Folder',
						description: 'Directory where saved screenshots are stored (created if missing; `~` expands to your home)',
						icon: 'photo_library',
						placeholder: '~/Pictures/Screenshots',
						keywords: ['capture', 'screenshot', 'screenshots', 'folder', 'directory', 'path', 'save', 'pictures']
					})
				]
			},
			{
				id: 'capture-recording',
				page: 'workspace/capture',
				title: 'Screen Recording',
				description: 'Where recordings are saved and which tool records them (applies to the next recording)',
				order: 20,
				fields: [
					owned.path('recordingsDir', '~/Videos/Recordings', {
						label: 'Recordings Folder',
						description: 'Directory where screen recordings are saved (created if missing; `~` expands to your home)',
						icon: 'video_library',
						placeholder: '~/Videos/Recordings',
						keywords: ['capture', 'recording', 'recordings', 'video', 'folder', 'directory', 'path', 'save']
					}),
					owned.select(
						'recorder',
						'auto',
						[
							{ value: 'auto', label: 'Auto (prefer gpu-screen-recorder)' },
							{ value: 'gpu-screen-recorder', label: 'gpu-screen-recorder' },
							{ value: 'wf-recorder', label: 'wf-recorder' }
						],
						{
							label: 'Screen Recorder Backend',
							description:
								'Preferred Wayland recording tool; falls back to the other one if the preferred tool is not installed',
							icon: 'videocam',
							keywords: ['capture', 'recorder', 'record', 'gpu-screen-recorder', 'wf-recorder', 'video', 'backend', 'screencast']
						}
					)
				]
			},
			{
				id: 'capture-ocr',
				page: 'workspace/capture',
				title: 'Lens, OCR & Translate',
				description: 'Text extraction language and default in-place translation target (requires tesseract for OCR)',
				order: 30,
				fields: [
					owned.text('ocrLang', 'eng', {
						label: 'OCR Language',
						description:
							'Tesseract language code(s) for text extraction, e.g. eng, deu, or eng+ara (language packs must be installed)',
						icon: 'document_scanner',
						placeholder: 'eng',
						keywords: ['capture', 'lens', 'ocr', 'tesseract', 'language', 'text', 'recognition', 'copy text']
					}),
					owned.select(
						'translateLang',
						'en',
						TRANSLATE_LANGUAGES.map((l) => ({
							value: l.code,
							label: `${l.name} (${l.code})`
						})),
						{
							label: 'Default Translate Language',
							description: 'Default target language for in-place Lens text translation',
							icon: 'translate',
							keywords: ['lens', 'translate', 'language', 'ocr']
						}
					)
				]
			}
		]
	}),

	start(ctx: ModuleContext) {
		const syncSurface = () => {
			ctx.setSurfaceActive?.(isCaptureSurfaceActive());
		};
		const unbind = captureEngine.bindContext(ctx);
		const unwatch = watchCaptureFields(
			[
				'toolbarOpen',
				'countdownRemaining',
				'recording',
				'thumbnail',
				'feedback',
				'pinnedSnips',
				'lensUploading'
			],
			syncSurface
		);
		const handleOpen = (payload: unknown) => {
			const opts =
				payload && typeof payload === 'object'
					? (payload as { mode?: unknown; scope?: unknown; annotate?: unknown; scan?: unknown })
					: {};
			const wantScan =
				opts.mode === 'lens' ||
				opts.mode === 'ocr' ||
				opts.mode === 'qr' ||
				opts.mode === 'cts' ||
				Boolean(opts.scan);
			const mode = opts.mode === 'record' ? 'record' : 'screenshot';
			const rawScope =
				opts.scope === 'screen' || opts.scope === 'window' || opts.scope === 'region'
					? opts.scope
					: 'region';
			const scope = mode === 'screenshot' && wantScan && rawScope === 'window' ? 'region' : rawScope;
			void captureEngine.openMode(
				mode,
				scope,
				Boolean(opts.annotate),
				mode === 'screenshot' && wantScan
			);
		};
		const offOpen = ctx.on('capture:open', handleOpen);
		const offShellScreenshot = ctx.on('shell:screenshot', handleOpen);
		const offClose = ctx.on('capture:close', () => {
			captureEngine.closeToolbar();
			captureEngine.cancelCountdown();
		});
		const offCloseAll = ctx.on('surface:close-all', (payload) => {
			if (
				captureEngine.isDismissingCompeting() ||
				(payload &&
					typeof payload === 'object' &&
					(payload as { except?: unknown }).except === 'capture')
			) {
				return;
			}
			captureEngine.closeToolbar();
			captureEngine.cancelCountdown();
		});
		const offStopRec = ctx.on('capture:stop-recording', () => {
			captureEngine.stopRecording();
		});
		const stopColorPicker = colorPickerModule.start?.(ctx as any);
		syncSurface();
		return () => {
			if (typeof stopColorPicker === 'function') stopColorPicker();
			offOpen();
			offShellScreenshot();
			offClose();
			offCloseAll();
			offStopRec();
			unwatch();
			unbind();
		};
	},

	ipc(ctx) {
		const cpIpc =
			typeof colorPickerModule.ipc === 'function'
				? (colorPickerModule.ipc(ctx as any) as Record<string, any>)
				: null;
		if (cpIpc && typeof ctx?.registerIpc === 'function') {
			ctx.registerIpc(cpIpc, 'color-picker');
		}
		return {
			async 'pick-color'() {
				if (cpIpc?.pick) return cpIpc.pick();
				ctx.emit('color-picker:pick');
				return { picked: true };
			},

			'color-history'() {
				return getColorPickerStore().current;
			},
			async region(arg?: string) {
				await captureEngine.openMode('screenshot', 'region', arg === 'annotate' || arg === 'edit');
				return { open: captureEngine.toolbarOpen, mode: captureEngine.mode, scope: captureEngine.scope };
			},

			async window(arg?: string) {
				if (arg === 'now') {
					await captureEngine.captureWindowDirect(false);
					return { captured: 'window' };
				}
				await captureEngine.openMode('screenshot', 'window', arg === 'annotate' || arg === 'edit');
				return { open: captureEngine.toolbarOpen, mode: captureEngine.mode, scope: captureEngine.scope };
			},

			async screen(output?: string) {
				if (output === 'now') {
					const path = await captureEngine.captureScreenDirect();
					return { captured: 'screen', path };
				}
				if (output && output !== 'interactive') {
					const path = await captureEngine.captureScreenDirect(output);
					return { captured: 'screen', output, path };
				}
				await captureEngine.openMode('screenshot', 'screen', false);
				return { open: captureEngine.toolbarOpen, mode: captureEngine.mode, scope: captureEngine.scope };
			},

			async record(scopeArg?: string) {
				if (captureEngine.recording) {
					captureEngine.stopRecording();
					return { recording: false };
				}
				const scope = scopeArg === 'screen' ? 'screen' : 'region';
				await captureEngine.openMode('record', scope);
				return { open: captureEngine.toolbarOpen, mode: 'record', scope };
			},

			async ocr() {
				await captureEngine.openMode('screenshot', 'region', false, true);
				return {
					open: captureEngine.toolbarOpen,
					mode: captureEngine.mode,
					scanEnabled: captureEngine.scanEnabled
				};
			},

			async qr() {
				await captureEngine.openMode('screenshot', 'region', false, true);
				return {
					open: captureEngine.toolbarOpen,
					mode: captureEngine.mode,
					scanEnabled: captureEngine.scanEnabled
				};
			},

			async cts() {
				await captureEngine.openMode('screenshot', 'region', false, true);
				return {
					open: captureEngine.toolbarOpen,
					mode: captureEngine.mode,
					scanEnabled: captureEngine.scanEnabled
				};
			},

			async circle() {
				await captureEngine.openMode('screenshot', 'region', false, true);
				return {
					open: captureEngine.toolbarOpen,
					mode: captureEngine.mode,
					scanEnabled: captureEngine.scanEnabled
				};
			},

			'unpin-all'() {
				const closed = captureEngine.pinnedSnips.length;
				captureEngine.closeAllPinnedSnips();
				return { closed };
			},

			async lens() {
				await captureEngine.openMode('screenshot', 'region', false, true);
				return {
					open: captureEngine.toolbarOpen,
					mode: captureEngine.mode,
					scanEnabled: captureEngine.scanEnabled
				};
			},

			'stop-recording'() {
				const stopped = captureEngine.stopRecording();
				return { stopped, recording: captureEngine.recording };
			},

			status() {
				return {
					toolbarOpen: captureEngine.toolbarOpen,
					mode: captureEngine.mode,
					scope: captureEngine.scope,
					scanEnabled: captureEngine.scanEnabled,
					delaySec: captureEngine.delaySec,
					recording: captureEngine.recording,
					elapsedSec: captureEngine.elapsedSec,
					recordAudio: captureEngine.recordAudio,
					recordMic: captureEngine.recordMic,
					countdownRemaining: captureEngine.countdownRemaining
				};
			}
		};
	}
};

export default captureModule;
