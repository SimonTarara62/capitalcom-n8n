import { sleepUnlessAborted } from '../../nodes/CapitalComTrigger/CapitalComTrigger.node';

// The wait behind the trigger's ping and its reconnect pause. It has to work with what
// every n8n supplies, end on time, and leave nothing behind once it is aborted.
describe('sleepUnlessAborted', () => {
	beforeEach(() => {
		jest.useFakeTimers();
	});

	afterEach(() => {
		jest.useRealTimers();
	});

	/** Starts a wait without awaiting it, and records how it ends. */
	function start(ms: number, signal: AbortSignal): { result?: boolean } {
		const state: { result?: boolean } = {};
		void sleepUnlessAborted(ms, signal).then((result) => {
			state.result = result;
		});
		return state;
	}

	it.each([250, 1_000, 2_500, 60_000])(
		'ends with true after %i ms, and not earlier',
		async (ms) => {
			const wait = start(ms, new AbortController().signal);

			await jest.advanceTimersByTimeAsync(ms - 1);
			expect(wait.result).toBeUndefined();

			await jest.advanceTimersByTimeAsync(1);
			expect(wait.result).toBe(true);
			expect(jest.getTimerCount()).toBe(0);
		},
	);

	it('ends with true at once for a wait of 0 ms', async () => {
		await expect(sleepUnlessAborted(0, new AbortController().signal)).resolves.toBe(true);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('ends with false at once when the signal is already aborted, and starts no timer', async () => {
		const controller = new AbortController();
		controller.abort();

		await expect(sleepUnlessAborted(60_000, controller.signal)).resolves.toBe(false);
		expect(jest.getTimerCount()).toBe(0);
	});

	// Each of these moments is 1 ms after a slice began: the longest an abort has to wait.
	it.each([1, 10_001, 59_001])(
		'ends with false within a second of an abort %i ms into the wait, and leaves no timer behind',
		async (at) => {
			const controller = new AbortController();
			const wait = start(60_000, controller.signal);
			await jest.advanceTimersByTimeAsync(at);
			expect(wait.result).toBeUndefined();

			controller.abort();
			await jest.advanceTimersByTimeAsync(999);

			expect(wait.result).toBe(false);
			expect(jest.getTimerCount()).toBe(0);
		},
	);

	it('ends with false when the abort comes in the last moment of the wait', async () => {
		const controller = new AbortController();
		const wait = start(2_000, controller.signal);
		await jest.advanceTimersByTimeAsync(1_999);

		controller.abort();
		await jest.advanceTimersByTimeAsync(1);

		expect(wait.result).toBe(false);
	});

	it('never waits longer than the time it was given after an abort', async () => {
		const controller = new AbortController();
		const wait = start(400, controller.signal);
		await jest.advanceTimersByTimeAsync(100);

		controller.abort();
		await jest.advanceTimersByTimeAsync(300);

		expect(wait.result).toBe(false);
		expect(jest.getTimerCount()).toBe(0);
	});

	it('puts no listener on the signal, so a long-lived signal collects none', async () => {
		const controller = new AbortController();
		const added = jest.spyOn(controller.signal, 'addEventListener');

		const wait = start(3_000, controller.signal);
		await jest.advanceTimersByTimeAsync(3_000);

		expect(wait.result).toBe(true);
		expect(added).not.toHaveBeenCalled();
	});
});
