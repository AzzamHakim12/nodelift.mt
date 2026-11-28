// 0.9.9: the kit's advice under a WARN or FAIL reaches the job log, and the precheck checks over SSH or WinRM when
// VMware Tools runs but Guest Operations are not available.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { findingLines, parsePrecheckOutput } = await import('../dist/precheck.js');

// The output of the lab run on FM-TestSUSE (2026-11-28), as the kit prints it.
const SUSE = [
  '== 5. QEMU guest agent',
  '   [WARN]  qemu-guest-agent install failed. This does not block booting, but without it VME cannot see the VM IP, which the VME agent install needs. Fix the repository and run this again:',
  '           Last package manager output:',
  "             No provider of 'qemu-guest-agent' found.",
  '           Common cause: SUSE is not registered, so there are no repositories. Options:',
  '           - register: SUSEConnect -r <registration-code>',
  '   [OK]    something else',
  '           a note under an OK line',
  '',
  '== 8. CD-ROM and disks',
  '   [WARN]  Media in CD-ROM (sr0). Detach the ISO in vCenter before migrating.',
  '',
  'Summary',
  '   OK: 5   FIXED: 0   WARN: 2   FAIL: 0',
].join('\n');

test('the advice under a WARN stays with it; lines under OK and the summary do not', () => {
  const lines = findingLines(SUSE);
  assert.deepEqual(lines, [
    lines[0],
    '  Last package manager output:',
    "  No provider of 'qemu-guest-agent' found.",
    '  Common cause: SUSE is not registered, so there are no repositories. Options:',
    '  - register: SUSEConnect -r <registration-code>',
    '[WARN]  Media in CD-ROM (sr0). Detach the ISO in vCenter before migrating.',
  ]);
  assert.match(lines[0], /^\[WARN\]\s+qemu-guest-agent install failed/);
  const res = parsePrecheckOutput(SUSE, 'vme-precheck-new-linux-distro.sh');
  assert.equal(res.counts.warn, 2);
  assert.equal(res.lines.filter((l) => l.startsWith('[')).length, 2);
});

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('no Guest Operations: the job checks over SSH, logs the advice, applies no fix and ends done', { timeout: 300_000 }, async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-job-'));
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port) }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const send = (method, p, body) => fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(500); } }
    const acc = await (await send('PUT', '/api/guest-accounts/new', { name: 'root', os: 'linux', username: 'root', password: 'x' })).json();
    const res = await send('POST', '/api/jobs', {
      sourceId: 'vc', vms: [{ id: 'vm-118', name: 'MIR-BATCH01' }],
      target: { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, networkMap: { 'dvportgroup-110': 21 }, imageConfigKey: 'imageId', sizing: { mode: 'source' } },
      options: { allowShutdown: true, allowHardStop: true, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, nameSuffix: '-t', precheckMode: 'warn', precheckFix: true, guestAccountLinux: acc.id, vmeAgent: 'off' },
    });
    assert.equal(res.status < 300, true, await res.text());
    let job;
    for (let i = 0; i < 280; i++) {
      [job] = await (await fetch(`${base}/api/jobs`)).json();
      if (['done', 'failed', 'cancelled'].includes(job.status)) break;
      await sleep(1000);
    }
    const msgs = job.log.map((l) => l.msg);
    assert.equal(job.status, 'done', `${job.status}: ${job.error ?? ''}\n${msgs.join('\n')}`);
    assert.ok(msgs.some((m) => /Running the check over SSH on 10\.20\.30\.118 instead \(check only, no fixes\)/.test(m)), msgs.join('\n'));
    assert.ok(msgs.includes('  - register: subscription-manager register'), 'the kit advice is missing from the log');
    assert.ok(msgs.some((m) => /^Fixes offered \(agent\) are not applied over SSH/.test(m)), 'no note that the fix was not applied');
    assert.ok(!msgs.some((m) => /Applying fixes/.test(m)));
    assert.match(job.steps.find((s) => s.id === 'precheck').detail, /over SSH/);
  } finally {
    srv.kill();
  }
});
