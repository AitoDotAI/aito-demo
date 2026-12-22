#!/usr/bin/env node
// Prebuild guard: refuse to build when a REACT_APP_* variable would put a secret
// into the PUBLIC JavaScript bundle. Runs automatically before `npm run build`
// (package.json "prebuild"), which is the command aito-demo-server's image uses.
//
// CRA inlines EVERY REACT_APP_* value it sees at build time into the bundle that
// every visitor downloads. It reads them from the process env and from these
// dotenv files (react-scripts config/env.js, NODE_ENV=production):
//   .env.production.local, .env.local, .env.production, .env
// so this checks the same places.
//
// Fails (exit 1) when a REACT_APP_* variable:
//   1. has a name that marks a secret (OPENAI, SECRET, PASSWORD, PRIVATE, TOKEN,
//      ANTHROPIC) and a non-empty value. REACT_APP_OPENAI_MODEL_API_KEY was the
//      real case (td-20261222120230855372). The key is now OPENAI_MODEL_API_KEY,
//      read only by server.js.
//   2. holds a key-shaped value (sk-..., 32 hex, or 40+ chars of key alphabet
//      with no URL punctuation) and its name is not on PUBLIC_BY_DESIGN.
//
// It prints the variable NAME, where it came from, the reason and the value's
// length. It NEVER prints the value or any part of it.
'use strict';

const fs = require('fs');
const path = require('path');

// Values that are meant to ship to the browser. Adding a name here publishes its
// value: give a reason, and never add a write-capable credential.
const PUBLIC_BY_DESIGN = new Set([
  // Amplitude browser keys are public by design.
  'REACT_APP_AMPLITUDE_KEY',
  // Allowlisted ONLY because it holds an Aito READ-ONLY key. A read/write
  // (admin) Aito key under this name would be a leak, and this list would not
  // catch it.
  'REACT_APP_AITO_API_KEY',
  'REACT_APP_SENTRY_DSN',
  'REACT_APP_ANALYTICS_ID',
]);

const SECRET_NAME = /^REACT_APP_[A-Z0-9_]*(OPENAI|SECRET|PASSWORD|PRIVATE|TOKEN|ANTHROPIC)/;

function keyShaped(v) {
  if (/^sk-[A-Za-z0-9_-]{20,}$/.test(v)) return true;
  if (/^[0-9a-fA-F]{32}$/.test(v)) return true;
  // Long run of key alphabet. ':' '.' and '/' are excluded on purpose, so URLs
  // and hostnames never match.
  if (/^[A-Za-z0-9_+=-]{40,}$/.test(v)) return true;
  return false;
}

// Minimal dotenv parsing: KEY=VALUE, optional `export `, quotes, # comments.
function parseDotenv(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const m = line.match(/^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!m) continue;
    let v = m[2];
    if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, '');
    out[m[1]] = v;
  }
  return out;
}

function sources(cwd) {
  const list = [['process env', process.env]];
  const base = '.env';
  for (const suffix of ['.production.local', '.local', '.production', '']) {
    const f = path.join(cwd, base + suffix);
    if (fs.existsSync(f)) list.push([base + suffix, parseDotenv(fs.readFileSync(f, 'utf8'))]);
  }
  return list;
}

function check(cwd = process.cwd()) {
  const problems = [];
  for (const [where, env] of sources(cwd)) {
    for (const [name, value] of Object.entries(env)) {
      if (!name.startsWith('REACT_APP_') || value == null) continue;
      // Trim: a trailing newline or space must not slip a key past keyShaped().
      const v = String(value).trim();
      if (v === '') continue;
      if (v.includes('$')) {
        // react-scripts runs dotenv-expand, so `REACT_APP_X=${SERVER_SECRET}`
        // inlines a server-only value that this check would never see.
        problems.push(`${name} (${where}): value contains a \${...} reference, which CRA expands at build time`);
      } else if (SECRET_NAME.test(name)) {
        problems.push(`${name} (${where}): name marks a secret, value set (len=${v.length})`);
      } else if (!PUBLIC_BY_DESIGN.has(name) && keyShaped(v)) {
        problems.push(`${name} (${where}): key-shaped value (len=${v.length})`);
      }
    }
  }
  return problems;
}

if (require.main === module) {
  const problems = check();
  if (problems.length) {
    console.error('check-react-env: REFUSING TO BUILD. CRA would inline these into the public bundle:');
    for (const p of problems) console.error('  - ' + p);
    console.error('Server-side secrets must not use the REACT_APP_ prefix (OpenAI: OPENAI_MODEL_*, read by server.js).');
    console.error('A value that is public by design goes on PUBLIC_BY_DESIGN in scripts/check-react-env.js, with a reason.');
    process.exit(1);
  }
  console.log('check-react-env: ok, no secret-shaped REACT_APP_* value in the build env');
}

module.exports = { check, keyShaped, parseDotenv };
