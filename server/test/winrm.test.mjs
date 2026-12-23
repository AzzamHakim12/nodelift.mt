// WinRM upload: pywinrm turns each command into UTF-16 base64 (about 2.7 times longer), and Windows refuses a
// command line over 8191 characters. 0.9.5 sent 10895 and the agent install failed with "command line is too long".
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const helper = path.resolve(import.meta.dirname, '../scripts/winrm-run.py');
const check = path.resolve(import.meta.dirname, 'winrm_upload_check.py');
const hasWinrm = spawnSync('python3', ['-c', 'import winrm']).status === 0;

for (const size of [300, 3700, 60_000]) {
  test(`WinRM upload of a ${size}-byte script stays under the Windows command-line limit`, { skip: !hasWinrm && 'python3-winrm not installed' }, () => {
    const r = JSON.parse(execFileSync('python3', [check, helper, String(size)], { encoding: 'utf8' }));
    assert.equal(r.ok, true, r.error);
    assert.ok(r.max <= 8191, `longest command line ${r.max} characters`);
    assert.equal(r.same, true, 'the file put together in the VM differs from the script');
  });
}

// 0.9.12: Add-Content -NoNewline failed on Server 2012 R2 (PowerShell 4) in the lab, so every WinRM run failed there.
test('WinRM upload commands use nothing newer than PowerShell 2', { skip: !hasWinrm && 'python3-winrm not installed' }, () => {
  const r = JSON.parse(execFileSync('python3', [check, helper, '5000'], { encoding: 'utf8' }));
  assert.equal(r.ok, true, r.error);
  assert.ok(r.cmds.length >= 3, 'no upload commands were recorded');
  for (const c of r.cmds) {
    assert.doesNotMatch(c, /-NoNewline|-AsByteStream|Get-CimInstance|ConvertFrom-Json|\[ordered\]/, c.slice(0, 200));
  }
});
