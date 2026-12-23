// 0.9.10 security: the vSphere reply parser after the library upgrade, headers, error replies, the login limit, and
// HTTPS with its redirects, own certificate and fallback.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { parseXml } = await import('../dist/vim.js');

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const lanIp = Object.values(os.networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;

/** One request without certificate checks; resolves with status, headers, body and the server certificate. */
function req(url, { method = 'GET', body, headers = {} } = {}) {
  const u = new URL(url);
  const mod = u.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const r = mod.request(u, { method, headers: { 'content-type': 'application/json', ...headers }, rejectUnauthorized: false, agent: false }, (res) => {
      let data = '';
      res.on('data', (d) => (data += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data, cert: res.socket.getPeerCertificate?.() }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(typeof body === 'string' ? body : JSON.stringify(body));
    r.end();
  });
}

async function startServer(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sec-'));
  const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  p.stdout.on('data', (d) => (log += d)); p.stderr.on('data', (d) => (log += d));
  for (let i = 0; i < 80 && !/Nodelift Migration Tools .* on https?:/.test(log); i++) await sleep(250);
  await sleep(300);
  return { p, dataDir, log: () => log };
}

test('the vSphere reply parser (fast-xml-parser 5) reads names, entities, arrays and faults as before', () => {
  const doc = parseXml(fs.readFileSync(path.resolve(import.meta.dirname, 'vim-retrieve-sample.xml'), 'utf8'));
  const objs = doc['soapenv:Envelope']['soapenv:Body'].RetrievePropertiesExResponse.returnval.objects;
  assert.equal(objs.length, 2);
  assert.deepEqual(objs[0].obj, { '#text': 'vm-101', '@type': 'VirtualMachine' });
  assert.equal(objs[0].propSet[0].val['#text'], 'MIR & APP01 <test>');
  const devs = objs[0].propSet[1].val.VirtualDevice;
  assert.equal(devs.length, 2);
  assert.equal(devs[0]['@xsi:type'], 'VirtualDisk');
  assert.equal(devs[0].capacityInKB, '16777216');
  assert.equal(devs[0].backing.fileName, '[datastoreDL380] FM-TestSUSE/FM-TestSUSE.vmdk');
  assert.equal(objs[1].missingSet[0].fault.fault['@xsi:type'], 'NoPermission');
});

test('headers, malformed requests and the login limit', { timeout: 60_000 }, async () => {
  const port = await freePort();
  const s = await startServer({ VMM_PORT: String(port), VMM_ADMIN_PASSWORD: 'right-password' });
  const base = `http://127.0.0.1:${port}`;
  try {
    const r = await req(`${base}/api/session`);
    assert.equal(r.status, 200);
    assert.match(r.headers['content-security-policy'], /frame-ancestors 'none'/);
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['x-powered-by'], undefined);

    const bad = await req(`${base}/api/login`, { method: 'POST', body: '{"password": ' });
    assert.equal(bad.status, 400);
    assert.deepEqual(JSON.parse(bad.body), { error: 'The request could not be read.' });
    assert.doesNotMatch(bad.body, /node_modules|at /);

    for (let i = 1; i <= 5; i++) assert.equal((await req(`${base}/api/login`, { method: 'POST', body: { password: `wrong-${i}` } })).status, 401);
    const locked = await req(`${base}/api/login`, { method: 'POST', body: { password: 'right-password' } });
    assert.equal(locked.status, 429, 'the right password must wait after five wrong ones');
    assert.match(JSON.parse(locked.body).error, /Too many wrong passwords from this address/);
    assert.match(s.log(), /\[login\] wrong password from 127\.0\.0\.1 \(5 of 5\)/);
  } finally { s.p.kill(); }
});

test('HTTPS: app on the HTTPS port, 127.0.0.1 served on HTTP, others redirected, own certificate, Secure cookie', { timeout: 60_000 }, async () => {
  const [port, sport] = [await freePort(), await freePort()];
  const s = await startServer({ VMM_TLS: '1', VMM_PORT: String(port), VMM_HTTPS_PORT: String(sport), VMM_HTTP_REDIRECT_PORT: '0', VMM_ADMIN_PASSWORD: 'pw' });
  try {
    const r = await req(`https://127.0.0.1:${sport}/api/session`);
    assert.equal(r.status, 200, s.log());
    assert.equal(JSON.parse(r.body).authenticated, false);
    assert.equal(r.headers['strict-transport-security'], undefined, 'no HSTS: HTTPS can be turned off again (0.9.11)');
    assert.ok(r.cert.subjectaltname.includes('IP Address:127.0.0.1'));

    assert.equal((await req(`http://127.0.0.1:${port}/api/session`)).status, 200, '127.0.0.1 keeps plain HTTP for install.sh');
    if (lanIp) {
      const red = await req(`http://${lanIp}:${port}/jobs?x=1`, { headers: { host: `${lanIp}:${port}` } });
      assert.equal(red.status, 301);
      assert.equal(red.headers.location, `https://${lanIp}:${sport}/jobs?x=1`);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(s.dataDir, 'listen.json'), 'utf8')), { https: true, httpsPort: sport, httpPort: port });

    const login = await req(`https://127.0.0.1:${sport}/api/login`, { method: 'POST', body: { password: 'pw' } });
    assert.equal(login.status, 200);
    const cookie = login.headers['set-cookie'][0];
    assert.match(cookie, /^__Host-vmm_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/; Secure/, 'own cookie name on HTTPS (0.9.11)');
    const auth = { cookie: cookie.split(';')[0] };

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-cert-'));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${tmp}/k.pem`, '-out', `${tmp}/c.pem`,
      '-days', '30', '-subj', '/CN=nodelift.lab.local', '-addext', 'subjectAltName=DNS:nodelift.lab.local'], { stdio: 'ignore' });
    execFileSync('openssl', ['genpkey', '-algorithm', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-out', `${tmp}/other.pem`], { stdio: 'ignore' });
    const cert = fs.readFileSync(`${tmp}/c.pem`, 'utf8');
    const noPw = await req(`https://127.0.0.1:${sport}/api/system/tls`, { method: 'POST', headers: auth, body: { cert, key: fs.readFileSync(`${tmp}/k.pem`, 'utf8') } });
    assert.equal(JSON.parse(noPw.body).error, 'Wrong password.', 'the admin password is asked again (0.9.12)');
    const wrong = await req(`https://127.0.0.1:${sport}/api/system/tls`, { method: 'POST', headers: auth, body: { cert, key: fs.readFileSync(`${tmp}/other.pem`, 'utf8'), password: 'pw' } });
    assert.equal(wrong.status, 400);
    assert.equal(JSON.parse(wrong.body).error, 'The key does not belong to this certificate.');
    const ok = await req(`https://127.0.0.1:${sport}/api/system/tls`, { method: 'POST', headers: auth, body: { cert, key: fs.readFileSync(`${tmp}/k.pem`, 'utf8'), password: 'pw' } });
    assert.equal(ok.status, 200, ok.body);
    assert.equal(JSON.parse(ok.body).selfSigned, false);
    const after = await req(`https://127.0.0.1:${sport}/api/session`);
    assert.equal(after.cert.subject.CN, 'nodelift.lab.local', 'new connections use the installed certificate without a restart');
  } finally { s.p.kill(); }
});

test('HTTPS port taken: the web interface stays reachable on plain HTTP', { timeout: 30_000 }, async () => {
  const [port, sport] = [await freePort(), await freePort()];
  const blocker = net.createServer().listen(sport, '0.0.0.0');
  await new Promise((r) => blocker.once('listening', r));
  const s = await startServer({ VMM_TLS: '1', VMM_PORT: String(port), VMM_HTTPS_PORT: String(sport), VMM_HTTP_REDIRECT_PORT: '0' });
  try {
    assert.match(s.log(), /HTTPS port \d+ is not available \(EADDRINUSE\)\. Serving the web interface on plain HTTP port/);
    const host = lanIp ?? '127.0.0.1';
    assert.equal((await req(`http://${host}:${port}/api/session`)).status, 200);
    const st = JSON.parse(fs.readFileSync(path.join(s.dataDir, 'listen.json'), 'utf8'));
    assert.equal(st.https, false);
    assert.match(st.reason, /HTTPS port \d+ is not available \(EADDRINUSE\)/, 'the System page shows why (0.9.11)');
  } finally { s.p.kill(); blocker.close(); }
});

test('self-signed certificates are pinned: a changed one is refused until trusted', { timeout: 30_000 }, async () => {
  const { request, verifyPin, uploadFile, changedCerts, trustNewCert } = await import('../dist/http.js');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-pin-'));
  const mk = (n) => {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${tmp}/${n}.key`, '-out', `${tmp}/${n}.pem`,
      '-days', '30', '-subj', `/CN=esxi-${n}`], { stdio: 'ignore' });
    return { key: fs.readFileSync(`${tmp}/${n}.key`), cert: fs.readFileSync(`${tmp}/${n}.pem`) };
  };
  const a = mk('a'), b = mk('b');
  let seen = 0;
  const srv = https.createServer(a, (_q, r) => { seen++; r.setHeader('connection', 'close'); r.end('ok'); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `https://127.0.0.1:${srv.address().port}/folder`;
  const file = path.join(tmp, 'up.bin'); fs.writeFileSync(file, 'x'.repeat(1000));
  const up = () => uploadFile(url, file, { method: 'PUT', headers: {}, allowSelfSigned: true, signal: AbortSignal.timeout(10_000), onProgress: () => {} });
  try {
    assert.equal(await (await request(url, { allowSelfSigned: true })).text(), 'ok', 'first contact pins the certificate');
    // Lab 2026-11-29: the second connection resumed the TLS session, which carries no certificate ("sent no certificate").
    for (let i = 0; i < 3; i++) assert.equal(await (await request(url, { allowSelfSigned: true })).text(), 'ok', `connection ${i + 2} to the same host`);
    await verifyPin(url);
    await up();
    srv.setSecureContext(b);
    await assert.rejects(request(url, { allowSelfSigned: true }), /the certificate of 127\.0\.0\.1 changed since Nodelift first connected/);
    await assert.rejects(verifyPin(url), /certificate of 127\.0\.0\.1 changed/);
    const before = seen;
    await assert.rejects(up(), /certificate of 127\.0\.0\.1 changed/);
    assert.equal(seen, before, 'no request (token, body) may reach a host whose certificate changed');
    assert.equal(changedCerts().length, 1);
    trustNewCert('127.0.0.1');
    assert.equal(changedCerts().length, 0);
    assert.equal(await (await request(url, { allowSelfSigned: true })).text(), 'ok', 'after trusting, the new certificate is pinned');
    srv.setSecureContext(a);
    await assert.rejects(request(url, { allowSelfSigned: true }), /changed/, 'the old one is now the stranger');
  } finally { srv.close(); }
});
