# Buy a bonded job with the Vercel AI SDK

A local Qwen model acts as a buyer through the Bond v2 stdio MCP server. In one job the seller misses delivery. In the other it returns the input in upper case. For each model call the example prints the MCP result and reads the buyer's USDC directly from the local fork. The last step checks that the deal account has closed.

## Start the local services

Use Node.js 22, npm, Surfpool 1.7.0 and a tool-calling model served by llama.cpp. The commands below use Linux or WSL2 and assume the repository root as the working directory. Run the setup once per checkout.

```sh
npm ci --ignore-scripts
npm --prefix examples/qwen-local-bond-buyer ci --ignore-scripts
```

1. Start the fork in its own terminal.

   ```sh
   surfpool start --network mainnet --host 127.0.0.1 --no-tui --no-studio --no-deploy --airdrop-amount 0 --db :memory:
   ```

2. Start the [existing demo seller](../../packages/pay-mcp/examples/bond-v2-demo/README.md). Leave it running. Copy the **public** address after `demo buyer` and the file path after `MCP server config (stdio) for your agent framework`.

   ```sh
   npx tsx packages/pay-mcp/examples/bond-v2-demo/demo.ts --serve
   ```

3. Start a local llama.cpp server. The model used here is Qwen3-4B-Instruct-2507, quantized as Q4_K_M, with llama.cpp build b13075. The GGUF is about 2.5 GB. Download the [model file](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/blob/a06e946bb6b655725eafa393f4a9745d460374c9/Qwen3-4B-Instruct-2507-Q4_K_M.gguf) and use its local path below.

   ```sh
   llama-server -m /path/to/Qwen3-4B-Instruct-2507-Q4_K_M.gguf \
     --alias qwen3-4b-instruct --host 127.0.0.1 --port 8789 --jinja -c 8192 -t 4 -np 1
   ```

## Run both jobs

In another terminal, substitute both values printed by the running demo seller.

```sh
npm --prefix examples/qwen-local-bond-buyer start -- /tmp/bond-v2-demo-XXXXXX/mcp-config.json BUYER_PUBLIC_ADDRESS
```

The model calls `bond_v2_quote` and `bond_v2_start` for each job. For `no-deliver`, the harness advances the fork clock past that specific deal's deadline and grace period. The model then calls `bond_v2_settle`. For `hello bond`, the model calls `bond_v2_result`, which verifies the output hash on chain. The buyer decides when to accept and settle. Both jobs expose the same five tools throughout. The harness checks the returned work, balance changes and deal closure, and audits which tool results the model actually obtained.

| Local buyer's USDC | At open | After settlement, relative to the starting balance |
| --- | ---: | ---: |
| No delivery | âˆ’0.2 | +0.5 (0.7 returned at settlement) |
| Verified delivery | âˆ’0.2 | âˆ’2.5 (2.3 paid at acceptance) |

The example uses the seller's generated MCP configuration and sets `X402_BOND_CONFIRM_ABOVE_USD=3` for these two local purchases. It checks the loopback endpoints and temporary key path before starting MCP. The model sees public job data. The MCP server uses the demo's throwaway buyer key. Restart the demo seller for a new pair of funded wallets before repeating both jobs. Stop the seller with Ctrl+C to remove its temporary key.

