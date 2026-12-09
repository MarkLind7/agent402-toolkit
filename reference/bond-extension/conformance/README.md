# Conformance runner — x402 `bond` extension

One command checks any client implementation of the spec form (`extensions.bond.info`) against the shared vectors in
`../test-vectors-spec.json` (11 parse, 18 verify cases, all 10 result codes):

```sh
node conformance.mjs -- python3 adapters/python_ref.py
```

EVM networks (`eip155:*` rules, draft revision 3) have their own vector file, 19 verify cases with two batch reads each
(chain id + `safe` block, then ERC-20 `decimals()` + `balanceOf(bondAccount)` at that block):

```sh
node conformance.mjs --vectors ../test-vectors-spec-eip155.json -- python3 adapters/python_ref.py
```
The Python and TypeScript references pass through this runner; Go and Rust pass the same file in their own tests.

Node 18+ for the runner, no dependencies. Nothing is signed, paid or sent to a network: every RPC answer comes from the
vector file. Exit code 0 when every vector passes, 1 when one fails, 2 on a usage error. `--json report.json` writes
the per-case results; inside GitHub Actions the runner also writes a job summary and `passed` / `total` outputs.

## Write an adapter (about 30 lines)

The runner starts your command once per case, without a shell, and talks one JSON object per line:

```
runner -> you  {"v":1,"id":"p3","op":"parse","extensions":{...}}
runner -> you  {"v":1,"id":"v5","op":"verify","info":{...},"deps":{"supportedNetworks":[...],"trustedPrograms":[...],"usdcMint":"...","tokenPrograms":[...]}}
you -> runner  {"id":"v5","rpc":{"jsonrpc":"2.0","id":1,"method":"getAccountInfo","params":[...]}}   only when you read the chain
runner -> you  {"id":"v5","rpcAnswer":{...}}   or   {"id":"v5","rpcError":"timeout"}   (treat rpcError as a transport failure)
you -> runner  {"id":"v5","result":{...}}      or   {"id":"v5","error":"message"}
```

Wire your client's RPC function to the `rpc` / `rpcAnswer` exchange and pass `deps` as its policy. A case passes when
`result` equals the vector's `expect` (key order and `5` vs `5.0` do not matter) and you made exactly the reads the
vector expects: none when the policy check alone decides (unsupported network, untrusted program, malformed address),
otherwise one `getAccountInfo` on `bondAccount` with `{"encoding":"jsonParsed","commitment":"confirmed"}`.

Examples: `adapters/python_ref.py` (Python reference), `adapters/ts_ref.mjs` (TypeScript reference, Node 22.18+).

## Tests of the runner itself

`node --test test/conformance.node-test.mjs` — both references pass; deliberately wrong clients (reads before the policy
check, wrong commitment, wrong code, USD value on a non-USDC asset, crash, stray output, hang, missing command) fail with
a reason. Set `PYTHON` if your Python is not `python3`.

Internal review only, not independently audited.
