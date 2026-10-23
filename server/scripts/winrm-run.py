#!/usr/bin/env python3
"""Run a kit PowerShell script on a Windows VM over WinRM (port 5985, NTLM with message encryption).

Reads one JSON object on stdin:
  {"host", "port", "username", "password", "script_name", "script_b64", "args": [..]}
Prints one JSON object on stdout: {"ok", "code", "output"} or {"ok": false, "error", "kind"}.
The script is uploaded in base64 chunks to C:\\Windows\\Temp\\nodelift\\ and removed afterwards.
"""
import base64
import json
import sys

DIR = r'C:\Windows\Temp\nodelift'


def main():
    cfg = json.load(sys.stdin)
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
        r = s.run_ps(cmd)
        if r.status_code != 0:
            raise RuntimeError((r.std_err or r.std_out).decode('utf-8', 'replace').strip()[-600:])
        return r.std_out.decode('utf-8', 'replace')

    try:
        ps(f"New-Item -ItemType Directory -Force -Path '{DIR}' | Out-Null; Remove-Item '{dest}*' -Force -ErrorAction SilentlyContinue")
    except Exception as e:  # first call: connection and login problems show up here
        msg = str(e)
        kind = 'auth' if any(k in msg for k in ('401', 'credentials were rejected', 'Unauthorized')) else 'connect'
        return {'ok': False, 'kind': kind, 'error': msg}
    try:
        data = cfg['script_b64']
        # Base64 is safe inside single quotes; 4000 characters keep each command well under the command-line limit.
        for i in range(0, len(data), 4000):
            ps(f"Add-Content -Path '{dest}.b64' -Value '{data[i:i + 4000]}' -NoNewline")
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
