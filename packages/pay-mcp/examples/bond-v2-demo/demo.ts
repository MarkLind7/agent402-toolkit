// Agent402 Bond v2 demo on a local mainnet fork (Surfpool). No real funds, nothing is sent to mainnet.
// An agent buys a job through the real @agent402-dev/pay-mcp tools; the demo seller (run by this script) does not
// deliver; after deliver_by + grace the buyer's own tool settles on chain and gets its deposit plus the seller bond back,
// with no human step after the purchase. Then the normal path for comparison: delivered, verified, accepted, paid.
//
//   surfpool start --network mainnet --no-tui      (another terminal)
//   npx tsx packages/pay-mcp/examples/bond-v2-demo/demo.ts   (from the repo root, after npm install)
//   ... demo.ts --serve   keeps the fork wallets and the demo seller running and prints an MCP server config, so an agent
//                         built with any framework can call the same tools itself (see README, "Use it from your own agent").
//
// The fork loads the Bond v2 program exactly as deployed on mainnet. Keys are created now and funded with Surfpool
// cheatcodes; the script refuses to run against any non-local RPC. Prints public addresses and amounts only.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Connection, Keypair, LAMPORTS_PER_SOL, PublicKey, Transaction } from '@solana/web3.js';
import { getAccount, getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from '@solana/spl-token';
import nacl from 'tweetnacl';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import * as v2 from '@agent402-dev/bond-client/v2';
import * as job from '@agent402-dev/bond-client/job-v2';
import { rpcClock } from '@agent402-dev/pay-mcp/bond';
import { bondPolicyFromEnv, bondRpc } from '@agent402-dev/pay-mcp/bond-sign';
import { bondV2PolicyFromEnv, resolveV2Program } from '@agent402-dev/pay-mcp/bond-v2';
import { jsonlHistory } from '@agent402-dev/pay-mcp/history';
import { rpcAccounts } from '@agent402-dev/pay-mcp/locks';
import { policyFromEnv } from '@agent402-dev/pay-mcp/policy';
import { createPayServer } from '@agent402-dev/pay-mcp/tools';
import { loadWallet } from '@agent402-dev/pay-mcp/wallet';

const RPC = process.env.BOND_RPC ?? 'http://127.0.0.1:8899';
if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(RPC).hostname)) throw new Error('local Surfpool only (BOND_RPC must be on this machine)');

const conn = new Connection(RPC, 'confirmed');
const USDC = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const U = 1_000_000n;
const PORT = Number(process.env.BOND_DEMO_PORT ?? 8791);
const SERVE = process.argv.includes('--serve');
const BASE = `http://127.0.0.1:${PORT}`;
const PROGRAM = v2.BOND_V2_PROGRAM_ID;
// Same terms as the mainnet demo. The program requires the seller bond to be at most 20% of the price.
const TERMS = { price: (5n * U) / 2n, sellerBond: U / 2n, buyerDeposit: U / 5n, deliverSeconds: 300n, grace: 3600n, reviewWindow: 3600n };
const usd = (n: bigint) => `${n / U}.${String(n % U).padStart(6, '0').replace(/0+$/, '') || '0'}`;
const tx = (sig: string) => sig;

let failed = 0;
const check = (ok: boolean, label: string) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}`); };
async function cheat(method: string, params: unknown[]) {
  const r = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }).catch(() => null);
  if (!r) throw new Error(`cannot reach ${RPC}: start Surfpool first (surfpool start --network mainnet --no-tui)`);
  const j = (await r.json()) as { error?: { message: string } };
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
}
async function sendWeb3(t: Transaction, signers: Keypair[]) {
  t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
  t.feePayer = signers[0].publicKey;
  t.sign(...signers);
  const sig = await conn.sendRawTransaction(t.serialize(), { preflightCommitment: 'confirmed' });
  for (let i = 0; i < 120; i++) {
    const st = (await conn.getSignatureStatuses([sig])).value[0];
    if (st?.err) throw new Error(`${sig}: ${JSON.stringify(st.err)}`);
    if (st?.confirmationStatus === 'confirmed' || st?.confirmationStatus === 'finalized') return sig;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`${sig} not confirmed`);
}
const nowChain = async () => Buffer.from((await conn.getAccountInfo(new PublicKey('SysvarC1ock11111111111111111111111111111111'), 'confirmed'))!.data).readBigInt64LE(32);
const bal = async (a: PublicKey) => { try { return (await getAccount(conn, a, 'confirmed', TOKEN_PROGRAM_ID)).amount; } catch { return 0n; } };
async function timeTravel(target: bigint) {
  // A fork whose clock already passed the target needs no travel (Surfpool refuses a timestamp in the past).
  if ((await nowChain()) >= target) return;
  let err: Error | undefined;
  try { await cheat('surfnet_timeTravel', [{ absoluteTimestamp: Number(target) * 1000 }]); } catch (e) { err = e as Error; }
  if ((await nowChain()) < target) {
    try { await cheat('surfnet_timeTravel', [{ absoluteTimestamp: Number(target) }]); } catch (e) { err = e as Error; }
  }
  const now = await nowChain();
  if (now < target) throw new Error(`could not move the fork clock to ${target} (now ${now})${err ? `: ${err.message}` : ''}; restart Surfpool for a fresh fork and run again`);
}

// --- wallets: throwaway keys, funded on the fork like the mainnet demo wallets (5 USDC + 0.025 SOL each)
const seller = Keypair.generate(), buyer = Keypair.generate();
for (const k of [seller, buyer]) {
  await cheat('surfnet_setAccount', [k.publicKey.toBase58(), { lamports: 0.025 * LAMPORTS_PER_SOL }]);
  await cheat('surfnet_setTokenAccount', [k.publicKey.toBase58(), USDC.toBase58(), { amount: Number(5n * U) }, TOKEN_PROGRAM_ID.toBase58()]);
}
// The fork reads the program, its config and the USDC counter from mainnet; stop if any is missing instead of creating them.
if (PROGRAM.toBase58() !== 'Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev') throw new Error(`unexpected Bond v2 program ${PROGRAM.toBase58()}`);
for (const [what, a] of [['program', PROGRAM], ['config', v2.configPdaV2()], ['USDC counter', v2.counterPdaV2(USDC)]] as const) {
  if (!(await conn.getAccountInfo(a))) throw new Error(`Bond v2 ${what} not found on the fork: is Surfpool forking mainnet (--network mainnet) and online?`);
}
const sAta = getAssociatedTokenAddressSync(USDC, seller.publicKey), bAta = getAssociatedTokenAddressSync(USDC, buyer.publicKey);
console.log(`network local Surfnet (mainnet fork) | Bond v2 program ${PROGRAM.toBase58()}`);
console.log(`demo seller ${seller.publicKey.toBase58()} | demo buyer ${buyer.publicKey.toBase58()} (throwaway keys)`);

// --- demo seller (quote / open / deliver); "silent" deals are never delivered
const quote: job.JobQuoteV2 = {
  protocol: job.JOB_PROTOCOL_V2, program: PROGRAM.toBase58(), seller: seller.publicKey.toBase58(), sellerPayout: sAta.toBase58(), mint: USDC.toBase58(),
  tokenProgram: TOKEN_PROGRAM_ID.toBase58(), price: String(TERMS.price), sellerBond: String(TERMS.sellerBond), buyerDeposit: String(TERMS.buyerDeposit),
  deliverSeconds: String(TERMS.deliverSeconds), grace: String(TERMS.grace), reviewWindow: String(TERMS.reviewWindow), sellerShareBps: 0, arbiter: null, arbiterWindow: '0',
  description: 'Agent402 demo seller: echo the input in upper case.',
};
interface Job { input: string; jobHash: Uint8Array; nonce: bigint; marked?: { result: string; outputHash: Uint8Array; sig: string } }
const jobs = new Map<string, Job>();
let silentNext = false;
const silent = new Set<string>();
let stopServe = () => {};
let nonceSeq = BigInt(Date.now());
const http = createServer(async (req, res) => {
  const body = await new Promise<string>((ok) => { let s = ''; req.on('data', (c) => (s += c)); req.on('end', () => ok(s)); });
  const send = (code: number, o: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  try {
    if (req.url === '/quote') return send(200, quote);
    if (req.url === '/open' && req.method === 'POST') {
      const { buyer: b, input } = JSON.parse(body) as { buyer: string; input: string };
      const buyerPk = new PublicKey(b);
      const nonce = nonceSeq++;
      const deliverBy = (await nowChain()) + TERMS.deliverSeconds;
      const jobHash = await job.jobHashV2({ program: PROGRAM.toBase58(), seller: quote.seller, buyer: b, nonce, deliverBy, input, description: quote.description });
      const ref: v2.DealRef = { seller: seller.publicKey, buyer: buyerPk, nonce, mint: USDC, tokenProgram: TOKEN_PROGRAM_ID };
      const ix = v2.openV2(ref, { sellerToken: sAta, buyerToken: getAssociatedTokenAddressSync(USDC, buyerPk), sellerPayout: sAta, buyerPayout: getAssociatedTokenAddressSync(USDC, buyerPk) }, {
        price: TERMS.price, sellerBond: TERMS.sellerBond, buyerDeposit: TERMS.buyerDeposit, deliverBy, grace: TERMS.grace, reviewWindow: TERMS.reviewWindow,
        sellerShareBps: 0, arbiterWindow: 0n, jobHash,
      });
      const t = new Transaction().add(ix);
      t.recentBlockhash = (await conn.getLatestBlockhash('confirmed')).blockhash;
      t.feePayer = seller.publicKey;
      t.partialSign(seller);
      const deal = v2.dealOfV2(ref).toBase58();
      jobs.set(deal, { input, jobHash, nonce });
      // --serve: the agent picks the scene through its job input ("no-deliver" = the seller breaks its promise)
      if (silentNext || (SERVE && /no-deliver/i.test(input))) { silent.add(deal); silentNext = false; }
      return send(200, { deal, nonce: String(nonce), jobHash: job.toHex(jobHash), transaction: t.serialize({ requireAllSignatures: false }).toString('base64'),
        terms: { price: quote.price, sellerBond: quote.sellerBond, buyerDeposit: quote.buyerDeposit, deliverBy: String(deliverBy), grace: quote.grace, reviewWindow: quote.reviewWindow, sellerShareBps: 0, arbiter: null, arbiterWindow: '0' } });
    }
    if (req.url === '/deliver' && req.method === 'POST') {
      const { deal, expires, signature } = JSON.parse(body) as { deal: string; expires: number; signature: string };
      const j = jobs.get(deal);
      if (!j) return send(404, { error: 'unknown deal' });
      if (silent.has(deal)) return send(503, { error: 'not delivered (demo seller breaks its promise on purpose)' });
      const d = v2.decodeDealV2((await conn.getAccountInfo(new PublicKey(deal)))!.data);
      // Check the request's expiry against chain time, as the buyer's tool sets it from chain time (on this fork the clock
      // is moved ahead of the wall clock to pass deadlines without waiting).
      if (!(await job.verifyDeliverSignatureV2(d.buyer.toBase58(), deal, BASE, expires, signature, Number(await nowChain())))) return send(401, { error: 'bad signature' });
      if (!j.marked) {
        const result = j.input.toUpperCase();
        const outputHash = await job.outputHashV2(deal, j.jobHash, 'ok', result);
        const markSig = await sendWeb3(new Transaction().add(v2.markDeliveredV2({ seller: seller.publicKey, buyer: d.buyer, nonce: j.nonce, mint: USDC, tokenProgram: TOKEN_PROGRAM_ID }, outputHash)), [seller]);
        console.log(`     seller marked delivery: ${tx(markSig)}`);
        j.marked = { result, outputHash, sig: job.toBase64(nacl.sign.detached(job.outputMessageV2(deal, outputHash), seller.secretKey)) };
      }
      return send(200, { deal, status: 'ok', result: j.marked.result, outputHash: job.toHex(j.marked.outputHash), sellerSignature: j.marked.sig, markTx: null });
    }
    if (SERVE && req.url === '/stop' && req.method === 'POST') { send(200, { stopping: true }); stopServe(); return; }
    if (SERVE && req.url === '/fork/advance' && req.method === 'POST') {
      // local fork only: move the clock past deliver_by + grace of one deal (on mainnet this is a real wait)
      const { deal } = JSON.parse(body) as { deal: string };
      const info = await conn.getAccountInfo(new PublicKey(deal));
      if (!info) return send(404, { error: 'unknown deal' });
      const md = v2.markDeadlineV2(v2.decodeDealV2(info.data));
      await timeTravel(md + 2n);
      return send(200, { deal, clock: String(await nowChain()), markDeadline: String(md) });
    }
    send(404, { error: 'not found' });
  } catch (e) { send(500, { error: (e as Error).message }); }
});
await new Promise<void>((ok) => http.listen(PORT, '127.0.0.1', ok));

// --- buyer agent: the real pay-mcp tools over MCP
const dir = mkdtempSync(join(tmpdir(), 'bond-v2-demo-'));
// the buyer agent's wallet: a throwaway key file in a temp folder, removed at the end
const keyPath = join(dir, 'buyer.json');
writeFileSync(keyPath, JSON.stringify(Array.from(buyer.secretKey)));
try {
  const env = { X402_BOND_SELLERS: seller.publicKey.toBase58(), X402_BOND_MAX_USD: '3', X402_MAX_USD_PER_DAY: '5', X402_ALLOWED_DOMAINS: `127.0.0.1:${PORT}`,
    X402_BOND_V2_PROGRAM: PROGRAM.toBase58() };
  if (SERVE) {
    const server = [new URL('../../src/server.ts', import.meta.url), new URL('../../packages/pay-mcp/src/server.ts', import.meta.url)].map((u) => fileURLToPath(u)).find((f) => existsSync(f));
    if (!server) throw new Error('pay-mcp src/server.ts not found next to this example');
    const config = { mcpServers: { 'agent402-pay': { command: 'npx', args: ['tsx', server], env: { ...env, X402_KEYPAIR_PATH: keyPath, X402_RPC_URL: RPC, X402_HISTORY_PATH: join(dir, 'history.jsonl') } } } };
    const configPath = join(dir, 'mcp-config.json');
    writeFileSync(configPath, JSON.stringify(config, null, 2));
    console.log(`\n== serving (local fork only; Ctrl+C or POST ${BASE}/stop removes the throwaway key and stops the demo seller)`);
    console.log(`demo seller ${BASE} | job input containing "no-deliver" = the seller will not deliver`);
    console.log(`after opening a no-deliver deal: POST ${BASE}/fork/advance {"deal":"<deal>"} moves the fork clock past deliver_by + grace`);
    console.log(`MCP server config (stdio) for your agent framework: ${configPath}`);
    console.log(JSON.stringify(config, null, 2));
    console.log('Purchases ask for confirmation through MCP elicitation (form). If your MCP host cannot show one, bond_v2_start answers');
    console.log('confirmation_required and signs nothing; for this local fork only you may add "X402_BOND_CONFIRM_ABOVE_USD": "3" to the env.');
    await new Promise<void>((ok) => { stopServe = ok; process.once('SIGINT', () => ok()); process.once('SIGTERM', () => ok()); });
    console.log('stopped');
    process.exitCode = 0;
  } else {
  const policy = policyFromEnv(env);
  const wallet = await loadWallet(keyPath, policy, RPC);
  const history = jsonlHistory(join(dir, 'history.jsonl'), () => policy.mints);
  const v2Program = resolveV2Program(env, RPC);
  check(v2Program === PROGRAM.toBase58(), `buyer tool uses Bond v2 program ${v2Program}`);
  const server = createPayServer({ policy, wallet, history, fetch, accounts: rpcAccounts(RPC), clock: rpcClock(RPC), bondPolicy: bondPolicyFromEnv(env), bondRpc: bondRpc(RPC),
    bondV2Program: v2Program, bondV2Policy: bondV2PolicyFromEnv(env) });
  const asked: string[] = [];
  const client = new Client({ name: 'agent-host', version: '1' }, { capabilities: { elicitation: {} } });
  // The purchase confirmation your MCP host would show. Here it is printed and accepted; settling later needs no human step.
  client.setRequestHandler(ElicitRequestSchema, async (req) => { asked.push(req.params.message); console.log(`     purchase confirmation shown: ${req.params.message}`); return { action: 'accept', content: { confirm: true } }; });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  const call = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as { text: string }[])[0].text);
  const balances = async (label: string) => {
    const [s, b] = [await bal(sAta), await bal(bAta)];
    const [sl, bl] = [await conn.getBalance(seller.publicKey), await conn.getBalance(buyer.publicKey)];
    console.log(`     ${label}: seller ${usd(s)} USDC ${(sl / LAMPORTS_PER_SOL).toFixed(4)} SOL | buyer ${usd(b)} USDC ${(bl / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
    return { s, b, sl, bl };
  };

  async function plan() {
    const b0 = await balances('balances');
    const c = v2.decodeCounterV2((await conn.getAccountInfo(v2.counterPdaV2(USDC)))!.data);
    const caps = v2.effectiveCapsV2(c, await nowChain());
    const locked = TERMS.sellerBond + TERMS.buyerDeposit;
    console.log(`     terms: price ${usd(TERMS.price)}, seller bond ${usd(TERMS.sellerBond)}, buyer deposit ${usd(TERMS.buyerDeposit)}, deliver ${TERMS.deliverSeconds}s, grace ${TERMS.grace}s, review ${TERMS.reviewWindow}s`);
    console.log(`     caps: per deal ${usd(caps.perDeal)}, total ${usd(caps.total)}, locked now ${usd(c.totalLocked)}, open deals ${c.openDeals}`);
    const err = v2.checkTermsV2({ price: TERMS.price, sellerBond: TERMS.sellerBond, buyerDeposit: TERMS.buyerDeposit, deliverBy: (await nowChain()) + TERMS.deliverSeconds,
      grace: TERMS.grace, reviewWindow: TERMS.reviewWindow, sellerShareBps: 0, arbiterWindow: 0n, jobHash: new Uint8Array(32) }, await nowChain(), seller.publicKey, buyer.publicKey);
    check(err === null, `terms pass the program rules (${err ?? 'ok'})`);
    check(locked <= caps.perDeal && c.totalLocked + locked <= caps.total, 'within the per-deal and total caps');
    check(b0.s >= TERMS.sellerBond && b0.b >= TERMS.price, 'seller can post the bond, buyer can pay the full price');
    check(b0.sl >= 0.015 * LAMPORTS_PER_SOL, 'seller has SOL for fees and deal rent (rent comes back when the deal closes)');
    const q = await call('bond_v2_quote', { url: BASE });
    check(q.result === 'ok', `buyer wallet rules accept the quote (${q.reasons ?? ''})`);
  }

  async function nodeliverOpen() {
    const before = await balances('before');
    silentNext = true;
    const s = await call('bond_v2_start', { url: BASE, input: 'Agent402 demo: not delivered' });
    check(s.result === 'opened', `deal opened (${s.reasons ?? ''})`);
    if (s.result !== 'opened') return null;
    console.log(`     deal ${s.deal} open: ${tx(s.transaction)}`);
    const d = v2.decodeDealV2((await conn.getAccountInfo(new PublicKey(s.deal)))!.data);
    const md = v2.markDeadlineV2(d);
    const r = await call('bond_v2_result', { url: BASE, deal: s.deal });
    check(r.result !== 'verified', `seller does not deliver (${r.result})`);
    const early = await call('bond_v2_settle', { deal: s.deal });
    check(early.result === 'refused', 'settle refused before the mark deadline');
    const after = await balances('after open');
    check(after.s === before.s - TERMS.sellerBond && after.b === before.b - TERMS.buyerDeposit, 'seller bond and buyer deposit are locked in the deal');
    console.log(`     settle possible after ${new Date(Number(md) * 1000).toISOString()} (deliver_by + grace)`);
    return { deal: s.deal as string, md, before };
  }

  async function nodeliverSettle(deal: string, before?: { s: bigint; b: bigint }) {
    const pre = await balances('before settle');
    const d = v2.decodeDealV2((await conn.getAccountInfo(new PublicKey(deal)))!.data);
    const o = v2.timeOutcomeV2(d, await nowChain());
    check(o?.outcome === 'SellerDefault' && o.toBuyer === TERMS.sellerBond + TERMS.buyerDeposit, `time decides: ${o?.outcome ?? 'not yet'}, buyer owed ${o ? usd(o.toBuyer) : '-'}`);
    if (!o) return;
    const n = asked.length;
    const set = await call('bond_v2_settle', { deal });
    check(set.result === 'done' && asked.length === n, `buyer tool settled and claimed, no human step (${set.reasons ?? ''})`);
    if (set.transaction) console.log(`     settle + claim: ${tx(set.transaction)}`);
    const post = await balances('after settle');
    check(post.b === pre.b + TERMS.sellerBond + TERMS.buyerDeposit && post.s === pre.s, `buyer got ${usd(TERMS.sellerBond + TERMS.buyerDeposit)} USDC back (its deposit + the seller bond)`);
    if (before) check(post.b === before.b + TERMS.sellerBond && post.s === before.s - TERMS.sellerBond, `net: buyer +${usd(TERMS.sellerBond)}, seller -${usd(TERMS.sellerBond)} USDC`);
    check((await conn.getAccountInfo(new PublicKey(deal))) === null, 'deal account closed (rent returned)');
  }

  async function accept() {
    const before = await balances('before');
    const s = await call('bond_v2_start', { url: BASE, input: 'Agent402 demo: delivered' });
    check(s.result === 'opened', `deal opened (${s.reasons ?? ''})`);
    if (s.result !== 'opened') return;
    console.log(`     deal ${s.deal} open: ${tx(s.transaction)}`);
    const r = await call('bond_v2_result', { url: BASE, deal: s.deal });
    check(r.result === 'verified' && r.work === 'AGENT402 DEMO: DELIVERED', `result verified against the on-chain output hash (${r.reasons ?? ''})`);
    const a = await call('bond_v2_accept', { url: BASE, deal: s.deal });
    check(a.result === 'accepted', `accepted, balance paid (${a.reasons ?? ''})`);
    if (a.transaction) console.log(`     accept: ${tx(a.transaction)}`);
    const set = await call('bond_v2_settle', { deal: s.deal });
    check(set.result === 'done', `seller share claimed, deal closed (${set.reasons ?? ''})`);
    if (set.transaction) console.log(`     claim: ${tx(set.transaction)}`);
    const post = await balances('after');
    check(post.s === before.s + TERMS.price && post.b === before.b - TERMS.price, `seller +${usd(TERMS.price)}, buyer -${usd(TERMS.price)} USDC`);
  }

  console.log('\n== plan');
  await plan();
  console.log('\n== not delivered: open');
  const o = await nodeliverOpen();
  if (o) {
    await timeTravel(o.md + 2n); // on mainnet this is a real wait of about 65 minutes
    console.log('\n== not delivered: settle (fork clock moved past deliver_by + grace)');
    await nodeliverSettle(o.deal, o.before);
  }
  console.log('\n== delivered and accepted');
  await accept();
  }
} finally {
  http.close();
  rmSync(dir, { recursive: true, force: true });
}
if (!SERVE) console.log(failed ? `\n${failed} check(s) FAILED` : '\nall checks passed');
process.exit(failed ? 1 : 0);
