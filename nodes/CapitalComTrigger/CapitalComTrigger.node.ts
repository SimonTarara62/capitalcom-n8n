import {
	sleep,
	type IDataObject,
	type INodeType,
	type INodeTypeDescription,
	type ITriggerFunctions,
	type ITriggerResponse,
	NodeConnectionTypes,
	NodeOperationError,
} from 'n8n-workflow';

import { WS_URL } from '../../transport';
import {
	assertEpicCount,
	assertResolutions,
	buildPing,
	buildSubscribeForStream,
	isSessionRevokedClose,
	isSessionRevokedMessage,
	selectEmit,
	type StreamKind,
	type WsTokens,
} from '../../transport/wsProtocol';
import { createClient } from '../CapitalCom/transport';

// The server closes a connection after 5 minutes without a message in either direction,
// and the session behind it ends after 10 minutes without activity. A ping every minute
// keeps both alive on a quiet or closed market.
export const PING_INTERVAL_MS = 60 * 1000;

const textDecoder = new TextDecoder();

function parseCsv(raw: string): string[] {
	return raw
		.split(',')
		.map((s) => s.trim())
		.filter(Boolean);
}

// The longest single wait. After an abort nothing is left waiting for longer than this.
const WAIT_SLICE_MS = 1000;

/**
 * Waits `ms` in slices of at most a second and looks at `signal` between them.
 *
 * n8n allows a community node no timer of its own, and `sleep` is the wait `n8n-workflow`
 * keeps for community nodes: every release checked exports it, from 1.120.38 to 3.7.2.
 * With one argument it cannot be cancelled, so a single long `sleep` would stay behind for
 * up to a minute after the trigger is stopped. A slice stays behind for a second at most,
 * and the signal needs no listener. Until 0.3.3 this used `sleepWithAbort`, which
 * `n8n-workflow` has not exported since 2.34.0: on such an n8n the trigger neither pinged
 * nor reconnected.
 *
 * Resolves true when the full delay elapsed, false when `signal` aborted first.
 */
export async function sleepUnlessAborted(ms: number, signal: AbortSignal): Promise<boolean> {
	let left = ms;
	while (left > 0) {
		if (signal.aborted) return false;
		const slice = Math.min(left, WAIT_SLICE_MS);
		await sleep(slice);
		left -= slice;
	}
	return !signal.aborted;
}

/**
 * The native 'error' event is an ErrorEvent: the detail is on .error, while .message is
 * empty. Empirically (Node v24.11.0), both a refused connection and a DNS failure surface
 * `.error` as a `TypeError` thrown from undici's internal socket-close path with an empty
 * `.message` and no `.cause` — so `.message` alone is not a reliable source, and this must
 * fall back to `.name` (e.g. "TypeError") and finally to `String(cause)` so the returned
 * string is never empty, for any input including an Error with an empty message, a
 * non-Error value, `null`, and `undefined`.
 */
export function describeSocketError(event: unknown): string {
	const cause = (event as { error?: unknown } | null | undefined)?.error;
	if (cause instanceof Error) {
		return cause.message || cause.name || String(cause) || 'no detail available';
	}
	if (typeof cause === 'string' && cause) return cause;
	const message = (event as { message?: unknown } | null | undefined)?.message;
	if (typeof message === 'string' && message) return message;
	if (cause === undefined || cause === null) return 'no detail available';
	return String(cause) || 'no detail available';
}

/**
 * Close code and reason off a CloseEvent. Telling an auth rejection apart from a
 * 1006 transport drop is the whole diagnosis when a live stream goes quiet.
 */
function describeSocketClose(event: unknown): string {
	const code = (event as { code?: unknown } | null | undefined)?.code;
	const reason = (event as { reason?: unknown } | null | undefined)?.reason;
	const codeText = typeof code === 'number' ? String(code) : 'unknown';
	const reasonText = typeof reason === 'string' && reason ? ` ${reason}` : '';
	return `code ${codeText}${reasonText}`;
}

/** Decode a frame's payload. Binary frames arrive as ArrayBuffer once binaryType is set. */
export function decodeFrame(data: unknown): string | null {
	if (typeof data === 'string') return data;
	if (data instanceof ArrayBuffer) return textDecoder.decode(data);
	// TextDecoder accepts any view at runtime; the cast just picks one of its overloads.
	if (ArrayBuffer.isView(data)) return textDecoder.decode(data as Uint8Array);
	return null;
}

export class CapitalComTrigger implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Capital.com (Unofficial) Trigger',
		name: 'capitalComTrigger',
		icon: { light: 'file:capitalcom.svg', dark: 'file:capitalcom.dark.svg' },
		group: ['trigger'],
		version: 1,
		subtitle: '={{$parameter["stream"]}}',
		description: 'Stream live Capital.com market data over WebSocket',
		documentationUrl: 'https://github.com/SimonTarara62/capitalcom-n8n',
		defaults: { name: 'Capital.com (Unofficial) Trigger' },
		inputs: [],
		outputs: [NodeConnectionTypes.Main],
		credentials: [{ name: 'capitalComApi', required: true }],
		properties: [
			{
				displayName:
					'Unofficial community node — not affiliated with, endorsed by, or supported by Capital.com. Beta software; start with a demo account.',
				name: 'unofficialNotice',
				type: 'notice',
				default: '',
			},
			{
				displayName: 'Stream',
				name: 'stream',
				type: 'options',
				required: true,
				noDataExpression: true,
				options: [
					{ name: 'Candles', value: 'candles', description: 'OHLC candlestick updates' },
					{ name: 'Prices', value: 'prices', description: 'Live quote/tick updates' },
				],
				default: 'prices',
			},
			{
				displayName: 'EPICs',
				name: 'epics',
				type: 'string',
				required: true,
				default: '',
				placeholder: 'GOLD,SILVER',
				description: 'Comma-separated market EPICs to subscribe to (max 40)',
			},
			{
				displayName: 'Resolutions',
				name: 'resolutions',
				type: 'string',
				required: true,
				default: 'MINUTE',
				displayOptions: { show: { stream: ['candles'] } },
				description: 'Comma-separated candle resolutions (e.g. MINUTE, MINUTE_5, HOUR)',
			},
			{
				// Value saved by workflows from before 0.3.3, where this was a visible field.
				// The option of the same name under Options takes precedence when it is set.
				displayName: 'Emit All Messages (Legacy)',
				name: 'emitAllMessages',
				type: 'hidden',
				default: false,
			},
			{
				displayName: 'Options',
				name: 'options',
				type: 'collection',
				placeholder: 'Add option',
				default: {},
				options: [
					{
						displayName: 'Emit All Messages',
						name: 'emitAllMessages',
						type: 'boolean',
						default: false,
						description:
							'Whether to emit control messages (acks, ping replies) in addition to data',
					},
				],
			},
		],
	};

	async trigger(this: ITriggerFunctions): Promise<ITriggerResponse> {
		// n8n supplies `n8n-workflow`, and a release of it can come without an export. Without
		// this wait the trigger would connect and then neither ping nor reconnect, so it says
		// so now, when the workflow is activated.
		if (typeof sleep !== 'function') {
			throw new NodeOperationError(
				this.getNode(),
				'This n8n does not provide the wait the trigger needs to keep its connection open. The trigger did not start.',
				{
					description:
						'This needs a newer version of this node. Please report it with your n8n version.',
				},
			);
		}

		const stream = this.getNodeParameter('stream') as StreamKind;
		const epics = parseCsv(this.getNodeParameter('epics') as string);
		assertEpicCount(epics);
		const resolutions =
			stream === 'candles' ? parseCsv(this.getNodeParameter('resolutions', 'MINUTE') as string) : [];
		// n8n refuses to run a workflow whose required field is empty, so fail here, once
		// and with a reason, rather than on every message the stream would deliver.
		if (stream === 'candles') assertResolutions(resolutions);
		const options = this.getNodeParameter('options', {}) as { emitAllMessages?: boolean };
		const emitAll =
			options.emitAllMessages ?? (this.getNodeParameter('emitAllMessages', false) as boolean);

		const RECONNECT_BASE_MS = 2000;
		const RECONNECT_MAX_MS = 60_000;

		// One controller for the whole trigger lifetime. Aborting it detaches every
		// listener and breaks every background loop that is already running — but it
		// cannot by itself stop a connect() parked on the login round trip, so
		// connect() re-checks the signal after every await as well.
		const lifetime = new AbortController();
		let socket: WebSocket | undefined;
		let connection: AbortController | undefined;
		let attempts = 0;
		// Set when the server says the session has ended (close code 1008, or a message
		// carrying error.invalid.session.token): the CST of that session. The cached
		// session still looks young then, so the next connect() must log in again instead
		// of reusing it — but only while the cache still holds that very session, so that
		// attempts after a failed one do not each spend a login.
		let revokedCst: string | undefined;

		// The ping loop and the pause before a reconnect are started without being awaited.
		// If their wait fails, that is neither left as an unhandled rejection in n8n's
		// process nor taken for an abort: it is written to the log, and that loop ends.
		// After a failed ping wait the connection is still open, and a later close starts a
		// reconnect of its own, so the message claims no more than the one step.
		const reportFailedWait = (error: unknown): void => {
			const reason = error instanceof Error ? error.message : String(error);
			this.logger.error(
				`Capital.com Trigger: a wait failed (${reason}), so the ping or reconnect it was for will not happen`,
			);
		};

		/** Drop the current connection: detach its listeners, stop its ping loop, close its socket. */
		const supersede = (): void => {
			const previousSocket = socket;
			const previousConnection = connection;
			socket = undefined;
			connection = undefined;
			previousConnection?.abort(); // detach listeners first, so close() cannot re-enter them
			try {
				previousSocket?.close();
			} catch {
				/* already gone */
			}
		};

		const pingLoop = async (ws: WebSocket, tokens: WsTokens, signal: AbortSignal): Promise<void> => {
			for (;;) {
				if (!(await sleepUnlessAborted(PING_INTERVAL_MS, signal))) return;
				if (socket !== ws) return;
				try {
					ws.send(JSON.stringify(buildPing(tokens)));
				} catch {
					return; // the socket died — 'close' drives the reconnect
				}
			}
		};

		const scheduleReconnect = async (): Promise<void> => {
			if (lifetime.signal.aborted) return;
			const delay = Math.min(RECONNECT_BASE_MS * 2 ** attempts, RECONNECT_MAX_MS);
			attempts += 1;
			if (!(await sleepUnlessAborted(delay, lifetime.signal))) return;
			await connect().catch((error) => {
				this.logger.warn(`Capital.com Trigger reconnect failed: ${(error as Error).message}`);
				void scheduleReconnect().catch(reportFailedWait);
			});
		};

		const connect = async (): Promise<void> => {
			if (lifetime.signal.aborted) return;

			// Supersede anything still live before opening a new socket. A duplicate
			// authenticated connection to a broker is worse than a missed reconnect.
			supersede();

			// Every await below is a window in which closeFunction() can run, so the
			// lifetime signal is re-checked after each one.
			const client = await createClient(this);
			if (lifetime.signal.aborted) return;
			const renewed = revokedCst !== undefined;
			// The stream does not depend on the account: if the account selected with
			// Switch Account cannot be restored, it still connects on the session as it is.
			const session = await client.ensureLoggedIn({ replacing: revokedCst, accountOptional: true });
			if (lifetime.signal.aborted) return;
			revokedCst = undefined;
			// After a renewed login an open socket proves nothing yet: a session that is
			// revoked again straight away would otherwise reset the backoff on every round
			// and spend the broker's login allowance (20 per 5 minutes per API key).
			let proven = !renewed;
			const tokens: WsTokens = { cst: session.cst, securityToken: session.xSecurityToken };

			// Per-connection controller, chained to the trigger lifetime. Capital.com
			// authenticates every message (cst + securityToken travel in each payload),
			// so the native WebSocket's inability to set handshake headers is harmless.
			const conn = new AbortController();
			// { signal: conn.signal } detaches the chaining listener when this connection
			// ends, instead of leaving one on lifetime.signal per reconnect forever.
			lifetime.signal.addEventListener('abort', () => conn.abort(), {
				once: true,
				signal: conn.signal,
			});

			const ws = new WebSocket(WS_URL);
			ws.binaryType = 'arraybuffer'; // undici defaults to 'blob', which stringifies to "[object Blob]"
			socket = ws;
			connection = conn;

			ws.addEventListener(
				'open',
				() => {
					if (socket !== ws) return; // stale socket from a superseded connect()
					if (proven) attempts = 0; // reset backoff after a successful connection
					ws.send(JSON.stringify(buildSubscribeForStream(stream, epics, resolutions, tokens)));
					void pingLoop(ws, tokens, conn.signal).catch(reportFailedWait);
				},
				{ signal: conn.signal },
			);

			ws.addEventListener(
				'message',
				(event) => {
					if (socket !== ws) return;
					const raw = decodeFrame((event as MessageEvent).data);
					if (raw === null) {
						this.logger.warn('Capital.com Trigger dropped a frame in an unsupported format');
						return;
					}
					if (isSessionRevokedMessage(raw)) {
						this.logger.warn('Capital.com Trigger session is no longer valid; logging in again');
						revokedCst = tokens.cst;
						try {
							ws.close(); // 'close' drives the reconnect
						} catch {
							/* already gone */
						}
						return;
					}
					if (!proven) {
						proven = true;
						attempts = 0;
					}
					const message = selectEmit(raw, emitAll);
					if (message) this.emit([this.helpers.returnJsonArray([message as IDataObject])]);
				},
				{ signal: conn.signal },
			);

			ws.addEventListener(
				'close',
				(event) => {
					if (socket !== ws) return;
					this.logger.warn(`Capital.com Trigger socket closed (${describeSocketClose(event)})`);
					const { code, reason } = (event ?? {}) as { code?: unknown; reason?: unknown };
					if (isSessionRevokedClose(code, reason)) revokedCst = tokens.cst;
					socket = undefined;
					connection = undefined;
					conn.abort(); // stops this connection's ping loop and detaches its listeners
					if (!lifetime.signal.aborted) void scheduleReconnect().catch(reportFailedWait);
				},
				{ signal: conn.signal },
			);

			ws.addEventListener(
				'error',
				(event) => {
					if (socket === ws) {
						this.logger.warn(`Capital.com Trigger socket error: ${describeSocketError(event)}`);
					}
					// 'error' is followed by 'close', which handles the reconnect.
				},
				{ signal: conn.signal },
			);
		};

		await connect();

		const closeFunction = async (): Promise<void> => {
			lifetime.abort(); // cancels the ping loop, the backoff, and any in-flight connect()
			supersede(); // and closes the socket that is open right now, if any
		};

		return { closeFunction };
	}
}
