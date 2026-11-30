import { FF1 } from '../../rules/ff1.js';

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz';
const toNumerals = (s: string) => s.split('').map(ch => ALPHABET.indexOf(ch));
const fromNumerals = (n: number[]) => n.map(d => ALPHABET[d]).join('');

const KEY128 = '2B7E151628AED2A6ABF7158809CF4F3C';
const KEY192 = `${KEY128}EF4359D8D580AA4F`;
const KEY256 = `${KEY192}7F036D6F04FC6A94`;
const TWEAK10 = '39383736353433323130';
const TWEAK36 = '3737373770717273373737';

// NIST SP 800-38G FF1 samples 1-9.
const vectors: Array<[string, string, number, string, string, string]> = [
	['Sample 1', KEY128, 10, '', '0123456789', '2433477484'],
	['Sample 2', KEY128, 10, TWEAK10, '0123456789', '6124200773'],
	['Sample 3', KEY128, 36, TWEAK36, '0123456789abcdefghi', 'a9tv40mll9kdu509eum'],
	['Sample 4', KEY192, 10, '', '0123456789', '2830668132'],
	['Sample 5', KEY192, 10, TWEAK10, '0123456789', '2496655549'],
	['Sample 6', KEY192, 36, TWEAK36, '0123456789abcdefghi', 'xbj3kv35jrawxv32ysr'],
	['Sample 7', KEY256, 10, '', '0123456789', '6657667009'],
	['Sample 8', KEY256, 10, TWEAK10, '0123456789', '1001623463'],
	['Sample 9', KEY256, 36, TWEAK36, '0123456789abcdefghi', 'xs8a0azh2avyalyzuwd'],
];

describe('FF1 (NIST SP 800-38G vectors)', () => {
	it.each(vectors)('%s', (_name, key, radix, tweak, plaintext, ciphertext) => {
		const ff1 = new FF1(Buffer.from(key, 'hex'), radix);
		const tweakBytes = Buffer.from(tweak, 'hex');
		expect(fromNumerals(ff1.encrypt(toNumerals(plaintext), tweakBytes))).toBe(ciphertext);
		expect(fromNumerals(ff1.decrypt(toNumerals(ciphertext), tweakBytes))).toBe(plaintext);
	});

	it('should refuse a one-numeral input', () => {
		expect(() => new FF1(Buffer.alloc(16), 10).encrypt([1])).toThrow('at least 2');
	});
});
