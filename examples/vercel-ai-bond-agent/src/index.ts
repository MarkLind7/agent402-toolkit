import { readFileSync } from "node:fs";
import { generateText, stepCountIs } from "ai";
import { experimental_createMCPClient as createMCPClient } from "@ai-sdk/mcp";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { advanceForkClock } from "./fork-clock.js";

type McpServerConfig = {
  command: string;
  args?: string[];
  env?: Record<string, string>;
};

function assertLocalRpc(rpcUrl: string): void {
  const parsed = new URL(rpcUrl);
  const localHosts = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
  if (!localHosts.has(parsed.hostname)) {
    throw new Error(`Refusing non-local RPC endpoint: ${rpcUrl}`);
  }
}

function getArg(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

async function main() {
  const mode = getArg("--mode"); // "no-deliver" | "deliver"
  const sellerUrl = getArg("--seller-url") ?? "http://127.0.0.1:8791";
  const jobInput = getArg("--input") ?? (mode === "no-deliver" ? "no-deliver" : "hello world");
  const configPath = getArg("--mcp-config-file");
  const modelName = process.env.AGENT_MODEL ?? "gemini-3.5-flash-lite";
  const apiKey = process.env.GEMINI_API_KEY ?? process.env.GOOGLE_GENERATIVE_AI_API_KEY;

  if (!mode || (mode !== "no-deliver" && mode !== "deliver")) {
    throw new Error("Pass --mode no-deliver or --mode deliver");
  }
  if (!configPath) {
    throw new Error("Pass --mcp-config-file /tmp/bond-v2-demo-XXXX/mcp-config.json");
  }
  if (!apiKey) {
    throw new Error("Set GEMINI_API_KEY or GOOGLE_GENERATIVE_AI_API_KEY");
  }

  const google = createGoogleGenerativeAI({ apiKey });
  const model = google(modelName);

  const raw = readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as { mcpServers: Record<string, McpServerConfig> };
  const serverCfg = parsed.mcpServers["agent402-pay"];
  if (!serverCfg?.command) {
    throw new Error("Invalid mcp-config.json: missing mcpServers.agent402-pay");
  }

  const rpcUrl = serverCfg.env?.X402_RPC_URL ?? "http://127.0.0.1:8899";
  assertLocalRpc(rpcUrl);

  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    ...(serverCfg.env ?? {}),
    X402_BOND_CONFIRM_ABOVE_USD: "3",
  };

  const transport = new StdioClientTransport({
    command: serverCfg.command,
    args: serverCfg.args ?? [],
    env,
  });

  const mcpClient = await createMCPClient({ transport });

  try {
    const tools = await mcpClient.tools();

    if (mode === "no-deliver") {
      const openPhase = await generateText({
        model,
        tools,
        stopWhen: stepCountIs(8),
        prompt: [
          `Seller URL: ${sellerUrl}`,
          `Job input: ${jobInput}`,
          "1. Call bond_v2_quote with the seller URL.",
          "2. Call bond_v2_start with the seller URL and job input.",
          "3. Output ONLY the exact deal address and buyer USDC balance change at open (expected -0.2 USDC).",
          "Do not call bond_v2_settle yet.",
        ].join("\n"),
      });
      console.log("=== OPEN PHASE (no-deliver) ===\n" + openPhase.text);

      const dealMatch = openPhase.text.match(/[1-9A-HJ-NP-Za-km-z]{32,44}/);
      if (!dealMatch) {
        throw new Error("Could not extract deal address from agent output.");
      }
      const deal = dealMatch[0];
      console.log(`\nAdvancing fork clock for deal: ${deal} ...`);
      await advanceForkClock(sellerUrl, deal);

      const settlePhase = await generateText({
        model,
        tools,
        stopWhen: stepCountIs(8),
        prompt: [
          `Deal address: ${deal}`,
          "The delivery deadline + grace period has passed on the local fork.",
          "1. Call bond_v2_settle with this deal address.",
          "2. Report the buyer USDC balance after settlement and the net gain (expected +0.7 USDC at settle, net +0.5).",
        ].join("\n"),
      });
      console.log("\n=== SETTLE PHASE (no-deliver) ===\n" + settlePhase.text);
    } else {
      const deliverPhase = await generateText({
        model,
        tools,
        stopWhen: stepCountIs(12),
        prompt: [
          `Seller URL: ${sellerUrl}`,
          `Job input: ${jobInput}`,
          "1. Call bond_v2_quote and bond_v2_start to open the deal.",
          "2. Call bond_v2_result with the seller URL and deal address to verify the output hash.",
          "3. If verified, call bond_v2_accept with the seller URL and deal address.",
          "4. Call bond_v2_settle with the deal address to close the deal.",
          "5. Report the buyer USDC balance change (expected net -2.5 USDC).",
        ].join("\n"),
      });
      console.log("=== DELIVER & SETTLE PHASE ===\n" + deliverPhase.text);
    }
  } finally {
    await mcpClient.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
