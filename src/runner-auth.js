// How the host runner proves who it is. With a runner key set (RUNNER_KEY), every runner request carries an
// HMAC of itself, so the key is never sent and a result can't be altered or replayed later. Shared by the
// server and scripts/runner.js.
import crypto from 'node:crypto';

export const SIGNATURE_WINDOW_MS = 5 * 60_000;

export function sign(key, { method, path, timestamp, body = '' }) {
  return crypto.createHmac('sha256', key).update([timestamp, method.toUpperCase(), path, body].join('\n')).digest('hex');
}

export function signedHeaders(key, { method, path, body = '' }, at = Date.now()) {
  if (!key) return { 'X-Role': 'runner' };
  const timestamp = String(at);
  return { 'X-Runner-Timestamp': timestamp, 'X-Runner-Signature': sign(key, { method, path, timestamp, body }) };
}

export function verifySignature(key, { method, path, timestamp, signature, body = '' }, at = Date.now()) {
  if (!timestamp || !signature || Math.abs(at - Number(timestamp)) > SIGNATURE_WINDOW_MS) return false;
  const want = Buffer.from(sign(key, { method, path, timestamp, body }), 'hex');
  const got = Buffer.from(String(signature), 'hex');
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}
