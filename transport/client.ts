import { apiBaseUrl } from './urls';
import {
	authFailureMessage,
	brokerErrorCode,
	CapitalAccountError,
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
const ACCOUNT_ALREADY_ACTIVE = 'error.not-different.accountId';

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
	/**
	 * Send on whatever account the session is on, without selecting the remembered one
	 * first. Only for reads that do not depend on the account, such as GET /accounts.
	 */
	anyAccount?: boolean;
}

export interface EnsureLoggedInOptions {
	force?: boolean;
	replacing?: string;
	accountOptional?: boolean;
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
	/**
	 * The renewal of the latest switchAccount. While it is the one in flight, others
	 * wait for it as for a login, but its failure is its own: a refused switch says
	 * nothing about their requests. Compared by identity, so nothing has to be cleared.
	 */
	private switchRenewal: Promise<SessionTokens> | null = null;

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

	/**
	 * Logs in, whatever the cache holds. The account selected with switchAccount is
	 * selected again on the new session.
	 */
	async login(): Promise<SessionTokens> {
		return this.session({ force: true });
	}

	/** A login that puts the new session on the selected account, if there is one. */
	private loginOnSelection(): Promise<SessionTokens> {
		const selected = this.store.get()?.selectedAccountId;
		return this.renew(() => (selected ? this.loginOnAccount(selected) : this.performLogin()));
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
		// The selection outlives the session it was made in.
		const selected = this.store.get()?.selectedAccountId;
		if (selected) tokens.selectedAccountId = selected;
		this.store.set(tokens);
		return tokens;
	}

	/**
	 * Logs in and puts the new session on `accountId`. A new session starts on the
	 * default account, so the wanted one is selected and then read back with
	 * GET /session. Throws CapitalAuthError when that cannot be done or confirmed: no
	 * request may be sent on the session then.
	 */
	private async loginOnAccount(accountId: string): Promise<SessionTokens> {
		const tokens = await this.putOnAccount(await this.performLogin(), accountId, false);
		if (!tokens) throw new CapitalAuthError('Authentication failed: the new session was not accepted', 401);
		return tokens;
	}

	/**
	 * Puts a cached session that is alive, but not on the selected account, back on it.
	 * That is the state a failed attempt leaves behind; trying again costs no login. If
	 * the session turns out to have ended, a new login takes its place.
	 */
	private async backOnAccount(cached: SessionTokens, accountId: string): Promise<SessionTokens> {
		return (await this.putOnAccount(cached, accountId, true)) ?? this.loginOnAccount(accountId);
	}

	/**
	 * Selects `accountId` on the session of `tokens` and reads it back. These calls go
	 * straight to the requester: they are part of the renewal that request() waits for,
	 * and must never start a renewal of their own. With `mayHaveEnded`, a 401 resolves
	 * to null instead of failing: the session has ended and the caller can log in.
	 */
	private async putOnAccount(
		tokens: SessionTokens,
		accountId: string,
		mayHaveEnded: boolean,
	): Promise<SessionTokens | null> {
		if (tokens.accountId === accountId) return tokens;

		const ended = (res: HttpResponse): boolean => mayHaveEnded && res.statusCode === 401;
		const refused = (res: HttpResponse): CapitalApiError => {
			if (isRateLimited(res.statusCode, res.body)) {
				return new CapitalRateLimitError(rateLimitMessage(res.statusCode, res.body, 'read'), res.statusCode, res.body);
			}
			return new CapitalAccountError(
				`Authentication failed: account ${accountId} could not be selected for the session ` +
					`(${extractErrorMessage(res.statusCode, res.body)}). Nothing was sent on another account. ` +
					'Select an account with Switch Account, then repeat the request.',
				res.statusCode,
				res.body,
			);
		};

		const switched = await this.requester({
			method: 'PUT',
			url: this.url('/session'),
			headers: this.authHeaders(tokens),
			body: { accountId },
		});
		if (ended(switched)) return null;
		// "Not different" means the session is on the account already; the read-back decides.
		if (switched.statusCode >= 400 && brokerErrorCode(switched.body) !== ACCOUNT_ALREADY_ACTIVE) {
			throw refused(switched);
		}

		const session = await this.requester({
			method: 'GET',
			url: this.url('/session'),
			headers: this.authHeaders(tokens),
		});
		if (ended(session)) return null;
		if (session.statusCode >= 400) throw refused(session);

		const reported =
			session.body && typeof session.body === 'object'
				? (session.body as Record<string, unknown>).accountId
				: undefined;
		const active = typeof reported === 'string' ? reported : undefined;
		// Where the session really is, whatever was asked for. The selection stays. If
		// another client put a newer session in the store meanwhile, that one is left alone.
		const stored = this.store.get();
		const sameSession = !stored || stored.cst === tokens.cst;
		const current: SessionTokens = {
			...(stored && sameSession ? stored : tokens),
			accountId: active,
			lastUsedAt: this.now(),
		};
		if (sameSession) this.store.set(current);
		if (active !== accountId) {
			throw new CapitalAccountError(
				`Authentication failed: the broker reports account ${active ?? '(unknown)'} as active ` +
					`instead of account ${accountId}. Nothing was sent on another account. ` +
					'Select an account with Switch Account, then repeat the request.',
				401,
				session.body,
			);
		}
		return current;
	}

	/**
	 * A new session for a request that was answered 401 on `stale`. Requests that fail
	 * together share one login: the first starts it, the others wait for it, and one
	 * whose answer arrives after the login has finished takes the session already there.
	 */
	private async renewAfterRejection(stale: SessionTokens, anyAccount: boolean): Promise<SessionTokens> {
		for (;;) {
			const inFlight = this.renewal;
			if (!inFlight) break;
			// A login or restore in flight is shared; request() checks its account.
			if (inFlight !== this.switchRenewal) return inFlight;
			await inFlight.catch(() => undefined);
		}
		const current = this.store.get();
		if (current && current.cst !== stale.cst && !this.isExpired(current)) return current;
		const accountId = anyAccount ? undefined : (stale.selectedAccountId ?? stale.accountId);
		return this.renew(() => (accountId ? this.loginOnAccount(accountId) : this.performLogin()));
	}

	private isExpired(tokens: SessionTokens): boolean {
		return this.now() - tokens.lastUsedAt >= SESSION_MAX_AGE_MS;
	}

	/**
	 * Returns the cached session while it looks alive, otherwise logs in. Waits for a
	 * login that is in flight. The session it returns is on the account selected with
	 * switchAccount, if one was selected.
	 *
	 * - `replacing`: the CST of a session the broker has ended (a stream closed with code
	 *   1008). The cache is skipped only while it still holds that session, so repeated
	 *   attempts after a failure do not each cost a login.
	 * - `force`: skip the cache whatever it holds.
	 * - `accountOptional`: for a caller that does not depend on the account (the price
	 *   stream). If the broker refuses the selected account, the session is returned as
	 *   it is instead of failing; requests still refuse to use it.
	 */
	async ensureLoggedIn(options: EnsureLoggedInOptions = {}): Promise<SessionTokens> {
		const session = this.session({ force: options.force, replacing: options.replacing });
		if (!options.accountOptional) return session;
		return session.catch((error: unknown) => {
			// Only a refusal counts: the broker said no to the account (a 4xx other than
			// 401). After an answer that leaves the outcome open, the next attempt may
			// succeed and costs no login, so failing here is the better choice.
			const refused =
				error instanceof CapitalAccountError &&
				error.statusCode >= 400 &&
				error.statusCode < 500 &&
				error.statusCode !== 401;
			const cached = this.store.get();
			return refused && cached && !this.isExpired(cached) ? cached : Promise.reject(error);
		});
	}

	/**
	 * `anyAccount` takes the session on whatever account it is: for reads that do not
	 * depend on the account, so that a selection that can no longer be restored does not
	 * stand in the way of listing the accounts to choose from.
	 */
	private async session(options: {
		force?: boolean;
		replacing?: string;
		anyAccount?: boolean;
	}): Promise<SessionTokens> {
		let force = options.force === true;
		for (;;) {
			// Wait for whatever is in flight, then judge the result from the store: the
			// renewal may have been somebody else's kind (a login without the account, a
			// switch), so its tokens are not taken on trust.
			const inFlight = this.renewal;
			if (inFlight) {
				const before = this.store.get()?.cst;
				if (options.anyAccount || inFlight === this.switchRenewal) await inFlight.catch(() => undefined);
				else await inFlight; // a login that fails is this caller's failure too
				// A new session that arrived meanwhile is as new as a forced login would be.
				if (this.store.get()?.cst !== before) force = false;
				continue;
			}
			const cached = this.store.get();
			const replace = force || (options.replacing !== undefined && cached?.cst === options.replacing);
			if (cached && !replace && !this.isExpired(cached)) {
				const selected = cached.selectedAccountId;
				if (options.anyAccount || !selected || cached.accountId === selected) return cached;
				return this.renew(() => this.backOnAccount(cached, selected));
			}
			// No await since the check above, so the renewal started here is this caller's own.
			if (options.anyAccount) return this.renew(() => this.performLogin());
			return this.loginOnSelection();
		}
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
		if (options.anyAccount && method !== 'GET') {
			throw new CapitalApiError('anyAccount is for GET requests only: nothing was sent', 400);
		}
		const retryOnAuth = options.retryOnAuth ?? true;
		let tokens = await this.session({ anyAccount: options.anyAccount });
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
				tokens = await this.renewAfterRejection(tokens, options.anyAccount === true);
				if (options.anyAccount) continue;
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

	/**
	 * Selects an account and remembers the choice: every later login selects it again
	 * before a request is sent, until another account is chosen here.
	 *
	 * The switch runs like a login: one at a time, and requests that arrive meanwhile
	 * wait for it and then go out on the new selection. It does not need the remembered
	 * account to be restorable, so it is also the way out when that one is gone. If the
	 * cached session has ended at the broker, it logs in once and switches on the new
	 * session; that is safe to repeat, because the call names its account.
	 */
	async switchAccount(accountId: string): Promise<unknown> {
		while (this.renewal) await this.renewal.catch(() => undefined);

		let body: unknown;
		const switched = this.renew(async () => {
			const ok = await this.rateLimiter.acquire('global');
			if (!ok) throw new CapitalApiError('Rate limit timeout', 429);

			const cached = this.store.get();
			let tokens = cached && !this.isExpired(cached) ? cached : await this.performLogin();
			let res = await this.putAccount(tokens, accountId);
			if (res.statusCode === 401 && tokens === cached) {
				tokens = await this.performLogin();
				res = await this.putAccount(tokens, accountId);
			}

			const alreadyActive = brokerErrorCode(res.body) === ACCOUNT_ALREADY_ACTIVE;
			if (res.statusCode >= 400 && !alreadyActive) {
				const limited = isRateLimited(res.statusCode, res.body);
				// A 4xx is a refusal: nothing changed. Anything else leaves the outcome open.
				if (limited || res.statusCode >= 500) this.forgetAccount(tokens);
				if (limited) {
					throw new CapitalRateLimitError(rateLimitMessage(res.statusCode, res.body, 'read'), res.statusCode, res.body);
				}
				if (res.statusCode === 401 || res.statusCode === 403) {
					throw new CapitalAuthError(
						authFailureMessage('Authentication failed', res.statusCode, res.body),
						res.statusCode,
						res.body,
					);
				}
				throw new CapitalApiError(extractErrorMessage(res.statusCode, res.body), res.statusCode, undefined, res.body);
			}

			// The broker refuses a switch to the account that is already active. That is
			// the state the caller asked for, and the choice still has to be remembered.
			body = alreadyActive ? { accountId, alreadyActive: true } : res.body;
			const current: SessionTokens = {
				...tokens,
				accountId,
				selectedAccountId: accountId,
				lastUsedAt: this.now(),
			};
			this.store.set(current);
			return current;
		});
		this.switchRenewal = switched;
		await switched;
		return body;
	}

	private putAccount(tokens: SessionTokens, accountId: string): Promise<HttpResponse> {
		return this.requester({
			method: 'PUT',
			url: this.url('/session'),
			headers: this.authHeaders(tokens),
			body: { accountId },
		}).catch((error: unknown) => {
			// No answer at all: the broker may or may not have switched.
			this.forgetAccount(tokens);
			return Promise.reject(error);
		});
	}

	/**
	 * Marks the account of a session as not known, after a switch whose outcome is open.
	 * The next request then selects the remembered account and reads it back first.
	 */
	private forgetAccount(tokens: SessionTokens): void {
		const stored = this.store.get();
		if (stored && stored.cst === tokens.cst) this.store.set({ ...stored, accountId: undefined });
	}
}
