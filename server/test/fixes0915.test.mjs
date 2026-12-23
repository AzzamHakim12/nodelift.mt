// 0.9.15: several VME Managers, VME as a source (cold), the instance name checked at preflight, Windows legacy mode
// held while a node of the cluster cannot be reached, and the BCD boot-status policy on the converted disk.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TARGET = { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, imageConfigKey: 'imageId', sizing: { mode: 'source' } };
const OPTS = { allowShutdown: true, allowHardStop: true, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, precheckMode: 'skip', vmeAgent: 'off', keepStaticIp: false };

async function server(fn, env = {}, state = null, keepDir = null) {
  const port = await freePort();
  const dataDir = keepDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'nl-0915-'));
  if (state) fs.writeFileSync(path.join(dataDir, 'state.mock.json'), JSON.stringify(state));
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port), ...env }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const call = async (method, p, body) => {
    const r = await fetch(`${base}${p}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : null };
  };
  const waitJob = async (id) => {
    for (let i = 0; i < 300; i++) {
      const job = (await call('GET', '/api/jobs')).body.find((j) => j.id === id);
      if (['done', 'failed', 'cancelled'].includes(job.status)) return job;
      await sleep(1000);
    }
    throw new Error('job did not finish');
  };
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(500); } }
    return await fn({ call, waitJob, dataDir });
  } finally {
    srv.kill();
  }
}

test('a state from 0.9.14 keeps its one VME as the first of the list, and HVM hosts belong to it', async () => {
  const old = { jobs: [], vme: { url: 'https://vme-old.lab.local', authMode: 'token', allowSelfSigned: true } };
  await server(async ({ call }) => {
    const st = (await call('GET', '/api/status')).body;
    assert.equal(st.connections.vmes.length, 1);
    assert.equal(st.connections.vmes[0].id, 'vme');
    assert.equal(st.connections.vmes[0].name, 'vme-old.lab.local');
    assert.equal(st.connections.vme.url, 'https://vme-old.lab.local');
    const h = await call('PUT', '/api/hvm-hosts/new', { host: '10.12.130.170', port: 22, username: 'hvm', password: 'pw' });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const st2 = (await call('GET', '/api/status')).body;
    assert.equal(st2.hvmHosts[0].vmeId, 'vme');
    assert.equal(st2.hvmHosts[0].lastTest.ok, true, 'Test and save stores the result');
  }, {}, old);
});

test('a second VME Manager is saved with its own name, gets its own HVM host, and cannot be removed while it has nodes', async () => {
  await server(async ({ call }) => {
    const add = await call('PUT', '/api/vmes/new', { name: 'VME DRC', url: 'https://vme-drc.demo.local', authMode: 'token', token: 't', allowSelfSigned: true });
    assert.equal(add.status, 200, JSON.stringify(add.body));
    const dupName = await call('PUT', '/api/vmes/new', { name: 'vme drc', url: 'https://other.demo.local', authMode: 'token', token: 't', allowSelfSigned: true });
    assert.equal(dupName.status, 400);
    const dupUrl = await call('PUT', '/api/vmes/new', { name: 'X', url: 'https://vme-drc.demo.local/', authMode: 'token', token: 't', allowSelfSigned: true });
    assert.equal(dupUrl.status, 400);
    const id = add.body.id;
    const h = await call('PUT', '/api/hvm-hosts/new', { host: '10.20.0.11', port: 22, username: 'root', password: 'pw', vmeId: id });
    assert.equal(h.status, 200, JSON.stringify(h.body));
    const st = (await call('GET', '/api/status')).body;
    assert.deepEqual(st.connections.vmes.map((v) => v.name), ['VME DC', 'VME DRC']);
    assert.equal(st.hvmHosts.find((x) => x.host === '10.20.0.11').vmeId, id);
    assert.ok((await call('GET', `/api/vme/options?vme=${id}`)).body.clouds.length > 0);
    const rm = await call('DELETE', `/api/vmes/${id}`);
    assert.equal(rm.status, 400);
    assert.match(rm.body.error, /10\.20\.0\.11/);
    const t = await call('POST', `/api/vmes/${id}/test`);
    assert.equal(t.status, 200);
    assert.equal((await call('GET', '/api/status')).body.connections.vmes[1].lastTest.ok, true);
  });
});

test('VME to VME: the source instance is stopped through VME, its disks copied from the HVM node, and created in the other VME', async () => {
  await server(async ({ call, waitJob }) => {
    const drc = (await call('PUT', '/api/vmes/new', { name: 'VME DRC', url: 'https://vme-drc.demo.local', authMode: 'token', token: 't', allowSelfSigned: true })).body.id;
    await call('PUT', '/api/hvm-hosts/new', { host: '10.12.130.170', port: 22, username: 'hvm', password: 'pw', vmeId: 'vme' });
    await call('PUT', '/api/hvm-hosts/new', { host: '10.20.0.11', port: 22, username: 'root', password: 'pw', vmeId: drc });
    const list = await call('GET', '/api/sources/vme:vme/vms');
    assert.equal(list.status, 200, JSON.stringify(list.body));
    const db = list.body.find((v) => v.name === 'MIR-DB01');
    assert.ok(db, 'demo instance listed');
    const vm = (await call('GET', `/api/sources/vme:vme/vms/${db.id}`)).body;
    assert.equal(vm.disks.length, 2);
    assert.match(vm.disks[0].path, /^\/mnt\//);
    const net = vm.nics[0].networkId;
    const plan = (await call('POST', '/api/sources/vme:vme/plan', { vmIds: [db.id], options: OPTS })).body[0];
    assert.equal(plan.transfer, 'ssh');
    const res = await call('POST', '/api/jobs', { sourceId: 'vme:vme', vms: [{ id: db.id, name: db.name }], target: { ...TARGET, vmeId: drc, networkMap: { [net]: 21 } }, options: { ...OPTS, nameSuffix: '-drc' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const job = await waitJob(res.body[0].id);
    const log = job.log.map((l) => l.msg).join('\n');
    assert.equal(job.status, 'done', log);
    assert.equal(job.target.vmeId, drc);
    assert.match(log, /Stopping source instance "MIR-DB01" through VME/);
    assert.match(log, /Copying \/mnt\/.* \(qcow2\) from 10\.12\.130\.170/);
    assert.match(log, /no drivers are injected|already boots on VME/);
    assert.equal(job.result.sourceHost, '10.12.130.170');
    assert.equal(job.result.hvmHost, '10.20.0.11', 'the data disk is written on the target cluster');
    assert.equal(job.steps.find((s) => s.id === 'precheck').status, 'skipped');
  });
});

test('preflight stops a job whose instance name already exists in VME, before anything is converted', async () => {
  await server(async ({ call, waitJob }) => {
    // MIR-APP01 already exists in the demo VME; the vCenter VM of the same name without a suffix collides with it.
    const res = await call('POST', '/api/jobs', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: { ...TARGET, networkMap: { 'dvportgroup-110': 21 } }, options: { ...OPTS, nameSuffix: '' } });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const job = await waitJob(res.body[0].id);
    const log = job.log.map((l) => l.msg).join('\n');
    assert.equal(job.status, 'failed', log);
    assert.match(job.error, /already has an instance named "MIR-APP01"/);
    assert.ok(!job.log.some((l) => /Convert finished/.test(l.msg)), 'nothing was converted');
    assert.notEqual(job.steps.find((s) => s.id === 'shutdown').status, 'done', 'the source VM was not touched');
    // Dry run: the same finding is a warning only.
    const dry = await call('POST', '/api/jobs', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: { ...TARGET, networkMap: { 'dvportgroup-110': 21 } }, options: { ...OPTS, dryRun: true, nameSuffix: '' } });
    const d = await waitJob(dry.body[0].id);
    assert.equal(d.status, 'done', d.log.map((l) => l.msg).join('\n'));
    assert.ok(d.log.some((l) => l.level === 'warn' && /already has an instance named "MIR-APP01"/.test(l.msg)));
  });
});

test('Windows legacy mode is held at preflight while a saved node of the cluster cannot be reached', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-0915-down-'));
  await server(async ({ call }) => {
    assert.equal((await call('PUT', '/api/hvm-hosts/new', { host: '10.12.130.170', port: 22, username: 'hvm', password: 'pw' })).status, 200);
    assert.equal((await call('PUT', '/api/hvm-hosts/new', { host: '10.12.130.171', port: 22, username: 'hvm', password: 'pw' })).status, 200);
  }, {}, null, dir);
  // Same worker after a restart, with .171 now refusing the connection (a wrong IP or a changed host key in the lab).
  await server(async ({ call, waitJob }) => {
    const res = await call('POST', '/api/jobs', { sourceId: 'vc', vms: [{ id: 'vm-115', name: 'MIR-FS2008R2' }], target: { ...TARGET, networkMap: { 'dvportgroup-130': 21 } }, options: { ...OPTS, nameSuffix: '-h' } });
    const job = await waitJob(res.body[0].id);
    const log = job.log.map((l) => l.msg).join('\n');
    assert.equal(job.status, 'failed', log);
    assert.match(job.error, /needs every node of the cluster reachable/);
    assert.match(job.error, /10\.12\.130\.171/);
    assert.notEqual(job.steps.find((s) => s.id === 'shutdown').status, 'done', 'the source VM was not touched');
    const t = await call('POST', `/api/hvm-hosts/${(await call('GET', '/api/status')).body.hvmHosts.find((h) => h.host === '10.12.130.171').id}/test`);
    assert.equal(t.status, 400);
    const st = (await call('GET', '/api/status')).body;
    assert.equal(st.hvmHosts.find((h) => h.host === '10.12.130.171').lastTest.ok, false, 'a failed Test is kept for the Connections page');
  }, { VMM_MOCK_HVM_DOWN: '10.12.130.171' }, null, dir);
});

// The BCD edit itself, against a real registry hive built with python3-hivex when it is installed.
const pyHivex = ['python3', 'python3.12', 'python3.13'].find((py) => spawnSync(py, ['-c', 'import hivex'], { stdio: 'ignore' }).status === 0);
test('bootstatuspolicy IgnoreAllFailures is set on every Windows boot entry of a BCD hive', { skip: pyHivex ? false : 'python3-hivex not installed' }, () => {
  const r = spawnSync(pyHivex, [path.resolve(import.meta.dirname, 'bcd_policy_check.py')], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /changed 2/);
  assert.match(r.stdout, /again 0/);
  assert.match(r.stdout, /\{bootmgr\} None/);
  assert.match(r.stdout, /\{default\} 0100000000000000/);
  assert.match(r.stdout, /\{winre\} 0100000000000000/);
});

test('settings file: several VME Managers are carried, a duplicate id is refused, a 0.9.14 file still opens', async () => {
  const { sealSettings, openSettings } = await import('../dist/settingsfile.js');
  const data = (extra) => ({ sources: [], vme: null, guestAccounts: [], hvmHosts: [], tlsPins: {}, knownHosts: {}, engine: {}, datastoreAccess: [], tempDiskDatastore: null, lastTarget: null, lastOptions: null, ...extra });
  const file = (d) => ({ format: 'nodelift-settings', version: 1, exported: '2026-12-23T00:00:00.000Z', from: { version: 'test', host: 'w1' }, data: d });
  const two = [{ id: 'vme', name: 'VME DC', url: 'https://a.lab', authMode: 'token', token: 't1', allowSelfSigned: true }, { id: 'b2c3d4', name: 'VME DRC', url: 'https://b.lab', authMode: 'token', token: 't2', allowSelfSigned: true }];
  const ok = openSettings(sealSettings(file(data({ vme: two[0], vmes: two, hvmHosts: [{ id: 'h1', host: '10.0.0.1', port: 22, username: 'root', password: 'p', vmeId: 'b2c3d4' }] })), 'file-password-1'), 'file-password-1');
  assert.equal(ok.data.vmes.length, 2);
  assert.throws(() => openSettings(sealSettings(file(data({ vmes: [two[0], { ...two[1], id: 'vme' }] })), 'file-password-1'), 'file-password-1'), /duplicate id/);
  assert.throws(() => openSettings(sealSettings(file(data({ vmes: [{ ...two[0], id: 'bad id' }] })), 'file-password-1'), 'file-password-1'), /VME connection id/);
  const old = openSettings(sealSettings(file(data({ vme: { url: 'https://old.lab', authMode: 'token', token: 't', allowSelfSigned: true } })), 'file-password-1'), 'file-password-1');
  assert.equal(old.data.vme.url, 'https://old.lab');
});

test('the Overview health call reports the worker disks once per file system, and which sources still need the worker VM', async () => {
  await server(async ({ call }) => {
    const h = (await call('GET', '/api/health')).body;
    assert.ok(h.disks.length >= 1);
    assert.equal(new Set(h.disks.map((d) => d.path)).size, h.disks.length);
    for (const d of h.disks) assert.ok(d.totalBytes >= d.freeBytes && d.freeBytes >= 0);
    assert.equal(h.worker[0].endpoint, 'vcenter.demo.local');
    assert.equal(typeof h.worker[0].needsDetect, 'boolean');
    assert.equal(h.changedCerts, 0);
  });
});
