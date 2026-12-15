'use strict';

/* Passwordless login-code lifecycle, against a throwaway database.
   DATA_DIR must be set before requiring db/auth (the connection is a
   lazily-opened singleton keyed off the environment). */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const assert = require('node:assert/strict');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mycash-codes-test-'));

const { getDb } = require('../src/db');
const auth = require('../src/auth');
const mailer = require('../src/mailer');

const db = () => getDb();

function backdateCodes(email, ms) {
  const rows = db().prepare('SELECT id, created_at FROM login_codes WHERE email = ?').all(email);
  for (const r of rows) {
    db()
      .prepare('UPDATE login_codes SET created_at = ? WHERE id = ?')
      .run(new Date(Date.parse(r.created_at) - ms).toISOString(), r.id);
  }
}

function wrongCodeFor(code) {
  return code === '000000' ? '000001' : '000000';
}

test('lifecycle: hash-only storage, verify creates a trialing account, code is single-use', () => {
  const email = 'first@example.com';
  const { issued, code } = auth.requestLoginCode(email);
  assert.equal(issued, true);
  assert.match(code, /^\d{6}$/);

  // Only the HMAC hash is stored — never the code itself.
  const row = db().prepare('SELECT * FROM login_codes WHERE email = ?').get(email);
  assert.equal(row.code_hash, auth.hashLoginCode(email, code));
  assert.notEqual(row.code_hash, code);
  assert.equal(row.attempts, 0);
  assert.equal(row.used_at, null);
  assert.ok(Date.parse(row.expires_at) - Date.parse(row.created_at) === auth.LOGIN_CODE_TTL_MS);

  // Malformed codes are refused without touching the real one.
  assert.equal(auth.verifyLoginCode(email, '12345'), null);
  assert.equal(auth.verifyLoginCode(email, 'abcdef'), null);

  const result = auth.verifyLoginCode(email, code);
  assert.equal(result.created, true);
  assert.equal(result.user.email, email);
  assert.equal(result.user.subscription_status, 'trialing');
  assert.ok(result.user.trial_ends_at);
  assert.equal(result.user.password_hash, null, 'passwordless accounts have no password hash');

  // Single-use: the same code can never sign in again.
  assert.equal(auth.verifyLoginCode(email, code), null);
});

test('second sign-in for the same email returns the same account', () => {
  const email = 'regular@example.com';
  const first = auth.requestLoginCode(email);
  const r1 = auth.verifyLoginCode(email, first.code);
  assert.equal(r1.created, true);

  backdateCodes(email, auth.LOGIN_CODE_COOLDOWN_MS + 1000);
  const second = auth.requestLoginCode(email);
  assert.equal(second.issued, true);
  const r2 = auth.verifyLoginCode(email, second.code);
  assert.equal(r2.created, false);
  assert.equal(r2.user.id, r1.user.id);
});

test('attempt cap: five wrong tries kill the code, even for the right code after', () => {
  const email = 'guesser@example.com';
  const { code } = auth.requestLoginCode(email);
  const wrong = wrongCodeFor(code);
  for (let i = 0; i < auth.LOGIN_CODE_MAX_ATTEMPTS; i++) {
    assert.equal(auth.verifyLoginCode(email, wrong), null);
  }
  const row = db().prepare('SELECT attempts FROM login_codes WHERE email = ?').get(email);
  assert.equal(row.attempts, auth.LOGIN_CODE_MAX_ATTEMPTS);
  assert.equal(auth.verifyLoginCode(email, code), null, 'code must be dead after the attempt cap');
});

test('expiry: a code past its 10 minutes is refused', () => {
  const email = 'slow@example.com';
  const { code } = auth.requestLoginCode(email);
  db()
    .prepare('UPDATE login_codes SET expires_at = ? WHERE email = ?')
    .run(new Date(Date.now() - 1000).toISOString(), email);
  assert.equal(auth.verifyLoginCode(email, code), null);
});

test('cooldown: an immediate re-request is refused and the live code keeps working', () => {
  const email = 'eager@example.com';
  const first = auth.requestLoginCode(email);
  assert.equal(first.issued, true);
  const again = auth.requestLoginCode(email);
  assert.deepEqual(again, { issued: false, reason: 'cooldown' });
  const result = auth.verifyLoginCode(email, first.code);
  assert.ok(result && result.user.email === email, 'the first code must still be valid');
});

test('supersede: after the cooldown, a new code kills the previous unused one', () => {
  const email = 'fickle@example.com';
  const first = auth.requestLoginCode(email);
  backdateCodes(email, auth.LOGIN_CODE_COOLDOWN_MS + 1000);
  let next = auth.requestLoginCode(email);
  assert.equal(next.issued, true);
  // Astronomically unlikely, but never let a random collision flake the test.
  for (let i = 0; next.code === first.code && i < 3; i++) {
    backdateCodes(email, auth.LOGIN_CODE_COOLDOWN_MS + 1000);
    next = auth.requestLoginCode(email);
  }
  assert.notEqual(next.code, first.code);
  assert.equal(auth.verifyLoginCode(email, first.code), null, 'old code must be superseded');
  const result = auth.verifyLoginCode(email, next.code);
  assert.ok(result && result.user.email === email);
});

test('hourly cap: five codes within an hour, then requests are refused', () => {
  const email = 'flood@example.com';
  const twoMinAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
  const future = new Date(Date.now() + 60 * 1000).toISOString();
  const insert = db().prepare(
    'INSERT INTO login_codes (email, code_hash, created_at, expires_at, used_at) VALUES (?, ?, ?, ?, ?)'
  );
  for (let i = 0; i < auth.LOGIN_CODE_MAX_PER_HOUR; i++) {
    insert.run(email, 'deadbeef', twoMinAgo, future, twoMinAgo);
  }
  assert.deepEqual(auth.requestLoginCode(email), { issued: false, reason: 'hourly_cap' });
});

test('mailer: the injected transport captures the code email without network', async () => {
  let captured = null;
  mailer.setTransport(async (message) => {
    captured = message;
    return { delivered: true };
  });
  try {
    const result = await mailer.sendLoginCodeEmail('someone@example.com', '424242');
    assert.deepEqual(result, { delivered: true });
    assert.equal(captured.to, 'someone@example.com');
    assert.equal(captured.code, '424242');
    assert.match(captured.text, /424242/);
    assert.match(captured.subject, /sign-in code/i);
  } finally {
    mailer.setTransport(null);
  }
});
