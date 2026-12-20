// Test-only: these Node built-ins are banned in the published node, never in tests.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { readFileSync, readdirSync } from 'node:fs';
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { join, relative } from 'node:path';
import { NodeOperationError, type IExecuteFunctions } from 'n8n-workflow';

import { CapitalCom } from '../../nodes/CapitalCom/CapitalCom.node';
import { executeConfirmation } from '../../nodes/CapitalCom/actions/confirmation';
import { executeMarket } from '../../nodes/CapitalCom/actions/market';
import { executeOrder } from '../../nodes/CapitalCom/actions/order';
import { executePosition } from '../../nodes/CapitalCom/actions/position';
import type { CapitalClientLike } from '../../nodes/CapitalCom/actions/session';
import { executeWatchlist } from '../../nodes/CapitalCom/actions/watchlist';
import { FakeClient, fakeExecute } from './helpers';

type Executor = (client: CapitalClientLike, ctx: IExecuteFunctions, i: number) => Promise<unknown>;

const NOTHING_SENT = 'Nothing was sent to the broker.';

/** One operation that puts the value of one field into the request path. */
interface Case {
	name: string;
	resource: string;
	execute: Executor;
	/** Parameters of a normal call. */
	params: Record<string, unknown>;
	/** The parameter whose value goes into the path. */
	field: string;
	method: string;
	/** The request path for a given, already encoded, value of the field. */
	path: (id: string) => string;
	responses?: Record<string, unknown>;
	/** Crafted values for this field, if not all of CRAFTED apply. */
	crafted?: Array<[label: string, value: string]>;
}

const CRAFTED: Array<[label: string, value: string]> = [
	['an empty value', ''],
	['spaces only', '   '],
	['one dot', '.'],
	['two dots', '..'],
	['two dots with spaces around', ' .. '],
	['dots and a slash', '../x'],
	['a slash', 'a/b'],
	['a backslash', 'a\\b'],
	['encoded dots', '%2e%2e'],
	['a line break at the end', 'GOLD\n'],
	['a zero-width space', 'a\u200bb'],
	['more than 1000 characters', 'x'.repeat(1001)],
];

// Market IDs is a comma-separated list: its entries are trimmed first, and an empty list has
// its own message ("No market IDs were given"). The values that are left after trimming apply.
const CRAFTED_LIST_ENTRY = CRAFTED.filter(
	([, value]) => value.trim() !== '' && value.trim() === value,
).concat([['two dots with spaces around', ' .. ']]);

const CASES: Case[] = [
	{
		name: 'Watchlist: Get',
		resource: 'watchlist',
		execute: executeWatchlist,
		params: { operation: 'get', watchlistId: 'w1' },
		field: 'watchlistId',
		method: 'GET',
		path: (id) => `/watchlists/${id}`,
	},
	{
		name: 'Watchlist: Add Market',
		resource: 'watchlist',
		execute: executeWatchlist,
		params: { operation: 'addMarket', watchlistId: 'w1', epic: 'GOLD' },
		field: 'watchlistId',
		method: 'PUT',
		path: (id) => `/watchlists/${id}`,
	},
	{
		name: 'Watchlist: Remove Market',
		resource: 'watchlist',
		execute: executeWatchlist,
		params: { operation: 'removeMarket', watchlistId: 'w1', epic: 'GOLD' },
		field: 'watchlistId',
		method: 'DELETE',
		path: (id) => `/watchlists/${id}/GOLD`,
	},
	{
		name: 'Watchlist: Remove Market',
		resource: 'watchlist',
		execute: executeWatchlist,
		params: { operation: 'removeMarket', watchlistId: 'w1', epic: 'GOLD' },
		field: 'epic',
		method: 'DELETE',
		path: (id) => `/watchlists/w1/${id}`,
	},
	{
		name: 'Watchlist: Delete',
		resource: 'watchlist',
		execute: executeWatchlist,
		params: { operation: 'delete', watchlistId: 'w1' },
		field: 'watchlistId',
		method: 'DELETE',
		path: (id) => `/watchlists/${id}`,
	},
	{
		name: 'Position: Get',
		resource: 'position',
		execute: executePosition,
		params: { operation: 'get', dealId: 'D1' },
		field: 'dealId',
		method: 'GET',
		path: (id) => `/positions/${id}`,
	},
	{
		name: 'Position: Amend',
		resource: 'position',
		execute: executePosition,
		params: { operation: 'amend', dealId: 'D1', stopsLimits: { stopLevel: 1850 } },
		field: 'dealId',
		method: 'PUT',
		path: (id) => `/positions/${id}`,
	},
	{
		name: 'Position: Close',
		resource: 'position',
		execute: executePosition,
		params: { operation: 'close', dealId: 'D1' },
		field: 'dealId',
		method: 'DELETE',
		path: (id) => `/positions/${id}`,
	},
	{
		name: 'Order: Amend',
		resource: 'order',
		execute: executeOrder,
		params: { operation: 'amend', dealId: 'D2', stopsLimits: {}, level: 2050 },
		field: 'dealId',
		method: 'PUT',
		path: (id) => `/workingorders/${id}`,
	},
	{
		name: 'Order: Cancel',
		resource: 'order',
		execute: executeOrder,
		params: { operation: 'cancel', dealId: 'D2' },
		field: 'dealId',
		method: 'DELETE',
		path: (id) => `/workingorders/${id}`,
	},
	{
		name: 'Market: Get',
		resource: 'market',
		execute: executeMarket,
		params: { operation: 'get', epic: 'GOLD', simple: false },
		field: 'epic',
		method: 'GET',
		path: (id) => `/markets/${id}`,
	},
	{
		name: 'Market: Get Prices',
		resource: 'market',
		execute: executeMarket,
		params: { operation: 'getPrices', epic: 'GOLD' },
		field: 'epic',
		method: 'GET',
		path: (id) => `/prices/${id}`,
	},
	{
		name: 'Market: Get Sentiment',
		resource: 'market',
		execute: executeMarket,
		params: { operation: 'getSentiment', marketIds: 'GOLD' },
		field: 'marketIds',
		method: 'GET',
		path: (id) => `/clientsentiment/${id}`,
		crafted: CRAFTED_LIST_ENTRY,
	},
	{
		name: 'Market: Navigation Node',
		resource: 'market',
		execute: executeMarket,
		params: { operation: 'navigationNode', nodeId: 'hierarchy_v1.commodities' },
		field: 'nodeId',
		method: 'GET',
		path: (id) => `/marketnavigation/${id}`,
	},
	{
		name: 'Confirmation: Get',
		resource: 'confirmation',
		execute: executeConfirmation,
		params: { operation: 'get', dealReference: 'REF9' },
		field: 'dealReference',
		method: 'GET',
		path: (id) => `/confirms/${id}`,
	},
	{
		name: 'Confirmation: Wait For',
		resource: 'confirmation',
		execute: executeConfirmation,
		params: { operation: 'waitFor', dealReference: 'REF9', timeout: 5 },
		field: 'dealReference',
		method: 'GET',
		path: (id) => `/confirms/${id}`,
		responses: {
			'GET /confirms/REF9': { dealStatus: 'ACCEPTED' },
			'GET /confirms/A%20B%2BC': { dealStatus: 'ACCEPTED' },
		},
	},
];

/** The name the field has in the editor, read from the node description. */
function displayName(resource: string, operation: string, field: string): string {
	const property = new CapitalCom().description.properties.find(
		(p) =>
			p.name === field &&
			(p.displayOptions?.show?.resource as string[] | undefined)?.includes(resource) &&
			((p.displayOptions?.show?.operation as string[] | undefined)?.includes(operation) ?? true),
	);
	if (!property) throw new Error(`no field ${field} for ${resource}: ${operation}`);
	return property.displayName;
}

function run(c: Case, value: unknown) {
	const client = new FakeClient(c.responses ?? {});
	const ctx = fakeExecute({ params: { ...c.params, [c.field]: value } });
	return { client, promise: c.execute(client as unknown as CapitalClientLike, ctx, 0) };
}

describe('an operation with an identifier in the request path', () => {
	it('covers every operation that has one', () => {
		expect(CASES).toHaveLength(16);
	});

	describe.each(CASES)('$name ($field)', (c) => {
		it('a normal value sends the same request as before', async () => {
			const { client, promise } = run(c, c.params[c.field]);
			await promise;
			expect(client.calls).toHaveLength(1);
			expect(client.calls[0].args.slice(0, 2)).toEqual([
				c.method,
				c.path(c.params[c.field] as string),
			]);
		});

		it('a value with special characters is encoded as before', async () => {
			const { client, promise } = run(c, 'A B+C');
			await promise;
			expect(client.calls).toHaveLength(1);
			expect(client.calls[0].args.slice(0, 2)).toEqual([c.method, c.path('A%20B%2BC')]);
		});

		it.each(c.crafted ?? CRAFTED)('%s sends no request', async (_label, value) => {
			const { client, promise } = run(c, value);
			const error = await promise.then(
				() => undefined,
				(reason: unknown) => reason,
			);
			expect(error).toBeInstanceOf(NodeOperationError);
			const field = displayName(c.resource, c.params.operation as string, c.field);
			expect((error as NodeOperationError).message.startsWith(`${field} must `)).toBe(true);
			expect((error as NodeOperationError).message.endsWith(` ${NOTHING_SENT}`)).toBe(true);
			expect(client.calls).toHaveLength(0);
		});
	});
});

describe('Market: Get Sentiment', () => {
	it('an empty list keeps its own message and sends no request', async () => {
		const c = CASES.find((x) => x.field === 'marketIds')!;
		const { client, promise } = run(c, '   ');
		await expect(promise).rejects.toThrow('No market IDs were given');
		expect(client.calls).toHaveLength(0);
	});
});

describe('Watchlist chosen with the resource locator', () => {
	it('By ID with a crafted value sends no request', async () => {
		const c = CASES[0];
		const { client, promise } = run(c, { mode: 'id', value: '..' });
		await expect(promise).rejects.toThrow(`Watchlist must not be "." or "..". ${NOTHING_SENT}`);
		expect(client.calls).toHaveLength(0);
	});

	it('a numeric ID from an expression sends the same request as before', async () => {
		const c = CASES[0];
		const { client, promise } = run(c, 123456789);
		await promise;
		expect(client.calls[0].args.slice(0, 2)).toEqual(['GET', '/watchlists/123456789']);
	});
});

describe('through node.execute() with the real client', () => {
	const credentials = { apiKey: 'K', identifier: 'me@example.com', password: 'p', environment: 'demo' };

	function http() {
		const calls: string[] = [];
		const request = async (opts: Record<string, unknown>) => {
			const url = String(opts.url);
			calls.push(`${opts.method} ${url}`);
			if (url.endsWith('/session') && opts.method === 'POST') {
				return { statusCode: 200, headers: { CST: 'C', 'X-SECURITY-TOKEN': 'T' }, body: {} };
			}
			return { statusCode: 200, headers: {}, body: {} };
		};
		return { calls, request };
	}

	it('a normal value reaches the same address as before', async () => {
		const { calls, request } = http();
		const ctx = fakeExecute({
			params: { resource: 'watchlist', operation: 'removeMarket', watchlistId: 'w1', epic: 'GOLD' },
			credentials,
			httpRequest: request,
		});
		const out = await new CapitalCom().execute.call(ctx);
		expect(out).toEqual([[{ json: { deleted: true }, pairedItem: { item: 0 } }]]);
		expect(calls).toEqual([
			'POST https://demo-api-capital.backend-capital.com/api/v1/session',
			'DELETE https://demo-api-capital.backend-capital.com/api/v1/watchlists/w1/GOLD',
		]);
	});

	it.each([
		[{ resource: 'watchlist', operation: 'removeMarket', watchlistId: '..', epic: 'GOLD' }, 'Watchlist'],
		[{ resource: 'watchlist', operation: 'removeMarket', watchlistId: 'w1', epic: '..' }, 'EPIC'],
		[{ resource: 'position', operation: 'close', dealId: '.' }, 'Deal ID'],
		[{ resource: 'order', operation: 'cancel', dealId: 'a/b' }, 'Deal ID'],
	])('a crafted value makes no HTTP request at all, not even a login: %j', async (params, field) => {
		const { calls, request } = http();
		const ctx = fakeExecute({ params, credentials, httpRequest: request });
		const error = await new CapitalCom().execute.call(ctx).then(
			() => undefined,
			(reason: unknown) => reason,
		);
		// A parameter that is refused stays a parameter error; it is not reported as an API error.
		expect(error).toBeInstanceOf(NodeOperationError);
		expect((error as NodeOperationError).message.startsWith(`${field} must `)).toBe(true);
		expect((error as NodeOperationError).message.endsWith(` ${NOTHING_SENT}`)).toBe(true);
		expect(calls).toEqual([]);
	});

	it('with Continue On Fail the item says which field was refused and that nothing was sent', async () => {
		const { calls, request } = http();
		const ctx = fakeExecute({
			params: { resource: 'position', operation: 'close', dealId: '..' },
			credentials,
			continueOnFail: true,
			httpRequest: request,
		});
		const out = await new CapitalCom().execute.call(ctx);
		expect(out).toEqual([
			[
				{
					json: { error: `Deal ID must not be "." or "..". ${NOTHING_SENT}` },
					pairedItem: { item: 0 },
				},
			],
		]);
		expect(calls).toEqual([]);
	});
});

describe('the confirmation after an order that was sent', () => {
	const open = {
		operation: 'open', epic: 'GOLD', direction: 'BUY', size: 1, stopsLimits: {},
		dryRun: false, waitForConfirmation: true,
	};
	const create = {
		operation: 'create', epic: 'GOLD', direction: 'BUY', size: 1, orderType: 'LIMIT', level: 1900,
		stopsLimits: {}, dryRun: false, waitForConfirmation: true,
	};

	it.each([
		['Position: Open', executePosition as Executor, open, 'POST /positions'],
		['Order: Create', executeOrder as Executor, create, 'POST /workingorders'],
	])(
		'%s: a deal reference that cannot be a path segment keeps the result and reads no confirmation',
		async (_name, execute, params, sent) => {
			const client = new FakeClient({ [sent]: { dealReference: '../R1' } });
			const ctx = fakeExecute({ params });
			const out = (await execute(client as unknown as CapitalClientLike, ctx, 0)) as {
				dealReference: string;
				confirmation: { status: string; message: string };
			};
			expect(out.dealReference).toBe('../R1');
			expect(out.confirmation.status).toBe('UNKNOWN');
			expect(out.confirmation.message).toContain('The request was sent');
			expect(out.confirmation.message).toContain('must not contain a slash or backslash');
			expect(out.confirmation.message).toContain('may already have been processed');
			expect(out.confirmation.message).not.toContain(NOTHING_SENT);
			expect(client.calls.map((call) => call.args.slice(0, 2).join(' '))).toEqual([sent]);
		},
	);
});

describe('the node sources', () => {
	// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
	const ROOT = join(__dirname, '../..');

	function sources(dir: string): string[] {
		return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) return sources(full);
			return entry.name.endsWith('.ts') ? [full] : [];
		});
	}

	const files = sources(join(ROOT, 'nodes')).map((file) => relative(ROOT, file));
	const read = (file: string) => readFileSync(join(ROOT, file), 'utf-8');

	// A request path is either a plain text in quotes or built by itemPath().
	const REQUEST = /\.request\(/g;
	const CHECKED_REQUEST =
		/\.request\(\s*'(?:GET|POST|PUT|DELETE)',\s*(?:'\/[A-Za-z/]*'\s*[,)]|itemPath\()/g;

	it('finds the files and requests it is meant to check', () => {
		expect(files).toContain('nodes/CapitalCom/paths.ts');
		const requests = files.reduce((sum, file) => sum + (read(file).match(REQUEST)?.length ?? 0), 0);
		expect(requests).toBeGreaterThanOrEqual(36);
	});

	it.each(files)('%s builds every request path from plain text or with itemPath()', (file) => {
		const src = read(file);
		expect(src.match(CHECKED_REQUEST)?.length ?? 0).toBe(src.match(REQUEST)?.length ?? 0);
	});

	it.each(files.filter((file) => file !== 'nodes/CapitalCom/paths.ts'))(
		'%s encodes no path segment itself',
		(file) => {
			expect(read(file)).not.toMatch(/encodeURI|escape\(/);
		},
	);
});
