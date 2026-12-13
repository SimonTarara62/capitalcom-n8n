import { CapitalAuthError, CapitalRateLimitError } from '../../transport/errors';
import { CapitalClient } from '../../transport/client';
import { MemoryStore, loginResponse } from './helpers';
import type { CapitalCredentials, HttpRequestSpec, HttpResponse } from '../../transport/types';

const creds: CapitalCredentials = {
	apiKey: 'KEY',
	identifier: 'me@example.com',
	password: 'pw',
	environment: 'demo',
};

const expired: HttpResponse = {
	statusCode: 401,
	headers: {},
	body: { errorCode: 'error.invalid.session.token' },
};
const ok = (body: unknown = { ok: true }): HttpResponse => ({ statusCode: 200, headers: {}, body });

type Handler = (spec: HttpRequestSpec, path: string) => HttpResponse | Promise<HttpResponse>;

/**
 * A broker stand-in that answers by request, not by queue position, so tests with
 * concurrent requests do not depend on the order in which they happen to be sent.
 */
function broker(handler: Handler) {
	const calls: Array<{ method: string; path: string; cst?: string; body?: unknown }> = [];
	const fn = async (spec: HttpRequestSpec): Promise<HttpResponse> => {
		const path = spec.url.replace(/^.*\/api\/v1/, '');
		calls.push({ method: spec.method, path, cst: spec.headers.CST, body: spec.body });
		return handler(spec, path);
	};
	const count = (method: string, path: string) =>
		calls.filter((c) => c.method === method && c.path === path).length;
	return { fn, calls, count };
}

/** Rejects stale tokens; a login hands out NEW tokens on `defaultAccount`. */
function expiringBroker(opts: {
	defaultAccount?: string;
	onSwitch?: (accountId: string) => HttpResponse;
	activeAfterSwitch?: string;
	login?: () => HttpResponse | Promise<HttpResponse>;
} = {}) {
	let active = opts.defaultAccount ?? 'ACC1';
	return broker((spec, path) => {
		if (spec.method === 'POST' && path === '/session') {
			return opts.login ? opts.login() : loginResponse('NEW', 'NEWT', active);
		}
		if (spec.headers.CST !== 'NEW') return expired;
		if (spec.method === 'PUT' && path === '/session') {
			const wanted = (spec.body as { accountId: string }).accountId;
			if (opts.onSwitch) return opts.onSwitch(wanted);
			active = opts.activeAfterSwitch ?? wanted;
			return ok({});
		}
		if (spec.method === 'GET' && path === '/session') return ok({ accountId: active });
		return ok({ dealReference: 'REF' });
	});
}

function clientOn(accountId: string | undefined, requester: ReturnType<typeof broker>) {
	const store = new MemoryStore();
	store.set({ cst: 'OLD', xSecurityToken: 'OLDT', lastUsedAt: 1000, accountId });
	const client = new CapitalClient({ credentials: creds, requester: requester.fn, store, now: () => 1000 });
	return { client, store };
}

async function failure(promise: Promise<unknown>): Promise<Error> {
	return promise.then(
		() => {
			throw new Error('expected the request to be rejected');
		},
		(error) => error as Error,
	);
}

describe('401 on a request that is not a GET', () => {
	it('logs in again once and retries when the new session is on the same account', async () => {
		const api = expiringBroker({ defaultAccount: 'ACC1' });
		const { client } = clientOn('ACC1', api);

		const body = await client.request('POST', '/positions', { body: { epic: 'GOLD' } });

		expect(body).toEqual({ dealReference: 'REF' });
		expect(api.calls.map((c) => `${c.method} ${c.path} ${c.cst ?? '-'}`)).toEqual([
			'POST /positions OLD',
			'POST /session -',
			'POST /positions NEW',
		]);
	});

	it('selects the previous account again and confirms it before the retry', async () => {
		const api = expiringBroker({ defaultAccount: 'DEFAULT' });
		const { client, store } = clientOn('ACC2', api);

		await client.request('POST', '/positions', { body: { epic: 'GOLD' } });

		expect(api.calls.map((c) => `${c.method} ${c.path} ${c.cst ?? '-'}`)).toEqual([
			'POST /positions OLD',
			'POST /session -',
			'PUT /session NEW',
			'GET /session NEW',
			'POST /positions NEW',
		]);
		expect(api.calls[2].body).toEqual({ accountId: 'ACC2' });
		expect(store.get()).toMatchObject({ cst: 'NEW', accountId: 'ACC2' });
	});

	it('does not retry when the previous account cannot be selected again', async () => {
		const api = expiringBroker({
			defaultAccount: 'DEFAULT',
			onSwitch: () => ({ statusCode: 400, headers: {}, body: { errorCode: 'error.invalid.accountId' } }),
		});
		const { client } = clientOn('ACC2', api);

		const error = await failure(client.request('POST', '/positions', { body: {} }));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(error.message).toContain('ACC2');
		expect(error.message).toContain('error.invalid.accountId');
		expect(error.message).toContain('Nothing was sent on another account');
		expect(api.count('POST', '/positions')).toBe(1);
	});

	it('does not retry when the broker reports another account as active after the switch', async () => {
		const api = expiringBroker({ defaultAccount: 'DEFAULT', activeAfterSwitch: 'DEFAULT' });
		const { client, store } = clientOn('ACC2', api);

		const error = await failure(client.request('DELETE', '/positions/DEAL1'));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(error.message).toContain('DEFAULT');
		expect(error.message).toContain('ACC2');
		expect(error.message).toContain('Nothing was sent on another account');
		expect(api.count('DELETE', '/positions/DEAL1')).toBe(1);
		// The cache says where the session really is, never where it was meant to be.
		expect(store.get()).toMatchObject({ cst: 'NEW', accountId: 'DEFAULT' });
	});

	it('does not retry when the account the request was sent on is not known', async () => {
		const api = expiringBroker({ defaultAccount: 'DEFAULT' });
		const { client } = clientOn(undefined, api);

		const error = await failure(client.request('POST', '/workingorders', { body: {} }));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(error.message).toContain('not known');
		expect(error.message).toContain('was not sent again');
		expect(api.count('POST', '/workingorders')).toBe(1);
	});

	it('logs in only once when the retry is rejected too', async () => {
		const api = broker((spec, path) => {
			if (spec.method === 'POST' && path === '/session') return loginResponse('NEW', 'NEWT', 'ACC1');
			return expired;
		});
		const { client } = clientOn('ACC1', api);

		const error = await failure(client.request('POST', '/positions', { body: {} }));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(error.message).toBe('Authentication failed: 401 (error.invalid.session.token)');
		expect(api.count('POST', '/session')).toBe(1);
		expect(api.count('POST', '/positions')).toBe(2);
	});

	it('does not log in again on 403', async () => {
		const api = broker(() => ({ statusCode: 403, headers: {}, body: { errorCode: 'error.forbidden' } }));
		const { client } = clientOn('ACC1', api);

		const error = await failure(client.request('POST', '/positions', { body: {} }));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(api.calls).toHaveLength(1);
	});

	it('keeps PUT /session itself out of the retry', async () => {
		const api = expiringBroker({ defaultAccount: 'ACC1' });
		const { client } = clientOn('ACC1', api);

		const error = await failure(client.request('PUT', '/session', { body: { accountId: 'ACC2' } }));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(api.calls).toHaveLength(1);
	});

	it('reports a rate-limited re-login as a rate limit and does not send the request again', async () => {
		const api = expiringBroker({
			login: () => ({ statusCode: 429, headers: {}, body: { errorCode: 'error.too-many.requests' } }),
		});
		const { client } = clientOn('ACC1', api);

		const error = await failure(client.request('POST', '/positions', { body: {} }));

		expect(error).toBeInstanceOf(CapitalRateLimitError);
		expect(api.count('POST', '/positions')).toBe(1);
	});
});

describe('401 on a GET', () => {
	it('selects the previous account again before the retry, so the answer is from the same account', async () => {
		const api = expiringBroker({ defaultAccount: 'DEFAULT' });
		const { client } = clientOn('ACC2', api);

		await client.request('GET', '/positions');

		expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
			'GET /positions',
			'POST /session',
			'PUT /session',
			'GET /session',
			'GET /positions',
		]);
	});

	it('does not retry on another account', async () => {
		const api = expiringBroker({ defaultAccount: 'DEFAULT', activeAfterSwitch: 'DEFAULT' });
		const { client } = clientOn('ACC2', api);

		const error = await failure(client.request('GET', '/positions'));

		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(api.count('GET', '/positions')).toBe(1);
	});
});

describe('concurrent requests', () => {
	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((r) => {
			resolve = r;
		});
		return { promise, resolve };
	}
	/** Lets every pending promise callback run (the fake broker answers without I/O). */
	const tick = async () => {
		for (let i = 0; i < 50; i++) await Promise.resolve();
	};

	it('share one new session when they fail together', async () => {
		const api = expiringBroker({ defaultAccount: 'ACC1' });
		const { client } = clientOn('ACC1', api);

		const results = await Promise.all([
			client.request('POST', '/positions', { body: { n: 1 } }),
			client.request('POST', '/workingorders', { body: { n: 2 } }),
			client.request('GET', '/accounts'),
		]);

		expect(results).toHaveLength(3);
		expect(api.count('POST', '/session')).toBe(1);
		expect(api.calls.filter((c) => c.cst === 'NEW')).toHaveLength(3);
	});

	it('share one new session when one of them fails after the login has finished', async () => {
		const late = deferred<HttpResponse>();
		const api = broker((spec, path) => {
			if (spec.method === 'POST' && path === '/session') return loginResponse('NEW', 'NEWT', 'ACC1');
			if (spec.headers.CST === 'NEW') return ok();
			return path === '/workingorders' ? late.promise : expired;
		});
		const { client } = clientOn('ACC1', api);

		const slow = client.request('POST', '/workingorders', { body: {} });
		await client.request('POST', '/positions', { body: {} }); // fails, logs in, retries
		late.resolve(expired); // the old session's answer arrives only now
		await slow;

		expect(api.count('POST', '/session')).toBe(1);
		expect(api.count('POST', '/workingorders')).toBe(2);
	});

	it('wait while a login is in flight, until the session is back on its account', async () => {
		const confirm = deferred<HttpResponse>();
		const api = broker((spec, path) => {
			if (spec.method === 'POST' && path === '/session') return loginResponse('NEW', 'NEWT', 'DEFAULT');
			if (spec.headers.CST !== 'NEW') return expired;
			if (spec.method === 'PUT' && path === '/session') return ok({});
			if (spec.method === 'GET' && path === '/session') return confirm.promise;
			return ok();
		});
		const { client } = clientOn('ACC2', api);

		const first = client.request('POST', '/positions', { body: {} });
		await tick(); // the new session exists, but it is still on the default account
		expect(api.count('GET', '/session')).toBe(1);

		const second = client.request('POST', '/workingorders', { body: {} });
		await tick();
		expect(api.count('POST', '/workingorders')).toBe(0); // parked, not sent on DEFAULT

		confirm.resolve(ok({ accountId: 'ACC2' }));
		await Promise.all([first, second]);

		expect(api.count('POST', '/workingorders')).toBe(1);
		const parked = api.calls.find((c) => c.method === 'POST' && c.path === '/workingorders')!;
		expect(parked.cst).toBe('NEW');
		expect(api.count('POST', '/session')).toBe(1);
	});

	it('do not overwrite a newer session with the tokens they were sent with', async () => {
		const slowAnswer = deferred<HttpResponse>();
		const api = broker((spec, path) => {
			if (spec.method === 'POST' && path === '/session') return loginResponse('NEW', 'NEWT', 'ACC1');
			if (path === '/accounts') return slowAnswer.promise;
			return spec.headers.CST === 'NEW' ? ok() : expired;
		});
		const { client, store } = clientOn('ACC1', api);

		const slow = client.request('GET', '/accounts'); // sent with OLD, answered late
		await client.request('POST', '/positions', { body: {} }); // renews the session meanwhile
		slowAnswer.resolve(ok());
		await slow;

		expect(store.get()).toMatchObject({ cst: 'NEW' });
	});
});
