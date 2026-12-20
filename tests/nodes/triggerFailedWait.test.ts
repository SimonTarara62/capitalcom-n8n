// The trigger starts its ping loop and the pause before a reconnect without waiting for
// them. If the wait behind them ever failed, that must not become an unhandled rejection
// in n8n's process, and it must not pass for a normal stop either: the trigger writes it
// to the log as an error.
import { createClient } from '../../nodes/CapitalCom/transport';
import { CapitalComTrigger } from '../../nodes/CapitalComTrigger/CapitalComTrigger.node';

const mockSleep = jest.fn<Promise<void>, [number]>();

jest.mock('n8n-workflow', () => ({
	...jest.requireActual<Record<string, unknown>>('n8n-workflow'),
	sleep: async (ms: number) => await mockSleep(ms),
}));

jest.mock('../../nodes/CapitalCom/transport', () => ({
	createClient: jest.fn(async () => ({
		ensureLoggedIn: async () => ({ cst: 'CST1', xSecurityToken: 'TOK1' }),
	})),
}));

const createClientMock = createClient as unknown as jest.Mock;

class FakeSocket extends EventTarget {
	static instances: FakeSocket[] = [];

	constructor() {
		super();
		FakeSocket.instances.push(this);
	}

	send(): void {}

	close(): void {}
}

// True for the ping and for the reconnect: after a failed ping wait the connection is still
// open, and a later close starts a reconnect of its own.
const FAILED =
	'Capital.com Trigger: a wait failed (no timer on this n8n), so the ping or reconnect it was for will not happen';

/**
 * Lets every promise that is ready settle, and Node report a rejection nobody handled.
 * jest fails the test on such a rejection by itself, so the tests need no check of their own.
 */
async function settle(): Promise<void> {
	for (let i = 0; i < 3; i++) {
		// Test-only: the published node may not use this global.
		// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
		await new Promise((done) => setImmediate(done));
	}
}

async function startTrigger() {
	const params: Record<string, unknown> = { stream: 'prices', epics: 'GOLD' };
	const logger = { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() };
	const ctx = {
		getNodeParameter: (name: string, fallback?: unknown) =>
			name in params ? params[name] : fallback,
		emit: jest.fn(),
		helpers: { returnJsonArray: (x: unknown) => x },
		logger,
	};
	const response = await (
		CapitalComTrigger.prototype.trigger as (this: unknown) => Promise<{
			closeFunction?: () => Promise<void>;
		}>
	).call(ctx);
	return { response, logger, socket: FakeSocket.instances[0] };
}

/* eslint-disable @n8n/community-nodes/no-restricted-globals */
beforeEach(() => {
	FakeSocket.instances = [];
	mockSleep.mockReset();
	// Test-only: the trigger reads the ambient `WebSocket` global at run time.
	(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
});
/* eslint-enable @n8n/community-nodes/no-restricted-globals */

it('writes a failed wait to the log as an error, for the ping and for the reconnect', async () => {
	mockSleep.mockRejectedValue(new Error('no timer on this n8n'));
	const { response, logger, socket } = await startTrigger();

	socket.dispatchEvent(new Event('open')); // the ping loop starts, and its wait fails
	await settle();
	expect(logger.error).toHaveBeenCalledTimes(1);
	expect(logger.error).toHaveBeenLastCalledWith(FAILED);

	socket.dispatchEvent(new Event('close')); // the pause before the reconnect fails
	await settle();
	expect(logger.error).toHaveBeenCalledTimes(2);
	expect(logger.error).toHaveBeenLastCalledWith(FAILED);
	expect(FakeSocket.instances).toHaveLength(1);

	await response.closeFunction?.();
	await settle();
});

it('writes it to the log as well when the wait fails after a reconnect that failed', async () => {
	// The pause before the first reconnect is 2 seconds, so two slices pass. Every later wait fails.
	mockSleep
		.mockResolvedValueOnce(undefined)
		.mockResolvedValueOnce(undefined)
		.mockRejectedValue(new Error('no timer on this n8n'));
	const { response, logger, socket } = await startTrigger();
	createClientMock.mockRejectedValueOnce(new Error('login refused'));

	socket.dispatchEvent(new Event('close')); // pause, reconnect fails, the next pause fails
	await settle();

	expect(logger.warn).toHaveBeenCalledWith('Capital.com Trigger reconnect failed: login refused');
	expect(logger.error).toHaveBeenCalledTimes(1);
	expect(logger.error).toHaveBeenLastCalledWith(FAILED);
	expect(FakeSocket.instances).toHaveLength(1);

	await response.closeFunction?.();
	await settle();
});
