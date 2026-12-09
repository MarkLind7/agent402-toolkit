// Bounty #26 runs (#30, #46): small local models pass ".../quote" as the seller URL, get "quote: HTTP 404" and stop.
// The refusal now names the base URL to pass. No extra request and no URL rewrite: what is fetched is unchanged.
import { describe, expect, it } from 'vitest';
import * as client from '@agent402-dev/bond-client/v2';
import { baseUrlHint, bondV2Quote, type BondV2Deps } from '@agent402-dev/pay-mcp/bond-v2';
import { bondPolicyFromEnv } from '@agent402-dev/pay-mcp/bond-sign';
import { policyFromEnv } from '@agent402-dev/pay-mcp/policy';

describe('bond_v2 base URL hint', () => {
  it('names the base URL only when the path ends in an endpoint', () => {
    expect(baseUrlHint('http://127.0.0.1:8791/quote')).toBe(' (pass the seller base URL http://127.0.0.1:8791 — this tool adds /quote, /open and /deliver itself)');
    expect(baseUrlHint('https://seller.example/job/open/')).toContain('base URL https://seller.example/job —');
    expect(baseUrlHint('https://seller.example/job/deliver')).toContain('base URL https://seller.example/job —');
    expect(baseUrlHint('https://seller.example/job')).toBe('');
    expect(baseUrlHint('https://seller.example/quotes')).toBe('');
    expect(baseUrlHint('not a url')).toBe('');
  });

  it('a 404 quote at ".../quote" is refused with the hint, after exactly one request to the URL as given', async () => {
    const policy = policyFromEnv({ X402_ALLOWED_DOMAINS: '127.0.0.1:8791' });
    const seen: string[] = [];
    const d = { policy, bond: bondPolicyFromEnv({ X402_BOND_SELLERS: '', X402_BOND_MAX_USD: '10' }), v2Program: client.BOND_V2_PROGRAM_ID.toBase58(), v2: { arbiters: [], allowShare: false },
      fetch: (async (u: RequestInfo | URL) => { seen.push(String(u)); return new Response('{"error":"not found"}', { status: 404 }); }) as typeof fetch } as unknown as BondV2Deps;
    const r = await bondV2Quote(d, 'http://127.0.0.1:8791/quote');
    expect(r.result).toBe('refused');
    expect(seen).toEqual(['http://127.0.0.1:8791/quote/quote']);
    expect(JSON.stringify(r)).toContain('quote: HTTP 404 (pass the seller base URL http://127.0.0.1:8791');
    seen.length = 0;
    const plain = await bondV2Quote(d, 'http://127.0.0.1:8791');
    expect(JSON.stringify(plain)).toContain('"quote: HTTP 404"');
  });
});
