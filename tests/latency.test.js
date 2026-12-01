'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { tempDataDir, startServer, joinClient, newMsgId } = require('./helpers');

// Measures end-to-end delivery: sender emit -> SQLite write (synchronous=FULL) -> broadcast -> receiver.
test('message delivery latency (localhost)', async (t) => {
  const server = await startServer({ dataDir: tempDataDir(), rate: { messages: { capacity: 10000, perSec: 10000 } } });
  const a = await joinClient(server.url, 'Sender');
  const b = await joinClient(server.url, 'Receiver');
  t.after(async () => { a.close(); b.close(); await server.close(); });

  const N = 200;
  const samples = [];
  for (let i = 0; i < N; i++) {
    const clientMsgId = newMsgId();
    const received = new Promise((resolve) => {
      const h = (m) => { if (m.clientMsgId === clientMsgId) { b.off('message:new', h); resolve(); } };
      b.on('message:new', h);
    });
    const start = performance.now();
    a.emit('message:send', { clientMsgId, content: `latency ${i}` }, () => {});
    await received;
    samples.push(performance.now() - start);
  }
  samples.sort((x, y) => x - y);
  const pct = (p) => samples[Math.min(samples.length - 1, Math.floor((p / 100) * samples.length))];
  const result = { n: N, p50: pct(50).toFixed(2), p95: pct(95).toFixed(2), p99: pct(99).toFixed(2), max: samples.at(-1).toFixed(2) };
  t.diagnostic(`delivery latency ms: ${JSON.stringify(result)}`);
  console.log(`# delivery latency ms: ${JSON.stringify(result)}`);
  assert.ok(pct(95) < 200, `p95 ${pct(95)}ms should be < 200ms`);
});
