#!/usr/bin/env node
// Creates the Ed25519 key pair that signs update bundles. Run once, on your own machine:
//   node scripts/release-key.mjs <name>      -> <name>.key (private, keep it) and <name>.pub (public)
// The .pub goes into release-keys/ in the repo (and /etc/vme-migrator/release-keys/ on machines that already run).
import crypto from 'node:crypto';
import fs from 'node:fs';

const name = process.argv[2];
if (!name || !/^[a-z0-9][a-z0-9-]*$/.test(name)) {
  console.error('Usage: node scripts/release-key.mjs <name>   (lowercase letters, digits and -)');
  process.exit(2);
}
if (fs.existsSync(`${name}.key`)) {
  console.error(`${name}.key exists already; not overwriting it.`);
  process.exit(1);
}
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
fs.writeFileSync(`${name}.key`, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
fs.writeFileSync(`${name}.pub`, publicKey.export({ type: 'spki', format: 'pem' }));
console.log(`${name}.key  private key: keep it offline, never commit it or copy it to an appliance.`);
console.log(`${name}.pub  public key: add it to release-keys/ in the repo.`);
