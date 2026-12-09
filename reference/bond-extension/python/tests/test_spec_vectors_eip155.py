import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
from agent402_bond.spec import verify_bond_info  # noqa: E402

V = json.load(open(os.path.join(os.path.dirname(__file__), "..", "..", "test-vectors-spec-eip155.json"), encoding="utf-8"))
D = V["deps"]


class Eip155Vectors(unittest.TestCase):
    def test_verify(self):
        for t in V["verify"]:
            with self.subTest(t["name"]):
                sent = []
                answers = list(t["rpc"])

                def post(body):
                    sent.append(body)
                    a = answers.pop(0)
                    if a == "TRANSPORT":
                        raise TimeoutError("transport")
                    return a
                got = verify_bond_info(t["info"], D["trustedPrograms"], D["usdcMint"], post, D["supportedNetworks"], D["evmUsdc"])
                self.assertEqual(json.loads(json.dumps(got)), t["expect"])
                self.assertEqual(len(sent), len(t["rpc"]), "number of reads")
                if sent:
                    self.assertEqual([b["method"] for b in sent[0]], ["eth_chainId", "eth_getBlockByNumber"])
                    self.assertEqual(sent[0][1]["params"], ["safe", False])
                if len(sent) > 1:
                    asset, holder = t["info"]["asset"].lower(), t["info"]["bondAccount"].lower()
                    num = sent[1][0]["params"][1]
                    self.assertEqual(sent[1][0]["params"], [{"to": asset, "data": "0x313ce567"}, num])
                    self.assertEqual(sent[1][1]["params"], [{"to": asset, "data": "0x70a08231" + "0" * 24 + holder[2:]}, num])

    def test_solana_vectors_unchanged_with_evm_deps(self):
        S = json.load(open(os.path.join(os.path.dirname(__file__), "..", "..", "test-vectors-spec.json"), encoding="utf-8"))
        for t in S["verify"]:
            with self.subTest(t["name"]):
                def post(body, t=t):
                    if "rpcError" in t:
                        raise TimeoutError(t["rpcError"])
                    return t["rpc"]
                got = verify_bond_info(t["info"], S["deps"]["trustedPrograms"], S["deps"]["usdcMint"], post,
                                       S["deps"]["supportedNetworks"] + D["supportedNetworks"], D["evmUsdc"])
                self.assertEqual(json.loads(json.dumps(got)), t["expect"])

    def test_unknown_family_is_unsupported(self):
        got = verify_bond_info(dict(V["verify"][0]["info"], network="cosmos:cosmoshub-4"), [], "", lambda b: 1 / 0, ["cosmos:cosmoshub-4"])
        self.assertEqual(got["codes"], ["bond_network_unsupported"])


if __name__ == "__main__":
    unittest.main()
