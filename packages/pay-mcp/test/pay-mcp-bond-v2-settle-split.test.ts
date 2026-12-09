// 181 (fresh review F-1, F-2): settle + the buyer's claim go in one transaction and the seller's claim in another, so a
// seller whose payout account is closed or frozen cannot block the buyer; a non-refundable share is capped and needs a
// minimum review window.
import { Keypair, PublicKey } from '@solana/web3.js';
import { describe, expect, it } from 'vitest';
import * as client from '@agent402-dev/bond-client/v2';
import { bondV2PolicyFromEnv, bondV2Settle, evaluateV2, type BondV2Deps } from '@agent402-dev/pay-mcp/bond-v2';
import { bondPolicyFromEnv } from '@agent402-dev/pay-mcp/bond-sign';
import { policyFromEnv } from '@agent402-dev/pay-mcp/policy';
import { JOB_PROTOCOL_V2, type JobQuoteV2 } from '@agent402-dev/bond-client/job-v2';

const PROGRAM = client.BOND_V2_PROGRAM_ID.toBase58();
const key = () => Keypair.generate().publicKey;
const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';

function settledDeal(mint: string) {
  const raw = Buffer.alloc(450);
  Buffer.from(client.ACCOUNT_DISC_V2.Deal).copy(raw);
  for (const o of [9, 41, 105, 137, 169, 201]) key().toBuffer().copy(raw, o);
  new PublicKey(mint).toBuffer().copy(raw, 73);
  raw[331] = 3; // Settled
  raw.writeBigUInt64LE(500_000n, 333); raw.writeBigUInt64LE(200_000n, 341); // owed seller / buyer
  raw[349] = 0; raw[350] = 0;
  return raw;
}

function deps(sendResults: Array<string | Error>, asParty = true) {
  const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: 'seller.example' });
  const raw = settledDeal(policy.mints.USDC);
  // 186: this wallet must be a party of the deal (buyer at offset 41)
  const me = asParty ? new PublicKey(raw.subarray(41, 73)).toBase58() : key().toBase58();
  const sent: Uint8Array[] = [];
  const d = {
    policy, bond: bondPolicyFromEnv({ X402_BOND_SELLERS: key().toBase58(), X402_BOND_MAX_USD: '10' }), v2Program: PROGRAM, v2: { arbiters: [], allowShare: false },
    signer: { address: me, signBytes: async () => new Uint8Array(64).fill(1) },
    rpc: { latestBlockhash: async () => key().toBase58(), sendAndConfirm: async (tx: Uint8Array) => { sent.push(tx); const r = sendResults.shift(); if (r instanceof Error) throw r; return r ?? 'sig'; } },
    accounts: async () => [{ owner: PROGRAM, data: raw }], clock: async () => 2_000_000_000n,
    history: { add: () => {}, today: () => ({ count: 0, usd: 0, atomic: {} }) }, confirm: async () => true, fetch,
  } as unknown as BondV2Deps;
  return { d, sent };
}

describe('bond_v2_settle sends the buyer claim apart from the seller claim (181 F-1)', () => {
  it('two transactions when both sides are owed', async () => {
    const { d, sent } = deps(['buyerTx', 'sellerTx']);
    const r = await bondV2Settle(d, key().toBase58());
    expect(sent.length).toBe(2);
    expect(r).toMatchObject({ result: 'done', transaction: 'buyerTx', sellerClaimTransaction: 'sellerTx' });
  });
  it('a failing seller claim does not undo the buyer claim', async () => {
    const { d, sent } = deps(['buyerTx', new Error('seller payout account closed')]);
    const r = await bondV2Settle(d, key().toBase58());
    expect(sent.length).toBe(2);
    expect(r).toMatchObject({ result: 'done', transaction: 'buyerTx', sellerClaim: 'failed' });
  });
  it('a deal this wallet is not a party to is refused (it would pay the fees) (186)', async () => {
    const { d, sent } = deps(['x'], false);
    const r = await bondV2Settle(d, key().toBase58());
    expect(r.result).toBe('refused');
    expect(sent.length).toBe(0);
  });
  it('a buyer transaction whose send errors stops before the seller claim and is unknown, not failed (559 #34 review)', async () => {
    const { d, sent } = deps([new Error('rpc down')]);
    const r = await bondV2Settle(d, key().toBase58());
    expect(sent.length).toBe(1);
    expect(r).toMatchObject({ result: 'unknown', transaction: expect.any(String) });
    expect((r as { next?: string }).next).toContain('bond_v2_job_status');
  });
  it('a buyer transaction rejected on chain is failed', async () => {
    const { d, sent } = deps([new Error('transaction abc failed: {"InstructionError":[0,{"Custom":6001}]}')]);
    const r = await bondV2Settle(d, key().toBase58());
    expect(sent.length).toBe(1);
    expect(r.result).toBe('failed');
  });
  it('a seller-only claim whose send errors is unknown; rejected on chain is failed', async () => {
    const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: 'seller.example' });
    const raw = settledDeal(policy.mints.USDC);
    raw[350] = 1; // buyer already claimed: only the seller claim is left
    for (const [err, want] of [[new Error('fetch failed'), 'unknown'], [new Error('transaction xyz failed: custom'), 'failed']] as const) {
      const { d } = deps([err]);
      (d as unknown as { accounts: () => Promise<unknown> }).accounts = async () => [{ owner: PROGRAM, data: raw }];
      (d as unknown as { signer: { address: string } }).signer.address = new PublicKey(raw.subarray(41, 73)).toBase58();
      const r = await bondV2Settle(d, key().toBase58());
      expect(r.result).toBe(want);
    }
  });
});

describe('non-refundable share limits (181 F-2)', () => {
  const seller = key().toBase58();
  const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: 'seller.example' });
  const base = { policy, bond: bondPolicyFromEnv({ X402_BOND_SELLERS: seller, X402_BOND_MAX_USD: '10' }), v2Program: PROGRAM } as unknown as BondV2Deps;
  const q: JobQuoteV2 = { protocol: JOB_PROTOCOL_V2, program: PROGRAM, seller, sellerPayout: key().toBase58(), mint: policy.mints.USDC, tokenProgram: TOKEN,
    price: '1000000', sellerBond: '100000', buyerDeposit: '300000', deliverSeconds: '3600', grace: '86400', reviewWindow: '86400', sellerShareBps: 1000, arbiter: null, arbiterWindow: '0' };
  it('defaults: at most 20% and at least a 24 h review window', () => {
    const d = { ...base, v2: bondV2PolicyFromEnv({ X402_BOND_V2_ALLOW_SHARE: '1' }) } as BondV2Deps;
    expect(evaluateV2(d, q)).toEqual([]);
    expect(evaluateV2(d, { ...q, sellerShareBps: 10_000 }).join()).toContain('X402_BOND_V2_MAX_SHARE_PERCENT');
    expect(evaluateV2(d, { ...q, reviewWindow: '3600' }).join()).toContain('X402_BOND_V2_MIN_SHARE_REVIEW_HOURS');
    expect(evaluateV2(d, { ...q, sellerShareBps: 0, reviewWindow: '3600' })).toEqual([]);
  });
  it('env sets both limits; bad values fall back to the defaults', () => {
    const p = bondV2PolicyFromEnv({ X402_BOND_V2_ALLOW_SHARE: '1', X402_BOND_V2_MAX_SHARE_PERCENT: '50', X402_BOND_V2_MIN_SHARE_REVIEW_HOURS: '1' });
    expect([p.maxShareBps, p.minShareReviewSeconds]).toEqual([5000, 3600]);
    const bad = bondV2PolicyFromEnv({ X402_BOND_V2_MAX_SHARE_PERCENT: '500', X402_BOND_V2_MIN_SHARE_REVIEW_HOURS: '0' });
    expect([bad.maxShareBps, bad.minShareReviewSeconds]).toEqual([2000, 86_400]);
  });
});
