import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseCommand, sameJson, casesFrom, runAll, summaryMarkdown, defaultVectorsPath } from '../conformance.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const PY = process.env.PYTHON || 'python3';
const vectors = JSON.parse(readFileSync(join(ROOT, '..', 'test-vectors-spec.json'), 'utf8'));
const ref = [PY, join(ROOT, 'adapters', 'python_ref.py')];
const mutant = (m) => ({ argv: [PY, join(HERE, 'fixtures', 'mutant.py')], env: m });

async function runMutant(m, opts = {}) {
  process.env.MUTANT = m;
  try { return await runAll(mutant(m).argv, vectors, { timeoutMs: 5000, ...opts }); } finally { delete process.env.MUTANT; }
}

test('parseCommand: words, quotes, JSON array', () => {
  assert.deepEqual(parseCommand('python3 a.py'), ['python3', 'a.py']);
  assert.deepEqual(parseCommand(`node "my dir/a.mjs" '' x`), ['node', 'my dir/a.mjs', '', 'x']);
  assert.deepEqual(parseCommand('["go","run","./cmd/adapter"]'), ['go', 'run', './cmd/adapter']);
  assert.throws(() => parseCommand(''));
  assert.throws(() => parseCommand('node "x'));
  assert.throws(() => parseCommand('[1]'));
  assert.deepEqual(parseCommand('a;rm -rf /'), ['a;rm', '-rf', '/']); // no shell: ; is just a character
});

test('sameJson ignores key order, compares numbers by value', () => {
  assert.ok(sameJson({ a: 5, b: [1, { c: null }] }, { b: [1, { c: null }], a: 5.0 }));
  assert.ok(!sameJson({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!sameJson([1], { 0: 1 }));
  assert.ok(!sameJson(null, {}));
});

test('vector file gives 29 cases and is the default next to the runner', () => {
  assert.equal(casesFrom(vectors).length, vectors.parse.length + vectors.verify.length);
  assert.ok(defaultVectorsPath().endsWith('test-vectors-spec.json'));
  assert.throws(() => casesFrom({}));
});

test('Python reference passes every vector', async () => {
  const run = await runAll(ref, vectors, { timeoutMs: 10000 });
  assert.deepEqual(run.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.why}`), []);
  assert.equal(run.passed, run.total);
});

test('a client that reads the chain before the policy check fails the no-read cases', async () => {
  const run = await runMutant('always_rpc');
  const byName = new Map(run.results.filter((r) => r.kind === 'verify').map((r) => [r.name, r]));
  for (const t of vectors.verify) {
    const r = byName.get(t.name);
    assert.equal(r.ok, false, t.name);
    assert.match(r.why, t.read ? /more than one RPC read/ : /policy check alone decides/, t.name);
  }
  assert.ok(run.results.filter((r) => r.kind === 'parse').every((r) => r.ok));
});

test('wrong RPC commitment, wrong code, USD value on a non-USDC asset are caught', async () => {
  for (const [m, min] of [['wrong_commitment', 10], ['wrong_code', 3], ['usd_on_any_asset', 1]]) {
    const run = await runMutant(m);
    assert.ok(run.total - run.passed >= min, `${m}: only ${run.total - run.passed} failed`);
  }
});

test('crash, noise on stdout and a hang fail cleanly', async () => {
  const crash = await runMutant('crash');
  assert.equal(crash.passed, 0);
  assert.match(crash.results[0].why, /exited \(3\)/);
  const noise = await runMutant('noise');
  assert.equal(noise.passed, 0);
  assert.match(noise.results[0].why, /not JSON/);
  process.env.MUTANT = 'hang';
  try {
    const { runCase } = await import('../conformance.mjs');
    const r = await runCase(mutant('hang').argv, casesFrom(vectors)[0], { timeoutMs: 1500 });
    assert.equal(r.ok, false);
    assert.match(r.why, /no result within/);
  } finally { delete process.env.MUTANT; }
});

test('a command that does not exist fails every case without throwing', async () => {
  const run = await runAll(['definitely-not-a-command-402'], { ...vectors, parse: vectors.parse.slice(0, 1), verify: [] }, { timeoutMs: 3000 });
  assert.equal(run.passed, 0);
  assert.match(run.results[0].why, /could not start|exited/);
});

test('CLI: exit 0 on pass, 1 on a failing client, 2 on usage; summary escapes', () => {
  const cli = join(ROOT, 'conformance.mjs');
  const ok = spawnSync(process.execPath, [cli, '--', ...ref], { encoding: 'utf8' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /29\/29 vectors pass/);
  const bad = spawnSync(process.execPath, [cli, '--', mutant('x').argv[0], mutant('x').argv[1]], { encoding: 'utf8', env: { ...process.env, MUTANT: 'wrong_code' } });
  assert.equal(bad.status, 1);
  const usage = spawnSync(process.execPath, [cli], { encoding: 'utf8', env: { ...process.env, BOND_CONFORMANCE_COMMAND: '' } });
  assert.equal(usage.status, 2);
  const md = summaryMarkdown({ passed: 0, total: 1, results: [{ ok: false, kind: 'parse', name: 'a|b<script>', why: 'x\ny' }] });
  assert.ok(!md.includes('<script>') && !md.includes('a|b'));
});

const [maj, min] = process.versions.node.split('.').map(Number);
test('TypeScript reference passes every vector through the same runner', { skip: maj < 22 || (maj === 22 && min < 18) ? 'needs Node 22.18+ type stripping' : false }, async () => {
  const run = await runAll([process.execPath, join(ROOT, 'adapters', 'ts_ref.mjs')], vectors, { timeoutMs: 10000 });
  assert.deepEqual(run.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.why}`), []);
});

const evmVectors = JSON.parse(readFileSync(join(ROOT, '..', 'test-vectors-spec-eip155.json'), 'utf8'));
test('eip155 block: Python reference passes all, a client without EVM rules fails the read cases', async () => {
  const run = await runAll(ref, evmVectors, { timeoutMs: 10000 });
  assert.deepEqual(run.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.why}`), []);
  assert.equal(run.total, evmVectors.verify.length);
  // The Solana-only mutant baseline (unchanged ref with eip155 removed from its view) must not pass a case that reads.
  const solanaOnly = await runAll(ref, { ...evmVectors, deps: { ...evmVectors.deps, supportedNetworks: [] } }, { timeoutMs: 10000 });
  for (const r of solanaOnly.results) {
    const t = evmVectors.verify.find((v) => v.name === r.name);
    if (t.rpc.length) assert.equal(r.ok, false, r.name);
  }
});

test('eip155 block: a read at the wrong block or on the wrong address is caught', async () => {
  const { checkEvmRead } = await import('../conformance.mjs');
  const c = casesFrom(evmVectors).find((x) => x.name === 'verified usdc on base');
  const first = [{ jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] }, { jsonrpc: '2.0', id: 2, method: 'eth_getBlockByNumber', params: ['safe', false] }];
  assert.equal(checkEvmRead(first, 0, c), null);
  assert.match(checkEvmRead([first[0], { ...first[1], params: ['latest', false] }], 0, c), /safe/);
  const block = c.answers[0][1].result.number;
  const holder = c.account.toLowerCase().slice(2);
  const second = (tag, to = c.asset, h = holder) => [
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to, data: '0x313ce567' }, tag] },
    { jsonrpc: '2.0', id: 2, method: 'eth_call', params: [{ to, data: '0x70a08231' + '0'.repeat(24) + h }, tag] }];
  assert.equal(checkEvmRead(second(block), 1, c), null);
  assert.equal(checkEvmRead(second(block, c.asset.toUpperCase().replace('0X', '0x')), 1, c), null);
  assert.match(checkEvmRead(second('latest'), 1, c), /safe block/);
  assert.match(checkEvmRead(second(block, '0x' + '1'.repeat(40)), 1, c), /on asset/);
  assert.match(checkEvmRead(second(block, c.asset, '2'.repeat(40)), 1, c), /balanceOf/);
});

test('eip155 block: TypeScript reference passes all through the same runner', { skip: maj < 22 || (maj === 22 && min < 18) ? 'needs Node 22.18+ type stripping' : false }, async () => {
  const run = await runAll([process.execPath, join(ROOT, 'adapters', 'ts_ref.mjs')], evmVectors, { timeoutMs: 10000 });
  assert.deepEqual(run.results.filter((r) => !r.ok).map((r) => `${r.name}: ${r.why}`), []);
});
