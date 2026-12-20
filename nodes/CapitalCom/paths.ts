import { NodeOperationError, type INode } from 'n8n-workflow';

/** Far above every identifier of the broker, far below the limit of a URL. */
export const MAX_IDENTIFIER_LENGTH = 1000;

// Control, format, unassigned and surrogate characters, line and paragraph separators, and
// every space except the plain one.
const INVISIBLE = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

/** An expression in a text field can give a number; it is written as text, as it always was. */
function asText(value: unknown): unknown {
	return typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
}

/**
 * Why a value cannot be one segment of a request path; nothing if it can.
 *
 * This is no list of allowed characters, because the broker does not document the form of
 * its identifiers. A slash and a percent sign are refused and not encoded, because servers
 * do not agree on what an encoded one means.
 */
export function identifierProblem(value: unknown): string | undefined {
	const text = asText(value);
	if (typeof text !== 'string') return 'must be text';
	const trimmed = text.trim();
	if (trimmed === '') return 'must not be empty';
	if (trimmed === '.' || trimmed === '..') return 'must not be "." or ".."';
	if (text.includes('/') || text.includes('\\')) return 'must not contain a slash or backslash';
	if (text.includes('%')) return 'must not contain a percent sign';
	if (INVISIBLE.test(text)) return 'must not contain line breaks or other invisible characters';
	if (text.length > MAX_IDENTIFIER_LENGTH) {
		return `must not be longer than ${MAX_IDENTIFIER_LENGTH} characters`;
	}
	return undefined;
}

/**
 * The path of an item: `itemPath(node, '/positions', ['Deal ID', 'D1'])` is `/positions/D1`.
 *
 * Every request path with an identifier is built here, before anything is sent. Each
 * identifier comes with the name its field has in the editor. Special characters are
 * encoded. A value that cannot be an identifier is refused with a message that names the
 * field and leaves the value out: it can be long or unreadable.
 */
export function itemPath(
	node: INode,
	collection: string,
	...identifiers: Array<[field: string, value: unknown]>
): string {
	const segments = identifiers.map(([field, value]) => {
		const problem = identifierProblem(value);
		if (problem) {
			throw new NodeOperationError(node, `${field} ${problem}. Nothing was sent to the broker.`, {
				description:
					'This value is one part of the request address. Give it exactly as the broker returns it, for example from the output of an earlier node.',
			});
		}
		return encodeURIComponent(asText(value) as string);
	});
	return [collection, ...segments].join('/');
}
