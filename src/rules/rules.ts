import { readFileSync } from 'fs';
import { join } from 'path';
import { ProtectionError } from '../errors.js';
import { ParameterValidator } from '../validation.js';

export const RULES_FILE_NAME = '.sqlq-rules';

export const ANON_KINDS = [
	'name',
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
export type RuleAction = 'block' | 'hide' | 'anon';

export interface Rule {
	action: RuleAction;
	/** Set only for anon. */
	kind?: AnonKind;
	schema: string;
	object: string;
	column: string;
	/** `file:line`, shown in refusals so the reader can find the rule. */
	source: string;
}

interface CompiledRule extends Rule {
	matchSchema: RegExp;
	matchObject: RegExp;
	matchColumn: RegExp;
}

interface Section {
	databases: RegExp[];
	rules: CompiledRule[];
}

/** The parts of a column as SQL Server names them; names compare case-insensitively. */
export interface ColumnName {
	database: string;
	schema: string;
	object: string;
	column: string;
}

const STRENGTH: Record<RuleAction, number> = { anon: 1, hide: 2, block: 3 };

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
			sections.push({ databases: patterns.map(wildcardPattern), rules: [] });
			return;
		}

		const words = line.split(/\s+/);
		const action = words[0]!.toLowerCase();
		if (action !== 'block' && action !== 'hide' && action !== 'anon') {
			throw new ProtectionError(`Rules file error at ${where}: unknown rule "${words[0]}" (use block, hide or anon)`);
		}
		const current = sections[sections.length - 1];
		if (!current) {
			throw new ProtectionError(`Rules file error at ${where}: rule before the first [db: ...] section`);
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
		return this.sections.every(section => section.rules.length === 0);
	}

	matchesDatabase(database: string): boolean {
		return this.sections.some(section => section.rules.length > 0 && section.databases.some(p => p.test(database)));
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
	 * The strongest rule for the column: block > hide > anon. Two anon rules of
	 * different kinds cannot both be applied, so the column is treated as
	 * unusable rather than picking one.
	 */
	ruleFor(column: ColumnName): Rule | undefined {
		const key = columnKey(column);
		if (this.cache.has(key)) return this.cache.get(key);
		const rule = this.strongest(column, key);
		this.cache.set(key, rule);
		return rule;
	}

	private strongest(column: ColumnName, key: string): Rule | undefined {
		const matching = this.rulesForDatabase(column.database)
			.filter(rule => rule.matchSchema.test(column.schema)
				&& rule.matchObject.test(column.object)
				&& rule.matchColumn.test(column.column));
		const all: Rule[] = [...matching, ...(this.derived.get(key) ?? [])];
		if (all.length === 0) return undefined;

		const strongest = Math.max(...all.map(rule => STRENGTH[rule.action]));
		const top = all.filter(rule => STRENGTH[rule.action] === strongest);
		if (top[0]!.action === 'anon') {
			const kinds = new Set(top.map(rule => rule.kind));
			if (kinds.size > 1) {
				throw new ProtectionError(
					`Column ${columnText(column)} has anon rules of different kinds: ${top.map(describeRule).join('; ')}`,
					['Give the column one anon kind in the rules files'],
				);
			}
		}
		return top[0];
	}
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
