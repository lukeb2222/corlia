// Encrypts saved school passwords (AES-256-GCM). The key comes from
// CORLIA_SECRET, or a random key file created next to the data the first time.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

let key = null;
function getKey() {
  if (key) return key;
  if (process.env.CORLIA_SECRET) {
    key = crypto.createHash('sha256').update(process.env.CORLIA_SECRET).digest();
    return key;
  }
  const dir = process.env.CORLIA_DATA_DIR || path.resolve('data');
  const file = path.join(dir, 'secret.key');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(file)) {
    try { fs.writeFileSync(file, crypto.randomBytes(32).toString('hex'), { mode: 0o600, flag: 'wx' }); }
    catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  key = Buffer.from(fs.readFileSync(file, 'utf8').trim(), 'hex');
  if (key.length !== 32) throw new Error('secret.key is damaged');
  return key;
}

export function encrypt(text) {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', getKey(), iv);
  const body = Buffer.concat([c.update(String(text), 'utf8'), c.final()]);
  return ['v1', iv.toString('base64'), c.getAuthTag().toString('base64'), body.toString('base64')].join(':');
}

export function decrypt(blob) {
  const [v, iv, tag, body] = String(blob || '').split(':');
  if (v !== 'v1') throw new Error('Saved password can’t be read; sign in to Blackbaud again');
  const d = crypto.createDecipheriv('aes-256-gcm', getKey(), Buffer.from(iv, 'base64'));
  d.setAuthTag(Buffer.from(tag, 'base64'));
  return Buffer.concat([d.update(Buffer.from(body, 'base64')), d.final()]).toString('utf8');
}
