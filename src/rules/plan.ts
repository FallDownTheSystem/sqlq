import { child, children, parseXml, walk, type XmlElement } from './xml.js';

/** A column as a showplan names it. Computed values have only `column` (Expr1002, Union1004). */
export interface PlanColumn {
	database: string | undefined;
	schema: string | undefined;
	table: string | undefined;
	column: string;
}

/** A column compared with = or <> (or IN, which compiles to =) to a constant. */
export interface Comparison {
	column: PlanColumn;
	value: string;
}

export interface Plan {
	/** Every base-table column the plan reads, in any operator. */
	references: PlanColumn[];
	/** Every object the plan reads, also one read without columns (COUNT(*)). */
	objects: PlanObject[];
	/** The columns the statement returns, in order; undefined for a trivial plan with no operators. */
	outputs: PlanColumn[] | undefined;
	definitions: Map<string, XmlElement>;
	comparisons: Comparison[];
	/** The number of statements in the batch. */
	statements: number;
	/** Non-inlined scalar user functions: their bodies compile to separate plans, so the tables they read are not in references. */
	userFunctions: string[];
	/** Table-valued function operators, with the user object they call (if any) and the columns passed to them. */
	tableFunctions: TableFunction[];
}

export interface PlanObject {
	database: string | undefined;
	schema: string | undefined;
}

export interface TableFunction {
	/** schema.name for a user function; undefined for a built-in such as STRING_SPLIT or OPENJSON. */
	object: string | undefined;
	parameters: PlanColumn[];
}

/** How an output column depends on base columns. */
export interface Lineage {
	/**
	 * Base columns whose own values reach the output: directly, through UNION,
	 * GROUP BY, an implicit conversion, MIN, MAX, ISNULL, or a CASE branch
	 * (COALESCE compiles to one).
	 */
	direct: PlanColumn[];
	/** Base columns that a function, operator or aggregate reads to compute the output. */
	computed: PlanColumn[];
	/**
	 * True when a constant other than NULL or '' reaches the output beside the
	 * direct columns (a CASE branch, a UNION branch). Faking it with the
	 * column's kind would show the fake of a value the query chose.
	 */
	constants: boolean;
	/** True when part of the lineage could not be followed. */
	unknown: boolean;
}

/** Aggregates whose result says nothing about the values they read. */
const COUNTING_AGGREGATES = new Set(['COUNT', 'COUNT_BIG', 'COUNTSTAR']);
/** Aggregates that return one of the values they read. */
const PICKING_AGGREGATES = new Set(['ANY', 'MIN', 'MAX']);
/** Built-in functions that return only a length. */
const LENGTH_FUNCTIONS = new Set(['len', 'datalength']);

/**
 * `x IS NULL` and `x IS NOT NULL` compile to Compare IS / IS NOT against a NULL
 * constant. The same operators without a NULL constant are IS [NOT] DISTINCT
 * FROM, which compares values and so is not a null test.
 */
function isNullConstant(scalar: XmlElement): boolean {
	const inner = scalarInner(scalar);
	return inner?.name === 'Const' && (inner.attrs.ConstValue ?? '').toUpperCase() === 'NULL';
}

/** A constant whose fake would tell nothing: NULL or an empty string. */
function isEmptyConstant(element: XmlElement): boolean {
	const value = element.attrs.ConstValue;
	return value === undefined || value.toUpperCase() === 'NULL' || constantValue(value) === '';
}

function unbracket(value: string | undefined): string | undefined {
	if (value === undefined) return undefined;
	return value.startsWith('[') && value.endsWith(']') ? value.slice(1, -1).replace(/]]/g, ']') : value;
}

function toColumn(reference: XmlElement): PlanColumn {
	return {
		database: unbracket(reference.attrs.Database),
		schema: unbracket(reference.attrs.Schema),
		table: unbracket(reference.attrs.Table),
		column: unbracket(reference.attrs.Column) ?? '',
	};
}

/** The value of a showplan constant: N'it''s' -> it's, (42) -> 42. */
export function constantValue(raw: string): string {
	let value = raw.trim();
	while (value.startsWith('(') && value.endsWith(')')) value = value.slice(1, -1).trim();
	const quoted = /^N?'([\s\S]*)'$/.exec(value);
	return quoted ? quoted[1]!.replace(/''/g, "'") : value;
}

export function parsePlan(xml: string): Plan {
	const root = parseXml(xml);
	if (root.name !== 'ShowPlanXML') throw new Error('Not a showplan document');

	// A column appears in many operators; each distinct column is checked once.
	const references = new Map<string, PlanColumn>();
	const objects = new Map<string, PlanObject>();
	const definitions = new Map<string, XmlElement>();
	const parameters = new Map<string, string>();
	const statements: XmlElement[] = [];

	for (const element of walk(root)) {
		if (element.name === 'StmtSimple') statements.push(element);
		if ((element.name === 'Object' || element.name === 'ColumnReference') && element.attrs.Table !== undefined) {
			const object = { database: unbracket(element.attrs.Database), schema: unbracket(element.attrs.Schema) };
			objects.set(JSON.stringify([object.database, object.schema]).toLowerCase(), object);
		}
		if (element.name === 'ColumnReference') {
			const column = toColumn(element);
			if (column.table !== undefined) {
				references.set(JSON.stringify([column.database, column.schema, column.table, column.column]).toLowerCase(), column);
			}
			if (column.column.startsWith('@') && element.attrs.ParameterCompiledValue !== undefined) {
				parameters.set(column.column, constantValue(element.attrs.ParameterCompiledValue));
			}
		}
		if (element.name === 'DefinedValue') {
			const [defined, ...rest] = element.children;
			if (defined?.name === 'ColumnReference' && rest.length > 0 && defined.attrs.Table === undefined) {
				definitions.set(unbracket(defined.attrs.Column) ?? '', element);
			}
		}
	}

	let outputs: PlanColumn[] | undefined;
	if (statements.length === 1) {
		const queryPlan = child(statements[0]!, 'QueryPlan');
		const relOp = queryPlan ? child(queryPlan, 'RelOp') : undefined;
		const outputList = relOp ? child(relOp, 'OutputList') : undefined;
		outputs = outputList ? children(outputList, 'ColumnReference').map(toColumn) : undefined;
	}

	return {
		references: [...references.values()],
		objects: [...objects.values()],
		outputs,
		definitions,
		comparisons: comparisons(root, parameters),
		statements: statements.length,
		userFunctions: [...walk(root)].filter(element => element.name === 'UserDefinedFunction').map(element => element.attrs.FunctionName ?? '(unnamed)'),
		tableFunctions: [...walk(root)].filter(element => element.name === 'TableValuedFunction').map(tableFunction),
	};
}

function tableFunction(element: XmlElement): TableFunction {
	const object = child(element, 'Object');
	const schema = unbracket(object?.attrs.Schema);
	const name = unbracket(object?.attrs.Table) ?? '';
	const parameterList = child(element, 'ParameterList');
	// Expressions (Expr1003) are kept too: the engine traces them to the columns they are built from.
	const parameters = parameterList
		? [...walk(parameterList)].filter(e => e.name === 'ColumnReference').map(toColumn).filter(column => !column.column.startsWith('@'))
		: [];
	return { object: schema && schema.toLowerCase() !== 'sys' ? `${schema}.${name}` : undefined, parameters };
}

function scalarInner(scalar: XmlElement | undefined): XmlElement | undefined {
	return scalar?.children[0];
}

function isImplicit(convert: XmlElement): boolean {
	return convert.attrs.Implicit === 'true' || convert.attrs.Implicit === '1';
}

function columnOf(scalar: XmlElement | undefined): PlanColumn | undefined {
	const inner = scalarInner(scalar);
	if (!inner) return undefined;
	if (inner.name === 'Identifier') {
		const reference = child(inner, 'ColumnReference');
		const column = reference ? toColumn(reference) : undefined;
		return column?.table !== undefined ? column : undefined;
	}
	if (inner.name === 'Convert') return columnOf(child(inner, 'ScalarOperator'));
	return undefined;
}

function constantOf(scalar: XmlElement | undefined, parameters: Map<string, string>): string | undefined {
	const inner = scalarInner(scalar);
	if (!inner) return undefined;
	if (inner.name === 'Const' && inner.attrs.ConstValue !== undefined) return constantValue(inner.attrs.ConstValue);
	if (inner.name === 'Identifier') {
		const reference = child(inner, 'ColumnReference');
		const name = unbracket(reference?.attrs.Column);
		return name?.startsWith('@') ? parameters.get(name) : undefined;
	}
	if (inner.name === 'Convert') return constantOf(child(inner, 'ScalarOperator'), parameters);
	return undefined;
}

function comparisons(root: XmlElement, parameters: Map<string, string>): Comparison[] {
	const found: Comparison[] = [];
	const add = (left: XmlElement | undefined, right: XmlElement | undefined) => {
		const column = columnOf(left);
		const value = constantOf(right, parameters);
		if (column && value !== undefined) found.push({ column, value });
	};

	for (const element of walk(root)) {
		if (element.name === 'Compare' && (element.attrs.CompareOp === 'EQ' || element.attrs.CompareOp === 'NE')) {
			const [left, right] = children(element, 'ScalarOperator');
			add(left, right);
			add(right, left);
		}
		if (element.name === 'Prefix' && element.attrs.ScanType === 'EQ') {
			const rangeColumns = child(element, 'RangeColumns');
			const rangeExpressions = child(element, 'RangeExpressions');
			const columns = rangeColumns ? children(rangeColumns, 'ColumnReference') : [];
			const expressions = rangeExpressions ? children(rangeExpressions, 'ScalarOperator') : [];
			columns.forEach((reference, i) => {
				const value = constantOf(expressions[i], parameters);
				const column = toColumn(reference);
				if (value !== undefined && column.table !== undefined) found.push({ column, value });
			});
		}
	}
	return found;
}

/**
 * Follows an output column back through the plan's defined values to the
 * base columns it is made of, and tells apart values that pass through
 * unchanged from values a function or aggregate computes from them.
 * COUNT, LEN, DATALENGTH and IS NULL of a plain column reveal nothing about
 * its values, so that column is not part of the lineage. Of anything else
 * (LEN(REPLICATE('x', ASCII(col)))) they reveal what the inner expression
 * computes, so then the inner columns count as computed.
 */
export function lineage(plan: Plan, column: PlanColumn): Lineage {
	const result: Lineage = { direct: [], computed: [], constants: false, unknown: false };
	const seen = new Set<string>();

	/** A plain column, a constant, or an implicit conversion or plan alias of one: its value, unchanged. */
	const bare = (scalar: XmlElement | undefined, depth = 0): boolean => {
		const inner = scalarInner(scalar);
		if (!inner || depth > 32) return false;
		if (inner.name === 'Const') return true;
		if (inner.name === 'Convert' && isImplicit(inner)) return bare(child(inner, 'ScalarOperator'), depth + 1);
		const reference = inner.name === 'Identifier' ? child(inner, 'ColumnReference') : undefined;
		return reference !== undefined && bareColumn(toColumn(reference), depth + 1);
	};
	const bareColumn = (target: PlanColumn, depth: number): boolean => {
		if (target.table !== undefined || target.column.startsWith('@')) return true;
		const definition = plan.definitions.get(target.column);
		if (!definition || depth > 32) return false;
		const rest = definition.children.slice(1);
		if (rest.every(element => element.name === 'ColumnReference')) {
			return rest.every(element => bareColumn(toColumn(element), depth + 1));
		}
		return bare(rest.find(element => element.name === 'ScalarOperator'), depth + 1);
	};

	/** A part of an expression whose result shows only whether a plain column has a value, or how long it is. */
	const revealsNothing = (element: XmlElement): boolean => {
		const operands = children(element, 'ScalarOperator');
		if (element.name === 'Aggregate') {
			return COUNTING_AGGREGATES.has((element.attrs.AggType ?? '').toUpperCase()) && operands.every(operand => bare(operand));
		}
		if (element.name === 'Intrinsic') {
			return LENGTH_FUNCTIONS.has((element.attrs.FunctionName ?? '').toLowerCase()) && operands.every(operand => bare(operand));
		}
		if (element.name === 'Compare' && ['IS', 'IS NOT'].includes((element.attrs.CompareOp ?? '').toUpperCase())) {
			return operands.some(isNullConstant) && operands.every(operand => bare(operand));
		}
		return false;
	};

	const visitScalar = (scalar: XmlElement | undefined, computed: boolean): void => {
		const inner = scalarInner(scalar);
		if (!inner) {
			result.unknown = true;
			return;
		}
		if (revealsNothing(inner)) return;
		switch (inner.name) {
			case 'Identifier': {
				const reference = child(inner, 'ColumnReference');
				if (reference) visit(toColumn(reference), computed);
				else result.unknown = true;
				return;
			}
			case 'Const':
				if (!computed && !isEmptyConstant(inner)) result.constants = true;
				return;
			case 'Convert':
				if (isImplicit(inner)) {
					visitScalar(child(inner, 'ScalarOperator'), computed);
					return;
				}
				break;
			case 'Aggregate':
				if (PICKING_AGGREGATES.has((inner.attrs.AggType ?? '').toUpperCase())) {
					for (const operand of children(inner, 'ScalarOperator')) visitScalar(operand, computed);
					return;
				}
				break;
			case 'Intrinsic':
				if ((inner.attrs.FunctionName ?? '').toLowerCase() === 'isnull') {
					// The replacement takes the type of the first argument, and a conversion to it can cut the value.
					children(inner, 'ScalarOperator').forEach((operand, i) => {
						if (i > 0 && scalarInner(operand)?.name === 'Convert') collect(operand);
						else visitScalar(operand, computed);
					});
					return;
				}
				break;
			case 'IF': {
				// CASE WHEN <condition> THEN a ELSE b: a and b reach the output, the condition only chooses.
				const condition = child(inner, 'Condition');
				if (condition) collect(condition);
				for (const branch of ['Then', 'Else']) {
					const part = child(inner, branch);
					if (part) visitScalar(child(part, 'ScalarOperator'), computed);
				}
				return;
			}
		}
		collect(inner);
	};

	const collect = (element: XmlElement): void => {
		if (revealsNothing(element)) return;
		if (element.name === 'ColumnReference') visit(toColumn(element), true);
		element.children.forEach(collect);
	};

	const visit = (target: PlanColumn, computed: boolean): void => {
		if (target.table !== undefined) {
			(computed ? result.computed : result.direct).push(target);
			return;
		}
		if (target.column.startsWith('@')) return;
		const key = `${target.column}\0${computed}`;
		if (seen.has(key)) return;
		seen.add(key);
		const definition = plan.definitions.get(target.column);
		if (!definition) {
			result.unknown = true;
			return;
		}
		const rest = definition.children.slice(1);
		if (rest.every(element => element.name === 'ColumnReference')) {
			for (const reference of rest) visit(toColumn(reference), computed);
			return;
		}
		visitScalar(rest.find(element => element.name === 'ScalarOperator'), computed);
	};

	visit(column, false);
	return result;
}
