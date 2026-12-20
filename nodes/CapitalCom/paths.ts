import { NodeOperationError, type IExecuteFunctions } from 'n8n-workflow';

/** Far above every identifier of the broker, far below the limit of a URL. */
export const MAX_IDENTIFIER_LENGTH = 1000;

// Control, format, private-use, unassigned and surrogate characters, line and paragraph
// separators, and every space except the plain one.
const INVISIBLE = /[\p{C}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;

/** A collection is written in the node's code: one plain word after a slash. */
const COLLECTION = /^\/[A-Za-z]+$/;

const NOTHING_SENT = 'Nothing was sent to the broker for this item.';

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
	// An expression that points at a missing field gives no value at all.
	if (value === undefined || value === null) return 'must not be empty';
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
 * The path of an item: `itemPath(ctx, i, '/positions', ['Deal ID', 'D1'])` is `/positions/D1`.
 *
 * Every request path with an identifier is built here, before anything is sent for the
 * item. Each identifier comes with the name its field has in the editor. Special characters
 * are encoded. A value that cannot be an identifier is refused with a message that names the
 * field and leaves the value out: it can be long or unreadable. The collection is refused
 * unless it is one plain word, so that no value can reach the path around this check.
 */
export function itemPath(
	ctx: Pick<IExecuteFunctions, 'getNode'>,
	i: number,
	collection: string,
	...identifiers: Array<[field: string, value: unknown]>
): string {
	if (!COLLECTION.test(collection)) {
		throw new NodeOperationError(
			ctx.getNode(),
			`This operation built a request address that is not allowed. ${NOTHING_SENT}`,
			{
				itemIndex: i,
				description: 'This is a defect of the node and not of your input. Please report it.',
			},
		);
	}
	const segments = identifiers.map(([field, value]) => {
		const problem = identifierProblem(value);
		if (problem) {
			throw new NodeOperationError(ctx.getNode(), `${field} ${problem}. ${NOTHING_SENT}`, {
				itemIndex: i,
				description:
					'This value is one part of the request address. Give it exactly as the broker returns it, for example from the output of an earlier node.',
			});
		}
		return encodeURIComponent(asText(value) as string);
	});
	return [collection, ...segments].join('/');
}
