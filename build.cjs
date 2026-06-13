#!/usr/bin/env node
/*
 * app-graph builder
 * -----------------
 * Reads the packaged Opus UI artifact (app.json) and compiles a connection
 * graph of the application:
 *
 *   1. TRAIT graph     - which packaged file composes which other file (trait refs,
 *                        already resolved to canonical @ensemble/path form by the packager).
 *   2. STATE wiring     - which file WRITES a scoped state key (setState/setMultiState),
 *                        and which file READS/subscribes to it (flows + scp triggers).
 *
 * Input  (resolved against cwd): --app <path> | $OPUS_APP_JSON | cwd package.json
 *         opusPackagerConfig | cwd/public/app.json
 * Output (resolved against cwd): <out>/app-graph.json + <out>/REPORT.md
 *         where <out> = --out <dir> | $OPUS_APP_GRAPH_OUT | cwd/app-graph-out
 *
 * No dependencies, no API cost. Safe to run on every packager rebuild.
 */

const fs = require('fs');
const path = require('path');

const { resolveAppJson, resolveOutDir, sourceRoots } = require('./config.cjs');

const ARGV = process.argv.slice(2);
const APP_JSON = resolveAppJson(ARGV);
const OUT_DIR = resolveOutDir(ARGV);
const OUT_GRAPH = path.join(OUT_DIR, 'app-graph.json');
const OUT_REPORT = path.join(OUT_DIR, 'REPORT.md');
const SRC_ROOTS = sourceRoots(APP_JSON);
const CWD = process.cwd();
const rel = p => path.relative(CWD, p).split(path.sep).join('/') || p;

const log = (...a) => console.log('[app-graph]', ...a);

if (!fs.existsSync(APP_JSON)) {
	log('app.json not found at ' + APP_JSON + ' — packager has not produced it yet. Skipping.');
	process.exit(0);
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Canonical node id for a packaged-tree path. ['@l2_dashboards','home','index.json'] -> '@l2_dashboards/home/index'
const nodeIdFromKeys = keys => keys.join('/').replace(/\.json$/i, '');

// Best-effort source-file path on disk for a node.
const sourcePathFromKeys = keys => {
	const [head, ...rest] = keys;
	if (head && head.startsWith('@')) {
		const ens = head.slice(1);
		return path.join(ens, ...rest); // relative to repo root
	}
	// root app entry (dashboard/index.json etc.)
	return path.join('legoz', 'app', 'dashboard', ...keys);
};

// ---------------------------------------------------------------------------
// Metadata scan (runs INSIDE a single packaged file's component tree)
// ---------------------------------------------------------------------------
// Resolve a target/source/from/to/accessor id token to { scope, relId }, using
// the enclosing (scope, relId) context for "self" / missing tokens.
//   undefined / null / "self"  -> the running component (ctx)
//   "app"                       -> { scope: 'app', relId: null }
//   "||scope||"                 -> { scope, relId: null }   (scope owner)
//   "||scope.relId||"           -> { scope, relId }
//   "literalId"                 -> { scope: literalId, relId: null }
const resolveToken = (token, ctx) => {
	if (token === undefined || token === null || token === 'self')
		// "self" with no enclosing declared scope (a mounted fragment trait) resolves
		// at runtime to wherever it is composed; statically we mark it "self".
		return { scope: ctx.scope || 'self', relId: ctx.relId };
	if (typeof token !== 'string')
		return null;

	const m = token.match(/^\|\|([^|]+)\|\|$/);
	if (m) {
		const inner = m[1];
		const dot = inner.indexOf('.');
		if (dot === -1)
			return { scope: inner, relId: null };

		return { scope: inner.slice(0, dot), relId: inner.slice(dot + 1) };
	}
	if (token === 'app')
		return { scope: 'app', relId: null };

	return { scope: token, relId: null };
};

// Matches state accessor reads inside any string:
//   state.||scope(.relId)||.key | state.self.key | state.app.key | state.<id>.key
const ACCESSOR_RE = /state\.(\|\|[^|]+\|\||self|app|[A-Za-z0-9_$]+)\.([A-Za-z0-9_$%]+)/g;

const scanMeta = meta => {
	const traits = [];
	const scopes = new Set();
	const writes = []; // { scope, relId, key }
	const reads = []; // { scope, relId, key }
	let componentType = null;

	const add = (arr, idObj, key) => {
		if (!idObj || idObj.scope === null || key === undefined || key === null)
			return;
		arr.push({ scope: idObj.scope, relId: idObj.relId ?? null, key: String(key) });
	};

	const scanString = (str, ctx) => {
		ACCESSOR_RE.lastIndex = 0;
		let m;
		while ((m = ACCESSOR_RE.exec(str)) !== null)
			add(reads, resolveToken(m[1], ctx), m[2]);
	};

	const walk = (n, ctx, depth) => {
		if (typeof n === 'string') {
			scanString(n, ctx);

			return;
		}
		if (Array.isArray(n)) {
			n.forEach(c => walk(c, ctx, depth));

			return;
		}
		if (!n || typeof n !== 'object')
			return;

		// Update the enclosing (scope, relId) context. Declaring a scope makes this
		// component that scope's owner (relId null); a relId addresses it within ctx.scope.
		let nodeCtx = ctx;
		if (n.scope !== undefined) {
			const all = Array.isArray(n.scope) ? n.scope : [n.scope];
			all.forEach(x => { if (typeof x === 'string') scopes.add(x); });
			const primary = all.find(x => typeof x === 'string');
			if (primary !== undefined)
				nodeCtx = { scope: primary, relId: null };
		} else if (typeof n.relId === 'string') {
			nodeCtx = { scope: ctx.scope, relId: n.relId };
		}

		if (depth === 0 && typeof n.type === 'string')
			componentType = n.type;

		// trait references
		if (typeof n.trait === 'string')
			traits.push(n.trait);
		if (Array.isArray(n.traits)) {
			n.traits.forEach(t => {
				if (typeof t === 'string')
					traits.push(t);
				else if (t && typeof t === 'object' && typeof t.trait === 'string')
					traits.push(t.trait);
			});
		}

		// WRITES: setState / setMultiState (no target => self)
		if (n.type === 'setState' || n.type === 'setMultiState') {
			const tgt = resolveToken(n.target, nodeCtx);
			if (n.type === 'setState')
				add(writes, tgt, n.key);
			else if (n.value && typeof n.value === 'object' && !Array.isArray(n.value))
				Object.keys(n.value).forEach(k => add(writes, tgt, k));
		}

		// FLOWS: read (from|self . fromKey) AND write (to|self . toKey)
		if (Array.isArray(n.flows)) {
			n.flows.forEach(f => {
				if (!f || typeof f !== 'object')
					return;
				if (f.fromKey !== undefined)
					add(reads, resolveToken(f.from, nodeCtx), f.fromKey);
				if (f.toKey !== undefined)
					add(writes, resolveToken(f.to, nodeCtx), f.toKey);
			});
		}

		// scp triggers: subscriptions (reads) via source / sourceList + key
		if (n.event !== undefined && n.key !== undefined) {
			if (n.source !== undefined)
				add(reads, resolveToken(n.source, nodeCtx), n.key);
			if (Array.isArray(n.sourceList))
				n.sourceList.forEach(s => add(reads, resolveToken(s, nodeCtx), n.key));
		}

		for (const v of Object.values(n))
			walk(v, nodeCtx, depth + 1);
	};

	walk(meta, { scope: null, relId: null }, 0);

	const dedup = arr => {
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

	return {
		traits: [...new Set(traits)],
		scopes: [...scopes],
		writes: dedup(writes),
		reads: dedup(reads),
		componentType
	};
};

// ---------------------------------------------------------------------------
// Filesystem-layer walk of app.dashboard -> file nodes
// ---------------------------------------------------------------------------
const buildNodes = dashboard => {
	const nodes = {};

	const walkFs = (obj, keys) => {
		if (!obj || typeof obj !== 'object' || Array.isArray(obj))
			return;

		for (const [k, v] of Object.entries(obj)) {
			if (!v || typeof v !== 'object')
				continue;

			if (/\.json$/i.test(k)) {
				// FILE node — v is component metadata, do not treat deeper keys as fs
				const keyPath = [...keys, k];
				const id = nodeIdFromKeys(keyPath);
				const scanned = scanMeta(v);
				const src = sourcePathFromKeys(keyPath);

				nodes[id] = {
					id,
					sourcePath: src.split(path.sep).join('/'),
					present: SRC_ROOTS.some(r => fs.existsSync(path.join(r, src))),
					componentType: scanned.componentType,
					scopesDeclared: scanned.scopes,
					traitsOutRaw: scanned.traits,
					writes: scanned.writes,
					reads: scanned.reads
				};
			} else {
				// FOLDER — recurse
				walkFs(v, [...keys, k]);
			}
		}
	};

	walkFs(dashboard, []);

	return nodes;
};

// ---------------------------------------------------------------------------
// Resolve trait edges + reverse index
// ---------------------------------------------------------------------------
const resolveEdges = nodes => {
	const ids = new Set(Object.keys(nodes));
	const resolve = ref => {
		if (ids.has(ref))
			return ref;
		if (ids.has(ref + '/index'))
			return ref + '/index';

		return null;
	};
	// A ref supplied at runtime (trait prop %x%, eval $...$, accessor ((..)), theme {..})
	// cannot be resolved statically and is NOT a broken reference.
	const isDynamic = ref => /[%${]/.test(ref) || ref.includes('((') || ref.includes('{{');

	for (const node of Object.values(nodes)) {
		node.traitsOut = [];
		node.danglingTraits = []; // static refs to a target that does not exist
		node.dynamicTraits = []; // runtime-supplied trait paths (expected, not broken)
		node.referencedBy = [];
	}

	for (const node of Object.values(nodes)) {
		for (const ref of node.traitsOutRaw) {
			const target = resolve(ref);
			if (target) {
				if (!node.traitsOut.includes(target))
					node.traitsOut.push(target);
			} else if (isDynamic(ref)) {
				if (!node.dynamicTraits.includes(ref))
					node.dynamicTraits.push(ref);
			} else if (!node.danglingTraits.includes(ref)) {
				node.danglingTraits.push(ref);
			}
		}
		delete node.traitsOutRaw;
	}

	for (const node of Object.values(nodes)) {
		for (const target of node.traitsOut)
			nodes[target].referencedBy.push(node.id);
	}
};

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
const main = () => {
	const started = process.hrtime.bigint();
	const app = JSON.parse(fs.readFileSync(APP_JSON, 'utf8'));
	if (!app.dashboard)
		throw new Error('app.json has no "dashboard" key');

	const nodes = buildNodes(app.dashboard);
	resolveEdges(nodes);

	const list = Object.values(nodes);
	const danglingNodes = list.filter(n => n.danglingTraits.length);
	const dynamicRefCount = list.reduce((s, n) => s + n.dynamicTraits.length, 0);
	const orphans = list.filter(n => n.referencedBy.length === 0);
	const totalTraitEdges = list.reduce((s, n) => s + n.traitsOut.length, 0);
	const totalWrites = list.reduce((s, n) => s + n.writes.length, 0);
	const totalReads = list.reduce((s, n) => s + n.reads.length, 0);

	const appMtime = fs.statSync(APP_JSON).mtime.toISOString();

	const graph = {
		source: rel(APP_JSON),
		appMtime,
		stats: {
			nodes: list.length,
			traitEdges: totalTraitEdges,
			danglingRefs: danglingNodes.reduce((s, n) => s + n.danglingTraits.length, 0),
			dynamicRefs: dynamicRefCount,
			orphanNodes: orphans.length,
			stateWrites: totalWrites,
			stateReads: totalReads
		},
		nodes
	};

	if (!fs.existsSync(OUT_DIR))
		fs.mkdirSync(OUT_DIR, { recursive: true });

	fs.writeFileSync(OUT_GRAPH, JSON.stringify(graph, null, '\t') + '\n', 'utf8');

	// Human report
	const lines = [];
	lines.push('# app-graph report');
	lines.push('');
	lines.push('Compiled from `' + graph.source + '` (packaged ' + appMtime + ').');
	lines.push('');
	lines.push('| metric | count |');
	lines.push('| --- | --- |');
	lines.push('| file nodes | ' + graph.stats.nodes + ' |');
	lines.push('| trait edges | ' + graph.stats.traitEdges + ' |');
	lines.push('| dangling trait refs (static, target missing) | ' + graph.stats.danglingRefs + ' |');
	lines.push('| dynamic trait refs (runtime-supplied) | ' + graph.stats.dynamicRefs + ' |');
	lines.push('| orphan nodes (never composed) | ' + graph.stats.orphanNodes + ' |');
	lines.push('| state writes | ' + graph.stats.stateWrites + ' |');
	lines.push('| state reads/subscriptions | ' + graph.stats.stateReads + ' |');
	lines.push('');
	if (danglingNodes.length) {
		lines.push('## Dangling trait references (target not in package)');
		lines.push('');
		danglingNodes.forEach(n => {
			n.danglingTraits.forEach(r => lines.push('- `' + n.id + '` -> `' + r + '`'));
		});
		lines.push('');
	}
	lines.push('Query with: `opus-ui-app-graph <command>` (run with no args for help).');
	lines.push('');
	fs.writeFileSync(OUT_REPORT, lines.join('\n'), 'utf8');

	const ms = Number(process.hrtime.bigint() - started) / 1e6;
	log('built ' + graph.stats.nodes + ' nodes, ' + graph.stats.traitEdges + ' trait edges, '
		+ graph.stats.danglingRefs + ' dangling, ' + graph.stats.orphanNodes + ' orphans in ' + ms.toFixed(0) + 'ms');
	log('-> ' + rel(OUT_GRAPH));
};

try {
	main();
} catch (e) {
	console.error('[app-graph] build failed:', e.message);
	process.exit(1);
}
