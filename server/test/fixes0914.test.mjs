// VMM_MOCK_NO_API_DEVICES: a VME build that offers no SATA/e1000 in its API, so the virsh switch path still runs (0.9.16).
// Windows legacy mode: VME may start the instance with its own definition again (lab, 2026-12-23). The job must
// notice the VirtIO disk on the running domain and switch it to SATA again, not report Done on a guest that cannot boot.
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

test('legacy job: VME rewrites the definition on start, the job switches it to SATA again', { timeout: 300_000 }, async () => {
  const job = await legacyJob({ VMM_MOCK_VME_REDEFINE: '1', VMM_MOCK_NO_API_DEVICES: '1' });
  const msgs = job.log.map((l) => l.msg);
  assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs.join('\n')}`);
  assert.ok(msgs.some((m) => /VME brought back the old definition/.test(m)), msgs.join('\n'));
  assert.ok(msgs.some((m) => /Started on .* with virsh, SATA disks/.test(m)), msgs.join('\n'));
});

test('legacy job: the running domain is checked and reported as SATA', { timeout: 300_000 }, async () => {
  const job = await legacyJob({});
  const msgs = job.log.map((l) => l.msg);
  assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs.join('\n')}`);
  assert.ok(msgs.some((m) => /the running domain has SATA disks/.test(m)), msgs.join('\n'));
  assert.ok(!msgs.some((m) => /brought back the old definition/.test(m)));
});
