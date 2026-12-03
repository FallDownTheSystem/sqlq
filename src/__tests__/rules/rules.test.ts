import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describeRule, loadRules, parseRules, ruleLabel, RuleSet, wildcardPattern } from '../../rules/rules.js';
import { ProtectionError } from '../../errors.js';

const column = (database: string, schema: string, object: string, name: string) => ({ database, schema, object, column: name });

describe('parseRules', () => {
	it('should read sections, rules, kinds and comments', () => {
		const sections = parseRules([
			'# header',
			'[db: Trade_*, Other]',
			'anon  dbo.UsePlace.UsePlace_GSRN gsrn   # trailing comment',
			'hide  dbo.UsePlace.Notes',
			'',
			'[db: *]',
			'block dbo.aspnet_Membership.Password*',
		].join('\n'), 'rules');

		expect(sections).toHaveLength(2);
		expect(sections[0]!.rules.map(r => [r.action, r.kind, r.column, r.source])).toEqual([
			['anon', 'gsrn', 'UsePlace_GSRN', 'rules:3'],
			['hide', undefined, 'Notes', 'rules:4'],
		]);
		expect(sections[1]!.rules[0]!.action).toBe('block');
	});

	it.each([
		['a rule before any section', 'hide dbo.T.C', 'before the first'],
		['an unknown rule', '[db: *]\nmask dbo.T.C', 'unknown rule "mask"'],
		['an unknown kind', '[db: *]\nanon dbo.T.C iban', 'unknown anon kind'],
		['anon without a kind', '[db: *]\nanon dbo.T.C', 'anon needs'],
		['hide with a kind', '[db: *]\nhide dbo.T.C name', 'takes only'],
		['a two-part target', '[db: *]\nhide T.C', 'is not <schema>.<object>.<column>'],
		['an empty database pattern', '[db: a, ]', 'empty database pattern'],
		['an unknown unlisted mode', 'unlisted hide', 'use "unlisted block" or "unlisted keep"'],
		['unlisted inside a section', '[db: a]\nunlisted block', 'must come before the first'],
	])('should refuse %s', (_name, text, message) => {
		expect(() => parseRules(text, 'rules')).toThrow(ProtectionError);
		expect(() => parseRules(text, 'rules')).toThrow(message);
	});

	it('should accept bracketed parts', () => {
		const [section] = parseRules('[db: *]\nhide [dbo].[My.Table].[Col]', 'rules');
		expect(section!.rules[0]!.object).toBe('My.Table');
	});
});

describe('unlisted block', () => {
	const rules = (...files: string[]) => new RuleSet(files.flatMap((text, i) => parseRules(text, `file${i}`)));

	it('should be off without the line, and off with "unlisted keep"', () => {
		expect(rules('[db: A]\nhide dbo.T.C').unlistedBlock()).toBeUndefined();
		expect(rules('unlisted keep\n[db: A]').unlistedBlock()).toBeUndefined();
	});

	it('should turn on from either file, and a keep in the other file cannot turn it off', () => {
		const set = rules('unlisted block\n[db: A]', 'unlisted keep\n[db: B]');
		expect(set.unlistedBlock()).toBe('file0:1');
		expect(set.isEmpty()).toBe(false);
	});

	it('should list a database by a pattern with a literal character, also in an empty section', () => {
		const set = rules('unlisted block\n[db: *]\nblock dbo.T.Password\n[db: Trade_*, ?]\n[db: Billing]\nallow dbo.T.*');
		expect(set.isListed('Trade_Prod')).toBe(true);
		expect(set.isListed('billing')).toBe(true);
		expect(set.isListed('X')).toBe(false);
		expect(set.isListed('Reporting')).toBe(false);
	});
});

describe('wildcardPattern', () => {
	it('should match * and ? and nothing else, case-insensitively', () => {
		expect(wildcardPattern('EnerityTrade_*').test('eneritytrade_prod')).toBe(true);
		expect(wildcardPattern('Site_*Pw').test('Site_FtpPw')).toBe(true);
		expect(wildcardPattern('a?c').test('abc')).toBe(true);
		expect(wildcardPattern('a.c').test('abc')).toBe(false);
		expect(wildcardPattern('Trade').test('Trade2')).toBe(false);
	});
});

describe('RuleSet', () => {
	const rules = new RuleSet([
		...parseRules('[db: *]\nanon dbo.Users.Email email\nhide dbo.Users.Notes', 'global'),
		...parseRules('[db: Trade_*]\nhide dbo.Users.Email\nblock dbo.Users.Note*\nanon dbo.Contract.*Code code', 'project'),
	]);

	it('should apply every matching section with block > hide > anon', () => {
		expect(rules.ruleFor(column('Trade_1', 'dbo', 'Users', 'Email'))!.action).toBe('hide');
		expect(rules.ruleFor(column('Other', 'dbo', 'Users', 'Email'))!.action).toBe('anon');
		expect(rules.ruleFor(column('Trade_1', 'dbo', 'Users', 'Notes'))!.action).toBe('block');
	});

	it('should match object and column wildcards', () => {
		expect(rules.ruleFor(column('Trade_1', 'dbo', 'Contract', 'CustomerCode'))!.kind).toBe('code');
		expect(rules.ruleFor(column('Trade_1', 'dbo', 'Contract', 'CustomerName'))).toBeUndefined();
	});

	it('should leave a database with no matching section unprotected', () => {
		const tradeOnly = new RuleSet(parseRules('[db: Trade_*]\nhide dbo.T.C', 'r'));
		expect(tradeOnly.matchesDatabase('Reporting')).toBe(false);
		expect(tradeOnly.ruleFor(column('Reporting', 'dbo', 'T', 'C'))).toBeUndefined();
	});

	it('should give a column the anon kind of its most specific rule', () => {
		const layered = new RuleSet(parseRules('[db: *]\nanon dbo.T.*PostalCode postal\nanon dbo.T.*Code code\nanon dbo.T.C name\nanon dbo.T.* code', 'r'));
		expect(layered.ruleFor(column('X', 'dbo', 'T', 'CustomerPostalCode'))!.kind).toBe('postal');
		expect(layered.ruleFor(column('X', 'dbo', 'T', 'CustomerCode'))!.kind).toBe('code');
		expect(layered.ruleFor(column('X', 'dbo', 'T', 'C'))!.kind).toBe('name');
	});

	it('should refuse a column with equally specific anon rules of two kinds', () => {
		const clash = new RuleSet(parseRules('[db: *]\nanon dbo.T.A* name\nanon dbo.T.*C code', 'r'));
		expect(() => clash.ruleFor(column('X', 'dbo', 'T', 'AC'))).toThrow('different kinds');
		expect(clash.rulesFor(column('X', 'dbo', 'T', 'AC'))).toHaveLength(2);
	});

	it('should refuse a derived anon rule that disagrees with the column rule', () => {
		const mixed = new RuleSet(parseRules('[db: *]\nanon dbo.T.C name', 'r'));
		mixed.addDerived(column('X', 'dbo', 'T', 'C'), { action: 'anon', kind: 'code', schema: 'dbo', object: 'V', column: 'C', source: 'v' });
		expect(() => mixed.ruleFor(column('X', 'dbo', 'T', 'C'))).toThrow('different kinds');
	});

	it('should hide columns no rule names in a default hide section, except allowed and catalog columns', () => {
		const listed = new RuleSet(parseRules('[db: Trade_*]\ndefault hide\nallow dbo.T.*\nanon dbo.T.Email email\n[db: Other]\nhide dbo.T.Notes', 'r'));
		expect(listed.ruleFor(column('Trade_1', 'dbo', 'T', 'Id'))).toBeUndefined();
		expect(listed.ruleFor(column('Trade_1', 'dbo', 'T', 'Email'))!.kind).toBe('email');
		const hidden = listed.ruleFor(column('Trade_1', 'dbo', 'U', 'Id'))!;
		expect(hidden.action).toBe('hide');
		expect(hidden.isDefault).toBe(true);
		expect(describeRule(hidden)).toBe('default hide (r:2)');
		expect(listed.ruleFor(column('Trade_1', 'sys', 'tables', 'name'))).toBeUndefined();
		expect(listed.ruleFor(column('Other', 'dbo', 'U', 'Id'))).toBeUndefined();
		expect(listed.matchesDatabase('Trade_1')).toBe(true);
	});

	it('should make a section with only default hide count as rules', () => {
		const only = new RuleSet(parseRules('[db: X]\ndefault hide', 'r'));
		expect(only.isEmpty()).toBe(false);
		expect(only.matchesDatabase('X')).toBe(true);
	});

	it('should reject a default line it does not know', () => {
		expect(() => parseRules('[db: X]\ndefault show', 'r')).toThrow('use "default hide" or "default keep"');
		expect(() => parseRules('[db: X]\nallow dbo.T.C extra', 'r')).toThrow('allow takes only');
	});

	it('should keep names with dots apart in its cache', () => {
		const dotted = new RuleSet(parseRules('[db: *]\nhide dbo.[A.B].C', 'r'));
		expect(dotted.ruleFor(column('X', 'dbo', 'A', 'B.C'))).toBeUndefined();
		expect(dotted.ruleFor(column('X', 'dbo', 'A.B', 'C'))!.action).toBe('hide');
	});

	it('should label rules for metadata output', () => {
		expect(ruleLabel(rules.ruleFor(column('Other', 'dbo', 'Users', 'Email'))!)).toBe('[anon:email]');
		expect(ruleLabel(rules.ruleFor(column('Other', 'dbo', 'Users', 'Notes'))!)).toBe('[hidden]');
		expect(ruleLabel(rules.ruleFor(column('Trade_1', 'dbo', 'Users', 'Notes'))!)).toBe('[blocked]');
	});
});

describe('loadRules', () => {
	let cwd: string;
	let globalDir: string;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), 'sqlq-cwd-'));
		globalDir = mkdtempSync(join(tmpdir(), 'sqlq-global-'));
	});

	afterEach(() => {
		rmSync(cwd, { recursive: true, force: true });
		rmSync(globalDir, { recursive: true, force: true });
	});

	it('should merge the project and the global file', () => {
		writeFileSync(join(cwd, '.sqlq-rules'), '[db: *]\nhide dbo.T.Project');
		writeFileSync(join(globalDir, '.sqlq-rules'), '[db: *]\nblock dbo.T.Global');
		const { rules, files } = loadRules({ cwd, globalDir });
		expect(files).toHaveLength(2);
		expect(rules.ruleFor(column('X', 'dbo', 'T', 'Project'))!.action).toBe('hide');
		expect(rules.ruleFor(column('X', 'dbo', 'T', 'Global'))!.action).toBe('block');
	});

	it('should load nothing when neither file exists', () => {
		const { rules, files } = loadRules({ cwd, globalDir });
		expect(files).toEqual([]);
		expect(rules.isEmpty()).toBe(true);
	});

	it('should refuse when either file has an error', () => {
		writeFileSync(join(cwd, '.sqlq-rules'), '[db: *]\nhide dbo.T.C');
		writeFileSync(join(globalDir, '.sqlq-rules'), '[db: *]\nhyde dbo.T.C');
		expect(() => loadRules({ cwd, globalDir })).toThrow(/sqlq-rules:2: unknown rule "hyde"/);
	});
});
