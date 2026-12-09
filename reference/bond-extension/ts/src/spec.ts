// Spec form of the x402 `bond` extension (`extensions.bond.info`, draft specs/extensions/bond.md), buyer side.
// Read only: never signs or pays. The declaration is untrusted input; every field is checked against client policy or
// read on chain. A verified bond can only remove an *extra* confirmation a buyer added for unbonded sellers, never a
// check or limit applied to every payment. A balance read is not cover reserved for one payment. Results use the spec's
// error codes and match ../../test-vectors-spec.json. No dependencies (global fetch only).
// Internal review only, not independently audited.

export const SPEC_FIELDS = ['network', 'bondProgram', 'seller', 'bondAccount', 'asset', 'maxCover'] as const;
export type BondInfo = Record<(typeof SPEC_FIELDS)[number], string>;
export type BondCode =
  | 'bond_invalid' | 'bond_network_unsupported' | 'bond_program_untrusted' | 'bond_read_failed' | 'bond_account_missing'
  | 'bond_not_token_account' | 'bond_asset_mismatch' | 'bond_owner_mismatch' | 'bond_account_state' | 'bond_below_max_cover';
export type SpecParseResult = null | { info: BondInfo } | { invalid: 'bond_invalid'; fields: string[] };

export interface SpecVerifyResult {
  verified: boolean;
  code: BondCode | null;
  codes: BondCode[];
  /** `funding_visible` on a pass, null on any failure. No binding profile is implemented, so never `locked`. */
  level: 'funding_visible' | null;
  balance?: string;
  coverUsd: number | null;
  readAtSlot?: number;
  readCommitment?: 'confirmed';
  /** eip155:* only: the block number read (the `safe` block). */
  readAtBlock?: number;
  readFinality?: 'safe';
  /** Always false: a balance read is not cover reserved for one payment. */
  reservedForThisPayment: false;
}

export interface SpecPolicy {
  rpcUrl: string;
  supportedNetworks: string[];
  trustedPrograms: string[];
  usdcMint: string;
  /** eip155:* only: USDC address per `eip155:<id>` network, for coverUsd. */
  evmUsdc?: Record<string, string>;
  /** Sends one JSON-RPC request (a batch array on eip155:*); defaults to fetch. */
  post?: (url: string, body: unknown) => Promise<unknown>;
}

const B58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_COVER = /^[1-9][0-9]{0,19}$/;
const DIGITS = /^[0-9]+$/;
const TOKEN_PROGRAMS = new Set(['TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb']);
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseBondInfo(extensions: unknown): SpecParseResult {
  if (!isObj(extensions) || !('bond' in extensions)) return null;
  const b = extensions.bond;
  if (!isObj(b)) return { invalid: 'bond_invalid', fields: ['bond'] };
  const info = b.info;
  if (!isObj(info)) return { invalid: 'bond_invalid', fields: ['info'] };
  const bad = SPEC_FIELDS.filter((k) => typeof info[k] !== 'string' || (k === 'maxCover' && !MAX_COVER.test(info[k] as string)));
  if (bad.length) return { invalid: 'bond_invalid', fields: [...bad] };
  return { info: Object.fromEntries(SPEC_FIELDS.map((k) => [k, info[k] as string])) as BondInfo };
}

function result(codes: BondCode[], extra: Partial<SpecVerifyResult> = {}): SpecVerifyResult {
  return { verified: codes.length === 0, code: codes[0] ?? null, codes, level: codes.length === 0 ? 'funding_visible' : null, coverUsd: null, ...extra, reservedForThisPayment: false };
}

async function defaultPost(url: string, body: unknown): Promise<unknown> {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`RPC HTTP ${r.status}`);
  return r.json();
}

export async function verifyBondInfo(info: BondInfo, policy: SpecPolicy): Promise<SpecVerifyResult> {
  if (!policy.supportedNetworks.includes(info.network)) return result(['bond_network_unsupported']);
  if (info.network.startsWith('eip155:')) return verifyEip155(info, policy);
  if (!info.network.startsWith('solana:')) return result(['bond_network_unsupported']);
  if (!policy.trustedPrograms.includes(info.bondProgram)) return result(['bond_program_untrusted']);
  if (!(['bondProgram', 'seller', 'bondAccount', 'asset'] as const).every((k) => B58.test(info[k]))) return result(['bond_invalid']);
  const body = { jsonrpc: '2.0', id: 1, method: 'getAccountInfo', params: [info.bondAccount, { encoding: 'jsonParsed', commitment: 'confirmed' }] };
  let answer: unknown;
  try {
    answer = await (policy.post ?? defaultPost)(policy.rpcUrl, body);
  } catch {
    return result(['bond_read_failed']);
  }
  const res = isObj(answer) ? answer.result : undefined;
  if (!isObj(res)) return result(['bond_read_failed']);
  const slot = isObj(res.context) ? res.context.slot : undefined;
  const at: Partial<SpecVerifyResult> = typeof slot === 'number' && Number.isSafeInteger(slot) && slot >= 0 ? { readAtSlot: slot, readCommitment: 'confirmed' } : {};
  const value = res.value;
  if (value === null || value === undefined || (isObj(value) && Object.keys(value).length === 0)) return result(['bond_account_missing'], at);
  const codes: BondCode[] = [];
  if (!isObj(value) || typeof value.owner !== 'string' || !TOKEN_PROGRAMS.has(value.owner)) codes.push('bond_not_token_account');
  const data = isObj(value) ? value.data : undefined;
  const parsed = isObj(data) ? data.parsed : undefined;
  const p = isObj(parsed) ? parsed.info : undefined;
  if (!isObj(p) || Object.keys(p).length === 0) return result(codes.length ? codes : ['bond_not_token_account'], at);
  if (p.mint !== info.asset) codes.push('bond_asset_mismatch');
  if (p.owner !== info.seller) codes.push('bond_owner_mismatch');
  const badState = typeof p.state === 'string' && p.state !== '' && p.state !== 'initialized';
  const delegated = typeof p.delegate === 'string' && p.delegate !== '';
  const foreignClose = typeof p.closeAuthority === 'string' && p.closeAuthority !== '' && p.closeAuthority !== info.seller;
  if (badState || delegated || foreignClose) codes.push('bond_account_state');
  const amount = isObj(p.tokenAmount) ? p.tokenAmount.amount : undefined;
  let balance: bigint | null = typeof amount === 'string' && DIGITS.test(amount) && amount.length <= 39 ? BigInt(amount) : null;
  if (balance !== null && balance >= 1n << 128n) balance = null;
  if (balance === null) {
    if (!codes.includes('bond_not_token_account')) codes.push('bond_not_token_account');
    return result(codes, at);
  }
  const maxCover = BigInt(info.maxCover);
  if (balance < maxCover) codes.push('bond_below_max_cover');
  const coverUsd = codes.length === 0 && info.asset === policy.usdcMint ? Number(maxCover) / 1e6 : null;
  return result(codes, { balance: balance.toString(), coverUsd, ...at });
}

// ---- eip155:* network rules (draft revision 3), no binding profile. Mirrors python verify_eip155 and
// ../../test-vectors-spec-eip155.json: two batch reads at the `safe` block (eth_chainId + eth_getBlockByNumber, then
// ERC-20 decimals() + balanceOf(bondAccount)); bondAccount must equal seller (case-insensitive, no EIP-55 check).
// A pass is funding_visible only: allowances granted from bondAccount cannot be listed from chain state.
const EVM_ADDR = /^0x[0-9a-fA-F]{40}$/;
const EIP155 = /^eip155:([1-9][0-9]{0,18})$/;
const WORD = /^0x[0-9a-fA-F]{64}$/;
const QTY = /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/;
const SEL_DECIMALS = '0x313ce567';
const SEL_BALANCE_OF = '0x70a08231';

function batchItems(answer: unknown, n: number): Record<string, unknown>[] | null {
  if (!Array.isArray(answer) || answer.length !== n) return null;
  const byId = new Map<unknown, Record<string, unknown>>();
  for (const a of answer) if (isObj(a)) byId.set(a.id, a);
  const items = Array.from({ length: n }, (_, i) => byId.get(i + 1));
  return items.every((a) => a !== undefined) ? (items as Record<string, unknown>[]) : null;
}

function reverted(item: Record<string, unknown>): boolean {
  const err = item.error;
  if (!isObj(err)) return false;
  return err.code === 3 || (typeof err.message === 'string' && err.message.toLowerCase().includes('revert'));
}

export async function verifyEip155(info: BondInfo, policy: SpecPolicy): Promise<SpecVerifyResult> {
  const m = EIP155.exec(info.network);
  if (!m) return result(['bond_network_unsupported']);
  const chainId = BigInt(m[1]);
  if (!policy.trustedPrograms.some((p) => p.toLowerCase() === info.bondProgram.toLowerCase())) return result(['bond_program_untrusted']);
  if (!(['bondProgram', 'seller', 'bondAccount', 'asset'] as const).every((k) => EVM_ADDR.test(info[k]))) return result(['bond_invalid']);
  const post = policy.post ?? defaultPost;
  let first: unknown;
  try {
    first = await post(policy.rpcUrl, [
      { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
      { jsonrpc: '2.0', id: 2, method: 'eth_getBlockByNumber', params: ['safe', false] },
    ]);
  } catch {
    return result(['bond_read_failed']);
  }
  const f = batchItems(first, 2);
  if (!f) return result(['bond_read_failed']);
  const cid = f[0].result;
  // A wrong-chain RPC endpoint cannot read the declared network: retryable with another endpoint, not a verdict.
  if (!(typeof cid === 'string' && QTY.test(cid) && BigInt(cid) === chainId)) return result(['bond_read_failed']);
  const blk = f[1].result;
  const num = isObj(blk) ? blk.number : undefined;
  if (!(typeof num === 'string' && QTY.test(num) && BigInt(num) <= BigInt(Number.MAX_SAFE_INTEGER))) return result(['bond_read_failed']);
  const at: Partial<SpecVerifyResult> = { readAtBlock: Number(BigInt(num)), readFinality: 'safe' };
  const asset = info.asset.toLowerCase();
  const holder = info.bondAccount.toLowerCase();
  let second: unknown;
  try {
    second = await post(policy.rpcUrl, [
      { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: asset, data: SEL_DECIMALS }, num] },
      { jsonrpc: '2.0', id: 2, method: 'eth_call', params: [{ to: asset, data: SEL_BALANCE_OF + '0'.repeat(24) + holder.slice(2) }, num] },
    ]);
  } catch {
    return result(['bond_read_failed']);
  }
  const s2 = batchItems(second, 2);
  if (!s2) return result(['bond_read_failed']);
  // A non-revert error (rate limit, node fault) is a failed read; a revert or a non-word answer means asset is not ERC-20.
  if (s2.some((it) => 'error' in it && !reverted(it))) return result(['bond_read_failed']);
  const decRaw = s2[0].result, balRaw = s2[1].result;
  const decimals = typeof decRaw === 'string' && WORD.test(decRaw) ? BigInt(decRaw) : null;
  const balance = typeof balRaw === 'string' && WORD.test(balRaw) ? BigInt(balRaw) : null;
  const codes: BondCode[] = [];
  const ownerOk = holder === info.seller.toLowerCase();
  if (decimals === null || decimals > 255n || balance === null || balance >= 1n << 128n) {
    codes.push('bond_not_token_account');
    if (!ownerOk) codes.push('bond_owner_mismatch');
    return result(codes, at);
  }
  if (!ownerOk) codes.push('bond_owner_mismatch');
  const maxCover = BigInt(info.maxCover);
  if (balance < maxCover) codes.push('bond_below_max_cover');
  const usdc = policy.evmUsdc?.[info.network];
  const coverUsd = codes.length === 0 && typeof usdc === 'string' && usdc.toLowerCase() === asset ? Number(maxCover) / 10 ** Number(decimals) : null;
  return result(codes, { balance: balance.toString(), coverUsd, ...at });
}
