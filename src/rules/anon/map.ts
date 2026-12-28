import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { closeSync, ftruncateSync, fstatSync, mkdirSync, openSync, readSync, statSync, unlinkSync, writeSync } from 'fs';
import { dirname } from 'path';
import { ProtectionError } from '../../errors.js';

/** Under the global config folder; the `.pi.` in the name keeps agents from reading it. */
export const FAKE_MAP_FILE_NAME = 'anon-map.pi.bin';

const HEADER = 4;
const NONCE = 12;
const TAG = 16;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 10_000;

interface Entry {
	norm: string;
	real: string;
}

type Record = [namespace: string, norm: string, real: string, fake: string];

function mapError(path: string, detail: string): ProtectionError {
	return new ProtectionError(`The anonymisation map ${path} cannot be used: ${detail}`, [
		'The map holds real values and must not be read by hand',
		'If the OS keychain key was replaced, the map no longer matches it: move the map file away and run the query again',
	]);
}

/**
 * Remembers every dictionary fake that was handed out, so a fake can be
 * translated back to its real value and two real values never share a fake.
 * Records are appended, each encrypted on its own, under a lock file shared
 * by every sqlq process.
 */
export class FakeMap {
	private readonly fakeToReal = new Map<string, Entry>();
	private readonly realToFake = new Map<string, string>();
	private offset = 0;
	private pending: Record[] | undefined;

	constructor(private readonly path: string, private readonly key: Buffer) {}

	/** Reads every complete record written since the last read. */
	refresh(truncatePartial = false): void {
		let fd: number;
		try {
			fd = openSync(this.path, truncatePartial ? 'r+' : 'r');
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
			throw mapError(this.path, (error as Error).message);
		}
		try {
			const size = fstatSync(fd).size;
			while (this.offset + HEADER <= size) {
				const header = Buffer.alloc(HEADER);
				readSync(fd, header, 0, HEADER, this.offset);
				const length = header.readUInt32BE(0);
				// A length no record can have is damage, not an interrupted append: truncating
				// there would drop the valid records after it and hand their fakes out again.
				if (length < NONCE + TAG) throw mapError(this.path, `the record at byte ${this.offset} is damaged`);
				if (this.offset + HEADER + length > size) break;
				const body = Buffer.alloc(length);
				readSync(fd, body, 0, length, this.offset + HEADER);
				this.apply(this.decrypt(body));
				this.offset += HEADER + length;
			}
			// A record cut short can only be a crashed writer when we hold the lock.
			if (truncatePartial && this.offset < size) ftruncateSync(fd, this.offset);
		} finally {
			closeSync(fd);
		}
	}

	lookupReal(namespace: string, fake: string): string | undefined {
		return this.fakeToReal.get(`${namespace}\0${fake}`)?.real;
	}

	lookupFake(namespace: string, norm: string): string | undefined {
		return this.realToFake.get(`${namespace}\0${norm}`);
	}

	/** True when the fake already belongs to a different real value. */
	isTaken(namespace: string, fake: string, norm: string): boolean {
		const entry = this.fakeToReal.get(`${namespace}\0${fake}`);
		return entry !== undefined && entry.norm !== norm;
	}

	/** Records a new fake. Only allowed inside update(), which writes it under the lock. */
	add(namespace: string, norm: string, real: string, fake: string): void {
		if (!this.pending) throw new Error('FakeMap.add outside update');
		const record: Record = [namespace, norm, real, fake];
		this.apply(record);
		this.pending.push(record);
	}

	async update<T>(work: () => T): Promise<T> {
		const release = await acquireLock(this.path);
		try {
			this.refresh(true);
			this.pending = [];
			const result = work();
			if (this.pending.length > 0) this.append(this.pending);
			return result;
		} finally {
			this.pending = undefined;
			release();
		}
	}

	private apply([namespace, norm, real, fake]: Record): void {
		this.fakeToReal.set(`${namespace}\0${fake}`, { norm, real });
		this.realToFake.set(`${namespace}\0${norm}`, fake);
	}

	private decrypt(body: Buffer): Record {
		try {
			const decipher = createDecipheriv('aes-256-gcm', this.key, body.subarray(0, NONCE));
			decipher.setAuthTag(body.subarray(body.length - TAG));
			const plain = Buffer.concat([decipher.update(body.subarray(NONCE, body.length - TAG)), decipher.final()]);
			const record = JSON.parse(plain.toString('utf8')) as unknown;
			if (!Array.isArray(record) || record.length !== 4 || record.some(part => typeof part !== 'string')) {
				throw new Error('bad record');
			}
			return record as Record;
		} catch {
			throw mapError(this.path, `a record at byte ${this.offset} does not decrypt with the current key`);
		}
	}

	private append(records: Record[]): void {
		const chunks = records.map(record => {
			const nonce = randomBytes(NONCE);
			const cipher = createCipheriv('aes-256-gcm', this.key, nonce);
			const encrypted = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
			const header = Buffer.alloc(HEADER);
			header.writeUInt32BE(NONCE + encrypted.length + TAG, 0);
			return Buffer.concat([header, nonce, encrypted, cipher.getAuthTag()]);
		});
		const data = Buffer.concat(chunks);
		try {
			mkdirSync(dirname(this.path), { recursive: true });
			const fd = openSync(this.path, 'a', 0o600);
			try {
				writeSync(fd, data);
			} finally {
				closeSync(fd);
			}
		} catch (error) {
			throw mapError(this.path, `cannot append: ${(error as Error).message}`);
		}
		this.offset += data.length;
	}
}

/**
 * Takes the lock file next to the map, shared by every sqlq process. A lock
 * older than LOCK_STALE_MS belongs to a crashed process and is broken.
 */
async function acquireLock(mapPath: string): Promise<() => void> {
	const lockPath = `${mapPath}.lock`;
	const deadline = Date.now() + LOCK_WAIT_MS;
	try {
		mkdirSync(dirname(mapPath), { recursive: true });
	} catch (error) {
		throw mapError(mapPath, (error as Error).message);
	}
	for (;;) {
		try {
			closeSync(openSync(lockPath, 'wx'));
			return () => {
				try { unlinkSync(lockPath); } catch { /* already gone */ }
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
				throw mapError(mapPath, `cannot create the lock file: ${(error as Error).message}`);
			}
		}
		try {
			if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
				unlinkSync(lockPath);
				continue;
			}
		} catch {
			continue;
		}
		if (Date.now() > deadline) throw mapError(mapPath, `the lock file ${lockPath} is held by another process`);
		await new Promise(resolve => setTimeout(resolve, 50));
	}
}

/** Runs the work while holding the map's lock, so two processes never create two master keys. */
export async function withMapLock<T>(mapPath: string, work: () => Promise<T>): Promise<T> {
	const release = await acquireLock(mapPath);
	try {
		return await work();
	} finally {
		release();
	}
}
