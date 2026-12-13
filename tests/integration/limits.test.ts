// Test-only: see harness.ts — integration tests are never packaged.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { readFileSync, writeFileSync } from 'node:fs';
import { apiBaseUrl, type CapitalClient, type SessionTokens } from '../../transport';
import { executeMarket } from '../../nodes/CapitalCom/actions/market';
import { fakeExecute } from '../nodes/helpers';
import { describeIfCreds, loadDemoCreds, makeDemoClient, SESSION_FILE } from './harness';

describeIfCreds('integration: limits of the Open API on demo', () => {
	let client: CapitalClient;
	let epics: string[];

	beforeAll(async () => {
		// Demo only, whatever the environment variables say.
		expect(loadDemoCreds()!.environment).toBe('demo');
		expect(apiBaseUrl(loadDemoCreds()!.environment)).toContain('demo-api');

		client = makeDemoClient()!;
		// The demo API has no full market list, so collect EPICs from a few searches.
		const seen = new Set<string>();
		for (const searchTerm of ['usd', 'eur', 'gbp', 'jpy', 'oil', 'index', 'coin', 'inc', 'aud', 'cad', 'chf', 'silver', 'gas', 'bank', 'tech']) {
			if (seen.size >= 51) break;
			const found = (await client.request('GET', '/markets', { qs: { searchTerm } })) as {
				markets?: Array<{ epic: string }>;
			};
			for (const market of found.markets ?? []) seen.add(market.epic);
		}
		epics = [...seen].slice(0, 51);
		expect(epics).toHaveLength(51);
	});

	it('the broker refuses 51 EPICs in one request', async () => {
		await expect(
			client.request('GET', '/markets', { qs: { epics: epics.join(',') } }),
		).rejects.toMatchObject({ statusCode: 400, message: 'error.too-many.epics' });
	});

	it('Market → Search by 51 EPICs answers for all of them', async () => {
		const ctx = fakeExecute({
			params: { operation: 'search', searchTerm: '', epics: epics.join(','), limit: 50, simple: false },
		});
		const out = (await executeMarket(client, ctx, 0)) as {
			marketDetails?: Array<{ instrument: { epic: string } }>;
		};
		expect((out.marketDetails ?? []).map((d) => d.instrument.epic).sort()).toEqual([...epics].sort());
	});

	it('Market → Search by 51 EPICs with Simplify on returns all of them, simplified', async () => {
		const ctx = fakeExecute({
			params: { operation: 'search', searchTerm: '', epics: epics.join(','), limit: 50, simple: true },
		});
		const out = (await executeMarket(client, ctx, 0)) as {
			markets: Array<{ epic?: string; instrumentName?: string; marketStatus?: string }>;
		};
		expect(out.markets.map((m) => m.epic).sort()).toEqual([...epics].sort());
		expect(out.markets[0].instrumentName).toBeTruthy();
		expect(out.markets[0].marketStatus).toBeTruthy();
	});

	it('Market → Get Sentiment for 51 market IDs answers without error.too-many.epics', async () => {
		const ctx = fakeExecute({ params: { operation: 'getSentiment', marketIds: epics.join(',') } });
		const out = (await executeMarket(client, ctx, 0)) as { clientSentiments?: unknown[] };
		expect(Array.isArray(out.clientSentiments)).toBe(true);
		expect(out.clientSentiments!.length).toBeGreaterThan(0);
	});

	it('a request that is not a GET survives an ended session: one new login, same account', async () => {
		const before = JSON.parse(readFileSync(SESSION_FILE, 'utf8')) as SessionTokens;
		expect(before.accountId).toBeTruthy();
		// Tokens the broker does not know, as after a session that ended on its side.
		writeFileSync(SESSION_FILE, JSON.stringify({ ...before, cst: 'ended', xSecurityToken: 'ended' }), {
			mode: 0o600,
		});

		const created = (await client.request('POST', '/watchlists', {
			body: { name: `n8n-it-${Date.now()}`, epics: [epics[0]] },
		})) as { watchlistId?: string };
		expect(created.watchlistId).toBeTruthy();
		await client.request('DELETE', `/watchlists/${created.watchlistId}`);

		const after = JSON.parse(readFileSync(SESSION_FILE, 'utf8')) as SessionTokens;
		expect(after.cst).not.toBe('ended');
		expect(after.accountId).toBe(before.accountId);
		const session = (await client.request('GET', '/session')) as { accountId?: string };
		expect(session.accountId).toBe(before.accountId);
	});
});
