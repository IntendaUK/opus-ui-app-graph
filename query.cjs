#!/usr/bin/env node
/*
 * app-graph query CLI
 * -------------------
 * Reads app-graph-out/app-graph.json (produced by build.cjs) and answers
 * connection questions about the packaged application.
 *
 * Usage: opus-ui-app-graph <command> [args]   (or: node query.cjs <command>)
 *
 *   tree <id> [--depth N]   Composition tree: what this file pulls in via traits.
 *   who  <id> [--deep]      Reverse: who composes this file (direct, or all ancestors).
 *   node <id>               Summary of one node (source, scopes, traits, writes, reads).
 *   writers <scope[.relId].key>  Files that WRITE this scoped state key.
 *   readers <scope[.relId].key>  Files that READ / subscribe to this scoped state key.
 *   orphans [prefix]        Nodes never composed by anyone (dead-code candidates).
 *   dangling                Trait references whose target is not in the package.
 *   path <a> <b>            Shortest trait path from a to b.
 *   find <substr>           Node ids containing substr.
 *   stats                   Totals.
 *
 * Ids may be given without the leading "@l2_dashboards/" prefix or "/index"
 * suffix; the tool will try to disambiguate.
 */

const fs = require('fs');
const path = require('path');

const { resolveOutDir } = require('./config.cjs');

const GRAPH = path.join(resolveOutDir(process.argv.slice(2)), 'app-graph.json');

if (!fs.existsSync(GRAPH)) {
	console.error('Graph not built yet. Run: opus-ui-app-graph build');
	process.exit(1);
}

const graph = JSON.parse(fs.readFileSync(GRAPH, 'utf8'));
const nodes = graph.nodes;
const ids = Object.keys(nodes);

// Resolve a user-supplied id to a real node id (lenient).
const resolveId = q => {
	if (nodes[q])
		return q;
	if (nodes[q + '/index'])
		return q + '/index';

	const matches = ids.filter(id => id === q || id.endsWith('/' + q) || id.endsWith('/' + q + '/index'));
	if (matches.length === 1)
		return matches[0];

	const contains = ids.filter(id => id.includes(q));
	if (contains.length === 1)
		return contains[0];
	if (matches.length > 1)
		return { ambiguous: matches };
	if (contains.length > 1)
		return { ambiguous: contains.slice(0, 20) };

	return null;
};

const need = q => {
	const r = resolveId(q);
	if (r === null) {
		console.error('No node matching: ' + q);
		process.exit(2);
	}
	if (typeof r === 'object') {
		console.error('Ambiguous "' + q + '". Candidates:\n  ' + r.ambiguous.join('\n  '));
		process.exit(2);
	}

	return r;
};

const arg = (flag, dft) => {
	const i = process.argv.indexOf(flag);
	if (i === -1)
		return dft;
	const v = process.argv[i + 1];
	return v && !v.startsWith('--') ? v : true;
};

// ---------------------------------------------------------------------------
const cmdTree = q => {
	const root = need(q);
	const maxDepth = parseInt(arg('--depth', '99'), 10);
	const seen = new Set();
	const out = [];

	const rec = (id, depth, prefix, last) => {
		const branch = depth === 0 ? '' : (prefix + (last ? '└─ ' : '├─ '));
		const n = nodes[id];
		const tag = n ? (n.componentType ? ' (' + n.componentType + ')' : '') : ' [MISSING]';
		out.push(branch + id + tag + (seen.has(id) ? '  …(seen)' : ''));
		if (seen.has(id) || depth >= maxDepth || !n)
			return;
		seen.add(id);
		const kids = n.traitsOut;
		const childPrefix = depth === 0 ? '' : (prefix + (last ? '   ' : '│  '));
		kids.forEach((c, i) => rec(c, depth + 1, childPrefix, i === kids.length - 1));
		// also surface dangling refs as leaves
		(n.danglingTraits || []).forEach((d, i) =>
			out.push(childPrefix + '└─ ' + d + ' [DANGLING]'));
	};

	rec(root, 0, '', true);
	console.log(out.join('\n'));
};

const cmdWho = q => {
	const id = need(q);
	const deep = process.argv.includes('--deep');
	if (!deep) {
		const r = nodes[id].referencedBy;
		console.log(r.length ? r.join('\n') : '(orphan — not composed by any file)');

		return;
	}
	const seen = new Set();
	const stack = [id];
	while (stack.length) {
		const cur = stack.pop();
		for (const p of nodes[cur].referencedBy) {
			if (!seen.has(p)) {
				seen.add(p);
				stack.push(p);
			}
		}
	}
	console.log(seen.size ? [...seen].sort().join('\n') : '(orphan — not composed by any file)');
};

const cmdNode = q => {
	const id = need(q);
	const n = nodes[id];
	const fmt = arr => arr.length ? arr.map(x => typeof x === 'string' ? x : (x.scope + (x.relId ? '.' + x.relId : '') + '.' + x.key)).join(', ') : '(none)';
	console.log('id:           ' + n.id);
	console.log('source:       ' + n.sourcePath + (n.present ? '' : '  [not in workspace]'));
	console.log('type:         ' + (n.componentType || '(n/a)'));
	console.log('scopes:       ' + fmt(n.scopesDeclared));
	console.log('composes:     ' + fmt(n.traitsOut));
	console.log('dangling:     ' + fmt(n.danglingTraits || []));
	console.log('composed by:  ' + fmt(n.referencedBy));
	console.log('writes state: ' + fmt(dedupePairs(n.writes)));
	console.log('reads state:  ' + fmt(dedupePairs(n.reads)));
};

const dedupePairs = arr => {
	const seen = new Set();
	const out = [];
	for (const p of arr) {
		const k = p.scope + '|' + (p.relId || '') + '|' + p.key;
		if (!seen.has(k)) {
			seen.add(k);
			out.push(p);
		}
	}
	return out;
};

const cmdState = (q, kind) => {
	// Accepts "scope", "scope.key" (any relId), or "scope.relId.key" (exact).
	// Use "scope..key" to match the scope owner specifically (relId null).
	const parts = q.split('.');
	const scope = parts[0];
	let relId;
	let key;
	if (parts.length >= 3) {
		relId = parts[1] || null;
		key = parts.slice(2).join('.');
	} else if (parts.length === 2) {
		key = parts[1];
	}
	const field = kind === 'writers' ? 'writes' : 'reads';
	const hits = [];
	for (const n of Object.values(nodes)) {
		const match = n[field].some(p =>
			p.scope === scope &&
			(key === undefined || p.key === key) &&
			(relId === undefined || (p.relId || null) === relId));
		if (match)
			hits.push(n.id);
	}
	console.log(hits.length ? hits.sort().join('\n') : '(none)');
};

const cmdOrphans = prefix => {
	const hits = Object.values(nodes)
		.filter(n => n.referencedBy.length === 0)
		.filter(n => !prefix || n.id.includes(prefix))
		.filter(n => n.traitsOut.length || n.componentType) // skip pure config/theme leaves with no structure
		.map(n => n.id)
		.sort();
	console.log(hits.length ? hits.join('\n') : '(none)');
};

const cmdDangling = () => {
	const out = [];
	for (const n of Object.values(nodes))
		(n.danglingTraits || []).forEach(r => out.push(n.id + '  ->  ' + r));
	console.log(out.length ? out.sort().join('\n') : '(none — every trait reference resolves)');
};

const cmdPath = (a, b) => {
	const from = need(a);
	const to = need(b);
	const prev = { [from]: null };
	const queue = [from];
	while (queue.length) {
		const cur = queue.shift();
		if (cur === to)
			break;
		for (const c of nodes[cur].traitsOut) {
			if (!(c in prev)) {
				prev[c] = cur;
				queue.push(c);
			}
		}
	}
	if (!(to in prev)) {
		console.log('No trait path from ' + from + ' to ' + to);

		return;
	}
	const chain = [];
	for (let c = to; c !== null; c = prev[c])
		chain.unshift(c);
	console.log(chain.join('\n  -> '));
};

const cmdFind = sub => {
	const hits = ids.filter(id => id.includes(sub)).sort();
	console.log(hits.length ? hits.join('\n') : '(none)');
};

const cmdStats = () => {
	console.log(JSON.stringify(graph.stats, null, 2));
	console.log('packaged: ' + graph.appMtime);
};

// ---------------------------------------------------------------------------
// Positional args, with flags (and their values) stripped out.
const VALUE_FLAGS = new Set(['--out', '--depth']);
const positionals = [];
{
	const raw = process.argv.slice(2);
	for (let i = 0; i < raw.length; i++) {
		const t = raw[i];
		if (t.startsWith('--')) {
			if (VALUE_FLAGS.has(t))
				i++;
			continue;
		}
		positionals.push(t);
	}
}
const [cmd, a, b] = positionals;
switch (cmd) {
	case 'tree': cmdTree(a); break;
	case 'who': cmdWho(a); break;
	case 'node': cmdNode(a); break;
	case 'writers': cmdState(a, 'writers'); break;
	case 'readers': cmdState(a, 'readers'); break;
	case 'orphans': cmdOrphans(a); break;
	case 'dangling': cmdDangling(); break;
	case 'path': cmdPath(a, b); break;
	case 'find': cmdFind(a); break;
	case 'stats': cmdStats(); break;
	default:
		console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(2, 24).join('\n').replace(/^ \*?/gm, ''));
}
