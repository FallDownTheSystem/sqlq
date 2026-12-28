import { createCipheriv } from 'crypto';

/**
 * NIST SP 800-38G FF1 format-preserving encryption over numeral strings,
 * with AES from node:crypto. Numerals are arrays of integers below the radix.
 * Verified against the NIST sample vectors in the tests.
 */
export class FF1 {
	private readonly key: Buffer;
	private readonly radix: number;
	private readonly algorithm: string;

	constructor(key: Buffer, radix: number) {
		if (![16, 24, 32].includes(key.length)) throw new Error('FF1 key must be 128, 192 or 256 bits');
		if (radix < 2 || radix > 65536) throw new Error('FF1 radix must be 2..65536');
		this.key = key;
		this.radix = radix;
		this.algorithm = `aes-${key.length * 8}`;
	}

	encrypt(numerals: readonly number[], tweak: Buffer = Buffer.alloc(0)): number[] {
		return this.run(numerals, tweak, true);
	}

	decrypt(numerals: readonly number[], tweak: Buffer = Buffer.alloc(0)): number[] {
		return this.run(numerals, tweak, false);
	}

	private prf(data: Buffer): Buffer {
		const cipher = createCipheriv(`${this.algorithm}-cbc`, this.key, Buffer.alloc(16));
		cipher.setAutoPadding(false);
		const out = Buffer.concat([cipher.update(data), cipher.final()]);
		return out.subarray(out.length - 16);
	}

	private ciph(block: Buffer): Buffer {
		const cipher = createCipheriv(`${this.algorithm}-ecb`, this.key, null);
		cipher.setAutoPadding(false);
		return Buffer.concat([cipher.update(block), cipher.final()]);
	}

	private run(x: readonly number[], tweak: Buffer, encrypt: boolean): number[] {
		const n = x.length;
		if (n < 2) throw new Error('FF1 needs at least 2 numerals');
		for (const digit of x) {
			if (!Number.isInteger(digit) || digit < 0 || digit >= this.radix) throw new Error('FF1 numeral out of range');
		}
		const radix = BigInt(this.radix);
		const u = Math.floor(n / 2);
		const v = n - u;
		const t = tweak.length;
		const b = Math.ceil(Math.ceil(v * Math.log2(this.radix)) / 8);
		const d = 4 * Math.ceil(b / 4) + 4;

		const p = Buffer.alloc(16);
		p[0] = 1;
		p[1] = 2;
		p[2] = 1;
		p.writeUIntBE(this.radix, 3, 3);
		p[6] = 10;
		p[7] = u % 256;
		p.writeUInt32BE(n, 8);
		p.writeUInt32BE(t, 12);

		const pad = (((-t - b - 1) % 16) + 16) % 16;
		let a = x.slice(0, u);
		let bb = x.slice(u);

		const roundY = (i: number, half: readonly number[]): bigint => {
			const q = Buffer.concat([tweak, Buffer.alloc(pad), Buffer.from([i]), bigintBytes(num(half, radix), b)]);
			const r = this.prf(Buffer.concat([p, q]));
			const blocks = [r];
			for (let j = 1; blocks.length * 16 < d; j++) {
				const xored = Buffer.from(r);
				const counter = Buffer.alloc(16);
				counter.writeUInt32BE(j, 12);
				for (let k = 0; k < 16; k++) xored[k]! ^= counter[k]!;
				blocks.push(this.ciph(xored));
			}
			return BigInt(`0x${Buffer.concat(blocks).subarray(0, d).toString('hex')}`);
		};

		if (encrypt) {
			for (let i = 0; i < 10; i++) {
				const m = i % 2 === 0 ? u : v;
				const modulus = radix ** BigInt(m);
				const c = mod(num(a, radix) + roundY(i, bb), modulus);
				a = bb;
				bb = str(c, radix, m);
			}
		} else {
			for (let i = 9; i >= 0; i--) {
				const m = i % 2 === 0 ? u : v;
				const modulus = radix ** BigInt(m);
				const c = mod(num(bb, radix) - roundY(i, a), modulus);
				bb = a;
				a = str(c, radix, m);
			}
		}
		return [...a, ...bb];
	}
}

function mod(value: bigint, modulus: bigint): bigint {
	const r = value % modulus;
	return r < 0n ? r + modulus : r;
}

function num(numerals: readonly number[], radix: bigint): bigint {
	let value = 0n;
	for (const digit of numerals) value = value * radix + BigInt(digit);
	return value;
}

function str(value: bigint, radix: bigint, length: number): number[] {
	const out = new Array<number>(length).fill(0);
	for (let i = length - 1; i >= 0; i--) {
		out[i] = Number(value % radix);
		value /= radix;
	}
	return out;
}

function bigintBytes(value: bigint, length: number): Buffer {
	const out = Buffer.alloc(length);
	for (let i = length - 1; i >= 0; i--) {
		out[i] = Number(value & 0xffn);
		value >>= 8n;
	}
	return out;
}
