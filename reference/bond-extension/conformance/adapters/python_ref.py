"""Conformance adapter for the Python reference implementation (../../python/agent402_bond/spec.py).

Copy this file and swap the two imports for your own parse/verify functions; keep the line protocol.
Standard library only. The RPC function writes the request to stdout and waits for the runner's answer.
"""
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "python"))
from agent402_bond.spec import parse_bond_info, verify_bond_info  # noqa: E402


def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()


def handle(req, read_line=sys.stdin.readline):
    rid = req["id"]
    if req["op"] == "parse":
        return parse_bond_info(req["extensions"])
    deps = req["deps"]

    def post(body):
        send({"id": rid, "rpc": body})
        ans = json.loads(read_line())
        if "rpcError" in ans:
            raise ConnectionError(ans["rpcError"])
        return ans["rpcAnswer"]
    return verify_bond_info(req["info"], deps["trustedPrograms"], deps["usdcMint"], post, deps["supportedNetworks"],
                            deps.get("evmUsdc"))


def main(handler=handle):
    for line in sys.stdin:
        if not line.strip():
            continue
        req = json.loads(line)
        try:
            send({"id": req["id"], "result": handler(req)})
        except Exception as e:  # noqa: BLE001 — report, do not hide
            send({"id": req.get("id"), "error": f"{type(e).__name__}: {e}"})


if __name__ == "__main__":
    main()
