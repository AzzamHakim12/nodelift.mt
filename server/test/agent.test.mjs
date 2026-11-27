// The server's apiKey must never reach run output; the install scripts must quote what they are given.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { agentInstall, agentScript } = await import('../dist/agent.js');
const { MockVme } = await import('../dist/mock.js');

test('agent install in demo mode succeeds and never prints the apiKey', async () => {
  const lines = [];
  const vme = new MockVme();
  const account = { id: 'w', name: 'win', os: 'windows', username: 'Administrator', password: 'x' };
  const out = await agentInstall({ vme, serverId: 801, account, mode: 'install', say: (l) => lines.push(l) });
  assert.equal(out.installed, true);
  assert.ok(!lines.join('\n').includes('demo-api-key-0000'), 'apiKey leaked into the output');
});

test('a wrong password ends as a FAIL line, not an exception', async () => {
  const lines = [];
  const account = { id: 'w', name: 'win', os: 'windows', username: 'Administrator', password: 'salah' };
  const out = await agentInstall({ vme: new MockVme(), serverId: 801, account, mode: 'check', say: (l) => lines.push(l) });
  assert.equal(out.installed, false);
  assert.match(lines.join('\n'), /\[FAIL\]\s+Login/);
});

test('install scripts quote the Manager URL and the key', () => {
  const w = agentScript('windows', "https://m.local/a'b", "k'ey").body;
  assert.match(w, /\$Manager = 'https:\/\/m\.local\/a''b'/);
  assert.match(w, /\$ApiKey = 'k''ey'/);
  const l = agentScript('linux', 'https://m.local', "k'ey").body;
  assert.match(l, /K='k'\\''ey'/);
});
