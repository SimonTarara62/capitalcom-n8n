// The workflow files, read as text. A tag such as `v7` can be moved to other code; a commit
// cannot. Dependabot updates the commit together with the version comment behind it.

// Test-only: these Node built-ins are banned in the published node, never in tests.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { readFileSync, readdirSync } from 'node:fs';
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { join } from 'node:path';

// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
const WORKFLOWS_DIR = join(__dirname, '../.github/workflows');

const USES = /(^|[\s{,-])["']?uses["']?\s*:/;
const PINNED = /^\s*(- )?uses: (actions|zizmorcore)\/[\w./-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/;

function usesLines(text: string): string[] {
	return text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line) && USES.test(line));
}

/** The `uses:` lines that are not `owner/name@<commit> # vX.Y.Z` with an allowed owner. */
function badUses(text: string): string[] {
	return usesLines(text).filter((line) => !PINNED.test(line));
}

const SHA = '3d3c42e5aac5ba805825da76410c181273ba90b1';

describe('badUses', () => {
	it.each([
		['a step', `      - uses: actions/checkout@${SHA} # v7.0.1`],
		['a named step', `        uses: actions/checkout@${SHA} # v7.0.1`],
		['a comment line', '      # uses: actions/checkout@v7'],
	])('accepts %s', (_name, line) => {
		expect(badUses(line)).toEqual([]);
	});

	it.each([
		['a major tag', '      - uses: actions/checkout@v7'],
		['a full tag', '      - uses: actions/checkout@v7.0.1'],
		['a branch', '      - uses: actions/checkout@main'],
		['no version at all', '      - uses: actions/checkout'],
		['a short commit', `      - uses: actions/checkout@${SHA.slice(0, 12)} # v7.0.1`],
		['a commit without its version', `      - uses: actions/checkout@${SHA}`],
		['a commit with only a major version', `      - uses: actions/checkout@${SHA} # v7`],
		['another owner', `      - uses: someone/checkout@${SHA} # v7.0.1`],
		['a container image', '      - uses: docker://alpine:3'],
		['a quoted value', '      - uses: "actions/checkout@v7"'],
		['a quoted key', '      - "uses": actions/checkout@v7'],
		['a space before the colon', '      - uses : actions/checkout@v7'],
		['flow style', '      - {name: x, uses: actions/checkout@v7}'],
		['a value on the next line', '      - uses:\n          actions/checkout@v7'],
	])('reports %s', (_name, text) => {
		expect(badUses(text)).toHaveLength(1);
	});
});

describe('workflow files', () => {
	const files = readdirSync(WORKFLOWS_DIR).filter((file) => /\.ya?ml$/.test(file));

	it.each(['ci.yml', 'publish.yml'])('%s is found, with its actions', (file) => {
		expect(files).toContain(file);
		expect(usesLines(readFileSync(join(WORKFLOWS_DIR, file), 'utf-8'))).not.toHaveLength(0);
	});

	it.each(files)('%s pins every action to a commit', (file) => {
		expect(badUses(readFileSync(join(WORKFLOWS_DIR, file), 'utf-8'))).toEqual([]);
	});
});
