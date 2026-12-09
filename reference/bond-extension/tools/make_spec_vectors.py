import json, copy, sys
MAIN = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
PROG = "BondV2Prog1111111111111111111111111111111111"
USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v"
OTHER_MINT = "So11111111111111111111111111111111111111112"
SELLER = "Se11erAddr1111111111111111111111111111111111"
ACCT = "BondAcct11111111111111111111111111111111111"
TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
INFO = {"network": MAIN, "bondProgram": PROG, "seller": SELLER, "bondAccount": ACCT, "asset": USDC, "maxCover": "5000000"}
SCHEMA = {"$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
          "properties": {k: {"type": "string"} for k in INFO},
          "required": list(INFO)}
SCHEMA["properties"]["maxCover"]["pattern"] = "^[1-9][0-9]{0,19}$"

def ext(info=None, **over):
    i = copy.deepcopy(INFO if info is None else info)
    for k, v in over.items():
        if v is ...: i.pop(k, None)
        else: i[k] = v
    return {"bond": {"info": i, "schema": SCHEMA}}

def inv(*fields): return {"invalid": "bond_invalid", "fields": list(fields)}

parse = [
    {"name": "absent", "extensions": {}, "expect": None},
    {"name": "extensions not object", "extensions": None, "expect": None},
    {"name": "valid", "extensions": ext(), "expect": {"info": INFO}},
    {"name": "unknown info field ignored", "extensions": {"bond": {"info": dict(INFO, note="x"), "schema": SCHEMA}}, "expect": {"info": INFO}},
    {"name": "bond not object", "extensions": {"bond": "x"}, "expect": inv("bond")},
    {"name": "info missing", "extensions": {"bond": {"schema": SCHEMA}}, "expect": inv("info")},
    {"name": "legacy flat form is not the spec form", "extensions": {"bond": {"version": 1, "scheme": "agent402-bond-v2", "network": MAIN, "program": PROG,
        "seller": SELLER, "bondAccount": ACCT, "asset": {"symbol": "USDC", "mint": USDC}, "maxCover": "5000000"}}, "expect": inv("info")},
    {"name": "maxCover zero", "extensions": ext(maxCover="0"), "expect": inv("maxCover")},
    {"name": "maxCover number", "extensions": ext(maxCover=5000000), "expect": inv("maxCover")},
    {"name": "maxCover too long", "extensions": ext(maxCover="1" * 21), "expect": inv("maxCover")},
    {"name": "missing seller, asset not a string", "extensions": ext(seller=..., asset={"mint": USDC}), "expect": inv("seller", "asset")},
]

def rpc(value, slot=123): return {"jsonrpc": "2.0", "id": 1, "result": {"context": {"slot": slot}, "value": value}}
def acct(owner=TOKEN, mint=USDC, holder=SELLER, amount="5000000", state="initialized", **more):
    info = {"mint": mint, "owner": holder, "state": state, "tokenAmount": {"amount": amount, "decimals": 6, "uiAmountString": "x"}}
    info.update(more)
    return {"owner": owner, "lamports": 2039280, "executable": False, "data": {"program": "spl-token", "space": 165,
            "parsed": {"type": "account", "info": info}}}
DELEGATE = "De1egate11111111111111111111111111111111111"
AT = {"readAtSlot": 123, "readCommitment": "confirmed"}
def res(codes, balance=None, cover=None, at=True):
    r = {"verified": not codes, "code": codes[0] if codes else None, "codes": list(codes), "level": None if codes else "funding_visible"}
    if balance is not None: r["balance"] = balance
    r["coverUsd"] = cover
    if at: r.update(AT)
    r["reservedForThisPayment"] = False
    return r

verify = [
    {"name": "verified usdc", "info": INFO, "read": True, "rpc": rpc(acct()), "expect": res([], "5000000", 5.0)},
    {"name": "network not supported (no read)", "info": dict(INFO, network="solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1"), "read": False,
     "expect": res(["bond_network_unsupported"], at=False)},
    {"name": "program not trusted (no read)", "info": dict(INFO, bondProgram="Other1Prog111111111111111111111111111111111"), "read": False,
     "expect": res(["bond_program_untrusted"], at=False)},
    {"name": "address not base58 (no read)", "info": dict(INFO, seller="0xabc"), "read": False, "expect": res(["bond_invalid"], at=False)},
    {"name": "rpc error answer", "info": INFO, "read": True, "rpc": {"jsonrpc": "2.0", "id": 1, "error": {"code": -32005, "message": "busy"}},
     "expect": res(["bond_read_failed"], at=False)},
    {"name": "transport failure", "info": INFO, "read": True, "rpcError": "timeout", "expect": res(["bond_read_failed"], at=False)},
    {"name": "missing account", "info": INFO, "read": True, "rpc": rpc(None), "expect": res(["bond_account_missing"])},
    {"name": "not a token account, frozen", "info": INFO, "read": True, "rpc": rpc(acct(owner="11111111111111111111111111111111", state="frozen")),
     "expect": res(["bond_not_token_account", "bond_account_state"], "5000000")},
    {"name": "data not parsed", "info": INFO, "read": True, "rpc": rpc({"owner": TOKEN, "data": ["AAAA", "base64"]}),
     "expect": res(["bond_not_token_account"])},
    {"name": "asset and owner mismatch", "info": INFO, "read": True, "rpc": rpc(acct(mint=OTHER_MINT, holder=ACCT)),
     "expect": res(["bond_asset_mismatch", "bond_owner_mismatch"], "5000000")},
    {"name": "delegate set", "info": INFO, "read": True, "rpc": rpc(acct(delegate=DELEGATE, delegatedAmount={"amount": "1", "decimals": 6})),
     "expect": res(["bond_account_state"], "5000000")},
    {"name": "close authority other than the seller", "info": INFO, "read": True, "rpc": rpc(acct(closeAuthority=DELEGATE)),
     "expect": res(["bond_account_state"], "5000000")},
    {"name": "close authority is the seller", "info": INFO, "read": True, "rpc": rpc(acct(closeAuthority=SELLER)), "expect": res([], "5000000", 5.0)},
    {"name": "frozen with a delegate, one code", "info": INFO, "read": True, "rpc": rpc(acct(state="frozen", delegate=DELEGATE)),
     "expect": res(["bond_account_state"], "5000000")},
    {"name": "below maxCover", "info": INFO, "read": True, "rpc": rpc(acct(amount="4999999")), "expect": res(["bond_below_max_cover"], "4999999")},
    {"name": "balance unreadable", "info": INFO, "read": True, "rpc": rpc(acct(amount="5e6")), "expect": res(["bond_not_token_account"])},
    {"name": "slot not a safe integer is dropped", "info": INFO, "read": True, "rpc": rpc(acct(), slot=9007199254740992),
     "expect": res([], "5000000", 5.0, at=False)},
    {"name": "non-usdc asset verified, no usd value", "info": dict(INFO, asset=OTHER_MINT), "read": True, "rpc": rpc(acct(mint=OTHER_MINT)),
     "expect": res([], "5000000", None)},
]
out = {"about": "Shared test vectors for the spec form of the x402 `bond` extension (extensions.bond.info, draft specs/extensions/bond.md). "
       "Every reference implementation must produce exactly these results. The client supports Solana mainnet only and trusts deps.trustedPrograms. "
       "RPC answers are getAccountInfo (jsonParsed, commitment confirmed). When read is false the client must not call the RPC. "
       "Account data that is not a parsed token account, or a balance that is not an integer string, is bond_not_token_account. "
       "A state other than initialized, a delegate, or a close authority other than the seller is bond_account_state (listed once). "
       "A passing check shows only that the seller holds the balance at the read slot; nothing binds the account to bondProgram. "
       "level is funding_visible on a pass and null on every failure; no binding profile is implemented, so locked and bond_binding_unverified never occur.",
       "deps": {"supportedNetworks": [MAIN], "trustedPrograms": [PROG], "usdcMint": USDC, "tokenPrograms": [TOKEN, "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]},
       "codes": ["bond_invalid", "bond_network_unsupported", "bond_program_untrusted", "bond_read_failed", "bond_account_missing",
                 "bond_not_token_account", "bond_asset_mismatch", "bond_owner_mismatch", "bond_account_state", "bond_below_max_cover"],
       "parse": parse, "verify": verify}
json.dump(out, open(sys.argv[1], "w"), indent=1, ensure_ascii=False)
open(sys.argv[1], "a").write("\n")
