// eip155:* network rules (draft revision 3) of the TypeScript reference against the shared EVM vector block (queue 527).
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { verifyBondInfo, type BondInfo } from '../reference/bond-extension/ts/src/spec.js';

const V = JSON.parse(readFileSync(new URL('../reference/bond-extension/test-vectors-spec-eip155.json', import.meta.url), 'utf8'));
const S = JSON.parse(readFileSync(new URL('../reference/bond-extension/test-vectors-spec.json', import.meta.url), 'utf8'));
const policy = { rpcUrl: 'https://rpc.example', supportedNetworks: V.deps.supportedNetworks, trustedPrograms: V.deps.trustedPrograms, usdcMint: V.deps.usdcMint, evmUsdc: V.deps.evmUsdc };

describe('eip155 verify vectors', () => {
  for (const v of V.verify) it(v.name, async () => {
    const sent: any[] = [];
    const answers = [...v.rpc];
    const got = await verifyBondInfo(v.info as BondInfo, { ...policy, post: async (_u, b) => { sent.push(b); const a = answers.shift(); if (a === 'TRANSPORT') throw new Error('transport'); return a; } });
    expect(JSON.parse(JSON.stringify(got))).toEqual(v.expect);
    expect(sent.length).toBe(v.rpc.length);
    if (sent.length) expect(sent[0].map((b: any) => b.method)).toEqual(['eth_chainId', 'eth_getBlockByNumber']);
    if (sent.length > 1) {
      const asset = v.info.asset.toLowerCase(), holder = v.info.bondAccount.toLowerCase().slice(2);
      const num = sent[1][0].params[1];
      expect(sent[1][0].params).toEqual([{ to: asset, data: '0x313ce567' }, num]);
      expect(sent[1][1].params).toEqual([{ to: asset, data: '0x70a08231' + '0'.repeat(24) + holder }, num]);
    }
  });
});

describe('solana vectors unchanged when eip155 is also supported', () => {
  for (const v of S.verify) it(v.name, async () => {
    const got = await verifyBondInfo(v.info as BondInfo, {
      rpcUrl: 'https://rpc.example', supportedNetworks: [...S.deps.supportedNetworks, ...V.deps.supportedNetworks], trustedPrograms: S.deps.trustedPrograms,
      usdcMint: S.deps.usdcMint, evmUsdc: V.deps.evmUsdc, post: async () => { if (v.rpcError) throw new Error(v.rpcError); return v.rpc; },
    });
    expect(got).toEqual(v.expect);
  });
  it('unknown network family is unsupported without a read', async () => {
    const got = await verifyBondInfo({ ...V.verify[0].info, network: 'cosmos:cosmoshub-4' }, { ...policy, supportedNetworks: ['cosmos:cosmoshub-4'], post: async () => { throw new Error('no read'); } });
    expect(got.codes).toEqual(['bond_network_unsupported']);
  });
});
