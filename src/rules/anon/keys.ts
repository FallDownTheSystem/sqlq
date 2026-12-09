import { createHmac, hkdfSync, randomBytes } from 'crypto';
import { ProtectionError } from '../../errors.js';
import { readKeychainPassword, storeKeychainPassword } from '../../keychain.js';

/** Keychain account (service `sqlq`) that holds the anonymisation master key. */
export const ANON_KEY_ACCOUNT = 'anon-key';

export interface KeyStore {
	read(): Promise<string | undefined>;
	write(value: string): Promise<void>;
}

export const keychainKeyStore: KeyStore = {
	read: () => readKeychainPassword(ANON_KEY_ACCOUNT),
	write: value => storeKeychainPassword(ANON_KEY_ACCOUNT, value),
};

function unavailable(detail: string): ProtectionError {
	return new ProtectionError(
		`The anonymisation key in the OS keychain (service sqlq, account ${ANON_KEY_ACCOUNT}) is unavailable: ${detail}`,
		['Unlock the OS keychain and run the query again'],
	);
}

function decode(stored: string): Buffer {
	const key = Buffer.from(stored, 'base64');
	if (key.length !== 32) throw unavailable('the stored key is not 256 bits');
	return key;
}

/**
 * Reads the master key, creating it on first use. The key is read back after
 * it is written: a store that accepts a write but cannot return it would
 * otherwise give every run a different key and break every fake.
 */
export async function loadMasterKey(store: KeyStore): Promise<Buffer> {
	let stored: string | undefined;
	try {
		stored = await store.read();
	} catch (error) {
		throw unavailable(error instanceof Error ? error.message : String(error));
	}
	if (stored) return decode(stored);

	const created = randomBytes(32).toString('base64');
	try {
		await store.write(created);
		stored = await store.read();
	} catch (error) {
		throw unavailable(error instanceof Error ? error.message : String(error));
	}
	if (stored !== created) throw unavailable('the new key could not be read back');
	return decode(stored);
}

/** One independent sub-key per purpose, so a key for one kind reveals nothing about another. */
export function deriveKey(master: Buffer, label: string, length = 32): Buffer {
	return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), `sqlq anon ${label}`, length));
}

export function hmac(key: Buffer, data: string): Buffer {
	return createHmac('sha256', key).update(data, 'utf8').digest();
}
