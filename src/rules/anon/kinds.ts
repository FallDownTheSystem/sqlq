import { isIPv6 } from 'net';
import { ProtectionError } from '../../errors.js';
import { FF1 } from '../ff1.js';
import type { AnonKind } from '../rules.js';
import { deriveKey, hmac } from './keys.js';
import type { FakeMap } from './map.js';
import {
	COMPANY_FORMS,
	COMPANY_PREFIXES,
	COMPANY_STEMS,
	FIRST_NAMES,
	LAST_NAMES,
	MUNICIPALITIES,
	STREET_STEMS,
	STREET_TYPES,
} from './words.js';

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HETU = /^(\d{2})(\d{2})(\d{2})([-+A-FU-Y])(\d{3})([0-9A-Y])$/;
const HETU_CONTROL = '0123456789ABCDEFHJKLMNPRSTUVWXY';
const YTUNNUS = /^(\d{7})-(\d)$/;
const YTUNNUS_WEIGHTS = [7, 9, 10, 5, 8, 4, 2];
const IPV4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})(\/\d{1,2})?$/;
const COMPANY_FORM = new RegExp(`(^|[\\s,.])(${COMPANY_FORMS.join('|')})(\\.?)($|[\\s,])`, 'i');
const DAY_MS = 86_400_000;
/** 32 symbols, so a byte modulo the length has no bias; no 0/o or 1/l to confuse. */
const TOKEN_ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

/** The reversible kinds: each fake decrypts back to its real value with the key alone. */
const REVERSIBLE_KINDS = ['code', 'gsrn', 'hetu', 'ytunnus', 'phone', 'postal', 'ip'] as const satisfies readonly AnonKind[];

type Reversible = Exclude<typeof REVERSIBLE_KINDS[number], 'code'>;

export function isReversible(kind: AnonKind): boolean {
	return (REVERSIBLE_KINDS as readonly AnonKind[]).includes(kind);
}

/** Dictionary kinds whose map namespace is the kind itself. */
const DICTIONARY_KINDS = new Set<AnonKind>(['name', 'first', 'last', 'company', 'street', 'city', 'geo']);

interface Format {
	accepts(value: string): boolean;
	run(value: string, decrypt: boolean): string;
}

const mod = (value: number, modulus: number) => ((value % modulus) + modulus) % modulus;
const digitsOf = (value: string) => [...value].filter(ch => ch >= '0' && ch <= '9').map(Number);

/** Rewrites the digits of a value in place and keeps every other character where it is. */
function withDigits(value: string, transform: (digits: number[]) => number[]): string {
	const chars = [...value];
	const positions = chars.map((ch, i) => (ch >= '0' && ch <= '9' ? i : -1)).filter(i => i >= 0);
	const out = transform(positions.map(i => Number(chars[i])));
	positions.forEach((pos, k) => { chars[pos] = String(out[k]); });
	return chars.join('');
}

function gs1Check(digits: readonly number[]): number {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		sum += digits[i]! * ((digits.length - 1 - i) % 2 === 0 ? 3 : 1);
	}
	return mod(10 - (sum % 10), 10);
}

function ytunnusRemainder(body: readonly number[]): number {
	return body.reduce((sum, digit, i) => sum + digit * YTUNNUS_WEIGHTS[i]!, 0) % 11;
}

function ytunnusValid(digits: readonly number[]): boolean {
	const r = ytunnusRemainder(digits.slice(0, 7));
	return r !== 1 && digits[7] === (r === 0 ? 0 : 11 - r);
}

function centuryOf(sign: string): number {
	if (sign === '+') return 1800;
	if (sign === '-' || (sign >= 'U' && sign <= 'Y')) return 1900;
	return 2000;
}

interface ParsedHetu {
	century: number;
	dayIndex: number;
	individual: number;
	sign: string;
	delta: number;
}

function parseHetu(value: string): ParsedHetu | undefined {
	const match = HETU.exec(value);
	if (!match) return undefined;
	const [, dd, mm, yy, sign, nnn, control] = match as unknown as [string, string, string, string, string, string, string];
	const century = centuryOf(sign);
	const date = Date.UTC(century + Number(yy), Number(mm) - 1, Number(dd));
	const check = new Date(date);
	if (check.getUTCDate() !== Number(dd) || check.getUTCMonth() !== Number(mm) - 1) return undefined;
	const controlIndex = HETU_CONTROL.indexOf(control);
	if (controlIndex === -1) return undefined;
	return {
		century,
		dayIndex: Math.round((date - Date.UTC(century, 0, 1)) / DAY_MS),
		individual: Number(nnn),
		sign,
		delta: mod(controlIndex - (Number(`${dd}${mm}${yy}${nnn}`) % 31), 31),
	};
}

function ipv6Expand(address: string): number[] {
	const [head, tail] = address.includes('::') ? address.split('::') as [string, string] : [address, undefined];
	const left = head ? head.split(':') : [];
	const right = tail ? tail.split(':') : [];
	const groups: string[] = tail === undefined ? left : [...left, ...new Array<string>(8 - left.length - right.length).fill('0'), ...right];
	return groups.flatMap(group => group.padStart(4, '0').split('').map(ch => parseInt(ch, 16)));
}

function ipv6Compress(nibbles: readonly number[]): string {
	const groups: string[] = [];
	for (let i = 0; i < 32; i += 4) {
		groups.push(parseInt(nibbles.slice(i, i + 4).map(n => n.toString(16)).join(''), 16).toString(16));
	}
	let bestStart = -1;
	let bestLength = 1;
	for (let i = 0; i < 8;) {
		if (groups[i] !== '0') { i++; continue; }
		let j = i;
		while (j < 8 && groups[j] === '0') j++;
		if (j - i > bestLength) { bestStart = i; bestLength = j - i; }
		i = j;
	}
	if (bestStart === -1) return groups.join(':');
	return `${groups.slice(0, bestStart).join(':')}::${groups.slice(bestStart + bestLength).join(':')}`;
}

/** A number written by JavaScript keeps its shape only without a leading or trailing zero. */
function numericShapeOk(value: string): boolean {
	const unsigned = value.replace(/^-/, '');
	const [whole = '', fraction] = unsigned.split('.');
	if (whole.length > 1 && whole[0] === '0') return false;
	if (fraction !== undefined && (fraction.length === 0 || fraction.endsWith('0'))) return false;
	return true;
}

/** True for text a numeric column could hold and give back unchanged. */
function numericForm(value: string): boolean {
	return /^-?\d+(\.\d+)?$/.test(value) && numericShapeOk(value);
}

function ascii(word: string): string {
	return word.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function splitWhitespace(value: string): [string, string, string] {
	const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(value)!;
	return [match[1]!, match[2]!, match[3]!];
}

/**
 * Turns real values into consistent fakes and known fakes back into real
 * values. Reversible kinds use FF1 with one sub-key per kind; dictionary kinds
 * pick from embedded word lists by HMAC and record every pick in the map.
 */
export class Anonymizer {
	private readonly keys = new Map<string, Buffer>();
	private readonly ciphers = new Map<string, FF1>();
	private readonly permutations = new Map<string, number[]>();
	private readonly formats: Record<Reversible, Format>;

	constructor(private readonly master: Buffer, private readonly map: FakeMap) {
		this.formats = {
			gsrn: { accepts: v => /^[\d -]+$/.test(v) && digitsOf(v).length === 18, run: (v, d) => this.gsrn(v, d) },
			hetu: { accepts: v => parseHetu(v) !== undefined, run: (v, d) => this.hetu(v, d) },
			ytunnus: { accepts: v => YTUNNUS.test(v), run: (v, d) => this.ytunnus(v, d) },
			phone: { accepts: v => this.phoneKeep(v) !== undefined, run: (v, d) => this.phone(v, d) },
			postal: { accepts: v => /^\d{5}$/.test(v), run: (v, d) => this.replaceDigits(v, 2, 'postal', d) },
			ip: { accepts: v => IPV4.test(v) && v.split(/[./]/).slice(0, 4).every(o => Number(o) <= 255) || (!v.includes('.') && isIPv6(v)), run: (v, d) => this.ip(v, d) },
		};
	}

	/** The fake for a real value. NULL and empty values stay as they are. */
	fake(kind: AnonKind, value: unknown): unknown {
		if (value === null || value === undefined) return value;
		if (typeof value === 'number' || typeof value === 'bigint') {
			if (typeof value === 'number' && !Number.isFinite(value)) throw new ProtectionError(`A non-finite number cannot be anonymised as ${kind}`);
			const text = value.toString();
			if (/e/i.test(text)) throw new ProtectionError(`A number this large cannot be anonymised as ${kind}`);
			if (kind === 'geo') return Number(this.geo(text));
			const fake = this.numeric(kind, text, false);
			return typeof value === 'bigint' ? BigInt(fake) : Number(fake);
		}
		if (typeof value !== 'string') {
			throw new ProtectionError(`A ${value instanceof Date ? 'date' : Buffer.isBuffer(value) ? 'binary' : typeof value} value cannot be anonymised as ${kind}`);
		}
		if (value.trim() === '') return value;

		switch (kind) {
			case 'name': return this.name(value.trim(), value.trim());
			case 'first': return this.word('first', FIRST_NAMES, value.trim(), value.trim());
			case 'last': return this.word('last', LAST_NAMES, value.trim(), value.trim());
			case 'company': return this.company(value.trim(), value.trim());
			case 'party': return this.isCompany(value) ? this.company(value.trim(), value.trim()) : this.name(value.trim(), value.trim());
			case 'email': return this.email(value.trim().toLowerCase(), value);
			case 'login': return this.login(value.trim().toLowerCase(), value);
			case 'street': return this.street(value.trim(), value);
			case 'city': return this.word('city', MUNICIPALITIES, value.trim(), value);
			case 'geo': return this.geo(value);
			case 'text': return this.text(value);
			default: return this.reversible(kind, value, false);
		}
	}

	/**
	 * A stand-in for a value computed from protected columns (LEFT, CONCAT,
	 * SUM), where no fake of the column's kind fits. The same value always gives
	 * the same token, so grouping and comparing still work, and the key keeps
	 * the value from being read back. NULL stays NULL.
	 */
	token(value: unknown): unknown {
		if (value === null || value === undefined) return value;
		const text = value instanceof Date ? value.toISOString()
			: Buffer.isBuffer(value) ? `0x${value.toString('hex')}`
			: String(value);
		const digest = hmac(this.key('token'), text);
		let out = '';
		for (let i = 0; i < 10; i++) out += TOKEN_ALPHABET[digest[i]! % TOKEN_ALPHABET.length];
		return `anon:${out}`;
	}

	/**
	 * The real value behind a fake, or undefined when the text is not a known
	 * fake. Reversible kinds always decrypt; dictionary kinds only know the
	 * fakes recorded in the map; text has no way back.
	 */
	reveal(kind: AnonKind, fake: string, numeric: boolean): string | undefined {
		if (numeric) {
			if (kind === 'geo') return this.map.lookupReal('geo', fake);
			if (/e/i.test(fake)) return undefined;
			return this.numeric(kind, fake, true);
		}
		const trimmed = fake.trim();
		if (DICTIONARY_KINDS.has(kind)) return this.map.lookupReal(kind, trimmed);
		switch (kind) {
			case 'party': return this.map.lookupReal('name', trimmed) ?? this.map.lookupReal('company', trimmed);
			case 'email':
			case 'login': return this.map.lookupReal(kind, trimmed.toLowerCase());
			case 'text': return undefined;
			default: return this.reversible(kind, fake, true);
		}
	}

	private key(label: string): Buffer {
		let key = this.keys.get(label);
		if (!key) {
			key = deriveKey(this.master, label);
			this.keys.set(label, key);
		}
		return key;
	}

	/** Encrypts or decrypts a run of numerals. FF1 needs two numerals, so a single one goes through a keyed permutation. */
	private crypt(label: string, radix: number, numerals: readonly number[], tweak: string, decrypt: boolean): number[] {
		if (numerals.length === 0) return [];
		if (numerals.length === 1) {
			const permutation = this.permutation(label, radix, tweak);
			return [decrypt ? permutation.indexOf(numerals[0]!) : permutation[numerals[0]!]!];
		}
		const cacheKey = `${label}/${radix}`;
		let cipher = this.ciphers.get(cacheKey);
		if (!cipher) {
			cipher = new FF1(this.key(`ff1 ${label}`), radix);
			this.ciphers.set(cacheKey, cipher);
		}
		const tweakBytes = Buffer.from(tweak, 'utf8');
		return decrypt ? cipher.decrypt(numerals, tweakBytes) : cipher.encrypt(numerals, tweakBytes);
	}

	private permutation(label: string, radix: number, tweak: string): number[] {
		const cacheKey = `${label}\0${radix}\0${tweak}`;
		let permutation = this.permutations.get(cacheKey);
		if (!permutation) {
			const key = this.key(`perm ${label}`);
			permutation = [...Array(radix).keys()]
				.map(i => ({ i, order: hmac(key, `${tweak}\0${i}`).toString('hex') }))
				.sort((a, b) => (a.order < b.order ? -1 : 1))
				.map(entry => entry.i);
			this.permutations.set(cacheKey, permutation);
		}
		return permutation;
	}

	/**
	 * Applies a permutation repeatedly until the result lands back in the
	 * subset the start came from. The subset is closed, so this stays a
	 * bijection on it and decrypting walks the same cycle backwards.
	 */
	private cycleWalk(step: (value: string) => string, start: string, inSubset: (value: string) => boolean): string {
		let current = step(start);
		for (let i = 0; i < 100_000 && !inSubset(current); i++) current = step(current);
		if (!inSubset(current)) throw new ProtectionError('A value could not be mapped inside its format');
		return current;
	}

	/**
	 * A number from a numeric column, or a number literal. A reversible kind
	 * takes the same path as the number's text, so a BIGINT (which arrives as
	 * text) and a number literal get the same fake; other kinds use code.
	 */
	private numeric(kind: AnonKind, text: string, decrypt: boolean): string {
		return isReversible(kind) ? this.reversible(kind, text, decrypt) : this.code(text, decrypt, () => true);
	}

	private reversible(kind: AnonKind, value: string, decrypt: boolean): string {
		const [lead, core, trail] = splitWhitespace(value);
		const normalized = kind === 'hetu' ? core.toUpperCase() : core;
		let out: string;
		if (kind === 'code') {
			out = this.code(normalized, decrypt, () => true);
		} else {
			const format = this.formats[kind as Reversible];
			out = format.accepts(normalized)
				? format.run(normalized, decrypt)
				: this.code(normalized, decrypt, candidate => !format.accepts(candidate));
		}
		return `${lead}${out}${trail}`;
	}

	/**
	 * Same length; digits, upper-case and lower-case letters stay in their
	 * places and classes. A value that reads as a number stays one (no leading
	 * zero), so it survives a numeric column; the walk stays inside that
	 * partition, which keeps it a bijection on both sides.
	 */
	private code(value: string, decrypt: boolean, inSubset: (value: string) => boolean): string {
		if (/[^\x00-\x7F]/.test(value) && /[\p{L}\p{N}]/u.test(value.replace(/[\x00-\x7F]/g, ''))) {
			// Letters and digits outside ASCII would be kept as they are.
			throw new ProtectionError('A value with non-ASCII letters or digits cannot be anonymised as a code');
		}
		const form = numericForm(value);
		const sameForm = (candidate: string) => numericForm(candidate) === form && inSubset(candidate);
		if (GUID.test(value)) {
			const upper = value !== value.toLowerCase();
			const step = (current: string) => {
				const nibbles = current.replace(/-/g, '').toLowerCase().split('').map(ch => parseInt(ch, 16));
				const out = this.crypt('code guid', 16, nibbles, 'guid', decrypt).map(n => n.toString(16)).join('');
				const guid = `${out.slice(0, 8)}-${out.slice(8, 12)}-${out.slice(12, 16)}-${out.slice(16, 20)}-${out.slice(20)}`;
				return upper ? guid.toUpperCase() : guid;
			};
			return this.cycleWalk(step, value, sameForm);
		}
		return this.cycleWalk(current => this.classes(current, decrypt), value, candidate => !GUID.test(candidate) && sameForm(candidate));
	}

	private classes(value: string, decrypt: boolean): string {
		const chars = [...value];
		const classOf = (ch: string) => (ch >= '0' && ch <= '9' ? 'D' : ch >= 'A' && ch <= 'Z' ? 'U' : ch >= 'a' && ch <= 'z' ? 'L' : 'O');
		const shape = chars.map(ch => ({ D: '9', U: 'A', L: 'a', O: ch })[classOf(ch)]).join('');
		const positions = { D: [] as number[], U: [] as number[], L: [] as number[] };
		chars.forEach((ch, i) => {
			const cls = classOf(ch);
			if (cls !== 'O') positions[cls].push(i);
		});
		const read = (cls: 'D' | 'U' | 'L') => positions[cls].map(i => chars[i]!).join('');
		const run = (cls: 'D' | 'U' | 'L', tweak: string) => {
			const base = cls === 'D' ? 48 : cls === 'U' ? 65 : 97;
			const radix = cls === 'D' ? 10 : 26;
			const numerals = positions[cls].map(i => chars[i]!.charCodeAt(0) - base);
			const out = this.crypt(`code ${cls}`, radix, numerals, `${cls}${shape}${tweak}`, decrypt);
			positions[cls].forEach((pos, k) => { chars[pos] = String.fromCharCode(base + out[k]!); });
		};
		// Each class's tweak includes the classes processed before it, so the
		// classes mix; decryption undoes them in reverse order.
		if (decrypt) {
			run('D', `${read('U')}${read('L')}`);
			run('L', read('U'));
			run('U', '');
		} else {
			run('U', '');
			run('L', read('U'));
			run('D', `${read('U')}${read('L')}`);
		}
		return chars.join('');
	}

	/** Keeps the first `keep` digits and every separator; encrypts the remaining digits. */
	private replaceDigits(value: string, keep: number, label: string, decrypt: boolean): string {
		return withDigits(value, digits => {
			const kept = digits.slice(0, keep);
			return [...kept, ...this.crypt(label, 10, digits.slice(keep), kept.join(''), decrypt)];
		});
	}

	private gsrn(value: string, decrypt: boolean): string {
		return withDigits(value, digits => {
			// An invalid check digit stays invalid by the same offset, so the fake
			// neither hides nor invents a data-quality problem and decrypts the same way.
			const delta = mod(digits[17]! - gs1Check(digits.slice(0, 17)), 10);
			const body = this.crypt('gsrn', 10, digits.slice(3, 17), digits.slice(0, 3).join(''), decrypt);
			const out = [...digits.slice(0, 3), ...body];
			out.push(mod(gs1Check(out) + delta, 10));
			return out;
		});
	}

	private hetu(value: string, decrypt: boolean): string {
		const parsed = parseHetu(value)!;
		const start = Date.UTC(parsed.century, 0, 1);
		const domain = Math.round((Date.UTC(parsed.century + 100, 0, 1) - start) / DAY_MS) * 1000;
		const width = String(domain - 1).length;
		const step = (current: string) => this.crypt('hetu', 10, digitsOf(current), String(parsed.century), decrypt).join('');
		const plain = String(parsed.dayIndex * 1000 + parsed.individual).padStart(width, '0');
		const out = Number(this.cycleWalk(step, plain, candidate => Number(candidate) < domain));
		const date = new Date(start + Math.floor(out / 1000) * DAY_MS);
		const ddmmyy = [date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCFullYear() % 100].map(n => String(n).padStart(2, '0')).join('');
		const individual = String(out % 1000).padStart(3, '0');
		const control = HETU_CONTROL[mod((Number(`${ddmmyy}${individual}`) % 31) + parsed.delta, 31)];
		return `${ddmmyy}${parsed.sign}${individual}${control}`;
	}

	/** Valid Y-tunnus values map to valid ones and invalid to invalid, so validity survives both ways. */
	private ytunnus(value: string, decrypt: boolean): string {
		const digits = digitsOf(value);
		if (ytunnusValid(digits)) {
			const step = (current: string) => this.crypt('ytunnus', 10, digitsOf(current), 'valid', decrypt).join('');
			const body = digitsOf(this.cycleWalk(step, digits.slice(0, 7).join(''), candidate => ytunnusRemainder(digitsOf(candidate)) !== 1));
			const r = ytunnusRemainder(body);
			return `${body.join('')}-${r === 0 ? 0 : 11 - r}`;
		}
		const step = (current: string) => this.crypt('ytunnus', 10, digitsOf(current), 'invalid', decrypt).join('');
		const out = this.cycleWalk(step, digits.join(''), candidate => !ytunnusValid(digitsOf(candidate)));
		return `${out.slice(0, 7)}-${out.slice(7)}`;
	}

	/** Digits kept as the country and operator prefix; undefined when the value is not a phone number. */
	private phoneKeep(value: string): number | undefined {
		if (!/^\+?[\d \-()]+$/.test(value)) return undefined;
		const digits = digitsOf(value).join('');
		let keep: number;
		if (value.startsWith('+')) keep = digits.startsWith('358') ? 5 : 4;
		else if (digits.startsWith('00358')) keep = 7;
		else if (digits.startsWith('00')) keep = 6;
		else if (digits.startsWith('0')) keep = 3;
		else keep = 2;
		return digits.length - keep >= 2 ? keep : undefined;
	}

	private phone(value: string, decrypt: boolean): string {
		return this.replaceDigits(value, this.phoneKeep(value)!, 'phone', decrypt);
	}

	private ip(value: string, decrypt: boolean): string {
		const v4 = IPV4.exec(value);
		if (v4) {
			const n = v4.slice(1, 5).reduce((acc, octet) => acc * 256 + Number(octet), 0);
			const step = (current: string) => this.crypt('ipv4', 10, digitsOf(current), '', decrypt).join('');
			let out = Number(this.cycleWalk(step, String(n).padStart(10, '0'), candidate => Number(candidate) < 2 ** 32));
			const octets: number[] = [];
			for (let i = 0; i < 4; i++) {
				octets.unshift(out % 256);
				out = Math.floor(out / 256);
			}
			return `${octets.join('.')}${v4[5] ?? ''}`;
		}
		return ipv6Compress(this.crypt('ipv6', 16, ipv6Expand(value.toLowerCase()), '', decrypt));
	}

	private isCompany(value: string): boolean {
		return COMPANY_FORM.test(value);
	}

	/** Picks list indexes from an HMAC of the normalised value and the attempt number. */
	private pick(namespace: string, norm: string, attempt: number, ...sizes: number[]): number[] {
		const digest = hmac(this.key(`dict ${namespace}`), `${norm}\0${attempt}`);
		return sizes.map((size, i) => digest.readUInt32BE((i * 4) % 28) % size);
	}

	/**
	 * Hands out the fake for a dictionary value. Word lists are small, so two
	 * real values can draw the same fake; the map shows that, and the later
	 * value draws again (8 tries) and then gets a numbered disambiguator. Two
	 * real values never share a fake.
	 */
	private dictionary(namespace: string, norm: string, real: string, generate: (attempt: number, suffix: number) => string): string {
		const known = this.map.lookupFake(namespace, norm);
		if (known !== undefined) return known;
		for (let attempt = 0; attempt < 100_000; attempt++) {
			const fake = generate(attempt % 8, attempt < 8 ? 0 : Math.floor(attempt / 8) + 1);
			if (!this.map.isTaken(namespace, fake, norm)) {
				this.map.add(namespace, norm, real, fake);
				return fake;
			}
		}
		throw new ProtectionError(`No free fake is left for a ${namespace} value`);
	}

	private name(norm: string, real: string): string {
		return this.dictionary('name', norm, real, (attempt, suffix) => {
			const [first, last] = this.pick('name', norm, attempt, FIRST_NAMES.length, LAST_NAMES.length);
			return `${FIRST_NAMES[first!]} ${LAST_NAMES[last!]}${suffix ? ` ${suffix}` : ''}`;
		});
	}

	private company(norm: string, real: string): string {
		const form = COMPANY_FORM.exec(norm)?.[2];
		const canonical = COMPANY_FORMS.find(f => f.toLowerCase() === form?.toLowerCase()) ?? 'Oy';
		return this.dictionary('company', norm, real, (attempt, suffix) => {
			const [prefix, stem] = this.pick('company', norm, attempt, COMPANY_PREFIXES.length, COMPANY_STEMS.length);
			return `${COMPANY_PREFIXES[prefix!]}${COMPANY_STEMS[stem!]}${suffix ? ` ${suffix}` : ''} ${canonical}`;
		});
	}

	private personWords(namespace: string, norm: string, attempt: number): [string, string] {
		const [first, last] = this.pick(namespace, norm, attempt, FIRST_NAMES.length, LAST_NAMES.length);
		return [ascii(FIRST_NAMES[first!]!), ascii(LAST_NAMES[last!]!)];
	}

	private email(norm: string, real: string): string {
		return this.dictionary('email', norm, real, (attempt, suffix) => {
			const [first, last] = this.personWords('email', norm, attempt);
			return `${first}.${last}${suffix || ''}@example.invalid`;
		});
	}

	private login(norm: string, real: string): string {
		return this.dictionary('login', norm, real, (attempt, suffix) => {
			const [first, last] = this.personWords('login', norm, attempt);
			const tail = suffix || '';
			if (norm.includes('@')) return `${first}.${last}${tail}@example.invalid`;
			if (norm.includes('\\')) return `example\\${first}.${last}${tail}`;
			if (norm.includes('.')) return `${first}.${last}${tail}`;
			return `${first}${last}${tail}`;
		});
	}

	private street(norm: string, real: string): string {
		const firstDigit = norm.search(/\d/);
		const rest = firstDigit === -1 ? '' : norm.slice(firstDigit);
		return this.dictionary('street', norm, real, (attempt, suffix) => {
			const [stem, type] = this.pick('street', norm, attempt, STREET_STEMS.length, STREET_TYPES.length);
			const digest = hmac(this.key('dict street number'), `${norm}\0${attempt}`);
			let k = 0;
			const next = () => digest[k++ % digest.length]!;
			// The house number keeps its pattern (digits, letters, separators) but not its value.
			const number = rest.replace(/\d+|[A-Z]|[a-z]/g, token => {
				if (/^\d+$/.test(token)) {
					return [...token].map((_, i) => String(i === 0 && token.length > 1 ? 1 + (next() % 9) : next() % 10)).join('');
				}
				const letter = String.fromCharCode(65 + (next() % 8));
				return token === token.toLowerCase() ? letter.toLowerCase() : letter;
			});
			const street = `${STREET_STEMS[stem!]}${STREET_TYPES[type!]}${suffix ? ` ${suffix}` : ''}`;
			return number ? `${street} ${number}` : street;
		});
	}

	/** One word from one list: a first name, a last name or a municipality. */
	private word(namespace: 'first' | 'last' | 'city', list: readonly string[], norm: string, real: string): string {
		return this.dictionary(namespace, norm, real, (attempt, suffix) => {
			const [index] = this.pick(namespace, norm, attempt, list.length);
			return `${list[index!]}${suffix ? ` ${suffix}` : ''}`;
		});
	}

	/**
	 * Moves every number in the value to a deterministic point in the same
	 * 10 km cell: 10 000 units for metric grid values, 0.1 degree otherwise.
	 * A collision draws a new point instead of a disambiguator, which would
	 * break the number format.
	 */
	private geo(value: string): string {
		const norm = value.trim();
		// Without a number nothing would change, and the label would pass as its own fake.
		if (!/\d/.test(norm)) throw new ProtectionError('A geo value without coordinates cannot be anonymised');
		return this.dictionary('geo', norm, value, (attempt, suffix) => {
			const digest = hmac(this.key('dict geo'), `${norm}\0${attempt + suffix * 8}`);
			let k = 0;
			return value.replace(/-?\d+(?:\.\d+)?/g, token => {
				const number = Number(token);
				const decimals = token.includes('.') ? token.split('.')[1]!.length : 0;
				const cell = Math.abs(number) >= 1000 ? 10_000 : 0.1;
				const base = Math.floor(number / cell) * cell;
				const fraction = digest.readUInt32BE((k++ * 4) % 28) / 2 ** 32;
				return (base + fraction * cell).toFixed(Math.max(decimals, cell < 1 ? 2 : 0));
			});
		});
	}

	private iban(value: string): string {
		return withDigits(value, digits => {
			const check = (bban: number[]) => String(98 - Number(BigInt(`${bban.join('')}151800`) % 97n)).padStart(2, '0');
			const valid = check(digits.slice(2)) === digits.slice(0, 2).join('');
			const bban = this.crypt('iban', 10, digits.slice(2), 'FI', false);
			return [...(valid ? check(bban).split('').map(Number) : digits.slice(0, 2)), ...bban];
		});
	}

	/**
	 * Replaces the identifiers it can recognise with the fake of their own
	 * kind, so a GSRN inside a note matches the GSRN column. Names in prose are
	 * not recognised.
	 */
	private text(value: string): string {
		const pattern = /(\b\d{6}[-+A-FU-Y]\d{3}[0-9A-Y]\b)|(\bFI\d{2}(?: ?\d{4}){3} ?\d{2}\b)|(\b643\d{15}\b)|([A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,})|((?:\+358|00358|\b0)[ -]?\d{1,3}(?:[ -]?\d){5,8}\b)/g;
		return value.replace(pattern, (match, hetu?: string, iban?: string, gsrn?: string, email?: string) => {
			if (hetu) return this.reversible('hetu', match, false);
			if (iban) return this.iban(match);
			if (gsrn) return this.reversible('gsrn', match, false);
			if (email) return this.email(match.toLowerCase(), match);
			return this.reversible('phone', match, false);
		});
	}
}
