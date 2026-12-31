// n8n gives the node its own copy of `n8n-workflow` at run time, so the copy this package
// is built against is not the one a workflow runs on. These tests pin that the whole suite
// runs against three copies: an older release that package.json takes in under another
// name, the copy at the root of the lock file and the newest copy the lock file holds, and
// that each run really gets the copy it names.

// Test-only: this Node built-in is banned in the published node, never in tests.
// eslint-disable-next-line @n8n/community-nodes/no-restricted-imports
import { join, relative, resolve } from 'node:path';

import lock from '../package-lock.json';
import manifest from '../package.json';

interface Project {
	displayName: string;
	moduleNameMapper: Record<string, string>;
	globals: { N8N_WORKFLOW_VERSION: string };
}

// eslint-disable-next-line @n8n/community-nodes/no-restricted-globals
const ROOT = join(__dirname, '..');
const config = jest.requireActual<{ projects?: Project[] }>('../jest.config.js');
const projects = config.projects ?? [];

// Set by hand to run the suite against one copy from outside the lock file, for example
// the newest release on npm.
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

// An older release of `n8n-workflow`, a development dependency of its own under another
// name. npm can place it next to the development copy because that release brings its own
// zod; later releases share the zod at the top level, and two lines cannot share one.
const OLDER_NAME = 'n8n-workflow-older';
const OLDER = `node_modules/${OLDER_NAME}`;
const olderInLock = (
	lock.packages as Record<string, { name?: string; version: string } | undefined>
)[OLDER];
const olderVersion = olderInLock?.version;
const olderDeclared = (manifest.devDependencies as Record<string, string | undefined>)[OLDER_NAME];

function directoryOf(project: Project): string {
	return project.moduleNameMapper['^n8n-workflow$'].replace('<rootDir>', ROOT);
}

const describeLockFile = GIVEN ? describe.skip : describe;

describeLockFile('the copies of n8n-workflow the suite runs against', () => {
	// When this fails, the lock file holds one copy only: n8n's tools no longer bring a newer
	// one, and the suite runs against the development copy alone. Then test a newer copy in
	// another way (see N8N_WORKFLOW_DIR in jest.config.js) before this test is changed.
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
	});

	// When this fails, the older copy is gone or has been moved: the suite then no longer
	// runs against a release from before the development copy. Put it back, or decide on
	// purpose that older releases are not tested, before this test is changed.
	it('runs against an older release, pinned in package.json under another name', () => {
		expect(olderInLock).toMatchObject({ name: 'n8n-workflow' });
		expect(olderDeclared).toBe(`npm:n8n-workflow@${olderVersion}`);
		expect(isNewer(rootVersion, olderVersion!)).toBe(true);

		const project = projects.find(
			(candidate) => candidate.displayName === `n8n-workflow ${olderVersion}`,
		);
		expect(project).toBeDefined();
		expect(resolve(directoryOf(project!))).toBe(join(ROOT, OLDER));
	});

	// n8n itself runs on the 2.x line of `n8n-workflow`, and the run against the development
	// copy is the one that covers it. When this fails, the development copy moved to another
	// major line, and no run covers the line n8n uses. Change the number only when n8n
	// itself has moved.
	it('keeps the development copy on the major line n8n runs on (2.x)', () => {
		expect(parts(rootVersion)[0]).toBe(2);
	});

	it('runs once for each different version among these copies', () => {
		const versions = new Set([olderVersion, rootVersion, newestVersion]);
		expect(projects).toHaveLength(versions.size);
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
		expect(directoryOf(projects[0])).toBe(resolve(GIVEN));
	});

	it('takes a relative N8N_WORKFLOW_DIR from the directory jest is started in', () => {
		/* eslint-disable @n8n/community-nodes/no-restricted-globals */
		const before = process.env.N8N_WORKFLOW_DIR;
		process.env.N8N_WORKFLOW_DIR = relative(process.cwd(), join(ROOT, COPY));
		try {
			let fresh: { projects: Project[] } | undefined;
			jest.isolateModules(() => {
				fresh = jest.requireActual<{ projects: Project[] }>('../jest.config.js');
			});

			expect(fresh!.projects).toHaveLength(1);
			expect(directoryOf(fresh!.projects[0])).toBe(join(ROOT, COPY));
			expect(fresh!.projects[0].displayName).toBe(`n8n-workflow ${rootVersion}`);
		} finally {
			if (before === undefined) delete process.env.N8N_WORKFLOW_DIR;
			else process.env.N8N_WORKFLOW_DIR = before;
		}
		/* eslint-enable @n8n/community-nodes/no-restricted-globals */
	});
});
