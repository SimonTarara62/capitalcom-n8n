import { CapitalApiError, CapitalAuthError, CapitalRateLimitError } from '../../transport/errors';
import { CapitalClient } from '../../transport/client';
import { FakeRequester, MemoryStore } from './helpers';
import type { CapitalCredentials, HttpResponse } from '../../transport/types';

const creds: CapitalCredentials = {
	apiKey: 'KEY',
	identifier: 'me@example.com',
	password: 'pw',
	environment: 'demo',
};

const tooMany: HttpResponse = {
	statusCode: 429,
	headers: {},
	body: { errorCode: 'error.too-many.requests' },
};

function freshClient(req: FakeRequester) {
	const store = new MemoryStore();
	store.set({ cst: 'C', xSecurityToken: 'T', lastUsedAt: 1000, accountId: 'ACC1' });
	return new CapitalClient({ credentials: creds, requester: req.fn, store, now: () => 1000 });
}

async function failure(promise: Promise<unknown>): Promise<CapitalApiError> {
	return promise.then(
		() => {
			throw new Error('expected the request to be rejected');
		},
		(error) => error as CapitalApiError,
	);
}

describe('broker rate limit', () => {
	it('names the broker rate limit on HTTP 429 and does not send the request again', async () => {
		const req = new FakeRequester().enqueue(tooMany);
		const error = await failure(freshClient(req).request('GET', '/markets'));

		expect(error).toBeInstanceOf(CapitalRateLimitError);
		expect(error.statusCode).toBe(429);
		expect(error.message).toContain('error.too-many.requests');
		expect(error.message).toContain("broker's rate limit");
		expect(error.message).not.toContain('already have been processed');
		expect(req.calls).toHaveLength(1);
	});

	it('recognises error.too-many.requests under another status code', async () => {
		const req = new FakeRequester().enqueue({ ...tooMany, statusCode: 400 });
		const error = await failure(freshClient(req).request('GET', '/markets'));

		expect(error).toBeInstanceOf(CapitalRateLimitError);
		expect(error.message).toContain("broker's rate limit");
	});

	it.each([
		['open a position', 'POST', '/positions'],
		['amend a position', 'PUT', '/positions/DEAL1'],
		['close a position', 'DELETE', '/positions/DEAL1'],
		['create a working order', 'POST', '/workingorders'],
		['amend a working order', 'PUT', '/workingorders/DEAL1'],
		['cancel a working order', 'DELETE', '/workingorders/DEAL1'],
	] as const)('warns that a request to %s may already have been processed', async (_name, method, path) => {
		const req = new FakeRequester().enqueue(tooMany);
		const error = await failure(freshClient(req).request(method, path, { body: {} }));

		expect(error).toBeInstanceOf(CapitalRateLimitError);
		expect(error.message).toContain('may already have been processed');
		expect(error.message).toMatch(/check your positions and orders before/i);
		expect(req.calls).toHaveLength(1); // never retried
	});

	it('reports a rate-limited login as a rate limit, not as wrong credentials', async () => {
		const req = new FakeRequester().enqueue(tooMany);
		const client = new CapitalClient({ credentials: creds, requester: req.fn, store: new MemoryStore() });
		const error = await failure(client.login());

		expect(error).toBeInstanceOf(CapitalRateLimitError);
		expect(error).not.toBeInstanceOf(CapitalAuthError);
		expect(error.message).toContain('20 per 5 minutes per API key');
		expect(req.calls).toHaveLength(1);
	});
});

describe('login failures', () => {
	function login(body: unknown, statusCode = 401) {
		const req = new FakeRequester().enqueue({ statusCode, headers: {}, body });
		const client = new CapitalClient({ credentials: creds, requester: req.fn, store: new MemoryStore() });
		return failure(client.login());
	}

	it('keeps the status and the broker code in the message', async () => {
		const error = await login({ errorCode: 'error.invalid.details' });
		expect(error).toBeInstanceOf(CapitalAuthError);
		expect(error.message).toBe('Login failed: 401 (error.invalid.details)');
	});

	it('explains error.invalid.api.key', async () => {
		const error = await login({ errorCode: 'error.invalid.api.key' });
		expect(error.message).toContain('Login failed: 401 (error.invalid.api.key)');
		expect(error.message).toContain('does not exist or is paused');
		expect(error.message).toContain('not checked again for up to a minute');
	});

	it('falls back to the status alone when the broker sends no code', async () => {
		const error = await login(undefined, 500);
		expect(error.message).toBe('Login failed: 500');
	});
});
