export type TokenType = 'string' | 'number' | 'word' | 'quoted' | 'symbol' | 'space';

export interface Token {
	type: TokenType;
	text: string;
}

/**
 * Splits T-SQL into tokens the way the server reads them: string literals
 * ('it''s', N'...'), quoted identifiers ([a]]b], "a""b"), numbers, words and
 * symbols. Comments are not tokens: the validator refuses them before this runs.
 */
export function tokenize(sql: string): Token[] {
	const tokens: Token[] = [];
	let i = 0;
	const push = (type: TokenType, start: number, end: number) => {
		tokens.push({ type, text: sql.slice(start, end) });
	};

	while (i < sql.length) {
		const ch = sql[i]!;
		const start = i;

		if (/\s/.test(ch)) {
			while (i < sql.length && /\s/.test(sql[i]!)) i++;
			push('space', start, i);
			continue;
		}

		if (ch === "'" || ((ch === 'N' || ch === 'n') && sql[i + 1] === "'")) {
			i += ch === "'" ? 1 : 2;
			for (;;) {
				if (i >= sql.length) break;
				if (sql[i] === "'") {
					if (sql[i + 1] === "'") { i += 2; continue; }
					i++;
					break;
				}
				i++;
			}
			push('string', start, i);
			continue;
		}

		if (ch === '[' || ch === '"') {
			const close = ch === '[' ? ']' : '"';
			i++;
			while (i < sql.length) {
				if (sql[i] === close) {
					if (sql[i + 1] === close) { i += 2; continue; }
					i++;
					break;
				}
				i++;
			}
			push('quoted', start, i);
			continue;
		}

		if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
			while (i < sql.length && /[0-9.]/.test(sql[i]!)) i++;
			if (/[eE]/.test(sql[i] ?? '') && /[-+0-9]/.test(sql[i + 1] ?? '')) {
				i += 2;
				while (i < sql.length && /[0-9]/.test(sql[i]!)) i++;
			}
			push('number', start, i);
			continue;
		}

		if (/[A-Za-z_@#$À-￿]/.test(ch)) {
			while (i < sql.length && /[A-Za-z0-9_@#$À-￿]/.test(sql[i]!)) i++;
			push('word', start, i);
			continue;
		}

		if ((ch === '<' && (sql[i + 1] === '>' || sql[i + 1] === '=')) || ((ch === '!' || ch === '>') && sql[i + 1] === '=')) {
			i += 2;
			push('symbol', start, i);
			continue;
		}

		i++;
		push('symbol', start, i);
	}
	return tokens;
}

/** The text of an identifier token without its quotes. */
export function identifierText(token: Token): string {
	if (token.type === 'quoted') {
		const close = token.text[0] === '[' ? ']' : '"';
		return token.text.slice(1, -1).split(close + close).join(close);
	}
	return token.text;
}

export function isIdentifier(token: Token | undefined): boolean {
	return token !== undefined && (token.type === 'word' || token.type === 'quoted');
}

/** The value of a string literal token. */
export function stringValue(token: Token): string {
	const body = token.text.replace(/^[Nn]/, '');
	return body.slice(1, -1).split("''").join("'");
}

/** The tokens without whitespace. */
export function significantTokens(tokens: readonly Token[]): Token[] {
	return tokens.filter(token => token.type !== 'space');
}

/** Multi-part names (a.b.c), each as its unquoted parts. */
export function multipartNames(tokens: readonly Token[]): string[][] {
	const significant = significantTokens(tokens);
	const names: string[][] = [];
	for (let i = 0; i < significant.length; i++) {
		const first = significant[i]!;
		if (!isIdentifier(first) && first.text !== '.') continue;
		if (significant[i - 1]?.text === '.') continue;
		const parts: string[] = [];
		let j = i;
		let expectPart = true;
		while (j < significant.length) {
			const token = significant[j]!;
			if (expectPart && isIdentifier(token)) {
				parts.push(identifierText(token));
				expectPart = false;
			} else if (token.text === '.') {
				// An omitted part (server..table) still counts as a part.
				if (expectPart) parts.push('');
				expectPart = true;
			} else {
				break;
			}
			j++;
		}
		if (parts.length > 1 || (parts.length === 1 && isIdentifier(first))) names.push(parts);
		i = j - 1;
	}
	return names;
}
