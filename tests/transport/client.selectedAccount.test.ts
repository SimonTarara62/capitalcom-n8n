import { CapitalAccountError, CapitalAuthError } from '../../transport/errors';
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
	/** When set, the next PUT /session is applied by the broker but answered with this. */
	let lostAnswer: HttpResponse | undefined;
	let failedAnswer: HttpResponse | undefined;
	let dropAnswer = false;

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
			if (failedAnswer) {
				const answer = failedAnswer;
				failedAnswer = undefined;
				return answer;
			}
			if (unavailable.has(wanted)) return fail(400, 'error.invalid.accountId');
			if (wanted === active) return fail(400, 'error.not-different.accountId');
			sessions.set(cst, wanted);
			if (dropAnswer) {
				dropAnswer = false;
				throw new Error('socket hang up');
			}
			if (lostAnswer) {
				const answer = lostAnswer;
				lostAnswer = undefined;
				return answer;
			}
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
		loseNextSwitchAnswer: (answer: HttpResponse) => {
			lostAnswer = answer;
		},
		/** The next PUT /session is not applied and answered with this. */
		failNextSwitch: (answer: HttpResponse) => {
			failedAnswer = answer;
		},
		/** The next PUT /session is applied, but the connection drops before the answer. */
		dropNextSwitchAnswer: () => {
			dropAnswer = true;
		},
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
		expect(error.message).toContain('Nothing was sent on another account');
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

describe('switchAccount and other requests at the same time', () => {
	it('a request that arrives during the switch waits and goes out on the new account', async () => {
		const { client, api, expire } = setup();
		await client.switchAccount('ACC2');
		expire(); // the switch below has to log in first: the new session starts on DEFAULT
		api.calls.length = 0;

		const [, body] = await Promise.all([
			client.switchAccount('ACC3'),
			client.request('POST', '/positions', { body: {} }),
		]);

		expect(body).toEqual({ sentOn: 'ACC3' });
		expect(api.sent()).toEqual(['POST /positions S2@ACC3']);
	});

	it('a request that arrives during a switch that fails goes out on the account that is still selected', async () => {
		const { client, api, expire } = setup({ unavailable: ['ACC3'] });
		await client.switchAccount('ACC2');
		expire();
		api.calls.length = 0;

		const results = await Promise.allSettled([
			client.switchAccount('ACC3'),
			client.request('POST', '/positions', { body: {} }),
		]);

		expect(results[0].status).toBe('rejected');
		// The refused switch is the switch's failure, not the order's.
		expect(results[1]).toEqual({ status: 'fulfilled', value: { sentOn: 'ACC2' } });
		expect(api.sent()).toEqual(['POST /positions S2@ACC2']);
	});

	it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
		'a refused switch that starts %i microtasks after another one ended does not fail the request behind it',
		async (gap) => {
			const { client, store } = setup({ unavailable: ['ACC3'] });
			const first = client.switchAccount('ACC2');
			while (store.get()?.selectedAccountId !== 'ACC2') await Promise.resolve();
			for (let i = 0; i < gap; i++) await Promise.resolve();

			const refused = client.switchAccount('ACC3').catch((error: Error) => error);
			for (let i = 0; i < 4; i++) await Promise.resolve(); // the request arrives a little later
			const order = await client.request('POST', '/positions', { body: {} }).catch((error: Error) => error);
			await first;

			expect(await refused).toBeInstanceOf(Error);
			expect(order).toEqual({ sentOn: 'ACC2' });
		},
	);

	it('a read that does not depend on the account never lends its login to an order', async () => {
		const { client, api, expire } = setup();
		await client.switchAccount('ACC2');
		expire();
		api.calls.length = 0;

		await Promise.all([
			client.request('GET', '/accounts', { anyAccount: true }),
			client.request('POST', '/positions', { body: {} }),
		]);

		expect(api.sent()).toContain('POST /positions S2@ACC2');
		expect(api.sent().filter((call) => call.startsWith('POST /positions'))).toHaveLength(1);
	});
});

describe('switchAccount when things go wrong', () => {
	it('logs in once and switches when the cached session has ended at the broker', async () => {
		const { client, api, store } = setup();
		await client.request('GET', '/accounts');
		api.endSession('S1');

		await client.switchAccount('ACC2');

		expect(api.logins()).toBe(2);
		expect(store.get()).toMatchObject({ cst: 'S2', accountId: 'ACC2', selectedAccountId: 'ACC2' });
	});

	it('does not trust the cached account after an answer that leaves the outcome open', async () => {
		const { client, api, store } = setup();
		await client.switchAccount('ACC2');
		api.loseNextSwitchAnswer(fail(500, 'error.internal')); // the broker did switch to ACC3

		await failure(client.switchAccount('ACC3'));
		expect(store.get()).toMatchObject({ selectedAccountId: 'ACC2' });
		expect(store.get()!.accountId).toBeUndefined();
		api.calls.length = 0;

		const body = await client.request('POST', '/positions', { body: {} });

		// Back on the account that is still the selected one, confirmed before sending.
		expect(body).toEqual({ sentOn: 'ACC2' });
		expect(api.calls).toEqual(['PUT /session S1@ACC3', 'GET /session S1@ACC2', 'POST /positions S1@ACC2']);
	});

	it('does not trust the cached account when no answer arrives at all', async () => {
		const { client, api, store } = setup();
		await client.switchAccount('ACC2');
		api.dropNextSwitchAnswer(); // the broker did switch to ACC3

		const error = await failure(client.switchAccount('ACC3'));

		expect(error.message).toBe('socket hang up');
		expect(store.get()!.accountId).toBeUndefined();
		expect(await client.request('POST', '/positions', { body: {} })).toEqual({ sentOn: 'ACC2' });
	});

	it('reports a rate-limited switch as a rate limit', async () => {
		const { client, api } = setup();
		await client.request('GET', '/accounts');
		api.failNextSwitch(fail(429, 'error.too-many.requests'));

		const error = await failure(client.switchAccount('ACC2'));

		expect(error.message).toContain("broker's rate limit");
	});

	it('keeps the selection when the broker refuses the other account', async () => {
		const { client, store } = setup({ unavailable: ['ACC3'] });
		await client.switchAccount('ACC2');

		const error = await failure(client.switchAccount('ACC3'));

		expect(error.message).toContain('error.invalid.accountId');
		expect(store.get()).toMatchObject({ accountId: 'ACC2', selectedAccountId: 'ACC2' });
	});
});

describe('a session whose account is not known', () => {
	it('is read back from the broker before a request is sent', async () => {
		const { client, api, store } = setup();
		await client.switchAccount('ACC2');
		store.set({ ...store.get()!, accountId: undefined });
		api.calls.length = 0;

		const body = await client.request('POST', '/positions', { body: {} });

		expect(body).toEqual({ sentOn: 'ACC2' });
		// The broker refuses the switch as "not different"; the read-back decides.
		expect(api.calls).toEqual(['PUT /session S1@ACC2', 'GET /session S1@ACC2', 'POST /positions S1@ACC2']);
	});
});

describe('ensureLoggedIn({ replacing })', () => {
	it('logs in again while the cached session is the one that was revoked', async () => {
		const { client, api } = setup();
		await client.request('GET', '/accounts');

		const tokens = await client.ensureLoggedIn({ replacing: 'S1' });

		expect(tokens.cst).toBe('S2');
		expect(api.logins()).toBe(2);
	});

	it('takes the cached session when it is already a newer one', async () => {
		const { client, api } = setup();
		await client.request('GET', '/accounts');
		await client.ensureLoggedIn({ replacing: 'S1' });

		const tokens = await client.ensureLoggedIn({ replacing: 'S1' });

		expect(tokens.cst).toBe('S2');
		expect(api.logins()).toBe(2);
	});

	it('does not log in again on every attempt when the selected account cannot be restored', async () => {
		const { client, api } = setup();
		await client.switchAccount('ACC2');
		api.unavailable.add('ACC2');

		const first = await failure(client.ensureLoggedIn({ replacing: 'S1' }));
		await failure(client.ensureLoggedIn({ replacing: 'S1' }));
		await failure(client.ensureLoggedIn({ replacing: 'S1' }));

		expect(first).toBeInstanceOf(CapitalAccountError);
		expect(api.logins()).toBe(2);
	});

	it('with accountOptional, returns the new session although the selected account cannot be restored', async () => {
		const { client, api, store } = setup();
		await client.switchAccount('ACC2');
		api.unavailable.add('ACC2');

		const tokens = await client.ensureLoggedIn({ replacing: 'S1', accountOptional: true });
		const again = await client.ensureLoggedIn({ replacing: 'S1', accountOptional: true });

		expect(tokens.cst).toBe('S2');
		expect(again.cst).toBe('S2');
		expect(api.logins()).toBe(2);
		// The selection is still there, and still stops requests that depend on the account.
		expect(store.get()!.selectedAccountId).toBe('ACC2');
		await expect(client.request('POST', '/positions', { body: {} })).rejects.toBeInstanceOf(CapitalAccountError);
	});

	it('with accountOptional, still fails when the login itself fails', async () => {
		const { client, store } = setup();
		await client.switchAccount('ACC2');
		const young = store.get()!;
		const limited = new CapitalClient({
			credentials: creds,
			requester: async () => fail(429, 'error.too-many.requests'),
			store,
			now: () => young.lastUsedAt,
		});

		// The cached session is young, but it is the revoked one: it must not be handed back.
		await expect(limited.ensureLoggedIn({ replacing: 'S1', accountOptional: true })).rejects.toThrow(
			/rate limit/,
		);
	});

	it('with accountOptional, does not settle for the default account when the outcome is merely open', async () => {
		const { client, api } = setup();
		await client.switchAccount('ACC2');
		api.failNextSwitch(fail(503, 'error.unavailable')); // not a refusal: it may work next time

		await failure(client.ensureLoggedIn({ replacing: 'S1', accountOptional: true }));
		const tokens = await client.ensureLoggedIn({ replacing: 'S1', accountOptional: true });

		expect(tokens).toMatchObject({ cst: 'S2', accountId: 'ACC2' });
		expect(api.logins()).toBe(2); // the second attempt needed no login
	});
});

describe('a read that does not depend on the account', () => {
	it('is the only kind of request that may skip the selected account', async () => {
		const { client, api } = setup();

		await failure(client.request('POST', '/positions', { body: {}, anyAccount: true }));

		expect(api.calls).toEqual([]);
	});

	it('logs in without the account when its session has ended', async () => {
		const { client, api } = setup();
		await client.switchAccount('ACC2');
		api.unavailable.add('ACC2');
		api.endSession('S1');

		const body = await client.request('GET', '/accounts', { anyAccount: true });

		expect(body).toEqual({ sentOn: 'DEFAULT' });
	});

	it('is answered although the selected account cannot be restored', async () => {
		const { client, api, expire } = setup();
		await client.switchAccount('ACC2');
		api.unavailable.add('ACC2');
		expire();

		const body = await client.request('GET', '/accounts', { anyAccount: true });

		expect(body).toEqual({ sentOn: 'DEFAULT' });
	});
});

describe('login()', () => {
	it('returns a session on the selected account even when called during a login without the account', async () => {
		const { client, expire } = setup();
		await client.switchAccount('ACC2');
		expire();

		const [, tokens] = await Promise.all([
			client.request('GET', '/accounts', { anyAccount: true }),
			client.login(),
		]);

		expect(tokens).toMatchObject({ accountId: 'ACC2', selectedAccountId: 'ACC2' });
	});
});
