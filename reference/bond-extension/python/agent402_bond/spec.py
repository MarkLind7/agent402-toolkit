"""Spec form of the x402 `bond` extension (`extensions.bond.info`, draft specs/extensions/bond.md), buyer side.

Read only: never signs or pays. The declaration is untrusted input; every field is checked against client policy or
read on chain. A verified bond can only remove an *extra* confirmation a buyer added for unbonded sellers, never a check
or limit applied to every payment. A balance read is not cover reserved for one payment. Results use the spec's error
codes and match ../../test-vectors-spec.json. Standard library only. Internal review only, not independently audited.
"""
from __future__ import annotations

import json
import re
import urllib.request
from typing import Any, Callable, Iterable, Optional

__all__ = ["FIELDS", "parse_bond_info", "verify_bond_info", "verify_eip155", "http_post"]

FIELDS = ("network", "bondProgram", "seller", "bondAccount", "asset", "maxCover")
SOLANA_MAINNET_CAIP2 = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp"
TOKEN_PROGRAMS = ("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb")
COMMITMENT = "confirmed"
_B58 = re.compile(r"^[1-9A-HJ-NP-Za-km-z]{32,44}$")
_DEC = re.compile(r"^[1-9][0-9]{0,19}$")
_DIGITS = re.compile(r"^[0-9]+$")
_MAX_SAFE = 2**53 - 1
_EVM_ADDR = re.compile(r"^0x[0-9a-fA-F]{40}$")
_EIP155 = re.compile(r"^eip155:([1-9][0-9]{0,18})$")
_WORD = re.compile(r"^0x[0-9a-fA-F]{64}$")
_QTY = re.compile(r"^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$")
EVM_FINALITY = "safe"
SEL_DECIMALS = "0x313ce567"  # decimals()
SEL_BALANCE_OF = "0x70a08231"  # balanceOf(address)


def parse_bond_info(extensions: Any) -> Optional[dict]:
    """None when there is no `bond`; {"info": {...}} or {"invalid": "bond_invalid", "fields": [...]} otherwise."""
    if not isinstance(extensions, dict) or "bond" not in extensions:
        return None
    b = extensions["bond"]
    if not isinstance(b, dict):
        return {"invalid": "bond_invalid", "fields": ["bond"]}
    info = b.get("info")
    if not isinstance(info, dict):
        return {"invalid": "bond_invalid", "fields": ["info"]}
    bad = [k for k in FIELDS if not isinstance(info.get(k), str)
           or (k == "maxCover" and not _DEC.fullmatch(info[k]))]
    if bad:
        return {"invalid": "bond_invalid", "fields": bad}
    return {"info": {k: info[k] for k in FIELDS}}


def http_post(rpc_url: str, timeout: float = 10.0) -> Callable[[dict], Any]:
    def post(body: dict) -> Any:
        req = urllib.request.Request(rpc_url, data=json.dumps(body).encode(), headers={"content-type": "application/json"})
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 (caller chooses the RPC URL)
            return json.loads(r.read(1 << 20))
    return post


def _result(codes: list, extra: Optional[dict] = None) -> dict:
    r = {"verified": not codes, "code": codes[0] if codes else None, "codes": codes,
         "level": None if codes else "funding_visible"}  # no binding profile here, so never "locked"
    r.update(extra or {})
    r.setdefault("coverUsd", None)
    # keep key order stable: verified, code, codes, level, balance?, coverUsd, readAtSlot?, readCommitment?
    order = ["verified", "code", "codes", "level", "balance", "coverUsd", "readAtSlot", "readCommitment", "readAtBlock", "readFinality"]
    out = {k: r[k] for k in order if k in r}
    out["reservedForThisPayment"] = False
    return out


def verify_bond_info(info: dict, trusted_programs: Iterable[str], usdc_mint: str, post: Callable[[dict], Any],
                     supported_networks: Iterable[str] = (SOLANA_MAINNET_CAIP2,),
                     evm_usdc: Optional[dict] = None) -> dict:
    """Check a parsed `info` against client policy and the chain. `post(body)` sends one JSON-RPC request
    (a batch list on `eip155:*`). `evm_usdc` maps an `eip155:<id>` network to its USDC address (for coverUsd)."""
    if info["network"] not in set(supported_networks):
        return _result(["bond_network_unsupported"])
    if info["network"].startswith("eip155:"):
        return verify_eip155(info, trusted_programs, post, evm_usdc)
    if not info["network"].startswith("solana:"):
        return _result(["bond_network_unsupported"])
    if info["bondProgram"] not in set(trusted_programs):
        return _result(["bond_program_untrusted"])
    if not all(_B58.fullmatch(info[k]) for k in ("bondProgram", "seller", "bondAccount", "asset")):
        return _result(["bond_invalid"])
    body = {"jsonrpc": "2.0", "id": 1, "method": "getAccountInfo",
            "params": [info["bondAccount"], {"encoding": "jsonParsed", "commitment": COMMITMENT}]}
    try:
        answer = post(body)
    except Exception:  # noqa: BLE001 — any transport failure is retryable
        return _result(["bond_read_failed"])
    result = answer.get("result") if isinstance(answer, dict) else None
    if not isinstance(result, dict):
        return _result(["bond_read_failed"])
    at: dict = {}
    slot = result.get("context", {}).get("slot") if isinstance(result.get("context"), dict) else None
    if type(slot) is int and 0 <= slot <= _MAX_SAFE:
        at = {"readAtSlot": slot, "readCommitment": COMMITMENT}
    value = result.get("value")
    if value is None or value == {}:
        return _result(["bond_account_missing"], at)
    codes: list = []
    if not isinstance(value, dict) or value.get("owner") not in TOKEN_PROGRAMS:
        codes.append("bond_not_token_account")
    data = value.get("data") if isinstance(value, dict) else None
    parsed = data.get("parsed") if isinstance(data, dict) else None
    p = parsed.get("info") if isinstance(parsed, dict) else None
    if not isinstance(p, dict) or not p:
        return _result(codes or ["bond_not_token_account"], at)
    if p.get("mint") != info["asset"]:
        codes.append("bond_asset_mismatch")
    if p.get("owner") != info["seller"]:
        codes.append("bond_owner_mismatch")
    state = p.get("state")
    delegate, close = p.get("delegate"), p.get("closeAuthority")
    if ((isinstance(state, str) and state not in ("", "initialized"))
            or (isinstance(delegate, str) and delegate)
            or (isinstance(close, str) and close and close != info["seller"])):
        codes.append("bond_account_state")
    ta = p.get("tokenAmount")
    amount = ta.get("amount") if isinstance(ta, dict) else None
    balance = int(amount) if isinstance(amount, str) and _DIGITS.fullmatch(amount) and len(amount) <= 39 else None
    if balance is not None and balance >= 2**128:
        balance = None
    if balance is None:
        if "bond_not_token_account" not in codes:
            codes.append("bond_not_token_account")
        return _result(codes, at)
    if balance < int(info["maxCover"]):
        codes.append("bond_below_max_cover")
    extra = {"balance": str(balance), **at}
    if not codes and info["asset"] == usdc_mint:
        extra["coverUsd"] = int(info["maxCover"]) / 1e6
    return _result(codes, extra)


def _rpc_items(answer: Any, n: int) -> Optional[list]:
    """A batch answer as a list ordered by id 1..n, or None when it is not one."""
    if not isinstance(answer, list) or len(answer) != n:
        return None
    by_id = {a.get("id"): a for a in answer if isinstance(a, dict)}
    items = [by_id.get(i) for i in range(1, n + 1)]
    return items if all(isinstance(a, dict) for a in items) else None


def _reverted(item: dict) -> bool:
    err = item.get("error")
    if not isinstance(err, dict):
        return False
    msg = err.get("message")
    return err.get("code") == 3 or (isinstance(msg, str) and "revert" in msg.lower())


def verify_eip155(info: dict, trusted_programs: Iterable[str], post: Callable[[Any], Any],
                  evm_usdc: Optional[dict] = None, finality: str = EVM_FINALITY) -> dict:
    """`eip155:*` network rules of the draft (revision 3), without a binding profile.

    Two batch reads: (1) eth_chainId + eth_getBlockByNumber(<finality>) to fix the read block, (2) ERC-20 decimals()
    and balanceOf(bondAccount) at that block. Addresses compare case-insensitively (no EIP-55 check). Allowances
    granted from bondAccount cannot be listed from chain state, so a pass is `funding_visible` only.
    """
    m = _EIP155.fullmatch(info["network"])
    if not m:
        return _result(["bond_network_unsupported"])
    chain_id = int(m.group(1))
    if info["bondProgram"].lower() not in {str(p).lower() for p in trusted_programs}:
        return _result(["bond_program_untrusted"])
    if not all(_EVM_ADDR.fullmatch(info[k]) for k in ("bondProgram", "seller", "bondAccount", "asset")):
        return _result(["bond_invalid"])
    try:
        first = post([{"jsonrpc": "2.0", "id": 1, "method": "eth_chainId", "params": []},
                      {"jsonrpc": "2.0", "id": 2, "method": "eth_getBlockByNumber", "params": [finality, False]}])
    except Exception:  # noqa: BLE001 — any transport failure is retryable
        return _result(["bond_read_failed"])
    items = _rpc_items(first, 2)
    if items is None:
        return _result(["bond_read_failed"])
    cid, blk = items[0].get("result"), items[1].get("result")
    # A wrong-chain RPC endpoint cannot read the declared network: retryable with another endpoint, not a verdict.
    if not (isinstance(cid, str) and _QTY.fullmatch(cid) and int(cid, 16) == chain_id):
        return _result(["bond_read_failed"])
    num = blk.get("number") if isinstance(blk, dict) else None
    if not (isinstance(num, str) and _QTY.fullmatch(num) and int(num, 16) <= _MAX_SAFE):
        return _result(["bond_read_failed"])
    at = {"readAtBlock": int(num, 16), "readFinality": finality}
    asset, holder = info["asset"].lower(), info["bondAccount"].lower()
    try:
        second = post([{"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [{"to": asset, "data": SEL_DECIMALS}, num]},
                       {"jsonrpc": "2.0", "id": 2, "method": "eth_call",
                        "params": [{"to": asset, "data": SEL_BALANCE_OF + "0" * 24 + holder[2:]}, num]}])
    except Exception:  # noqa: BLE001
        return _result(["bond_read_failed"])
    items = _rpc_items(second, 2)
    if items is None:
        return _result(["bond_read_failed"])
    # A non-revert error (rate limit, node fault) is a failed read; a revert or a non-word answer means asset is not ERC-20.
    if any("error" in it and not _reverted(it) for it in items):
        return _result(["bond_read_failed"])
    dec_raw, bal_raw = items[0].get("result"), items[1].get("result")
    codes: list = []
    decimals = int(dec_raw, 16) if isinstance(dec_raw, str) and _WORD.fullmatch(dec_raw) else None
    balance = int(bal_raw, 16) if isinstance(bal_raw, str) and _WORD.fullmatch(bal_raw) else None
    if decimals is None or decimals > 255 or balance is None or balance >= 2**128:
        codes.append("bond_not_token_account")
        if holder != info["seller"].lower():
            codes.append("bond_owner_mismatch")
        return _result(codes, at)
    if holder != info["seller"].lower():
        codes.append("bond_owner_mismatch")
    if balance < int(info["maxCover"]):
        codes.append("bond_below_max_cover")
    extra = {"balance": str(balance), **at}
    usdc = (evm_usdc or {}).get(info["network"])
    if not codes and isinstance(usdc, str) and usdc.lower() == asset:
        extra["coverUsd"] = int(info["maxCover"]) / 10 ** decimals
    return _result(codes, extra)
