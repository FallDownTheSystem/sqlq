import { GetIndexesTool } from '../../tools/get-indexes.js';
import { ConnectionManager } from '../../connection-manager.js';
import { Protection } from '../../rules/engine.js';

const mockQueryWithParams = jest.fn();
const mockConnect = jest.fn().mockResolvedValue(undefined);

const mockConnection = {
	connect: mockConnect,
	queryWithParams: mockQueryWithParams,
};

jest.mock('../../connection-manager.js', () => ({
	ConnectionManager: jest.fn().mockImplementation(() => ({
		getConnection: jest.fn().mockResolvedValue(mockConnection),
	})),
}));

const base = {
	table_schema: 'sales',
	table_name: 'Orders',
	is_unique: false,
	is_primary_key: false,
	is_unique_constraint: false,
	filter_definition: null,
	is_included_column: false,
	is_descending_key: false,
};

describe('GetIndexesTool', () => {
	beforeEach(() => {
		jest.clearAllMocks();
		mockQueryWithParams.mockReset();
	});

	it('should group index columns into key and included lists', async () => {
		mockQueryWithParams
			.mockResolvedValueOnce({ recordset: [{ object_id: 42, schema_name: 'sales', object_name: 'Orders', type_code: 'U' }] })
			.mockResolvedValueOnce({
				recordset: [
					{ ...base, index_id: 1, index_name: 'PK_Orders', index_type: 'CLUSTERED', is_unique: true, is_primary_key: true, column_name: 'Id' },
					{ ...base, index_id: 2, index_name: 'IX_Orders_Customer', index_type: 'NONCLUSTERED', column_name: 'CustomerId' },
					{ ...base, index_id: 2, index_name: 'IX_Orders_Customer', index_type: 'NONCLUSTERED', column_name: 'OrderDate', is_descending_key: true },
					{ ...base, index_id: 2, index_name: 'IX_Orders_Customer', index_type: 'NONCLUSTERED', column_name: 'Total', is_included_column: true },
				],
			});

		const tool = new GetIndexesTool(new ConnectionManager({} as any), Protection.none());
		const result = await tool.execute({ table_name: 'Orders' });

		const [, params] = mockQueryWithParams.mock.calls[1];
		expect(params).toEqual([{ name: 'objectId', value: 42 }]);
		expect(result).toEqual([
			expect.objectContaining({ index_name: 'PK_Orders', is_primary_key: true, key_columns: ['Id'], included_columns: [] }),
			expect.objectContaining({ index_name: 'IX_Orders_Customer', key_columns: ['CustomerId', 'OrderDate DESC'], included_columns: ['Total'] }),
		]);
	});

	it('should label protected key and included columns', async () => {
		mockQueryWithParams
			.mockResolvedValueOnce({ recordset: [{ object_id: 42, schema_name: 'sales', object_name: 'Orders', type_code: 'U' }] })
			.mockResolvedValueOnce({
				recordset: [
					{ ...base, index_id: 2, index_name: 'IX_Email', index_type: 'NONCLUSTERED', column_name: 'Email', is_descending_key: true },
					{ ...base, index_id: 2, index_name: 'IX_Email', index_type: 'NONCLUSTERED', column_name: 'Notes', is_included_column: true },
				],
			});
		const labels: Record<string, string> = { Email: '[anon:email]', Notes: '[hidden]' };
		const rules = { annotator: async () => (_schema: string, _object: string, column: string) => labels[column] };

		const tool = new GetIndexesTool(new ConnectionManager({} as any), rules as unknown as Protection);
		const [index] = await tool.execute({ table_name: 'Orders' });

		expect(index!.key_columns).toEqual(['Email [anon:email] DESC']);
		expect(index!.included_columns).toEqual(['Notes [hidden]']);
	});
});
