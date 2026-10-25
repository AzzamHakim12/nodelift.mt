#!/usr/bin/env node
// Signs an update bundle in place:  node scripts/sign-update.mjs <file.nlu> <name>.key
// The signature covers manifest.json, which holds the payload's SHA-256.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const [file, keyFile] = process.argv.slice(2);
if (!file || !keyFile) {
  console.error('Usage: node scripts/sign-update.mjs <file.nlu> <private.key>');
  process.exit(2);
}
const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
if (key.asymmetricKeyType !== 'ed25519') throw new Error('The key is not an Ed25519 key.');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nlu-sign-'));
try {
  execFileSync('tar', ['-xf', file, '-C', tmp]);
  const dir = path.join(tmp, 'nodelift-update');
  const manifest = fs.readFileSync(path.join(dir, 'manifest.json'));
  const sha = crypto.createHash('sha256');
  sha.update(fs.readFileSync(path.join(dir, 'payload.tar.gz')));
  if (JSON.parse(manifest.toString()).payloadSha256 !== sha.digest('hex')) throw new Error('payload.tar.gz does not match manifest.json.');
  fs.writeFileSync(path.join(dir, 'manifest.sig'), crypto.sign(null, manifest, key).toString('base64') + '\n');
  // manifest first, so a reader finds it without scanning the payload.
  execFileSync('tar', ['-cf', `${file}.tmp`, '-C', tmp, 'nodelift-update/manifest.json', 'nodelift-update/manifest.sig', 'nodelift-update/payload.tar.gz']);
  fs.renameSync(`${file}.tmp`, file);
  const pub = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  console.log(`Signed ${file} (key fingerprint ${crypto.createHash('sha256').update(pub).digest('hex').slice(0, 16)}).`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
