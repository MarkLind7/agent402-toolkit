"""Deliberately wrong adapters for the runner's own tests. MUTANT selects the fault."""
import json
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "adapters"))
import python_ref  # noqa: E402

M = os.environ.get("MUTANT", "")


def handler(req):
    if M == "crash":
        sys.exit(3)
    if M == "hang":
        time.sleep(60)
    if M == "noise":
        print("hello")
        sys.stdout.flush()
    if M == "always_rpc" and req["op"] == "verify":
        python_ref.send({"id": req["id"], "rpc": {"jsonrpc": "2.0", "id": 1, "method": "getAccountInfo", "params": [req["info"]["bondAccount"], {"encoding": "jsonParsed", "commitment": "confirmed"}]}})
        sys.stdin.readline()
    if M == "wrong_commitment" and req["op"] == "verify":
        orig = python_ref.send

        def send(o):
            if "rpc" in o:
                o["rpc"]["params"][1]["commitment"] = "processed"
            orig(o)
        python_ref.send = send
    r = python_ref.handle(req)
    if M == "wrong_code" and isinstance(r, dict) and r.get("code") == "bond_account_state":
        r["code"] = r["codes"][0] = "bond_owner_mismatch"
    if M == "usd_on_any_asset" and isinstance(r, dict) and r.get("verified") and r.get("coverUsd") is None:
        r["coverUsd"] = 5.0
    return r


python_ref.main(handler)
