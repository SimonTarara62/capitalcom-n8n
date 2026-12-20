// What the built node asks `n8n-workflow` for at run time. n8n supplies that package, and a
// release of it can drop an export: 2.34.0 dropped `sleepWithAbort`, which the trigger used
// until 0.3.3. The suite runs against more than one copy of `n8n-workflow` (see
// jest.config.js), so a name that a newer copy no longer has fails here.

// Test-only: these Node built-ins are banned in the published node, never in tests.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { readdirSync, readFileSync } from 'node:fs';
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { join, relative } from 'node:path';

import * as workflow from 'n8n-workflow';
import ts from 'typescript';

// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
const ROOT = join(__dirname, '../..');

function sourcesIn(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sourcesIn(path);
		return /\.ts$/.test(entry.name) && !/\.d\.ts$/.test(entry.name) ? [path] : [];
	});
}

// Everything the build compiles: see `include` in tsconfig.json.
const SOURCES = [
	join(ROOT, 'index.ts'),
	...['credentials', 'nodes', 'transport'].flatMap((dir) => sourcesIn(join(ROOT, dir))),
];

/** The file as the build compiles it: imports that are only types are gone. */
function compiled(file: string): string {
	return ts.transpileModule(readFileSync(file, 'utf8'), {
		compilerOptions: {
			module: ts.ModuleKind.CommonJS,
			target: ts.ScriptTarget.ES2020,
			esModuleInterop: true,
			isolatedModules: true,
		},
	}).outputText;
}

// Every `require` of the package or of a path inside it, in either kind of quotes.
const ANY_REQUIRE = /require\((["'])n8n-workflow(?:\/[^"']*)?\1\)/g;
// The one form whose uses can be listed: `const n8n_workflow_1 = require("n8n-workflow");`
const NAMED_IMPORT = /(?:const|var|let) (\w+) = require\("n8n-workflow"\);/g;

interface Uses {
	names: string[];
	/** A `require` of `n8n-workflow` in a form whose uses cannot be listed, such as `import *`. */
	unlisted: number;
}

/** What a compiled file reads from `n8n-workflow`. */
function usesIn(js: string): Uses {
	const bindings = [...js.matchAll(NAMED_IMPORT)].map((match) => match[1]);
	const names = bindings.flatMap((binding) =>
		[...js.matchAll(new RegExp(`\\b${binding}\\.(\\w+)`, 'g'))].map((match) => match[1]),
	);
	return {
		names: [...new Set(names)],
		unlisted: [...js.matchAll(ANY_REQUIRE)].length - bindings.length,
	};
}

const USES = SOURCES.map((file) => ({ file: relative(ROOT, file), ...usesIn(compiled(file)) }));

const USED = [...new Set(USES.flatMap((use) => use.names))].sort();

// The tests are not built, and jest does not type-check them, so nothing else sees a name
// that a test imports from `n8n-workflow`. The integration tests are among them: they run
// by hand only. This file is left out: it holds samples of compiled code as text.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
const TEST_SOURCES = sourcesIn(join(ROOT, 'tests')).filter((file) => file !== __filename);
const TEST_USES = TEST_SOURCES.map((file) => ({
	file: relative(ROOT, file),
	...usesIn(compiled(file)),
}));
const USED_BY_TESTS = [...new Set(TEST_USES.flatMap((use) => use.names))].sort();

describe('the list of what a compiled file reads from n8n-workflow', () => {
	it('lists the names of a name-by-name import', () => {
		const js = [
			'const n8n_workflow_1 = require("n8n-workflow");',
			'await (0, n8n_workflow_1.sleep)(5);',
			'throw new n8n_workflow_1.NodeOperationError(node, "x");',
			'await (0, n8n_workflow_1.sleep)(6);',
		].join('\n');

		expect(usesIn(js)).toEqual({ names: ['sleep', 'NodeOperationError'], unlisted: 0 });
	});

	it.each([
		['a namespace import', 'const workflow = __importStar(require("n8n-workflow"));'],
		['a require in single quotes', "const workflow = require('n8n-workflow');"],
		['a path inside the package', 'const common_1 = require("n8n-workflow/common");'],
		['a deep path in single quotes', "const x = require('n8n-workflow/dist/cjs/utils');"],
		[
			'an import at run time',
			"Promise.resolve().then(() => __importStar(require('n8n-workflow')));",
		],
	])('counts %s as a use it cannot list', (_form, js) => {
		expect(usesIn(js)).toEqual({ names: [], unlisted: 1 });
	});

	it('leaves another package alone, also one whose name starts the same way', () => {
		expect(usesIn('const x = require("n8n-workflow-extra"); x.sleep(1);')).toEqual({
			names: [],
			unlisted: 0,
		});
	});
});

describe('what the node reads from n8n-workflow at run time', () => {
	it('finds the sources, the trigger among them', () => {
		expect(SOURCES.length).toBeGreaterThan(20);
		expect(USES.map((use) => use.file)).toContain(
			'nodes/CapitalComTrigger/CapitalComTrigger.node.ts',
		);
	});

	it('imports from n8n-workflow name by name, so that every use can be listed', () => {
		expect(USES.filter((use) => use.unlisted !== 0).map((use) => use.file)).toEqual([]);
	});

	// Adding a name here means checking that every n8n version the node is used on has it.
	// The lint hint for `clearTimeout` names `sleepWithAbort`: n8n 2.34.0 and later do not
	// export it from `n8n-workflow`.
	it('reads these names and no other', () => {
		expect(USED).toEqual(['NodeApiError', 'NodeConnectionTypes', 'NodeOperationError', 'sleep']);
	});

	it.each(USED)('%s exists in the n8n-workflow this run uses', (name) => {
		expect(typeof (workflow as unknown as Record<string, unknown>)[name]).not.toBe('undefined');
	});

	it('finds the tests, the integration tests among them', () => {
		expect(TEST_USES.map((use) => use.file)).toEqual(
			expect.arrayContaining(['tests/integration/stream.test.ts', 'tests/nodes/paths.test.ts']),
		);
		expect(USED_BY_TESTS.length).toBeGreaterThan(0);
	});

	// One test imports the package at run time and reads `NodeOperationError` from it, which
	// every copy has. A new entry here is an import whose names this file cannot check.
	it('knows every test that imports n8n-workflow in a form whose names cannot be listed', () => {
		expect(TEST_USES.filter((use) => use.unlisted !== 0).map((use) => use.file)).toEqual([
			'tests/nodes/node.test.ts',
		]);
	});

	it.each(USED_BY_TESTS)(
		'%s, which a test reads, exists in the n8n-workflow this run uses',
		(name) => {
			expect(typeof (workflow as unknown as Record<string, unknown>)[name]).not.toBe('undefined');
		},
	);

	it('keeps n8n-workflow out of transport/', () => {
		expect(USES.filter((use) => use.file.startsWith('transport/') && use.names.length > 0)).toEqual(
			[],
		);
	});
});
