import { ConnectionManager } from '../connection-manager.js';
import { QueryValidator } from '../security.js';
import { ErrorHandler } from '../errors.js';
import type { Annotate, Protection } from '../rules/engine.js';
import { ObjectType, QueryParam, ResolvedObject } from '../types.js';
import type { ObjectReference } from '../validation.js';
import { resolveObject } from './objects.js';

export abstract class BaseTool {
	protected connectionManager: ConnectionManager;
	protected protection: Protection;
	protected maxRows: number;

	/** The protection is required, so no tool can be built that skips the data-protection rules. */
	constructor(connectionManager: ConnectionManager, protection: Protection, maxRows: number = 1000) {
		this.connectionManager = connectionManager;
		this.protection = protection;
		this.maxRows = maxRows;
	}

	/**
	 * Runs fixed catalog SQL written in this codebase (sys.* views, server
	 * properties) with bound parameters. User SQL never goes through here: its
	 * rows must pass the data-protection rules, which only Protection.run
	 * applies. `unlimited` skips the row limit for internal lookups whose
	 * result is not shown row by row.
	 */
	protected async catalogQuery<T = any>(
		query: string,
		params: QueryParam[] = [],
		database?: string,
		options: { unlimited?: boolean } = {},
	): Promise<T[]> {
		try {
			const validation = QueryValidator.validateQuery(query);
			if (!validation.isValid) {
				throw new Error(`Query validation failed: ${validation.error}`);
			}

			const sanitized = QueryValidator.sanitizeQuery(query);
			const limited = options.unlimited ? sanitized : QueryValidator.addRowLimit(sanitized, this.maxRows);

			const connection = await this.connectionManager.getConnection(database);
			await connection.connect();
			return (await connection.queryWithParams<T>(limited, params)).recordset;
		} catch (error) {
			throw ErrorHandler.handleSqlServerError(error);
		}
	}

	/**
	 * Labels protected columns ([anon:gsrn], [hidden], [blocked]) for metadata
	 * output; undefined when no rule can apply to the database.
	 */
	protected async annotator(database?: string): Promise<Annotate | undefined> {
		try {
			const connection = await this.connectionManager.getConnection(database);
			await connection.connect();
			return await this.protection.annotator(connection, database);
		} catch (error) {
			throw ErrorHandler.handleSqlServerError(error);
		}
	}

	protected async resolveObject(ref: ObjectReference, allowed: readonly ObjectType[], command: string): Promise<ResolvedObject> {
		return resolveObject(
			<T>(query: string, params: QueryParam[]) => this.catalogQuery<T>(query, params, ref.database),
			ref,
			allowed,
			command,
		);
	}

	abstract getName(): string;
	abstract getDescription(): string;
	abstract getInputSchema(): any;
	abstract execute(params: any): Promise<any>;
}
