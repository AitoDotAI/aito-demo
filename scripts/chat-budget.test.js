// A global daily request budget is the real ceiling on what the chat can spend.
// The per-IP limit alone does not bound cost: many IPs (or IPv6 addresses)
// each get their own allowance. td-20261222121603138603.
//
//   node --test scripts/chat-budget.test.js     (npm run test:chat-proxy runs it too)
//
// Its own file because node --test runs each file in its own process, and the
// budget is read at startup: here it is 3, with the per-IP limit out of the way.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

for (const k of Object.keys(process.env)) if (/OPENAI/.test(k)) delete process.env[k];
process.env.CHAT_DAILY_BUDGET = '3';
process.env.CHAT_RATE_LIMIT = '1000';

let server, port;
before(async () => {
  server = http.createServer(require('../server.js'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});
after(() => server && server.close());

function post(ip) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify({ message: 'hi', context: {}, conversationHistory: [] });
    const r = http.request({
      host: '127.0.0.1', port, method: 'POST', path: '/api/assistant/customer',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), 'x-forwarded-for': ip },
    }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    r.on('error', reject); r.write(data); r.end();
  });
}

test('the 4th request of the day gets 503, whatever the client IP', async () => {
  const codes = [];
  for (let i = 1; i <= 4; i++) codes.push(await post(`203.0.113.${100 + i}`));
  assert.ok(codes.slice(0, 3).every((c) => c !== 503), `budget hit too early: ${codes}`);
  assert.strictEqual(codes[3], 503, `4th got ${codes[3]}`);
});
