// n8n gives the node its own copy of `n8n-workflow` at run time, so the copy this package
// is built against is not the one a workflow runs on. The lock file holds several copies:
// the development copy at the root, and newer ones that n8n's own tools pin. The whole
// suite runs once against the root copy and once against the newest copy in the lock file.
//
// With N8N_WORKFLOW_DIR set to the directory of another copy, the suite runs against that
// copy alone. This is for a run by hand, for example against the newest release on npm.
const path = require('node:path');

const lock = require('./package-lock.json');

const COPY = 'node_modules/n8n-workflow';

/** @type {import('ts-jest').JestConfigWithTsJest} */
const base = {
	preset: 'ts-jest',
	testEnvironment: 'node',
	roots: ['<rootDir>/tests'],
	testMatch: ['**/*.test.ts'],
	testPathIgnorePatterns: ['/node_modules/', '/tests/integration/'],
	clearMocks: true,
};

function isNewer(a, b) {
	const [x, y] = [a, b].map((version) =>
		version.split('.').map((part) => Number.parseInt(part, 10)),
	);
	for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] > y[i];
	return false;
}

function copiesToTest() {
	const given = process.env.N8N_WORKFLOW_DIR;
	if (given) {
		// A relative path counts from the directory jest is started in.
		const dir = path.resolve(given);
		return [{ dir, version: require(`${dir}/package.json`).version }];
	}

	const copies = Object.entries(lock.packages)
		.filter(([path]) => path === COPY || path.endsWith(`/${COPY}`))
		.map(([path, entry]) => ({ dir: `<rootDir>/${path}`, version: entry.version }));
	const root = copies.find((copy) => copy.dir === `<rootDir>/${COPY}`);
	const newest = copies.reduce((a, b) => (isNewer(b.version, a.version) ? b : a));
	return newest.version === root.version ? [root] : [root, newest];
}

module.exports = {
	projects: copiesToTest().map(({ dir, version }) => ({
		...base,
		displayName: `n8n-workflow ${version}`,
		moduleNameMapper: { '^n8n-workflow$': dir },
		globals: { N8N_WORKFLOW_VERSION: version },
	})),
};
