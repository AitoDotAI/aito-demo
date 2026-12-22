// The chat server must not be an open proxy to our Azure OpenAI key.
// td-20261222121603138603.
//
// WHY: server.js exposed POST /api/chat/completions (caller-supplied messages,
// tools and token budget, passed straight to Azure OpenAI on our key) and
// GET /api/models, with cors() open to every origin, a 10 MB body limit and no
// rate limit. Anyone who found the grocery demo could spend the key, also from
// their own web page. The UI only uses /api/assistant/* (src/services/assistantClient.js).
//
//   node --test scripts/chat-proxy.test.js      (npm run test:chat-proxy)
//
// Runs the app in-process on a random port with NO OpenAI configured, so the
// assistant routes answer 500 "not configured" once a request gets past the
// guards. Every guard below must answer BEFORE that. Nothing leaves the machine.
const { test, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');

// No OpenAI settings: the guards are tested, never a model call.
for (const k of Object.keys(process.env)) {
  if (/OPENAI/.test(k)) delete process.env[k];
}
process.env.CHAT_ALLOWED_ORIGINS = 'http://localhost:3000';

let server;
let port;

before(async () => {
  const app = require('../server.js');
  assert.strictEqual(typeof app, 'function', 'server.js must export the express app');
  server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(() => server && server.close());

let ipCounter = 0;
const freshIp = () => `203.0.113.${++ipCounter}`; // TEST-NET-3, never routable

function req(method, path, { headers = {}, body, ip = freshIp() } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined
      : (typeof body === 'string' ? body : JSON.stringify(body));
    const r = http.request({
      host: '127.0.0.1', port, method, path,
      headers: {
        'x-forwarded-for': ip,
        ...(data !== undefined ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}),
        ...headers,
      },
    }, (res) => {
      let b = '';
      res.on('data', (c) => (b += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
    });
    r.on('error', reject);
    if (data !== undefined) r.write(data);
    r.end();
  });
}

const ok = { message: 'hi', context: {}, conversationHistory: [] };

test('/health still answers', async () => {
  assert.strictEqual((await req('GET', '/health')).status, 200);
});

test('the raw passthrough /api/chat/completions is gone', async () => {
  const r = await req('POST', '/api/chat/completions', { body: { messages: [{ role: 'user', content: 'x' }] } });
  assert.strictEqual(r.status, 404, `got ${r.status}`);
});

test('/api/models is gone', async () => {
  assert.strictEqual((await req('GET', '/api/models')).status, 404);
});

test('a browser request from a foreign origin is refused with 403', async () => {
  const r = await req('POST', '/api/assistant/customer', {
    headers: { origin: 'https://evil.example' }, body: ok,
  });
  assert.strictEqual(r.status, 403, `got ${r.status}`);
});

test('a foreign-origin preflight gets no CORS grant', async () => {
  const r = await req('OPTIONS', '/api/assistant/customer', {
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST' },
  });
  assert.ok(!r.headers['access-control-allow-origin'], 'foreign origin was granted CORS');
});

test('same-origin requests pass (Origin host == forwarded host)', async () => {
  const r = await req('POST', '/api/assistant/customer', {
    headers: { origin: 'https://demo.aito.ai', 'x-forwarded-host': 'demo.aito.ai' }, body: ok,
  });
  assert.strictEqual(r.status, 500, `expected to reach the route (500 not configured), got ${r.status}`);
});

test('an allowlisted dev origin passes and is granted CORS', async () => {
  const r = await req('OPTIONS', '/api/assistant/customer', {
    headers: { origin: 'http://localhost:3000', 'access-control-request-method': 'POST' },
  });
  assert.strictEqual(r.headers['access-control-allow-origin'], 'http://localhost:3000');
});

test('the body is capped at 256 kB', async () => {
  const big = { ...ok, context: { pad: 'x'.repeat(300 * 1024) } };
  const r = await req('POST', '/api/assistant/customer', { body: big });
  assert.strictEqual(r.status, 413, `got ${r.status}`);
});

test('an over-long message is refused before any model call', async () => {
  const r = await req('POST', '/api/assistant/customer', { body: { ...ok, message: 'x'.repeat(2001) } });
  assert.strictEqual(r.status, 400, `got ${r.status}`);
});

test('a long conversation is NOT refused (the UI sends the whole history every turn)', async () => {
  // Refusing would break every long chat for a real user; the server trims instead.
  const hist = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: 'x' }));
  const r = await req('POST', '/api/assistant/customer', { body: { ...ok, conversationHistory: hist } });
  assert.strictEqual(r.status, 500, `expected to reach the route (500 not configured), got ${r.status}`);
});

test('the history the model sees is trimmed: last 20 items, each at most 4000 chars', () => {
  const { trimHistory } = require('../server.js').limits;
  const hist = Array.from({ length: 40 }, (_, i) => ({ role: 'user', content: i === 39 ? 'y'.repeat(9000) : `m${i}` }));
  const out = trimHistory(hist);
  assert.strictEqual(out.length, 20);
  assert.strictEqual(out[0].content, 'm20');           // oldest kept is item 20
  assert.strictEqual(out[19].content.length, 4000);    // over-long item truncated
  assert.deepStrictEqual(trimHistory(undefined), []);
  assert.deepStrictEqual(trimHistory('not an array'), []);
});

test('the admin route has the same caps', async () => {
  const r = await req('POST', '/api/assistant/admin', { body: { message: 'x'.repeat(2001), context: {} } });
  assert.strictEqual(r.status, 400, `got ${r.status}`);
});

test('per-IP rate limit: the 21st request in the window gets 429', async () => {
  const ip = '198.51.100.7';
  const codes = [];
  for (let i = 0; i < 21; i++) {
    codes.push((await req('POST', '/api/assistant/customer', { body: ok, ip })).status);
  }
  assert.ok(codes.slice(0, 20).every((c) => c !== 429), `limited too early: ${codes}`);
  assert.strictEqual(codes[20], 429, `21st got ${codes[20]}`);
  // Another client is unaffected.
  assert.notStrictEqual((await req('POST', '/api/assistant/customer', { body: ok, ip: '198.51.100.8' })).status, 429);
});

test('a spoofed X-Forwarded-For prefix does not reset the limit', async () => {
  // nginx APPENDS the real peer: a client sending "X-Forwarded-For: <random>"
  // arrives as "<random>, <real>". The real (rightmost untrusted) address counts.
  const real = '198.51.100.9';
  let last;
  for (let i = 0; i < 21; i++) {
    last = (await req('POST', '/api/assistant/customer', { body: ok, ip: `10.${i}.0.1, 192.0.2.${i}, ${real}` })).status;
  }
  assert.strictEqual(last, 429, `spoofed prefixes escaped the limit (21st got ${last})`);
});
