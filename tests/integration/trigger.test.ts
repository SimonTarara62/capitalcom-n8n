// Test-only: see harness.ts — integration tests are never packaged.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { readFileSync } from 'node:fs';
import { sleep } from 'n8n-workflow';
import { CapitalComTrigger, PING_INTERVAL_MS } from '../../nodes/CapitalComTrigger/CapitalComTrigger.node';
import type { HttpMethod, SessionTokens } from '../../transport';
import { describeIfCreds, loadDemoCreds, makeDemoClient, SESSION_FILE } from './harness';
import { fetchRequester } from './realRequester';

interface StreamMessage {
	destination?: string;
	status?: string;
}

/**
 * The trigger node itself, run against the demo stream for a little more than one ping
 * interval: it has to deliver quotes, and the server has to answer its ping.
 */
describeIfCreds('integration: the trigger node on the demo stream', () => {
	it(
		'streams quotes and gets an answer to its 60-second ping, without a reconnect',
		async () => {
			const creds = loadDemoCreds()!;
			expect(creds.environment).toBe('demo');

			// A market that trades around the clock, and the session the other suites share,
			// so this test costs no login of its own.
			const client = makeDemoClient()!;
			const found = (await client.request('GET', '/markets', { qs: { searchTerm: 'bitcoin' } })) as {
				markets?: Array<{ epic: string; marketStatus?: string }>;
			};
			const epic = (found.markets ?? []).find((m) => m.marketStatus === 'TRADEABLE')!.epic;
			const session = JSON.parse(readFileSync(SESSION_FILE, 'utf8')) as SessionTokens;
			const staticData: Record<string, unknown> = {
				[`capitalcom:demo:${creds.identifier}`]: session,
			};

			const messages: StreamMessage[] = [];
			const warnings: string[] = [];
			const params: Record<string, unknown> = { stream: 'prices', epics: epic, emitAllMessages: true };
			const ctx = {
				getNodeParameter: (name: string, fallback?: unknown) => (name in params ? params[name] : fallback),
				getCredentials: async () => ({ ...creds }),
				getWorkflowStaticData: () => staticData,
				helpers: {
					httpRequest: async (opts: {
						method: HttpMethod;
						url: string;
						headers: Record<string, string>;
						body?: unknown;
						qs?: Record<string, unknown>;
					}) => fetchRequester(opts),
					returnJsonArray: (items: StreamMessage[]) => items,
				},
				emit: (data: StreamMessage[][]) => {
					messages.push(...data.flat());
				},
				logger: {
					warn: (message: string) => warnings.push(message),
					error: (message: string) => warnings.push(message),
					info: () => undefined,
					debug: () => undefined,
				},
			};

			const response = await (
				CapitalComTrigger.prototype.trigger as (this: unknown) => Promise<{
					closeFunction?: () => Promise<void>;
				}>
			).call(ctx);

			try {
				const pingAnswered = () => messages.some((m) => m.destination === 'ping' && m.status === 'OK');
				const deadline = Date.now() + PING_INTERVAL_MS + 20_000;
				while (!pingAnswered() && Date.now() < deadline) await sleep(1_000);

				expect(messages.some((m) => m.destination === 'marketData.subscribe' && m.status === 'OK')).toBe(true);
				expect(messages.some((m) => m.destination === 'quote')).toBe(true);
				expect(pingAnswered()).toBe(true);
				expect(warnings).toEqual([]); // no close, no reconnect, no dropped frame
			} finally {
				await response.closeFunction?.();
			}
		},
		PING_INTERVAL_MS + 40_000,
	);
});
