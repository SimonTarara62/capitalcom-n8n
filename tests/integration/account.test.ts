// Test-only: see harness.ts — integration tests are never packaged.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { readFileSync, writeFileSync } from 'node:fs';
import { sleep } from 'n8n-workflow';
import { apiBaseUrl, type CapitalClient, type SessionTokens } from '../../transport';
import { describeIfCreds, loadDemoCreds, makeDemoClient, SESSION_FILE } from './harness';

const cachedSession = (): SessionTokens => JSON.parse(readFileSync(SESSION_FILE, 'utf8')) as SessionTokens;

describeIfCreds('integration: the selected account survives a new login (demo)', () => {
	let client: CapitalClient;
	let original: string;
	let other: string | undefined;

	const activeAccount = async (): Promise<string | undefined> =>
		((await client.request('GET', '/session')) as { accountId?: string }).accountId;

	beforeAll(async () => {
		expect(apiBaseUrl(loadDemoCreds()!.environment)).toContain('demo-api');
		client = makeDemoClient()!;
		original = (await activeAccount())!;
		const accounts = (await client.request('GET', '/accounts')) as {
			accounts?: Array<{ accountId: string }>;
		};
		other = (accounts.accounts ?? []).map((a) => a.accountId).find((id) => id !== original);
	});

	afterAll(async () => {
		// Leave the session, and the remembered choice, where the other suites expect them.
		await client.switchAccount(original);
		expect(await activeAccount()).toBe(original);
	});

	it('selecting the account that is already active is not a failure', async () => {
		const result = await client.switchAccount(original);
		expect(result).toEqual({ accountId: original, alreadyActive: true });
		expect(cachedSession().selectedAccountId).toBe(original);
	});

	it('a new login goes back to the selected account before the next request', async () => {
		// With a single demo account there is nothing to switch to; the unit suite covers it.
		if (!other) return;
		await client.switchAccount(other);
		expect(await activeAccount()).toBe(other);

		// The client allows itself one login per second, and this suite may have logged in
		// a moment ago.
		await sleep(1_100);
		// Tokens the broker does not know, as after a session that ended on its side.
		writeFileSync(SESSION_FILE, JSON.stringify({ ...cachedSession(), cst: 'ended', xSecurityToken: 'ended' }), {
			mode: 0o600,
		});

		// The new session starts on the default account; the answer must be from `other`.
		expect(await activeAccount()).toBe(other);
		expect(cachedSession()).toMatchObject({ accountId: other, selectedAccountId: other });
		expect(cachedSession().cst).not.toBe('ended');
	});
});
