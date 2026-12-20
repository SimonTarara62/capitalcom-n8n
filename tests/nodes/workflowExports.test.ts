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

const REQUIRE = 'require("n8n-workflow")';
// The one form whose uses can be listed: `const n8n_workflow_1 = require("n8n-workflow");`
const NAMED_IMPORT = /(?:const|var|let) (\w+) = require\("n8n-workflow"\);/g;

interface Use {
	file: string;
	names: string[];
	/** `require("n8n-workflow")` in a form whose uses cannot be listed, such as `import *`. */
	unlisted: number;
}

const USES: Use[] = SOURCES.map((file) => {
	const js = compiled(file);
	const bindings = [...js.matchAll(NAMED_IMPORT)].map((match) => match[1]);
	const names = bindings.flatMap((binding) =>
		[...js.matchAll(new RegExp(`\\b${binding}\\.(\\w+)`, 'g'))].map((match) => match[1]),
	);
	return {
		file: relative(ROOT, file),
		names: [...new Set(names)],
		unlisted: js.split(REQUIRE).length - 1 - bindings.length,
	};
});

const USED = [...new Set(USES.flatMap((use) => use.names))].sort();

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

	it('keeps n8n-workflow out of transport/', () => {
		expect(USES.filter((use) => use.file.startsWith('transport/') && use.names.length > 0)).toEqual(
			[],
		);
	});
});
