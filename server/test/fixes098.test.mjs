// 0.9.8: the agent never tries an address that cannot be the guest (0.0.0.0 reached the worker itself in the lab),
// and a lost VME API call while waiting for the instance is retried instead of failing the job.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { guestIpProblem, usableGuestIps, workerAddresses } = await import('../dist/guestip.js');
const { toServer, RealVme } = await import('../dist/vme.js');
const { agentInstall } = await import('../dist/agent.js');
const { MockVme } = await import('../dist/mock.js');

const LAB_TIMEOUT = 'Could not connect to 10.12.130.169: Connect Timeout Error (attempted address: 10.12.130.169:443, timeout: 15000ms)';

test('addresses that cannot be the guest are refused', () => {
  const none = new Set();
  for (const ip of ['0.0.0.0', '0.1.2.3', '127.0.0.1', '169.254.10.2', '255.255.255.255', '224.0.0.5', '::', '::1', 'fe80::1', 'localhost', '10.0.0.300']) {
    assert.ok(guestIpProblem(ip, none), `${ip} should be refused`);
  }
  for (const ip of ['10.12.130.21', '192.168.1.5', '172.16.0.9', '2001:db8::5', 'vm01.lab.local']) {
    assert.equal(guestIpProblem(ip, none), undefined, `${ip} should be allowed`);
  }
  assert.ok(guestIpProblem('10.9.9.9', new Set(['10.9.9.9'])), 'the worker\'s own address must be refused');
  const own = [...workerAddresses()][0];
  if (own) assert.deepEqual(usableGuestIps([own]), []);
});

test('VME server data never offers 0.0.0.0', () => {
  const s = toServer({ id: 1, name: 'FM-TestSUSE', internalIp: '0.0.0.0', externalIp: '0.0.0.0', interfaces: [{ ipAddress: '169.254.3.4' }, { ipAddress: '10.12.130.44' }] });
  assert.deepEqual(s.ips, ['10.12.130.44']);
});

test('instance connection info never offers 0.0.0.0', async () => {
  const o = Object.create(RealVme.prototype);
  o.api = async () => ({ instance: { status: 'running', connectionInfo: [{ ip: '0.0.0.0' }, { ip: '10.12.130.44' }], interfaces: [{ network: { id: 21, name: 'VLAN21' } }] } });
  const st = await o.getInstance(5);
  assert.deepEqual(st.ips, ['10.12.130.44']);
});

test('an entered 0.0.0.0 stops the agent run before anything is changed', async () => {
  const lines = [];
  const account = { id: 'l', name: 'root', os: 'linux', username: 'root', password: 'x' };
  const out = await agentInstall({ vme: new MockVme(), serverId: 802, account, host: '0.0.0.0', mode: 'install', say: (l) => lines.push(l) });
  assert.equal(out.installed, false);
  assert.match(out.reason, /0\.0\.0\.0 is not a real address/);
  assert.ok(!lines.some((l) => /== 3\./.test(l)), 'the run went past the address check');
});

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a VME API timeout while waiting for the instance is retried, the job ends done', { timeout: 300_000 }, async () => {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-job-'));
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_MOCK_VME_TIMEOUT: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port) }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  try {
    for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(500); } }
    const body = {
      sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }],
      target: { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, networkMap: { 'dvportgroup-110': 21 }, imageConfigKey: 'imageId', sizing: { mode: 'source' } },
      options: { allowShutdown: true, allowHardStop: true, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, nameSuffix: '-t', precheckMode: 'skip', vmeAgent: 'off' },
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
    assert.ok(msgs.includes(`VME Manager did not answer (${LAB_TIMEOUT}). Retrying.`), 'the retry was not logged');
    assert.ok(msgs.some((m) => /^VME Manager answers again/.test(m)), 'the recovery was not logged');
    assert.ok(!msgs.some((m) => /Provisioning failed in VME/.test(m)));
  } finally {
    srv.kill();
  }
});

test('the Linux kit gives the repository fix, not "skip guest tools"', () => {
  const kit = fs.readFileSync(path.resolve(import.meta.dirname, '../../precheck-kit/vme-precheck-new-linux-distro.sh'), 'utf8');
  assert.ok(!/skip guest tools/.test(kit));
  assert.match(kit, /Module-Basesystem\?devices=\/dev\/sr0/);
});
