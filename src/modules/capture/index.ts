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
				label: 'Capture & OSD',
				description: 'Screenshot/recording folders, OCR language, and OSD steps',
				icon: 'screenshot_region',
				order: 50
			}
		],
		groups: [
			{
				id: 'capture-output',
				page: 'workspace/capture',
				title: 'Screenshots, Recording & OCR',
				order: 10,
				fields: [
					owned.path('screenshotsDir', '~/Pictures/Screenshots', {
						label: 'Screenshots Folder',
						description: 'Directory where saved screenshots are stored',
						icon: 'photo_library',
						placeholder: '~/Pictures/Screenshots',
						keywords: ['capture', 'screenshots', 'folder', 'directory', 'path']
					}),
					owned.path('recordingsDir', '~/Videos/Recordings', {
						label: 'Recordings Folder',
						description: 'Directory where screen recordings are saved',
						icon: 'video_library',
						placeholder: '~/Videos/Recordings',
						keywords: ['capture', 'recordings', 'video', 'folder', 'directory', 'path']
					}),
					owned.select(
						'recorder',
						'auto',
						[
							{ value: 'auto', label: 'Auto' },
							{ value: 'gpu-screen-recorder', label: 'gpu-screen-recorder' },
							{ value: 'wf-recorder', label: 'wf-recorder' }
						],
						{
							label: 'Screen Recorder Backend',
							description: 'Preferred Wayland screen recording backend',
							icon: 'videocam',
							keywords: ['capture', 'recorder', 'gpu-screen-recorder', 'wf-recorder', 'video']
						}
					),
					owned.text('ocrLang', 'eng', {
						label: 'OCR Language',
						description: 'Tesseract language code(s) for text extraction (e.g. eng, eng+ara)',
						icon: 'document_scanner',
						placeholder: 'eng',
						keywords: ['capture', 'ocr', 'tesseract', 'language', 'text']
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
