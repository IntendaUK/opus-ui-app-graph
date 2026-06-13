/*
 * Path resolution shared by build.cjs and query.cjs.
 *
 * Goal: the tool "just works" whether run from the Opus project itself
 * (cwd = the package that has opusPackagerConfig, e.g. legoz/) or from a parent
 * workspace (cwd = repo root that contains that package). Inputs can always be
 * overridden with flags or env vars.
 *
 *   app.json :  --app <path>       | $OPUS_APP_JSON       | auto-discovered
 *   out dir  :  --out <dir>        | $OPUS_APP_GRAPH_OUT  | <project>/app-graph-out
 *
 * The out dir defaults next to app.json's project (not cwd), so a build run from
 * the package and a query run from the repo root agree on one artifact location.
 */

const fs = require('fs');
const path = require('path');

const getFlag = (argv, flag) => {
	const i = argv.indexOf(flag);
	if (i === -1)
		return undefined;
	const v = argv[i + 1];

	return v && !v.startsWith('--') ? v : true;
};

// Packaged app path for a project dir, from its package.json opusPackagerConfig
// (defaults: public/app.json). Returns the path whether or not it exists.
const packagedPathFor = dir => {
	let pkgDir = 'public';
	let file = 'app';
	try {
		const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
		const c = pkg.opusPackagerConfig || {};
		if (c.packagedDir)
			pkgDir = c.packagedDir;
		if (c.packagedFileName)
			file = c.packagedFileName;
	} catch (e) { /* no/invalid package.json — use defaults */ }

	return path.join(dir, pkgDir, file + '.json');
};

const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'app-graph-out']);

// Auto-discover app.json: try cwd, then each immediate child dir that looks like
// an Opus project. Returns the first that exists, else the cwd default.
const discoverAppJson = () => {
	const cwd = process.cwd();

	const cwdGuess = packagedPathFor(cwd);
	if (fs.existsSync(cwdGuess))
		return cwdGuess;

	try {
		for (const entry of fs.readdirSync(cwd, { withFileTypes: true })) {
			if (!entry.isDirectory() || IGNORE_DIRS.has(entry.name) || entry.name.startsWith('.'))
				continue;
			const childGuess = packagedPathFor(path.join(cwd, entry.name));
			if (fs.existsSync(childGuess))
				return childGuess;
		}
	} catch (e) { /* unreadable cwd — fall through */ }

	return cwdGuess; // non-existent default; caller reports "not found"
};

const resolveAppJson = (argv = []) => {
	const explicit = getFlag(argv, '--app') || process.env.OPUS_APP_JSON;
	if (typeof explicit === 'string')
		return path.resolve(explicit);

	return discoverAppJson();
};

// <project> is the dir that contains app.json's packaged folder (e.g. legoz/).
const projectRootOf = appJson => path.resolve(path.dirname(appJson), '..');

const resolveOutDir = (argv = []) => {
	const explicit = getFlag(argv, '--out') || process.env.OPUS_APP_GRAPH_OUT;
	if (typeof explicit === 'string')
		return path.resolve(explicit);

	return path.join(projectRootOf(resolveAppJson(argv)), 'app-graph-out');
};

// Candidate base dirs to test whether a node's source file exists on disk.
const sourceRoots = appJson => {
	const projectRoot = projectRootOf(appJson);
	const cwd = process.cwd();

	return [...new Set([
		projectRoot,
		path.resolve(projectRoot, '..'),
		cwd,
		path.resolve(cwd, '..')
	])];
};

module.exports = { getFlag, resolveAppJson, resolveOutDir, sourceRoots, projectRootOf };
