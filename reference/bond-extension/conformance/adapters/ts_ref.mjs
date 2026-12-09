// Conformance adapter for the TypeScript reference implementation (../../ts/src/spec.ts).
// Needs Node 22.18+ (type stripping on by default). Copy and swap the import for your own client.
import { createInterface } from 'node:readline';
import { parseBondInfo, verifyBondInfo } from '../../ts/src/spec.ts';

const rl = createInterface({ input: process.stdin });
const it = rl[Symbol.asyncIterator]();
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
const next = async () => { const { value, done } = await it.next(); if (done) throw new Error('stdin closed'); return JSON.parse(value); };

for (;;) {
  const { value, done } = await it.next();
  if (done) break;
  if (!value.trim()) continue;
  const req = JSON.parse(value);
  try {
    let result;
    if (req.op === 'parse') result = parseBondInfo(req.extensions);
    else {
      const d = req.deps;
      result = await verifyBondInfo(req.info, {
        rpcUrl: 'conformance:', trustedPrograms: d.trustedPrograms, usdcMint: d.usdcMint, supportedNetworks: d.supportedNetworks, evmUsdc: d.evmUsdc,
        post: async (_url, body) => { send({ id: req.id, rpc: body }); const a = await next(); if ('rpcError' in a) throw new Error(a.rpcError); return a.rpcAnswer; },
      });
    }
    send({ id: req.id, result });
  } catch (e) { send({ id: req.id, error: String(e?.message ?? e) }); }
}
