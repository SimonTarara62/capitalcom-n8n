// n8n gives the node its own copy of `n8n-workflow` at run time, so the copy this package
// is built against is not the one a workflow runs on. These tests pin that the whole suite
// runs against the oldest and the newest copy the lock file holds, and that each run
// really gets the copy it names.

// Test-only: this Node built-in is banned in the published node, never in tests.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { join } from 'node:path';

import lock from '../package-lock.json';

interface Project {
	displayName: string;
	moduleNameMapper: Record<string, string>;
	globals: { N8N_WORKFLOW_VERSION: string };
}

// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
const ROOT = join(__dirname, '..');
const config = jest.requireActual<{ projects?: Project[] }>('../jest.config.js');
const projects = config.projects ?? [];

// CI sets this to test one copy from outside the lock file: the newest release on npm.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
const GIVEN = process.env.N8N_WORKFLOW_DIR;

const COPY = 'node_modules/n8n-workflow';
const inLock = Object.entries(lock.packages as Record<string, { version: string }>)
	.filter(([path]) => path === COPY || path.endsWith(`/${COPY}`))
	.map(([path, entry]) => ({ path, version: entry.version }));

function parts(version: string): number[] {
	return version.split('.').map((part) => Number.parseInt(part, 10));
}

function isNewer(a: string, b: string): boolean {
	const [x, y] = [parts(a), parts(b)];
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return false;
}

const rootVersion = inLock.find((copy) => copy.path === COPY)!.version;
const newestVersion = inLock.reduce((a, b) => (isNewer(b.version, a.version) ? b : a)).version;

function directoryOf(project: Project): string {
	return project.moduleNameMapper['^n8n-workflow$'].replace('<rootDir>', ROOT);
}

const describeLockFile = GIVEN ? describe.skip : describe;

describeLockFile('the copies of n8n-workflow the suite runs against', () => {
	it('finds more than one copy in the lock file, the root one included', () => {
		expect(inLock.length).toBeGreaterThan(1);
		expect(rootVersion).toMatch(/^\d+\.\d+\.\d+$/);
	});

	it('runs against the development copy at the root of the lock file', () => {
		expect(projects.map((project) => project.displayName)).toContain(`n8n-workflow ${rootVersion}`);
	});

	it('runs against the newest copy in the lock file as well', () => {
		expect(projects.map((project) => project.displayName)).toContain(
			`n8n-workflow ${newestVersion}`,
		);
		expect(projects).toHaveLength(newestVersion === rootVersion ? 1 : 2);
	});
});

describe('every run', () => {
	it('has at least one project', () => {
		expect(projects.length).toBeGreaterThan(0);
	});

	it.each(projects.map((project) => [project.displayName, project] as const))(
		'%s points at an installed copy of that version',
		(_name, project) => {
			const installed = jest.requireActual<{ version: string }>(
				join(directoryOf(project), 'package.json'),
			);
			expect(project.displayName).toBe(`n8n-workflow ${installed.version}`);
			expect(project.globals.N8N_WORKFLOW_VERSION).toBe(installed.version);
		},
	);

	it('gives the tests the copy its project names, not the one next to the sources', () => {
		// Test-only: jest puts a project's `globals` on the global object.
		// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
		const version = (globalThis as unknown as { N8N_WORKFLOW_VERSION?: string })
			.N8N_WORKFLOW_VERSION;
		const mine = projects.find((project) => project.globals.N8N_WORKFLOW_VERSION === version);
		expect(mine).toBeDefined();
		// The same module object: `n8n-workflow` resolved to exactly that directory.
		expect(jest.requireActual('n8n-workflow')).toBe(jest.requireActual(directoryOf(mine!)));
	});

	it('with N8N_WORKFLOW_DIR set, runs against that copy alone', () => {
		if (!GIVEN) return;
		expect(projects).toHaveLength(1);
		expect(directoryOf(projects[0])).toBe(GIVEN);
	});
});
