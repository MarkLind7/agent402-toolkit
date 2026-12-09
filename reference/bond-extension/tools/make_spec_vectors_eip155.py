"""Writes ../test-vectors-spec-eip155.json: the `eip155:*` block of the shared bond-extension vectors (draft rev 3).

Kept in its own file so the Solana vector file (and the TS/Go/Rust references that read it) stay unchanged until
those references gain the EVM rules. usage: python3 make_spec_vectors_eip155.py ../test-vectors-spec-eip155.json
"""
import json, sys
BASE = "eip155:8453"
PROG = "0x00000000000000000000000000000000b0bd0002"
USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913"
OTHER = "0x4200000000000000000000000000000000000006"
SELLER = "0x5e11e2000000000000000000000000000000aa01"
ACCT = SELLER
ELSE = "0x0000000000000000000000000000000000c0ffee"
INFO = {"network": BASE, "bondProgram": PROG, "seller": SELLER, "bondAccount": ACCT, "asset": USDC, "maxCover": "5000000"}
BLOCK = 23456789

def word(n): return "0x" + format(n, "064x")
def ok(i, r): return {"jsonrpc": "2.0", "id": i, "result": r}
def err(i, code, msg): return {"jsonrpc": "2.0", "id": i, "error": {"code": code, "message": msg}}
def first(chain=8453, block=BLOCK): return [ok(1, hex(chain)), ok(2, None if block is None else {"number": hex(block), "hash": "0x" + "ab" * 32})]
def second(dec=word(6), bal=word(5000000)):
    a = dec if isinstance(dec, dict) else ok(1, dec)
    b = bal if isinstance(bal, dict) else ok(2, bal)
    return [a, b]
AT = {"readAtBlock": BLOCK, "readFinality": "safe"}
def res(codes, balance=None, cover=None, at=True):
    r = {"verified": not codes, "code": codes[0] if codes else None, "codes": list(codes), "level": None if codes else "funding_visible"}
    if balance is not None: r["balance"] = balance
    r["coverUsd"] = cover
    if at: r.update(AT)
    r["reservedForThisPayment"] = False
    return r

V = [
    {"name": "verified usdc on base", "info": INFO, "rpc": [first(), second()], "expect": res([], "5000000", 5.0)},
    {"name": "network not supported (no read)", "info": dict(INFO, network="eip155:1"), "rpc": [], "expect": res(["bond_network_unsupported"], at=False)},
    {"name": "program not trusted (no read)", "info": dict(INFO, bondProgram="0x00000000000000000000000000000000deadbeef"), "rpc": [],
     "expect": res(["bond_program_untrusted"], at=False)},
    {"name": "trusted program in other letter case", "info": dict(INFO, bondProgram=PROG.upper().replace("0X", "0x")), "rpc": [first(), second()],
     "expect": res([], "5000000", 5.0)},
    {"name": "seller not an evm address (no read)", "info": dict(INFO, seller="Se11erAddr1111111111111111111111111111111111"), "rpc": [],
     "expect": res(["bond_invalid"], at=False)},
    {"name": "transport failure on first read", "info": INFO, "rpc": ["TRANSPORT"], "expect": res(["bond_read_failed"], at=False)},
    {"name": "rpc endpoint on another chain", "info": INFO, "rpc": [first(chain=1)], "expect": res(["bond_read_failed"], at=False)},
    {"name": "safe block not available", "info": INFO, "rpc": [[ok(1, hex(8453)), err(2, -32602, "unknown block tag")]],
     "expect": res(["bond_read_failed"], at=False)},
    {"name": "first answer not a batch", "info": INFO, "rpc": [ok(1, hex(8453))], "expect": res(["bond_read_failed"], at=False)},
    {"name": "asset has no code", "info": INFO, "rpc": [first(), second("0x", "0x")], "expect": res(["bond_not_token_account"])},
    {"name": "decimals reverts", "info": INFO, "rpc": [first(), second(err(1, 3, "execution reverted"))], "expect": res(["bond_not_token_account"])},
    {"name": "rate limited on balanceOf", "info": INFO, "rpc": [first(), second(bal=err(2, -32005, "limit exceeded"))],
     "expect": res(["bond_read_failed"], at=False)},
    {"name": "transport failure on second read", "info": INFO, "rpc": [first(), "TRANSPORT"], "expect": res(["bond_read_failed"], at=False)},
    {"name": "bond account is not the seller", "info": dict(INFO, bondAccount=ELSE), "rpc": [first(), second()],
     "expect": res(["bond_owner_mismatch"], "5000000")},
    {"name": "bond account equals seller in other letter case", "info": dict(INFO, bondAccount=SELLER.upper().replace("0X", "0x")),
     "rpc": [first(), second()], "expect": res([], "5000000", 5.0)},
    {"name": "below maxCover", "info": INFO, "rpc": [first(), second(bal=word(4999999))], "expect": res(["bond_below_max_cover"], "4999999")},
    {"name": "non-usdc asset verified, no usd value", "info": dict(INFO, asset=OTHER), "rpc": [first(), second(dec=word(18))],
     "expect": res([], "5000000", None)},
    {"name": "batch answers out of order", "info": INFO, "rpc": [list(reversed(first())), list(reversed(second()))],
     "expect": res([], "5000000", 5.0)},
    {"name": "block number past 2^53 is a failed read", "info": INFO, "rpc": [first(block=2**53)], "expect": res(["bond_read_failed"], at=False)},
]
out = {"about": "eip155 block of the shared bond-extension vectors (draft revision 3, Network rules eip155:*), no binding profile. "
       "Each verify case lists the batch answers in order; \"TRANSPORT\" means the request fails before an answer. "
       "Read 1 = [eth_chainId, eth_getBlockByNumber(\"safe\", false)]; read 2 = [eth_call decimals(), eth_call balanceOf(bondAccount)] "
       "on asset at the safe block number. A revert or a non-32-byte answer is bond_not_token_account; any other RPC error is bond_read_failed. "
       "bondAccount must equal seller (case-insensitive). A pass is funding_visible only: allowances granted from bondAccount are not visible. "
       "level is funding_visible on a pass and null on every failure; no binding profile is implemented, so locked and bond_binding_unverified never occur.",
       "deps": {"supportedNetworks": [BASE], "trustedPrograms": [PROG], "usdcMint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "evmUsdc": {BASE: USDC}},
       "verify": V}
json.dump(out, open(sys.argv[1], "w"), indent=1, ensure_ascii=False)
open(sys.argv[1], "a").write("\n")
