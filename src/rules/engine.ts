import type { RowSet } from '../connection.js';
import { ProtectionError, QueryError, SecurityError, SqlqError } from '../errors.js';
import { QueryValidator } from '../security.js';
import { isIdentifier, stringValue, tokenize, type Token } from '../sql-tokens.js';
import { escapeLike } from '../tools/objects.js';
import type { QueryParam } from '../types.js';
import { Anonymizer, isReversible } from './anon/kinds.js';
import { deriveKey, loadMasterKey, type KeyStore } from './anon/keys.js';
import { FakeMap, withMapLock } from './anon/map.js';
import { lineage, parsePlan, type Lineage, type Plan, type PlanColumn } from './plan.js';
import {
	columnText,
	describeRule,
	isMetadataSchema,
	loadRules,
	ruleLabel,
	RuleSet,
	type AnonKind,
	type ColumnName,
	type Rule,
} from './rules.js';

/** Labels a column with its rule ([anon:gsrn], [hidden], [blocked]), or undefined when unprotected. */
export type Annotate = (schema: string, object: string, column: string) => string | undefined;

/** The connection operations the engine needs; SqlServerConnection provides them. */
export interface EngineConnection {
	queryWithParams<T = any>(query: string, params: QueryParam[]): Promise<{ recordset: T[] }>;
	queryRows(query: string): Promise<RowSet>;
	showPlan(query: string): Promise<string>;
}

export interface ProtectionOptions {
	cwd: string;
	globalDir: string;
	keyStore: KeyStore;
	mapPath: string;
}

export interface RunOptions {
	maxRows: number;
	/**
	 * Real values for a `.pi.` export file: hide and anon do not apply, block
	 * still does, and execution errors never carry a message.
	 */
	raw?: boolean;
}

/** `keep` keeps the value, `drop` removes the column, `anon` replaces values with fakes, `token` with tokens. */
type Action = { type: 'keep' } | { type: 'drop' } | { type: 'token' } | { type: 'anon'; kind: AnonKind; rule: Rule };

/** The protecting rules of the columns whose values reach an output column unchanged, and of those it is computed from. */
interface Reach {
	direct: Rule[];
	computed: Rule[];
	/** A constant reaches the output beside the direct columns. */
	constants: boolean;
}

interface DescribedColumn {
	mode: number;
	column_ordinal: number;
	name: string | null;
	is_hidden: boolean;
	source_database: string | null;
	source_schema: string | null;
	source_table: string | null;
	source_column: string | null;
	error_number: number | null;
	error_message: string | null;
}

interface DatabaseCatalog {
	/** Every database the login can see. */
	all: string[];
	/** The databases the login can open, whose views can be described. */
	accessible: string[];
	/** False when the login may not see every database. */
	complete: boolean;
}

interface ViewColumnRow {
	database_name: string;
	schema_name: string;
	view_name: string;
	column_name: string;
	source_database: string | null;
	source_schema: string | null;
	source_table: string | null;
	source_column: string | null;
}

/** Runtime errors whose messages hold no row values. */
const SAFE_RUNTIME_ERRORS = new Set([-2, 229, 230, 512, 1205, 3621, 8115, 8134, 8152]);
const MARKER_PREFIX = '~sqlq~';
const MARKER = /^~sqlq~(\d+)~$/;

const COMPARISON = new Set(['=', '<>', '!=']);

function quoteIdentifier(name: string): string {
	return `[${name.replace(/]/g, ']]')}]`;
}

/** A rules wildcard (* and ?) as a LIKE pattern with LIKE's own metacharacters taken literally. */
function likePattern(wildcard: string): string {
	return escapeLike(wildcard).replace(/\*/g, '%').replace(/\?/g, '_');
}

function errorNumber(error: unknown): number | undefined {
	const e = error as { number?: unknown; originalError?: { number?: unknown; info?: { number?: unknown } } };
	const value = e?.number ?? e?.originalError?.number ?? e?.originalError?.info?.number;
	return typeof value === 'number' ? value : undefined;
}

interface Translated {
	value: string;
	numeric: boolean;
}

/** Keeps the real values that literal translation put into the query out of error messages and output. */
class Scrubber {
	private readonly reals: Translated[] = [];

	add(value: string, numeric: boolean): void {
		if (value.length > 0) this.reals.push({ value, numeric });
	}

	/** A server message, or undefined once real values are in the query and the message could quote them. */
	message(text: string | null): string | undefined {
		return this.reals.length > 0 || !text ? undefined : text;
	}

	/** The real values put into the query, for the check that none reaches the output. */
	get translated(): readonly Translated[] {
		return this.reals;
	}

	/**
	 * A compile error of the user's own text is shown. Once real values are in
	 * the query, the server can quote them in any form (cut, escaped,
	 * converted), so only the error number is shown.
	 */
	compileError(error: unknown): Error {
		if (error instanceof SqlqError) return error;
		const number = errorNumber(error);
		if (this.reals.length > 0) {
			return new QueryError(
				`The query failed${number !== undefined ? ` with SQL Server error ${number}` : ''}; the message is hidden because it can contain translated values`,
			);
		}
		const message = error instanceof Error ? error.message : String(error);
		return new QueryError(number !== undefined ? `Database error (${number}): ${message}` : message);
	}

	executeError(error: unknown): Error {
		if (error instanceof SqlqError) return error;
		const number = errorNumber(error);
		if (number !== undefined && SAFE_RUNTIME_ERRORS.has(number)) return this.compileError(error);
		return new QueryError(
			`The query failed${number !== undefined ? ` with SQL Server error ${number}` : ''}; the message is hidden because it can contain row values`,
		);
	}
}

/**
 * Applies the `.sqlq-rules` data-protection rules to user queries. Every
 * failure inside it refuses the query: a rule that cannot be checked is
 * treated as a rule that would have refused.
 */
export class Protection {
	private databases: Promise<DatabaseCatalog> | undefined;
	private current: Promise<string> | undefined;
	private viewRules: Promise<void> | undefined;
	private anonymizer: Promise<{ anon: Anonymizer; map: FakeMap }> | undefined;

	private constructor(
		private readonly rules: RuleSet,
		readonly files: string[],
		private readonly loadError: ProtectionError | undefined,
		private readonly options: Pick<ProtectionOptions, 'keyStore' | 'mapPath'> | undefined,
	) {}

	/** Never throws: a broken rules file is kept and refuses every query and every annotation. */
	static load(options: ProtectionOptions): Protection {
		try {
			const loaded = loadRules(options);
			return new Protection(loaded.rules, loaded.files, undefined, options);
		} catch (error) {
			const refusal = error instanceof ProtectionError
				? error
				: new ProtectionError(`The rules files cannot be read: ${error instanceof Error ? error.message : String(error)}`);
			return new Protection(RuleSet.empty(), [], refusal, options);
		}
	}

	/** No rules at all. For tests and for tools that never read row data. */
	static none(): Protection {
		return new Protection(RuleSet.empty(), [], undefined, undefined);
	}

	static fromRules(rules: RuleSet, options: Pick<ProtectionOptions, 'keyStore' | 'mapPath'>): Protection {
		return new Protection(rules, [], undefined, options);
	}

	get error(): ProtectionError | undefined {
		return this.loadError;
	}

	async run(connection: EngineConnection, query: string, options: RunOptions): Promise<RowSet> {
		const validation = QueryValidator.validateQuery(query);
		if (!validation.isValid) {
			throw new SecurityError(`Query validation failed: ${validation.error}`);
		}
		const sanitized = QueryValidator.sanitizeQuery(query);
		if (this.loadError) throw this.loadError;

		const scrubber = new Scrubber();
		const protectedRun = !this.rules.isEmpty() && await this.active(connection);
		// Raw exports and protected queries never show an execution message, which can hold row values.
		const execute = async (sql: string): Promise<RowSet> => {
			try {
				return await connection.queryRows(sql);
			} catch (error) {
				throw protectedRun || options.raw ? scrubber.executeError(error) : error;
			}
		};
		if (!protectedRun) return execute(QueryValidator.addRowLimit(sanitized, options.maxRows));
		if (process.env.DEBUG) {
			throw new ProtectionError(
				'Refused: DEBUG is set, and the database driver logs the query text, which holds translated real values',
				['Unset the DEBUG environment variable'],
			);
		}
		const unlisted = this.rules.unlistedBlock();
		if (unlisted) this.checkListed(await this.currentDatabase(connection), unlisted);

		let text = sanitized;
		if (this.rules.hasAnon()) text = await this.translateLiterals(connection, sanitized, scrubber);
		const final = QueryValidator.addRowLimit(text, options.maxRows);

		const [plan, , current] = await Promise.all([
			this.compile(connection, final, scrubber),
			this.deriveViewRules(connection),
			this.currentDatabase(connection),
		]);

		if (unlisted) {
			for (const object of plan.objects) {
				if (!isMetadataSchema(object.schema ?? 'dbo')) this.checkListed(object.database ?? current, unlisted);
			}
		}
		for (const reference of plan.references) {
			const rule = this.ruleFor(reference, current);
			if (rule?.action === 'block') {
				throw new ProtectionError(
					`Refused: the query uses ${this.columnLabel(reference, current)}, which the rule ${describeRule(rule)} blocks`,
					['Remove the column from the query, including from SELECT * (list the columns you need)'],
				);
			}
		}
		this.checkOpaqueParts(plan, current);

		const actions = await this.outputActions(connection, final, plan, current, scrubber, options.raw === true);
		const rowSet = await execute(final);
		if (rowSet.columns.length !== actions.length) {
			throw new ProtectionError(
				`Refused: the query returned ${rowSet.columns.length} columns but its description has ${actions.length}, so the rules cannot be applied`,
			);
		}
		if (options.raw) return rowSet;
		return this.applyActions(rowSet, actions, scrubber.translated);
	}

	/**
	 * Under `unlisted block`, every database a query runs in or reads must have
	 * a section of its own, so a database nobody wrote rules for is never read
	 * by accident. Catalog views are exempt, as they hold no row data.
	 */
	private checkListed(database: string, source: string): void {
		if (this.rules.isListed(database)) return;
		throw new ProtectionError(
			`Refused: no [db: ...] section names the database ${database}, and "unlisted block" (${source}) refuses unlisted databases`,
			[`Ask the user to add a [db: ${database}] section to a rules file; a section with no rules allows the whole database`],
		);
	}

	/**
	 * The plan hides what some parts read: a non-inlined user function and a
	 * multi-statement table function compile to plans of their own, and a
	 * second statement has its own output. None of them can be checked, so
	 * each refuses. A built-in table function (STRING_SPLIT, OPENJSON) is
	 * refused only when a protected column is passed to it, because its output
	 * has no column lineage.
	 */
	private checkOpaqueParts(plan: Plan, current: string): void {
		if (plan.statements !== 1) {
			throw new ProtectionError('Refused: the query compiles to more than one statement, so the rules cannot be checked');
		}
		if (plan.userFunctions.length > 0) {
			throw new ProtectionError(
				`Refused: the query calls the user function ${plan.userFunctions[0]}, whose reads the query plan does not show`,
				['Query the tables the function reads instead'],
			);
		}
		for (const fn of plan.tableFunctions) {
			if (fn.object !== undefined) {
				throw new ProtectionError(
					`Refused: the query calls the table function ${fn.object}, whose reads the query plan does not show`,
					['Query the tables the function reads instead'],
				);
			}
			for (const parameter of fn.parameters) {
				// An expression parameter (a subquery, STRING_AGG) is traced to the columns it is built from.
				const traced = parameter.table !== undefined ? undefined : lineage(plan, parameter);
				const inputs = traced ? [...traced.direct, ...traced.computed] : [parameter];
				if (traced?.unknown) {
					throw new ProtectionError('Refused: a value passed to a table function cannot be traced, so the rules cannot be checked');
				}
				const protectedInput = inputs.find(column => this.ruleFor(column, current) !== undefined);
				if (protectedInput) {
					throw new ProtectionError(`Refused: ${this.columnLabel(protectedInput, current)} is passed to a table function, whose output the rules cannot trace`);
				}
			}
		}
	}

	/**
	 * A function that labels a column of the database with its rule, such as
	 * [anon:gsrn], so an agent sees the rules before it writes a query.
	 */
	async annotator(connection: EngineConnection, database?: string): Promise<Annotate | undefined> {
		if (this.loadError) throw this.loadError;
		if (this.rules.isEmpty() || !(await this.active(connection))) return undefined;
		const db = database ?? await this.currentDatabase(connection);
		await this.deriveViewRules(connection);
		if (!this.rules.matchesDatabase(db) && !this.rules.hasDerived()) return undefined;
		return (schema, object, column) => {
			const rule = this.rules.ruleFor({ database: db, schema, object, column });
			return rule ? ruleLabel(rule) : undefined;
		};
	}

	private async compile(connection: EngineConnection, query: string, scrubber: Scrubber): Promise<Plan> {
		try {
			return parsePlan(await connection.showPlan(query));
		} catch (error) {
			throw this.planRefusal(error, scrubber);
		}
	}

	private planRefusal(error: unknown, scrubber: Scrubber): Error {
		if (error instanceof ProtectionError) return error;
		const compile = scrubber.compileError(error);
		return new ProtectionError(
			`Refused: the query plan is needed to check the data-protection rules and it could not be read: ${compile.message}`,
			[
				'Check the query syntax and the object names',
				'The login needs the SHOWPLAN permission in every database the query reads (GRANT SHOWPLAN TO <user>)',
			],
		);
	}

	/**
	 * True when any database on the server matches a rules section. A login
	 * without VIEW ANY DATABASE sees only some databases, and a view or an
	 * ownership chain can still reach the others, so then the rules always run.
	 */
	private async active(connection: EngineConnection): Promise<boolean> {
		if (this.rules.unlistedBlock()) return true;
		const catalog = await this.databaseCatalog(connection);
		return !catalog.complete || catalog.all.some(name => this.rules.matchesDatabase(name));
	}

	private databaseCatalog(connection: EngineConnection): Promise<DatabaseCatalog> {
		this.databases ??= (async () => {
			const rows = await this.internal<{ name: string; access: number; can_view: number }>(connection, `
				SELECT name, HAS_DBACCESS(name) AS access, HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DATABASE') AS can_view
				FROM sys.databases WHERE state = 0
				UNION SELECT DB_NAME(), 1, HAS_PERMS_BY_NAME(NULL, NULL, 'VIEW ANY DATABASE')`, []);
			return {
				all: rows.map(row => row.name),
				accessible: rows.filter(row => row.access === 1).map(row => row.name),
				complete: rows.length > 0 && rows.every(row => row.can_view === 1),
			};
		})();
		return this.databases;
	}

	private currentDatabase(connection: EngineConnection): Promise<string> {
		this.current ??= (async () => {
			const rows = await this.internal<{ name: string }>(connection, 'SELECT DB_NAME() AS name', []);
			const name = rows[0]?.name;
			if (!name) throw new ProtectionError('Refused: the current database name could not be read');
			return name;
		})();
		return this.current;
	}

	/**
	 * Fixed internal queries; a failure refuses the user query. A query that
	 * carries the user query as a parameter passes its scrubber, so the
	 * message cannot quote translated values.
	 */
	private async internal<T>(connection: EngineConnection, query: string, params: QueryParam[], scrubber?: Scrubber): Promise<T[]> {
		try {
			return (await connection.queryWithParams<T>(query, params)).recordset;
		} catch (error) {
			const message = scrubber ? scrubber.compileError(error).message : error instanceof Error ? error.message : String(error);
			throw new ProtectionError(`Refused: a check of the data-protection rules failed: ${message}`);
		}
	}

	private ruleFor(column: PlanColumn, current: string): Rule | undefined {
		if (column.table === undefined) return undefined;
		return this.rules.ruleFor(this.columnName(column, current));
	}

	/** A missing database is the current one and a missing schema dbo, as the server resolves them. */
	private columnName(column: { database?: string | null | undefined; schema?: string | null | undefined; table?: string | null | undefined; column: string }, current: string): ColumnName {
		return {
			database: column.database ?? current,
			schema: column.schema ?? 'dbo',
			object: column.table ?? '',
			column: column.column,
		};
	}

	private columnLabel(column: PlanColumn, current: string): string {
		return columnText(this.columnName(column, current));
	}

	/**
	 * A rule written for a view also protects the base column the view reads,
	 * because the plan only shows base tables. Each matching view's columns are
	 * traced to their base columns once per run.
	 */
	private deriveViewRules(connection: EngineConnection): Promise<void> {
		this.viewRules ??= (async () => {
			const databases = (await this.databaseCatalog(connection)).accessible.filter(name => this.rules.matchesDatabase(name));
			const branches: string[] = [];
			const params: QueryParam[] = [];
			databases.forEach((database, d) => {
				const rules = this.rules.rulesForDatabase(database);
				const objects = [...new Set(rules.map(rule => likePattern(rule.object)))];
				if (objects.length === 0) return;
				params.push({ name: `db${d}`, value: database });
				const filters = objects.map((pattern, p) => {
					params.push({ name: `p${d}_${p}`, value: pattern });
					// Rules match names case-insensitively, also in a database with a case-sensitive collation.
					return `v.name COLLATE Latin1_General_CI_AS LIKE @p${d}_${p}`;
				});
				const db = quoteIdentifier(database);
				branches.push(`
					SELECT @db${d} AS database_name, s.name AS schema_name, v.name AS view_name, d.name AS column_name,
						d.source_database, d.source_schema, d.source_table, d.source_column
					FROM ${db}.sys.views v
					INNER JOIN ${db}.sys.schemas s ON s.schema_id = v.schema_id
					CROSS APPLY sys.dm_exec_describe_first_result_set(
						N'SELECT * FROM ' + QUOTENAME(@db${d}) + N'.' + QUOTENAME(s.name) + N'.' + QUOTENAME(v.name), NULL, 1) d
					WHERE (${filters.join(' OR ')}) AND d.is_hidden = 0 AND d.error_number IS NULL`);
			});
			if (branches.length === 0) return;
			const rows = await this.internal<ViewColumnRow>(connection, branches.join(' UNION ALL '), params);
			for (const row of rows) {
				if (!row.source_table || !row.source_column) continue;
				const rules = this.rules.rulesFor({ database: row.database_name, schema: row.schema_name, object: row.view_name, column: row.column_name });
				const base = this.columnName({ database: row.source_database, schema: row.source_schema, table: row.source_table, column: row.source_column }, row.database_name);
				for (const rule of rules) {
					this.rules.addDerived(base, { ...rule, source: `${rule.source}, through view ${row.database_name}.${row.schema_name}.${row.view_name}` });
				}
			}
		})();
		return this.viewRules;
	}

	private loadAnonymizer(): Promise<{ anon: Anonymizer; map: FakeMap }> {
		this.anonymizer ??= (async () => {
			if (!this.options) throw new ProtectionError('Refused: no anonymisation key is configured');
			const { keyStore, mapPath } = this.options;
			const master = await withMapLock(mapPath, () => loadMasterKey(keyStore));
			const map = new FakeMap(this.options.mapPath, deriveKey(master, 'map'));
			map.refresh();
			return { anon: new Anonymizer(master, map), map };
		})();
		return this.anonymizer;
	}

	/**
	 * Replaces fake literals with real values where they are compared with an
	 * anon column. Each candidate literal is first replaced with a unique
	 * marker and the query compiled: the plan shows which column each marker
	 * is compared to, through aliases, views and IN lists. Only a literal
	 * compared with = or <> to a column of an anon kind is translated, with
	 * that kind, so an unrelated literal is never rewritten.
	 */
	private async translateLiterals(connection: EngineConnection, query: string, scrubber: Scrubber): Promise<string> {
		const tokens = tokenize(query);
		if (query.includes(MARKER_PREFIX)) {
			throw new ProtectionError(`Refused: the query contains the text ${MARKER_PREFIX}, which sqlq uses to mark literals`);
		}
		const candidates = comparedLiterals(tokens);
		if (candidates.length === 0) return query;
		const stringCandidates = new Set(candidates.filter(i => tokens[i]!.type === 'string'));

		const marked = rebuild(tokens, new Map(candidates.filter(i => tokens[i]!.type === 'string').map(i => {
			const prefix = /^[Nn]/.test(tokens[i]!.text) ? 'N' : '';
			return [i, `${prefix}'${MARKER_PREFIX}${i}~'`];
		})));

		const [plan, , current] = await Promise.all([
			this.compile(connection, marked, scrubber),
			this.deriveViewRules(connection),
			this.currentDatabase(connection),
		]);

		const kinds = new Map<number, AnonKind>();
		// Literals also compared with a column that is not anon: translating them would filter that column by the real value.
		const plain = new Set<number>();
		const numberKinds = new Map<string, Set<AnonKind | undefined>>();
		for (const comparison of plan.comparisons) {
			const rule = this.ruleFor(comparison.column, current);
			const kind = rule?.action === 'anon' ? rule.kind : undefined;
			const marker = MARKER.exec(comparison.value);
			if (marker) {
				const index = Number(marker[1]);
				if (!stringCandidates.has(index)) {
					throw new ProtectionError('Refused: the query plan shows a literal marker that sqlq did not place');
				}
				if (!kind) {
					plain.add(index);
					continue;
				}
				const earlier = kinds.get(index);
				if (earlier && earlier !== kind) {
					throw new ProtectionError(`Refused: one literal is compared with anon columns of two kinds (${earlier}, ${kind})`);
				}
				kinds.set(index, kind);
			} else {
				const set = numberKinds.get(comparison.value) ?? new Set();
				set.add(kind);
				numberKinds.set(comparison.value, set);
			}
		}
		for (const index of kinds.keys()) {
			if (plain.has(index)) {
				throw new ProtectionError(
					'Refused: a literal is compared with an anon column and with another column, so it cannot be translated safely',
					['Write the comparisons with different literals, or split the query'],
				);
			}
		}

		// The plan shows a number's value, not its place in the query, so a
		// translated number must occur only once: a second copy elsewhere (an
		// output constant, for one) would receive the real value too.
		const numberCounts = new Map<string, number>();
		for (const token of tokens) {
			if (token.type === 'number') numberCounts.set(token.text, (numberCounts.get(token.text) ?? 0) + 1);
		}
		for (const index of candidates) {
			const token = tokens[index]!;
			if (token.type !== 'number') continue;
			const found = numberKinds.get(token.text);
			if (!found) continue;
			const anonKinds = [...found].filter((k): k is AnonKind => k !== undefined);
			if (anonKinds.length === 0) continue;
			if (found.size > 1 || (numberCounts.get(token.text) ?? 0) > 1) {
				throw new ProtectionError(
					`Refused: the number ${token.text} is compared with an anon column and is also used elsewhere in the query, so it cannot be translated safely`,
					['Use the number only in the comparison with the anon column, or split the query'],
				);
			}
			kinds.set(index, anonKinds[0]!);
		}
		if (kinds.size === 0) return query;

		const { anon } = await this.loadAnonymizer();
		const replacements = new Map<number, string>();
		for (const [index, kind] of kinds) {
			const token = tokens[index]!;
			const numeric = token.type === 'number';
			const fake = numeric ? token.text : stringValue(token);
			let real: string | undefined;
			try {
				real = anon.reveal(kind, fake, numeric);
			} catch (error) {
				throw new ProtectionError(`Refused: a ${kind} literal could not be translated: ${error instanceof Error ? error.message : String(error)}`);
			}
			if (real === undefined || real === fake) continue;
			if (numeric) {
				if (!/^-?\d+(\.\d+)?$/.test(real)) continue;
				replacements.set(index, real);
			} else {
				const prefix = /^[Nn]/.test(token.text) ? 'N' : '';
				replacements.set(index, `${prefix}'${real.replace(/'/g, "''")}'`);
			}
			scrubber.add(real, numeric);
		}
		return rebuild(tokens, replacements);
	}

	private async describe(connection: EngineConnection, query: string, scrubber: Scrubber): Promise<DescribedColumn[]> {
		const columns = `column_ordinal, name, is_hidden, source_database, source_schema, source_table, source_column, error_number, error_message`;
		return this.internal<DescribedColumn>(connection, `
			SELECT 1 AS mode, ${columns} FROM sys.dm_exec_describe_first_result_set(@tsql, NULL, 1)
			UNION ALL
			SELECT 2 AS mode, ${columns} FROM sys.dm_exec_describe_first_result_set(@tsql, NULL, 2)
			ORDER BY mode, column_ordinal`, [{ name: 'tsql', value: query }], scrubber);
	}

	/**
	 * Decides for each output column whether it is kept, dropped, faked or
	 * replaced with tokens. The source of a plain column comes from the
	 * server's result description; any other column is traced through the plan.
	 */
	private async outputActions(connection: EngineConnection, query: string, plan: Plan, current: string, scrubber: Scrubber, raw: boolean): Promise<Action[]> {
		// A raw export keeps hidden and anon values, so only block rules count there.
		const counts = (rule: Rule | undefined): rule is Rule => rule !== undefined && (!raw || rule.action === 'block');
		const described = await this.describe(connection, query, scrubber);
		const failed = described.find(row => row.error_number !== null);
		if (failed || described.length === 0) {
			throw new ProtectionError(
				`Refused: the server cannot describe the query result, so the rules cannot be applied${failed && scrubber.message(failed.error_message) ? `: ${scrubber.message(failed.error_message)}` : ''}`,
				['Temporary tables, table variables and dynamic results cannot be described; query the base tables instead'],
			);
		}
		const visible = (mode: number) => described.filter(row => row.mode === mode && !row.is_hidden);
		const base = visible(1);
		const views = visible(2);
		if (base.length !== views.length) {
			throw new ProtectionError('Refused: the result description is inconsistent, so the rules cannot be applied');
		}

		const protectedReads = plan.references.some(reference => counts(this.ruleFor(reference, current)));
		const forJsonOrXml = hasForJsonOrXml(tokenize(query));
		if (forJsonOrXml && protectedReads) {
			throw new ProtectionError(
				'Refused: FOR JSON and FOR XML build their output from protected columns, so the rules cannot be applied to it',
				['Select the columns as rows and build the JSON or XML outside the query'],
			);
		}
		const labels = base.map((column, i) => column.name ?? `column ${i + 1}`);
		const sources = base.map((column, i) => [column, views[i]!]
			.filter(source => source.source_table && source.source_column)
			.map(source => this.columnName({
				database: source.source_database,
				schema: source.source_schema,
				table: source.source_table!,
				column: source.source_column!,
			}, current)));
		// Only the base-table source (mode 1) makes a column plain. A view column
		// the view computes has a source in mode 2 only, and its value may be
		// built from any base column, so it is traced like an expression.
		const unsourced = base.flatMap((column, i) => (column.source_table && column.source_column ? [] : [i]));
		const reach = (traced: Lineage): Reach => ({
			direct: traced.direct.map(reference => this.ruleFor(reference, current)).filter(counts),
			computed: traced.computed.map(reference => this.ruleFor(reference, current)).filter(counts),
			constants: traced.constants,
		});

		// The root output list of a plan is not in SELECT order (base columns come
		// in table order, expressions in the order they were defined), and one
		// plan output can feed several result columns, so plan outputs are never
		// matched to result columns. When any of them carries protected data,
		// every column without a base source is traced by a probe of its own.
		const traced = (plan.outputs ?? []).map(output => lineage(plan, output));
		const unknown = plan.outputs === undefined || traced.some(entry => entry.unknown);
		if (unknown && unsourced.length > 0 && protectedReads) {
			throw new ProtectionError(`Refused: the source of output column "${labels[unsourced[0]!]}" cannot be traced while the query reads protected columns`);
		}
		const carriesProtected = traced.some(entry => {
			const found = reach(entry);
			return found.direct.length + found.computed.length > 0;
		});
		const unsourcedReach = new Map<number, Reach>();
		if (carriesProtected) {
			const probed = await Promise.all(unsourced.map(i => this.probeColumn(connection, query, labels, i, base.length)));
			unsourced.forEach((i, k) => unsourcedReach.set(i, reach(probed[k]!)));
		}

		return base.map((_, i) => {
			// An allowed view column shows its value although its base column is not listed.
			const allowed = sources[i]!.some(source => this.rules.isAllowed(source));
			const described = sources[i]!.map(source => this.rules.ruleFor(source)).filter(counts).filter(rule => !(allowed && rule.isDefault));
			const found = unsourcedReach.get(i);
			return decide(labels[i]!, {
				direct: [...described, ...(found?.direct ?? [])],
				computed: found?.computed ?? [],
				constants: found?.constants ?? false,
			});
		});
	}

	/**
	 * The lineage of one result column that has no base source in the result
	 * description (an expression, a UNION column, a computed view column). The
	 * query is compiled as a derived table that returns only this column, found
	 * by its position, so the probe plan has a single output and its lineage is
	 * exact.
	 */
	private async probeColumn(connection: EngineConnection, query: string, labels: readonly string[], index: number, count: number): Promise<Lineage> {
		const label = labels[index]!;
		const untraceable = () => new ProtectionError(
			`Refused: output column "${label}" may be built from a protected column, and its source cannot be traced`,
			['Query each UNION branch on its own, or select fewer computed columns'],
		);
		const probe = probeQuery(query, index, count);
		if (!probe) throw untraceable();

		// A compile error of the probe is not shown: the probe is not the user's text, and it can hold translated values.
		let plan: Plan;
		try {
			plan = parsePlan(await connection.showPlan(probe));
		} catch (error) {
			if (error instanceof ProtectionError) throw error;
			throw untraceable();
		}
		if (plan.outputs?.length !== 1) throw untraceable();
		const traced = lineage(plan, plan.outputs[0]!);
		if (traced.unknown) throw untraceable();
		return traced;
	}

	private async applyActions(rowSet: RowSet, actions: Action[], translated: readonly Translated[]): Promise<RowSet> {
		const kept = actions.map((action, i) => ({ action, i })).filter(entry => entry.action.type !== 'drop');
		const columns = kept.map(entry => rowSet.columns[entry.i]!);
		checkTranslatedOutput(rowSet, kept.filter(entry => entry.action.type === 'keep').map(entry => entry.i), translated);
		const anonymised = kept.filter(entry => entry.action.type === 'anon');
		if (!kept.some(entry => entry.action.type === 'anon' || entry.action.type === 'token')) {
			return { columns, rows: rowSet.rows.map(row => kept.map(entry => row[entry.i])) };
		}

		const { anon, map } = await this.loadAnonymizer();
		const transform = () => rowSet.rows.map(row => kept.map(entry => {
			const value = row[entry.i];
			const action = entry.action;
			if (action.type === 'token') return anon.token(value);
			if (action.type !== 'anon') return value;
			try {
				return anon.fake(action.kind, value);
			} catch {
				// A value the kind cannot fake (a malformed GSRN, a constant from a CASE branch) still must not show.
				return anon.token(value);
			}
		}));
		const needsMap = anonymised.some(entry => entry.action.type === 'anon' && !isReversible(entry.action.kind));
		const rows = needsMap ? await map.update(transform) : transform();
		return { columns, rows };
	}
}

/**
 * The last guard of literal translation: a real value put into the query must
 * only filter rows. If a kept output cell holds one, the query found a way to
 * return it (a constant, a derived table), and the result is refused.
 */
function checkTranslatedOutput(rowSet: RowSet, keptColumns: readonly number[], translated: readonly Translated[]): void {
	if (translated.length === 0) return;
	for (const row of rowSet.rows) {
		for (const i of keptColumns) {
			const cell = row[i];
			if (cell === null || cell === undefined) continue;
			const text = cell instanceof Date ? cell.toISOString() : String(cell);
			const lower = text.toLowerCase();
			const leaked = translated.some(real => (real.numeric ? text === real.value : lower.includes(real.value.toLowerCase())));
			if (leaked) {
				throw new ProtectionError(
					`Refused: output column "${rowSet.columns[i]}" returns a value that literal translation put into the query`,
					['Use a fake value only in a comparison with its anon column'],
				);
			}
		}
	}
}

/**
 * What becomes of one output column, from the rules of the columns it is made
 * of. Hidden data anywhere in it drops it, and a block reached only through a
 * view's description refuses. Values of one anon kind that pass through
 * (MIN, ISNULL, a CASE branch) get that kind's fake; anything else built from
 * anon columns gets a token.
 */
function decide(label: string, reach: Reach): Action {
	const rules = [...reach.direct, ...reach.computed];
	if (rules.length === 0) return { type: 'keep' };
	const block = rules.find(rule => rule.action === 'block');
	if (block) {
		throw new ProtectionError(`Refused: output column "${label}" comes from a column the rule ${describeRule(block)} blocks`);
	}
	if (rules.some(rule => rule.action === 'hide')) return { type: 'drop' };
	// A constant beside the column (CASE ... THEN '00100' ELSE Postal) would show the fake of a value the query chose.
	if (reach.computed.length > 0 || reach.constants || new Set(reach.direct.map(rule => rule.kind)).size > 1) return { type: 'token' };
	return { type: 'anon', kind: reach.direct[0]!.kind!, rule: reach.direct[0]! };
}

function significant(tokens: readonly Token[], index: number, step: 1 | -1): number {
	let i = index + step;
	while (i >= 0 && i < tokens.length && tokens[i]!.type === 'space') i += step;
	return i;
}

/** Indexes of string and integer literals compared with =, <> or != or listed in IN (...). */
export function comparedLiterals(tokens: readonly Token[]): number[] {
	const found: number[] = [];
	tokens.forEach((token, i) => {
		if (token.type !== 'string' && !(token.type === 'number' && /^\d+$/.test(token.text))) return;
		let before = significant(tokens, i, -1);
		// A sign belongs to the number: -5 compares like 5.
		if (token.type === 'number' && tokens[before]?.text === '-') before = significant(tokens, before, -1);
		const after = significant(tokens, i, 1);
		if (COMPARISON.has(tokens[before]?.text ?? '') || COMPARISON.has(tokens[after]?.text ?? '')) {
			found.push(i);
			return;
		}
		let j = before;
		while (tokens[j] && (tokens[j]!.text === ',' || tokens[j]!.type === 'string' || tokens[j]!.type === 'number' || tokens[j]!.text === '-')) {
			j = significant(tokens, j, -1);
		}
		if (tokens[j]?.text === '(' && isIdentifier(tokens[significant(tokens, j, -1)]) && tokens[significant(tokens, j, -1)]!.text.toUpperCase() === 'IN') {
			found.push(i);
		}
	});
	return found;
}

function rebuild(tokens: readonly Token[], replacements: Map<number, string>): string {
	return tokens.map((token, i) => replacements.get(i) ?? token.text).join('');
}

/**
 * The query as a derived table that returns only its column at `index` (of
 * `count`): `[WITH ...] SELECT [sqlq_probe].[c2] FROM (<select>) AS
 * [sqlq_probe]([c1], [c2], ...)`. The column list names every column by its
 * position, so unnamed and duplicate names do not matter. A CTE list stays
 * in front, and a final ORDER BY (with OFFSET or OPTION after it) is cut,
 * because a derived table may not have one; neither changes where a column's
 * values come from. Undefined when the query has no such shape.
 */
export function probeQuery(query: string, index: number, count: number): string | undefined {
	const tokens = tokenize(query.trim().replace(/;\s*$/, ''));
	let depth = 0;
	let main = -1;
	let orderBy = -1;
	const words = tokens.map((token, i) => ({ token, i })).filter(entry => entry.token.type !== 'space');
	const startsWithCte = words[0]?.token.type === 'word' && words[0].token.text.toUpperCase() === 'WITH';
	for (const [k, { token, i }] of words.entries()) {
		if (token.text === '(') depth++;
		if (token.text === ')') depth--;
		if (depth !== 0 || token.type !== 'word') continue;
		const word = token.text.toUpperCase();
		if (word === 'SELECT' && main === -1) main = i;
		if (word === 'ORDER' && words[k + 1]?.token.text.toUpperCase() === 'BY') orderBy = i;
	}
	if (main === -1 || (!startsWithCte && main !== words[0]!.i)) return undefined;
	const end = orderBy > main ? orderBy : tokens.length;
	const text = (from: number, to: number) => tokens.slice(from, to).map(token => token.text).join('');
	const probe = quoteIdentifier('sqlq_probe');
	const names = Array.from({ length: count }, (_, i) => `[c${i + 1}]`);
	return `${text(0, main)}SELECT ${probe}.${names[index]} FROM (${text(main, end).trim()}) AS ${probe}(${names.join(', ')})`;
}

/** FOR JSON or FOR XML at any depth: a nested one builds its text from protected values just the same. */

function hasForJsonOrXml(tokens: readonly Token[]): boolean {
	const words = tokens.filter(token => token.type !== 'space');
	return words.some((token, i) => token.type === 'word' && token.text.toUpperCase() === 'FOR'
		&& ['JSON', 'XML'].includes(words[i + 1]?.text.toUpperCase() ?? ''));
}
