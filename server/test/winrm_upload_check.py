"""Runs winrm-run.py's upload against a recording WinRM session (real pywinrm run_ps, no network).
Prints JSON: the longest command line Windows would get, and whether the uploaded file matches. Used by winrm.test.mjs."""
import base64, importlib.util, json, re, sys
import winrm

script_path, size = sys.argv[1], int(sys.argv[2])
spec = importlib.util.spec_from_file_location('w', script_path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)

seen = {'max': 0, 'chunks': [], 'cmds': []}

class Resp:
    status_code, std_out, std_err = 0, b'ok', b''

class Recorder(winrm.Session):
    def __init__(self, *a, **k):
        pass
    def run_cmd(self, command, args=()):
        line = ' '.join([command] + list(args))
        seen['max'] = max(seen['max'], len(line))
        mm = re.match(r'powershell -encodedcommand (\S+)$', line)
        if mm:
            ps = base64.b64decode(mm.group(1)).decode('utf_16_le')
            v = re.search(r"AppendAllText\('[^']*', '([^']*)'\)", ps)
            if v:
                seen['chunks'].append(v.group(1))
            seen['cmds'].append(ps)
        return Resp()

winrm.Session = Recorder
payload = bytes((i * 7) % 256 for i in range(size))
b64 = base64.b64encode(payload).decode()
m.json.load = lambda _f: {'host': 'h', 'username': 'u', 'password': 'p', 'script_name': 'x.ps1', 'script_b64': b64, 'args': []}
r = m.main()
print(json.dumps({'ok': r.get('ok'), 'error': r.get('error'), 'max': seen['max'], 'same': ''.join(seen['chunks']) == b64, 'cmds': seen['cmds']}))
