// The same release key saved under two names is trusted once.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

test('releaseKeys lists one key once, whatever its file names', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-keys-'));
  fs.copyFileSync(path.resolve(import.meta.dirname, '../../release-keys/nodelift-2026.pub'), path.join(dir, 'old-name.pub'));
  const out = execFileSync(process.execPath, ['-e', "import('./dist/update.js').then((m) => console.log(JSON.stringify(m.releaseKeys().map((k) => k.name))))"],
    { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, VMM_RELEASE_KEYS_DIR: dir }, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), ['old-name.pub']);
});
