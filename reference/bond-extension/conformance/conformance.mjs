#!/usr/bin/env node
// Conformance runner for the x402 `bond` extension (spec form, extensions.bond.info).
// Runs the shared test vectors against any implementation through a small line protocol, so one
// command checks a client in any language:
//
//   node conformance.mjs -- python3 my_adapter.py
//
// Protocol (one JSON object per line, UTF-8). For every case the runner starts the command once
// (no shell), writes one request to its stdin and reads its stdout:
//   runner -> impl  {"v":1,"id":"p3","op":"parse","extensions":{...}}
//   runner -> impl  {"v":1,"id":"v5","op":"verify","info":{...},"deps":{supportedNetworks,trustedPrograms,usdcMint,tokenPrograms}}
//   impl -> runner  {"id":"v5","rpc":<JSON-RPC request body>}        (only when the impl reads the chain)
//   runner -> impl  {"id":"v5","rpcAnswer":<answer>} or {"id":"v5","rpcError":"<transport failure>"}
//   impl -> runner  {"id":"v5","result":<parse or verify result>}
// The runner closes stdin after the result. Nothing touches a network: every RPC answer comes from
// the vector file. A case passes when the result equals the vector's `expect` and the impl made
// exactly the expected RPC reads (0 or 1, getAccountInfo jsonParsed confirmed on bondAccount).
// An `eip155` vector file (test-vectors-spec-eip155.json, no parse cases) lists one answer per read: read 1 is the
// batch [eth_chainId, eth_getBlockByNumber("safe", false)], read 2 the batch [eth_call decimals(), eth_call
// balanceOf(bondAccount)] on asset at that block (addresses compared case-insensitively); "TRANSPORT" = rpcError.
// Internal review only, not independently audited.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MAX_LINE = 1 << 20;

/** Split a command string into argv without a shell. Accepts a JSON array or space-separated words with "..." / '...' quoting. */
export function parseCommand(s) {
  const t = String(s ?? '').trim();
  if (!t) throw new Error('command is empty');
  if (t.startsWith('[')) {
    const a = JSON.parse(t);
    if (!Array.isArray(a) || !a.length || !a.every((x) => typeof x === 'string' && x.length)) throw new Error('command JSON must be a non-empty array of strings');
    return a;
  }
  const out = [];
  let cur = '', q = null, has = false;
  for (const ch of t) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; has = true; continue; }
    if (/\s/.test(ch)) { if (has || cur) out.push(cur); cur = ''; has = false; continue; }
    cur += ch;
  }
  if (q) throw new Error('unclosed quote in command');
  if (has || cur) out.push(cur);
  return out;
}

/** JSON equality (object key order ignored, 5 and 5.0 equal). */
export function sameJson(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) return a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  const ka = Object.keys(a), kb = Object.keys(b);
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && sameJson(a[k], b[k]));
}

/** The cases a vector file defines, as runner requests plus what to expect. */
export function casesFrom(vectors) {
  if (!vectors || !Array.isArray(vectors.verify) || !vectors.deps || !(Array.isArray(vectors.parse) || vectors.deps.evmUsdc)) throw new Error('not a bond spec vector file');
  const deps = vectors.deps;
  const out = [];
  (vectors.parse ?? []).forEach((t, i) => out.push({ id: `p${i}`, kind: 'parse', name: t.name, request: { v: 1, id: `p${i}`, op: 'parse', extensions: t.extensions }, expect: t.expect, reads: 0 }));
  vectors.verify.forEach((t, i) => out.push({
    id: `v${i}`, kind: 'verify', name: t.name, request: { v: 1, id: `v${i}`, op: 'verify', info: t.info, deps },
    expect: t.expect, reads: t.read ? 1 : 0, rpc: t.rpc, rpcError: t.rpcError, account: t.info?.bondAccount,
    ...(Array.isArray(t.rpc) ? { evm: true, reads: t.rpc.length, answers: t.rpc, asset: t.info?.asset } : {}),
  }));
  return out;
}

function checkRpcBody(body, account) {
  if (!body || typeof body !== 'object' || body.method !== 'getAccountInfo') return 'RPC request is not getAccountInfo';
  if (!sameJson(body.params, [account, { encoding: 'jsonParsed', commitment: 'confirmed' }])) return 'RPC params must be [bondAccount, {"encoding":"jsonParsed","commitment":"confirmed"}]';
  return null;
}

const lc = (x) => String(x ?? '').toLowerCase();
const blockOf = (answer) => (Array.isArray(answer) ? answer.find((a) => a?.id === 2)?.result?.number : undefined);

/** Check read `n` (0-based) of an eip155 case: the batch the vectors answer. */
export function checkEvmRead(body, n, c) {
  const want = n === 0 ? ['eth_chainId', 'eth_getBlockByNumber'] : ['eth_call', 'eth_call'];
  if (!Array.isArray(body) || body.length !== 2) return `read ${n + 1} must be a JSON-RPC batch of 2`;
  const byId = new Map(body.map((b) => [b?.id, b]));
  const items = [byId.get(1), byId.get(2)];
  if (!items.every((b, i) => b && b.method === want[i])) return `read ${n + 1} must be ids 1,2 = ${want.join(', ')}`;
  if (n === 0) return sameJson(items[1].params, ['safe', false]) ? null : 'eth_getBlockByNumber params must be ["safe", false]';
  const block = blockOf(c.answers[0]);
  const holder = lc(c.account).replace(/^0x/, '');
  const data = ['0x313ce567', '0x70a08231' + '0'.repeat(24) + holder];
  for (let i = 0; i < 2; i++) {
    const [call, tag] = items[i].params ?? [];
    if (lc(call?.to) !== lc(c.asset) || lc(call?.data) !== data[i]) return `eth_call ${i + 1} must call ${i ? 'balanceOf(bondAccount)' : 'decimals()'} on asset`;
    if (lc(tag) !== lc(block)) return `eth_call ${i + 1} must read at the safe block number ${block}`;
  }
  return null;
}

/** Run one case: start the command, exchange lines, judge. Never throws. */
export function runCase(argv, c, { timeoutMs = 10000, cwd } = {}) {
  return new Promise((resolve) => {
    let child;
    const reads = [];
    let buf = '', done = false, stderr = '';
    const finish = (ok, why, got) => {
      if (done) return; done = true; clearTimeout(timer);
      try { child.stdin.end(); } catch {}
      try { child.kill(); } catch {}
      resolve({ id: c.id, kind: c.kind, name: c.name, ok, why: ok ? undefined : why, got, reads: reads.length });
    };
    try {
      child = spawn(argv[0], argv.slice(1), { cwd, stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
    } catch (e) { resolve({ id: c.id, kind: c.kind, name: c.name, ok: false, why: `could not start: ${e.message}`, reads: 0 }); return; }
    const timer = setTimeout(() => finish(false, `no result within ${timeoutMs / 1000}s`), timeoutMs);
    child.on('error', (e) => finish(false, `could not start: ${e.message}`));
    child.stdin.on('error', () => {});
    child.stderr.on('data', (d) => { if (stderr.length < 4000) stderr += d; });
    child.on('exit', (code) => setTimeout(() => finish(false, `exited (${code}) before a result${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`), 50));
    const send = (o) => { try { child.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    child.stdout.on('data', (d) => {
      buf += d;
      if (buf.length > MAX_LINE) return finish(false, 'output line longer than 1 MiB');
      let nl;
      while (!done && (nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        let m;
        try { m = JSON.parse(line); } catch { return finish(false, `not JSON on stdout: ${line.slice(0, 80)}`); }
        if (!m || typeof m !== 'object' || m.id !== c.id) return finish(false, `line without id ${c.id}: ${line.slice(0, 80)}`);
        if ('rpc' in m) {
          reads.push(m.rpc);
          if (c.kind !== 'verify' || reads.length > c.reads) return finish(false, c.reads === 1 ? 'more than one RPC read' : c.reads ? `more than ${c.reads} RPC reads` : 'read the chain where the policy check alone decides');
          if (c.evm) {
            const n = reads.length - 1;
            const bad = checkEvmRead(m.rpc, n, c);
            if (bad) return finish(false, bad);
            const a = c.answers[n];
            send(a === 'TRANSPORT' ? { id: c.id, rpcError: 'transport' } : { id: c.id, rpcAnswer: a });
            continue;
          }
          const bad = checkRpcBody(m.rpc, c.account);
          if (bad) return finish(false, bad);
          send(c.rpcError !== undefined ? { id: c.id, rpcError: String(c.rpcError) } : { id: c.id, rpcAnswer: c.rpc });
          continue;
        }
        if ('result' in m) {
          if (reads.length !== c.reads) return finish(false, `expected ${c.reads} RPC read(s), saw ${reads.length}`, m.result);
          return sameJson(m.result, c.expect) ? finish(true, null, m.result) : finish(false, `result differs: got ${JSON.stringify(m.result)} want ${JSON.stringify(c.expect)}`, m.result);
        }
        if ('error' in m) return finish(false, `impl error: ${String(m.error).slice(0, 200)}`);
        return finish(false, `unknown line: ${line.slice(0, 80)}`);
      }
    });
    send(c.request);
  });
}

export async function runAll(argv, vectors, opts = {}) {
  const results = [];
  for (const c of casesFrom(vectors)) results.push(await runCase(argv, c, opts));
  const passed = results.filter((r) => r.ok).length;
  return { passed, total: results.length, results };
}

export function defaultVectorsPath() {
  for (const p of [join(HERE, 'test-vectors-spec.json'), join(HERE, '..', 'test-vectors-spec.json')]) if (existsSync(p)) return p;
  return null;
}

export function summaryMarkdown(run) {
  const esc = (s) => String(s).replace(/[|<>`]/g, (ch) => `&#${ch.charCodeAt(0)};`).replace(/\r?\n/g, ' ');
  const fails = run.results.filter((r) => !r.ok);
  let md = `### x402 bond extension conformance\n\n**${run.passed}/${run.total} vectors pass.** Nothing was signed, paid or sent to a network.\n\n`;
  if (fails.length) md += `| Case | Why |\n|---|---|\n${fails.map((r) => `| ${r.kind}: ${esc(r.name)} | ${esc(r.why).slice(0, 300)} |`).join('\n')}\n`;
  return md;
}

const USAGE = 'usage: node conformance.mjs [--vectors file] [--timeout seconds] [--json report.json] -- <command> [args...]\n       (or set BOND_CONFORMANCE_COMMAND)';

async function main(args) {
  let vectorsPath = null, timeout = 10, jsonOut = null, cmd = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { cmd = args.slice(i + 1); break; }
    else if (a === '--vectors') vectorsPath = args[++i];
    else if (a === '--timeout') timeout = Number(args[++i]);
    else if (a === '--json') jsonOut = args[++i];
    else if (a === '-h' || a === '--help') { console.log(USAGE); return 0; }
    else { console.error(`unknown option ${a}\n${USAGE}`); return 2; }
  }
  try { if (!cmd || !cmd.length) cmd = process.env.BOND_CONFORMANCE_COMMAND ? parseCommand(process.env.BOND_CONFORMANCE_COMMAND) : null; }
  catch (e) { console.error(`command: ${e.message}`); return 2; }
  if (!cmd || !cmd.length) { console.error(USAGE); return 2; }
  if (!Number.isFinite(timeout) || timeout < 1 || timeout > 120) { console.error('--timeout must be 1 to 120 seconds'); return 2; }
  vectorsPath ||= defaultVectorsPath();
  if (!vectorsPath) { console.error('vector file not found; pass --vectors'); return 2; }
  let vectors;
  try { vectors = JSON.parse(readFileSync(vectorsPath, 'utf8')); casesFrom(vectors); } catch (e) { console.error(`vectors: ${e.message}`); return 2; }
  const run = await runAll(cmd, vectors, { timeoutMs: timeout * 1000 });
  for (const r of run.results) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.kind}: ${r.name}${r.ok ? '' : ` — ${r.why}`}`);
  console.log(`${run.passed}/${run.total} vectors pass`);
  if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ vectors: vectorsPath, command: cmd, ...run, signedOrPaid: false }, null, 2));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryMarkdown(run));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `passed=${run.passed}\ntotal=${run.total}\n`);
  return run.passed === run.total ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main(process.argv.slice(2)).then((c) => process.exit(c));
