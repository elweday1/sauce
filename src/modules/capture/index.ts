/**
 * Standalone Hardened Capture Module (`src/modules/capture/index.ts`).
 *
 * Pure executable `ModuleBehavior` hooks (static metadata & dependencies live in `manifest.json`).
 */

import { defineSettings, owned, type ModuleBehavior, type ModuleContext } from '#host';
import { captureEngine } from './capture-engine.svelte.ts';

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
				description: 'Screenshot and recording folders, screen recorder backend, and OCR language',
				icon: 'screenshot_region',
				order: 50,
				keywords: [
					'capture',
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
				title: 'Text Recognition (OCR)',
				description: 'Copy text from any region of the screen (requires tesseract)',
				order: 30,
				fields: [
					owned.text('ocrLang', 'eng', {
						label: 'OCR Language',
						description:
							'Tesseract language code(s) for text extraction, e.g. eng, deu, or eng+ara (language packs must be installed)',
						icon: 'document_scanner',
						placeholder: 'eng',
						keywords: ['capture', 'ocr', 'tesseract', 'language', 'text', 'recognition', 'copy text']
					})
				]
			}
		]
	}),

	start(ctx: ModuleContext) {
		const unbind = captureEngine.bindContext(ctx);
		const handleOpen = (payload: unknown) => {
			const opts =
				payload && typeof payload === 'object'
					? (payload as { mode?: unknown; scope?: unknown; annotate?: unknown })
					: {};
			const mode =
				opts.mode === 'record' ||
				opts.mode === 'ocr' ||
				opts.mode === 'qr' ||
				opts.mode === 'lens' ||
				opts.mode === 'screenshot'
					? opts.mode
					: 'screenshot';
			const scope =
				opts.scope === 'screen' || opts.scope === 'window' || opts.scope === 'region'
					? opts.scope
					: 'region';
			void captureEngine.openMode(mode, scope, Boolean(opts.annotate));
		};
		const offOpen = ctx.on('capture:open', handleOpen);
		const offShellScreenshot = ctx.on('shell:screenshot', handleOpen);
		const offClose = ctx.on('capture:close', () => {
			captureEngine.closeToolbar();
			captureEngine.cancelCountdown();
			captureEngine.cancelLensConfirm();
		});
		const offCloseAll = ctx.on('surface:close-all', () => {
			captureEngine.closeToolbar();
			captureEngine.cancelCountdown();
			captureEngine.cancelLensConfirm();
		});
		const offStopRec = ctx.on('capture:stop-recording', () => {
			captureEngine.stopRecording();
		});
		return () => {
			offOpen();
			offShellScreenshot();
			offClose();
			offCloseAll();
			offStopRec();
			unbind();
		};
	},

	ipc() {
		return {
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
				await captureEngine.openMode('ocr', 'region');
				return { open: captureEngine.toolbarOpen, mode: 'ocr' };
			},

			async qr() {
				await captureEngine.openMode('qr', 'region');
				return { open: captureEngine.toolbarOpen, mode: 'qr' };
			},

			async lens() {
				await captureEngine.openMode('lens', 'region');
				return { open: captureEngine.toolbarOpen, mode: 'lens' };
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
