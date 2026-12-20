import { NodeOperationError, type INode } from 'n8n-workflow';
import {
	MAX_IDENTIFIER_LENGTH,
	identifierProblem,
	itemPath,
} from '../../nodes/CapitalCom/paths';

const node = { name: 'Capital.com (Unofficial)' } as unknown as INode;

const NOTHING_SENT = 'Nothing was sent to the broker.';

describe('itemPath: a value that is one path segment', () => {
	it('joins the collection and the identifier', () => {
		expect(itemPath(node, '/positions', ['Deal ID', 'D1'])).toBe('/positions/D1');
	});

	it('joins several identifiers in the order given', () => {
		expect(itemPath(node, '/watchlists', ['Watchlist', 'w1'], ['EPIC', 'GOLD'])).toBe(
			'/watchlists/w1/GOLD',
		);
	});

	it.each([
		'GOLD',
		'CS.D.GOLD.CFD.IP',
		'o_98c0de50-9cd5-4481-8d81-890c525eeb49',
		'00601-0001',
		'hierarchy_v1.commodities',
		'a.b',
		'.a',
		'a..b',
		'...',
		'a b',
		' GOLD ',
		'ä€',
		'a?b#c&d=e+f;g:h@i',
		"a'b(c)!*~",
		'x'.repeat(MAX_IDENTIFIER_LENGTH),
	])('encodes %j exactly as before', (value) => {
		expect(itemPath(node, '/markets', ['EPIC', value])).toBe(`/markets/${encodeURIComponent(value)}`);
	});

	it('encodes the characters that have a meaning in a URL', () => {
		expect(itemPath(node, '/markets', ['EPIC', 'A B+C?d#e'])).toBe('/markets/A%20B%2BC%3Fd%23e');
	});

	// An expression in a text field can give a number, for example a watchlist ID read from JSON.
	it('writes a finite number as text, as before', () => {
		expect(itemPath(node, '/watchlists', ['Watchlist', 123456789])).toBe('/watchlists/123456789');
		expect(itemPath(node, '/watchlists', ['Watchlist', 0])).toBe('/watchlists/0');
	});
});

const REFUSED: Array<[label: string, value: unknown, reason: string]> = [
	['an empty value', '', 'must not be empty'],
	['spaces only', '   ', 'must not be empty'],
	['a tab only', '\t', 'must not be empty'],
	['a no-break space only', '\u00a0', 'must not be empty'],
	['one dot', '.', 'must not be "." or ".."'],
	['two dots', '..', 'must not be "." or ".."'],
	['one dot with spaces around', ' . ', 'must not be "." or ".."'],
	['two dots with spaces around', ' .. ', 'must not be "." or ".."'],
	['two dots with line breaks around', '\n..\n', 'must not be "." or ".."'],
	['a slash', 'a/b', 'must not contain a slash or backslash'],
	['only a slash', '/', 'must not contain a slash or backslash'],
	['dots and a slash', '../x', 'must not contain a slash or backslash'],
	['a backslash', 'a\\b', 'must not contain a slash or backslash'],
	['dots and a backslash', '..\\x', 'must not contain a slash or backslash'],
	['encoded dots', '%2e%2e', 'must not contain a percent sign'],
	['an encoded slash', 'a%2Fb', 'must not contain a percent sign'],
	['a percent sign', '100%', 'must not contain a percent sign'],
	['a line break', 'a\nb', 'must not contain line breaks or other invisible characters'],
	['a line break at the end', 'GOLD\n', 'must not contain line breaks or other invisible characters'],
	['a carriage return', 'a\rb', 'must not contain line breaks or other invisible characters'],
	['a NUL character', 'a\u0000b', 'must not contain line breaks or other invisible characters'],
	['a DEL character', 'a\u007fb', 'must not contain line breaks or other invisible characters'],
	['a zero-width space', 'a\u200bb', 'must not contain line breaks or other invisible characters'],
	['a no-break space inside', 'a\u00a0b', 'must not contain line breaks or other invisible characters'],
	['a line separator', 'a\u2028b', 'must not contain line breaks or other invisible characters'],
	['half of a surrogate pair', 'a\ud800', 'must not contain line breaks or other invisible characters'],
	[
		'more than the allowed length',
		'x'.repeat(MAX_IDENTIFIER_LENGTH + 1),
		`must not be longer than ${MAX_IDENTIFIER_LENGTH} characters`,
	],
	['undefined', undefined, 'must be text'],
	['null', null, 'must be text'],
	['a boolean', true, 'must be text'],
	['an object', { value: 'D1' }, 'must be text'],
	['a list', ['D1'], 'must be text'],
	['not a number', Number.NaN, 'must be text'],
	['infinity', Number.POSITIVE_INFINITY, 'must be text'],
];

describe('itemPath: a value that is not one path segment', () => {
	it.each(REFUSED)('refuses %s', (_label, value, reason) => {
		let thrown: unknown;
		try {
			itemPath(node, '/positions', ['Deal ID', value]);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(NodeOperationError);
		expect((thrown as NodeOperationError).message).toBe(`Deal ID ${reason}. ${NOTHING_SENT}`);
	});

	it.each(REFUSED)('identifierProblem gives the reason for %s', (_label, value, reason) => {
		expect(identifierProblem(value)).toBe(reason);
	});

	it('identifierProblem gives nothing for a normal value', () => {
		expect(identifierProblem('GOLD')).toBeUndefined();
		expect(identifierProblem(123456789)).toBeUndefined();
	});

	it('names the field whose value is refused, also when it is not the first', () => {
		expect(() => itemPath(node, '/watchlists', ['Watchlist', 'w1'], ['EPIC', '..'])).toThrow(
			`EPIC must not be "." or "..". ${NOTHING_SENT}`,
		);
		expect(() => itemPath(node, '/watchlists', ['Watchlist', '..'], ['EPIC', 'GOLD'])).toThrow(
			`Watchlist must not be "." or "..". ${NOTHING_SENT}`,
		);
	});

	it('leaves the value out of the message and says how to give it', () => {
		let thrown: NodeOperationError | undefined;
		try {
			itemPath(node, '/positions', ['Deal ID', 'UNREADABLE/VALUE']);
		} catch (error) {
			thrown = error as NodeOperationError;
		}
		expect(thrown?.message).not.toContain('UNREADABLE');
		expect(thrown?.description).not.toContain('UNREADABLE');
		expect(thrown?.description).toMatch(/as the broker returns it/);
	});

	it('the limit is 1000 characters', () => {
		expect(MAX_IDENTIFIER_LENGTH).toBe(1000);
	});
});

describe('itemPath: an accepted value stays one segment when the address is parsed', () => {
	// The characters that have a meaning in an address or look like one, plus a few plain ones.
	const ALPHABET = [
		'.', '/', '\\', '%', '2', 'e', 'E', 'f', 'F', ' ', '\t', '\n', '?', '#', ';', ':', '@', '&',
		'=', '+', 'a', 'Z', '_', '-', '~', 'ä', '\u00a0', '\u200b', '\u3002', '\uff0e', '\uff0f',
	];

	/** Every value of one or two characters, then longer ones from a fixed pseudo-random row. */
	function samples(): string[] {
		const out: string[] = [];
		for (const a of ALPHABET) {
			out.push(a);
			for (const b of ALPHABET) out.push(a + b);
		}
		let seed = 1;
		const next = () => {
			seed = (seed * 1103515245 + 12345) % 2147483648;
			return seed;
		};
		for (let n = 0; n < 5000; n++) {
			let value = '';
			const length = 3 + (next() % 5);
			for (let k = 0; k < length; k++) value += ALPHABET[next() % ALPHABET.length];
			out.push(value);
		}
		return out;
	}

	it('for every sample: refused, or sent as exactly the segments that were given', () => {
		let accepted = 0;
		let refused = 0;
		for (const value of samples()) {
			if (identifierProblem(value) !== undefined) {
				refused += 1;
				expect(() => itemPath(node, '/watchlists', ['Watchlist', value])).toThrow(NOTHING_SENT);
				continue;
			}
			accepted += 1;
			const path = itemPath(node, '/watchlists', ['Watchlist', value], ['EPIC', value]);
			const parsed = new URL(`https://broker.invalid/api/v1${path}`);
			const segments = parsed.pathname.split('/');
			expect(parsed.pathname).toBe(`/api/v1${path}`);
			expect(parsed.search).toBe('');
			expect(parsed.hash).toBe('');
			expect(segments).toHaveLength(6);
			expect(segments.slice(0, 4)).toEqual(['', 'api', 'v1', 'watchlists']);
			expect(decodeURIComponent(segments[4])).toBe(value);
			expect(decodeURIComponent(segments[5])).toBe(value);
		}
		expect(accepted).toBeGreaterThan(500);
		expect(refused).toBeGreaterThan(500);
	});
});
