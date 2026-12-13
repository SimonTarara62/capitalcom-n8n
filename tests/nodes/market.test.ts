import { executeMarket, marketFields } from '../../nodes/CapitalCom/actions/market';
import { FakeClient, fakeExecute } from './helpers';
import type { CapitalClientLike } from '../../nodes/CapitalCom/actions/session';
import type { INodePropertyOptions } from 'n8n-workflow';

function run(params: Record<string, unknown>, responses: Record<string, unknown> = {}) {
	const client = new FakeClient(responses);
	const ctx = fakeExecute({ params });
	return { client, promise: executeMarket(client as unknown as CapitalClientLike, ctx, 0) };
}

it('Search → GET /markets with qs, truncates markets to limit', async () => {
	const { client, promise } = run(
		{ operation: 'search', searchTerm: 'gold', epics: '', limit: 2 },
		{ 'GET /markets': { markets: [{ a: 1 }, { a: 2 }, { a: 3 }] } },
	);
	const out = (await promise) as { markets: unknown[] };
	expect(out.markets).toHaveLength(2);
	expect(client.calls[0].args).toEqual(['GET', '/markets', { qs: { searchTerm: 'gold' } }]);
});

it('Search with Simplify off → returns the raw response byte-identical to before', async () => {
	const raw = {
		markets: [
			{
				epic: 'GOLD', instrumentName: 'Gold', instrumentType: 'COMMODITIES', marketStatus: 'TRADEABLE',
				bid: 1900, offer: 1901, percentageChange: 0.1, netChange: 1.9, high: 1905, low: 1895,
				lotSize: 1, delayTime: 0,
			},
		],
	};
	const { promise } = run(
		{ operation: 'search', searchTerm: '', epics: '', limit: 50, simple: false },
		{ 'GET /markets': raw },
	);
	await expect(promise).resolves.toEqual(raw);
});

it('Search with Simplify on → returns the mapped shape', async () => {
	const raw = {
		markets: [
			{
				epic: 'GOLD', instrumentName: 'Gold', instrumentType: 'COMMODITIES', marketStatus: 'TRADEABLE',
				bid: 1900, offer: 1901, percentageChange: 0.1, netChange: 1.9, high: 1905, low: 1895,
				lotSize: 1, delayTime: 0,
			},
		],
	};
	const { promise } = run(
		{ operation: 'search', searchTerm: '', epics: '', limit: 50, simple: true },
		{ 'GET /markets': raw },
	);
	await expect(promise).resolves.toEqual({
		markets: [
			{
				epic: 'GOLD', instrumentName: 'Gold', instrumentType: 'COMMODITIES', marketStatus: 'TRADEABLE',
				bid: 1900, offer: 1901, percentageChange: 0.1, netChange: 1.9, high: 1905, low: 1895,
			},
		],
	});
});

it('Get → GET /markets/{epic} (url-encoded)', async () => {
	const { client, promise } = run({ operation: 'get', epic: 'GOLD' });
	await promise;
	expect(client.calls[0].args.slice(0, 2)).toEqual(['GET', '/markets/GOLD']);
});

it('Get with Simplify off → returns the raw response byte-identical to before', async () => {
	const raw = {
		instrument: { epic: 'SILVER', name: 'Silver', type: 'COMMODITIES', lotSize: 1 },
		dealingRules: { minDealSize: { unit: 'POINTS', value: 0.1 } },
		snapshot: { marketStatus: 'TRADEABLE', bid: 24.2, offer: 24.22, high: 24.4, low: 24.19 },
	};
	const { promise } = run({ operation: 'get', epic: 'SILVER', simple: false }, { 'GET /markets/SILVER': raw });
	await expect(promise).resolves.toEqual(raw);
});

it('Get with Simplify on → returns the mapped shape (nested instrument/snapshot flattened)', async () => {
	const raw = {
		instrument: { epic: 'SILVER', name: 'Silver', type: 'COMMODITIES', lotSize: 1 },
		dealingRules: { minDealSize: { unit: 'POINTS', value: 0.1 } },
		snapshot: {
			marketStatus: 'TRADEABLE', bid: 24.2, offer: 24.22, high: 24.4, low: 24.19,
			netChange: -0.1, percentageChange: -0.4,
		},
	};
	const { promise } = run(
		{ operation: 'get', epic: 'SILVER', simple: true },
		{ 'GET /markets/SILVER': raw },
	);
	await expect(promise).resolves.toEqual({
		epic: 'SILVER', instrumentName: 'Silver', instrumentType: 'COMMODITIES',
		marketStatus: 'TRADEABLE', bid: 24.2, offer: 24.22, high: 24.4, low: 24.19,
		netChange: -0.1, percentageChange: -0.4,
	});
});

it('Get Prices → GET /prices/{epic} with resolution/max and optional from/to', async () => {
	const { client, promise } = run({
		operation: 'getPrices',
		epic: 'GOLD',
		resolution: 'HOUR',
		maxCandles: 50,
		from: '2026-01-01T00:00:00',
		to: '',
	});
	await promise;
	expect(client.calls[0].args).toEqual([
		'GET',
		'/prices/GOLD',
		{ qs: { resolution: 'HOUR', max: 50, from: '2026-01-01T00:00:00' } },
	]);
});

it('Get Sentiment → single id uses path form', async () => {
	const { client, promise } = run({ operation: 'getSentiment', marketIds: 'GOLD' });
	await promise;
	expect(client.calls[0].args.slice(0, 2)).toEqual(['GET', '/clientsentiment/GOLD']);
});

it('Get Sentiment → many ids use batch query', async () => {
	const { client, promise } = run({ operation: 'getSentiment', marketIds: 'GOLD, SILVER' });
	await promise;
	expect(client.calls[0].args).toEqual([
		'GET',
		'/clientsentiment',
		{ qs: { marketIds: 'GOLD,SILVER' } },
	]);
});

it('Get Sentiment → empty/whitespace marketIds rejects with a descriptive error', async () => {
	const { promise } = run({ operation: 'getSentiment', marketIds: '   ' });
	await expect(promise).rejects.toThrow(/no market ids were given/i);
});

it('Navigation Root → GET /marketnavigation', async () => {
	const { client, promise } = run({ operation: 'navigationRoot' });
	await promise;
	expect(client.calls[0].args.slice(0, 2)).toEqual(['GET', '/marketnavigation']);
});

it('Navigation Node → GET /marketnavigation/{nodeId} with limit', async () => {
	const { client, promise } = run({ operation: 'navigationNode', nodeId: 'hierarchy_v1', limit: 10 });
	await promise;
	expect(client.calls[0].args).toEqual([
		'GET',
		'/marketnavigation/hierarchy_v1',
		{ qs: { limit: 10 } },
	]);
});

it('Resolution options stay alphabetized by name and keep their exact value set', () => {
	const resolution = marketFields.find((f) => f.name === 'resolution');
	const options = resolution?.options as INodePropertyOptions[];
	expect(options).toBeDefined();

	// Guards the fix for n8n-nodes-base/node-param-options-type-unsorted-items: the scanner
	// re-lints with inline eslint-disable comments stripped, so this list must be genuinely
	// alphabetical by `name` (locale compare), not just "shortest to longest".
	const names = options.map((o) => o.name);
	const sortedNames = [...names].sort((a, b) => a.localeCompare(b));
	expect(names).toEqual(sortedNames);

	// A reorder or relabel must never change which values a workflow can select.
	const values = options.map((o) => o.value).sort();
	expect(values).toEqual(
		['DAY', 'HOUR', 'HOUR_4', 'MINUTE', 'MINUTE_15', 'MINUTE_30', 'MINUTE_5', 'WEEK'].sort(),
	);
});

describe('at most 50 items per request', () => {
	const epicList = (n: number) => Array.from({ length: n }, (_, k) => `EPIC${k + 1}`);

	/** Answers each request with one entry per EPIC it was asked for, like the broker does. */
	function runChunked(params: Record<string, unknown>) {
		const requests: string[][] = [];
		const client = {
			request: async (_method: string, path: string, options?: { qs?: Record<string, string> }) => {
				const asked = (options?.qs?.marketIds ?? options?.qs?.epics ?? '').split(',');
				requests.push(asked);
				if (path === '/clientsentiment') {
					return { clientSentiments: asked.map((marketId) => ({ marketId, longPositionPercentage: 60 })) };
				}
				return { markets: [], marketDetails: asked.map((epic) => ({ instrument: { epic } })) };
			},
		};
		const ctx = fakeExecute({ params });
		return { requests, promise: executeMarket(client as unknown as CapitalClientLike, ctx, 0) };
	}

	it.each([
		[50, [50]],
		[51, [50, 1]],
		[120, [50, 50, 20]],
	])('Get Sentiment with %i market IDs sends requests of %j and merges the answers', async (n, sizes) => {
		const ids = epicList(n);
		const { requests, promise } = runChunked({ operation: 'getSentiment', marketIds: ids.join(', ') });

		const out = (await promise) as { clientSentiments: Array<{ marketId: string }> };

		expect(requests.map((r) => r.length)).toEqual(sizes);
		expect(requests.flat()).toEqual(ids);
		expect(out.clientSentiments.map((s) => s.marketId)).toEqual(ids);
	});

	it.each([
		[50, [50]],
		[51, [50, 1]],
		[120, [50, 50, 20]],
	])('Search by %i EPICs sends requests of %j and merges the answers', async (n, sizes) => {
		const epics = epicList(n);
		const { requests, promise } = runChunked({
			operation: 'search',
			searchTerm: '',
			epics: epics.join(','),
			limit: 50,
			simple: false,
		});

		const out = (await promise) as { markets: unknown[]; marketDetails: Array<{ instrument: { epic: string } }> };

		expect(requests.map((r) => r.length)).toEqual(sizes);
		expect(requests.flat()).toEqual(epics);
		expect(out.marketDetails.map((d) => d.instrument.epic)).toEqual(epics);
		expect(out.markets).toEqual([]);
	});

	it('Search by more than 50 EPICs lists a market once when several requests return it', async () => {
		const client = {
			request: async () => ({ markets: [{ epic: 'GOLD' }, { epic: 'SILVER' }] }),
		};
		const ctx = fakeExecute({
			params: { operation: 'search', searchTerm: 'metal', epics: epicList(51).join(','), limit: 50, simple: false },
		});

		const out = (await executeMarket(client as unknown as CapitalClientLike, ctx, 0)) as { markets: unknown[] };

		expect(out.markets).toEqual([{ epic: 'GOLD' }, { epic: 'SILVER' }]);
	});
});

describe('Search by EPICs with Simplify on', () => {
	// A lookup by EPIC answers under `marketDetails`, nested like Market → Get; `markets` is empty.
	const detail = (epic: string) => ({
		instrument: { epic, name: `${epic} name`, type: 'CURRENCIES', lotSize: 1 },
		dealingRules: { minDealSize: { value: 1 } },
		snapshot: { marketStatus: 'TRADEABLE', bid: 1, offer: 2, percentageChange: 0.1, netChange: 0.2, high: 3, low: 0.5, delayTime: 0 },
	});
	const simplified = (epic: string) => ({
		epic, instrumentName: `${epic} name`, instrumentType: 'CURRENCIES', marketStatus: 'TRADEABLE',
		bid: 1, offer: 2, percentageChange: 0.1, netChange: 0.2, high: 3, low: 0.5,
	});

	function lookup(epics: string[], limit = 50) {
		const client = {
			request: async (_m: string, _p: string, options?: { qs?: Record<string, string> }) => ({
				markets: [],
				marketDetails: (options?.qs?.epics ?? '').split(',').map(detail),
			}),
		};
		const ctx = fakeExecute({
			params: { operation: 'search', searchTerm: '', epics: epics.join(','), limit, simple: true },
		});
		return executeMarket(client as unknown as CapitalClientLike, ctx, 0) as Promise<{ markets: unknown[] }>;
	}

	it('returns the looked-up markets in the simplified shape', async () => {
		const out = await lookup(['GOLD', 'SILVER']);
		expect(out).toEqual({ markets: [simplified('GOLD'), simplified('SILVER')] });
	});

	it('returns all of them for more than 50 EPICs', async () => {
		const epics = Array.from({ length: 51 }, (_, k) => `EPIC${k + 1}`);
		const out = await lookup(epics);
		expect(out.markets).toEqual(epics.map(simplified));
	});

	it('does not cut a list of EPICs that was asked for by name down to Limit', async () => {
		const out = await lookup(['A', 'B', 'C'], 2);
		expect(out.markets).toHaveLength(3);
	});
});
