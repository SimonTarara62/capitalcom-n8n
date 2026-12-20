import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeProperties,
} from 'n8n-workflow';
import type { CapitalClientLike } from './session';
import { itemPath } from '../paths';
import { simplifyMarket } from '../simplify';

/** The broker answers 400 (error.too-many.epics) above this many EPICs in one request. */
export const MAX_ITEMS_PER_REQUEST = 50;

function parseList(raw: string): string[] {
	return raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

function chunks<T>(items: T[], size: number): T[][] {
	const out: T[][] = [];
	for (let start = 0; start < items.length; start += size) out.push(items.slice(start, start + size));
	return out;
}

function listOf(data: IDataObject, key: string): IDataObject[] {
	return Array.isArray(data[key]) ? (data[key] as IDataObject[]) : [];
}

/** Markets from several requests in one list; a market that several of them return is kept once. */
function uniqueByEpic(markets: IDataObject[]): IDataObject[] {
	const seen = new Set<string>();
	return markets.filter((market) => {
		if (typeof market.epic !== 'string') return true;
		if (seen.has(market.epic)) return false;
		seen.add(market.epic);
		return true;
	});
}

export const marketOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['market'] } },
	options: [
		{ name: 'Get', value: 'get', action: 'Get market details' },
		{ name: 'Get Prices', value: 'getPrices', action: 'Get historical prices' },
		{ name: 'Get Sentiment', value: 'getSentiment', action: 'Get client sentiment' },
		{ name: 'Navigation Node', value: 'navigationNode', action: 'Get a market navigation node' },
		{ name: 'Navigation Root', value: 'navigationRoot', action: 'Get the market navigation root' },
		{ name: 'Search', value: 'search', action: 'Search markets' },
	],
	default: 'search',
};

export const marketFields: INodeProperties[] = [
	{
		displayName: 'Search Term',
		name: 'searchTerm',
		type: 'string',
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['search'] } },
		description: 'Free-text term to search markets by',
	},
	{
		displayName: 'EPICs',
		name: 'epics',
		type: 'string',
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['search'] } },
		description:
			'Comma-separated EPICs to look up. Leave Search Term empty: all of these markets are returned, whatever Limit says.',
	},
	{
		displayName: 'EPIC',
		name: 'epic',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['get', 'getPrices'] } },
		description: 'The market EPIC, e.g. GOLD',
	},
	{
		displayName: 'Resolution',
		name: 'resolution',
		type: 'options',
		// Alphabetical by name (required by n8n-nodes-base/node-param-options-type-unsorted-items,
		// which the verified-node scanner enforces even with inline disables stripped). "Minute 5"
		// is displayed zero-padded as "Minute 05" so it still alphabetizes before "Minute 15" and
		// "Minute 30" — otherwise plain alphabetization would put the minute series out of
		// chronological order. Only the display name is padded; `value` stays `MINUTE_5`.
		options: [
			{ name: 'Day', value: 'DAY' },
			{ name: 'Hour', value: 'HOUR' },
			{ name: 'Hour 4', value: 'HOUR_4' },
			{ name: 'Minute', value: 'MINUTE' },
			{ name: 'Minute 05', value: 'MINUTE_5' },
			{ name: 'Minute 15', value: 'MINUTE_15' },
			{ name: 'Minute 30', value: 'MINUTE_30' },
			{ name: 'Week', value: 'WEEK' },
		],
		default: 'MINUTE_15',
		displayOptions: { show: { resource: ['market'], operation: ['getPrices'] } },
		description: 'Time resolution of each candle',
	},
	{
		displayName: 'Max Candles',
		name: 'maxCandles',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 200,
		displayOptions: { show: { resource: ['market'], operation: ['getPrices'] } },
		description: 'Maximum number of candles to return',
	},
	{
		displayName: 'From',
		name: 'from',
		type: 'string',
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['getPrices'] } },
		description: 'Start datetime (e.g. 2026-01-01T00:00:00). Leave empty to omit.',
	},
	{
		displayName: 'To',
		name: 'to',
		type: 'string',
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['getPrices'] } },
		description: 'End datetime (e.g. 2026-01-02T00:00:00). Leave empty to omit.',
	},
	{
		displayName: 'Market IDs',
		name: 'marketIds',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['getSentiment'] } },
		description: 'One EPIC, or several comma-separated, to fetch client sentiment for',
	},
	{
		displayName: 'Node ID',
		name: 'nodeId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['market'], operation: ['navigationNode'] } },
		description: 'The navigation node ID to expand',
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		displayOptions: { show: { resource: ['market'], operation: ['search', 'navigationNode'] } },
		description: 'Max number of results to return',
	},
	{
		displayName: 'Simplify',
		name: 'simple',
		type: 'boolean',
		default: true,
		description:
			'Whether to return a simplified version of the response instead of the raw data',
		displayOptions: { show: { resource: ['market'], operation: ['search', 'get'] } },
	},
];

export async function executeMarket(
	client: CapitalClientLike,
	ctx: IExecuteFunctions,
	i: number,
): Promise<unknown> {
	const operation = ctx.getNodeParameter('operation', i) as string;

	switch (operation) {
		case 'search': {
			const qs: IDataObject = {};
			const searchTerm = ctx.getNodeParameter('searchTerm', i, '') as string;
			const epics = ctx.getNodeParameter('epics', i, '') as string;
			const limit = ctx.getNodeParameter('limit', i, 50) as number;
			if (searchTerm) qs.searchTerm = searchTerm;
			const epicList = parseList(epics);
			let data: IDataObject;
			if (epicList.length <= MAX_ITEMS_PER_REQUEST) {
				if (epics) qs.epics = epics;
				data = (await client.request('GET', '/markets', { qs })) as IDataObject;
			} else {
				// One request per 50 EPICs, merged. A lookup by EPIC answers under
				// `marketDetails`, a search under `markets`; both are merged.
				const parts: IDataObject[] = [];
				for (const part of chunks(epicList, MAX_ITEMS_PER_REQUEST)) {
					parts.push(
						(await client.request('GET', '/markets', {
							qs: { ...qs, epics: part.join(',') },
						})) as IDataObject,
					);
				}
				data = { ...parts[0], markets: uniqueByEpic(parts.flatMap((p) => listOf(p, 'markets'))) };
				if (parts.some((p) => Array.isArray(p.marketDetails))) {
					data.marketDetails = parts.flatMap((p) => listOf(p, 'marketDetails'));
				}
			}
			const markets = Array.isArray(data.markets) ? data.markets.slice(0, limit) : [];
			if (ctx.getNodeParameter('simple', i, true) as boolean) {
				// A lookup by EPIC answers under `marketDetails` (nested like Market → Get)
				// and leaves `markets` empty. Those are the markets that were asked for by
				// name, so all of them are returned: Limit bounds a search, not a lookup.
				const found = markets.length > 0 ? (markets as IDataObject[]) : listOf(data, 'marketDetails');
				return { markets: found.map(simplifyMarket) };
			}
			return { ...data, markets };
		}
		case 'get': {
			const epic = ctx.getNodeParameter('epic', i) as string;
			const data = (await client.request(
				'GET',
				itemPath(ctx.getNode(), '/markets', ['EPIC', epic]),
			)) as IDataObject;
			if (ctx.getNodeParameter('simple', i, true) as boolean) {
				return simplifyMarket(data);
			}
			return data;
		}
		case 'getPrices': {
			const epic = ctx.getNodeParameter('epic', i) as string;
			const qs: IDataObject = {
				resolution: ctx.getNodeParameter('resolution', i, 'MINUTE_15') as string,
				max: ctx.getNodeParameter('maxCandles', i, 200) as number,
			};
			const from = ctx.getNodeParameter('from', i, '') as string;
			const to = ctx.getNodeParameter('to', i, '') as string;
			if (from) qs.from = from;
			if (to) qs.to = to;
			return client.request('GET', itemPath(ctx.getNode(), '/prices', ['EPIC', epic]), { qs });
		}
		case 'getSentiment': {
			const raw = ctx.getNodeParameter('marketIds', i) as string;
			const ids = parseList(raw);
			if (ids.length === 0) {
				throw new NodeOperationError(ctx.getNode(), 'No market IDs were given', {
					description: 'Add at least one EPIC to the Market IDs field, e.g. GOLD.',
				});
			}
			if (ids.length === 1) {
				return client.request(
					'GET',
					itemPath(ctx.getNode(), '/clientsentiment', ['Market IDs', ids[0]]),
				);
			}
			// One request per 50 market IDs, merged into one answer of the same shape.
			const parts: IDataObject[] = [];
			for (const part of chunks(ids, MAX_ITEMS_PER_REQUEST)) {
				parts.push(
					(await client.request('GET', '/clientsentiment', {
						qs: { marketIds: part.join(',') },
					})) as IDataObject,
				);
			}
			if (parts.length === 1) return parts[0];
			return { ...parts[0], clientSentiments: parts.flatMap((p) => listOf(p, 'clientSentiments')) };
		}
		case 'navigationRoot':
			return client.request('GET', '/marketnavigation');
		case 'navigationNode': {
			const nodeId = ctx.getNodeParameter('nodeId', i) as string;
			const limit = ctx.getNodeParameter('limit', i, 0) as number;
			const qs: IDataObject = {};
			if (limit) qs.limit = limit;
			return client.request(
				'GET',
				itemPath(ctx.getNode(), '/marketnavigation', ['Node ID', nodeId]),
				{ qs },
			);
		}
		default:
			throw new NodeOperationError(ctx.getNode(), `Unsupported market operation: ${operation}`, {
				description: 'Pick one of the operations offered in the Operation dropdown.',
			});
	}
}
