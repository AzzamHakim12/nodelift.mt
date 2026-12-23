#!/usr/bin/env python3
"""Run a kit PowerShell script on a Windows VM over WinRM (port 5985, NTLM with message encryption).

Reads one JSON object on stdin:
  {"host", "port", "username", "password", "script_name", "script_b64", "args": [..]}
Prints one JSON object on stdout: {"ok", "code", "output"} or {"ok": false, "error", "kind"}.
The script is uploaded in base64 chunks to C:\\Windows\\Temp\\nodelift\\ and removed afterwards.
"""
import base64
import hashlib
import json
import struct
import sys

DIR = r'C:\Windows\Temp\nodelift'
CMD_LIMIT = 8000   # Windows allows 8191 characters on a command line
CHUNK = 2000


class MD4:
    """MD4 (RFC 1320) for NTLM. OpenSSL 3 (Ubuntu 22.04 and later) disables it, so the winrm library fails with
    "unsupported hash type md4" before it can log in. Used only when hashlib has no md4."""
    name = 'md4'
    digest_size = 16
    block_size = 64

    def __init__(self, data=b''):
        self._h = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476]
        self._buf = b''
        self._len = 0
        self.update(data)

    def update(self, data):
        data = bytes(data)
        self._len += len(data)
        self._buf += data
        while len(self._buf) >= 64:
            self._block(self._buf[:64])
            self._buf = self._buf[64:]

    def _block(self, chunk):
        x = struct.unpack('<16I', chunk)
        a, b, c, d = self._h
        rol = lambda v, s: ((v << s) | (v >> (32 - s))) & 0xFFFFFFFF
        for i in range(16):
            k, s = i, (3, 7, 11, 19)[i % 4]
            f = (b & c) | (~b & d)
            a, b, c, d = d, rol((a + f + x[k]) & 0xFFFFFFFF, s), b, c
        for i in range(16):
            k, s = (0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15)[i], (3, 5, 9, 13)[i % 4]
            g = (b & c) | (b & d) | (c & d)
            a, b, c, d = d, rol((a + g + x[k] + 0x5A827999) & 0xFFFFFFFF, s), b, c
        for i in range(16):
            k, s = (0, 8, 4, 12, 2, 10, 6, 14, 1, 9, 5, 13, 3, 11, 7, 15)[i], (3, 9, 11, 15)[i % 4]
            h = b ^ c ^ d
            a, b, c, d = d, rol((a + h + x[k] + 0x6ED9EBA1) & 0xFFFFFFFF, s), b, c
        self._h = [(v + w) & 0xFFFFFFFF for v, w in zip(self._h, (a, b, c, d))]

    def copy(self):
        c = MD4()
        c._h, c._buf, c._len = list(self._h), self._buf, self._len
        return c

    def digest(self):
        c = self.copy()
        n = c._len
        c.update(b'\x80' + b'\x00' * ((55 - n) % 64) + struct.pack('<Q', n * 8))
        return struct.pack('<4I', *c._h)

    def hexdigest(self):
        return self.digest().hex()


def ensure_md4():
    try:
        hashlib.new('md4')
        return
    except ValueError:
        pass
    original = hashlib.new

    def new(name, data=b'', **kw):
        if str(name).lower() == 'md4':
            return MD4(data)
        return original(name, data, **kw)
    hashlib.new = new


def main():
    cfg = json.load(sys.stdin)
    ensure_md4()
    try:
        import winrm
    except ImportError:
        return {'ok': False, 'kind': 'setup', 'error': 'The python3-winrm package is missing on the worker. Run install.sh again.'}
    name = cfg['script_name']
    if not name.replace('-', '').replace('.', '').isalnum():
        return {'ok': False, 'kind': 'setup', 'error': f'Unexpected script name {name!r}.'}
    dest = f'{DIR}\\{name}'
    s = winrm.Session(f"http://{cfg['host']}:{int(cfg.get('port') or 5985)}/wsman",
                      auth=(cfg['username'], cfg['password']), transport='ntlm', message_encryption='auto')

    def ps(cmd):
        # run_ps sends "powershell -encodedcommand <base64 of UTF-16>", about 2.7 times the length of cmd; Windows
        # refuses a command line over 8191 characters.
        if 27 + 4 * ((len(cmd.encode('utf_16_le')) + 2) // 3) > CMD_LIMIT:
            raise RuntimeError(f'Nodelift built a WinRM command of {len(cmd)} characters, too long for Windows.')
        r = s.run_ps(cmd)
        if r.status_code != 0:
            raise RuntimeError((r.std_err or r.std_out).decode('utf-8', 'replace').strip()[-600:])
        return r.std_out.decode('utf-8', 'replace')

    try:
        ps(f"New-Item -ItemType Directory -Force -Path '{DIR}' | Out-Null; Remove-Item '{dest}*' -Force -ErrorAction SilentlyContinue")
    except Exception as e:  # first call: connection and login problems show up here
        msg = str(e)
        if 'unsupported hash type' in msg or 'digital envelope' in msg:
            kind = 'worker'
        elif any(k in msg for k in ('401', 'credentials were rejected', 'Unauthorized')):
            kind = 'auth'
        else:
            kind = 'connect'
        return {'ok': False, 'kind': kind, 'error': msg}
    try:
        data = cfg['script_b64']
        # Base64 is safe inside single quotes. A 2000-character piece becomes a command line of about 5600 characters.
        # AppendAllText, not Add-Content -NoNewline: that parameter needs PowerShell 5 (2012 R2 has 4, 2008 R2 has 2).
        for i in range(0, len(data), CHUNK):
            ps(f"[IO.File]::AppendAllText('{dest}.b64', '{data[i:i + CHUNK]}')")
        ps(f"[IO.File]::WriteAllBytes('{dest}', [Convert]::FromBase64String([IO.File]::ReadAllText('{dest}.b64'))); Remove-Item '{dest}.b64' -Force")
        args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', dest] + [str(a) for a in cfg.get('args', [])]
        r = s.run_cmd('powershell.exe', args)
        out = r.std_out.decode('utf-8', 'replace') + r.std_err.decode('utf-8', 'replace')
        return {'ok': True, 'code': r.status_code, 'output': out}
    except Exception as e:
        return {'ok': False, 'kind': 'run', 'error': str(e)}
    finally:
        try:
            s.run_ps(f"Remove-Item '{DIR}' -Recurse -Force -ErrorAction SilentlyContinue")
        except Exception:
            pass


if __name__ == '__main__':
    print(json.dumps(main()))
