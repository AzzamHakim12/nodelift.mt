// NTLM needs MD4, which OpenSSL 3 disables: winrm-run.py carries its own (RFC 1320 test vectors).
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

const script = path.resolve(import.meta.dirname, '../scripts/winrm-run.py');
const py = `
import importlib.util, json, sys, hashlib
spec = importlib.util.spec_from_file_location('w', sys.argv[1]); m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
v = {'': '31d6cfe0d16ae931b73c59d7e0c089c0', 'abc': 'a448017aaf21d8525fc10ae87aa6729d', 'message digest': 'd9130a8164549fe818874806e1c7014b',
     '1234567890' * 8: 'e33b4ddc9c38f2199c3e7b164fcc0536'}
out = {k: m.MD4(k.encode()).hexdigest() == h for k, h in v.items()}
m.ensure_md4()
out['hashlib'] = hashlib.new('md4', b'abc').hexdigest() == 'a448017aaf21d8525fc10ae87aa6729d'
out['ntlm'] = hashlib.new('md4', 'password'.encode('utf-16-le')).hexdigest() == '8846f7eaee8fb117ad06bdd830b7586c'
print(json.dumps(out))
`;

test('MD4 matches RFC 1320 and serves hashlib.new("md4")', () => {
  const r = JSON.parse(execFileSync('python3', ['-I', '-c', py, script], { encoding: 'utf8' }));
  for (const [k, ok] of Object.entries(r)) assert.equal(ok, true, `MD4 check failed: ${k}`);
});
