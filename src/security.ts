import { multipartNames, significantTokens, tokenize } from './sql-tokens.js';

export class QueryValidator {
  private static readonly ALLOWED_STATEMENTS = [
    'SELECT',
    'WITH',
    'SHOW',
    'DESCRIBE',
    'EXPLAIN',
  ];

  private static readonly FORBIDDEN_KEYWORDS = [
    'INSERT',
    'UPDATE',
    'DELETE',
    'DROP',
    'CREATE',
    'ALTER',
    'TRUNCATE',
    'EXEC',
    'EXECUTE',
    'OPENROWSET',
    'OPENDATASOURCE',
    'OPENQUERY',
    'BULK',
    // SELECT ... INTO creates a table, so it is a write.
    'INTO',
    'MERGE',
    'GRANT',
    'REVOKE',
    'DENY',
    // A batch can hold a second statement without a semicolon; these are the
    // ones that change the session or the server.
    'SET',
    'USE',
    'DECLARE',
    'DBCC',
    'KILL',
    'SHUTDOWN',
    'BACKUP',
    'RESTORE',
    'RECONFIGURE',
    'WAITFOR',
    'CHECKPOINT',
    'BEGIN',
    'COMMIT',
    'ROLLBACK',
  ];

  /**
   * System objects that return other sessions' query text (which holds the
   * real values literal translation puts in), or real column values outside
   * any table: statistics histograms, full-text keywords, extended-event data.
   * These are matched after the sys schema, so a user object with the same
   * name in another schema stays usable.
   */
  private static readonly FORBIDDEN_SYS_OBJECTS = [
    /^dm_exec_/,
    /^fn_/,
    /^query_store_/,
    /^dm_db_stats_histogram$/,
    /^dm_fts_/,
    /^dm_xe_/,
  ];

  /** Compatibility views resolve without the sys schema, so they are matched by name alone. */
  private static readonly FORBIDDEN_NAMES = [/^syscacheobjects$/];

  private static readonly FORBIDDEN_PREFIXES = [
    'SP_',
    'XP_',
  ];

  static validateQuery(query: string): { isValid: boolean; error?: string } {
    const normalizedQuery = query.trim().toUpperCase();

    if (!normalizedQuery) {
      return { isValid: false, error: 'Empty query not allowed' };
    }

    // Check if query starts with allowed statement
    const startsWithAllowed = this.ALLOWED_STATEMENTS.some(stmt =>
      normalizedQuery.startsWith(stmt)
    );

    if (!startsWithAllowed) {
      return {
        isValid: false,
        error: `Query must start with one of: ${this.ALLOWED_STATEMENTS.join(', ')}`
      };
    }

    // Check for forbidden keywords (whole-word match to avoid false positives like create_date).
    // String literals are left out: a keyword in quoted text ('move into') is data.
    const withoutStrings = tokenize(query.trim())
      .map(token => (token.type === 'string' ? "''" : token.text))
      .join('')
      .toUpperCase();
    for (const forbidden of this.FORBIDDEN_KEYWORDS) {
      const pattern = new RegExp(`\\b${forbidden}\\b`);
      if (pattern.test(withoutStrings)) {
        return {
          isValid: false,
          error: `Forbidden keyword detected: ${forbidden}`
        };
      }
    }

    // Check for forbidden prefixes (SP_, XP_)
    for (const prefix of this.FORBIDDEN_PREFIXES) {
      if (normalizedQuery.includes(prefix)) {
        return {
          isValid: false,
          error: `Forbidden keyword detected: ${prefix}`
        };
      }
    }

    // Additional security checks
    if (this.containsSqlInjectionPatterns(normalizedQuery)) {
      return {
        isValid: false,
        error: 'Potential SQL injection pattern detected'
      };
    }

    return this.validateStructure(query);
  }

  /**
   * Checks that need the query's tokens rather than its text: a semicolon
   * outside literals ends the statement, so only one trailing semicolon is
   * allowed; a four-part name reaches a linked server; and some system
   * objects expose query text or column values outside the
   * data-protection rules (FORBIDDEN_SYS_OBJECTS).
   */
  private static validateStructure(query: string): { isValid: boolean; error?: string } {
    const tokens = significantTokens(tokenize(query));

    const semicolon = tokens.findIndex(token => token.text === ';');
    if (semicolon !== -1 && tokens.slice(semicolon + 1).length > 0) {
      return { isValid: false, error: 'Only one statement is allowed: remove the ";" inside the query' };
    }

    for (const parts of multipartNames(tokens)) {
      if (parts.length >= 4) {
        return { isValid: false, error: 'Four-part (linked server) names are not allowed' };
      }
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i]!.toLowerCase();
        const afterSys = i > 0 && parts[i - 1]!.toLowerCase() === 'sys';
        if (this.FORBIDDEN_NAMES.some(pattern => pattern.test(part))
          || (afterSys && this.FORBIDDEN_SYS_OBJECTS.some(pattern => pattern.test(part)))) {
          return { isValid: false, error: `Forbidden system object: ${afterSys ? 'sys.' : ''}${parts[i]}` };
        }
      }
    }

    for (let i = 1; i < tokens.length; i++) {
      if (tokens[i]!.text.toLowerCase().startsWith('fn_') && tokens[i - 1]!.text === ':' && tokens[i - 2]?.text === ':') {
        return { isValid: false, error: `Forbidden system object: ::${tokens[i]!.text}` };
      }
    }

    return { isValid: true };
  }

  private static containsSqlInjectionPatterns(query: string): boolean {
    const patterns = [
      /--/,  // SQL comments
      /\/\*/,  // Multi-line comments
      /;.*SELECT/,  // Statement injection
      /'\s*OR\s*'.*'/,  // OR injection
      /'\s*AND\s*'.*'/,  // AND injection
    ];

    return patterns.some(pattern => pattern.test(query));
  }

  static sanitizeQuery(query: string): string {
    return query
      .trim()
      .replace(/\s+/g, ' ')  // Normalize whitespace
      .replace(/;$/, '');    // Remove trailing semicolon
  }

  static addRowLimit(query: string, maxRows: number): string {
    const normalizedQuery = query.trim().toUpperCase();

    // If query already has TOP clause, don't modify
    if (normalizedQuery.includes('TOP ')) {
      return query;
    }

    // TOP on the first SELECT of a UNION only limits that branch, so wrap
    // the whole union in a derived table instead. The final ORDER BY of a
    // union may only reference output columns, so it can be hoisted outside
    // the wrapper (T-SQL forbids it inside a derived table).
    if (this.findTopLevelKeyword(query, /UNION\b/iy).length > 0) {
      const orderByPositions = this.findTopLevelKeyword(query, /ORDER\s+BY\b/iy);
      const orderByStart = orderByPositions.length > 0
        ? orderByPositions[orderByPositions.length - 1]!
        : query.length;
      const body = query.slice(0, orderByStart).trim();
      const orderBy = query.slice(orderByStart).trim();
      return `SELECT TOP ${maxRows} * FROM (${body}) AS [__sqlq_limit]${orderBy ? ` ${orderBy}` : ''}`;
    }

    // Add TOP clause after SELECT
    return query.replace(
      /^(\s*SELECT\s+)/i,
      `$1TOP ${maxRows} `
    );
  }

  /**
   * Returns positions where the sticky pattern matches at paren depth 0,
   * outside string literals ('...') and bracketed identifiers ([...]).
   */
  private static findTopLevelKeyword(query: string, pattern: RegExp): number[] {
    const positions: number[] = [];
    let depth = 0;
    let i = 0;
    while (i < query.length) {
      const ch = query[i];
      if (ch === "'") {
        i++;
        while (i < query.length) {
          if (query[i] === "'") {
            if (query[i + 1] === "'") { i += 2; continue; }
            i++;
            break;
          }
          i++;
        }
        continue;
      }
      if (ch === '[') {
        const close = query.indexOf(']', i);
        if (close === -1) break;
        i = close + 1;
        continue;
      }
      if (ch === '(') { depth++; i++; continue; }
      if (ch === ')') { depth--; i++; continue; }
      if (depth === 0 && (i === 0 || !/\w/.test(query[i - 1]!))) {
        pattern.lastIndex = i;
        if (pattern.test(query)) {
          positions.push(i);
        }
      }
      i++;
    }
    return positions;
  }
}