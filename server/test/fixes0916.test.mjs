// 0.9.16: Windows legacy mode asks VME for a SATA controller and an e1000 NIC when it creates the instance, so the
// first boot is already on them. The virsh switch stays as the fallback when VME offers neither.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function legacyJob(env) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-legacy-'));
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port), ...env }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const post = (p, body) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(500); } }
    const h = await fetch(`${base}/api/hvm-hosts/new`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'hvm01', host: '10.12.130.170', port: 22, username: 'hvm', password: 'pw' }) });
    assert.ok(h.status < 300, await h.text());
    const res = await post('/api/jobs', {
      sourceId: 'vc', vms: [{ id: 'vm-115', name: 'MIR-FS2008R2' }],
      target: { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, networkMap: { 'dvportgroup-130': 21 }, imageConfigKey: 'imageId', sizing: { mode: 'source' } },
      options: { allowShutdown: true, allowHardStop: true, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, nameSuffix: '-t', precheckMode: 'skip', vmeAgent: 'off', keepStaticIp: false },
    });
    assert.ok(res.status < 300, await res.text());
    let job;
    for (let i = 0; i < 280; i++) {
      [job] = await (await fetch(`${base}/api/jobs`)).json();
      if (['done', 'failed', 'cancelled'].includes(job.status)) break;
      await sleep(1000);
    }
    return job;
  } finally {
    srv.kill();
  }
}

import { buildProvisionPayload, pickE1000, pickSataController, SATA_PORTS } from '../dist/vme.js';

const req = (data, devices) => ({
  name: 'X', virtualImageId: 1, rootSizeGB: 40, sizing: { planId: 1 }, devices,
  dataVolumes: Array.from({ length: data }, (_, i) => ({ name: `data-${i + 1}`, sizeGB: 10 })),
  vm: { nics: [{ networkId: 'n1' }, { networkId: 'n2' }] },
  target: { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 1, datastoreId: 3, networkMap: { n1: 21, n2: 22 }, imageConfigKey: 'imageId' },
});

test('payload: every volume gets a new SATA controller slot and every NIC the e1000 type', () => {
  const b = buildProvisionPayload(req(2, { sataControllerTypeId: 6, nicTypeId: 4, notes: [] }));
  assert.deepEqual(b.volumes.map((v) => v.controllerMountPoint), ['-1:0:6:0', '-1:0:6:1', '-1:0:6:2']);
  assert.deepEqual(b.networkInterfaces.map((n) => n.networkInterfaceTypeId), [4, 4]);
});

test('payload: without devices, or past six volumes, VME keeps choosing the controller', () => {
  const plain = buildProvisionPayload(req(1));
  assert.ok(plain.volumes.every((v) => !('controllerMountPoint' in v)));
  assert.ok(plain.networkInterfaces.every((n) => !('networkInterfaceTypeId' in n)));
  const many = buildProvisionPayload(req(SATA_PORTS, { sataControllerTypeId: 6, nicTypeId: 4, notes: [] }));
  assert.ok(many.volumes.every((v) => !('controllerMountPoint' in v)));
  assert.ok(many.networkInterfaces.every((n) => n.networkInterfaceTypeId === 4));
});

test('device types: SATA by code, category or name; e1000 before e1000e', () => {
  assert.equal(pickSataController([{ id: 1, name: 'VirtIO', code: 'kvm-virtio' }, { id: 6, name: 'SATA', category: 'sata' }])?.id, 6);
  assert.equal(pickSataController([{ id: 1, name: 'VirtIO' }, { id: 2, name: 'SCSI' }]), undefined);
  assert.equal(pickE1000([{ id: 3, name: 'E1000E' }, { id: 4, name: 'E1000', code: 'e1000' }, { id: 5, name: 'VirtIO' }])?.id, 4);
  assert.equal(pickE1000([{ id: 3, name: 'E1000E' }, { id: 5, name: 'VirtIO' }])?.id, 3);
  assert.equal(pickE1000([{ id: 5, name: 'VirtIO' }]), undefined);
});

test('legacy job: VME creates the instance with SATA and e1000, the job checks the running domain and does not stop it', { timeout: 300_000 }, async () => {
  const job = await legacyJob({});
  const msgs = job.log.map((l) => l.msg);
  assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs.join('\n')}`);
  assert.ok(msgs.some((m) => /The instance is created with SATA disks and an e1000 NIC/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /checking the running domain instead of switching it/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /the running domain has SATA disks/.test(m)), msgs.join('\n'));
  assert.ok(!msgs.some((m) => /Stopping it now/.test(m)), msgs.join('\n'));
  assert.ok(!msgs.some((m) => /Definition changed/.test(m)), msgs.join('\n'));
});

test('legacy job: when VME offers neither, the instance is stopped and switched with virsh as before', { timeout: 300_000 }, async () => {
  const job = await legacyJob({ VMM_MOCK_NO_API_DEVICES: '1' });
  const msgs = job.log.map((l) => l.msg);
  assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs.join('\n')}`);
  assert.ok(msgs.some((m) => /host step switches disks and NIC after the first boot/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /Stopping it now/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /Definition changed/.test(m)), msgs.join('\n'));
});
