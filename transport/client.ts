import { apiBaseUrl } from './urls';
import {
	authFailureMessage,
	CapitalApiError,
	CapitalAuthError,
	CapitalRateLimitError,
	extractErrorMessage,
	isRateLimited,
	rateLimitMessage,
} from './errors';
import { RateLimiter, type RateLimitKind } from './rateLimit';
import type {
	CapitalCredentials,
	Clock,
	HttpMethod,
	HttpResponse,
	Requester,
	SessionStore,
	SessionTokens,
} from './types';

const SESSION_MAX_AGE_MS = 540_000; // 9 minutes, matching the CLI
const USER_AGENT = 'n8n-nodes-capitalcom (+https://github.com/SimonTarara62/capitalcom-n8n)';

export interface CapitalClientOptions {
	credentials: CapitalCredentials;
	requester: Requester;
	store: SessionStore;
	rateLimiter?: RateLimiter;
	now?: Clock;
}

export interface RequestOptions {
	body?: unknown;
	qs?: Record<string, unknown>;
	retryOnAuth?: boolean;
}

/** Case-insensitive header read (n8n/undici lower-case header names). */
function header(headers: Record<string, string>, name: string): string | undefined {
	const target = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === target) return v;
	}
	return undefined;
}

/** Exported for unit-testing; determines which rate-limit bucket to use. */
export function rateLimitKind(method: HttpMethod, path: string): RateLimitKind {
	const isWrite = method === 'POST' || method === 'PUT' || method === 'DELETE';
	// Only POST /session (login) needs the session-scoped bucket; PUT /session
	// (switchAccount) and DELETE /session (logout) are ordinary API calls.
	if (method === 'POST' && path.startsWith('/session')) return 'session';
	if (isWrite && (path.startsWith('/positions') || path.startsWith('/workingorders'))) return 'trading';
	return 'global';
}

export class CapitalClient {
	private readonly creds: CapitalCredentials;
	private readonly requester: Requester;
	private readonly store: SessionStore;
	private readonly rateLimiter: RateLimiter;
	private readonly now: Clock;
	/**
	 * The login that is in flight, together with putting the new session back on its
	 * account. While it is set no request is sent: a new session starts on the default
	 * account, and a request sent before the switch has finished would land there.
	 */
	private renewal: Promise<SessionTokens> | null = null;

	constructor(opts: CapitalClientOptions) {
		this.creds = opts.credentials;
		this.requester = opts.requester;
		this.store = opts.store;
		this.rateLimiter = opts.rateLimiter ?? new RateLimiter();
		this.now = opts.now ?? (() => Date.now());
	}

	private url(path: string): string {
		return `${apiBaseUrl(this.creds.environment)}${path}`;
	}

	private baseHeaders(): Record<string, string> {
		return {
			'Content-Type': 'application/json',
			Accept: 'application/json',
			'User-Agent': USER_AGENT,
			'X-CAP-API-KEY': this.creds.apiKey,
		};
	}

	/** Logs in. Callers that arrive while a login is in flight share its session. */
	async login(): Promise<SessionTokens> {
		return this.renew(() => this.performLogin());
	}

	private renew(work: () => Promise<SessionTokens>): Promise<SessionTokens> {
		if (this.renewal) return this.renewal;
		const renewal = work().finally(() => {
			if (this.renewal === renewal) this.renewal = null;
		});
		this.renewal = renewal;
		return renewal;
	}

	private async performLogin(): Promise<SessionTokens> {
		const ok = await this.rateLimiter.acquire('session');
		if (!ok) throw new CapitalApiError('Rate limit timeout on login', 429);

		const res = await this.requester({
			method: 'POST',
			url: this.url('/session'),
			headers: this.baseHeaders(),
			body: {
				identifier: this.creds.identifier,
				password: this.creds.password,
				encryptedPassword: false,
			},
		});

		if (isRateLimited(res.statusCode, res.body)) {
			throw new CapitalRateLimitError(rateLimitMessage(res.statusCode, res.body, 'login'), res.statusCode, res.body);
		}
		if (res.statusCode >= 400) {
			throw new CapitalAuthError(authFailureMessage('Login failed', res.statusCode, res.body), res.statusCode, res.body);
		}

		const cst = header(res.headers, 'CST');
		const xSecurityToken = header(res.headers, 'X-SECURITY-TOKEN');
		if (!cst || !xSecurityToken) {
			throw new CapitalAuthError('Login response missing required tokens', res.statusCode, res.body);
		}

		const accountId =
			res.body && typeof res.body === 'object'
				? (res.body as Record<string, unknown>).currentAccountId
				: undefined;

		const tokens: SessionTokens = {
			cst,
			xSecurityToken,
			lastUsedAt: this.now(),
			accountId: typeof accountId === 'string' ? accountId : undefined,
		};
		this.store.set(tokens);
		return tokens;
	}

	/**
	 * Logs in and puts the new session on `accountId`, the account the ended session was
	 * on. A new session starts on the default account, so the previous one is selected
	 * again and then read back with GET /session. Throws CapitalAuthError when that
	 * cannot be done or confirmed: the caller must not send its request again then.
	 */
	private async loginOnAccount(accountId: string): Promise<SessionTokens> {
		const fresh = await this.performLogin();
		if (fresh.accountId === accountId) return fresh;

		const notRenewed = (res: HttpResponse): CapitalApiError => {
			if (isRateLimited(res.statusCode, res.body)) {
				return new CapitalRateLimitError(rateLimitMessage(res.statusCode, res.body, 'read'), res.statusCode, res.body);
			}
			return new CapitalAuthError(
				`Authentication failed: the session has ended and could not be renewed on account ${accountId} ` +
					`(${extractErrorMessage(res.statusCode, res.body)}). The request was not sent again.`,
				res.statusCode,
				res.body,
			);
		};

		// These calls go straight to the requester: they are part of the renewal that
		// request() waits for, and must never start a renewal of their own.
		const switched = await this.requester({
			method: 'PUT',
			url: this.url('/session'),
			headers: this.authHeaders(fresh),
			body: { accountId },
		});
		if (switched.statusCode >= 400) throw notRenewed(switched);

		const session = await this.requester({
			method: 'GET',
			url: this.url('/session'),
			headers: this.authHeaders(fresh),
		});
		if (session.statusCode >= 400) throw notRenewed(session);

		const reported =
			session.body && typeof session.body === 'object'
				? (session.body as Record<string, unknown>).accountId
				: undefined;
		const active = typeof reported === 'string' ? reported : undefined;
		const tokens: SessionTokens = { ...fresh, accountId: active, lastUsedAt: this.now() };
		this.store.set(tokens); // where the session really is, whatever was asked for
		if (active !== accountId) {
			throw new CapitalAuthError(
				`Authentication failed: the session was renewed, but the broker reports account ${active ?? '(unknown)'} ` +
					`as active instead of account ${accountId}. The request was not sent again.`,
				401,
				session.body,
			);
		}
		return tokens;
	}

	/**
	 * A new session for a request that was answered 401 on `stale`. Requests that fail
	 * together share one login: the first starts it, the others wait for it, and one
	 * whose answer arrives after the login has finished takes the session already there.
	 */
	private async renewAfterRejection(stale: SessionTokens): Promise<SessionTokens> {
		if (this.renewal) return this.renewal;
		const current = this.store.get();
		if (current && current.cst !== stale.cst && !this.isExpired(current)) return current;
		const accountId = stale.accountId;
		return this.renew(() => (accountId ? this.loginOnAccount(accountId) : this.performLogin()));
	}

	private isExpired(tokens: SessionTokens): boolean {
		return this.now() - tokens.lastUsedAt >= SESSION_MAX_AGE_MS;
	}

	/**
	 * Returns the cached session while it looks alive, otherwise logs in. Waits for a
	 * login that is in flight and returns its session.
	 * `force` skips the cache: for a caller that was told by the broker that the
	 * session has ended (a stream closed with code 1008), where the age says nothing.
	 */
	async ensureLoggedIn(options: { force?: boolean } = {}): Promise<SessionTokens> {
		if (this.renewal) return this.renewal;
		const cached = this.store.get();
		if (!options.force && cached && !this.isExpired(cached)) return cached;
		return this.login();
	}

	private authHeaders(tokens: SessionTokens): Record<string, string> {
		return {
			...this.baseHeaders(),
			CST: tokens.cst,
			'X-SECURITY-TOKEN': tokens.xSecurityToken,
		};
	}

	/**
	 * Sends one request. On 401 it logs in again once and sends the request once more,
	 * but only on the account the request was first sent on: a retried order must never
	 * land on another account. 403 is retried for GET only, as before, and calls to
	 * /session that change something are never retried.
	 */
	async request(method: HttpMethod, path: string, options: RequestOptions = {}): Promise<unknown> {
		const retryOnAuth = options.retryOnAuth ?? true;
		let tokens = await this.ensureLoggedIn();
		let authRetried = false;

		const kind = rateLimitKind(method, path);
		const ok = await this.rateLimiter.acquire(kind);
		if (!ok) throw new CapitalApiError('Rate limit timeout', 429);

		for (;;) {
			const res: HttpResponse = await this.requester({
				method,
				url: this.url(path),
				headers: this.authHeaders(tokens),
				body: options.body,
				qs: options.qs,
			});

			if (res.statusCode === 401 || res.statusCode === 403) {
				const isGet = method === 'GET';
				const retryable =
					retryOnAuth &&
					!authRetried &&
					(isGet || (res.statusCode === 401 && !path.startsWith('/session')));
				if (!retryable) {
					throw new CapitalAuthError(
						authFailureMessage('Authentication failed', res.statusCode, res.body),
						res.statusCode,
						res.body,
					);
				}
				authRetried = true;
				const sentOn = tokens.accountId;
				tokens = await this.renewAfterRejection(tokens);
				if (!sentOn && !isGet) {
					throw new CapitalAuthError(
						'Authentication failed: the session has ended and was renewed, but the account the request ' +
							'was sent on is not known, so the request was not sent again. Check the active account and repeat it.',
						res.statusCode,
						res.body,
					);
				}
				if (sentOn && tokens.accountId !== sentOn) {
					throw new CapitalAuthError(
						`Authentication failed: the session was renewed, but the active account is now ` +
							`${tokens.accountId ?? '(unknown)'} instead of account ${sentOn}. The request was not sent again.`,
						res.statusCode,
						res.body,
					);
				}
				continue;
			}

			if (isRateLimited(res.statusCode, res.body)) {
				// Never sent again from here: the broker's limit is the caller's to wait out.
				const call = kind === 'trading' ? 'change' : 'read';
				throw new CapitalRateLimitError(rateLimitMessage(res.statusCode, res.body, call), res.statusCode, res.body);
			}

			if (res.statusCode >= 400) {
				throw new CapitalApiError(extractErrorMessage(res.statusCode, res.body), res.statusCode, undefined, res.body);
			}

			// Refresh last-used so the cached session stays warm — unless the session was
			// renewed or switched while this request was out: the newer one must stay.
			const current = this.store.get();
			if (current && current.cst === tokens.cst) {
				this.store.set({ ...current, lastUsedAt: this.now() });
			}
			return res.body;
		}
	}

	async switchAccount(accountId: string): Promise<unknown> {
		const body = await this.request('PUT', '/session', { body: { accountId } });
		const cached = this.store.get();
		if (cached) this.store.set({ ...cached, accountId, lastUsedAt: this.now() });
		return body;
	}
}
