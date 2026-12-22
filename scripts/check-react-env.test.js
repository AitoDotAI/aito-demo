// Tests for scripts/check-react-env.js, the prebuild guard that keeps secrets
// out of the CRA bundle.
//
// WHY: CRA inlines every REACT_APP_* value into the PUBLIC JavaScript bundle at
// build time. The Azure OpenAI key used to be named REACT_APP_OPENAI_MODEL_API_KEY,
// and src/config.js read it client-side. Today the demos build never sets it
// (aito-demo-server passes it as a runtime env_secret), but one config move, or
// one local `npm run build` with a populated dotenv file, would have shipped the
// key to every visitor. td-20261222120230855372.
//
//   node --test scripts/check-react-env.test.js
//
// Every key-shaped value below is SYNTHETIC: built at runtime from repeated
// characters, never a real credential.
const { test } = require('node:test');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const GUARD = path.join(ROOT, 'scripts', 'check-react-env.js');

const FAKE_SK = 'sk-' + 'a'.repeat(40);
const FAKE_HEX32 = 'f'.repeat(32);
const FAKE_LONG = 'Ab1'.repeat(28); // 84 alnum chars, the newer Azure key shape

// Run the guard in an empty temp dir (no dotenv files unless a test writes
// them), with ONLY the given env plus PATH, so the developer's own shell
// cannot make a test pass or fail.
function runGuard(env, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'react-env-'));
  for (const [name, body] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), body);
  }
  const r = spawnSync(process.execPath, [GUARD], {
    cwd: dir,
    env: { PATH: process.env.PATH, ...env },
    encoding: 'utf8',
  });
  fs.rmSync(dir, { recursive: true, force: true });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

test('the guard exists', () => {
  assert.ok(fs.existsSync(GUARD), `missing ${path.relative(ROOT, GUARD)}`);
});

test('a clean build env passes', () => {
  const r = runGuard({ REACT_APP_USE_REP2: 'true', REACT_APP_AITO_ENV: 'v2' });
  assert.strictEqual(r.code, 0, r.out);
});

test('any value under a REACT_APP_*OPENAI* name fails (the old footgun)', () => {
  const r = runGuard({ REACT_APP_OPENAI_MODEL_API_KEY: 'not-even-key-shaped' });
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /REACT_APP_OPENAI_MODEL_API_KEY/);
});

test('an sk- key under an innocent REACT_APP_ name fails', () => {
  const r = runGuard({ REACT_APP_FEATURE_X: FAKE_SK });
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /REACT_APP_FEATURE_X/);
});

test('a 32-hex and an 84-char key under unlisted names fail', () => {
  for (const v of [FAKE_HEX32, FAKE_LONG]) {
    const r = runGuard({ REACT_APP_SOMETHING: v });
    assert.strictEqual(r.code, 1, r.out);
    assert.match(r.out, /REACT_APP_SOMETHING .*key-shaped/);
  }
});

test('public-by-design keys on the allowlist pass', () => {
  // Amplitude browser keys and the Aito READ key are meant to be in the bundle.
  const r = runGuard({ REACT_APP_AMPLITUDE_KEY: FAKE_HEX32, REACT_APP_AITO_API_KEY: FAKE_HEX32 });
  assert.strictEqual(r.code, 0, r.out);
});

test('a URL is not mistaken for a key', () => {
  const r = runGuard({ REACT_APP_AITO_URL: 'https://shared.aito.ai/db/' + 'x'.repeat(50) });
  assert.strictEqual(r.code, 0, r.out);
});

test('a key in a dotenv file CRA would load for a production build fails', () => {
  const r = runGuard({}, { ['.env' + '.production']: `REACT_APP_HELPER=${FAKE_SK}\n` });
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /REACT_APP_HELPER/);
});

test('the guard NEVER prints a value', () => {
  const r = runGuard(
    { REACT_APP_FEATURE_X: FAKE_SK, REACT_APP_SOMETHING: FAKE_HEX32 },
    { ['.env' + '.local']: `REACT_APP_HELPER="${FAKE_LONG}"\n` },
  );
  assert.strictEqual(r.code, 1, r.out);
  // Not vacuous: the guard must have run and named all three...
  for (const name of ['REACT_APP_FEATURE_X', 'REACT_APP_SOMETHING', 'REACT_APP_HELPER']) {
    assert.match(r.out, new RegExp(name), `guard did not name ${name}`);
  }
  // ...without printing any of the values.
  for (const v of [FAKE_SK, FAKE_HEX32, FAKE_LONG, 'a'.repeat(12), 'f'.repeat(12), 'Ab1Ab1Ab1']) {
    assert.ok(!r.out.includes(v), 'guard output contains (part of) a value');
  }
});

test('a ${VAR} reference in a REACT_APP_* value fails (CRA expands it from the env)', () => {
  // react-scripts runs dotenv-expand over the dotenv files, so this line would
  // inline the server-only key while the guard only saw "${...}".
  const r = runGuard(
    { OPENAI_MODEL_API_KEY: FAKE_SK },
    { ['.env' + '.production']: 'REACT_APP_CFG=${OPENAI_MODEL_API_KEY}\n' },
  );
  assert.strictEqual(r.code, 1, r.out);
  assert.match(r.out, /REACT_APP_CFG .*reference/);
  assert.ok(!r.out.includes(FAKE_SK));
});

test('surrounding whitespace does not hide a key-shaped value', () => {
  const r = runGuard({ REACT_APP_FEATURE_X: FAKE_SK + '\n' });
  assert.strictEqual(r.code, 1, r.out);
  const r2 = runGuard({ REACT_APP_FEATURE_X: '  ' + FAKE_HEX32 + ' ' });
  assert.strictEqual(r2.code, 1, r2.out);
});

test('the build script itself runs the guard (prebuild hooks can be skipped)', () => {
  // --ignore-scripts, `npx react-scripts build` and Yarn 2+ all skip "prebuild".
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.build || '', /^node scripts\/check-react-env\.js && /);
});

test('the docker build context excludes every dotenv file CRA would load', () => {
  // Dockerfile.backend does `COPY . .` then `npm run build`, so a local dotenv
  // file in the context gets inlined into the bundle AND copied into the image.
  const lines = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8')
    .split(/\r?\n/).map((l) => l.trim());
  const base = '.env';
  assert.ok(lines.includes(base), `.dockerignore must list ${base}`);
  assert.ok(lines.includes(base + '.*'), `.dockerignore must list ${base}.*`);
});

test('the client bundle source reads no REACT_APP_*OPENAI* variable', () => {
  const hits = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(js|jsx|ts|tsx)$/.test(e.name) &&
               /process\.env\.REACT_APP_[A-Z0-9_]*OPENAI/.test(fs.readFileSync(p, 'utf8'))) {
        hits.push(path.relative(ROOT, p));
      }
    }
  };
  walk(path.join(ROOT, 'src'));
  assert.deepStrictEqual(hits, []);
});

test('the server reads the key under a server-only name', () => {
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.match(src, /process\.env\.OPENAI_MODEL_API_KEY/);
});

test('the server never logs any part of the API key', () => {
  // server.js used to print apiKey.substring(0, 10) at every start, so the first
  // 10 characters of the real key sat in the container logs.
  const src = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
  assert.doesNotMatch(src, /apiKey\s*\.\s*(substring|substr|slice)\s*\(/);
  assert.doesNotMatch(src, /console\.\w+\([^)]*\$\{\s*AZURE_CONFIG\.apiKey\s*\}/);
});
