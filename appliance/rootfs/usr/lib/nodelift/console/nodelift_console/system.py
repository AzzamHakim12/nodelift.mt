"""What the console reads from and changes on the appliance. Everything runs as root.

RealSystem touches the machine; DemoSystem keeps the same answers in memory so the console can be
shown and tested on any computer (nodelift-console --demo).
"""
from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import time
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path

ENV_FILE = Path('/etc/vme-migrator.env')
APP_DIR = Path('/opt/vme-migrator')
STATE_DIR = Path('/var/lib/vme-migrator')
CONF_DIR = Path('/etc/nodelift')
AUTH_FILE = CONF_DIR / 'console-auth.json'
CONSOLE_CONF = CONF_DIR / 'console.json'
NETPLAN_DIR = Path('/etc/netplan')
NETPLAN_FILE = NETPLAN_DIR / '60-nodelift.yaml'
TIMESYNC_FILE = Path('/etc/systemd/timesyncd.conf.d/60-nodelift.conf')
OS_USER = 'nodelift'
OPS_GROUP = 'nodelift-ops'
SERVICE = 'vme-migrator'
GRUB_PASSWORD = Path('/boot/grub/nodelift-password.cfg')
SSH_OFF_UNIT = 'nodelift-ssh-off'
SSH_OFF_FILE = Path('/run/nodelift/ssh-off-at')
SSH_MINUTES = 30
USER_NAME = re.compile(r'^[a-z][a-z0-9-]{1,30}$')
RESERVED_USERS = {'root', OS_USER, 'daemon', 'bin', 'sys', 'sync', 'games', 'man', 'lp', 'mail', 'news', 'uucp', 'proxy',
                  'www-data', 'backup', 'list', 'irc', 'nobody', 'systemd-network', 'systemd-resolve', 'messagebus', 'sshd', 'admin'}

STEP_LABEL = {
    'preflight': 'Preflight', 'precheck': 'Precheck', 'shutdown': 'Shut down source', 'download': 'Read disk',
    'convert': 'Convert', 'upload': 'Upload image', 'provision': 'Create instance', 'hvm': 'HVM host', 'cleanup': 'Clean up',
}


# ---- validation (shared by both systems) ---------------------------------------------------------

HOST_LABEL = re.compile(r'^(?!-)[A-Za-z0-9-]{1,63}(?<!-)$')


def password_problem(pw: str, again: str) -> str:
    if len(pw) < 10:
        return 'Use at least 10 characters.'
    if pw != pw.strip():
        return 'Do not start or end with a space.'
    if re.search(r'["\\$`]', pw):
        return 'Do not use the characters " \\ $ or `.'
    if pw.lower() in ('nodelift', 'nodelift123', 'password123'):
        return 'Pick a password that is not the product name or a common word.'
    if pw != again:
        return 'The two passwords do not match.'
    return ''


def username_problem(name: str, existing: list[str]) -> str:
    if not USER_NAME.match(name):
        return 'Lowercase letters, digits and -, 2 to 31 characters, starting with a letter.'
    if name in RESERVED_USERS:
        return 'That name is reserved.'
    if name in existing:
        return 'A user with that name exists.'
    return ''


def web_password_hash(pw: str) -> str:
    """The format the web service reads from VMM_ADMIN_PASSWORD_HASH (scrypt:N:r:p:salt:hash)."""
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return f'scrypt:16384:8:1:{salt.hex()}:{dk.hex()}'


def grub_password_hash(pw: str) -> str:
    """Same output as grub-mkpasswd-pbkdf2."""
    salt = secrets.token_bytes(64)
    dk = hashlib.pbkdf2_hmac('sha512', pw.encode(), salt, 10000, 64)
    return f'grub.pbkdf2.sha512.10000.{salt.hex().upper()}.{dk.hex().upper()}'


@dataclass
class User:
    name: str
    admin: bool


def hostname_problem(name: str, domain: str) -> str:
    if not HOST_LABEL.match(name or ''):
        return 'Host name: letters, digits and -, up to 63 characters, not starting or ending with -.'
    if domain and not all(HOST_LABEL.match(p) for p in domain.split('.')):
        return 'Domain: labels of letters, digits and - separated by dots, for example lab.local.'
    if len(name) + 1 + len(domain) > 253:
        return 'Host name and domain together are too long.'
    return ''


@dataclass
class NetConfig:
    nic: str = ''
    dhcp: bool = True
    address: str = ''      # 10.0.0.5/24
    gateway: str = ''
    dns: list[str] = field(default_factory=list)
    search: str = ''
    vlan: int = 0

    def problem(self) -> str:
        if not self.nic:
            return 'Pick a network adapter.'
        if self.vlan and not 1 <= self.vlan <= 4094:
            return 'VLAN ID must be between 1 and 4094, or empty for none.'
        if not self.dhcp:
            try:
                iface = ipaddress.IPv4Interface(self.address)
            except ValueError:
                return 'IP address must look like 10.20.30.40/24 (address and prefix length).'
            if iface.network.prefixlen > 30 or iface.ip in (iface.network.network_address, iface.network.broadcast_address):
                return 'That address is the network or broadcast address of its subnet.'
            if self.gateway:
                try:
                    gw = ipaddress.IPv4Address(self.gateway)
                except ValueError:
                    return 'Gateway must be an IPv4 address.'
                if gw not in iface.network:
                    return f'Gateway {gw} is outside {iface.network}.'
                if gw == iface.ip:
                    return 'The gateway cannot be the appliance address.'
        for d in self.dns:
            try:
                ipaddress.IPv4Address(d)
            except ValueError:
                return f'DNS server "{d}" is not an IPv4 address.'
        if self.search and not all(HOST_LABEL.match(p) for p in self.search.split('.')):
            return 'Search domain must look like lab.local.'
        return ''

    def netplan(self) -> dict:
        """netplan as a dict; written as JSON, which netplan reads as YAML."""
        ip: dict = {'dhcp4': True} if self.dhcp else {'dhcp4': False, 'addresses': [self.address]}
        if not self.dhcp and self.gateway:
            ip['routes'] = [{'to': 'default', 'via': self.gateway}]
        if self.dns or self.search:
            ip['nameservers'] = {**({'addresses': self.dns} if self.dns else {}), **({'search': [self.search]} if self.search else {})}
        net: dict = {'version': 2, 'renderer': 'networkd'}
        if self.vlan:
            net['ethernets'] = {self.nic: {'dhcp4': False, 'dhcp6': False}}
            net['vlans'] = {f'{self.nic}.{self.vlan}': {'id': self.vlan, 'link': self.nic, **ip}}
        else:
            net['ethernets'] = {self.nic: ip}
        return {'network': net}

    @property
    def iface(self) -> str:
        return f'{self.nic}.{self.vlan}' if self.vlan else self.nic

    @staticmethod
    def from_netplan(doc: dict) -> 'NetConfig | None':
        net = (doc or {}).get('network') or {}
        eths = net.get('ethernets') or {}
        vlans = net.get('vlans') or {}
        if vlans:
            name, ip = next(iter(vlans.items()))
            nic, vlan = ip.get('link', ''), int(ip.get('id', 0))
        elif eths:
            nic, ip = next(iter(eths.items()))
            vlan = 0
        else:
            return None
        routes = ip.get('routes') or []
        ns = ip.get('nameservers') or {}
        return NetConfig(
            nic=nic, vlan=vlan, dhcp=bool(ip.get('dhcp4')),
            address=(ip.get('addresses') or [''])[0],
            gateway=next((r.get('via', '') for r in routes if r.get('to') in ('default', '0.0.0.0/0')), ''),
            dns=list(ns.get('addresses') or []), search=(ns.get('search') or [''])[0],
        )


@dataclass
class Nic:
    name: str
    mac: str
    link: bool
    addresses: list[str]


@dataclass
class Check:
    status: str   # OK, WARN, FAIL
    text: str


@dataclass
class RunningJob:
    vm: str
    steps: list[tuple[str, str]]   # (step id, status)


def hash_password(pw: str) -> dict:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=2 ** 14, r=8, p=1, dklen=32)
    return {'scheme': 'scrypt', 'n': 2 ** 14, 'r': 8, 'p': 1, 'salt': salt.hex(), 'hash': dk.hex()}


def check_password(pw: str, rec: dict) -> bool:
    try:
        dk = hashlib.scrypt(pw.encode(), salt=bytes.fromhex(rec['salt']), n=rec['n'], r=rec['r'], p=rec['p'], dklen=32)
        return hmac.compare_digest(dk.hex(), rec['hash'])
    except (KeyError, ValueError):
        return False


def tcp_check(host: str, port: int, timeout: float = 4.0) -> tuple[bool, str]:
    t0 = time.monotonic()
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True, f'{(time.monotonic() - t0) * 1000:.0f} ms'
    except socket.timeout:
        return False, f'no answer within {timeout:.0f} s'
    except OSError as e:
        return False, e.strerror or str(e)


def is_ip(s: str) -> bool:
    try:
        ipaddress.ip_address(s)
        return True
    except ValueError:
        return False


# ---- the real machine ----------------------------------------------------------------------------

def read(p: Path) -> str:
    """sysfs files such as carrier raise an error while the link is down."""
    try:
        return p.read_text().strip()
    except OSError:
        return ''


def run(cmd: list[str], timeout: float = 60, input: str | None = None) -> subprocess.CompletedProcess:
    """Never raises: a missing tool or a timeout comes back as a failed result the screen can show."""
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=timeout, input=input)
    except FileNotFoundError:
        return subprocess.CompletedProcess(cmd, 127, '', f'{cmd[0]} is not installed.')
    except subprocess.TimeoutExpired:
        return subprocess.CompletedProcess(cmd, 124, '', f'{cmd[0]} did not finish within {timeout:.0f} s.')


class RealSystem:
    demo = False

    # identity
    def version(self) -> str:
        try:
            return json.loads((APP_DIR / 'package.json').read_text())['version']
        except (OSError, ValueError, KeyError):
            return 'unknown'

    def hostname(self) -> tuple[str, str]:
        fqdn = socket.getfqdn()
        short = socket.gethostname().split('.')[0]
        domain = fqdn[len(short) + 1:] if fqdn.startswith(short + '.') else ''
        return short, domain

    def env_get(self, key: str) -> str:
        """Last matching line wins, the same rule install.sh uses."""
        val = ''
        try:
            for line in ENV_FILE.read_text().splitlines():
                m = re.match(rf'^{re.escape(key)}="?([^"]*)"?$', line)
                if m:
                    val = m.group(1)
        except OSError:
            pass
        return val

    def env_set(self, key: str, value: str) -> None:
        lines = [l for l in (ENV_FILE.read_text().splitlines() if ENV_FILE.exists() else []) if not l.startswith(f'{key}=')]
        lines.append(f'{key}="{value}"')
        tmp = ENV_FILE.with_suffix('.tmp')
        tmp.write_text('\n'.join(lines) + '\n')
        os.chmod(tmp, 0o600)
        os.replace(tmp, ENV_FILE)

    def env_del(self, key: str) -> None:
        if not ENV_FILE.exists():
            return
        lines = [l for l in ENV_FILE.read_text().splitlines() if not l.startswith(f'{key}=')]
        tmp = ENV_FILE.with_suffix('.tmp')
        tmp.write_text('\n'.join(lines) + '\n')
        os.chmod(tmp, 0o600)
        os.replace(tmp, ENV_FILE)

    def audit(self, msg: str) -> None:
        """Into the journal and auth log, tagged nodelift-console."""
        run(['logger', '-p', 'authpriv.notice', '-t', 'nodelift-console', msg], timeout=5)

    def set_grub_password(self, pw: str) -> None:
        """Editing a boot entry or opening the GRUB shell asks for user nodelift and this password."""
        try:
            tmp = GRUB_PASSWORD.with_suffix('.tmp')
            tmp.write_text(f'password_pbkdf2 {OS_USER} {grub_password_hash(pw)}\n')
            os.chmod(tmp, 0o600)
            os.replace(tmp, GRUB_PASSWORD)
        except OSError:
            pass

    # console settings
    def console_conf(self) -> dict:
        try:
            return json.loads(CONSOLE_CONF.read_text())
        except (OSError, ValueError):
            return {}

    def set_console_conf(self, **kw) -> None:
        conf = {**self.console_conf(), **kw}
        CONF_DIR.mkdir(mode=0o700, exist_ok=True)
        CONSOLE_CONF.write_text(json.dumps(conf))

    def shell_allowed(self) -> bool:
        return self.console_conf().get('shell', True) is not False

    def set_shell_allowed(self, on: bool) -> str:
        self.set_console_conf(shell=on)
        self.audit(f'console shell {"allowed" if on else "turned off"}')
        return ''

    # users
    def users(self) -> list[User]:
        members = set()
        sudo = set()
        try:
            for line in Path('/etc/group').read_text().splitlines():
                parts = line.split(':')
                if len(parts) == 4 and parts[0] == OPS_GROUP:
                    members |= {m for m in parts[3].split(',') if m}
                if len(parts) == 4 and parts[0] == 'sudo':
                    sudo |= {m for m in parts[3].split(',') if m}
        except OSError:
            pass
        members.add(OS_USER)
        return sorted((User(n, n in sudo) for n in members), key=lambda u: (u.name != OS_USER, u.name))

    def add_user(self, name: str, pw: str, admin: bool) -> str:
        groups = f'{OPS_GROUP},sudo' if admin else OPS_GROUP
        r = run(['useradd', '-m', '-s', '/bin/bash', '-G', groups, '-c', 'Nodelift ' + ('admin' if admin else 'operator'), name], timeout=30)
        if r.returncode != 0:
            return f'useradd: {r.stderr.strip()}'
        r = run(['chpasswd'], input=f'{name}:{pw}\n', timeout=20)
        if r.returncode != 0:
            run(['userdel', '-r', name], timeout=30)
            return f'Could not set the password: {r.stderr.strip()}'
        self.audit(f'user {name} added ({"admin, sudo" if admin else "operator, no sudo"})')
        return ''

    def remove_user(self, name: str) -> str:
        if name == OS_USER:
            return f'{OS_USER} is the appliance account and stays.'
        run(['pkill', '-KILL', '-u', name], timeout=10)
        r = run(['userdel', '-r', name], timeout=30)
        if r.returncode not in (0, 12):  # 12: home folder already gone
            return f'userdel: {r.stderr.strip()}'
        self.audit(f'user {name} removed')
        return ''

    def reset_user_password(self, name: str, pw: str) -> str:
        if name == OS_USER:
            return f'Use Change password for {OS_USER}: it is also the console and web password.'
        r = run(['chpasswd'], input=f'{name}:{pw}\n', timeout=20)
        if r.returncode != 0:
            return f'chpasswd: {r.stderr.strip()}'
        self.audit(f'password of user {name} reset')
        return ''

    # updates (signed .nlu bundles, applied by scripts/apply-update.sh)
    def update_files(self) -> list[Path]:
        """Bundles copied to a home folder, newest first, plus one uploaded on the System page."""
        found: dict[str, Path] = {}
        for base in [Path('/root'), *Path('/home').glob('*'), STATE_DIR / 'update']:
            try:
                for f in base.glob('*.nlu'):
                    if f.is_file():
                        found[str(f.resolve())] = f
            except OSError:
                pass
        return sorted(found.values(), key=lambda f: f.stat().st_mtime, reverse=True)

    def verify_update(self, path: Path) -> dict:
        node = shutil.which('node') or '/usr/local/bin/node'
        r = run([node, str(APP_DIR / 'server' / 'dist' / 'update-cli.js'), 'verify', str(path)], timeout=300)
        try:
            return json.loads(r.stdout.strip().splitlines()[-1])
        except (ValueError, IndexError):
            return {'error': r.stderr.strip() or 'The file could not be checked.'}

    def apply_update(self, path: Path) -> int:
        """Runs in the foreground on this terminal (the console screen is stopped by the caller)."""
        self.audit(f'update from {path} started on the console')
        rc = subprocess.call(['bash', str(APP_DIR / 'scripts' / 'apply-update.sh'), str(path)])
        self.audit(f'update from {path} finished with exit code {rc}')
        return rc

    def open_shell(self) -> None:
        """A normal login on this terminal: the user's own account, never root."""
        self.audit('console shell opened (login prompt)')
        subprocess.call(['/bin/login'])
        self.audit('console shell closed')

    def web_url(self) -> str:
        ip = self.primary_ip()
        if not ip:
            return ''
        # What the server reports it listens on (it falls back to HTTP when HTTPS cannot start).
        try:
            st = json.loads((STATE_DIR / 'data' / 'listen.json').read_text())
        except (OSError, ValueError):
            st = None
        if st and st.get('https'):
            port = int(st.get('httpsPort') or 443)
            return f'https://{ip}' if port == 443 else f'https://{ip}:{port}'
        port = (st or {}).get('httpPort') or self.env_get('VMM_PORT') or '8080'
        return f'http://{ip}:{port}'

    def service_state(self) -> str:
        r = run(['systemctl', 'is-active', SERVICE], timeout=10)
        return r.stdout.strip() or 'unknown'

    # password
    def password_set(self) -> bool:
        return AUTH_FILE.exists()

    def verify_password(self, pw: str) -> bool:
        try:
            return check_password(pw, json.loads(AUTH_FILE.read_text()))
        except (OSError, ValueError):
            return False

    def set_password(self, pw: str) -> str:
        """One password for the console, the OS account and the web login. Returns '' or an error."""
        r = run(['chpasswd'], input=f'{OS_USER}:{pw}\n', timeout=20)
        if r.returncode != 0:
            return f'Could not set the password of {OS_USER}: {r.stderr.strip()}'
        run(['passwd', '-u', OS_USER], timeout=10)
        CONF_DIR.mkdir(mode=0o700, exist_ok=True)
        tmp = AUTH_FILE.with_suffix('.tmp')
        tmp.write_text(json.dumps(hash_password(pw)))
        os.chmod(tmp, 0o600)
        os.replace(tmp, AUTH_FILE)
        # The web service gets a hash; the plain password is never written to disk.
        self.env_set('VMM_ADMIN_PASSWORD_HASH', web_password_hash(pw))
        self.env_del('VMM_ADMIN_PASSWORD')
        self.set_grub_password(pw)
        self.audit('appliance password set')
        # The web service stays off until the first password exists, so it is never reachable without a login.
        r = run(['systemctl', 'enable', SERVICE], timeout=30)
        r = run(['systemctl', 'restart', SERVICE], timeout=60)
        if r.returncode != 0:
            return f'Password saved, but the web service did not start: {r.stderr.strip() or r.stdout.strip()}'
        return ''

    # network
    def nics(self) -> list[Nic]:
        out: list[Nic] = []
        try:
            addrs = {a['ifname']: a for a in json.loads(run(['ip', '-j', 'addr'], timeout=10).stdout or '[]')}
        except ValueError:
            addrs = {}
        for d in sorted(Path('/sys/class/net').iterdir()):
            if not (d / 'device').exists():
                continue
            a = addrs.get(d.name, {})
            v4 = [f"{x['local']}/{x['prefixlen']}" for x in a.get('addr_info', []) if x.get('family') == 'inet']
            out.append(Nic(d.name, read(d / 'address'), read(d / 'carrier') == '1', v4))
        return out

    def iface_addresses(self, iface: str) -> list[str]:
        try:
            a = json.loads(run(['ip', '-j', '-4', 'addr', 'show', 'dev', iface], timeout=10).stdout or '[]')
        except ValueError:
            return []
        return [f"{x['local']}/{x['prefixlen']}" for i in a for x in i.get('addr_info', [])]

    def primary_ip(self) -> str:
        try:
            routes = json.loads(run(['ip', '-j', '-4', 'route', 'show', 'default'], timeout=10).stdout or '[]')
            dev = routes[0]['dev'] if routes else ''
        except (ValueError, KeyError, IndexError):
            dev = ''
        for a in (self.iface_addresses(dev) if dev else []) or [x for n in self.nics() for x in n.addresses]:
            return a.split('/')[0]
        return ''

    def default_gateway(self) -> str:
        try:
            routes = json.loads(run(['ip', '-j', '-4', 'route', 'show', 'default'], timeout=10).stdout or '[]')
            return routes[0].get('gateway', '') if routes else ''
        except ValueError:
            return ''

    def dns_servers(self) -> list[str]:
        r = run(['resolvectl', 'dns'], timeout=10)
        found = re.findall(r'(\d+\.\d+\.\d+\.\d+)', r.stdout)
        return list(dict.fromkeys(found))

    def net_config(self) -> NetConfig:
        try:
            cfg = NetConfig.from_netplan(json.loads(NETPLAN_FILE.read_text()))
            if cfg:
                return cfg
        except (OSError, ValueError):
            pass
        nics = self.nics()
        return NetConfig(nic=nics[0].name if nics else '', dhcp=True)

    def apply_network(self, cfg: NetConfig) -> tuple[str, str]:
        """Writes and applies the config. Returns (error, backup) where backup restores the old one."""
        NETPLAN_DIR.mkdir(exist_ok=True)
        backup = ''
        if NETPLAN_FILE.exists():
            backup = str(NETPLAN_FILE) + '.previous'
            shutil.copy2(NETPLAN_FILE, backup)
        # Other netplan files would merge with ours; they move aside once, kept for reference.
        aside = NETPLAN_DIR / 'set-aside-by-nodelift'
        for f in NETPLAN_DIR.glob('*.yaml'):
            if f != NETPLAN_FILE:
                aside.mkdir(exist_ok=True)
                shutil.move(str(f), aside / f.name)
        NETPLAN_FILE.write_text(json.dumps(cfg.netplan(), indent=2) + '\n')
        os.chmod(NETPLAN_FILE, 0o600)
        r = run(['netplan', 'generate'], timeout=60)
        if r.returncode != 0:
            self.restore_network(backup)
            return f'netplan refused the settings: {(r.stderr or r.stdout).strip()[:300]}', ''
        r = run(['netplan', 'apply'], timeout=120)
        if r.returncode != 0:
            self.restore_network(backup)
            return f'netplan apply failed: {(r.stderr or r.stdout).strip()[:300]}', ''
        return '', backup or 'none'

    def restore_network(self, backup: str) -> None:
        if backup and backup != 'none' and Path(backup).exists():
            shutil.copy2(backup, NETPLAN_FILE)
        elif backup == 'none':
            NETPLAN_FILE.unlink(missing_ok=True)
        run(['netplan', 'apply'], timeout=120)

    def keep_network(self, backup: str) -> None:
        if backup and backup != 'none':
            Path(backup).unlink(missing_ok=True)

    # host name
    def set_hostname(self, name: str, domain: str) -> str:
        r = run(['hostnamectl', 'set-hostname', name], timeout=20)
        if r.returncode != 0:
            return r.stderr.strip() or 'hostnamectl failed.'
        fqdn = f'{name}.{domain}' if domain else name
        hosts = [l for l in Path('/etc/hosts').read_text().splitlines() if not l.startswith('127.0.1.1')]
        hosts.insert(1, f'127.0.1.1\t{fqdn} {name}' if domain else f'127.0.1.1\t{name}')
        Path('/etc/hosts').write_text('\n'.join(hosts) + '\n')
        return ''

    # time
    def time_status(self) -> dict:
        r = run(['timedatectl', 'show'], timeout=10)
        kv = dict(l.split('=', 1) for l in r.stdout.splitlines() if '=' in l)
        servers = ''
        try:
            m = re.search(r'^NTP=(.*)$', TIMESYNC_FILE.read_text(), re.M)
            servers = m.group(1).strip() if m else ''
        except OSError:
            pass
        return {'timezone': kv.get('Timezone', 'UTC'), 'synced': kv.get('NTPSynchronized') == 'yes', 'servers': servers}

    def timezones(self) -> list[str]:
        return run(['timedatectl', 'list-timezones'], timeout=10).stdout.split()

    def set_time(self, servers: str, tz: str) -> str:
        TIMESYNC_FILE.parent.mkdir(parents=True, exist_ok=True)
        TIMESYNC_FILE.write_text('[Time]\nNTP=' + ' '.join(servers.replace(',', ' ').split()) + '\n')
        run(['systemctl', 'restart', 'systemd-timesyncd'], timeout=30)
        run(['timedatectl', 'set-ntp', 'true'], timeout=20)
        r = run(['timedatectl', 'set-timezone', tz], timeout=20)
        return '' if r.returncode == 0 else (r.stderr.strip() or f'Unknown time zone {tz}.')

    # service, logs, ssh, power
    def logs(self) -> list[str]:
        r = run(['journalctl', '-u', SERVICE, '-n', '400', '--no-pager', '-o', 'short-iso'], timeout=20)
        return r.stdout.splitlines() or ['The web service has not written anything yet.']

    def restart_service(self) -> str:
        r = run(['systemctl', 'restart', SERVICE], timeout=60)
        return '' if r.returncode == 0 else (r.stderr.strip() or 'systemctl restart failed.')

    def ssh_enabled(self) -> bool:
        return any(run(['systemctl', 'is-enabled', u], timeout=10).stdout.strip() == 'enabled' for u in ('ssh.socket', 'ssh.service'))

    def set_ssh(self, on: bool) -> str:
        run(['systemctl', 'stop', f'{SSH_OFF_UNIT}.timer'], timeout=15)
        SSH_OFF_FILE.unlink(missing_ok=True)
        if on:
            run(['ssh-keygen', '-A'], timeout=60)
            r = run(['systemctl', 'enable', '--now', 'ssh.socket'], timeout=30)
            if r.returncode != 0:
                r = run(['systemctl', 'enable', '--now', 'ssh.service'], timeout=30)
            # SSH turns itself off again; a forgotten open port is the usual way in.
            run(['systemd-run', f'--unit={SSH_OFF_UNIT}', f'--on-active={SSH_MINUTES}min', '--timer-property=AccuracySec=15s',
                 '/bin/sh', '-c', 'systemctl disable --now ssh.socket ssh.service; rm -f ' + str(SSH_OFF_FILE)
                 + '; logger -p authpriv.notice -t nodelift-console "SSH turned off after ' + str(SSH_MINUTES) + ' minutes"'], timeout=15)
            SSH_OFF_FILE.parent.mkdir(parents=True, exist_ok=True)
            SSH_OFF_FILE.write_text(str(int(time.time()) + SSH_MINUTES * 60))
        else:
            run(['systemctl', 'disable', '--now', 'ssh.socket'], timeout=30)
            r = run(['systemctl', 'disable', '--now', 'ssh.service'], timeout=30)
        self.audit(f'SSH turned {"on for " + str(SSH_MINUTES) + " minutes" if on else "off"}')
        return '' if self.ssh_enabled() == on else (r.stderr.strip() or 'systemctl failed.')

    def ssh_off_at(self) -> str:
        try:
            return datetime.fromtimestamp(int(SSH_OFF_FILE.read_text())).strftime('%H:%M')
        except (OSError, ValueError):
            return ''

    def power(self, action: str) -> None:
        run(['systemctl', 'poweroff' if action == 'off' else 'reboot'], timeout=30)

    # what the web app knows (read-only, no secrets)
    def state(self) -> dict:
        try:
            return json.loads((STATE_DIR / 'data' / 'state.json').read_text())
        except (OSError, ValueError):
            return {}

    def running_jobs(self) -> list[RunningJob]:
        return [RunningJob(j.get('vmName', '?'), [(s.get('id', ''), s.get('status', '')) for s in j.get('steps', [])])
                for j in self.state().get('jobs', []) if j.get('status') == 'running']

    def kit_labels(self) -> tuple[str, str]:
        active = self.state().get('kitActive') or {}
        out = []
        for kind in ('kit', 'virtio'):
            label = 'Bundled with the app'
            vid = active.get(kind)
            if vid:
                try:
                    label = json.loads((STATE_DIR / 'kit-versions' / kind / vid / 'meta.json').read_text())['label']
                except (OSError, ValueError, KeyError):
                    pass
            out.append(label)
        return out[0], out[1]

    def connection_targets(self) -> list[tuple[str, str, int]]:
        """(label, host, port) for every connection saved in the web app."""
        st = self.state()
        out: list[tuple[str, str, int]] = []
        for s in st.get('sources') or []:
            out.append(('vCenter' if s.get('kind') == 'vcenter' else 'ESXi', s.get('host', ''), 443))
        vme = (st.get('vme') or {}).get('url', '')
        m = re.match(r'^https?://([^/:]+)(?::(\d+))?', vme)
        if m:
            out.append(('VME Manager', m.group(1), int(m.group(2) or 443)))
        for h in st.get('hvmHosts') or []:
            out.append(('HVM host', h.get('host', ''), int(h.get('port') or 22)))
        return [t for t in out if t[1]]

    def ping(self, host: str) -> tuple[bool, str]:
        r = run(['ping', '-c', '2', '-W', '2', '-n', host], timeout=15)
        m = re.search(r'(\d+) received', r.stdout)
        return r.returncode == 0, f'{m.group(1) if m else 0} of 2 replies'

    def resolve(self, name: str) -> tuple[bool, str]:
        try:
            ips = sorted({a[4][0] for a in socket.getaddrinfo(name, None, socket.AF_INET)})
            return True, ', '.join(ips[:3])
        except socket.gaierror as e:
            return False, e.strerror or 'not found'

    def tcp(self, host: str, port: int) -> tuple[bool, str]:
        return tcp_check(host, port)

    def now(self) -> str:
        return datetime.now().astimezone().strftime('%d %b %Y %H:%M %Z')


# ---- demo -----------------------------------------------------------------------------------------

class DemoSystem(RealSystem):
    """Same answers as a configured appliance, nothing on the machine changes."""
    demo = True

    def __init__(self, fresh: bool = False):
        self._pw = None if fresh else hash_password('demo-password-1')
        self._host = ('nodelift-01', 'lab.local')
        self._net = NetConfig(nic='ens192', dhcp=False, address='10.20.30.40/24', gateway='10.20.30.1', dns=['10.20.30.10', '10.20.30.11'], search='lab.local')
        self._ssh = False
        self._time = {'timezone': 'Asia/Jakarta', 'synced': True, 'servers': '10.20.30.10'}
        self._service = 'active' if not fresh else 'inactive'

    def version(self): return '0.7.0'
    def web_url(self): return 'https://10.20.30.40'
    def hostname(self): return self._host
    def env_get(self, key): return '8080' if key == 'VMM_PORT' else ''
    def service_state(self): return self._service
    def password_set(self): return self._pw is not None
    def verify_password(self, pw): return bool(self._pw) and check_password(pw, self._pw)

    def set_password(self, pw):
        time.sleep(0.4)
        self._pw = hash_password(pw)
        self._service = 'active'
        return ''

    def nics(self):
        return [Nic('ens192', '00:50:56:9a:41:07', True, [self._net.address or '10.20.30.40/24']), Nic('ens224', '00:50:56:9a:41:08', False, [])]

    def iface_addresses(self, iface): return [self._net.address or '10.20.30.40/24']
    def primary_ip(self): return (self._net.address or '10.20.30.40/24').split('/')[0]
    def default_gateway(self): return self._net.gateway or '10.20.30.1'
    def dns_servers(self): return self._net.dns or ['10.20.30.10']
    def net_config(self): return NetConfig(**{**self._net.__dict__, 'dns': list(self._net.dns)})

    def apply_network(self, cfg):
        time.sleep(0.5)
        self._prev, self._net = self._net, cfg
        return '', 'demo'

    def restore_network(self, backup):
        self._net = getattr(self, '_prev', self._net)

    def keep_network(self, backup): pass

    def set_hostname(self, name, domain):
        self._host = (name, domain)
        return ''

    def time_status(self): return dict(self._time)
    def timezones(self): return ['Asia/Jakarta', 'Asia/Makassar', 'Asia/Jayapura', 'Asia/Singapore', 'UTC']

    def set_time(self, servers, tz):
        if tz not in self.timezones():
            return f'Unknown time zone {tz}.'
        self._time.update(servers=servers, timezone=tz)
        return ''

    def logs(self):
        return [
            '2026-10-23T10:02:11+07:00 nodelift-01 node[812]: Nodelift Migration Tools 0.7.0 on http://0.0.0.0:8080',
            '2026-10-23T10:14:40+07:00 nodelift-01 node[812]: job 3f2a91c0 MIR-SAP11: preflight OK',
            '2026-10-23T10:15:02+07:00 nodelift-01 node[812]: job 3f2a91c0 MIR-SAP11: precheck kit Kit 1.2, OK 9 WARN 1',
            '2026-10-23T10:21:37+07:00 nodelift-01 node[812]: job 3f2a91c0 MIR-SAP11: converting disk 1 of 2, 41%',
        ]

    def restart_service(self):
        time.sleep(0.3)
        return ''

    def ssh_enabled(self): return self._ssh

    def set_ssh(self, on):
        self._ssh = on
        return ''

    def power(self, action): pass

    def audit(self, msg): pass
    def set_grub_password(self, pw): pass
    def env_del(self, key): pass

    def console_conf(self): return getattr(self, '_conf', {})

    def set_console_conf(self, **kw): self._conf = {**self.console_conf(), **kw}

    def users(self):
        return [User(OS_USER, True)] + [User(n, a) for n, a in sorted(getattr(self, '_users', {'budi': False}).items())]

    def add_user(self, name, pw, admin):
        self._users = {**getattr(self, '_users', {'budi': False}), name: admin}
        return ''

    def remove_user(self, name):
        if name == OS_USER:
            return f'{OS_USER} is the appliance account and stays.'
        self._users = {k: v for k, v in getattr(self, '_users', {'budi': False}).items() if k != name}
        return ''

    def reset_user_password(self, name, pw):
        return f'Use Change password for {OS_USER}: it is also the console and web password.' if name == OS_USER else ''

    def ssh_off_at(self): return '11:11' if self._ssh else ''

    def update_files(self): return [Path('/home/nodelift/nodelift-update-0.9.2.nlu')]

    def verify_update(self, path):
        return {'version': '0.9.2', 'current': self.version(), 'builtAt': '2026-10-25T09:00:00Z', 'signedBy': 'hfzhakim.pub', 'sizeBytes': 92 * 1024 * 1024,
                'direction': 'newer', 'changes': ['Demo bundle: nothing is installed.']}

    def apply_update(self, path): return 0

    def running_jobs(self):
        if os.environ.get('NODELIFT_DEMO_IDLE'):  # demo without a running job, to walk the update dialog
            return []
        return [RunningJob('MIR-SAP11', [('preflight', 'done'), ('precheck', 'warning'), ('shutdown', 'done'), ('download', 'done'),
                                         ('convert', 'running'), ('upload', 'pending'), ('provision', 'pending'), ('hvm', 'pending'), ('cleanup', 'pending')])]

    def kit_labels(self): return 'Kit 1.2', 'virtio-win 0.1.285 (bundled)'

    def connection_targets(self):
        return [('vCenter', 'vcenter.lab.local', 443), ('VME Manager', 'vme-manager.lab.local', 443), ('HVM host', '10.20.30.61', 22)]

    def ping(self, host):
        time.sleep(0.2)
        return True, '2 of 2 replies'

    def resolve(self, name):
        time.sleep(0.1)
        return (True, '10.20.30.21') if name != 'vme-manager.lab.local' else (True, '10.20.30.50')

    def tcp(self, host, port):
        time.sleep(0.2)
        return (False, 'no answer within 4 s') if port == 22 else (True, '3 ms')

    def now(self): return '23 Oct 2026 10:41 WIB'
