import { CapitalAuthError } from '../../transport/errors';
import { CapitalClient } from '../../transport/client';
import { RateLimiter } from '../../transport/rateLimit';
import { MemoryStore } from './helpers';
import type { CapitalCredentials, HttpRequestSpec, HttpResponse } from '../../transport/types';

const creds: CapitalCredentials = {
	apiKey: 'KEY',
	identifier: 'me@example.com',
	password: 'pw',
	environment: 'demo',
};

const NINE_MINUTES = 540_000;
const ok = (body: unknown = {}): HttpResponse => ({ statusCode: 200, headers: {}, body });
const fail = (statusCode: number, errorCode: string): HttpResponse => ({
	statusCode,
	headers: {},
	body: { errorCode },
});

/**
 * A broker with real session behaviour: every login opens a new session (S1, S2, …) on
 * the default account, each session has its own active account, and tokens it does not
 * know get 401. `unavailable` lists accounts that cannot be selected.
 */
function fakeBroker(opts: { unavailable?: string[] } = {}) {
	const sessions = new Map<string, string>();
	const calls: string[] = [];
	const unavailable = new Set(opts.unavailable ?? []);
	let logins = 0;

	const fn = async (spec: HttpRequestSpec): Promise<HttpResponse> => {
		const path = spec.url.replace(/^.*\/api\/v1/, '');
		const cst = spec.headers.CST;
		if (spec.method === 'POST' && path === '/session') {
			logins += 1;
			const id = `S${logins}`;
			sessions.set(id, 'DEFAULT');
			calls.push('POST /session');
			return { statusCode: 200, headers: { CST: id, 'X-SECURITY-TOKEN': `${id}T` }, body: { currentAccountId: 'DEFAULT' } };
		}
		const active = cst ? sessions.get(cst) : undefined;
		calls.push(`${spec.method} ${path} ${cst}${active ? `@${active}` : ''}`);
		if (!active) return fail(401, 'error.invalid.session.token');
		if (spec.method === 'PUT' && path === '/session') {
			const wanted = (spec.body as { accountId: string }).accountId;
			if (unavailable.has(wanted)) return fail(400, 'error.invalid.accountId');
			if (wanted === active) return fail(400, 'error.not-different.accountId');
			sessions.set(cst, wanted);
			return ok({ dealingEnabled: true });
		}
		if (spec.method === 'GET' && path === '/session') return ok({ accountId: active });
		return ok({ sentOn: active });
	};

	return {
		fn,
		calls,
		unavailable,
		endSession: (cst: string) => sessions.delete(cst),
		logins: () => logins,
		/** Requests other than the session bookkeeping, as "METHOD path session@account". */
		sent: () => calls.filter((c) => !c.includes('/session')),
	};
}

function setup(opts: { unavailable?: string[] } = {}) {
	const api = fakeBroker(opts);
	const store = new MemoryStore();
	let now = 1_000_000;
	// The local limiter allows one login per second; give it a clock of its own that
	// always moves on, so tests with two logins do not depend on the wall clock.
	let limiterClock = 0;
	const rateLimiter = new RateLimiter(() => (limiterClock += 2_000));
	const client = new CapitalClient({ credentials: creds, requester: api.fn, store, rateLimiter, now: () => now });
	return {
		api,
		store,
		client,
		/** Lets the cached session grow old enough to be replaced by a new login. */
		expire: () => {
			now += NINE_MINUTES + 1;
		},
	};
}

async function failure(promise: Promise<unknown>): Promise<Error> {
	return promise.then(
		() => {
			throw new Error('expected the request to be rejected');
		},
		(error) => error as Error,
	);
}

describe('the account selected with switchAccount', () => {
	it('is stored with the session', async () => {
		const { client, store } = setup();

		await client.switchAccount('ACC2');

		expect(store.get()).toMatchObject({ cst: 'S1', accountId: 'ACC2', selectedAccountId: 'ACC2' });
	});

	it('is selected again after a new login, before the request is sent', async () => {
		const { client, api, store, expire } = setup();
		await client.switchAccount('ACC2');
		expire();
		api.calls.length = 0;

		const body = await client.request('POST', '/positions', { body: { epic: 'GOLD' } });

		expect(body).toEqual({ sentOn: 'ACC2' });
		expect(api.calls).toEqual([
			'POST /session',
			'PUT /session S2@DEFAULT',
			'GET /session S2@ACC2',
			'POST /positions S2@ACC2',
		]);
		expect(store.get()).toMatchObject({ cst: 'S2', accountId: 'ACC2', selectedAccountId: 'ACC2' });
	});

	it('is selected again for reads too', async () => {
		const { client, api, expire } = setup();
		await client.switchAccount('ACC2');
		expire();

		await client.request('GET', '/positions');

		expect(api.sent()).toEqual(['GET /positions S2@ACC2']);
	});

	it('is selected again after a forced login', async () => {
		const { client, api } = setup();
		await client.switchAccount('ACC2');

		const tokens = await client.ensureLoggedIn({ force: true });

		expect(tokens).toMatchObject({ cst: 'S2', accountId: 'ACC2', selectedAccountId: 'ACC2' });
		expect(api.logins()).toBe(2);
	});

	it('is selected again when the session ends while a request is on its way', async () => {
		const { client, api } = setup();
		await client.switchAccount('ACC2');
		api.endSession('S1');

		const body = await client.request('POST', '/positions', { body: {} });

		expect(body).toEqual({ sentOn: 'ACC2' });
		expect(api.sent()).toEqual(['POST /positions S1', 'POST /positions S2@ACC2']);
	});

	it('changes nothing for a client that never switched: a new login stays on the default account', async () => {
		const { client, api, store, expire } = setup();
		await client.request('GET', '/accounts');
		expire();
		api.calls.length = 0;

		await client.request('POST', '/positions', { body: {} });

		expect(api.calls).toEqual(['POST /session', 'POST /positions S2@DEFAULT']);
		expect(store.get()!.selectedAccountId).toBeUndefined();
	});
});

describe('when the selected account cannot be selected again', () => {
	async function expiredOnUnavailableAccount() {
		const ctx = setup();
		await ctx.client.switchAccount('ACC2');
		ctx.api.unavailable.add('ACC2');
		ctx.expire();
		ctx.api.calls.length = 0;
		return ctx;
	}

	it('the request is not sent on the default account', async () => {
		const { client, api } = await expiredOnUnavailableAccount();

		const error = await failure(client.request('POST', '/positions', { body: {} }));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(error.message).toContain('ACC2');
		expect(error.message).toContain('error.invalid.accountId');
		expect(error.message).toContain('was not sent');
		expect(api.sent()).toEqual([]);
	});

	it('later requests are not sent on the default account either, and do not log in again', async () => {
		const { client, api } = await expiredOnUnavailableAccount();
		await failure(client.request('POST', '/positions', { body: {} }));

		const error = await failure(client.request('POST', '/workingorders', { body: {} }));
		await failure(client.request('GET', '/positions'));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(api.sent()).toEqual([]);
		expect(api.logins()).toBe(2); // the first login of the test and one after the expiry
	});

	it('another account can still be selected, and requests go there', async () => {
		const { client, api, store } = await expiredOnUnavailableAccount();
		await failure(client.request('POST', '/positions', { body: {} }));

		await client.switchAccount('ACC3');
		const body = await client.request('POST', '/positions', { body: {} });

		expect(body).toEqual({ sentOn: 'ACC3' });
		expect(store.get()).toMatchObject({ accountId: 'ACC3', selectedAccountId: 'ACC3' });
		expect(api.logins()).toBe(2);
	});

	it('the default account can be selected although the session is already on it', async () => {
		const { client, api, store } = await expiredOnUnavailableAccount();
		await failure(client.request('POST', '/positions', { body: {} }));

		const result = await client.switchAccount('DEFAULT'); // the broker answers error.not-different.accountId
		const body = await client.request('POST', '/positions', { body: {} });

		expect(result).toEqual({ accountId: 'DEFAULT', alreadyActive: true });
		expect(body).toEqual({ sentOn: 'DEFAULT' });
		expect(store.get()).toMatchObject({ accountId: 'DEFAULT', selectedAccountId: 'DEFAULT' });
		expect(api.logins()).toBe(2);
	});
});

describe('a cached session that is not on the selected account', () => {
	it('is put on it before a request is sent, without a new login', async () => {
		const { client, api, store } = setup();
		await client.switchAccount('ACC2');
		store.set({ ...store.get()!, accountId: 'DEFAULT' }); // as left behind by a failed restore
		// The broker agrees: the session really is on the default account.
		await api.fn({ method: 'PUT', url: '/api/v1/session', headers: { CST: 'S1' }, body: { accountId: 'DEFAULT' } });
		api.calls.length = 0;

		const body = await client.request('POST', '/positions', { body: {} });

		expect(body).toEqual({ sentOn: 'ACC2' });
		expect(api.calls).toEqual([
			'PUT /session S1@DEFAULT',
			'GET /session S1@ACC2',
			'POST /positions S1@ACC2',
		]);
	});

	it('is replaced by a new login when it has ended meanwhile', async () => {
		const { client, api, store } = setup();
		await client.switchAccount('ACC2');
		store.set({ ...store.get()!, accountId: 'DEFAULT' });
		api.endSession('S1');

		const body = await client.request('POST', '/positions', { body: {} });

		expect(body).toEqual({ sentOn: 'ACC2' });
		expect(api.sent()).toEqual(['POST /positions S2@ACC2']);
		expect(api.logins()).toBe(2);
	});
});
