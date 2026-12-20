import {
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeProperties,
} from 'n8n-workflow';
import type { CapitalClientLike } from './session';
import { itemPath } from '../paths';
import { enforceSafety, readSafety, safetyFields } from '../safety';
import { simplifyOrder } from '../simplify';
import { buildStopsLimits, buildTradeBody } from '../tradeBody';
import { confirmationAfterSend } from './confirmation';

export const orderOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['order'] } },
	options: [
		{ name: 'Amend', value: 'amend', action: 'Amend a working order' },
		{ name: 'Cancel', value: 'cancel', action: 'Cancel a working order' },
		{ name: 'Create', value: 'create', action: 'Create a working order' },
		{ name: 'Get Many', value: 'list', action: 'Get many working orders' },
		{ name: 'Preview', value: 'preview', action: 'Preview a working order without sending' },
	],
	default: 'list',
};

const stopsLimitsCollection: INodeProperties = {
	displayName: 'Stops & Limits',
	name: 'stopsLimits',
	type: 'collection',
	placeholder: 'e.g. Stop Level',
	default: {},
	displayOptions: { show: { resource: ['order'], operation: ['create', 'preview', 'amend'] } },
	options: [
		{
			displayName: 'Guaranteed Stop',
			name: 'guaranteedStop',
			type: 'boolean',
			default: false,
			description: 'Whether the broker guarantees the stop level even if the market gaps past it',
		},
		{ displayName: 'Profit Amount', name: 'profitAmount', type: 'number', default: 0 },
		{ displayName: 'Profit Distance', name: 'profitDistance', type: 'number', default: 0 },
		{ displayName: 'Profit Level', name: 'profitLevel', type: 'number', default: 0 },
		{ displayName: 'Stop Amount', name: 'stopAmount', type: 'number', default: 0 },
		{ displayName: 'Stop Distance', name: 'stopDistance', type: 'number', default: 0 },
		{ displayName: 'Stop Level', name: 'stopLevel', type: 'number', default: 0 },
		{
			displayName: 'Trailing Stop',
			name: 'trailingStop',
			type: 'boolean',
			default: false,
			description: 'Whether the stop should follow the market as the position moves into profit',
		},
	],
};

export const orderFields: INodeProperties[] = [
	{
		displayName: 'Deal ID',
		name: 'dealId',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['order'], operation: ['amend', 'cancel'] } },
		description: 'The working order deal ID',
	},
	{
		displayName: 'EPIC',
		name: 'epic',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['order'], operation: ['create', 'preview'] } },
		description: 'The market EPIC',
	},
	{
		displayName: 'Direction',
		name: 'direction',
		type: 'options',
		options: [
			{ name: 'Buy', value: 'BUY' },
			{ name: 'Sell', value: 'SELL' },
		],
		default: 'BUY',
		displayOptions: { show: { resource: ['order'], operation: ['create', 'preview'] } },
		description: 'Trade direction',
	},
	{
		displayName: 'Order Type',
		name: 'orderType',
		type: 'options',
		options: [
			{ name: 'Limit', value: 'LIMIT' },
			{ name: 'Stop', value: 'STOP' },
		],
		default: 'LIMIT',
		displayOptions: { show: { resource: ['order'], operation: ['create', 'preview'] } },
		description: 'Working order type',
	},
	{
		displayName: 'Size',
		name: 'size',
		type: 'number',
		typeOptions: { minValue: 0 },
		default: 1,
		displayOptions: { show: { resource: ['order'], operation: ['create', 'preview'] } },
		description: 'Order size',
	},
	{
		displayName: 'Level',
		name: 'level',
		type: 'number',
		default: 0,
		displayOptions: { show: { resource: ['order'], operation: ['create', 'preview', 'amend'] } },
		description: 'Order trigger level',
	},
	{
		displayName: 'Good Till Date',
		name: 'goodTillDate',
		type: 'string',
		default: '',
		displayOptions: { show: { resource: ['order'], operation: ['create', 'preview', 'amend'] } },
		description: 'ISO 8601 expiry (e.g. 2026-12-31T00:00:00). Leave empty to omit.',
	},
	stopsLimitsCollection,
	{
		displayName: 'Wait for Confirmation',
		name: 'waitForConfirmation',
		type: 'boolean',
		default: false,
		displayOptions: { show: { resource: ['order'], operation: ['create'] } },
		description: 'Whether to poll the deal confirmation and attach it to the result',
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 50,
		displayOptions: { show: { resource: ['order'], operation: ['list'] } },
		description: 'Max number of results to return',
	},
	{
		displayName: 'Simplify',
		name: 'simple',
		type: 'boolean',
		default: true,
		description:
			'Whether to return a simplified version of the response instead of the raw data',
		displayOptions: { show: { resource: ['order'], operation: ['list'] } },
	},
	...safetyFields(['create']),
];

export async function executeOrder(
	client: CapitalClientLike,
	ctx: IExecuteFunctions,
	i: number,
): Promise<unknown> {
	const operation = ctx.getNodeParameter('operation', i) as string;

	switch (operation) {
		case 'list': {
			const limit = ctx.getNodeParameter('limit', i, 50) as number;
			const data = (await client.request('GET', '/workingorders')) as IDataObject;
			const workingOrders = Array.isArray(data.workingOrders)
				? data.workingOrders.slice(0, limit)
				: [];
			if (ctx.getNodeParameter('simple', i, true) as boolean) {
				return { workingOrders: (workingOrders as IDataObject[]).map(simplifyOrder) };
			}
			return { ...data, workingOrders };
		}
		case 'preview': {
			const body = buildTradeBody(ctx, i, { includeOrderFields: true });
			enforceSafety(ctx.getNode(), readSafety(ctx, i), {
				epic: body.epic as string,
				size: body.size as number,
			});
			return { preview: true, request: body };
		}
		case 'create': {
			const safety = readSafety(ctx, i);
			const body = buildTradeBody(ctx, i, { includeOrderFields: true });
			enforceSafety(ctx.getNode(), safety, {
				epic: body.epic as string,
				size: body.size as number,
			});
			if (safety.dryRun) return { dryRun: true, request: body };
			const result = (await client.request('POST', '/workingorders', { body })) as IDataObject;
			if (
				(ctx.getNodeParameter('waitForConfirmation', i, false) as boolean) &&
				typeof result.dealReference === 'string'
			) {
				result.confirmation = await confirmationAfterSend(
					client,
					ctx.getNode(),
					result.dealReference,
				);
			}
			return result;
		}
		case 'amend': {
			const dealId = ctx.getNodeParameter('dealId', i) as string;
			const body = buildStopsLimits(ctx, i);
			const level = ctx.getNodeParameter('level', i, 0) as number;
			const gtd = ctx.getNodeParameter('goodTillDate', i, '') as string;
			if (level) body.level = level; // 0 is treated as "unset" — a v1 simplification (same convention as tradeBody.ts)
			if (gtd) body.goodTillDate = gtd;
			return client.request(
				'PUT',
				itemPath(ctx.getNode(), '/workingorders', ['Deal ID', dealId]),
				{ body },
			);
		}
		case 'cancel': {
			const dealId = ctx.getNodeParameter('dealId', i) as string;
			return client.request(
				'DELETE',
				itemPath(ctx.getNode(), '/workingorders', ['Deal ID', dealId]),
			);
		}
		default:
			throw new NodeOperationError(ctx.getNode(), `Unsupported order operation: ${operation}`, {
				description: 'Pick one of the operations offered in the Operation dropdown.',
			});
	}
}
