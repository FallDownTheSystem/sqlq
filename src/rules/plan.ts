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

export interface TableFunction {
	/** schema.name for a user function; undefined for a built-in such as STRING_SPLIT or OPENJSON. */
	object: string | undefined;
	parameters: PlanColumn[];
}

/** How an output column depends on base columns. */
export interface Lineage {
	/** Base columns whose values reach the output unchanged (directly, through UNION, GROUP BY or an implicit conversion). */
	direct: PlanColumn[];
	/** Base columns that a function, operator or aggregate reads to compute the output. */
	computed: PlanColumn[];
	/** True when part of the lineage could not be followed. */
	unknown: boolean;
}

const COUNTING_AGGREGATES = new Set(['COUNT', 'COUNT_BIG', 'COUNTSTAR']);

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
	const definitions = new Map<string, XmlElement>();
	const parameters = new Map<string, string>();
	const statements: XmlElement[] = [];

	for (const element of walk(root)) {
		if (element.name === 'StmtSimple') statements.push(element);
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
	const parameters = parameterList
		? [...walk(parameterList)].filter(e => e.name === 'ColumnReference').map(toColumn).filter(column => column.table !== undefined)
		: [];
	return { object: schema && schema.toLowerCase() !== 'sys' ? `${schema}.${name}` : undefined, parameters };
}

function scalarInner(scalar: XmlElement | undefined): XmlElement | undefined {
	return scalar?.children[0];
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
 * COUNT and COUNT_BIG reveal nothing about the values they count, so their
 * input is not part of the lineage.
 */
export function lineage(plan: Plan, column: PlanColumn): Lineage {
	const result: Lineage = { direct: [], computed: [], unknown: false };
	const seen = new Set<string>();

	const visitScalar = (scalar: XmlElement | undefined, computed: boolean): void => {
		const inner = scalarInner(scalar);
		if (!inner) {
			result.unknown = true;
			return;
		}
		switch (inner.name) {
			case 'Identifier': {
				const reference = child(inner, 'ColumnReference');
				if (reference) visit(toColumn(reference), computed);
				else result.unknown = true;
				return;
			}
			case 'Const':
				return;
			case 'Convert':
				if (inner.attrs.Implicit === 'true' || inner.attrs.Implicit === '1') {
					visitScalar(child(inner, 'ScalarOperator'), computed);
					return;
				}
				break;
			case 'Aggregate': {
				const type = (inner.attrs.AggType ?? '').toUpperCase();
				if (COUNTING_AGGREGATES.has(type)) return;
				if (type === 'ANY') {
					for (const operand of children(inner, 'ScalarOperator')) visitScalar(operand, computed);
					return;
				}
				break;
			}
		}
		const collect = (element: XmlElement): void => {
			if (element.name === 'Aggregate' && COUNTING_AGGREGATES.has((element.attrs.AggType ?? '').toUpperCase())) return;
			if (element.name === 'ColumnReference') visit(toColumn(element), true);
			element.children.forEach(collect);
		};
		collect(inner);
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
