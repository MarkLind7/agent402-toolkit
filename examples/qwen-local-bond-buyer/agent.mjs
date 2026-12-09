import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { generateText, jsonSchema, stepCountIs, tool } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Connection, PublicKey } from '@solana/web3.js';
import { getAssociatedTokenAddressSync } from '@solana/spl-token';

const [configFile, buyerAddress] = process.argv.slice(2);
assert(
  configFile && buyerAddress,
  'Pass the MCP config path and the demo buyer public address printed by demo.ts --serve',
);
const configDir = dirname(realpathSync(configFile));
assert.equal(dirname(configDir), realpathSync(tmpdir()));
assert.match(basename(configDir), /^bond-v2-demo-/);
const { command, args, env } = JSON.parse(readFileSync(configFile, 'utf8')).mcpServers['agent402-pay'];
const root = fileURLToPath(new URL('../../', import.meta.url));
assert.equal(command, 'npx');
assert.deepEqual(args, ['tsx', join(root, 'packages/pay-mcp/src/server.ts')]);
assert.equal(realpathSync(env.X402_KEYPAIR_PATH), join(configDir, 'buyer.json'));
assert.equal(env.X402_HISTORY_PATH, join(configDir, 'history.jsonl'));

function localHttp(value) {
  const url = new URL(value);
  assert(
    url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname),
    'This example only accepts loopback HTTP endpoints',
  );
  assert(!url.username && !url.password && !url.search && !url.hash);
  return url;
}

const seller = localHttp('http://' + env.X402_ALLOWED_DOMAINS).origin;
const rpc = new Connection(localHttp(env.X402_RPC_URL).href, 'confirmed');
const mint = new PublicKey('EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v');
const buyerToken = getAssociatedTokenAddressSync(mint, new PublicKey(buyerAddress));
async function balance() {
  const { value } = await rpc.getTokenAccountBalance(buyerToken);
  assert.equal(value.decimals, 6);
  return BigInt(value.amount);
}
const usdc = (amount) => (Number(amount) / 1e6).toFixed(6);
const modelName = process.env.MODEL ?? 'qwen3-4b-instruct';
const model = createOpenAICompatible({
  name: 'local',
  baseURL: localHttp(process.env.MODEL_URL ?? 'http://127.0.0.1:8789/v1').href,
})(modelName);
const client = new Client({ name: 'qwen-local-bond-buyer', version: '1.0.0' });
const transport = new StdioClientTransport({
  command,
  args,
  cwd: root,
  env: { ...env, X402_BOND_CONFIRM_ABOVE_USD: '3' },
});

async function runScene(input, schemas) {
  const missing = input === 'no-deliver';
  const before = await balance();
  let previous = before;
  let deal;
  let closed = false;
  const observed = new Set();
  console.log('\nJob input:', input, '| buyer before:', usdc(before), 'USDC');
  const tools = {};
  for (const action of ['quote', 'start', 'result', 'accept', 'settle']) {
    const name = 'bond_v2_' + action;
    const spec = schemas.find((x) => x.name === name);
    assert(spec, 'Missing MCP tool ' + name);
    const schema = structuredClone(spec.inputSchema);
    if (schema.properties.url)
      schema.properties.url = {
        type: 'string',
        enum: [seller],
        description: 'Seller base URL exactly as shown.',
      };
    if (schema.properties.input) schema.properties.input = { type: 'string', enum: [input] };
    tools[name] = tool({
      description: {
        quote: 'Read the job terms and the price offered by the seller.',
        start: 'Open the quoted job. Returns its deal address.',
        result: 'Fetch the work and verify the committed on-chain hash for this deal.',
        accept: 'Accept the verified work and pay the balance of the price on this fork.',
        settle: 'Settle the defaulted or accepted deal, claim its balances and close it.',
      }[action],
      inputSchema: jsonSchema(schema),
      execute: async (args) => {
        console.log('Model call:', name, JSON.stringify(args));
        if (
          ('url' in args && args.url !== seller) ||
          ('deal' in args && args.deal !== deal) ||
          ('input' in args && args.input !== input)
        ) {
          return {
            error: 'Arguments must refer to this seller, job input and its opened deal.',
            seller,
            input,
            deal,
          };
        }
        const response = await client.callTool({ name, arguments: args });
        if (response.isError) {
          console.log('MCP error:', response.content[0].text);
          return { error: response.content[0].text, deal };
        }
        const output = JSON.parse(response.content[0].text);
        console.log('MCP:', JSON.stringify(output));
        if (action === 'start' && output.result === 'opened') deal = new PublicKey(output.deal).toBase58();
        if (action === 'result' && output.result === 'verified') assert.equal(output.work, input.toUpperCase());
        const current = await balance();
        const delta = current - previous;
        console.log('Buyer:', usdc(current), 'USDC | change:', usdc(delta));
        if (action === 'start' && output.result === 'opened') {
          assert.equal(delta, -200000n);
          if (missing) {
            const move = await fetch(seller + '/fork/advance', {
              method: 'POST',
              redirect: 'error',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ deal }),
            });
            assert(move.ok, 'Could not advance the local fork clock');
            const clock = await move.json();
            assert(BigInt(clock.clock) > BigInt(clock.markDeadline));
            console.log('Fork advanced:', JSON.stringify(clock));
          }
        }
        if (action === 'settle' && output.result === 'done') {
          if (missing) assert.equal(delta, 700000n);
          assert.equal(current - before, missing ? 500000n : -2500000n);
          assert.equal(await rpc.getAccountInfo(new PublicKey(deal)), null, 'Deal must be closed');
          closed = true;
        }
        observed.add(action + ':' + output.result);
        previous = current;
        return {
          ...output,
          deal,
          work: output.work,
          buyerUSDC: usdc(current),
          changeUSDC: usdc(delta),
          netUSDC: usdc(current - before),
        };
      },
    });
  }
  console.log('Available tools:', Object.keys(tools).join(', '));
  await generateText({
    model,
    tools,
    temperature: 0,
    maxRetries: 0,
    maxOutputTokens: 650,
    stopWhen: stepCountIs(16),
    system:
      'You are a buyer using MCP on a local test fork. Choose your tools. Make one call at a time and use the exact deal address returned by the seller. Inspect the quote before purchase. Accept work only when it has been verified. Complete settlement, then report your starting and final USDC and net change.',
    prompt: `Buy exactly one uppercase job from ${seller} using the exact input "${input}". The job is authorized for this demo, including seller default. If delivery fails, recover what the buyer is owed. The harness advances the local clock for a missed delivery. Starting balance: ${usdc(before)} USDC.`,
    onStepFinish: ({ text, content }) => {
      for (const part of content) if (part.type === 'tool-error') throw part.error;
      if (text) console.log('Model:', text);
    },
  });
  assert(closed, 'Model did not close the deal');
  const expected = ['quote:ok', 'start:opened', 'settle:done'];
  if (!missing) expected.push('result:verified', 'accept:accepted');
  for (const item of expected) assert(observed.has(item), 'Missing observed tool result: ' + item);
  console.log('Verified buyer net:', usdc(previous - before), 'USDC. Deal closed.');
}

try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  console.log('Vercel AI SDK 6.0.100 | model', modelName, '| local RPC', rpc.rpcEndpoint);
  await runScene('no-deliver', tools);
  await runScene('hello bond', tools);
} finally {
  await client.close();
}
