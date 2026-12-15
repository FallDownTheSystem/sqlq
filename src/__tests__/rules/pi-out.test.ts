import { existsSync, linkSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { resolvePiPath, writePiFile } from '../../rules/pi-out.js';
import { exportPi, type CliContext } from '../../cli/commands.js';
import { ExecuteQueryTool } from '../../tools/execute-query.js';
import { Protection } from '../../rules/engine.js';
import { parseRules, RuleSet } from '../../rules/rules.js';
import { ValidationError } from '../../errors.js';
import type { OutputMode } from '../../cli/output.js';

const SENTINEL = 'SENTINEL-131052-308T';

let dir: string;

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'sqlq-pi-'));
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
	process.exitCode = undefined;
});

describe('resolvePiPath', () => {
	it.each(['customers.csv', 'customers.pi', 'pi.customers.csv', 'customers-pi.csv'])('should refuse %s', name => {
		expect(() => resolvePiPath(join(dir, name), dir)).toThrow('.pi.');
	});

	it('should accept .pi. in any case', () => {
		expect(resolvePiPath(join(dir, 'customers.PI.csv'), dir)).toBe(join(dir, 'customers.PI.csv'));
	});

	it('should refuse other extensions', () => {
		expect(() => resolvePiPath(join(dir, 'customers.pi.xlsx'), dir)).toThrow('.csv or .json');
	});

	it('should put a bare file name in pi-data under the home folder', () => {
		const path = resolvePiPath('customers.pi.csv', dir);
		expect(path).toBe(join(dir, 'pi-data', 'customers.pi.csv'));
		expect(existsSync(join(dir, 'pi-data'))).toBe(true);
	});
});

describe('writePiFile', () => {
	it('should write CSV with a BOM and RFC 4180 quoting', () => {
		const path = join(dir, 'out.pi.csv');
		const result = writePiFile(path, ['id', 'name'], [[1, 'Meikäläinen, "Maija"'], [2, null]], { force: false });
		expect(result).toEqual({ path, rowCount: 2, columns: ['id', 'name'] });
		expect(readFileSync(path, 'utf-8')).toBe('﻿id,name\r\n1,"Meikäläinen, ""Maija"""\r\n2,\r\n');
	});

	it('should write JSON objects, with repeated column names made unique', () => {
		const path = join(dir, 'out.pi.json');
		writePiFile(path, ['id', 'id'], [[1, 2]], { force: false });
		expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual([{ id: 1, id_2: 2 }]);
	});

	it('should refuse to overwrite without force, and overwrite with it', () => {
		const path = join(dir, 'out.pi.csv');
		writeFileSync(path, 'old');
		expect(() => writePiFile(path, ['a'], [[1]], { force: false })).toThrow('already exists');
		expect(readFileSync(path, 'utf-8')).toBe('old');
		writePiFile(path, ['a'], [[1]], { force: true });
		expect(readFileSync(path, 'utf-8')).toContain('a\r\n1');
	});

	it('should not write through a hard link of the old file when forced', () => {
		const path = join(dir, 'out.pi.csv');
		const unmarked = join(dir, 'unmarked.csv');
		writeFileSync(path, 'old');
		linkSync(path, unmarked);
		writePiFile(path, ['a'], [[SENTINEL]], { force: true });
		expect(readFileSync(unmarked, 'utf-8')).toBe('old');
		expect(readFileSync(path, 'utf-8')).toContain(SENTINEL);
	});

	it('should remove the partial file and name only the column when a value cannot be written', () => {
		const path = join(dir, 'out.pi.csv');
		const poisoned = { toJSON() { throw new Error(SENTINEL); } };
		const error = (() => {
			try { writePiFile(path, ['id', 'secret'], [[1, 'fine'], [2, poisoned]], { force: false }); } catch (e) { return e as Error; }
			return undefined;
		})();
		expect(error).toBeInstanceOf(ValidationError);
		expect(error!.message).toBe('A value of column "secret" cannot be written to the file');
		expect(existsSync(path)).toBe(false);
	});
});

describe('sqlq query --pi-out', () => {
	const rows = [[1, SENTINEL]];

	function cli(mode: OutputMode, options: { rules?: string; execute?: () => never } = {}) {
		const connection = {
			connect: jest.fn(async () => undefined),
			queryWithParams: jest.fn(async (query: string) => {
				if (query.includes('sys.databases')) return { recordset: [{ name: 'Trade_1', access: 1, can_view: 1 }] };
				if (query.includes('DB_NAME()')) return { recordset: [{ name: 'Trade_1' }] };
				if (query.includes('dm_exec_describe_first_result_set(@tsql')) {
					return {
						recordset: [1, 2].flatMap(mode => ['Id', 'Hetu'].map((name, i) => ({
							mode, column_ordinal: i + 1, name, is_hidden: false,
							source_database: 'Trade_1', source_schema: 'dbo', source_table: 'Customer', source_column: name,
							error_number: null, error_message: null,
						}))),
					};
				}
				return { recordset: [] };
			}),
			showPlan: jest.fn(async () => `<ShowPlanXML xmlns="http://schemas.microsoft.com/sqlserver/2004/07/showplan"><BatchSequence><Batch><Statements><StmtSimple StatementType="SELECT"><QueryPlan><RelOp NodeId="0"><OutputList>
				<ColumnReference Database="[Trade_1]" Schema="[dbo]" Table="[Customer]" Column="Id" />
				<ColumnReference Database="[Trade_1]" Schema="[dbo]" Table="[Customer]" Column="Hetu" />
				<ColumnReference Database="[Trade_1]" Schema="[dbo]" Table="[Customer]" Column="Password" />
				</OutputList></RelOp></QueryPlan></StmtSimple></Statements></Batch></BatchSequence></ShowPlanXML>`),
			queryRows: jest.fn(async () => {
				if (options.execute) options.execute();
				return { columns: ['Id', 'Hetu'], rows };
			}),
		};
		const manager = { getConnection: jest.fn(async () => connection) } as any;
		const protection = options.rules
			? Protection.fromRules(new RuleSet(parseRules(options.rules, 'r')), { keyStore: { read: async () => undefined, write: async () => undefined }, mapPath: join(dir, 'map.pi.bin') })
			: Protection.none();
		const tool = new ExecuteQueryTool(manager, protection);
		const context: CliContext = { tools: new Map([['execute_query', tool]]), connectionManager: manager, mode };
		const query = (sql: string, path: string, force = false) => exportPi(() => context, { query: sql, path, force });
		return { query, connection };
	}

	function capture(): { text: () => string; restore: () => void } {
		const chunks: string[] = [];
		const out = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: any) => { chunks.push(String(chunk)); return true; });
		const err = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: any) => { chunks.push(String(chunk)); return true; });
		return { text: () => chunks.join(''), restore: () => { out.mockRestore(); err.mockRestore(); } };
	}

	it.each(['rich', 'plain', 'json'] as OutputMode[])('writes the real values and prints only path, row count and columns (%s)', async mode => {
		const path = join(dir, 'customers.pi.csv');
		const { query } = cli(mode, { rules: '[db: Trade_*]\nanon dbo.Customer.Hetu hetu\nhide dbo.Customer.Id' });
		const output = capture();
		try {
			await query('SELECT Id, Hetu FROM dbo.Customer', path);
		} finally {
			output.restore();
		}
		expect(readFileSync(path, 'utf-8')).toContain(SENTINEL);
		expect(output.text()).not.toContain(SENTINEL);
		expect(output.text().replace(/\\\\/g, '\\')).toContain(path);
		expect(output.text()).toContain('Hetu');
		expect(process.exitCode).toBeUndefined();
	});

	it('still refuses a blocked column and writes nothing', async () => {
		const path = join(dir, 'customers.pi.csv');
		const { query, connection } = cli('plain', { rules: '[db: Trade_*]\nblock dbo.Customer.Password' });
		const output = capture();
		try {
			await query('SELECT * FROM dbo.Customer', path);
		} finally {
			output.restore();
		}
		expect(output.text()).toContain('blocks');
		expect(connection.queryRows).not.toHaveBeenCalled();
		expect(existsSync(path)).toBe(false);
		expect(process.exitCode).toBe(1);
	});

	it('leaks no value from an execution error', async () => {
		const path = join(dir, 'customers.pi.csv');
		const { query } = cli('json', {
			execute: () => { throw Object.assign(new Error(`Conversion failed when converting the varchar value '${SENTINEL}' to data type int.`), { number: 245 }); },
		});
		const output = capture();
		try {
			await query('SELECT CAST(Hetu AS int) FROM dbo.Customer', path);
		} finally {
			output.restore();
		}
		expect(output.text()).not.toContain(SENTINEL);
		expect(output.text()).toContain('245');
		expect(existsSync(path)).toBe(false);
	});

	it('refuses a file name without .pi.', async () => {
		const path = join(dir, 'customers.csv');
		const { query, connection } = cli('plain');
		const output = capture();
		try {
			await query('SELECT 1 AS x', path);
		} finally {
			output.restore();
		}
		expect(output.text()).toContain('.pi.');
		expect(existsSync(path)).toBe(false);
		expect(connection.queryRows).toHaveBeenCalled();
	});

	it('overwrites only with --force', async () => {
		const path = join(dir, 'customers.pi.csv');
		writeFileSync(path, 'old');
		const first = cli('plain');
		let output = capture();
		try {
			await first.query('SELECT Id, Hetu FROM dbo.Customer', path);
		} finally {
			output.restore();
		}
		expect(readFileSync(path, 'utf-8')).toBe('old');
		process.exitCode = undefined;

		const second = cli('plain');
		output = capture();
		try {
			await second.query('SELECT Id, Hetu FROM dbo.Customer', path, true);
		} finally {
			output.restore();
		}
		expect(readFileSync(path, 'utf-8')).toContain(SENTINEL);
	});
});
