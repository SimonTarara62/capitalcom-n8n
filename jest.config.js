// n8n gives the node its own copy of `n8n-workflow` at run time, so the copy this package
// is built against is not the one a workflow runs on. The lock file holds several copies:
// the development copy at the root, newer ones that n8n's own tools pin, and an older
// release that package.json takes in under the name `n8n-workflow-older`. The whole suite
// runs once against each of the three: the older release, the root copy and the newest
// copy in the lock file.
//
// With N8N_WORKFLOW_DIR set to the directory of another copy, the suite runs against that
// copy alone. This is for a run by hand, for example against the newest release on npm.
const path = require('node:path');

const lock = require('./package-lock.json');

const COPY = 'node_modules/n8n-workflow';
const OLDER = 'node_modules/n8n-workflow-older';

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
	const older = lock.packages[OLDER] && {
		dir: `<rootDir>/${OLDER}`,
		version: lock.packages[OLDER].version,
	};

	// One run for each different version.
	const seen = new Set();
	return [older, root, newest].filter((copy) => {
		if (!copy || seen.has(copy.version)) return false;
		seen.add(copy.version);
		return true;
	});
}

module.exports = {
	projects: copiesToTest().map(({ dir, version }) => ({
		...base,
		displayName: `n8n-workflow ${version}`,
		moduleNameMapper: { '^n8n-workflow$': dir },
		globals: { N8N_WORKFLOW_VERSION: version },
	})),
};
