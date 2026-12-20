import {
	CapitalComTrigger,
	decodeFrame,
	describeSocketError,
	PING_INTERVAL_MS,
} from '../../nodes/CapitalComTrigger/CapitalComTrigger.node';
import { createClient } from '../../nodes/CapitalCom/transport';

const mockEnsureLoggedIn = jest.fn<
	Promise<{ cst: string; xSecurityToken: string }>,
	[options?: { replacing?: string; accountOptional?: boolean }]
>(async () => ({ cst: 'CST1', xSecurityToken: 'TOK1' }));

jest.mock('../../nodes/CapitalCom/transport', () => ({
	createClient: jest.fn(async () => ({
		ensureLoggedIn: (options?: { replacing?: string; accountOptional?: boolean }) =>
			mockEnsureLoggedIn(options),
	})),
}));

const createClientMock = createClient as unknown as jest.Mock;

/** Minimal stand-in for the native WebSocket, driven manually by the tests. */
class FakeSocket extends EventTarget {
	static instances: FakeSocket[] = [];
	sent: string[] = [];
	closeCalls = 0;
	readonly url: string;

	constructor(url: string) {
		super();
		this.url = url;
		FakeSocket.instances.push(this);
	}

	send(data: string): void {
		this.sent.push(data);
	}

	close(): void {
		this.closeCalls += 1;
		this.dispatchEvent(new Event('close'));
	}

	/** The broker closes the connection with a code and a reason. */
	fireClose(code: number, reason = ''): void {
		this.dispatchEvent(Object.assign(new Event('close'), { code, reason }));
	}

	fireOpen(): void {
		this.dispatchEvent(new Event('open'));
	}

	fireMessage(data: string): void {
		this.dispatchEvent(new MessageEvent('message', { data }));
	}
}

function makeCtx(params: Record<string, unknown>) {
	const emitted: unknown[][] = [];
	const ctx = {
		getNodeParameter: (name: string, fallback?: unknown) =>
			name in params ? params[name] : fallback,
		emit: (data: unknown[]) => {
			emitted.push(data);
		},
		helpers: { returnJsonArray: (x: unknown) => x },
		logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
	};
	return { ctx, emitted };
}

const PRICES_PARAMS = { stream: 'prices', epics: 'GOLD,SILVER', emitAllMessages: false };

/**
 * Every trigger started by a test, so afterEach can tear them all down. A trigger
 * left running holds a pending PING_INTERVAL_MS timer, which keeps the Jest worker
 * alive for the full 8 minutes on any filtered or --runInBand invocation.
 */
const startedTriggers: Array<{ closeFunction?: () => Promise<void> }> = [];

async function startTrigger(params: Record<string, unknown> = PRICES_PARAMS) {
	const { ctx, emitted } = makeCtx(params);
	const response = await (
		CapitalComTrigger.prototype.trigger as (this: unknown) => Promise<{
			closeFunction?: () => Promise<void>;
		}>
	).call(ctx);
	startedTriggers.push(response);
	return { response, emitted, socket: FakeSocket.instances.at(-1)! };
}

beforeEach(() => {
	mockEnsureLoggedIn.mockClear();
	FakeSocket.instances = [];
	startedTriggers.length = 0;
	// Test-only: the trigger node reads the ambient `WebSocket` global at runtime (the
	// n8n Cloud sandbox's own restriction on the published node), so stubbing it here is
	// how this suite drives the trigger without a real socket. Never packaged
	// (package.json `files` ships only dist/LICENSE/README/CHANGELOG).
	// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
	(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
});

afterEach(async () => {
	// closeFunction is idempotent, so tests that already close their trigger are fine.
	while (startedTriggers.length > 0) {
		await startedTriggers.pop()!.closeFunction?.();
	}
});

it('connects to the streaming URL without sending credentials as handshake headers', async () => {
	const { socket } = await startTrigger();
	expect(socket.url).toContain('api-streaming-capital');
	// Native WebSocket takes no second argument; a header object would mean ws is still in use.
	expect(FakeSocket.instances).toHaveLength(1);
});

it('sends a subscribe message carrying the session tokens once open', async () => {
	const { socket } = await startTrigger();
	socket.fireOpen();

	expect(socket.sent).toHaveLength(1);
	const payload = JSON.parse(socket.sent[0]);
	expect(payload.destination).toBe('marketData.subscribe');
	expect(payload.cst).toBe('CST1');
	expect(payload.securityToken).toBe('TOK1');
	expect(payload.payload.epics).toEqual(['GOLD', 'SILVER']);
});

it('emits data messages received from the socket, with the payload intact', async () => {
	const { socket, emitted } = await startTrigger();
	socket.fireOpen();
	socket.fireMessage(
		JSON.stringify({ destination: 'quote', status: 'OK', payload: { epic: 'GOLD', bid: 1 } }),
	);

	expect(emitted).toHaveLength(1);
	// Assert the message actually round-trips. Without this, an implementation
	// that emitted the wrong object (or an empty one) would still pass.
	const emittedMessage = (emitted as unknown as Array<Array<Array<Record<string, unknown>>>>)[0][0][0];
	expect(emittedMessage.destination).toBe('quote');
	expect(emittedMessage.payload).toEqual({ epic: 'GOLD', bid: 1 });
});

it('does not emit control messages when Emit All Messages is off', async () => {
	const { socket, emitted } = await startTrigger();
	socket.fireOpen();
	socket.fireMessage(JSON.stringify({ destination: 'ping', status: 'OK' }));

	expect(emitted).toHaveLength(0);
});

it.each([
	{
		when: 'Options → Emit All Messages is on',
		extra: { options: { emitAllMessages: true } },
		expected: 1,
	},
	{
		when: 'a workflow saved before 0.3.3 has the top-level value on',
		extra: { emitAllMessages: true, options: {} },
		expected: 1,
	},
	{
		when: 'the top-level value is on and there is no options parameter',
		extra: { emitAllMessages: true },
		expected: 1,
	},
	{
		when: 'Options switches an earlier top-level value off',
		extra: { emitAllMessages: true, options: { emitAllMessages: false } },
		expected: 0,
	},
])('control messages when $when', async ({ extra, expected }) => {
	const { socket, emitted } = await startTrigger({ stream: 'prices', epics: 'GOLD', ...extra });
	socket.fireOpen();
	socket.fireMessage(JSON.stringify({ destination: 'ping', status: 'OK' }));

	expect(emitted).toHaveLength(expected);
});

it.each(['', ' , '])(
	'does not start a candle stream whose Resolutions field is %j',
	async (resolutions) => {
		await expect(startTrigger({ stream: 'candles', epics: 'GOLD', resolutions })).rejects.toThrow(
			/at least one resolution/i,
		);
		expect(FakeSocket.instances).toHaveLength(0);
	},
);

it('starts a price stream whatever the hidden Resolutions field holds', async () => {
	const { socket } = await startTrigger({ stream: 'prices', epics: 'GOLD', resolutions: '' });
	socket.fireOpen();

	expect(JSON.parse(socket.sent[0]).destination).toBe('marketData.subscribe');
});

it('subscribes a candle stream with the resolutions given', async () => {
	const { socket } = await startTrigger({
		stream: 'candles',
		epics: 'GOLD',
		resolutions: 'MINUTE, HOUR',
	});
	socket.fireOpen();

	expect(JSON.parse(socket.sent[0]).payload.resolutions).toEqual(['MINUTE', 'HOUR']);
});

it('sends a ping on the ping interval', async () => {
	jest.useFakeTimers();
	try {
		const { socket } = await startTrigger();
		socket.fireOpen();
		socket.sent.length = 0;

		await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS + 50);

		const pings = socket.sent.map((s) => JSON.parse(s)).filter((m) => m.destination === 'ping');
		expect(pings.length).toBeGreaterThanOrEqual(1);
		expect(pings[0].cst).toBe('CST1');
	} finally {
		jest.useRealTimers();
	}
});

it('closeFunction closes the socket and stops the ping loop', async () => {
	jest.useFakeTimers();
	try {
		const { response, socket } = await startTrigger();
		socket.fireOpen();

		await response.closeFunction!();
		expect(socket.closeCalls).toBeGreaterThanOrEqual(1);

		socket.sent.length = 0;
		await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS * 3);
		expect(socket.sent).toHaveLength(0);
	} finally {
		jest.useRealTimers();
	}
});

it('reconnects after an unexpected close', async () => {
	jest.useFakeTimers();
	try {
		const { socket } = await startTrigger();
		socket.fireOpen();
		expect(FakeSocket.instances).toHaveLength(1);

		socket.close(); // the broker drops us

		// RECONNECT_BASE_MS is 2000 on the first attempt.
		await jest.advanceTimersByTimeAsync(5_000);
		expect(FakeSocket.instances.length).toBeGreaterThanOrEqual(2);
	} finally {
		jest.useRealTimers();
	}
});

it('closeFunction prevents any reconnect after an unexpected close', async () => {
	jest.useFakeTimers();
	try {
		const { response, socket } = await startTrigger();
		socket.fireOpen();
		await response.closeFunction!();

		const countAfterClose = FakeSocket.instances.length;
		socket.close();
		await jest.advanceTimersByTimeAsync(120_000);

		expect(FakeSocket.instances).toHaveLength(countAfterClose);
	} finally {
		jest.useRealTimers();
	}
});

it('does not leave a live socket when the trigger is torn down mid-login', async () => {
	jest.useFakeTimers();
	try {
		const { response, socket } = await startTrigger();
		socket.fireOpen();

		// Park the reconnect's login so teardown lands while it is still in flight.
		let releaseLogin!: (client: { ensureLoggedIn: () => Promise<unknown> }) => void;
		createClientMock.mockImplementationOnce(
			async () =>
				await new Promise((resolve) => {
					releaseLogin = resolve;
				}),
		);

		socket.close(); // the broker drops us -> backoff -> connect()
		await jest.advanceTimersByTimeAsync(5_000);

		// connect() is now parked inside createClient, before any socket exists.
		expect(createClientMock).toHaveBeenCalledTimes(2);
		const countAtTeardown = FakeSocket.instances.length;

		await response.closeFunction!();

		// The login finally lands, long after the workflow was torn down.
		releaseLogin({ ensureLoggedIn: async () => ({ cst: 'CST1', xSecurityToken: 'TOK1' }) });
		await jest.advanceTimersByTimeAsync(100);

		// The real leak-freedom claim: the parked login landing after teardown must not
		// construct a new socket at all. (The loops below are defence in depth for a
		// weaker implementation that opens-then-closes instead of never opening.)
		expect(FakeSocket.instances.length).toBe(countAtTeardown);

		// Either no socket was opened at all, or anything opened was closed at once.
		const openedAfterTeardown = FakeSocket.instances.slice(countAtTeardown);
		for (const leaked of openedAfterTeardown) {
			expect(leaked.closeCalls).toBeGreaterThanOrEqual(1);
			leaked.fireOpen();
		}

		// ...and nothing keeps pinging the broker afterwards.
		await jest.advanceTimersByTimeAsync(PING_INTERVAL_MS * 2);
		for (const leaked of openedAfterTeardown) {
			expect(leaked.sent).toHaveLength(0);
		}
	} finally {
		jest.useRealTimers();
	}
});

it('pings every 60 seconds, well inside the 5 minutes of silence the server allows', async () => {
	expect(PING_INTERVAL_MS).toBe(60_000);
	jest.useFakeTimers();
	try {
		const { socket } = await startTrigger();
		socket.fireOpen();
		socket.sent.length = 0;

		await jest.advanceTimersByTimeAsync(3 * 60_000 + 50);

		const pings = socket.sent.map((s) => JSON.parse(s)).filter((m) => m.destination === 'ping');
		expect(pings).toHaveLength(3);
	} finally {
		jest.useRealTimers();
	}
});

it('leaves nothing waiting a second after closeFunction, while the next ping was pending', async () => {
	jest.useFakeTimers();
	try {
		const { response, socket } = await startTrigger();
		socket.fireOpen();
		// 1 ms after a slice of the wait began: the longest a stop has to wait.
		await jest.advanceTimersByTimeAsync(10_001);
		expect(jest.getTimerCount()).toBeGreaterThan(0); // the wait for the next ping

		await response.closeFunction!();
		await jest.advanceTimersByTimeAsync(999);

		expect(jest.getTimerCount()).toBe(0);
	} finally {
		jest.useRealTimers();
	}
});

it('leaves nothing waiting a second after closeFunction, while a reconnect was pending', async () => {
	jest.useFakeTimers();
	try {
		const { response, socket } = await startTrigger();
		socket.fireOpen();
		socket.close(); // the broker drops us: the pause before the reconnect starts
		await jest.advanceTimersByTimeAsync(1);
		expect(jest.getTimerCount()).toBeGreaterThan(0);

		await response.closeFunction!();
		await jest.advanceTimersByTimeAsync(999);

		expect(jest.getTimerCount()).toBe(0);
		expect(FakeSocket.instances).toHaveLength(1);
	} finally {
		jest.useRealTimers();
	}
});

it('leaves no ping wait of a dropped connection behind after a second', async () => {
	jest.useFakeTimers();
	try {
		const { socket } = await startTrigger();
		socket.fireOpen();
		await jest.advanceTimersByTimeAsync(10_001);

		socket.close(); // the broker drops us
		await jest.advanceTimersByTimeAsync(999);

		// Only the pause before the reconnect is still running, not the dropped connection's ping.
		expect(jest.getTimerCount()).toBe(1);
		expect(FakeSocket.instances).toHaveLength(1);
	} finally {
		jest.useRealTimers();
	}
});

describe('session revoked', () => {
	/** Calls that name the revoked session (CST1) as the one to replace. */
	const forcedLogins = () =>
		mockEnsureLoggedIn.mock.calls.filter(([options]) => options?.replacing === 'CST1').length;

	it('logs in again before reconnecting after close code 1008', async () => {
		jest.useFakeTimers();
		try {
			const { socket } = await startTrigger();
			socket.fireOpen();
			expect(forcedLogins()).toBe(0);

			socket.fireClose(1008, 'session revoked');
			await jest.advanceTimersByTimeAsync(2_500);

			expect(FakeSocket.instances).toHaveLength(2);
			expect(forcedLogins()).toBe(1);
		} finally {
			jest.useRealTimers();
		}
	});

	it('reuses the cached session after any other close code', async () => {
		jest.useFakeTimers();
		try {
			const { socket } = await startTrigger();
			socket.fireOpen();

			socket.fireClose(1006);
			await jest.advanceTimersByTimeAsync(2_500);

			expect(FakeSocket.instances).toHaveLength(2);
			expect(mockEnsureLoggedIn).toHaveBeenCalledTimes(2);
			expect(forcedLogins()).toBe(0);
		} finally {
			jest.useRealTimers();
		}
	});

	it('drops the connection and logs in again on an error.invalid.session.token message', async () => {
		jest.useFakeTimers();
		try {
			const { socket, emitted } = await startTrigger();
			socket.fireOpen();

			socket.fireMessage(
				JSON.stringify({
					status: 'ERROR',
					destination: 'marketData.subscribe',
					payload: { errorCode: 'error.invalid.session.token' },
				}),
			);
			expect(socket.closeCalls).toBe(1);
			await jest.advanceTimersByTimeAsync(2_500);

			expect(emitted).toHaveLength(0);
			expect(FakeSocket.instances).toHaveLength(2);
			expect(forcedLogins()).toBe(1);
		} finally {
			jest.useRealTimers();
		}
	});

	it('keeps backing off when the new session is revoked again straight after opening', async () => {
		jest.useFakeTimers();
		try {
			const { socket } = await startTrigger();
			socket.fireOpen();
			socket.fireClose(1008, 'session revoked');
			await jest.advanceTimersByTimeAsync(2_500);
			const second = FakeSocket.instances[1];
			second.fireOpen();

			second.fireClose(1008, 'session revoked');
			await jest.advanceTimersByTimeAsync(3_000);
			// An open socket alone must not reset the backoff: the logins are limited per API key.
			expect(FakeSocket.instances).toHaveLength(2);

			await jest.advanceTimersByTimeAsync(1_500);
			expect(FakeSocket.instances).toHaveLength(3);
			expect(forcedLogins()).toBe(2);
		} finally {
			jest.useRealTimers();
		}
	});

	it('keeps naming the revoked session while the new login fails, and backs off', async () => {
		jest.useFakeTimers();
		try {
			const { socket } = await startTrigger();
			socket.fireOpen();
			mockEnsureLoggedIn.mockRejectedValueOnce(new Error('HTTP 429: error.too-many.requests'));

			socket.fireClose(1008, 'session revoked');
			await jest.advanceTimersByTimeAsync(2_500); // first attempt: the login fails
			expect(FakeSocket.instances).toHaveLength(1);
			await jest.advanceTimersByTimeAsync(4_500); // second attempt, after a longer pause

			expect(FakeSocket.instances).toHaveLength(2);
			// Which session to replace is the client's to judge: it logs in only while the
			// cached session is still the revoked one, so a failed attempt costs no extra login.
			expect(forcedLogins()).toBe(2);
		} finally {
			jest.useRealTimers();
		}
	});

	it('asks the client for a session that does not have to be on the selected account', async () => {
		await startTrigger();
		expect(mockEnsureLoggedIn).toHaveBeenCalledWith(expect.objectContaining({ accountOptional: true }));
	});

	it('resets the backoff once the renewed session delivers a message', async () => {
		jest.useFakeTimers();
		try {
			const { socket } = await startTrigger();
			socket.fireOpen();
			socket.fireClose(1008, 'session revoked');
			await jest.advanceTimersByTimeAsync(2_500);
			const second = FakeSocket.instances[1];
			second.fireOpen();
			second.fireMessage(JSON.stringify({ status: 'OK', destination: 'marketData.subscribe' }));

			second.fireClose(1006);
			await jest.advanceTimersByTimeAsync(2_500);

			expect(FakeSocket.instances).toHaveLength(3);
		} finally {
			jest.useRealTimers();
		}
	});
});

describe('describeSocketError', () => {
	it('returns the message when the error carries a normal, non-empty one', () => {
		expect(describeSocketError({ error: new Error('boom') })).toBe('boom');
	});

	it('falls back to the error name when the message is empty (the real undici case)', () => {
		// Empirically, on Node v24.11.0, a refused connection or DNS failure surfaces
		// `event.error` as exactly this: a TypeError with an empty message and no cause.
		expect(describeSocketError({ error: new TypeError() })).toBe('TypeError');
	});

	it('never returns an empty string even for a name-less, message-less Error', () => {
		class SilentError extends Error {
			override name = '';
		}
		const result = describeSocketError({ error: new SilentError('') });
		expect(result).not.toBe('');
		expect(result.length).toBeGreaterThan(0);
	});

	it('uses a string cause directly', () => {
		expect(describeSocketError({ error: 'socket hang up' })).toBe('socket hang up');
	});

	it('falls back to event.message when there is no usable .error', () => {
		expect(describeSocketError({ message: 'top-level message' })).toBe('top-level message');
	});

	it('stringifies a non-Error, non-string cause', () => {
		expect(describeSocketError({ error: { code: 'ECONNREFUSED' } })).toBe('[object Object]');
	});

	it('returns a fixed placeholder when there is no detail anywhere', () => {
		expect(describeSocketError({})).toBe('no detail available');
		expect(describeSocketError({ error: null })).toBe('no detail available');
	});

	it('never throws or returns an empty string for null, undefined, or a bare value', () => {
		const inputs: unknown[] = [
			null,
			undefined,
			{},
			{ error: null },
			{ error: undefined },
			{ error: '' },
			{ error: new Error('') },
			{ error: new TypeError() },
			{ error: 0 },
			{ error: false },
			42,
			'raw-string-event',
		];
		for (const input of inputs) {
			let result: string | undefined;
			expect(() => {
				result = describeSocketError(input);
			}).not.toThrow();
			expect(typeof result).toBe('string');
			expect(result).not.toBe('');
		}
	});
});

describe('decodeFrame', () => {
	const encoder = new TextEncoder();

	it('passes a string frame through unchanged', () => {
		expect(decodeFrame('hello')).toBe('hello');
	});

	it('decodes an ArrayBuffer frame to the expected text', () => {
		const buffer = encoder.encode('from-array-buffer').buffer;
		expect(decodeFrame(buffer)).toBe('from-array-buffer');
	});

	it('decodes an ArrayBufferView (e.g. Uint8Array) frame', () => {
		const view = encoder.encode('from-typed-array');
		expect(decodeFrame(view)).toBe('from-typed-array');
	});

	it('drops unsupported inputs instead of throwing', () => {
		expect(decodeFrame({ not: 'a frame' })).toBeNull();
		expect(decodeFrame(null)).toBeNull();
		expect(decodeFrame(undefined)).toBeNull();
		expect(decodeFrame(42)).toBeNull();
	});
});
