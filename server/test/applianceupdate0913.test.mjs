// An update also replaces the appliance's own files (console, units), and a failed start or a rollback puts them back.
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const repo = path.resolve(import.meta.dirname, '../..');
const script = path.join(repo, 'scripts', 'apply-update.sh');

function write(file, text, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

// A minimal app tree: the built server (for update-cli verify), its version, and an appliance/rootfs.
function makeApp(dir, version, rootfs) {
  fs.cpSync(path.join(repo, 'server', 'dist'), path.join(dir, 'server', 'dist'), { recursive: true });
  write(path.join(dir, 'server', 'package.json'), JSON.stringify({ name: 'vme-migrator-server', version, type: 'module' }));
  for (const [f, text] of Object.entries(rootfs)) write(path.join(dir, 'appliance', 'rootfs', f), text, f.startsWith('usr/sbin/') ? 0o755 : 0o644);
  // Release files carry their commit time; rsync's size-and-time check would skip a same-size file of the same second.
  const t = new Date(Date.parse('2026-01-01T00:00:00Z') + Number(version.split('.').pop()) * 86400_000);
  for (const f of fs.readdirSync(dir, { recursive: true })) fs.utimesSync(path.join(dir, f), t, t);
  // Linked last: the walk above must not reach into the repo's node_modules.
  fs.symlinkSync(path.join(repo, 'node_modules'), path.join(dir, 'node_modules'));
}

function makeBundle(tmp, version, rootfs, key) {
  const work = path.join(tmp, `b-${version}`);
  makeApp(path.join(work, 'app'), version, rootfs);
  fs.mkdirSync(path.join(work, 'nodelift-update'));
  execFileSync('tar', ['-czf', path.join(work, 'nodelift-update', 'payload.tar.gz'), '-C', work, 'app']);
  const payload = fs.readFileSync(path.join(work, 'nodelift-update', 'payload.tar.gz'));
  const manifest = Buffer.from(JSON.stringify({
    format: 1, product: 'vme-migrator', version, builtAt: new Date().toISOString(), nodeMajor: Number(process.versions.node.split('.')[0]),
    platform: process.platform, arch: process.arch, payloadSha256: crypto.createHash('sha256').update(payload).digest('hex'),
    payloadBytes: payload.length, changes: [],
  }));
  fs.writeFileSync(path.join(work, 'nodelift-update', 'manifest.json'), manifest);
  fs.writeFileSync(path.join(work, 'nodelift-update', 'manifest.sig'), crypto.sign(null, manifest, key).toString('base64') + '\n');
  const nlu = path.join(tmp, `nodelift-update-${version}.nlu`);
  execFileSync('tar', ['-cf', nlu, '-C', work, 'nodelift-update/manifest.json', 'nodelift-update/manifest.sig', 'nodelift-update/payload.tar.gz']);
  return nlu;
}

const OLD = {
  'etc/systemd/system/nodelift-console.service': '[Service]\nExecStart=/usr/bin/python3 -m nodelift_console\n',
  'usr/lib/nodelift/console/nodelift_console/app.py': 'VERSION = "old"\n',
  'usr/sbin/nodelift-firstboot': '#!/bin/sh\necho old\n',
};
const NEW = {
  'etc/systemd/system/nodelift-console.service': '[Service]\nExecStart=/usr/bin/python3 -m nodelift_console\n',
  'usr/lib/nodelift/console/nodelift_console/app.py': 'VERSION = "new"\n',
  'usr/sbin/nodelift-firstboot': '#!/bin/sh\necho new\n',
  'etc/sysctl.d/62-nodelift-new.conf': 'vm.swappiness = 10\n',
};

function setup() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-layer-'));
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  write(path.join(tmp, 'keys', 'test.pub'), publicKey.export({ type: 'spki', format: 'pem' }));
  const app = path.join(tmp, 'opt', 'vme-migrator');
  makeApp(app, '0.9.12', OLD);
  const root = path.join(tmp, 'root');
  for (const [f, text] of Object.entries(OLD)) write(path.join(root, f), text, f.startsWith('usr/sbin/') ? 0o755 : 0o644);
  write(path.join(root, 'etc', 'hostname'), 'nodelift\n');
  const env = {
    ...process.env, NODELIFT_APP_DIR: app, NODELIFT_STATE_DIR: path.join(tmp, 'state'), NODELIFT_NO_SERVICE: '1',
    NODELIFT_APPLIANCE_ROOT: root, VMM_RELEASE_KEYS_DIR: path.join(tmp, 'keys'),
  };
  return { tmp, app, root, env, nlu: makeBundle(tmp, '0.9.13', NEW, privateKey) };
}

const read = (root, f) => fs.readFileSync(path.join(root, f), 'utf8');
const exists = (root, f) => fs.existsSync(path.join(root, f));
const version = (app) => JSON.parse(fs.readFileSync(path.join(app, 'server', 'package.json'), 'utf8')).version;

test('an update writes the new appliance files and a rollback puts the old ones back', () => {
  const { tmp, app, root, env, nlu } = setup();
  try {
    const r = spawnSync('bash', [script, nlu], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(version(app), '0.9.13', r.stdout + r.stderr);
    assert.equal(read(root, 'usr/lib/nodelift/console/nodelift_console/app.py'), 'VERSION = "new"\n');
    assert.equal(read(root, 'etc/sysctl.d/62-nodelift-new.conf'), 'vm.swappiness = 10\n');
    assert.equal(fs.statSync(path.join(root, 'usr/sbin/nodelift-firstboot')).mode & 0o777, 0o755);
    assert.equal(read(root, 'etc/hostname'), 'nodelift\n');

    const bk = path.join(tmp, 'state', 'update', 'backups');
    const backup = fs.readdirSync(bk).find((f) => /^app-0\.9\.12-.*\.tar\.gz$/.test(f));
    const meta = JSON.parse(fs.readFileSync(path.join(bk, backup.replace(/\.tar\.gz$/, '.json')), 'utf8'));
    assert.equal(meta.version, '0.9.12');
    assert.match(meta.layer, /\/layer-0\.9\.12-/);

    const rb = spawnSync('bash', [script, '--rollback', path.join(bk, backup)], { env, encoding: 'utf8' });
    assert.equal(rb.status, 0, rb.stdout + rb.stderr);
    assert.equal(version(app), '0.9.12');
    assert.equal(read(root, 'usr/lib/nodelift/console/nodelift_console/app.py'), 'VERSION = "old"\n');
    assert.equal(read(root, 'usr/sbin/nodelift-firstboot'), '#!/bin/sh\necho old\n');
    assert.equal(exists(root, 'etc/sysctl.d/62-nodelift-new.conf'), false);
    assert.equal(read(root, 'etc/hostname'), 'nodelift\n');

    // Going forward again from the backup the rollback made restores the 0.9.13 files.
    const fwd = fs.readdirSync(bk).find((f) => /^app-0\.9\.13-.*\.tar\.gz$/.test(f));
    const rf = spawnSync('bash', [script, '--rollback', path.join(bk, fwd)], { env, encoding: 'utf8' });
    assert.equal(rf.status, 0, rf.stdout + rf.stderr);
    assert.equal(version(app), '0.9.13');
    assert.equal(read(root, 'usr/lib/nodelift/console/nodelift_console/app.py'), 'VERSION = "new"\n');
    assert.equal(exists(root, 'etc/sysctl.d/62-nodelift-new.conf'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('when the new version does not answer, the app and the appliance files are both restored', () => {
  const { tmp, app, root, env, nlu } = setup();
  try {
    const r = spawnSync('bash', [script, nlu], { env: { ...env, NODELIFT_TEST_FAIL_CHECK: '0.9.13' }, encoding: 'utf8' });
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.equal(version(app), '0.9.12');
    assert.equal(read(root, 'usr/lib/nodelift/console/nodelift_console/app.py'), 'VERSION = "old"\n');
    assert.equal(exists(root, 'etc/sysctl.d/62-nodelift-new.conf'), false);
    const status = JSON.parse(fs.readFileSync(path.join(tmp, 'state', 'update', 'status.json'), 'utf8'));
    assert.equal(status.state, 'rolled-back');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('outside the appliance no system file is touched', () => {
  const { tmp, app, root, env, nlu } = setup();
  try {
    fs.rmSync(path.join(root, 'etc/systemd/system/nodelift-console.service'));
    const r = spawnSync('bash', [script, nlu], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(version(app), '0.9.13');
    assert.equal(read(root, 'usr/lib/nodelift/console/nodelift_console/app.py'), 'VERSION = "old"\n');
    assert.equal(exists(root, 'etc/sysctl.d/62-nodelift-new.conf'), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('--appliance-files writes the installed version\'s files once, for an appliance updated by an older script', () => {
  const { tmp, app, root, env } = setup();
  try {
    fs.rmSync(app, { recursive: true });
    makeApp(app, '0.9.13', NEW);
    const r = spawnSync('bash', [script, '--appliance-files'], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(read(root, 'usr/lib/nodelift/console/nodelift_console/app.py'), 'VERSION = "new"\n');
    assert.equal(read(root, 'etc/sysctl.d/62-nodelift-new.conf'), 'vm.swappiness = 10\n');
    const bk = path.join(tmp, 'state', 'update', 'backups');
    assert.ok(fs.readdirSync(bk).some((f) => /^layer-0\.9\.13-.*\.tar\.gz$/.test(f)), 'the replaced files are saved');
    fs.rmSync(path.join(root, 'etc/systemd/system/nodelift-console.service'));
    const plain = spawnSync('bash', [script, '--appliance-files'], { env, encoding: 'utf8' });
    assert.equal(plain.status, 1);
    assert.match(plain.stderr, /not a Nodelift appliance/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
