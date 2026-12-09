# Try it: the seller does not deliver, and the agent gets its deposit back plus the seller's bond

This runs the same scene as the Agent402 Bond v2 mainnet demo on your machine, against a local fork of Solana mainnet.
The fork fetches the Bond v2 program as currently deployed on mainnet (`Dpvdw53zwFbNhNp4KiTBXS1SNge467M8frtHn2Gr36Ev`),
with its config and USDC counter; the script stops if any of them is missing.
No real funds: the script creates throwaway wallets and funds them on the fork. Nothing is sent to mainnet, and the
script refuses to run against an RPC whose host is not 127.0.0.1, localhost or ::1. The fork needs internet access to read
mainnet accounts (it sends nothing).

## You need
- Node.js 20 or newer, git
- [Surfpool](https://solana.com/docs/tools/surfpool/toolchain/getting-started) (local mainnet fork; tested with surfpool 1.7.0).
  Its getting-started page installs it with `curl -sL https://run.surfpool.run/ | bash` or builds it from source.
  On Windows, run Surfpool and the demo inside WSL2. Then, in its own terminal:

  ```
  surfpool start --network mainnet --no-tui
  ```

## Run
```
git clone https://github.com/agent402-dev/agent402-toolkit
cd agent402-toolkit && npm install
npx tsx packages/pay-mcp/examples/bond-v2-demo/demo.ts
```

## What you will see (about a minute)
0. A plan section: the demo terms are checked against the program rules and the live mainnet caps (read from the fork).
1. A demo seller (run by the script) quotes a job: price 2.5 USDC, seller bond 0.5 USDC, buyer deposit 0.2 USDC,
   delivery within 300 seconds, then a one-hour grace period.
2. The buyer agent uses the real `@agent402-dev/pay-mcp` tools (`bond_v2_quote`, `bond_v2_start`) over MCP. The purchase
   confirmation your MCP host would show is printed. The deposit and the seller bond are locked in the deal account on chain.
3. The seller never delivers. Before the deadline the buyer tool refuses to settle.
4. The script moves the fork clock past `deliver_by + grace` (on mainnet this is a real wait of about 65 minutes).
5. The buyer tool calls `bond_v2_settle` with no human step: the program decides `SellerDefault`, the buyer gets 0.7 USDC back
   (its deposit plus the seller bond), the seller loses its 0.5 USDC bond, and the deal account closes.
6. For comparison, a delivered job: the result is checked against the output hash the seller committed on chain, the buyer
   accepts, the seller is paid 2.5 USDC and gets its bond back.

The script prints `all checks passed` when every balance matches. Options: `BOND_RPC` (default `http://127.0.0.1:8899`,
local only) and `BOND_DEMO_PORT` (demo seller port, default 8791).

## Use it from your own agent
Three terminals, all from the repository root:

1. `surfpool start --network mainnet --no-tui` (leave it running)
2. `npx tsx packages/pay-mcp/examples/bond-v2-demo/demo.ts --serve` (leave it running; it sets up the same fork wallets and
   demo seller as above and then waits instead of playing the scene)
3. your agent

Terminal 2 prints a JSON block `{"mcpServers": {"agent402-pay": {"command": "npx", "args": ["tsx", "<absolute path to pay-mcp src/server.ts>"], "env": {...}}}}`
and the path of the same JSON file in a temp folder. Pass `command`, `args` and `env` unchanged to your framework's stdio MCP
client (for example `StdioServerParameters` / `MultiServerMCPClient`). The env points at a throwaway buyer key file in that temp
folder; it is created and deleted by the demo, so do not copy it anywhere or commit it.
Your harness never needs to open that file: for balance prints, take the buyer and seller addresses from the
`demo seller … | demo buyer …` line the script prints (the seller is also `X402_BOND_SELLERS` in the env), or have the agent
call `wallet_status`, and read USDC balances from the fork RPC.

Tools your agent calls, all against the demo seller `http://127.0.0.1:8791`:

| Tool | Arguments | What comes back |
|---|---|---|
| `bond_v2_quote` | `url` | the seller's terms (price, seller bond, buyer deposit, deadlines) and whether the wallet rules accept them |
| `bond_v2_start` | `url`, `input` | `result: "opened"` and the `deal` address; the buyer deposit and the seller bond are now locked in the deal |
| `bond_v2_result` | `url`, `deal` | `result: "verified"` and `work` when the delivered result matches the output hash the seller committed on chain |
| `bond_v2_accept` | `url`, `deal` | `result: "accepted"`; the rest of the price is paid to the seller (also a purchase confirmation) |
| `bond_v2_settle` | `deal` | no delivery: `refused` before `deliver_by + grace`, after it settles and claims in one transaction; after accept: claims and closes the deal |

- A job `input` containing `no-deliver` makes the demo seller break its promise; any other input is delivered (upper-cased).
- The fork clock does not move by itself. After the agent opens a `no-deliver` deal, your harness (or an HTTP tool you give the
  agent) sends `POST http://127.0.0.1:8791/fork/advance` with `{"deal":"<deal from bond_v2_start>"}`; that moves the clock past
  `deliver_by + grace` (on mainnet this is a real wait of about 65 minutes). A `bond_v2_settle` call before that answers `refused`.
- Opening a deal asks for a purchase confirmation through MCP elicitation (a form). Most agent-framework MCP clients cannot show
  one; then `bond_v2_start` answers `confirmation_required` and signs nothing. On this local fork you can either answer the
  elicitation in your client, or add `"X402_BOND_CONFIRM_ABOVE_USD": "3"` to the env so the 2.5 USDC demo purchase does not
  need it. Keep the other env values.
- Both scenes can run against one `--serve` session. Expected buyer USDC changes: no delivery = -0.2 at open, +0.7 at settle
  (deposit plus seller bond; the 2.5 price is never charged because the buyer never accepts), net +0.5; delivered = after
  `bond_v2_accept` and a final `bond_v2_settle` that claims and closes the deal, buyer net -2.5 and seller net +2.5 (its bond
  comes back). The script's own scene checks exactly these numbers.
- Ctrl+C (or `POST http://127.0.0.1:8791/stop`) stops the seller and deletes the throwaway key.

## On mainnet
The same steps with two Agent402 demo wallets (both sides run by Agent402): transaction links on the demo page.
Run locally, the script prints fork transaction signatures (they do not exist on mainnet).

Bond v2 caps on mainnet as of 2026-12-05: 100 USDC per deal, 2,000 USDC in total; the demo prints the live caps. Internal review only, not independently audited.
