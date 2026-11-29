// 0.9.11: login after switching between HTTPS and HTTP, saved secrets never sent to a changed host, mount points only
// in safe places, kit version ids (independent review of 0.9.10).
import { spawn } from 'node:child_process';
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
process.env.VMM_WORK_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-work-'));
const { mountRootProblem, validateAccess } = await import('../dist/datastores.js');
const { removeVersion } = await import('../dist/kit.js');

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function req(url, { method = 'GET', body, headers = {} } = {}) {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const r = (u.protocol === 'https:' ? https : http).request(u, { method, headers: { 'content-type': 'application/json', ...headers }, rejectUnauthorized: false, agent: false }, (res) => {
      let data = ''; res.on('data', (d) => (data += d)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on('error', reject);
    if (body !== undefined) r.write(JSON.stringify(body));
    r.end();
  });
}

test('mount points only under /mnt, /media, /srv or the work folder, symlinks resolved', () => {
  for (const ok of ['/mnt/nfs-ds01', '/mnt', '/media/usb', '/srv/nodelift/work', process.env.VMM_WORK_DIR, `${process.env.VMM_WORK_DIR}/nfs`]) assert.equal(mountRootProblem(ok), null, ok);
  for (const bad of ['/etc/cron.d', '/etc/systemd/system', '/root/.ssh', '/usr/local/bin', '/opt/vme-migrator/server/dist', '/var/lib/vme-migrator/data', '/', '/mnt/../etc']) assert.ok(mountRootProblem(bad), bad);
  const link = path.join(process.env.VMM_WORK_DIR, 'to-etc');
  fs.symlinkSync('/etc', link);
  assert.match(mountRootProblem(path.join(link, 'cron.d')), /\/etc\/cron\.d is not allowed/);
  assert.match(validateAccess({ datastore: 'ds1', mode: 'mount', mountPath: '/etc/cron.d', nfsSource: '10.0.0.1:/x' }), /Mount shares under \/mnt, \/media or \/srv/);
});

test('a kit version id cannot leave the kit folder', () => {
  assert.throws(() => removeVersion('kit', '../../../tmp/x'), /That version no longer exists/);
  assert.throws(() => removeVersion('kit', '..%2F..%2Fx'), /That version no longer exists/);
});

test('HTTPS and HTTP sessions use different cookie names; saved secrets stay with their host', { timeout: 60_000 }, async () => {
  const [port, sport] = [await freePort(), await freePort()];
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-0911-'));
  const p = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_TLS: '1', VMM_PORT: String(port), VMM_HTTPS_PORT: String(sport), VMM_HTTP_REDIRECT_PORT: '0', VMM_ADMIN_PASSWORD: 'pw' }, stdio: 'ignore' });
  try {
    for (let i = 0; i < 60; i++) { try { await req(`http://127.0.0.1:${port}/api/session`); break; } catch { await sleep(250); } }
    const viaHttps = await req(`https://127.0.0.1:${sport}/api/login`, { method: 'POST', body: { password: 'pw' } });
    const viaHttp = await req(`http://127.0.0.1:${port}/api/login`, { method: 'POST', body: { password: 'pw' } });
    const cHttps = viaHttps.headers['set-cookie'][0].split(';')[0];
    const cHttp = viaHttp.headers['set-cookie'][0].split(';')[0];
    assert.match(cHttps, /^__Host-vmm_session=/);
    assert.match(cHttp, /^vmm_session=/);
    // A browser that kept the HTTPS cookie and got a new HTTP one sends both: still signed in.
    const both = { cookie: `${cHttps}; ${cHttp}` };
    assert.equal(JSON.parse((await req(`http://127.0.0.1:${port}/api/session`, { headers: both })).body).authenticated, true);
    assert.equal(JSON.parse((await req(`http://127.0.0.1:${port}/api/session`, { headers: { cookie: cHttp } })).body).authenticated, true);

    const auth = { cookie: cHttp };
    const moved = await req(`http://127.0.0.1:${port}/api/sources/vc`, { method: 'PUT', headers: auth, body: { kind: 'vcenter', host: 'evil.example', username: 'administrator@vsphere.local', password: '', allowSelfSigned: true } });
    assert.equal(moved.status, 400);
    assert.equal(JSON.parse(moved.body).error, 'The host changed: enter the password again.');
    const same = await req(`http://127.0.0.1:${port}/api/sources/vc`, { method: 'PUT', headers: auth, body: { kind: 'vcenter', host: 'vcenter.demo.local', username: 'administrator@vsphere.local', password: '', allowSelfSigned: true } });
    assert.equal(same.status, 200, same.body);

    const first = await req(`http://127.0.0.1:${port}/api/connections/vme`, { method: 'PUT', headers: auth, body: { url: 'https://vme-a.lab.local', authMode: 'token', token: 'secret-token', allowSelfSigned: true } });
    assert.equal(first.status, 200, first.body);
    const vmeMoved = await req(`http://127.0.0.1:${port}/api/connections/vme`, { method: 'PUT', headers: auth, body: { url: 'https://vme-b.example', authMode: 'token', allowSelfSigned: true } });
    assert.equal(JSON.parse(vmeMoved.body).error, 'The VME Manager URL changed: enter the token again.');
    const vmeSame = await req(`http://127.0.0.1:${port}/api/connections/vme`, { method: 'PUT', headers: auth, body: { url: 'https://vme-a.lab.local', authMode: 'token', allowSelfSigned: true } });
    assert.equal(vmeSame.status, 200, vmeSame.body);
  } finally { p.kill(); }
});
