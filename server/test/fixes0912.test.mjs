// 0.9.12: lab findings of 2026-12-01 (.NET 4.5.1 and the agent MSI, root over SSH), the review findings left from
// 0.9.10 (password for certificate actions, nbdkit pin, login limit, Origin, agent script TLS), the settings file and
// the precheck by address.
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { agentScript, netFxName, oldNetFx } = await import('../dist/agent.js');
const { authHint } = await import('../dist/ssh.js');
const { crossOrigin, limitKey } = await import('../dist/guard.js');
const { sealSettings, openSettings } = await import('../dist/settingsfile.js');
const { pinnedProxy, managerKeys, trustNewCert } = await import('../dist/http.js');

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('.NET release names, and which ones get the 1603 warning', () => {
  assert.equal(netFxName('378675'), '.NET Framework 4.5.1', 'Server 2012 R2 in the lab');
  assert.equal(netFxName('528049'), '.NET Framework 4.8');
  assert.equal(netFxName('394802'), '.NET Framework 4.6.2');
  assert.equal(netFxName('0'), 'no .NET Framework 4');
  assert.equal(netFxName(undefined), 'no .NET Framework 4');
  assert.equal(oldNetFx('378675'), true);
  assert.equal(oldNetFx('379893'), true);
  assert.equal(oldNetFx('393295'), false);
  assert.equal(oldNetFx(undefined), true);
});

test('a refused root login points to a sudo account', () => {
  assert.match(authHint('root'), /PermitRootLogin prohibit-password/);
  assert.match(authHint('root'), /account with sudo/);
  assert.doesNotMatch(authHint('ubuntu'), /PermitRootLogin/);
});

test('login limit key: IPv4 as is, IPv6 by its /64', () => {
  assert.equal(limitKey('10.12.130.5'), '10.12.130.5');
  assert.equal(limitKey('2001:db8:1:2:aaaa::1'), '2001:db8:1:2::/64');
  assert.equal(limitKey('2001:db8:1:2:ffff:ffff:ffff:ffff'), '2001:db8:1:2::/64', 'every address of the /64 counts together');
  assert.equal(limitKey('2001:db8::1'), '2001:db8:0:0::/64');
  assert.equal(limitKey('::1'), '0:0:0:0::/64');
  assert.equal(limitKey('fe80::1%eth0'), 'fe80:0:0:0::/64');
});

test('Origin check: same host passes, another origin or site does not, no Origin passes', () => {
  assert.equal(crossOrigin({ origin: 'https://10.12.130.251', host: '10.12.130.251' }), null);
  assert.equal(crossOrigin({ origin: 'https://10.12.130.251:8443', host: '10.12.130.251:8443' }), null);
  assert.equal(crossOrigin({ host: '10.12.130.251' }), null, 'curl and install.sh send no Origin');
  assert.equal(crossOrigin({ 'sec-fetch-site': 'same-origin', origin: 'https://a', host: 'a' }), null);
  assert.match(crossOrigin({ origin: 'https://10.12.130.251:9000', host: '10.12.130.251' }), /not this server/, 'another port is another origin');
  assert.match(crossOrigin({ origin: 'https://evil.example', host: '10.12.130.251' }), /not this server/);
  assert.match(crossOrigin({ origin: 'null', host: 'a' }), /not a URL|not this server/);
  assert.match(crossOrigin({ 'sec-fetch-site': 'same-site', host: 'a' }), /same-site/);
});

const sample = () => ({
  format: 'nodelift-settings', version: 1, exported: '2026-12-02T00:00:00.000Z', from: { version: 'test', host: 'w1' },
  data: {
    sources: [{ id: 'vc', kind: 'vcenter', host: 'vcenter.lab.local', username: 'administrator@vsphere.local', password: 'vc-secret', allowSelfSigned: true }],
    vme: { url: 'https://10.12.135.107', authMode: 'token', token: 'vme-token', allowSelfSigned: true },
    guestAccounts: [{ id: 'g1', name: 'Ubuntu', os: 'linux', username: 'ubuntu', password: 'guest-secret' }],
    hvmHosts: [{ id: 'h1', host: '10.12.135.11', port: 22, username: 'root', password: 'hvm-secret' }],
    tlsPins: { 'vcenter.lab.local:443': Array(32).fill('AB').join(':') },
    knownHosts: { '10.12.135.11:22': { fingerprint: 'SHA256:abc', firstSeen: '2026-12-01T00:00:00Z' } },
    engine: {}, datastoreAccess: [], tempDiskDatastore: null, lastTarget: null, lastOptions: null,
  },
});

test('settings file: sealed with a password, no secret readable inside, wrong password and changes refused', () => {
  const sealed = sealSettings(sample(), 'file-password-1');
  for (const secret of ['vc-secret', 'vme-token', 'guest-secret', 'hvm-secret', 'vcenter.lab.local']) assert.ok(!sealed.includes(secret), `${secret} is readable in the file`);
  assert.deepEqual(openSettings(sealed, 'file-password-1'), sample());
  assert.throws(() => openSettings(sealed, 'file-password-2'), /Wrong file password/);
  const env = JSON.parse(sealed);
  env.data = Buffer.from(Buffer.from(env.data, 'base64').map((b, i) => (i === 5 ? b ^ 1 : b))).toString('base64');
  assert.throws(() => openSettings(JSON.stringify(env), 'file-password-1'), /Wrong file password, or the file was changed/);
  const costly = JSON.parse(sealed); costly.kdf.N = 1 << 22;
  assert.throws(() => openSettings(JSON.stringify(costly), 'file-password-1'), /unexpected key settings/, 'a crafted file cannot ask for a huge scrypt cost');
  assert.throws(() => sealSettings(sample(), 'short'), /at least 10/);
  assert.throws(() => openSettings('{"hello":1}', 'x'), /not a Nodelift settings file/);
  const bad = sample(); bad.data.hvmHosts[0].host = 'x; rm -rf /';
  assert.throws(() => openSettings(sealSettings(bad, 'file-password-1'), 'file-password-1'), /invalid HVM host/);
  const mount = sample(); mount.data.datastoreAccess = [{ datastore: 'DS1', mode: 'mount', mountPath: '/etc/cron.d' }];
  assert.throws(() => openSettings(sealSettings(mount, 'file-password-1'), 'file-password-1'), /datastore read setting/);
});

test('agent scripts carry the Manager keys; empty keys keep the old behaviour; bad keys are refused', () => {
  const keys = { sha1: 'A1'.repeat(20), spkiSha256: Buffer.alloc(32, 9).toString('base64') };
  const w = agentScript('windows', 'https://m.local', 'key', keys).body;
  assert.ok(w.includes(`$Sha1 = '${keys.sha1}'`));
  assert.ok(agentScript('windows', 'https://m.local', 'key', null).body.includes("$Sha1 = ''"));
  const l = agentScript('linux', 'https://m.local', 'key', keys).body;
  assert.ok(l.includes(`P='sha256//${keys.spkiSha256}'`));
  assert.ok(!/curl -kfsS --retry 2 -o "\$T" "\$U"; rc=\$?\nelif/.test(l), 'curl without the pin only as a fallback');
  assert.ok(agentScript('linux', 'https://m.local', 'key', null).body.includes("P=''"));
  assert.throws(() => agentScript('linux', 'https://m.local', 'key', { sha1: "'; x", spkiSha256: 'y' }), /Bad Manager certificate keys/);
  for (const body of [l, agentScript('linux', 'https://m.local', 'key', null).body]) {
    const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'nl-sh-')), 'a.sh');
    fs.writeFileSync(f, body);
    assert.equal(spawnSync('bash', ['-n', f]).status, 0, 'the Linux agent script does not parse');
  }
});

function selfSigned(cn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-pin-'));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-keyout', `${tmp}/k.pem`, '-out', `${tmp}/c.pem`,
    '-days', '2', '-subj', `/CN=${cn}`], { stdio: 'ignore' });
  return { key: fs.readFileSync(`${tmp}/k.pem`), cert: fs.readFileSync(`${tmp}/c.pem`) };
}

test('nbdkit proxy: ranges and redirects pass through the pinned connection, a changed certificate stops it', { timeout: 30_000 }, async () => {
  const port = await freePort();
  const data = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251));
  const seen = [];
  const handler = (req, res) => {
    seen.push({ url: req.url, auth: req.headers.authorization, host: req.headers.host });
    if (req.url === '/old') { res.writeHead(302, { location: `https://127.0.0.1:${port}/folder/disk-flat.vmdk?dsName=DS1` }); return res.end(); }
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? '');
    if (!m) { res.writeHead(200, { 'content-length': data.length, 'accept-ranges': 'bytes' }); return res.end(req.method === 'HEAD' ? undefined : data); }
    const part = data.subarray(+m[1], +m[2] + 1);
    res.writeHead(206, { 'content-range': `bytes ${m[1]}-${m[2]}/${data.length}`, 'content-length': part.length });
    res.end(part);
  };
  let srv = https.createServer(selfSigned('esxi-a'), handler);
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  const url = `https://127.0.0.1:${port}/folder/disk-flat.vmdk?dsName=DS1`;
  const proxy = await pinnedProxy(url);
  try {
    const local = proxy.url(url);
    assert.match(local, /^http:\/\/127\.0\.0\.1:\d+\/folder\/disk-flat\.vmdk\?dsName=DS1$/);
    const get = (u, headers = {}) => new Promise((resolve, reject) => {
      http.get(u, { headers }, (res) => { const c = []; res.on('data', (d) => c.push(d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(c) })); }).on('error', reject);
    });
    const r = await get(local, { range: 'bytes=1000-1999', authorization: 'Basic dTpw' });
    assert.equal(r.status, 206);
    assert.deepEqual(r.body, data.subarray(1000, 2000));
    assert.equal(seen.at(-1).auth, 'Basic dTpw', 'the password reaches the host only through the pinned connection');
    assert.equal(seen.at(-1).host, `127.0.0.1:${port}`);
    const red = await get(local.replace(/\/folder.*/, '/old'), { range: 'bytes=0-99', authorization: 'Basic dTpw' });
    assert.equal(red.status, 206, 'the proxy follows the redirect itself, through the pinned connector');
    assert.deepEqual(red.body, data.subarray(0, 100));
    assert.equal(seen.at(-1).url, '/folder/disk-flat.vmdk?dsName=DS1');
    assert.throws(() => proxy.url('https://other.host/x'), /is not on/);

    // The host now presents another certificate: new connections are refused before anything is sent.
    await new Promise((r) => { srv.closeAllConnections(); srv.close(r); });
    srv = https.createServer(selfSigned('esxi-b'), handler);
    await new Promise((r) => srv.listen(port, '127.0.0.1', r));
    const before = seen.length;
    const bad = await get(local, { range: 'bytes=0-9', authorization: 'Basic dTpw', connection: 'close' });
    assert.equal(bad.status, 502);
    assert.match(bad.body.toString(), /certificate of 127\.0\.0\.1 changed/);
    assert.equal(seen.length, before, 'nothing reached the host with the changed certificate');
  } finally {
    await proxy.close();
    srv.closeAllConnections(); srv.close();
    trustNewCert('127.0.0.1');
  }
});

test('Manager keys: SHA-1 and public key hash of the pinned certificate; none for an unreachable Manager', { timeout: 30_000 }, async () => {
  const port = await freePort();
  const pair = selfSigned('vme-manager');
  const srv = https.createServer(pair, (_q, s) => s.end('ok'));
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  try {
    const k = await managerKeys(`https://127.0.0.1:${port}`, true);
    const sha1 = execFileSync('openssl', ['x509', '-noout', '-fingerprint', '-sha1'], { input: pair.cert }).toString().split('=')[1].trim().replace(/:/g, '');
    assert.equal(k.sha1, sha1);
    const spki = execFileSync('bash', ['-c', 'openssl x509 -noout -pubkey | openssl pkey -pubin -outform der | openssl dgst -sha256 -binary | base64'], { input: pair.cert }).toString().trim();
    assert.equal(k.spkiSha256, spki, 'the same value curl --pinnedpubkey expects');
    assert.equal(await managerKeys(`https://127.0.0.1:${port}`, false), null, 'a self-signed Manager without "allow self-signed" gives no keys');
    assert.equal(await managerKeys(`https://127.0.0.1:${await freePort()}`, true), null);
  } finally { srv.close(); trustNewCert('127.0.0.1'); }
});

async function startServer(env) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-0912-'));
  const port = await freePort();
  const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port), VMM_ADMIN_PASSWORD: 'admin-pw', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  p.stdout.on('data', (d) => (log += d)); p.stderr.on('data', (d) => (log += d));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(250); } }
  const login = await fetch(`${base}/api/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: 'admin-pw' }) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (method, p2, body, headers = {}) => {
    const r = await fetch(`${base}${p2}`, { method, headers: { 'content-type': 'application/json', cookie, ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await r.text();
    let json; try { json = JSON.parse(text); } catch { json = undefined; }
    return { status: r.status, text, json, headers: r.headers };
  };
  return { p, base, call, log: () => log };
}

test('server: password for certificate trust, Origin refused, settings export and import between two workers', { timeout: 120_000 }, async () => {
  const a = await startServer();
  const b = await startServer();
  try {
    assert.equal((await a.call('POST', '/api/tls/trust', { host: 'vc.lab' })).json.error, 'Wrong password.');
    assert.equal((await a.call('POST', '/api/tls/trust', { host: 'vc.lab', password: 'admin-pw' })).status, 200);

    const evil = await a.call('PUT', '/api/guest-accounts/new', { name: 'x', os: 'linux', username: 'u', password: 'p' }, { origin: 'http://evil.example' });
    assert.equal(evil.status, 403);
    assert.match(a.log(), /\[origin\] refused PUT/);
    const host = new URL(a.base).host;
    const same = await a.call('PUT', '/api/guest-accounts/new', { name: 'Ubuntu', os: 'linux', username: 'ubuntu', password: 'guest-secret' }, { origin: a.base, 'sec-fetch-site': 'same-origin' });
    assert.equal(same.status, 200, same.text);
    assert.ok(host);

    assert.equal((await a.call('POST', '/api/system/settings/export', { password: 'wrong', filePassword: 'file-password-1' })).json.error, 'Wrong password.');
    assert.match((await a.call('POST', '/api/system/settings/export', { password: 'admin-pw', filePassword: 'short' })).json.error, /at least 10/);
    const exp = await a.call('POST', '/api/system/settings/export', { password: 'admin-pw', filePassword: 'file-password-1' });
    assert.equal(exp.status, 200);
    assert.match(exp.headers.get('content-disposition'), /attachment; filename="nodelift-settings-\d{4}-\d\d-\d\d\.nlsettings"/);
    assert.ok(!exp.text.includes('guest-secret') && !exp.text.includes('ubuntu'));

    assert.match((await b.call('POST', '/api/system/settings/import', { password: 'admin-pw', filePassword: 'nope', file: exp.text })).json.error, /Wrong file password/);
    const imp = await b.call('POST', '/api/system/settings/import', { password: 'admin-pw', filePassword: 'file-password-1', file: exp.text });
    assert.equal(imp.status, 200, imp.text);
    assert.equal(imp.json.guestAccounts, 1);
    assert.equal(imp.json.sources, 1, 'the demo vCenter connection');
    const st = (await b.call('GET', '/api/status')).json;
    assert.ok(st.guestAccounts.some((g) => g.username === 'ubuntu' && !('password' in g)));
  } finally { a.p.kill(); b.p.kill(); }
});

test('Toolkit: precheck by address (check only) and the multi-disk check before migration by address', { timeout: 60_000 }, async () => {
  const s = await startServer();
  try {
    const lin = (await s.call('PUT', '/api/guest-accounts/new', { name: 'L', os: 'linux', username: 'ubuntu', password: 'x' })).json.id;
    const win = (await s.call('PUT', '/api/guest-accounts/new', { name: 'W', os: 'windows', username: 'Administrator', password: 'x' })).json.id;
    assert.match((await s.call('POST', '/api/toolkit/precheck', { os: 'windows', host: '10.20.30.15', accountId: lin })).json.error, /is for linux/);
    const pre = await s.call('POST', '/api/toolkit/precheck', { os: 'windows', host: '10.20.30.15', accountId: win });
    assert.equal(pre.json.kind, 'precheck-before');
    const dsk = await s.call('POST', '/api/toolkit/disks/before', { os: 'linux', host: '10.20.30.16', accountId: lin });
    assert.equal(dsk.json.kind, 'disks-before');
    assert.equal(dsk.json.request.phase, 'before');
    let runs;
    for (let i = 0; i < 40; i++) {
      runs = (await s.call('GET', '/api/toolkit/runs')).json;
      if (runs.every((r) => r.status !== 'running')) break;
      await sleep(500);
    }
    const p = runs.find((r) => r.id === pre.json.id);
    assert.equal(p.status, 'done', p.error);
    assert.equal(p.result.counts.fail, 1);
    assert.deepEqual(p.result.fixable, [], 'no fixes are offered for the precheck by address');
    const d = runs.find((r) => r.id === dsk.json.id);
    assert.equal(d.status, 'done', d.error);
    assert.match(d.output, /before/i);
  } finally { s.p.kill(); }
});

const hasNbdkit = spawnSync('nbdkit', ['curl', '--version']).status === 0;
test('Stream read end to end: nbdkit-curl through the pinned proxy into qcow2, same bytes as the source', { skip: !hasNbdkit && 'nbdkit with the curl plugin is not installed', timeout: 120_000 }, async () => {
  const { QemuImgConverter } = await import('../dist/convert.js');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-nbd-'));
  const raw = path.join(dir, 'disk-flat.vmdk');
  // 24 MiB with a pattern, and a hole, like a thin disk.
  const buf = Buffer.alloc(24 * 1024 * 1024);
  for (let i = 0; i < 16 * 1024 * 1024; i += 4096) buf.writeUInt32LE(i ^ 0x5a5a5a5a, i);
  fs.writeFileSync(raw, buf);
  const port = await freePort();
  const auths = new Set();
  const srv = https.createServer(selfSigned('esxi-stream'), (req, res) => {
    auths.add(req.headers.authorization);
    const size = buf.length;
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    if (!m) { res.writeHead(200, { 'content-length': size, 'accept-ranges': 'bytes' }); return res.end(req.method === 'HEAD' ? undefined : buf); }
    const end = m[2] ? Math.min(+m[2], size - 1) : size - 1;
    res.writeHead(206, { 'content-range': `bytes ${m[1]}-${end}/${size}`, 'content-length': end - +m[1] + 1, 'accept-ranges': 'bytes' });
    res.end(req.method === 'HEAD' ? undefined : buf.subarray(+m[1], end + 1));
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  try {
    const dst = path.join(dir, 'out.qcow2');
    const fa = { url: `https://127.0.0.1:${port}/folder/disk-flat.vmdk?dsName=DS1`, username: 'root', password: 'esxi-pw', allowSelfSigned: true, host: '127.0.0.1' };
    await new QemuImgConverter('qemu-img').fromHttp(fa, dst, () => {}, new AbortController().signal);
    assert.equal(spawnSync('qemu-img', ['compare', '-f', 'raw', '-F', 'qcow2', raw, dst]).status, 0, 'the qcow2 differs from the source disk');
    assert.deepEqual([...auths].filter(Boolean), [`Basic ${Buffer.from('root:esxi-pw').toString('base64')}`]);
  } finally { srv.closeAllConnections(); srv.close(); trustNewCert('127.0.0.1'); }
});
