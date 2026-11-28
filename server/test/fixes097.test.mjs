// 0.9.7 fixes from the 2026-11-28 lab runs (FM-TestSUSE): SLES detection, vSphere questions, btrfs snapshots, power lag.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { isSles11 } = await import('../dist/engine.js');
const { pickYes } = await import('../dist/vim.js');
const { agentInstall } = await import('../dist/agent.js');
const { MockVme } = await import('../dist/mock.js');

test('SLES 11 is decided by the OS VMware Tools reports, not the configured guest type', () => {
  assert.equal(isSles11({ guestOS: 'SLES_11_64', guestFullName: 'SUSE Linux Enterprise 15 (64-bit)' }), false);
  assert.equal(isSles11({ guestOS: 'SLES_15_64', guestFullName: 'SUSE Linux Enterprise 11 (64-bit)' }), true);
  assert.equal(isSles11({ guestOS: 'SLES_11_64', guestFullName: 'SUSE Linux Enterprise Server 11 (64-bit)' }), true);
  assert.equal(isSles11({ guestOS: 'SLES_11_64', guestFullName: undefined }), true);
  assert.equal(isSles11({ guestOS: 'SLES_15_64', guestFullName: undefined }), false);
  assert.equal(isSles11({ guestOS: 'SLES_11_64', guestFullName: 'SUSE Linux Enterprise Desktop 15 SP7' }), false);
});

test('a vSphere question gets its Yes choice, however vSphere labels it', () => {
  const c = (key, label, summary) => ({ key, label, summary });
  assert.equal(pickYes([c('0', 'Yes', 'Yes'), c('1', 'No', 'No')]).key, '0');
  assert.equal(pickYes([c('button.yes', '', ''), c('button.no', '', '')]).key, 'button.yes');
  assert.equal(pickYes([c('1', 'No'), c('0', 'OK')]).key, '0');
  assert.equal(pickYes([c('1', 'No'), c('2', 'Cancel')]), undefined);
});

test('the network script ignores btrfs snapshots when it picks the root', () => {
  const py = `
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location('g', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([
  m.pick_root(['btrfsvol:/dev/sda2/@', 'btrfsvol:/dev/sda2/@/.snapshots/1/snapshot']),
  m.pick_root(['/dev/sda2']),
  m.pick_root(['/dev/sda1', '/dev/sdb1']),
  m.pick_root([]),
]))`;
  const out = JSON.parse(execFileSync('python3', ['-I', '-c', py, path.resolve(import.meta.dirname, '../scripts/vme-guestnet.py')], { encoding: 'utf8' }));
  assert.deepEqual(out, ['btrfsvol:/dev/sda2/@', '/dev/sda2', null, null]);
});

test('the job agent step goes on when VME still shows the instance off', async () => {
  const account = { id: 'l', name: 'lin', os: 'linux', username: 'root', password: 'x' };
  const lines = [];
  const lagged = await agentInstall({ vme: new MockVme(), serverId: 807, account, host: '10.12.130.239', mode: 'install', justStarted: true, say: (l) => lines.push(l) });
  assert.equal(lagged.installed, true, lines.join('\n'));
  const plain = await agentInstall({ vme: new MockVme(), serverId: 807, account, mode: 'install', say: () => {} });
  assert.equal(plain.installed, false);
  assert.match(plain.reason, /not powered on/);
});
