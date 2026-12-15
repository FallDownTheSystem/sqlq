import { BaseTool } from './base.js';
import { QueryResult } from '../types.js';
import { ParameterValidator } from '../validation.js';
import { ErrorHandler } from '../errors.js';
import { writePiFile, type PiExport } from '../rules/pi-out.js';
import type { RowSet } from '../connection.js';

export class ExecuteQueryTool extends BaseTool {
	getName(): string {
		return 'execute_query';
	}

	getDescription(): string {
		return 'Execute a read-only SELECT query against the database';
	}

	getInputSchema(): any {
		return {
			type: 'object',
			properties: {
				query: {
					type: 'string',
					description: 'SQL SELECT query to execute (read-only operations only)',
				},
				limit: {
					type: 'number',
					description: 'Maximum number of rows to return (optional)',
					minimum: 1,
					maximum: 10000,
				},
				database: {
					type: 'string',
					description: 'Target database name (optional, uses default if not specified)',
				},
			},
			required: ['query'],
		};
	}

	/** Validates the parameters and runs the query through the data-protection rules. */
	private async run(params: { query: string; limit?: number; database?: string }, raw: boolean): Promise<RowSet> {
		const database = params.database ? ParameterValidator.validateDatabaseName(params.database) : undefined;
		const { query, limit } = ParameterValidator.validateQueryParameters(params);
		const connection = await this.connectionManager.getConnection(database);
		await connection.connect();
		return this.protection.run(connection, query, { maxRows: limit, raw });
	}

	async execute(params: { query: string; limit?: number; database?: string }): Promise<QueryResult> {
		const startTime = Date.now();

		try {
			const result = await this.run(params, false);
			return {
				columns: result.columns,
				rows: result.rows,
				rowCount: result.rows.length,
				executionTime: Date.now() - startTime,
			};
		} catch (error) {
			const handled = ErrorHandler.handleSqlServerError(error);
			handled.message = `${handled.message} (execution time: ${Date.now() - startTime}ms)`;
			throw handled;
		}
	}

	/**
	 * Writes the real values of a query to a `.pi.` file: hide and anon do not
	 * apply, block does. The rows stay inside this method, and the result
	 * holds only the path, the row count and the column names.
	 */
	async exportRaw(params: { query: string; limit?: number; database?: string; path: string; force: boolean }): Promise<PiExport> {
		try {
			const result = await this.run(params, true);
			return writePiFile(params.path, result.columns, result.rows, { force: params.force });
		} catch (error) {
			throw ErrorHandler.handleSqlServerError(error);
		}
	}
}
