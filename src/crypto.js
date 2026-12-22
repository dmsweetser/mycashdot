'use strict';

const crypto = require('node:crypto');

/**
 * AES-256-GCM encryption for Plaid access tokens at rest.
 * Key comes from TOKEN_ENCRYPTION_KEY (32 bytes, base64) in the environment.
 * Stored format: base64(iv) : base64(authTag) : base64(ciphertext)
 */

function encryptionKey() {
  const raw = process.env.TOKEN_ENCRYPTION_KEY;
  if (!raw) return null;
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new Error('TOKEN_ENCRYPTION_KEY must decode to exactly 32 bytes');
  }
  return key;
}

function encryptSecret(plaintext) {
  const key = encryptionKey();
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is not configured');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':');
}

function decryptSecret(stored) {
  const key = encryptionKey();
  if (!key) throw new Error('TOKEN_ENCRYPTION_KEY is not configured');
  const [ivB64, tagB64, dataB64] = String(stored).split(':');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

/** Hash a session token for storage; the raw token is never persisted. */
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

/** A random hex token (session ids, CSRF tokens). Callers store
 *  only its hash (see hashToken) and hand the raw value to the
 *  client exactly once. */
function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

module.exports = { encryptSecret, decryptSecret, hashToken, randomToken, encryptionKey };
