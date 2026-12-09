import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Anonymizer } from '../../rules/anon/kinds.js';
import { FakeMap } from '../../rules/anon/map.js';
import { deriveKey, loadMasterKey, type KeyStore } from '../../rules/anon/keys.js';
import { ProtectionError } from '../../errors.js';
import { COMPANY_PREFIXES, COMPANY_STEMS, FIRST_NAMES, LAST_NAMES, MUNICIPALITIES, STREET_STEMS } from '../../rules/anon/words.js';

const MASTER = Buffer.alloc(32, 7);

function withGs1Check(body: string): string {
	let sum = 0;
	for (let i = 0; i < 17; i++) sum += Number(body[i]) * ((16 - i) % 2 === 0 ? 3 : 1);
	return `${body}${(10 - (sum % 10)) % 10}`;
}

const GSRN = withGs1Check('64300696601018456');
const BAD_GSRN = `${GSRN.slice(0, 17)}${(Number(GSRN[17]) + 1) % 10}`;

let dir: string;
let mapPath: string;

function anonymizer(master = MASTER): { anon: Anonymizer; map: FakeMap } {
	const map = new FakeMap(mapPath, deriveKey(master, 'map'));
	map.refresh();
	return { anon: new Anonymizer(master, map), map };
}

async function fakeOf(anon: Anonymizer, map: FakeMap, kind: Parameters<Anonymizer['fake']>[0], value: unknown): Promise<unknown> {
	return map.update(() => anon.fake(kind, value));
}

function gs1Valid(digits: string): boolean {
	const d = digits.split('').map(Number);
	let sum = 0;
	for (let i = 0; i < 17; i++) sum += d[i]! * ((16 - i) % 2 === 0 ? 3 : 1);
	return (10 - (sum % 10)) % 10 === d[17];
}

function hetuValid(hetu: string): boolean {
	const m = /^(\d{2})(\d{2})(\d{2})([-+A-FU-Y])(\d{3})([0-9A-Y])$/.exec(hetu);
	if (!m) return false;
	const century = m[4] === '+' ? 1800 : /[-U-Y]/.test(m[4]!) ? 1900 : 2000;
	const date = new Date(Date.UTC(century + Number(m[3]), Number(m[2]) - 1, Number(m[1])));
	if (date.getUTCDate() !== Number(m[1]) || date.getUTCMonth() !== Number(m[2]) - 1) return false;
	return '0123456789ABCDEFHJKLMNPRSTUVWXY'[Number(`${m[1]}${m[2]}${m[3]}${m[5]}`) % 31] === m[6];
}

function ytunnusValid(value: string): boolean {
	const m = /^(\d{7})-(\d)$/.exec(value);
	if (!m) return false;
	const r = m[1]!.split('').reduce((sum, d, i) => sum + Number(d) * [7, 9, 10, 5, 8, 4, 2][i]!, 0) % 11;
	return r !== 1 && Number(m[2]) === (r === 0 ? 0 : 11 - r);
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'sqlq-anon-'));
	mapPath = join(dir, 'anon-map.pi.bin');
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe('reversible kinds', () => {
	const samples: Array<[Parameters<Anonymizer['fake']>[0], string]> = [
		['code', 'AB-1234-xy'],
		['code', 'f47ac10b-58cc-4372-a567-0e02b2c3d479'],
		['code', 'F47AC10B-58CC-4372-A567-0E02B2C3D479'],
		['code', 'X'],
		['gsrn', GSRN],
		['gsrn', BAD_GSRN],
		['gsrn', '12345'],
		['hetu', '131052-308T'],
		['hetu', '010101A123N'],
		['hetu', '311299+0011'],
		['hetu', '320199-1234'],
		['ytunnus', '0737546-2'],
		['ytunnus', '0737546-3'],
		['phone', '+358 40 123 4567'],
		['phone', '040-1234567'],
		['phone', '0912345678'],
		['postal', '00100'],
		['ip', '192.168.10.25'],
		['ip', '10.0.0.0/24'],
		['ip', '2001:db8::8a2e:370:7334'],
	];

	it.each(samples)('%s %s decrypts back to the real value', async (kind, real) => {
		const { anon, map } = anonymizer();
		const fake = await fakeOf(anon, map, kind, real) as string;
		// A one-letter code has 26 possible fakes, so it may map to itself.
		if (real.length > 1) expect(fake).not.toBe(real);
		if (kind !== 'ip') expect(fake).toHaveLength(real.length);
		expect(anon.reveal(kind, fake, false)).toBe(kind === 'hetu' ? real.toUpperCase() : real);
	});

	it('should keep a GSRN at 18 digits with the 643 prefix and a valid check digit', async () => {
		const { anon, map } = anonymizer();
		const fake = await fakeOf(anon, map, 'gsrn', GSRN) as string;
		expect(fake).toMatch(/^643\d{15}$/);
		expect(gs1Valid(GSRN)).toBe(true);
		expect(gs1Valid(fake)).toBe(true);
	});

	it('should keep an invalid GSRN check digit invalid', async () => {
		const { anon, map } = anonymizer();
		const fake = await fakeOf(anon, map, 'gsrn', BAD_GSRN) as string;
		expect(gs1Valid(fake)).toBe(false);
	});

	it('should give a henkilötunnus a new, real birth date and a valid control character', async () => {
		const { anon, map } = anonymizer();
		for (const real of ['131052-308T', '010101A123N', '290200A234V']) {
			const fake = await fakeOf(anon, map, 'hetu', real) as string;
			expect(hetuValid(real)).toBe(true);
			expect(hetuValid(fake)).toBe(true);
			expect(fake.slice(0, 6)).not.toBe(real.slice(0, 6));
			expect(fake[6]).toBe(real[6]);
		}
	});

	it('should give a Y-tunnus a valid check digit', async () => {
		const { anon, map } = anonymizer();
		const fake = await fakeOf(anon, map, 'ytunnus', '0737546-2') as string;
		expect(ytunnusValid('0737546-2')).toBe(true);
		expect(ytunnusValid(fake)).toBe(true);
		const invalid = await fakeOf(anon, map, 'ytunnus', '0737546-3') as string;
		expect(ytunnusValid(invalid)).toBe(false);
	});

	it('should keep the phone country and operator prefix and the separators', async () => {
		const { anon, map } = anonymizer();
		expect(await fakeOf(anon, map, 'phone', '+358 40 123 4567')).toMatch(/^\+358 40 \d{3} \d{4}$/);
		expect(await fakeOf(anon, map, 'phone', '040-1234567')).toMatch(/^040-\d{7}$/);
	});

	it('should give the same digits to a phone number written with and without separators', async () => {
		const { anon, map } = anonymizer();
		const spaced = await fakeOf(anon, map, 'phone', '040 123 4567') as string;
		const plain = await fakeOf(anon, map, 'phone', '0401234567') as string;
		expect(spaced.replace(/ /g, '')).toBe(plain);
	});

	it('should keep the first two postal code digits and the address family', async () => {
		const { anon, map } = anonymizer();
		expect(await fakeOf(anon, map, 'postal', '00100')).toMatch(/^00\d{3}$/);
		expect(await fakeOf(anon, map, 'ip', '192.168.10.25')).toMatch(/^\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}$/);
		expect(await fakeOf(anon, map, 'ip', '2001:db8::1')).toContain(':');
	});

	it('should keep the character classes of a code', async () => {
		const { anon, map } = anonymizer();
		const fake = await fakeOf(anon, map, 'code', 'AB-1234-xy') as string;
		expect(fake).toMatch(/^[A-Z]{2}-\d{4}-[a-z]{2}$/);
	});

	it('should keep a number a number of the same shape', async () => {
		const { anon, map } = anonymizer();
		const fake = await fakeOf(anon, map, 'code', 123456) as number;
		expect(typeof fake).toBe('number');
		expect(String(fake)).toHaveLength(6);
		expect(anon.reveal('code', String(fake), true)).toBe('123456');
	});

	it('should leave NULL and empty values alone', async () => {
		const { anon, map } = anonymizer();
		expect(await fakeOf(anon, map, 'gsrn', null)).toBeNull();
		expect(await fakeOf(anon, map, 'name', '')).toBe('');
		expect(await fakeOf(anon, map, 'name', '  ')).toBe('  ');
	});

	it('should refuse a value type it cannot fake', async () => {
		const { anon, map } = anonymizer();
		await expect(fakeOf(anon, map, 'code', new Date())).rejects.toThrow(ProtectionError);
		await expect(fakeOf(anon, map, 'code', Buffer.from('x'))).rejects.toThrow('binary');
	});

	it('should give different fakes under a different master key', async () => {
		const a = anonymizer();
		const first = await fakeOf(a.anon, a.map, 'gsrn', GSRN);
		rmSync(mapPath, { force: true });
		const b = anonymizer(Buffer.alloc(32, 9));
		expect(await fakeOf(b.anon, b.map, 'gsrn', GSRN)).not.toBe(first);
	});
});

describe('consistency', () => {
	it('should give the same fake for the same value of the same kind every time', async () => {
		const { anon, map } = anonymizer();
		const one = await fakeOf(anon, map, 'gsrn', GSRN);
		const two = await fakeOf(anon, map, 'gsrn', GSRN);
		expect(one).toBe(two);
		const fresh = anonymizer();
		expect(await fakeOf(fresh.anon, fresh.map, 'gsrn', GSRN)).toBe(one);
	});

	it('should give the same dictionary fake across processes through the map', async () => {
		const first = anonymizer();
		const name = await fakeOf(first.anon, first.map, 'name', 'Maija Meikäläinen');
		const second = anonymizer();
		expect(await fakeOf(second.anon, second.map, 'name', 'Maija Meikäläinen')).toBe(name);
		expect(second.anon.reveal('name', name as string, false)).toBe('Maija Meikäläinen');
	});

	it('should treat a party value by its shape and share the name and company fakes', async () => {
		const { anon, map } = anonymizer();
		const person = await fakeOf(anon, map, 'party', 'Maija Meikäläinen');
		expect(person).toBe(await fakeOf(anon, map, 'name', 'Maija Meikäläinen'));
		const company = await fakeOf(anon, map, 'party', 'Esimerkki Oy') as string;
		expect(company).toBe(await fakeOf(anon, map, 'company', 'Esimerkki Oy'));
		expect(company).toMatch(/ Oy$/);
		expect(COMPANY_PREFIXES.some(p => company.startsWith(p))).toBe(true);
		expect(COMPANY_STEMS.length).toBeGreaterThan(10);
	});

	it('should normalise email and login case and whitespace before faking', async () => {
		const { anon, map } = anonymizer();
		const email = await fakeOf(anon, map, 'email', ' Maija@Example.COM ') as string;
		expect(email).toBe(await fakeOf(anon, map, 'email', 'maija@example.com'));
		expect(email).toMatch(/^[a-z]+\.[a-z]+@example\.invalid$/);
		expect(await fakeOf(anon, map, 'login', 'DOMAIN\\Maija')).toMatch(/^example\\[a-z]+\.[a-z]+$/);
	});

	it('should give a different real value a different fake when the word lists collide', async () => {
		const { anon, map } = anonymizer();
		const fakes = new Set<unknown>();
		const total = MUNICIPALITIES.length + 50;
		for (let i = 0; i < total; i++) {
			fakes.add(await fakeOf(anon, map, 'city', `Kaupunki ${i}`));
		}
		expect(fakes.size).toBe(total);
		expect([...fakes].some(f => / \d+$/.test(f as string))).toBe(true);
	});

	it('should give a collision the same disambiguated fake in a later process', async () => {
		const first = anonymizer();
		const values = Array.from({ length: MUNICIPALITIES.length + 10 }, (_, i) => `Paikka ${i}`);
		const fakes = await first.map.update(() => values.map(v => first.anon.fake('city', v)));
		const second = anonymizer();
		const again = await second.map.update(() => values.map(v => second.anon.fake('city', v)));
		expect(again).toEqual(fakes);
	});

	it('should keep street number patterns and use fake street names', async () => {
		const { anon, map } = anonymizer();
		const street = await fakeOf(anon, map, 'street', 'Mannerheimintie 12 A 5') as string;
		expect(street).toMatch(/^\S+ \d{2} [A-H] \d$/);
		expect(STREET_STEMS.some(stem => street.startsWith(stem))).toBe(true);
	});

	it('should move a coordinate inside the same 10 km cell', async () => {
		const { anon, map } = anonymizer();
		const lat = await fakeOf(anon, map, 'geo', 60.16952) as number;
		expect(Math.floor(lat * 10)).toBe(601);
		const metric = await fakeOf(anon, map, 'geo', '6672345,385123') as string;
		const [north, east] = metric.split(',').map(Number);
		expect(Math.floor(north! / 10000)).toBe(667);
		expect(Math.floor(east! / 10000)).toBe(38);
	});

	it('should use fake Finnish first and last names', async () => {
		const { anon, map } = anonymizer();
		const [first, last] = (await fakeOf(anon, map, 'name', 'Matti Meikäläinen') as string).split(' ');
		expect(FIRST_NAMES).toContain(first);
		expect(LAST_NAMES).toContain(last);
	});

	it('should fake a first name or a last name alone, consistently, and reveal it', async () => {
		const { anon, map } = anonymizer();
		const first = await fakeOf(anon, map, 'first', ' Maija ') as string;
		const last = await fakeOf(anon, map, 'last', 'Meikäläinen') as string;
		expect(FIRST_NAMES).toContain(first);
		expect(LAST_NAMES).toContain(last);
		expect(await fakeOf(anon, map, 'first', 'Maija')).toBe(first);
		expect(anon.reveal('first', first, false)).toBe('Maija');
		expect(anon.reveal('last', last, false)).toBe('Meikäläinen');
		expect(anon.reveal('last', first, false)).toBeUndefined();
	});

	it('should fake known patterns inside text with their own kinds', async () => {
		const { anon, map } = anonymizer();
		const gsrn = await fakeOf(anon, map, 'gsrn', GSRN) as string;
		const hetu = await fakeOf(anon, map, 'hetu', '131052-308T') as string;
		const email = await fakeOf(anon, map, 'email', 'maija@example.com') as string;
		const text = await fakeOf(anon, map, 'text', `Kohde ${GSRN}, asiakas 131052-308T, maija@example.com, IBAN FI21 1234 5600 0007 85. Muu teksti säilyy.`) as string;
		expect(text).toContain(gsrn);
		expect(text).toContain(hetu);
		expect(text).toContain(email);
		expect(text).not.toContain('FI21 1234 5600 0007 85');
		expect(text).toMatch(/IBAN FI\d{2} \d{4} \d{4} \d{4} \d{2}\. Muu teksti säilyy\.$/);
	});
});

describe('values that would pass unchanged', () => {
	it('should give a BIGINT read as text and the same number as a literal the same fake', () => {
		const { anon } = anonymizer();
		const fromText = anon.fake('gsrn', GSRN) as string;
		expect(anon.reveal('gsrn', fromText, true)).toBe(GSRN);
		const fromNumber = anon.fake('code', 48213);
		expect(anon.reveal('code', String(fromNumber), true)).toBe('48213');
		expect(anon.fake('code', '48213')).toBe(String(fromNumber));
	});

	it('should refuse a geo value without coordinates', async () => {
		const { anon, map } = anonymizer();
		await expect(fakeOf(anon, map, 'geo', 'Helsinki')).rejects.toThrow('without coordinates');
	});

	it('should refuse a code with letters outside ASCII', () => {
		const { anon } = anonymizer();
		expect(() => anon.fake('code', 'АБВ123')).toThrow('non-ASCII');
	});
});

describe('word lists', () => {
	it.each([
		['first names', FIRST_NAMES],
		['last names', LAST_NAMES],
		['municipalities', MUNICIPALITIES],
		['street stems', STREET_STEMS],
		['company prefixes', COMPANY_PREFIXES],
		['company stems', COMPANY_STEMS],
	])('%s have no duplicates', (_name, list) => {
		expect(new Set(list).size).toBe(list.length);
	});
});

describe('FakeMap', () => {
	it('should store real values encrypted', async () => {
		const { anon, map } = anonymizer();
		await fakeOf(anon, map, 'name', 'Sentinel Realname');
		expect(readFileSync(mapPath).toString('latin1')).not.toContain('Sentinel');
	});

	it('should refuse a map written with another key', async () => {
		const { anon, map } = anonymizer();
		await fakeOf(anon, map, 'name', 'Maija Meikäläinen');
		const other = new FakeMap(mapPath, deriveKey(Buffer.alloc(32, 1), 'map'));
		expect(() => other.refresh()).toThrow(ProtectionError);
	});

	it('should refuse a corrupt map', () => {
		writeFileSync(mapPath, Buffer.from([0, 0, 0, 40, ...Buffer.alloc(40, 1)]));
		const map = new FakeMap(mapPath, deriveKey(MASTER, 'map'));
		expect(() => map.refresh()).toThrow('does not decrypt');
	});

	it('should refuse a damaged record length instead of truncating the records after it', async () => {
		const { anon, map } = anonymizer();
		await fakeOf(anon, map, 'name', 'Maija Meikäläinen');
		const valid = readFileSync(mapPath);
		writeFileSync(mapPath, Buffer.concat([Buffer.from([0, 0, 0, 2, 9, 9]), valid]));
		const reader = new FakeMap(mapPath, deriveKey(MASTER, 'map'));
		await expect(reader.update(() => undefined)).rejects.toThrow('damaged');
		expect(readFileSync(mapPath).length).toBe(valid.length + 6);
	});

	it('should refuse to add outside update', () => {
		const { map } = anonymizer();
		expect(() => map.add('name', 'a', 'a', 'b')).toThrow('outside update');
	});
});

describe('loadMasterKey', () => {
	function store(initial?: string): KeyStore & { value: string | undefined } {
		const s = {
			value: initial,
			read: async () => s.value,
			write: async (v: string) => { s.value = v; },
		};
		return s;
	}

	it('should create a 256-bit key on first use and reuse it', async () => {
		const keys = store();
		const first = await loadMasterKey(keys);
		expect(first).toHaveLength(32);
		expect(await loadMasterKey(keys)).toEqual(first);
	});

	it('should refuse when the keychain cannot be read', async () => {
		const keys = { read: async () => { throw new Error('locked'); }, write: async () => undefined };
		await expect(loadMasterKey(keys)).rejects.toThrow('anonymisation key in the OS keychain');
	});

	it('should refuse a key that does not read back', async () => {
		const keys = { read: async () => undefined, write: async () => undefined };
		await expect(loadMasterKey(keys)).rejects.toThrow('could not be read back');
	});
});
