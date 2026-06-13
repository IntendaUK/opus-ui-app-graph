#!/usr/bin/env node
/*
 * opus-ui-app-graph CLI entrypoint (the package `bin`).
 *
 *   opus-ui-app-graph build [--app <path>] [--out <dir>]
 *   opus-ui-app-graph <query-command> [args] [--out <dir>]
 *
 * Delegates to build.cjs / query.cjs, which read process.argv directly — so we
 * rewrite argv to look like a direct `node <script>` invocation, then require it.
 */

const path = require('path');

const sub = process.argv[2];

if (sub === 'build') {
	process.argv = [process.argv[0], path.join(__dirname, 'build.cjs'), ...process.argv.slice(3)];
	require('./build.cjs');
} else {
	// Everything else (tree/who/writers/readers/orphans/dangling/path/find/stats,
	// or no args -> help) is handled by the query script.
	process.argv = [process.argv[0], path.join(__dirname, 'query.cjs'), ...process.argv.slice(2)];
	require('./query.cjs');
}
