import { NodeHelpers, type INode, type INodeParameters } from 'n8n-workflow';
import { CapitalComTrigger } from '../../nodes/CapitalComTrigger/CapitalComTrigger.node';

const properties = () => new CapitalComTrigger().description.properties;
const field = (name: string) => properties().find((p) => p.name === name);

/** What n8n makes of saved parameters: the values at runtime and the issues it reports. */
function resolve(saved: INodeParameters) {
	const description = new CapitalComTrigger().description;
	const node = {
		id: '1',
		name: 'Trigger',
		type: 'capitalComTrigger',
		typeVersion: 1,
		position: [0, 0],
		parameters: saved,
	} as INode;
	const parameters = NodeHelpers.getNodeParameters(
		description.properties,
		saved,
		true,
		false,
		node,
		description,
	)!;
	const issues = NodeHelpers.getNodeParametersIssues(
		description.properties,
		{ ...node, parameters },
		description,
	);
	return { parameters, issues };
}

it('marks the trigger Unofficial in its name (ending with "Trigger")', () => {
	const node = new CapitalComTrigger();
	expect(node.description.displayName).toBe('Capital.com (Unofficial) Trigger');
	expect(node.description.displayName.endsWith('Trigger')).toBe(true);
	expect(node.description.defaults.name).toBe('Capital.com (Unofficial) Trigger');
});

it('exposes an unofficial notice and a docs link', () => {
	const node = new CapitalComTrigger();
	const notice = node.description.properties.find((p) => p.type === 'notice');
	expect(notice).toBeDefined();
	expect(notice!.displayName.toLowerCase()).toContain('unofficial');
	expect(notice!.displayName.toLowerCase()).toContain('not affiliated');
	expect(node.description.documentationUrl).toContain('github.com/SimonTarara62/capitalcom-n8n');
});

it('still exposes the Prices and Candles streams', () => {
	const node = new CapitalComTrigger();
	const stream = node.description.properties.find((p) => p.name === 'stream');
	const values = (stream?.options ?? []).map((o) => (o as { value: string }).value).sort();
	expect(values).toEqual(['candles', 'prices']);
});

it('marks Stream and Resolutions as required', () => {
	expect(field('stream')?.required).toBe(true);
	expect(field('resolutions')?.required).toBe(true);
});

it('offers Emit All Messages inside the Options collection', () => {
	const options = field('options');
	expect(options?.type).toBe('collection');
	expect(options?.default).toEqual({});
	expect(options?.options).toEqual([
		expect.objectContaining({ name: 'emitAllMessages', type: 'boolean', default: false }),
	]);
});

it('keeps the earlier top-level Emit All Messages as one hidden field', () => {
	expect(properties().filter((p) => p.name === 'emitAllMessages')).toEqual([
		expect.objectContaining({ type: 'hidden', default: false }),
	]);
});

it('has no optional input at the top level (n8n rule non-required-fields-in-collection)', () => {
	const noInput = [
		'collection',
		'fixedCollection',
		'notice',
		'callout',
		'hidden',
		'curlImport',
		'credentials',
	];
	const optional = properties()
		.filter((p) => p.required !== true && !noInput.includes(p.type))
		.map((p) => p.name);
	expect(optional).toEqual([]);
});

it('keeps every value of a workflow saved before 0.3.3', () => {
	const { parameters, issues } = resolve({
		stream: 'candles',
		epics: 'GOLD',
		resolutions: 'HOUR',
		emitAllMessages: true,
	});
	expect(parameters).toEqual({
		stream: 'candles',
		epics: 'GOLD',
		resolutions: 'HOUR',
		emitAllMessages: true,
		options: {},
		unofficialNotice: '',
	});
	expect(issues).toBeNull();
});

it('reports no issue for a workflow saved with defaults only', () => {
	const { parameters, issues } = resolve({ epics: 'GOLD' });
	expect(parameters.stream).toBe('prices');
	expect(issues).toBeNull();
});

it('lets n8n report an emptied Resolutions field on a candle stream only', () => {
	expect(resolve({ stream: 'candles', epics: 'GOLD', resolutions: '' }).issues?.parameters).toEqual(
		{
			resolutions: ['Parameter "Resolutions" is required.'],
		},
	);
	expect(resolve({ stream: 'prices', epics: 'GOLD', resolutions: '' }).issues).toBeNull();
});

it('saves an option that is switched off, so it can override an earlier top-level value', () => {
	const description = new CapitalComTrigger().description;
	const saved = { epics: 'GOLD', emitAllMessages: true, options: { emitAllMessages: false } };
	const node = {
		id: '1',
		name: 'Trigger',
		type: 'capitalComTrigger',
		typeVersion: 1,
		position: [0, 0],
		parameters: saved,
	} as INode;

	// returnDefaults = false: what n8n writes into the workflow when it is saved.
	expect(
		NodeHelpers.getNodeParameters(description.properties, saved, false, false, node, description),
	).toEqual(saved);
});

it('resolves a candle stream saved at the default resolution to MINUTE, without an issue', () => {
	const { parameters, issues } = resolve({ stream: 'candles', epics: 'GOLD' });
	expect(parameters.resolutions).toBe('MINUTE');
	expect(issues).toBeNull();
});
