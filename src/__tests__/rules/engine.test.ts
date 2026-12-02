import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { probeQuery, Protection, type EngineConnection } from '../../rules/engine.js';
import { parseRules, RuleSet } from '../../rules/rules.js';
import { Anonymizer } from '../../rules/anon/kinds.js';
import { FakeMap } from '../../rules/anon/map.js';
import { deriveKey, type KeyStore } from '../../rules/anon/keys.js';
import { ProtectionError, SecurityError } from '../../errors.js';

const MASTER = Buffer.alloc(32, 3);
const DB = 'EnerityTrade_Prod';
const RULES = `
[db: EnerityTrade_*]
anon  dbo.UsePlace.UsePlace_GSRN gsrn
anon  dbo.UsePlace.UsePlace_Name party
hide  dbo.UsePlace.Notes
anon  dbo.OpportunityData.GSRN gsrn
anon  dbo.Customer.Customer_Hetu hetu
block dbo.Setup.Setup_Value
anon  dbo.ContactSearch.Phone phone
`;

const REAL_GSRN = '643006966010184563';

function fixture(name: string): string {
	return readFileSync(join(process.cwd(), 'src', '__tests__', 'rules', 'plans', `${name}.xml`), 'utf-8');
}

/** A plan whose root is a Concatenation: each [union column, UsePlace column] pair is one output, in this order. */
function concatPlan(outputs: Array<[string, string]>): string {
	const base = (column: string) => `<ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="${column}" />`;
	return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements>
		<StmtSimple StatementType="SELECT"><QueryPlan><RelOp PhysicalOp="Concatenation" LogicalOp="Concatenation">
			<OutputList>${outputs.map(([union]) => `<ColumnReference Column="${union}" />`).join('')}</OutputList>
			<Concat><DefinedValues>${outputs.map(([union, column]) => `<DefinedValue><ColumnReference Column="${union}" />${base(column)}${base(column)}</DefinedValue>`).join('')}</DefinedValues></Concat>
		</RelOp></QueryPlan></StmtSimple>
	</Statements></Batch></BatchSequence></ShowPlanXML>`;
}

const GSRN_SCALAR = `<ScalarOperator><Identifier><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="UsePlace_GSRN" /></Identifier></ScalarOperator>`;

/** A plan whose one output is Expr1002, defined as the given scalar expression over UsePlace columns. */
function computePlan(scalar: string): string {
	return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements>
		<StmtSimple StatementType="SELECT"><QueryPlan><RelOp PhysicalOp="Compute Scalar" LogicalOp="Compute Scalar">
			<OutputList><ColumnReference Column="Expr1002" /></OutputList>
			<ComputeScalar><DefinedValues><DefinedValue><ColumnReference Column="Expr1002" /><ScalarOperator>${scalar}</ScalarOperator></DefinedValue></DefinedValues></ComputeScalar>
		</RelOp></QueryPlan></StmtSimple>
	</Statements></Batch></BatchSequence></ShowPlanXML>`;
}

/** A plan whose root outputs are these UsePlace columns, as they are. */
function outputPlan(columns: string[]): string {
	return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements>
		<StmtSimple StatementType="SELECT"><QueryPlan><RelOp PhysicalOp="Clustered Index Scan" LogicalOp="Clustered Index Scan">
			<OutputList>${columns.map(column => `<ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="${column}" />`).join('')}</OutputList>
		</RelOp></QueryPlan></StmtSimple>
	</Statements></Batch></BatchSequence></ShowPlanXML>`;
}

interface Described {
	name: string;
	/** [table, column] of the base column, from describe mode 1. */
	source?: [string, string];
	/** [object, column] as describe mode 2 names it (the view), when it differs. */
	view?: [string, string];
	database?: string;
}

function describeRows(columns: Described[]) {
	return [1, 2].flatMap(mode => columns.map((c, i) => {
		const source = mode === 2 && c.view ? c.view : c.source;
		return {
			mode,
			column_ordinal: i + 1,
			name: c.name,
			is_hidden: false,
			source_database: source ? (c.database ?? DB) : null,
			source_schema: source ? 'dbo' : null,
			source_table: source?.[0] ?? null,
			source_column: source?.[1] ?? null,
			error_number: null,
			error_message: null,
		};
	}));
}

interface MockOptions {
	plan: string | ((query: string) => string);
	describe?: Described[] | (() => unknown[]);
	columns?: string[];
	rows?: unknown[][];
	current?: string;
	databases?: string[];
	canViewAllDatabases?: boolean;
	views?: unknown[];
	execute?: () => never;
}

function mockConnection(options: MockOptions) {
	const executed: string[] = [];
	const plans: string[] = [];
	const connection: EngineConnection = {
		queryWithParams: jest.fn(async (query: string) => {
			if (query.includes('FROM sys.databases')) {
				const canView = options.canViewAllDatabases === false ? 0 : 1;
				return { recordset: (options.databases ?? [DB, 'ReportingDb']).map(name => ({ name, access: 1, can_view: canView })) };
			}
			if (query.includes('SELECT DB_NAME() AS name')) return { recordset: [{ name: options.current ?? DB }] };
			if (query.includes('sys.views')) return { recordset: options.views ?? [] };
			if (query.includes('sys.dm_exec_describe_first_result_set(@tsql')) {
				const d = options.describe ?? [];
				return { recordset: typeof d === 'function' ? d() : describeRows(d) };
			}
			throw new Error(`unexpected internal query: ${query}`);
		}) as EngineConnection['queryWithParams'],
		showPlan: jest.fn(async (query: string) => {
			plans.push(query);
			return typeof options.plan === 'function' ? options.plan(query) : fixture(options.plan);
		}),
		queryRows: jest.fn(async (query: string) => {
			executed.push(query);
			if (options.execute) options.execute();
			return { columns: options.columns ?? [], rows: options.rows ?? [] };
		}),
	};
	return { connection, executed, plans };
}

let dir: string;
let mapPath: string;
const keyStore: KeyStore = { read: async () => MASTER.toString('base64'), write: async () => undefined };

function protection(rules = RULES, store: KeyStore = keyStore): Protection {
	return Protection.fromRules(new RuleSet(parseRules(rules, 'test-rules')), { keyStore: store, mapPath });
}

function realAnonymizer(): { anon: Anonymizer; map: FakeMap } {
	const map = new FakeMap(mapPath, deriveKey(MASTER, 'map'));
	map.refresh();
	return { anon: new Anonymizer(MASTER, map), map };
}

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'sqlq-engine-'));
	mapPath = join(dir, 'anon-map.pi.bin');
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

const run = (p: Protection, connection: EngineConnection, query: string, raw = false) => p.run(connection, query, { maxRows: 1000, raw });

describe('plan fixtures', () => {
	it('SELECT *: drops hidden columns and fakes anon columns', async () => {
		const { connection } = mockConnection({
			plan: 'select-star',
			describe: [
				{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] },
				{ name: 'UsePlace_Name', source: ['UsePlace', 'UsePlace_Name'] },
				{ name: 'UsePlace_GSRN', source: ['UsePlace', 'UsePlace_GSRN'] },
				{ name: 'Notes', source: ['UsePlace', 'Notes'] },
			],
			columns: ['UsePlace_Id', 'UsePlace_Name', 'UsePlace_GSRN', 'Notes'],
			rows: [[1, 'Esimerkki Oy', REAL_GSRN, 'SECRET-NOTE']],
		});

		const result = await run(protection(), connection, 'SELECT * FROM dbo.UsePlace');

		expect(result.columns).toEqual(['UsePlace_Id', 'UsePlace_Name', 'UsePlace_GSRN']);
		const [id, name, gsrn] = result.rows[0]!;
		expect(id).toBe(1);
		expect(name).toMatch(/ Oy$/);
		expect(name).not.toBe('Esimerkki Oy');
		expect(gsrn).toMatch(/^643\d{15}$/);
		expect(gsrn).not.toBe(REAL_GSRN);
		expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
	});

	it('an alias: fakes the column under its new name', async () => {
		const { connection } = mockConnection({
			plan: 'alias',
			describe: [{ name: 'g', source: ['UsePlace', 'UsePlace_GSRN'] }, { name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }],
			columns: ['g', 'UsePlace_Id'],
			rows: [[REAL_GSRN, 7]],
		});
		const result = await run(protection(), connection, 'SELECT u.UsePlace_GSRN AS g, u.UsePlace_Id FROM dbo.UsePlace u');
		expect(result.columns).toEqual(['g', 'UsePlace_Id']);
		expect(result.rows[0]![0]).not.toBe(REAL_GSRN);
		expect(result.rows[0]![1]).toBe(7);
	});

	it('a view over a protected table: fakes through the base column', async () => {
		const { connection } = mockConnection({
			plan: 'view',
			describe: [{ name: 'GSRN', source: ['UsePlace', 'UsePlace_GSRN'], view: ['UsePlaceView', 'GSRN'] }],
			columns: ['GSRN'],
			rows: [[REAL_GSRN]],
		});
		const result = await run(protection(), connection, 'SELECT GSRN FROM dbo.UsePlaceView');
		expect(result.rows[0]![0]).not.toBe(REAL_GSRN);
	});

	it('a CTE: fakes the column the CTE renames', async () => {
		const { connection } = mockConnection({
			plan: 'cte',
			describe: [{ name: 'g', source: ['UsePlace', 'UsePlace_GSRN'] }],
			columns: ['g'],
			rows: [[REAL_GSRN]],
		});
		const result = await run(protection(), connection, 'WITH c AS (SELECT UsePlace_GSRN AS g, UsePlace_Id FROM dbo.UsePlace) SELECT g FROM c WHERE UsePlace_Id > 5');
		expect(result.rows[0]![0]).not.toBe(REAL_GSRN);
	});

	it('a cross-database name: applies the rules of the column\'s own database', async () => {
		const { connection } = mockConnection({
			plan: 'cross-database',
			current: 'ReportingDb',
			describe: [{ name: 'Customer_Id', source: ['Customer', 'Customer_Id'] }, { name: 'Customer_Hetu', source: ['Customer', 'Customer_Hetu'] }],
			columns: ['Customer_Id', 'Customer_Hetu'],
			rows: [[1, '131052-308T']],
		});
		const result = await run(protection(), connection, 'SELECT Customer_Id, Customer_Hetu FROM EnerityTrade_Prod.dbo.Customer');
		expect(result.rows[0]![1]).toMatch(/^\d{6}-\d{3}[0-9A-Y]$/);
		expect(result.rows[0]![1]).not.toBe('131052-308T');
	});

	it.each([
		['LEFT(col,3)', 'left', 'SELECT LEFT(UsePlace_GSRN, 3) AS prefix FROM dbo.UsePlace', 'prefix', '643'],
		['STRING_AGG', 'string-agg', "SELECT STRING_AGG(UsePlace_Name, ',') AS names FROM dbo.UsePlace", 'names', 'Esimerkki Oy,Matti Meikäläinen'],
	])('%s: gives a consistent token for the computed value', async (_name, plan, query, column, real) => {
		const first = mockConnection({ plan, describe: [{ name: column }], columns: [column], rows: [[real], [null]] });
		const result = await run(protection(), first.connection, query);
		expect(result.rows[0]![0]).toMatch(/^anon:[a-z2-9]{10}$/);
		expect(result.rows[1]![0]).toBeNull();
		const again = mockConnection({ plan, describe: [{ name: column }], columns: [column], rows: [[real]] });
		expect((await run(protection(), again.connection, query)).rows[0]![0]).toBe(result.rows[0]![0]);
	});

	it('MIN(col): gives the fake of the value it picks', async () => {
		const { connection } = mockConnection({ plan: 'min', describe: [{ name: 'lowest' }], columns: ['lowest'], rows: [[REAL_GSRN]] });
		const result = await run(protection(), connection, 'SELECT MIN(UsePlace_GSRN) AS lowest FROM dbo.UsePlace');
		const plain = mockConnection({ plan: 'alias', describe: [{ name: 'g', source: ['UsePlace', 'UsePlace_GSRN'] }, { name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }], columns: ['g', 'UsePlace_Id'], rows: [[REAL_GSRN, 1]] });
		const fake = (await run(protection(), plain.connection, 'SELECT u.UsePlace_GSRN AS g, u.UsePlace_Id FROM dbo.UsePlace u')).rows[0]![0];
		expect(result.rows[0]![0]).toMatch(/^643\d{15}$/);
		expect(result.rows[0]![0]).toBe(fake);
	});

	it('COUNT(DISTINCT col): allowed, the count passes through', async () => {
		const { connection } = mockConnection({
			plan: 'count-distinct',
			describe: [{ name: 'places' }],
			columns: ['places'],
			rows: [[42]],
		});
		const result = await run(protection(), connection, 'SELECT COUNT(DISTINCT UsePlace_GSRN) AS places FROM dbo.UsePlace');
		expect(result.rows).toEqual([[42]]);
	});

	it('FOR JSON: refuses when the query reads protected columns', async () => {
		const { connection, executed } = mockConnection({ plan: 'for-json', describe: [{ name: 'JSON_F52E2B61-18A1-11d1-B105-00805F49916B' }] });
		await expect(run(protection(), connection, 'SELECT UsePlace_Id, UsePlace_GSRN FROM dbo.UsePlace FOR JSON PATH'))
			.rejects.toThrow('FOR JSON and FOR XML');
		expect(executed).toEqual([]);
	});

	it('a WHERE on a hidden column: allowed, the rows are unchanged', async () => {
		const { connection } = mockConnection({
			plan: 'where-hidden',
			describe: [{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }],
			columns: ['UsePlace_Id'],
			rows: [[1], [2]],
		});
		const result = await run(protection(), connection, "SELECT UsePlace_Id FROM dbo.UsePlace WHERE Notes LIKE 'a%'");
		expect(result).toEqual({ columns: ['UsePlace_Id'], rows: [[1], [2]] });
	});

	it('a block column through SELECT *: refuses before anything runs', async () => {
		const { connection, executed } = mockConnection({ plan: 'block-star' });
		const error = await run(protection(), connection, 'SELECT * FROM dbo.Setup').catch(e => e);
		expect(error).toBeInstanceOf(ProtectionError);
		expect(error.message).toContain('EnerityTrade_Prod.dbo.Setup.Setup_Value');
		expect(error.message).toContain('block dbo.Setup.Setup_Value (test-rules:8)');
		expect(executed).toEqual([]);
	});

	it('UNION of two anon columns of one kind: fakes the combined column', async () => {
		const { connection } = mockConnection({
			plan: 'union',
			describe: [{ name: 'UsePlace_GSRN' }],
			columns: ['UsePlace_GSRN'],
			rows: [[REAL_GSRN]],
		});
		const result = await run(protection(), connection, 'SELECT UsePlace_GSRN FROM dbo.UsePlace UNION ALL SELECT GSRN FROM dbo.OpportunityData');
		expect(result.rows[0]![0]).toMatch(/^643\d{15}$/);
		expect(result.rows[0]![0]).not.toBe(REAL_GSRN);
	});

	it('a rule written on a view protects the base column in computed output', async () => {
		const { connection } = mockConnection({
			plan: 'view-left',
			describe: [{ name: 'prefix' }],
			columns: ['prefix'],
			rows: [['0401']],
			views: [{
				database_name: DB, schema_name: 'dbo', view_name: 'ContactSearch', column_name: 'Phone',
				source_database: DB, source_schema: 'dbo', source_table: 'Contact', source_column: 'PhoneNumber',
			}],
		});
		const result = await run(protection(), connection, 'SELECT LEFT(Phone, 4) AS prefix FROM dbo.ContactSearch');
		expect(result.rows[0]![0]).toMatch(/^anon:/);
	});

	it.each([
		['LEN(col) stays real', `<Intrinsic FunctionName="len">${GSRN_SCALAR}</Intrinsic>`, [[18]], (v: unknown) => expect(v).toBe(18)],
		['ISNULL(col, \'\') gets the fake', `<Intrinsic FunctionName="isnull">${GSRN_SCALAR}<ScalarOperator><Const ConstValue="''" /></ScalarOperator></Intrinsic>`, [[REAL_GSRN]],
			(v: unknown) => expect(v).toMatch(/^643\d{15}$/)],
		['a CASE branch gets the fake when the other branch is NULL',
			`<IF><Condition><ScalarOperator><Compare CompareOp="IS NOT">${GSRN_SCALAR}<ScalarOperator><Const ConstValue="NULL" /></ScalarOperator></Compare></ScalarOperator></Condition><Then>${GSRN_SCALAR}</Then><Else><ScalarOperator><Const ConstValue="NULL" /></ScalarOperator></Else></IF>`,
			[[REAL_GSRN]], (v: unknown) => expect(v).toMatch(/^643\d{15}$/)],
		['a CASE branch beside a chosen constant gives tokens, so the constant\'s fake is never shown',
			`<IF><Condition><ScalarOperator><Compare CompareOp="IS">${GSRN_SCALAR}<ScalarOperator><Const ConstValue="NULL" /></ScalarOperator></Compare></ScalarOperator></Condition><Then><ScalarOperator><Const ConstValue="'643000000000000017'" /></ScalarOperator></Then><Else>${GSRN_SCALAR}</Else></IF>`,
			[[REAL_GSRN], ['643000000000000017']],
			(v: unknown, rows: unknown[][]) => { expect(v).toMatch(/^anon:/); expect(rows[1]![0]).toMatch(/^anon:/); }],
		['LEN of a computed value gives a token',
			`<Intrinsic FunctionName="len"><ScalarOperator><Intrinsic FunctionName="replicate"><ScalarOperator><Const ConstValue="'x'" /></ScalarOperator><ScalarOperator><Intrinsic FunctionName="ascii">${GSRN_SCALAR}</Intrinsic></ScalarOperator></Intrinsic></ScalarOperator></Intrinsic>`,
			[[54]], (v: unknown) => expect(v).toMatch(/^anon:/)],
		['COUNT of a CASE that tests the value gives a token',
			`<Aggregate AggType="COUNT"><ScalarOperator><IF><Condition><ScalarOperator><Intrinsic FunctionName="like">${GSRN_SCALAR}<ScalarOperator><Const ConstValue="'6%'" /></ScalarOperator></Intrinsic></ScalarOperator></Condition><Then><ScalarOperator><Const ConstValue="(1)" /></ScalarOperator></Then><Else><ScalarOperator><Const ConstValue="NULL" /></ScalarOperator></Else></IF></ScalarOperator></Aggregate>`,
			[[3]], (v: unknown) => expect(v).toMatch(/^anon:/)],
		['ISNULL whose replacement is converted to a shorter type gives a token',
			`<Intrinsic FunctionName="isnull"><ScalarOperator><Const ConstValue="NULL" /></ScalarOperator><ScalarOperator><Convert DataType="varchar" Length="17" Implicit="1">${GSRN_SCALAR}</Convert></ScalarOperator></Intrinsic>`,
			[['64300696601018456']], (v: unknown) => expect(v).toMatch(/^anon:/)],
		['a CASE that tests only IS NULL stays real',
			`<IF><Condition><ScalarOperator><Compare CompareOp="IS NOT">${GSRN_SCALAR}<ScalarOperator><Const ConstValue="NULL" /></ScalarOperator></Compare></ScalarOperator></Condition><Then><ScalarOperator><Const ConstValue="'yes'" /></ScalarOperator></Then><Else><ScalarOperator><Const ConstValue="'no'" /></ScalarOperator></Else></IF>`,
			[['yes']], (v: unknown) => expect(v).toBe('yes')],
		['IS NOT DISTINCT FROM between two columns gives a token',
			`<IF><Condition><ScalarOperator><Compare CompareOp="IS">${GSRN_SCALAR}${GSRN_SCALAR}</Compare></ScalarOperator></Condition><Then><ScalarOperator><Const ConstValue="'a'" /></ScalarOperator></Then><Else><ScalarOperator><Const ConstValue="'b'" /></ScalarOperator></Else></IF>`,
			[['a']], (v: unknown) => expect(v).toMatch(/^anon:/)],
		['a CASE that tests the value gives a token',
			`<IF><Condition><ScalarOperator><Intrinsic FunctionName="like">${GSRN_SCALAR}<ScalarOperator><Const ConstValue="'6%'" /></ScalarOperator></Intrinsic></ScalarOperator></Condition><Then><ScalarOperator><Const ConstValue="'a'" /></ScalarOperator></Then><Else><ScalarOperator><Const ConstValue="'b'" /></ScalarOperator></Else></IF>`,
			[['a']], (v: unknown) => expect(v).toMatch(/^anon:/)],
	])('%s', async (_name, scalar, rows, check) => {
		const { connection } = mockConnection({ plan: () => computePlan(scalar), describe: [{ name: 'x' }], columns: ['x'], rows });
		const result = await run(protection(), connection, 'SELECT x = <expression> FROM dbo.UsePlace');
		check(result.rows[0]![0], result.rows);
	});

	it('a column without a source whose value is a plain column another output also returns: is traced by its probe', async () => {
		// The plan has one output, UsePlace_GSRN, which feeds both a described column and one without a source.
		const plan = () => outputPlan(['UsePlace_GSRN']);
		const { connection, plans } = mockConnection({
			plan,
			describe: [{ name: 'a', source: ['UsePlace', 'UsePlace_GSRN'] }, { name: 'y' }],
			columns: ['a', 'y'],
			rows: [[REAL_GSRN, REAL_GSRN]],
		});
		const result = await run(protection(), connection, 'SELECT t.UsePlace_GSRN AS a, g.UsePlace_GSRN AS y FROM dbo.UsePlace t JOIN (SELECT UsePlace_GSRN FROM dbo.UsePlace GROUP BY UsePlace_GSRN) g ON g.UsePlace_GSRN = t.UsePlace_GSRN');
		expect(result.rows[0]![1]).toMatch(/^643\d{15}$/);
		expect(result.rows[0]![1]).toBe(result.rows[0]![0]);
		expect(plans.some(text => text.includes('[sqlq_probe].[c2]'))).toBe(true);
	});

	it('a view column the view computes (source in the view description only): is traced to its base columns', async () => {
		const upperNotes = computePlan(`<Intrinsic FunctionName="upper"><ScalarOperator><Identifier><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="Notes" /></Identifier></ScalarOperator></Intrinsic>`);
		const { connection } = mockConnection({
			plan: () => upperNotes,
			describe: [{ name: 'S', view: ['UsePlaceView', 'S'] }],
			columns: ['S'],
			rows: [['SECRET-NOTE']],
		});
		const result = await run(protection(), connection, 'SELECT S FROM dbo.UsePlaceView');
		expect(result.columns).toEqual([]);
	});

	it('a computed column over a hidden column: drops the column', async () => {
		const rules = `${RULES}hide  dbo.UsePlace.UsePlace_GSRN\n`;
		const { connection } = mockConnection({ plan: 'left', describe: [{ name: 'prefix' }], columns: ['prefix'], rows: [['643']] });
		const result = await run(protection(rules), connection, 'SELECT LEFT(UsePlace_GSRN, 3) AS prefix FROM dbo.UsePlace');
		expect(result).toEqual({ columns: [], rows: [[]] });
	});

	it('a UNION column reordered by an outer SELECT: traces each column by its own probe, not by plan order', async () => {
		// The plan lists Union1004 (i) before Union1005 (g), but the SELECT returns g first.
		const plan = (query: string) => {
			if (query.includes('[sqlq_probe].[c1]')) return concatPlan([['Union1005', 'UsePlace_GSRN']]);
			if (query.includes('[sqlq_probe].[c2]')) return concatPlan([['Union1004', 'UsePlace_Id']]);
			return concatPlan([['Union1004', 'UsePlace_Id'], ['Union1005', 'UsePlace_GSRN']]);
		};
		const { connection, plans } = mockConnection({ plan, describe: [{ name: 'g' }, { name: 'i' }], columns: ['g', 'i'], rows: [[REAL_GSRN, 7]] });
		const result = await run(protection(), connection,
			'SELECT g, i FROM (SELECT UsePlace_Id i, UsePlace_GSRN g FROM dbo.UsePlace UNION ALL SELECT UsePlace_Id, UsePlace_GSRN FROM dbo.UsePlace) u');
		expect(result.rows[0]![0]).toMatch(/^643\d{15}$/);
		expect(result.rows[0]![0]).not.toBe(REAL_GSRN);
		expect(result.rows[0]![1]).toBe(7);
		expect(plans.filter(text => text.includes('[sqlq_probe]'))).toHaveLength(2);
	});

	it('a UNION column whose probe does not compile: refuses', async () => {
		const { connection } = mockConnection({
			plan: (query: string) => {
				if (query.includes('[sqlq_probe]')) throw new Error('The column was specified multiple times');
				return concatPlan([['Union1004', 'UsePlace_Id'], ['Union1005', 'UsePlace_GSRN']]);
			},
			describe: [{ name: 'g' }, { name: 'i' }],
			columns: ['g', 'i'],
			rows: [[REAL_GSRN, 7]],
		});
		await expect(run(protection(), connection, 'SELECT UsePlace_GSRN g, UsePlace_Id i FROM dbo.UsePlace UNION ALL SELECT UsePlace_GSRN, UsePlace_Id FROM dbo.UsePlace'))
			.rejects.toThrow('its source cannot be traced');
	});

	it('a view column with conflicting anon kinds refuses only the queries that use its base column', async () => {
		const rules = `${RULES}anon  dbo.ClashView.Code* code\nanon  dbo.ClashView.*Name name\n`;
		const views = [{
			database_name: DB, schema_name: 'dbo', view_name: 'ClashView', column_name: 'CodeName',
			source_database: DB, source_schema: 'dbo', source_table: 'Contact', source_column: 'PhoneNumber',
		}];
		const unrelated = mockConnection({
			plan: 'alias',
			describe: [{ name: 'g', source: ['UsePlace', 'UsePlace_GSRN'] }, { name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }],
			columns: ['g', 'UsePlace_Id'],
			rows: [[REAL_GSRN, 7]],
			views,
		});
		const result = await run(protection(rules), unrelated.connection, 'SELECT u.UsePlace_GSRN AS g, u.UsePlace_Id FROM dbo.UsePlace u');
		expect(result.rows[0]![1]).toBe(7);

		const using = mockConnection({ plan: 'view-left', describe: [{ name: 'prefix' }], views });
		await expect(run(protection(rules), using.connection, 'SELECT LEFT(Phone, 4) AS prefix FROM dbo.ContactSearch'))
			.rejects.toThrow('different kinds');
	});
});

describe('when no rule applies', () => {
	it('runs a database with no matching section as before, without a plan', async () => {
		const { connection, plans, executed } = mockConnection({
			plan: 'select-star',
			databases: ['ReportingDb'],
			current: 'ReportingDb',
			columns: ['a', 'a'],
			rows: [[1, 2]],
		});
		const result = await run(protection(), connection, 'SELECT a, a FROM t');
		expect(plans).toEqual([]);
		expect(executed).toEqual(['SELECT TOP 1000 a, a FROM t']);
		expect(result).toEqual({ columns: ['a', 'a'], rows: [[1, 2]] });
	});

	it('runs as before without any rules file', async () => {
		const { connection, plans } = mockConnection({ plan: 'select-star', columns: ['x'], rows: [] });
		const result = await run(Protection.none(), connection, 'SELECT x FROM t');
		expect(plans).toEqual([]);
		expect(result).toEqual({ columns: ['x'], rows: [] });
	});

	it('still validates the query', async () => {
		const { connection } = mockConnection({ plan: 'select-star' });
		await expect(run(Protection.none(), connection, 'SELECT 1; WITH x AS (SELECT 1) SELECT * FROM x')).rejects.toBeInstanceOf(SecurityError);
	});
});

describe('fail closed', () => {
	const starDescribe: Described[] = [
		{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] },
		{ name: 'UsePlace_Name', source: ['UsePlace', 'UsePlace_Name'] },
		{ name: 'UsePlace_GSRN', source: ['UsePlace', 'UsePlace_GSRN'] },
		{ name: 'Notes', source: ['UsePlace', 'Notes'] },
	];

	it('refuses when the plan cannot be compiled (no SHOWPLAN permission)', async () => {
		const { connection, executed } = mockConnection({
			plan: () => { throw Object.assign(new Error('SHOWPLAN permission denied in database'), { number: 262 }); },
		});
		const error = await run(protection(), connection, 'SELECT * FROM dbo.UsePlace').catch(e => e);
		expect(error).toBeInstanceOf(ProtectionError);
		expect(error.suggestions.join(' ')).toContain('SHOWPLAN');
		expect(executed).toEqual([]);
	});

	it('refuses when the plan is not valid XML', async () => {
		const { connection } = mockConnection({ plan: () => '<ShowPlanXML><broken>' });
		await expect(run(protection(), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toBeInstanceOf(ProtectionError);
	});

	it('refuses when the result cannot be described', async () => {
		const { connection, executed } = mockConnection({
			plan: 'select-star',
			describe: () => [{ mode: 1, column_ordinal: 0, name: null, is_hidden: false, error_number: 11526, error_message: 'uses a temporary table' }],
		});
		await expect(run(protection(), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toThrow('cannot describe');
		expect(executed).toEqual([]);
	});

	it('refuses when the describe call itself fails', async () => {
		const { connection } = mockConnection({ plan: 'select-star', describe: () => { throw new Error('boom'); } });
		await expect(run(protection(), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toBeInstanceOf(ProtectionError);
	});

	it('refuses when the keychain cannot give the key', async () => {
		const locked: KeyStore = { read: async () => { throw new Error('keychain locked'); }, write: async () => undefined };
		const { connection } = mockConnection({ plan: 'select-star', describe: starDescribe, columns: starDescribe.map(c => c.name), rows: [[1, 'Esimerkki Oy', REAL_GSRN, 'x']] });
		await expect(run(protection(RULES, locked), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toThrow('anonymisation key in the OS keychain');
	});

	it('refuses when the map file is damaged', async () => {
		writeFileSync(mapPath, Buffer.from([0, 0, 0, 40, ...Buffer.alloc(40, 9)]));
		const { connection } = mockConnection({ plan: 'select-star', describe: starDescribe, columns: starDescribe.map(c => c.name), rows: [[1, 'Esimerkki Oy', REAL_GSRN, 'x']] });
		await expect(run(protection(), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toThrow('anonymisation map');
	});

	it('refuses every query when a rules file has an error', async () => {
		const globalDir = mkdtempSync(join(tmpdir(), 'sqlq-global-'));
		writeFileSync(join(globalDir, '.sqlq-rules'), '[db: *]\nhyde dbo.T.C');
		const broken = Protection.load({ cwd: dir, globalDir, keyStore, mapPath });
		const { connection } = mockConnection({ plan: 'select-star' });
		await expect(run(broken, connection, 'SELECT 1 AS x')).rejects.toThrow('unknown rule "hyde"');
		rmSync(globalDir, { recursive: true, force: true });
	});

	it('refuses when the result has a different shape than its description', async () => {
		const { connection } = mockConnection({ plan: 'select-star', describe: starDescribe, columns: ['only'], rows: [[1]] });
		await expect(run(protection(), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toThrow('cannot be applied');
	});

	it('hides the message of an execution error, which can hold a row value', async () => {
		const { connection } = mockConnection({
			plan: 'where-hidden',
			describe: [{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }],
			execute: () => { throw Object.assign(new Error("Conversion failed when converting the varchar value 'SENTINEL-131052-308T' to data type int."), { number: 245 }); },
		});
		const error = await run(protection(), connection, "SELECT UsePlace_Id FROM dbo.UsePlace WHERE Notes LIKE 'a%'").catch(e => e);
		expect(error.message).toContain('245');
		expect(error.message).not.toContain('SENTINEL');
	});
});

describe('literal translation', () => {
	/** A marker plan: the n-th marker in the query is compared with = to the n-th column given. */
	function markerPlan(columns: string[]) {
		return (query: string) => {
			const markers = [...query.matchAll(/'~sqlq~\d+~'/g)].map(m => m[0]);
			if (markers.length === 0) return fixture('where-hidden');
			return comparePlan(columns, markers);
		};
	}

	/** A plan whose filter compares each column (or the one column) with the constant at the same place. */
	function comparePlan(columns: string[] | string, constants: string[]) {
		const compares = constants.map((constant, i) => `
				<Compare CompareOp="EQ">
					<ScalarOperator><Identifier><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="${typeof columns === 'string' ? columns : columns[i]}" /></Identifier></ScalarOperator>
					<ScalarOperator><Const ConstValue="${constant.replace(/'/g, '&apos;')}" /></ScalarOperator>
				</Compare>`).join('');
		return `<?xml version="1.0" encoding="utf-16"?>
			<ShowPlanXML Version="1.564" Build="16.0.4135.4" xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan">
			<BatchSequence><Batch><Statements><StmtSimple StatementText="" StatementId="1" StatementType="SELECT"><QueryPlan>
			<RelOp NodeId="0" PhysicalOp="Filter" LogicalOp="Filter">
				<OutputList><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="UsePlace_Id" /></OutputList>
				<Filter StartupExpression="false"><Predicate><ScalarOperator><Logical Operation="OR">
					${compares.split('</Compare>').filter(s => s.trim()).map(s => `<ScalarOperator>${s}</Compare></ScalarOperator>`).join('')}
				</Logical></ScalarOperator></Predicate></Filter>
			</RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;
	}

	async function fakeGsrn(real: string): Promise<string> {
		const { anon } = realAnonymizer();
		return anon.fake('gsrn', real) as string;
	}

	const idOnly = { describe: [{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] as [string, string] }], columns: ['UsePlace_Id'], rows: [[1]] };

	it('translates a fake GSRN compared with = back to the real value', async () => {
		const fake = await fakeGsrn(REAL_GSRN);
		const { connection, executed } = mockConnection({ plan: markerPlan(['UsePlace_GSRN']), ...idOnly });
		await run(protection(), connection, `SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN = '${fake}'`);
		expect(executed[0]).toBe(`SELECT TOP 1000 UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN = '${REAL_GSRN}'`);
	});

	it('translates every fake in an IN list', async () => {
		const other = '643006966010184570';
		const [fakeA, fakeB] = [await fakeGsrn(REAL_GSRN), await fakeGsrn(other)];
		const { connection, executed } = mockConnection({ plan: markerPlan(['UsePlace_GSRN', 'UsePlace_GSRN']), ...idOnly });
		await run(protection(), connection, `SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN IN ('${fakeA}', N'${fakeB}')`);
		expect(executed[0]).toContain(`IN ('${REAL_GSRN}', N'${other}')`);
	});

	it('leaves the same digits alone in an unrelated literal and in a comparison with an unprotected column', async () => {
		const fake = await fakeGsrn(REAL_GSRN);
		const { connection, executed } = mockConnection({ plan: markerPlan(['UsePlace_GSRN', 'UsePlace_Code']), ...idOnly });
		await run(protection(), connection, `SELECT UsePlace_Id, '${fake}' AS label FROM dbo.UsePlace WHERE UsePlace_GSRN = '${fake}' OR UsePlace_Code = '${fake}'`);
		expect(executed[0]).toBe(`SELECT TOP 1000 UsePlace_Id, '${fake}' AS label FROM dbo.UsePlace WHERE UsePlace_GSRN = '${REAL_GSRN}' OR UsePlace_Code = '${fake}'`);
	});

	it('translates a fake name through the map, and leaves an unknown name alone', async () => {
		const { anon, map } = realAnonymizer();
		const fakeName = await map.update(() => anon.fake('party', 'Maija Meikäläinen')) as string;
		const { connection, executed } = mockConnection({ plan: markerPlan(['UsePlace_Name', 'UsePlace_Name']), ...idOnly });
		await run(protection(), connection, `SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_Name = '${fakeName}' OR UsePlace_Name = 'Nobody Known'`);
		expect(executed[0]).toContain(`UsePlace_Name = 'Maija Meikäläinen' OR UsePlace_Name = 'Nobody Known'`);
	});

	it('keeps the real value out of an error message about the translated query', async () => {
		const fake = await fakeGsrn(REAL_GSRN);
		let first = true;
		const { connection } = mockConnection({
			plan: query => {
				if (first) { first = false; return markerPlan(['UsePlace_GSRN'])(query); }
				throw Object.assign(new Error(`Incorrect syntax near '${REAL_GSRN}'.`), { number: 102 });
			},
		});
		const error = await run(protection(), connection, `SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN = '${fake}'`).catch(e => e);
		expect(error.message).toContain('102');
		expect(error.message).not.toContain(REAL_GSRN);
		expect(error.message).not.toContain(REAL_GSRN.slice(3, 12));
	});

	it('refuses a translated number that also appears as an output constant', async () => {
		const fake = realAnonymizer().anon.fake('code', 48213) as number;
		const { connection, executed } = mockConnection({
			plan: () => comparePlan('UsePlace_Id', [`(${fake})`]),
			...idOnly,
		});
		await expect(run(protection('[db: EnerityTrade_*]\nanon dbo.UsePlace.UsePlace_Id code'), connection,
			`SELECT x = ${fake}, UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_Id = ${fake}`)).rejects.toThrow('used elsewhere');
		expect(executed).toEqual([]);
	});

	it('refuses a fake string compared with an anon column and an unprotected column', async () => {
		const fake = await fakeGsrn(REAL_GSRN);
		const { connection, executed } = mockConnection({
			plan: query => {
				const marker = /'~sqlq~\d+~'/.exec(query)?.[0];
				return marker ? comparePlan(['UsePlace_GSRN', 'UsePlace_Code'], [marker, marker]) : fixture('where-hidden');
			},
			...idOnly,
		});
		await expect(run(protection(), connection,
			// The optimiser derives UsePlace_Code = <literal> from the two predicates.
			`SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN = UsePlace_Code AND UsePlace_GSRN = '${fake}'`)).rejects.toThrow('another column');
		expect(executed).toEqual([]);
	});

	it('refuses a query that contains the marker text itself', async () => {
		const { connection } = mockConnection({ plan: markerPlan(['UsePlace_GSRN']), ...idOnly });
		await expect(run(protection(), connection,
			"SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN = '~sqlq~3~'")).rejects.toThrow('mark literals');
	});

	it('refuses a result where a kept column returns a translated real value', async () => {
		const fake = await fakeGsrn(REAL_GSRN);
		const { connection } = mockConnection({
			plan: markerPlan(['UsePlace_GSRN']),
			describe: [{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }],
			columns: ['UsePlace_Id'],
			rows: [[`prefix ${REAL_GSRN}`]],
		});
		await expect(run(protection(), connection,
			`SELECT UsePlace_Id FROM dbo.UsePlace WHERE UsePlace_GSRN = '${fake}'`)).rejects.toThrow('literal translation put into the query');
	});
});

describe('opaque plan parts', () => {
	const fnPlan = (inner: string) => `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements><StmtSimple StatementType="SELECT"><QueryPlan><RelOp NodeId="0"><OutputList><ColumnReference Column="Expr1001" /></OutputList>${inner}</RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`;

	it('refuses a non-inlined user function', async () => {
		const { connection, executed } = mockConnection({
			plan: () => fnPlan('<ComputeScalar><DefinedValues><DefinedValue><ColumnReference Column="Expr1001" /><ScalarOperator><UserDefinedFunction FunctionName="[Trade_1].[dbo].[GetHetu]" /></ScalarOperator></DefinedValue></DefinedValues></ComputeScalar>'),
		});
		await expect(run(protection(), connection, 'SELECT dbo.GetHetu(1)')).rejects.toThrow('user function');
		expect(executed).toEqual([]);
	});

	it('refuses a user table function', async () => {
		const { connection } = mockConnection({
			plan: () => fnPlan('<TableValuedFunction><Object Database="[Trade_1]" Schema="[dbo]" Table="[fnCustomers]" /></TableValuedFunction>'),
		});
		await expect(run(protection(), connection, 'SELECT * FROM dbo.fnCustomers()')).rejects.toThrow('table function dbo.fnCustomers');
	});

	it('refuses a protected column passed to a built-in table function', async () => {
		const { connection } = mockConnection({
			plan: () => fnPlan(`<TableValuedFunction><Object Table="[STRING_SPLIT]" /><ParameterList><ScalarOperator><Identifier><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="Notes" /></Identifier></ScalarOperator></ParameterList></TableValuedFunction>`),
		});
		await expect(run(protection(), connection, "SELECT value FROM dbo.UsePlace CROSS APPLY STRING_SPLIT(Notes, ' ')")).rejects.toThrow('table function');
	});

	it('refuses an expression over a protected column passed to a built-in table function', async () => {
		const { connection } = mockConnection({
			plan: () => fnPlan(`<ComputeScalar><DefinedValues><DefinedValue><ColumnReference Column="Expr1003" /><ScalarOperator><Aggregate AggType="STRING_AGG"><ScalarOperator><Identifier><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="UsePlace_Name" /></Identifier></ScalarOperator></Aggregate></ScalarOperator></DefinedValue></DefinedValues></ComputeScalar>`
				+ '<TableValuedFunction><Object Table="[STRING_SPLIT]" /><ParameterList><ScalarOperator><Identifier><ColumnReference Column="Expr1003" /></Identifier></ScalarOperator></ParameterList></TableValuedFunction>'),
		});
		await expect(run(protection(), connection, "SELECT value FROM STRING_SPLIT((SELECT STRING_AGG(UsePlace_Name, '|') FROM dbo.UsePlace), '|')"))
			.rejects.toThrow('UsePlace_Name is passed to a table function');
	});

	it('refuses a batch of two statements', async () => {
		const { connection } = mockConnection({
			plan: () => fnPlan('').replace('</Statements>', '<StmtSimple StatementType="SELECT" /></Statements>'),
		});
		await expect(run(protection(), connection, 'SELECT 1 SELECT 2')).rejects.toThrow('more than one statement');
	});
});

describe('activation', () => {
	it('runs the rules when the login cannot see every database', async () => {
		const { connection, plans } = mockConnection({
			plan: 'select-star',
			databases: ['master'],
			canViewAllDatabases: false,
			describe: [{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] }],
			columns: ['UsePlace_Id'],
			rows: [[1]],
		});
		await run(protection(), connection, 'SELECT UsePlace_Id FROM Trade_1.dbo.UsePlace');
		expect(plans.length).toBeGreaterThan(0);
	});

	it('refuses while DEBUG logging is on', async () => {
		const saved = process.env.DEBUG;
		process.env.DEBUG = 'mssql:*';
		try {
			const { connection } = mockConnection({ plan: 'select-star' });
			await expect(run(protection(), connection, 'SELECT * FROM dbo.UsePlace')).rejects.toThrow('DEBUG');
		} finally {
			if (saved === undefined) delete process.env.DEBUG;
			else process.env.DEBUG = saved;
		}
	});
});

describe('raw mode (--pi-out)', () => {
	it('returns real values, hidden columns included', async () => {
		const { connection } = mockConnection({
			plan: 'select-star',
			describe: [
				{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] },
				{ name: 'UsePlace_Name', source: ['UsePlace', 'UsePlace_Name'] },
				{ name: 'UsePlace_GSRN', source: ['UsePlace', 'UsePlace_GSRN'] },
				{ name: 'Notes', source: ['UsePlace', 'Notes'] },
			],
			columns: ['UsePlace_Id', 'UsePlace_Name', 'UsePlace_GSRN', 'Notes'],
			rows: [[1, 'Esimerkki Oy', REAL_GSRN, 'SECRET-NOTE']],
		});
		const result = await run(protection(), connection, 'SELECT * FROM dbo.UsePlace', true);
		expect(result.rows).toEqual([[1, 'Esimerkki Oy', REAL_GSRN, 'SECRET-NOTE']]);
	});

	it('still refuses a blocked column', async () => {
		const { connection, executed } = mockConnection({ plan: 'block-star' });
		await expect(run(protection(), connection, 'SELECT * FROM dbo.Setup', true)).rejects.toThrow('blocks');
		expect(executed).toEqual([]);
	});

	it('hides execution error messages even without rules', async () => {
		const { connection } = mockConnection({
			plan: 'select-star',
			execute: () => { throw Object.assign(new Error("Conversion failed when converting the varchar value 'SENTINEL' to data type int."), { number: 245 }); },
		});
		const error = await run(Protection.none(), connection, 'SELECT x FROM t', true).catch(e => e);
		expect(error.message).not.toContain('SENTINEL');
	});
});

describe('annotator', () => {
	it('labels protected columns of the database', async () => {
		const { connection } = mockConnection({ plan: 'select-star' });
		const annotate = await protection().annotator(connection);
		expect(annotate!('dbo', 'UsePlace', 'UsePlace_GSRN')).toBe('[anon:gsrn]');
		expect(annotate!('dbo', 'UsePlace', 'Notes')).toBe('[hidden]');
		expect(annotate!('dbo', 'Setup', 'Setup_Value')).toBe('[blocked]');
		expect(annotate!('dbo', 'UsePlace', 'UsePlace_Id')).toBeUndefined();
	});

	it('gives nothing when no rule can apply', async () => {
		const { connection } = mockConnection({ plan: 'select-star', databases: ['ReportingDb'] });
		expect(await protection().annotator(connection)).toBeUndefined();
	});
});

describe('allow list (default hide)', () => {
	const ALLOW = `
[db: EnerityTrade_*]
default hide
allow dbo.UsePlace.UsePlace_Id
allow dbo.UsePlace.UsePlace_Name
anon  dbo.UsePlace.UsePlace_Name party
anon  dbo.UsePlace.UsePlace_GSRN gsrn
allow dbo.UsePlaceView.Notes
`;

	it('keeps allowed columns, fakes anon columns even when allowed, and hides the rest', async () => {
		const { connection } = mockConnection({
			plan: 'select-star',
			describe: [
				{ name: 'UsePlace_Id', source: ['UsePlace', 'UsePlace_Id'] },
				{ name: 'UsePlace_Name', source: ['UsePlace', 'UsePlace_Name'] },
				{ name: 'UsePlace_GSRN', source: ['UsePlace', 'UsePlace_GSRN'] },
				{ name: 'Notes', source: ['UsePlace', 'Notes'] },
			],
			columns: ['UsePlace_Id', 'UsePlace_Name', 'UsePlace_GSRN', 'Notes'],
			rows: [[1, 'Esimerkki Oy', REAL_GSRN, 'SECRET-NOTE']],
		});
		const result = await run(protection(ALLOW), connection, 'SELECT * FROM dbo.UsePlace');
		expect(result.columns).toEqual(['UsePlace_Id', 'UsePlace_Name', 'UsePlace_GSRN']);
		expect(result.rows[0]![0]).toBe(1);
		expect(result.rows[0]![1]).not.toBe('Esimerkki Oy');
		expect(result.rows[0]![2]).toMatch(/^643\d{15}$/);
		expect(JSON.stringify(result)).not.toContain('SECRET-NOTE');
	});

	it('shows an allowed view column although its base column is not listed', async () => {
		const { connection } = mockConnection({
			plan: 'view',
			describe: [{ name: 'Notes', source: ['UsePlace', 'Notes'], view: ['UsePlaceView', 'Notes'] }],
			columns: ['Notes'],
			rows: [['visible']],
		});
		const result = await run(protection(ALLOW), connection, 'SELECT Notes FROM dbo.UsePlaceView');
		expect(result.rows).toEqual([['visible']]);
	});

	it('drops a computed column over a column the list does not name', async () => {
		const plan = () => computePlan(`<Intrinsic FunctionName="upper"><ScalarOperator><Identifier><ColumnReference Database="[${DB}]" Schema="[dbo]" Table="[UsePlace]" Column="Notes" /></Identifier></ScalarOperator></Intrinsic>`);
		const { connection } = mockConnection({ plan, describe: [{ name: 'x' }], columns: ['x'], rows: [['SECRET']] });
		const result = await run(protection(ALLOW), connection, 'SELECT UPPER(Notes) AS x FROM dbo.UsePlace');
		expect(result.columns).toEqual([]);
	});
});

describe('probeQuery', () => {
	it('wraps the query as a derived table that returns one column, named by its position', () => {
		expect(probeQuery('SELECT TOP 5 a, b FROM t ORDER BY a', 1, 2))
			.toBe('SELECT [sqlq_probe].[c2] FROM (SELECT TOP 5 a, b FROM t) AS [sqlq_probe]([c1], [c2])');
	});

	it('keeps a CTE list in front and an ORDER BY inside parentheses', () => {
		expect(probeQuery('WITH c AS (SELECT 1 AS a) SELECT a, ROW_NUMBER() OVER (ORDER BY a) AS n FROM c UNION ALL SELECT 2, 3 ORDER BY n;', 1, 2))
			.toBe('WITH c AS (SELECT 1 AS a) SELECT [sqlq_probe].[c2] FROM (SELECT a, ROW_NUMBER() OVER (ORDER BY a) AS n FROM c UNION ALL SELECT 2, 3) AS [sqlq_probe]([c1], [c2])');
	});

	it('names unnamed and duplicate columns, and gives up on a query of another shape', () => {
		expect(probeQuery('SELECT LEFT(a, 1), a, a FROM t', 0, 3)).toBe('SELECT [sqlq_probe].[c1] FROM (SELECT LEFT(a, 1), a, a FROM t) AS [sqlq_probe]([c1], [c2], [c3])');
		expect(probeQuery('(SELECT 1 AS a)', 0, 1)).toBeUndefined();
	});
});

/** A COUNT(*) over a table: the plan reads the object but no column of it. */
function countPlan(database: string, schema = 'dbo', table = 'T'): string {
	return `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements>
		<StmtSimple StatementType="SELECT"><QueryPlan><RelOp PhysicalOp="Stream Aggregate" LogicalOp="Aggregate">
			<OutputList><ColumnReference Column="Expr1001" /></OutputList>
			<StreamAggregate><DefinedValues><DefinedValue><ColumnReference Column="Expr1001" /><ScalarOperator><Aggregate AggType="countstar" Distinct="false" /></ScalarOperator></DefinedValue></DefinedValues>
				<RelOp PhysicalOp="Index Scan" LogicalOp="Index Scan"><OutputList /><IndexScan><Object Database="[${database}]" Schema="[${schema}]" Table="[${table}]" Index="[PK_T]" /></IndexScan></RelOp>
			</StreamAggregate>
		</RelOp></QueryPlan></StmtSimple>
	</Statements></Batch></BatchSequence></ShowPlanXML>`;
}

describe('unlisted block', () => {
	const LISTED = `unlisted block\n[db: *]\nblock dbo.*.*Password\n[db: ${DB}]\n`;

	it('refuses a query whose current database has no section of its own, before compiling it', async () => {
		const { connection, executed, plans } = mockConnection({ plan: () => countPlan('Other'), current: 'Other' });
		await expect(run(protection(LISTED), connection, 'SELECT COUNT(*) FROM dbo.T')).rejects.toThrow(/no \[db: \.\.\.\] section names the database Other/);
		expect(plans).toEqual([]);
		expect(executed).toEqual([]);
	});

	it('refuses a three-part name into an unlisted database, also when no column is read', async () => {
		const { connection, executed } = mockConnection({ plan: () => countPlan('Other') });
		await expect(run(protection(LISTED), connection, 'SELECT COUNT(*) FROM Other.dbo.T')).rejects.toThrow(/database Other/);
		expect(executed).toEqual([]);
	});

	it('refuses with --pi-out too', async () => {
		const { connection, executed } = mockConnection({ plan: () => countPlan('Other'), current: 'Other' });
		await expect(run(protection(LISTED), connection, 'SELECT COUNT(*) FROM dbo.T', true)).rejects.toThrow(/database Other/);
		expect(executed).toEqual([]);
	});

	it('runs a query on a database that an empty section lists', async () => {
		const { connection } = mockConnection({
			plan: () => countPlan(DB),
			describe: [{ name: 'n' }],
			columns: ['n'],
			rows: [[42]],
		});
		const result = await run(protection(LISTED), connection, 'SELECT COUNT(*) AS n FROM dbo.T');
		expect(result.rows).toEqual([[42]]);
	});

	it('lets catalog views reach an unlisted database such as master', async () => {
		const { connection } = mockConnection({
			plan: () => countPlan('master', 'sys', 'sysdbreg'),
			describe: [{ name: 'n' }],
			columns: ['n'],
			rows: [[5]],
		});
		const result = await run(protection(LISTED), connection, 'SELECT COUNT(*) AS n FROM sys.databases');
		expect(result.rows).toEqual([[5]]);
	});

	it('runs the rules on a server where no section matches any database', async () => {
		const { connection, executed } = mockConnection({ plan: () => countPlan('Other'), current: 'Other', databases: ['Other'] });
		await expect(run(protection('unlisted block\n[db: Billing]\n'), connection, 'SELECT COUNT(*) FROM dbo.T')).rejects.toThrow(/database Other/);
		expect(executed).toEqual([]);
	});
});
