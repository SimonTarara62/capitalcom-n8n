import { executePosition } from '../../nodes/CapitalCom/actions/position';
import { FakeClient, fakeExecute } from './helpers';
import type { CapitalClientLike } from '../../nodes/CapitalCom/actions/session';

function run(params: Record<string, unknown>, responses: Record<string, unknown> = {}) {
	const client = new FakeClient(responses);
	const ctx = fakeExecute({ params });
	return { client, promise: executePosition(client as unknown as CapitalClientLike, ctx, 0) };
}

it('List → GET /positions, truncates to limit', async () => {
	const { client, promise } = run(
		{ operation: 'list', limit: 1 },
		{ 'GET /positions': { positions: [{ a: 1 }, { a: 2 }] } },
	);
	const out = (await promise) as { positions: unknown[] };
	expect(client.calls[0].args.slice(0, 2)).toEqual(['GET', '/positions']);
	expect(out.positions).toHaveLength(1);
});

it('List with Simplify off → returns the raw response byte-identical to before', async () => {
	const raw = {
		positions: [
			{
				position: {
					dealId: 'd1', direction: 'BUY', size: 1, level: 100, upl: 0, currency: 'USD',
					createdDateUTC: 't', leverage: 2, contractSize: 1,
				},
				market: { epic: 'GOLD', instrumentName: 'Gold', marketStatus: 'TRADEABLE', lotSize: 1 },
			},
		],
	};
	const { promise } = run({ operation: 'list', limit: 50, simple: false }, { 'GET /positions': raw });
	await expect(promise).resolves.toEqual(raw);
});

it('List with Simplify on → returns the mapped shape', async () => {
	const raw = {
		positions: [
			{
				position: {
					dealId: 'd1', direction: 'BUY', size: 1, level: 100, upl: 0, currency: 'USD',
					createdDateUTC: 't', leverage: 2, contractSize: 1,
				},
				market: { epic: 'GOLD', instrumentName: 'Gold', marketStatus: 'TRADEABLE', lotSize: 1 },
			},
		],
	};
	const { promise } = run({ operation: 'list', limit: 50, simple: true }, { 'GET /positions': raw });
	await expect(promise).resolves.toEqual({
		positions: [
			{
				dealId: 'd1', direction: 'BUY', size: 1, level: 100, upl: 0, currency: 'USD',
				createdDateUTC: 't', epic: 'GOLD', instrumentName: 'Gold', marketStatus: 'TRADEABLE',
			},
		],
	});
});

it('Get → GET /positions/{dealId}', async () => {
	const { client, promise } = run({ operation: 'get', dealId: 'D1' });
	await promise;
	expect(client.calls[0].args.slice(0, 2)).toEqual(['GET', '/positions/D1']);
});

it('Preview → returns the request body, sends nothing', async () => {
	const { client, promise } = run({
		operation: 'preview',
		epic: 'GOLD',
		direction: 'BUY',
		size: 1,
		stopsLimits: {},
	});
	const out = (await promise) as { preview: boolean; request: Record<string, unknown> };
	expect(out.preview).toBe(true);
	expect(out.request).toEqual({ epic: 'GOLD', direction: 'BUY', size: 1 });
	expect(client.calls).toHaveLength(0);
});

it('Open → POST /positions with built body', async () => {
	const { client, promise } = run(
		{ operation: 'open', epic: 'GOLD', direction: 'BUY', size: 1, stopsLimits: {}, dryRun: false, waitForConfirmation: false },
		{ 'POST /positions': { dealReference: 'R1' } },
	);
	const out = (await promise) as { dealReference: string };
	expect(client.calls[0].args).toEqual(['POST', '/positions', { body: { epic: 'GOLD', direction: 'BUY', size: 1 } }]);
	expect(out.dealReference).toBe('R1');
});

it('Open with Dry Run → returns request, sends nothing', async () => {
	const { client, promise } = run({
		operation: 'open', epic: 'GOLD', direction: 'BUY', size: 1, stopsLimits: {}, dryRun: true,
	});
	const out = (await promise) as { dryRun: boolean };
	expect(out.dryRun).toBe(true);
	expect(client.calls).toHaveLength(0);
});

it('Open → max-size guard blocks before sending', async () => {
	const { client, promise } = run({
		operation: 'open', epic: 'GOLD', direction: 'BUY', size: 10, stopsLimits: {}, dryRun: false, maxSize: 5,
	});
	await expect(promise).rejects.toThrow(/above the max size guard/i);
	expect(client.calls).toHaveLength(0);
});

it('Amend → PUT /positions/{dealId} with stops/limits only', async () => {
	const { client, promise } = run({
		operation: 'amend', dealId: 'D1', stopsLimits: { stopLevel: 1850 },
	});
	await promise;
	expect(client.calls[0].args).toEqual(['PUT', '/positions/D1', { body: { stopLevel: 1850 } }]);
});

it('Close → DELETE /positions/{dealId}', async () => {
	const { client, promise } = run({ operation: 'close', dealId: 'D1' });
	await promise;
	expect(client.calls[0].args.slice(0, 2)).toEqual(['DELETE', '/positions/D1']);
});

it('Open with waitForConfirmation → attaches confirmation to result', async () => {
	const { promise } = run(
		{ operation: 'open', epic: 'GOLD', direction: 'BUY', size: 1, stopsLimits: {}, dryRun: false, waitForConfirmation: true },
		{
			'POST /positions': { dealReference: 'R1' },
			'GET /confirms/R1': { dealStatus: 'ACCEPTED' },
		},
	);
	const out = (await promise) as { confirmation: { dealStatus: string; status: string } };
	expect(out.confirmation.status).toBe('ACCEPTED');
});

it('Open with Dry Run defaulted ON (param omitted) sends nothing', async () => {
	const { client, promise } = run({
		operation: 'open', epic: 'GOLD', direction: 'BUY', size: 1, stopsLimits: {},
		// dryRun intentionally omitted → should default ON
	});
	const out = (await promise) as { dryRun?: boolean };
	expect(out.dryRun).toBe(true);
	expect(client.calls).toHaveLength(0);
});

it('Open: a failure while waiting for the confirmation does not hide that the request was sent', async () => {
	const client = {
		request: async (method: string) => {
			if (method === 'POST') return { dealReference: 'R1' };
			throw new Error("HTTP 429: error.too-many.requests. The broker's rate limit was reached. Wait before sending the request again.");
		},
	};
	const ctx = fakeExecute({
		params: { operation: 'open', epic: 'GOLD', direction: 'BUY', size: 1, stopsLimits: {}, dryRun: false, waitForConfirmation: true },
	});

	const out = (await executePosition(client as unknown as CapitalClientLike, ctx, 0)) as {
		dealReference: string;
		confirmation: { status: string; message: string };
	};

	expect(out.dealReference).toBe('R1');
	expect(out.confirmation.status).toBe('UNKNOWN');
	expect(out.confirmation.message).toContain('R1');
	expect(out.confirmation.message).toContain('error.too-many.requests');
	expect(out.confirmation.message).toContain('may already have been processed');
	expect(out.confirmation.message).toMatch(/check your positions and orders before/i);
});
