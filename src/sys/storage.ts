import {
	createSchemaStore,
	getCacheDir,
	getConfigDir,
	getDataDir,
	getStateDir,
	JsonStore,
	KeyringStore,
	writeJsonAtomicAsync,
	type JsonStoreOptions,
	type KeyringStoreOptions,
	type SchemaKeyDef,
	type SchemaStoreFields,
	type StorageFsAdapter
} from '#gtk';

export {
	createSchemaStore,
	getCacheDir,
	getConfigDir,
	getDataDir,
	getStateDir,
	JsonStore,
	KeyringStore,
	writeJsonAtomicAsync
};
export type {
	JsonStoreOptions,
	KeyringStoreOptions,
	SchemaKeyDef,
	SchemaStoreFields,
	StorageFsAdapter
};

const sharedKeyrings = new Map<string, KeyringStore>();

function getKeyring(service: string): KeyringStore {
	let store = sharedKeyrings.get(service);
	if (!store) {
		store = new KeyringStore({ namespace: service });
		sharedKeyrings.set(service, store);
	}
	return store;
}

/** OS Secret Service / Keyring credential API (falls back to memory only when Secret-1 is absent). */
export const secrets = {
	get(service: string, account: string): Promise<string | null> {
		return getKeyring(service).get(account);
	},
	set(service: string, account: string, secret: string, label?: string): Promise<void> {
		return getKeyring(service).set(account, secret, label);
	},
	delete(service: string, account: string): Promise<boolean> {
		return getKeyring(service).remove(account);
	}
};
