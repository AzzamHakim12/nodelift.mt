import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';

/** Certificate for the web interface. Kept in the data folder next to the credential key. */
const dir = () => path.join(config.dataDir, 'tls');
const certFile = () => path.join(dir(), 'cert.pem');
const keyFile = () => path.join(dir(), 'key.pem');
// Present only for a certificate this server made itself.
const selfMarker = () => path.join(dir(), 'self-signed');

export interface CertInfo {
  subject: string;
  issuer: string;
  validFrom: string;
  validTo: string;
  fingerprint: string;
  names: string;
  selfSigned: boolean;
}

export function loadCert(): { cert: string; key: string } {
  if (!fs.existsSync(certFile()) || !fs.existsSync(keyFile())) makeSelfSigned();
  else if (fs.existsSync(selfMarker()) && !coversAddresses()) makeSelfSigned();
  return { cert: fs.readFileSync(certFile(), 'utf8'), key: fs.readFileSync(keyFile(), 'utf8') };
}

const currentIps = () => [...new Set(Object.values(os.networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i!.address))];

/** Whether our own certificate still names every address the worker has (the console can change the IP). */
function coversAddresses() {
  try {
    const san = new crypto.X509Certificate(fs.readFileSync(certFile())).subjectAltName ?? '';
    return currentIps().every((ip) => san.includes(`IP Address:${ip}`));
  } catch { return false; }
}

/** A self-signed certificate (ECDSA P-256, 10 years) for the host name and every current IPv4 address. */
export function makeSelfSigned() {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  const host = os.hostname().replace(/[^A-Za-z0-9.-]/g, '') || 'nodelift';
  const san = [`DNS:${host}`, 'DNS:nodelift', 'DNS:localhost', 'IP:127.0.0.1', ...currentIps().map((ip) => `IP:${ip}`)].join(',');
  const tmpKey = `${keyFile()}.new`;
  const tmpCert = `${certFile()}.new`;
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes',
    '-keyout', tmpKey, '-out', tmpCert, '-days', '3650', '-subj', `/CN=${host}/O=Nodelift Migration Tools`, '-addext', `subjectAltName=${san}`],
  { stdio: 'pipe', timeout: 30_000 });
  fs.chmodSync(tmpKey, 0o600);
  fs.renameSync(tmpKey, keyFile());
  fs.renameSync(tmpCert, certFile());
  fs.writeFileSync(selfMarker(), '');
}

/** Checks a PEM certificate (with its chain, if given) and key, and keeps them. Throws a message for the user. */
export function setOwnCert(certPem: string, keyPem: string): CertInfo {
  let x: crypto.X509Certificate;
  let key: crypto.KeyObject;
  try { x = new crypto.X509Certificate(certPem); } catch { throw new Error('The certificate is not a PEM certificate (-----BEGIN CERTIFICATE-----).'); }
  try { key = crypto.createPrivateKey(keyPem); } catch { throw new Error('The key is not an unencrypted PEM private key. Remove a passphrase first (openssl pkey -in key.pem -out plain.pem).'); }
  if (!x.checkPrivateKey(key)) throw new Error('The key does not belong to this certificate.');
  if (new Date(x.validTo).getTime() < Date.now()) throw new Error(`The certificate expired on ${x.validTo}.`);
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${keyFile()}.new`, keyPem.trim() + '\n', { mode: 0o600 });
  fs.writeFileSync(`${certFile()}.new`, certPem.trim() + '\n');
  fs.renameSync(`${keyFile()}.new`, keyFile());
  fs.renameSync(`${certFile()}.new`, certFile());
  fs.rmSync(selfMarker(), { force: true });
  return certInfo()!;
}

export function certInfo(): CertInfo | null {
  if (!fs.existsSync(certFile())) return null;
  const x = new crypto.X509Certificate(fs.readFileSync(certFile()));
  return {
    subject: x.subject.replace(/\n/g, ', '),
    issuer: x.issuer.replace(/\n/g, ', '),
    validFrom: new Date(x.validFrom).toISOString(),
    validTo: new Date(x.validTo).toISOString(),
    fingerprint: x.fingerprint256,
    names: (x.subjectAltName ?? '').replace(/IP Address:/g, '').replace(/DNS:/g, ''),
    selfSigned: fs.existsSync(selfMarker()),
  };
}

/** How the web interface listens, for the appliance console and install.sh. */
export function writeListenState(s: { https: boolean; httpsPort?: number; httpPort: number; reason?: string }) {
  try { fs.writeFileSync(path.join(config.dataDir, 'listen.json'), JSON.stringify(s)); } catch { /* the console falls back to the env file */ }
}
