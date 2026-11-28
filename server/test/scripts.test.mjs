// The agent scripts as the worker sends them: every placeholder filled, and the bash ones really run.
// 0.9.4 shipped a Windows probe whose port stayed empty, so the 443 check always failed.
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

process.env.VMM_MOCK = '1';
process.env.VMM_DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), 'nl-test-'));
const { agentScript, probeScript, fillTemplate } = await import('../dist/agent.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'nl-scripts-'));
const write = (name, body) => { const f = path.join(tmp, name); fs.writeFileSync(f, body); return f; };
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

test('every template is filled completely', () => {
  const all = [
    probeScript('windows', '10.12.130.169', 443), probeScript('linux', '10.12.130.169', 443),
    agentScript('windows', 'https://10.12.130.169', 'key-1').body, agentScript('linux', 'https://10.12.130.169', 'key-1').body,
  ];
  for (const s of all) assert.doesNotMatch(s, /__[A-Z0-9]+__/);
  assert.match(all[0], /^\$p = 443$/m);
  assert.match(all[0], /^\$m = '10\.12\.130\.169'$/m);
  assert.match(all[0], /EndConnect/);
  assert.match(all[1], /^p=443$/m);
});

test('fillTemplate refuses a line that is missing or appears twice', () => {
  assert.throws(() => fillTemplate('a\nb\n', { 'c': 'x' }), /found 0 times/);
  assert.throws(() => fillTemplate('a\na\n', { 'a': 'x' }), /found 2 times/);
  assert.throws(() => fillTemplate('a\n__X__\n', { 'a': 'x' }), /__X__ was not filled/);
  assert.equal(fillTemplate('v=__V__\n', { 'v=__V__': 'v=$&1' }), 'v=$&1\n');
});

// Async runs: a synchronous one would block the fake servers in this same process.
const run = (file) => new Promise((resolve) => {
  execFile('bash', [file], { encoding: 'utf8', timeout: 40_000 }, (err, stdout) => resolve(stdout ?? ''));
});
const freePort = async () => { const s = net.createServer(); const p = await listen(s); await new Promise((r) => s.close(r)); return p; };

test('Linux probe reports an open and a closed port correctly', async () => {
  const srv = net.createServer((s) => s.end());
  const open = await listen(srv);
  const outOpen = await run(write('probe-open.sh', probeScript('linux', '127.0.0.1', open)));
  await new Promise((r) => srv.close(r));
  assert.match(outOpen, /^TCP=yes$/m);
  assert.match(outOpen, /^DNS=yes$/m);
  const outClosed = await run(write('probe-closed.sh', probeScript('linux', '127.0.0.1', await freePort())));
  assert.match(outClosed, /^TCP=no$/m);
});

test('Linux install downloads the Manager script with the key and reports the result', async () => {
  let asked = '';
  const agentBody = "nohup bash -c 'exec -a morphd-nodelift-test sleep 20' >/dev/null 2>&1 &\necho fake agent started\n";
  const srv = http.createServer((req, res) => { asked = req.url; res.end(agentBody); });
  const port = await listen(srv);
  const ok = await run(write('install-ok.sh', agentScript('linux', `http://127.0.0.1:${port}`, 'key-1').body));
  await new Promise((r) => srv.close(r));
  spawnSync('pkill', ['-f', 'morphd-nodelift-test']);
  assert.equal(asked, '/api/server-script/agentInstall?apiKey=key-1');
  assert.match(ok, /^RESULT=ok$/m);
  const fail = await run(write('install-fail.sh', agentScript('linux', `http://127.0.0.1:${await freePort()}`, 'key-1').body));
  assert.match(fail, /^RESULT=fail:Could not download/m);
});

test('bash agent scripts pass bash -n', () => {
  for (const f of ['vme-agent-probe.sh', 'vme-agent-install.sh']) execFileSync('bash', ['-n', path.resolve(import.meta.dirname, '../scripts', f)]);
});
