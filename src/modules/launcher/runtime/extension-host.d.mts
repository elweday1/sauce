export interface ExtensionHostAttachOptions {
	send?: (msg: Record<string, unknown>) => void;
}

export interface AttachedExtensionHost {
	handleMessage(msg: Record<string, unknown>): boolean;
	dispose(): void;
}

export function attachExtensionHost(options?: ExtensionHostAttachOptions): AttachedExtensionHost;
