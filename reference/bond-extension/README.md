# x402 `bond` extension — reference implementations

Buyer-side check for the x402 `bond` extension (draft `specs/extensions/bond.md`, proposal
x402-foundation/x402#4489). A server declares a seller-owned token account (the bond) in
`PaymentRequired.extensions.bond.info`; the client treats the declaration as untrusted, reads the account once on
chain and reports one result. The check is read only: nothing is signed, nothing is paid, and a verified bond never
removes a check, limit or confirmation the client applies to every payment.

Four implementations, one set of shared test vectors. Every implementation must give exactly the results in the
vector files; change a vector and every language must fail.

| Language | Path | Dependencies | Parse | Verify |
|---|---|---|---|---|
| Python 3.10+ | `python/agent402_bond/spec.py` | standard library | `parse_bond_info(extensions)` | `verify_bond_info(info, trusted_programs, usdc_mint, post, supported_networks)` |
| TypeScript | `ts/src/spec.ts` | none (uses `fetch`) | `parseBondInfo(extensions)` | `verifyBondInfo(info, policy)` |
| Go 1.22+ | `go/spec.go` | standard library | `ParseBondInfo(extensions)` | `VerifyBondInfo(info, policy, post)` |
| Rust 2021 | `rust/src/spec.rs` | `serde_json` | `parse_bond_info(&extensions)` | `verify_bond_info(&info, &policy, post)` |

`post` is the one JSON-RPC call (`getAccountInfo`, `jsonParsed`, commitment `confirmed`). Pass your own function to
use your RPC client, retries and timeouts; the implementations never call the RPC when the declaration already fails
policy (unsupported network, untrusted program, malformed address).

## Results

Parse returns nothing when `bond` is absent, the six `info` fields when they are valid, or `bond_invalid` with the
failing field names. Verify returns `verified: true` only when every check passes, otherwise exactly one of:

| Code | Meaning | Retry? |
|---|---|---|
| `bond_invalid` | `info` fails the schema | no |
| `bond_network_unsupported` | the client cannot read this CAIP-2 network | no |
| `bond_program_untrusted` | `bondProgram` is not in the client's own list | no |
| `bond_read_failed` | RPC error answer or transport failure | **yes** |
| `bond_account_missing` | the account does not exist | no |
| `bond_not_token_account` | not a parsed token account of the network's token programs, or balance unreadable | no |
| `bond_asset_mismatch` | the account holds a different asset | no |
| `bond_owner_mismatch` | the account is not owned by `seller` | no |
| `bond_account_state` | frozen or otherwise not usable, has a delegate, or has a close authority other than `seller` | no |
| `bond_below_max_cover` | balance below `maxCover` | no |

Every verify result also carries `level`: `funding_visible` on a pass, `null` on any failure. These implementations
have no binding profile for any program, so they never report `locked` or `bond_binding_unverified` (draft step 7);
a profile for a program is a separate document and a separate implementation.

A balance read is not a reservation: the same balance can back several quotes at once. Do not present a verified bond
as cover reserved for one payment.

## Test vectors

- `test-vectors-spec.json` — spec form (`extensions.bond.info`): 11 parse cases, 18 verify cases, all 10 codes used. A passing check shows only that `seller` holds at least `maxCover` at the read slot; nothing in it binds the account to `bondProgram`, and buyers have no claim on it until a deal in that program locks funds.
  Regenerate with `python3 tools/make_spec_vectors.py out.json`; `out.json` must be byte-identical to the committed file.
- `test-vectors-spec-eip155.json` — EVM block (`eip155:*` network rules, draft revision 3): 19 verify cases.
  All four implement it: Python `verify_bond_info(..., evm_usdc)`, TypeScript `policy.evmUsdc`, Go
  `SpecPolicy.EVMUSDC` + `PostBatch`, Rust `verify_eip155(info, policy, evm_usdc, post)` (Rust's single-read
  `verify_bond_info` reports `bond_network_unsupported` for `eip155:*`). Two batch reads at the
  `safe` block (chain id + block number, then ERC-20 `decimals()` + `balanceOf(bondAccount)`); `bondAccount` must
  equal `seller`. A pass is weaker than on Solana: allowances granted from `bondAccount` cannot be listed from chain
  state. Regenerate with `python3 tools/make_spec_vectors_eip155.py out.json`.
- `test-vectors.json` — the earlier flat form (`extensions.bond`, scheme `agent402-bond-v2`) still emitted by our own
  seller; kept until sellers move to the spec form.

## Run the tests

```sh
# Python
cd python && python3 -m unittest discover -s tests
# TypeScript (vitest, from the repository root)
npx vitest run test/bond-extension-spec-ts.test.ts test/bond-extension-ref-ts.test.ts
# Go
cd go && go test ./...
# Rust
cd rust && cargo test
```

## Status

Draft. The wire format follows the open spec proposal and may change with review. Internal review only, not
independently audited. Apache-2.0.
