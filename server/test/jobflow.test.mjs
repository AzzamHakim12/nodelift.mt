// A whole migration job in demo mode, through the HTTP API: the ISO is ejected only after the source VM is off
// (a running Linux guest can lock the CD-ROM and vSphere then pauses the VM on a question).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('demo job: ISO ejected after the VM is off, job ends done', { timeout: 300_000 }, async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-job-'));
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port) }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(500); } }
    const body = {
      sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }],
      target: { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, networkMap: { 'dvportgroup-110': 21 }, imageConfigKey: 'imageId', sizing: { mode: 'source' } },
      options: { allowShutdown: true, allowHardStop: true, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, nameSuffix: '-t', precheckMode: 'skip', ejectCdrom: true, vmeAgent: 'off' },
    };
    const res = await fetch(`${base}/api/jobs`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    assert.equal(res.status < 300, true, await res.text());
    let job;
    for (let i = 0; i < 280; i++) {
      [job] = await (await fetch(`${base}/api/jobs`)).json();
      if (['done', 'failed', 'cancelled'].includes(job.status)) break;
      await sleep(1000);
    }
    const msgs = job.log.map((l) => l.msg);
    assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs.join('\n')}`);
    const off = msgs.findIndex((m) => m === 'The source VM is powered off.');
    const ejected = msgs.findIndex((m) => /CD\/DVD drive 1 ejected/.test(m));
    assert.ok(off >= 0, 'no power-off line');
    assert.ok(ejected > off, `eject (${ejected}) must come after power-off (${off})`);
  } finally {
    srv.kill();
  }
});
