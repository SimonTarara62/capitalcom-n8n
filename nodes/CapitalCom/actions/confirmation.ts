import {
	sleep as n8nSleep,
	NodeOperationError,
	type IDataObject,
	type IExecuteFunctions,
	type INodeProperties,
} from 'n8n-workflow';
import type { CapitalClientLike } from './session';
import { identifierProblem, itemPath } from '../paths';

export const confirmationOperations: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['confirmation'] } },
	options: [
		{ name: 'Get', value: 'get', action: 'Get a deal confirmation' },
		{ name: 'Wait For', value: 'waitFor', action: 'Wait for a deal confirmation' },
	],
	default: 'get',
};

export const confirmationFields: INodeProperties[] = [
	{
		displayName: 'Deal Reference',
		name: 'dealReference',
		type: 'string',
		required: true,
		default: '',
		displayOptions: { show: { resource: ['confirmation'] } },
		description: 'The deal reference returned when opening/creating a deal',
	},
	{
		displayName: 'Timeout (Seconds)',
		name: 'timeout',
		type: 'number',
		typeOptions: { minValue: 1 },
		default: 15,
		displayOptions: { show: { resource: ['confirmation'], operation: ['waitFor'] } },
		description: 'How long to poll before returning a TIMEOUT status',
	},
];

export interface WaitOptions {
	timeoutMs?: number;
	intervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/** Poll GET /confirms/{ref} until the broker accepts/rejects, or the timeout elapses. */
export async function waitForConfirmation(
	client: CapitalClientLike,
	ctx: Pick<IExecuteFunctions, 'getNode'>,
	i: number,
	dealReference: string,
	opts: WaitOptions = {},
): Promise<IDataObject> {
	const timeoutMs = opts.timeoutMs ?? 15_000;
	const intervalMs = opts.intervalMs ?? 500;
	const sleep = opts.sleep ?? ((ms: number) => n8nSleep(ms));
	const now = opts.now ?? (() => Date.now());
	const deadline = now() + timeoutMs;

	for (;;) {
		const data = (await client.request(
			'GET',
			itemPath(ctx, i, '/confirms', ['Deal Reference', dealReference]),
		)) as IDataObject;
		const dealStatus = data.dealStatus as string | undefined;
		if (dealStatus === 'ACCEPTED' || dealStatus === 'REJECTED') {
			return { ...data, status: dealStatus };
		}
		if (now() >= deadline) {
			return { status: 'TIMEOUT', message: `Confirmation timed out after ${timeoutMs}ms` };
		}
		await sleep(intervalMs);
	}
}

/**
 * The confirmation for a request that the broker has already accepted for processing.
 * A failure here (a rate limit, a dropped connection) says nothing about the request
 * itself, so it must not replace the result: the reader would repeat the order. The
 * result keeps its deal reference and the confirmation says what is not known. The same
 * holds for a deal reference that cannot be part of a request path.
 */
export async function confirmationAfterSend(
	client: CapitalClientLike,
	ctx: Pick<IExecuteFunctions, 'getNode'>,
	i: number,
	dealReference: string,
): Promise<IDataObject> {
	if (identifierProblem(dealReference)) {
		return {
			status: 'UNKNOWN',
			message:
				"The request was sent, but its confirmation was not read: the deal reference in the broker's answer cannot be used in a request address. " +
				'The request may already have been processed: check your positions and orders before sending it again.',
		};
	}
	try {
		return await waitForConfirmation(client, ctx, i, dealReference);
	} catch (error) {
		const reason = error instanceof Error && error.message ? error.message : String(error);
		return {
			status: 'UNKNOWN',
			message:
				`The request was sent (deal reference ${dealReference}), but its confirmation could not be read: ${reason} ` +
				'The request may already have been processed: check your positions and orders before sending it again.',
		};
	}
}

export async function executeConfirmation(
	client: CapitalClientLike,
	ctx: IExecuteFunctions,
	i: number,
): Promise<unknown> {
	const operation = ctx.getNodeParameter('operation', i) as string;
	const dealReference = ctx.getNodeParameter('dealReference', i) as string;
	switch (operation) {
		case 'get':
			return client.request(
				'GET',
				itemPath(ctx, i, '/confirms', ['Deal Reference', dealReference]),
			);
		case 'waitFor': {
			const timeoutMs = (ctx.getNodeParameter('timeout', i, 15) as number) * 1000;
			return waitForConfirmation(client, ctx, i, dealReference, { timeoutMs });
		}
		default:
			throw new NodeOperationError(
				ctx.getNode(),
				`Unsupported confirmation operation: ${operation}`,
				{ description: 'Pick one of the operations offered in the Operation dropdown.' },
			);
	}
}
