// Local-only probe against 127.0.0.1:8788 (the repo's own dev harness).
const URL_ = 'http://127.0.0.1:8788/mcp';
const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };

// 1) Is /mcp rate limited at all?
let codes = {};
const t0 = performance.now();
for (let i = 0; i < 60; i++) {
  const res = await fetch(URL_, { method: 'POST', headers, body });
  codes[res.status] = (codes[res.status] ?? 0) + 1;
  await res.text();
}
const t1 = performance.now();
console.log('60 unauthenticated POST /mcp ->', JSON.stringify(codes), `total ${Math.round(t1 - t0)}ms, avg ${Math.round((t1 - t0) / 60)}ms`);

// 2) Same, but hammer with a malformed JSON-RPC body (cheapest possible work per request)
const t2 = performance.now();
let codes2 = {};
for (let i = 0; i < 60; i++) {
  const res = await fetch(URL_, { method: 'POST', headers, body: '{"jsonrpc":"2.0","id":1,"method":"ping"}' });
  codes2[res.status] = (codes2[res.status] ?? 0) + 1;
  await res.text();
}
console.log('60 unauthenticated ping ->', JSON.stringify(codes2), `total ${Math.round(performance.now() - t2)}ms`);
