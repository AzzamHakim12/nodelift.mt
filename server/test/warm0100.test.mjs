// 0.10.0: warm migration VMware to VME. The delta path (NBD writes into a sparse qcow2, merged with qemu-img commit)
// runs for real when qemu-img and qemu-nbd are installed; the job flow runs in demo mode.
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLUSTER, clusterAreas, mergeAreas, realWarmIo } from '../dist/warmio.js';
import { sudoCommand } from '../dist/ssh.js';

const has = (cmd) => { try { execFileSync(cmd, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; } };
const qemu = has('qemu-img') && has('qemu-nbd');
const MiB = 1024 * 1024;
const same = (a, b, fa, fb) => { try { execFileSync('qemu-img', ['compare', '-q', '-f', fa, '-F', fb, a, b]); return true; } catch { return false; } };

test('sudo covers the whole command, not only its first word (lab, 24 Dec 2026: qemu-img ran as the login user)', () => {
  assert.equal(sudoCommand('rm -f /d/x && qemu-img convert a /d/x'), `sudo -S -p '' sh -c 'rm -f /d/x && qemu-img convert a /d/x'`);
  assert.equal(sudoCommand(`echo 'a b'`), `sudo -S -p '' sh -c 'echo '\\''a b'\\'''`);
});

test('mergeAreas sorts, clamps to the disk and joins touching areas', () => {
  assert.deepEqual(mergeAreas([{ start: 10, length: 5 }, { start: 0, length: 10 }, { start: 30, length: 100 }, { start: -5, length: 2 }], 50),
    [{ start: 0, length: 15 }, { start: 30, length: 20 }]);
});

test('areas are widened to whole 64 KiB clusters, so a partial cluster never brings zeros over real data', () => {
  assert.equal(CLUSTER, 65536);
  assert.deepEqual(clusterAreas([{ start: 4096, length: 4096 }, { start: 70000, length: 10 }, { start: 1048576 - 100, length: 100 }], 1048576),
    [{ start: 0, length: 131072 }, { start: 983040, length: 65536 }]);
});

test('a delta holds only the changed areas, zeros included, and qemu-img commit makes the copy equal to the source', { skip: qemu ? false : 'qemu-img or qemu-nbd missing' }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-warm-'));
  const size = 64 * MiB;
  const src = path.join(dir, 'src.raw');
  fs.writeFileSync(src, crypto.randomBytes(size));
  const base = path.join(dir, 'base.qcow2');
  execFileSync('qemu-img', ['convert', '-f', 'raw', '-O', 'qcow2', src, base]);
  // The source changes while it runs: new data in two places, and zeros over data (must reach the copy too).
  const fd = fs.openSync(src, 'r+');
  fs.writeSync(fd, crypto.randomBytes(3 * MiB), 0, 3 * MiB, 5 * MiB);
  fs.writeSync(fd, Buffer.alloc(2 * MiB), 0, 2 * MiB, 40 * MiB);
  fs.writeSync(fd, crypto.randomBytes(4096), 0, 4096, size - 4096);
  fs.closeSync(fd);
  const areas = [{ start: 5 * MiB, length: 3 * MiB }, { start: 40 * MiB, length: 2 * MiB }, { start: size - 4096, length: 4096 }];
  assert.equal(same(src, base, 'raw', 'qcow2'), false);

  const delta = path.join(dir, 'delta.qcow2');
  let seen = 0;
  const bytes = await realWarmIo.buildDelta(src, size, areas, delta, (d) => { seen = d; }, new AbortController().signal);
  assert.equal(bytes, 5 * MiB + CLUSTER, 'the 4 KiB change is read as its whole cluster');
  assert.equal(seen, bytes);
  assert.ok(fs.statSync(delta).size < 12 * MiB, `delta is ${fs.statSync(delta).size} bytes`);
  const map = JSON.parse(execFileSync('qemu-img', ['map', '--output=json', '-f', 'qcow2', delta]).toString());
  const allocated = map.filter((m) => m.data || m.zero === false && m.present).reduce((t, m) => t + m.length, 0);
  assert.ok(allocated <= 6 * MiB, `only the changed areas are allocated (${allocated})`);

  // What the HVM node does: an exact byte copy of the delta file, rebased on the volume, then committed.
  const volRaw = path.join(dir, 'vol.raw');
  execFileSync('qemu-img', ['convert', '-f', 'qcow2', '-O', 'raw', base, volRaw]);
  const shipped = path.join(dir, 'vol.raw.nodelift-delta');
  execFileSync('qemu-img', ['convert', '-f', 'raw', '-O', 'raw', delta, shipped]);
  execFileSync('qemu-img', ['rebase', '-u', '-F', 'raw', '-b', volRaw, shipped]);
  execFileSync('qemu-img', ['commit', '-q', shipped]);
  assert.ok(same(src, volRaw, 'raw', 'raw'), 'the raw volume equals the source after the merge');

  // And the worker's own copy of the system disk.
  await realWarmIo.applyLocal(delta, base);
  assert.ok(same(src, base, 'raw', 'qcow2'), 'the local base equals the source after the merge');

  // Cutover fixes go to an overlay; the base stays as it is.
  const ov = path.join(dir, 'fix.qcow2');
  await realWarmIo.overlay(base, ov);
  assert.ok(same(src, ov, 'raw', 'qcow2'));
  fs.rmSync(dir, { recursive: true, force: true });
});

const freePort = () => new Promise((r) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => r(p)); }); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function server(env = {}) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-warmjob-'));
  const srv = spawn(process.execPath, [path.resolve(import.meta.dirname, '../dist/index.js')],
    { env: { ...process.env, VMM_MOCK: '1', VMM_DATA_DIR: dataDir, VMM_PORT: String(port), ...env }, stdio: 'ignore' });
  const base = `http://127.0.0.1:${port}`;
  const call = (p, method = 'GET', body) => fetch(`${base}${p}`, { method, headers: { 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  for (let i = 0; i < 60; i++) { try { await fetch(`${base}/api/session`); break; } catch { await sleep(500); } }
  const h = await call('/api/hvm-hosts/new', 'PUT', { name: 'hvm01', host: '10.12.130.170', port: 22, username: 'hvm', password: 'pw' });
  assert.ok(h.status < 300, await h.text());
  const d = await call('/api/worker/detect', 'POST');
  assert.ok(d.status < 300, await d.text());
  const job = async (id) => (await (await call('/api/jobs')).json()).find((j) => j.id === id);
  const until = async (id, ok, secs = 200) => {
    let j;
    for (let i = 0; i < secs; i++) { j = await job(id); if (ok(j)) return j; await sleep(1000); }
    assert.fail(`timed out: ${j?.status} ${j?.error ?? ''}\n${j?.log.map((l) => l.msg).join('\n')}`);
  };
  return { call, job, until, dataDir, stop: () => srv.kill() };
}

const TARGET = { cloudId: 1, groupId: 1, instanceTypeCode: 'mvm', layoutId: 101, planId: 41, datastoreId: 31, networkMap: { 'dvportgroup-110': 21, 'dvportgroup-120': 22, 'dvportgroup-130': 23 }, imageConfigKey: 'imageId', sizing: { mode: 'source' } };
const OPTS = { allowShutdown: true, allowHardStop: true, shutdownTimeoutSec: 60, keepWorkFiles: false, dryRun: false, nameSuffix: '-w', precheckMode: 'skip', vmeAgent: 'off', keepStaticIp: true, warm: true, syncMinutes: 15 };

test('warm job: base copy while the VM runs, sync now, cutover, done with no snapshot left', { timeout: 400_000 }, async () => {
  const s = await server();
  try {
    const res = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-103', name: 'MIR-DB01' }], target: TARGET, options: OPTS });
    const body = await res.text();
    assert.ok(res.status < 300, body);
    const [{ id }] = JSON.parse(body);
    let j = await s.until(id, (x) => x.status === 'syncing' || x.status === 'failed');
    const msgs = () => j.log.map((l) => l.msg).join('\n');
    assert.equal(j.status, 'syncing', msgs());
    assert.deepEqual(j.steps.map((x) => x.id), ['preflight', 'precheck', 'upload', 'provision', 'sync', 'shutdown', 'hvm', 'agent', 'cleanup']);
    assert.equal(j.steps.find((x) => x.id === 'shutdown').status, 'pending', 'the source is not shut down for the base copy');
    assert.match(msgs(), /Changed Block Tracking turned on/);
    assert.match(msgs(), /created from an empty image/);
    assert.equal(j.result.warm.rounds[0].kind, 'base');
    assert.equal(j.result.warm.volumes.length, 2, 'system disk and data disk mapped');
    assert.ok(j.result.warm.nextSyncAt);

    const sn = await s.call(`/api/jobs/${id}/sync-now`, 'POST');
    assert.ok(sn.status < 300, await sn.text());
    j = await s.until(id, (x) => x.result.warm.rounds.length >= 2 && !x.result.warm.busy);
    assert.equal(j.result.warm.rounds[1].kind, 'delta');
    assert.ok(j.result.warm.rounds[1].bytes > 0);
    assert.match(msgs(), /Sync 1 done/);
    assert.match(msgs(), /merged into/);

    const del = await s.call(`/api/jobs/${id}`, 'DELETE');
    assert.ok(del.status >= 400, 'a syncing job cannot be deleted');

    const co = await s.call(`/api/jobs/${id}/cutover`, 'POST');
    assert.ok(co.status < 300, await co.text());
    j = await s.until(id, (x) => x.status === 'done' || x.status === 'failed');
    assert.equal(j.status, 'done', msgs());
    assert.equal(j.result.warm.rounds.at(-1).kind, 'final');
    assert.equal(j.result.warm.phase, 'done');
    assert.ok(j.result.sourcePoweredOff);
    assert.match(msgs(), /Final sync done/);
    assert.match(msgs(), /Driver and network changes written|VirtIO drivers injected/);
    const taken = (msgs().match(/Snapshot nodelift-\w+ taken|Sync: taking|Final sync: taking/g) ?? []).length;
    const removed = (msgs().match(/Snapshot nodelift-\w+ removed from the source VM/g) ?? []).length;
    assert.ok(removed >= 3, `every copy removes its snapshot (${removed} removed, ${taken} taken)`);
  } finally {
    s.stop();
  }
});

test('warm job: cancel between syncs leaves the source running and removes the job files', { timeout: 300_000 }, async () => {
  const s = await server();
  try {
    const res = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: TARGET, options: { ...OPTS, syncMinutes: 240 } });
    const [{ id }] = await res.json();
    await s.until(id, (x) => x.status === 'syncing' || x.status === 'failed');
    const c = await s.call(`/api/jobs/${id}/cancel`, 'POST');
    assert.ok(c.status < 300, await c.text());
    const j = await s.until(id, (x) => x.status === 'cancelled');
    const msgs = j.log.map((l) => l.msg).join('\n');
    assert.match(msgs, /source VM keeps running/);
    assert.ok(!j.result.sourcePoweredOff);
    const vms = await (await s.call('/api/sources/vc/vms')).json();
    assert.equal(vms.find((v) => v.id === 'vm-101').powerState, 'POWERED_ON');
  } finally {
    s.stop();
  }
});

test('warm job: without CBT change ids the base copy stops with the reason and leaves no snapshot', { timeout: 300_000 }, async () => {
  const s = await server({ VMM_MOCK_NO_CBT: '1' });
  try {
    const res = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: TARGET, options: OPTS });
    const [{ id }] = await res.json();
    const j = await s.until(id, (x) => x.status === 'failed' || x.status === 'syncing');
    assert.equal(j.status, 'failed');
    assert.match(j.error, /Changed Block Tracking id/);
    assert.match(j.log.map((l) => l.msg).join('\n'), /Snapshot nodelift-\w+ removed from the source VM/);
  } finally {
    s.stop();
  }
});

test('warm is refused for imported files and VME sources; a warm dry run checks and touches nothing', async () => {
  const s = await server();
  try {
    const r = await s.call('/api/jobs', 'POST', { sourceId: 'files', vms: [{ id: 'x', name: 'X' }], target: TARGET, options: OPTS });
    assert.equal(r.status >= 400, true);
    assert.match(await r.text(), /move cold/);
    const d = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-105', name: 'MIR-WEB01' }], target: TARGET, options: { ...OPTS, dryRun: true } });
    const [{ id }] = await d.json();
    const j = await s.until(id, (x) => x.status === 'done' || x.status === 'failed');
    assert.equal(j.status, 'done', j.error);
    assert.match(j.log.map((l) => l.msg).join('\n'), /Warm migration: the disks are copied while/);
    assert.equal(j.steps.find((x) => x.id === 'sync').status, 'skipped');
    assert.ok(!j.result.warm, 'nothing was copied');
  } finally {
    s.stop();
  }
});

test('warm job: a node that cannot take the delta stops the cutover before the shutdown, and the job keeps syncing', { timeout: 400_000 }, async () => {
  const s = await server();
  try {
    const res = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: TARGET, options: { ...OPTS, syncMinutes: 240 } });
    const [{ id }] = await res.json();
    await s.until(id, (x) => x.status === 'syncing' || x.status === 'failed');
    const flag = path.join(s.dataDir, 'mock-delta-denied');
    fs.writeFileSync(flag, '1');
    await s.call(`/api/jobs/${id}/cutover`, 'POST');
    let j = await s.until(id, (x) => x.log.some((l) => /Cutover stopped before the source VM was shut down/.test(l.msg)));
    assert.equal(j.status, 'syncing');
    assert.ok(!j.result.sourcePoweredOff);
    assert.equal(j.steps.find((x) => x.id === 'shutdown').status, 'pending');
    let vms = await (await s.call('/api/sources/vc/vms')).json();
    assert.equal(vms.find((v) => v.id === 'vm-101').powerState, 'POWERED_ON', 'the source was not shut down');
    fs.rmSync(flag);
    await s.call(`/api/jobs/${id}/cutover`, 'POST');
    j = await s.until(id, (x) => x.status === 'done' || x.status === 'failed');
    assert.equal(j.status, 'done', j.error);
  } finally {
    s.stop();
  }
});

test('warm job: a node that cannot take the delta stops the job before the base copy', { timeout: 300_000 }, async () => {
  const s = await server();
  try {
    fs.writeFileSync(path.join(s.dataDir, 'mock-delta-denied'), '1');
    const res = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: TARGET, options: OPTS });
    const [{ id }] = await res.json();
    const j = await s.until(id, (x) => x.status === 'failed' || x.status === 'syncing');
    assert.equal(j.status, 'failed');
    assert.match(j.error, /cannot create a file next to/);
    assert.ok(!j.result.warm?.rounds?.length, 'nothing was copied');
    assert.ok(!j.log.some((l) => /Snapshot nodelift-\w+ taken/.test(l.msg)), 'no snapshot was taken');
  } finally {
    s.stop();
  }
});

test('warm cutover: VME says running but its start does nothing; the domain is started with virsh within seconds', { timeout: 400_000 }, async () => {
  const s = await server();
  try {
    const res = await s.call('/api/jobs', 'POST', { sourceId: 'vc', vms: [{ id: 'vm-101', name: 'MIR-APP01' }], target: TARGET, options: { ...OPTS, syncMinutes: 240 } });
    const [{ id }] = await res.json();
    let j = await s.until(id, (x) => x.status === 'syncing' || x.status === 'failed');
    const msgs = () => j.log.map((l) => l.msg).join('\n');
    assert.match(msgs(), /powered off on .* \(its disk is empty/, 'the empty instance is powered off at once');
    assert.ok(!/VME did not stop the instance within 5 minutes/.test(msgs()));
    fs.writeFileSync(path.join(s.dataDir, 'mock-vme-stale'), '1');
    await s.call(`/api/jobs/${id}/cutover`, 'POST');
    j = await s.until(id, (x) => x.status === 'done' || x.status === 'failed');
    assert.equal(j.status, 'done', `${j.error}\n${msgs()}`);
    assert.match(msgs(), /VME did not start domain .* Starting it with virsh/);
    assert.match(msgs(), /started on/);
    const shut = Date.parse(j.log.find((l) => /The source VM is powered off|powered off\./.test(l.msg) && /source/i.test(l.msg))?.t ?? j.log[0].t);
    assert.ok(Date.parse(j.endedAt) - shut < 120_000, 'the cutover after the shutdown takes seconds in the demo, not minutes of waiting for VME');
  } finally {
    s.stop();
  }
});
