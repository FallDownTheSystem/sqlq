import { readFileSync } from 'fs';
import { join } from 'path';
import { ProtectionError } from '../errors.js';
import { ParameterValidator } from '../validation.js';

export const RULES_FILE_NAME = '.sqlq-rules';

export const ANON_KINDS = [
	'name',
	'first',
	'last',
	'company',
	'party',
	'email',
	'phone',
	'hetu',
	'ytunnus',
	'gsrn',
	'code',
	'street',
	'postal',
	'city',
	'geo',
	'ip',
	'login',
	'text',
] as const;

export type AnonKind = typeof ANON_KINDS[number];
/** `allow` only lifts a section's `default hide`; the others protect the column. */
export type RuleAction = 'block' | 'hide' | 'anon' | 'allow';
export type ProtectingAction = Exclude<RuleAction, 'allow'>;

export interface Rule {
	action: RuleAction;
	/** Set only for anon. */
	kind?: AnonKind;
	schema: string;
	object: string;
	column: string;
	/** `file:line`, shown in refusals so the reader can find the rule. */
	source: string;
	/** True for the hide a `default hide` section gives a column no rule names. */
	isDefault?: boolean;
}

interface CompiledRule extends Rule {
	matchSchema: RegExp;
	matchObject: RegExp;
	matchColumn: RegExp;
}

interface Section {
	databases: RegExp[];
	/** The database patterns with a literal character: only these list a database for `unlisted block`. */
	listing: RegExp[];
	rules: CompiledRule[];
	/** `file:line` of a `default hide` line: columns no rule names are hidden. */
	defaultHide?: string;
	/**
	 * `file:line` of an `unlisted block` line. The line stands before every
	 * section and is kept as a section that matches no database, so the merged
	 * files stay one list of sections.
	 */
	unlistedBlock?: string;
}

/** Catalog metadata, not data: `default hide` and `unlisted block` do not apply to these schemas. */
const METADATA_SCHEMAS = new Set(['sys', 'information_schema']);

export function isMetadataSchema(schema: string): boolean {
	return METADATA_SCHEMAS.has(schema.toLowerCase());
}

/** The parts of a column as SQL Server names them; names compare case-insensitively. */
export interface ColumnName {
	database: string;
	schema: string;
	object: string;
	column: string;
}

const STRENGTH: Record<RuleAction, number> = { allow: 0, anon: 1, hide: 2, block: 3 };

/** `*` matches any run of characters and `?` one character; everything else is literal. */
export function wildcardPattern(pattern: string): RegExp {
	const body = pattern
		.split('')
		.map(ch => (ch === '*' ? '.*' : ch === '?' ? '.' : ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
		.join('');
	return new RegExp(`^${body}$`, 'i');
}

/**
 * Parses one rules file. Any line it does not understand is an error, because
 * a rule that is silently skipped protects nothing.
 */
export function parseRules(text: string, file: string): Section[] {
	const sections: Section[] = [];
	const lines = text.replace(/^﻿/, '').split(/\r?\n/);

	lines.forEach((raw, index) => {
		const where = `${file}:${index + 1}`;
		const line = raw.replace(/(^|\s)#.*$/, '').trim();
		if (!line) return;

		const section = /^\[\s*db\s*:(.*)\]$/i.exec(line);
		if (section) {
			const patterns = section[1]!.split(',').map(p => p.trim());
			if (patterns.some(p => !p)) {
				throw new ProtectionError(`Rules file error at ${where}: empty database pattern in "${line}"`);
			}
			sections.push({
				databases: patterns.map(wildcardPattern),
				listing: patterns.filter(p => /[^*?]/.test(p)).map(wildcardPattern),
				rules: [],
			});
			return;
		}

		const words = line.split(/\s+/);
		const action = words[0]!.toLowerCase();
		if (action === 'unlisted') {
			const mode = words[1]?.toLowerCase();
			if (words.length !== 2 || (mode !== 'block' && mode !== 'keep')) {
				throw new ProtectionError(`Rules file error at ${where}: use "unlisted block" or "unlisted keep"`);
			}
			if (sections.some(section => !section.unlistedBlock)) {
				throw new ProtectionError(`Rules file error at ${where}: "unlisted" must come before the first [db: ...] section`);
			}
			if (mode === 'block') sections.push({ databases: [], listing: [], rules: [], unlistedBlock: where });
			return;
		}
		if (action !== 'block' && action !== 'hide' && action !== 'anon' && action !== 'allow' && action !== 'default') {
			throw new ProtectionError(`Rules file error at ${where}: unknown rule "${words[0]}" (use block, hide, anon, allow, default or unlisted)`);
		}
		const current = sections.filter(section => !section.unlistedBlock).at(-1);
		if (!current) {
			throw new ProtectionError(`Rules file error at ${where}: rule before the first [db: ...] section`);
		}
		if (action === 'default') {
			const mode = words[1]?.toLowerCase();
			if (words.length !== 2 || (mode !== 'hide' && mode !== 'keep')) {
				throw new ProtectionError(`Rules file error at ${where}: use "default hide" or "default keep"`);
			}
			if (mode === 'hide') current.defaultHide = where;
			else delete current.defaultHide;
			return;
		}
		const expected = action === 'anon' ? 3 : 2;
		if (words.length !== expected) {
			throw new ProtectionError(action === 'anon'
				? `Rules file error at ${where}: anon needs <schema>.<object>.<column> <kind>`
				: `Rules file error at ${where}: ${action} takes only <schema>.<object>.<column>`);
		}
		const parts = ParameterValidator.splitQualifiedName(words[1]!);
		if (parts.length !== 3 || parts.some(p => !p)) {
			throw new ProtectionError(`Rules file error at ${where}: "${words[1]}" is not <schema>.<object>.<column>`);
		}
		let kind: AnonKind | undefined;
		if (action === 'anon') {
			const word = words[2]!.toLowerCase();
			if (!(ANON_KINDS as readonly string[]).includes(word)) {
				throw new ProtectionError(`Rules file error at ${where}: unknown anon kind "${words[2]}" (kinds: ${ANON_KINDS.join(', ')})`);
			}
			kind = word as AnonKind;
		}

		const [schema, object, column] = parts as [string, string, string];
		current.rules.push({
			action,
			...(kind ? { kind } : {}),
			schema,
			object,
			column,
			source: where,
			matchSchema: wildcardPattern(schema),
			matchObject: wildcardPattern(object),
			matchColumn: wildcardPattern(column),
		});
	});

	return sections;
}

export function describeRule(rule: Rule): string {
	if (rule.isDefault) return `default hide (${rule.source})`;
	const target = `${rule.schema}.${rule.object}.${rule.column}`;
	return `${rule.action} ${target}${rule.kind ? ` ${rule.kind}` : ''} (${rule.source})`;
}

/** The label an agent sees next to a protected column in metadata output. */
export function ruleLabel(rule: Rule): string {
	if (rule.action === 'anon') return `[anon:${rule.kind}]`;
	return rule.action === 'hide' ? '[hidden]' : '[blocked]';
}

/** A column name followed by its protection label, when it has one. */
export function withLabel(column: string, label: string | null | undefined): string {
	return label ? `${column} ${label}` : column;
}

export class RuleSet {
	private readonly sections: Section[];
	/** Rules on base columns derived from rules on views, keyed by columnKey. */
	private readonly derived = new Map<string, Rule[]>();
	/** ruleFor answers by column key; a query asks about the same columns many times. */
	private readonly cache = new Map<string, Rule | undefined>();

	constructor(sections: Section[]) {
		this.sections = sections;
	}

	static empty(): RuleSet {
		return new RuleSet([]);
	}

	isEmpty(): boolean {
		return this.sections.every(section => section.rules.length === 0 && !section.defaultHide && !section.unlistedBlock);
	}

	/**
	 * `file:line` of an `unlisted block` line in any file. Either file can turn
	 * it on and neither can turn it off, as with every other rule.
	 */
	unlistedBlock(): string | undefined {
		return this.sections.find(section => section.unlistedBlock)?.unlistedBlock;
	}

	/**
	 * True when a section names the database with a pattern that has a literal
	 * character. `[db: *]` applies its rules everywhere but lists no database,
	 * so an `unlisted block` still needs a section of its own. An empty section
	 * lists a database with no rules.
	 */
	isListed(database: string): boolean {
		return this.sections.some(section => section.listing.some(p => p.test(database)));
	}

	matchesDatabase(database: string): boolean {
		return this.sections.some(section => (section.rules.length > 0 || section.defaultHide) && section.databases.some(p => p.test(database)));
	}

	/** True when an allow rule names the column. */
	isAllowed(column: ColumnName): boolean {
		return this.rulesForDatabase(column.database).some(rule => rule.action === 'allow' && matches(rule, column));
	}

	hasAnon(): boolean {
		return this.sections.some(section => section.rules.some(rule => rule.action === 'anon'));
	}

	/** Every rule of every section that applies to the database. */
	rulesForDatabase(database: string): CompiledRule[] {
		return this.sections
			.filter(section => section.databases.some(p => p.test(database)))
			.flatMap(section => section.rules);
	}

	hasDerived(): boolean {
		return this.derived.size > 0;
	}

	addDerived(column: ColumnName, rule: Rule): void {
		const key = columnKey(column);
		const list = this.derived.get(key) ?? [];
		list.push(rule);
		this.derived.set(key, list);
		this.cache.clear();
	}

	/**
	 * The rule that protects the column: block > hide > anon, then the hide of
	 * a `default hide` section for a column no rule names. An allow rule never
	 * weakens a protecting rule; it only lifts the default. Two anon rules of
	 * different kinds that are equally specific cannot both be applied, so the
	 * column is treated as unusable rather than picking one.
	 */
	ruleFor(column: ColumnName): Rule | undefined {
		const key = columnKey(column);
		if (this.cache.has(key)) return this.cache.get(key);
		const top = this.rulesFor(column);
		if (new Set(top.map(rule => rule.kind)).size > 1) {
			throw new ProtectionError(
				`Refused: column ${columnText(column)} has anon rules of different kinds: ${top.map(describeRule).join('; ')}`,
				['Give the column one anon kind in the rules files'],
			);
		}
		const rule = top[0] ?? this.defaultRule(column);
		this.cache.set(key, rule);
		return rule;
	}

	private defaultRule(column: ColumnName): Rule | undefined {
		if (isMetadataSchema(column.schema)) return undefined;
		const section = this.sections.find(s => s.defaultHide && s.databases.some(p => p.test(column.database)));
		if (!section || this.isAllowed(column)) return undefined;
		return { action: 'hide', schema: '*', object: '*', column: '*', source: section.defaultHide!, isDefault: true };
	}

	/**
	 * The rules that decide the column, without the kind check of ruleFor: a
	 * view column whose rules conflict passes them all to its base column, so
	 * the conflict refuses only the queries that use that column.
	 *
	 * Among anon rules written for the column, the most specific pattern wins
	 * (`*PostalCode postal` over `*Code code`), because a rules file names a
	 * broad pattern first and its exceptions after. Rules derived from views
	 * name other objects, so their patterns are not comparable and they must
	 * agree with the winner.
	 */
	rulesFor(column: ColumnName): Rule[] {
		const matching = this.rulesForDatabase(column.database)
			.filter(rule => rule.action !== 'allow' && matches(rule, column));
		const derived = this.derived.get(columnKey(column)) ?? [];
		const all: Rule[] = [...matching, ...derived];
		if (all.length === 0) return [];

		const strongest = Math.max(...all.map(rule => STRENGTH[rule.action]));
		const top = (rules: Rule[]) => rules.filter(rule => STRENGTH[rule.action] === strongest);
		if (strongest !== STRENGTH.anon) return top(all);
		return [...mostSpecific(top(matching)), ...top(derived)];
	}
}

function matches(rule: CompiledRule, column: ColumnName): boolean {
	return rule.matchSchema.test(column.schema) && rule.matchObject.test(column.object) && rule.matchColumn.test(column.column);
}

/** Literal characters per part, column first: the part that names the data decides. */
function specificity(rule: Rule): number[] {
	return [rule.column, rule.object, rule.schema].map(part => part.replace(/[*?]/g, '').length);
}

function compareSpecificity(a: Rule, b: Rule): number {
	const [x, y] = [specificity(a), specificity(b)];
	const index = x.findIndex((value, i) => value !== y[i]);
	return index === -1 ? 0 : x[index]! - y[index]!;
}

function mostSpecific(rules: Rule[]): Rule[] {
	if (rules.length < 2) return rules;
	const best = rules.reduce((a, b) => (compareSpecificity(b, a) > 0 ? b : a));
	return rules.filter(rule => compareSpecificity(rule, best) === 0);
}

export function columnText(column: ColumnName): string {
	return `${column.database}.${column.schema}.${column.object}.${column.column}`;
}

/** Names can contain dots ([A.B]), so the key keeps the parts apart. */
function columnKey(column: ColumnName): string {
	return JSON.stringify([column.database, column.schema, column.object, column.column]).toLowerCase();
}

export interface RulesLocations {
	cwd: string;
	globalDir: string;
}

export interface LoadedRules {
	rules: RuleSet;
	/** The files that exist and were read. */
	files: string[];
}

function readIfExists(path: string): string | undefined {
	try {
		return readFileSync(path, 'utf-8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw new ProtectionError(`Cannot read the rules file ${path}: ${(error as Error).message}`);
	}
}

/**
 * Reads `.sqlq-rules` from the working directory and from the global config
 * folder and merges them. Both always apply: a project file must never switch
 * off the global protection by shadowing it.
 */
export function loadRules(locations: RulesLocations): LoadedRules {
	const paths = [...new Set([join(locations.cwd, RULES_FILE_NAME), join(locations.globalDir, RULES_FILE_NAME)])];
	const sections: Section[] = [];
	const files: string[] = [];
	for (const path of paths) {
		const text = readIfExists(path);
		if (text === undefined) continue;
		files.push(path);
		sections.push(...parseRules(text, path));
	}
	return { rules: new RuleSet(sections), files };
}
