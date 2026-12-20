// n8n supplies `n8n-workflow`, and the trigger's ping and reconnect pause both wait with its
// `sleep`. If an n8n ever came without it, the trigger could connect and then neither ping
// nor reconnect. It has to say so when the workflow is activated, not go quiet later.
import { NodeOperationError } from 'n8n-workflow';

import { createClient } from '../../nodes/CapitalCom/transport';
import { CapitalComTrigger } from '../../nodes/CapitalComTrigger/CapitalComTrigger.node';

jest.mock('n8n-workflow', () => ({
	...jest.requireActual<Record<string, unknown>>('n8n-workflow'),
	sleep: undefined,
}));

jest.mock('../../nodes/CapitalCom/transport', () => ({
	createClient: jest.fn(async () => ({
		ensureLoggedIn: async () => ({ cst: 'CST1', xSecurityToken: 'TOK1' }),
	})),
}));

class FakeSocket extends EventTarget {
	static instances: FakeSocket[] = [];

	constructor() {
		super();
		FakeSocket.instances.push(this);
	}

	send(): void {}

	close(): void {}
}

it('does not start on an n8n without the sleep helper: no login, no connection', async () => {
	FakeSocket.instances = [];
	// Test-only: the trigger reads the ambient `WebSocket` global at run time.
	// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
	(globalThis as { WebSocket: unknown }).WebSocket = FakeSocket;
	const params: Record<string, unknown> = { stream: 'prices', epics: 'GOLD' };
	const ctx = {
		getNodeParameter: (name: string, fallback?: unknown) =>
			name in params ? params[name] : fallback,
		getNode: () => ({
			id: '1',
			name: 'Capital.com (Unofficial) Trigger',
			type: 'capitalComTrigger',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		emit: jest.fn(),
		helpers: { returnJsonArray: (x: unknown) => x },
		logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
	};

	const started = (CapitalComTrigger.prototype.trigger as (this: unknown) => Promise<unknown>).call(
		ctx,
	);

	await expect(started).rejects.toBeInstanceOf(NodeOperationError);
	await expect(started).rejects.toThrow(
		'This n8n does not provide the wait the trigger needs to keep its connection open. The trigger did not start.',
	);
	expect(createClient).not.toHaveBeenCalled();
	expect(FakeSocket.instances).toHaveLength(0);
});
