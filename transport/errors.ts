export class CapitalApiError extends Error {
	constructor(
		message: string,
		public readonly statusCode: number,
		public readonly errorCode?: string,
		public readonly body?: unknown,
	) {
		super(message);
		this.name = 'CapitalApiError';
	}
}

export class CapitalAuthError extends CapitalApiError {
	constructor(message: string, statusCode: number, body?: unknown) {
		super(message, statusCode, 'AUTH_FAILED', body);
		this.name = 'CapitalAuthError';
	}
}

/**
 * The session could not be put on the account selected with switchAccount, or that
 * could not be confirmed. Nothing may be sent on the session until an account is chosen.
 */
export class CapitalAccountError extends CapitalAuthError {
	constructor(message: string, statusCode: number, body?: unknown) {
		super(message, statusCode, body);
		this.name = 'CapitalAccountError';
	}
}

/** Port of the CLI's error-body parsing: errorCode > message > error > stringified > raw. */
export function extractErrorMessage(status: number, body: unknown): string {
	if (body && typeof body === 'object') {
		const obj = body as Record<string, unknown>;
		if (typeof obj.errorCode === 'string') return obj.errorCode;
		if (typeof obj.message === 'string') return obj.message;
		if (typeof obj.error === 'string') return obj.error;
		try {
			return JSON.stringify(obj);
		} catch {
			return `HTTP ${status}`;
		}
	}
	if (typeof body === 'string' && body.length > 0) {
		return body.length > 200 ? `${body.slice(0, 200)}...` : body;
	}
	return `HTTP ${status}`;
}

/** The broker refused a request because a rate limit was reached. Never retried automatically. */
export class CapitalRateLimitError extends CapitalApiError {
	constructor(message: string, statusCode: number, body?: unknown) {
		super(message, statusCode, 'RATE_LIMITED', body);
		this.name = 'CapitalRateLimitError';
	}
}

const TOO_MANY_REQUESTS = 'error.too-many.requests';
const INVALID_API_KEY = 'error.invalid.api.key';

/** The broker's own error code (`errorCode` in the response body), when it sent one. */
export function brokerErrorCode(body: unknown): string | undefined {
	if (body && typeof body === 'object') {
		const code = (body as Record<string, unknown>).errorCode;
		if (typeof code === 'string' && code) return code;
	}
	return undefined;
}

export function isRateLimited(status: number, body: unknown): boolean {
	return status === 429 || brokerErrorCode(body) === TOO_MANY_REQUESTS;
}

export type RateLimitedCall = 'read' | 'change' | 'login';

/**
 * Message for a request the broker refused with HTTP 429 or `error.too-many.requests`.
 * A call that changes something is not safe to repeat blindly: the answer does not
 * prove that the broker did nothing, so the message sends the reader to check first.
 */
export function rateLimitMessage(status: number, body: unknown, call: RateLimitedCall): string {
	const head = `HTTP ${status}: ${brokerErrorCode(body) ?? TOO_MANY_REQUESTS}. The broker's rate limit was reached`;
	if (call === 'login') {
		return `${head}: logins are limited to 1 per second and 20 per 5 minutes per API key, shared by everything that uses the key. Wait before logging in again.`;
	}
	if (call === 'change') {
		return `${head}. The request may already have been processed: check your positions and orders before sending it again.`;
	}
	return `${head}. Wait before sending the request again.`;
}

/**
 * `<prefix>: 401 (error.invalid.details)`, keeping the broker's code so the reader can
 * tell a wrong password from a missing key. Without a code the status stands alone.
 */
export function authFailureMessage(prefix: string, status: number, body: unknown): string {
	const code = brokerErrorCode(body);
	if (!code) return `${prefix}: ${status}`;
	const base = `${prefix}: ${status} (${code})`;
	if (code === INVALID_API_KEY) {
		return `${base}. The API key does not exist or is paused. A rejected key is not checked again for up to a minute, so wait before logging in again.`;
	}
	return base;
}
