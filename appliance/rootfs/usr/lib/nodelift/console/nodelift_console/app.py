"""The appliance console on tty1: status at a glance, F2 for settings, F12 to shut down or restart.

Design: DESIGN.md (paper-and-ink). Hairlines, no shadows, ink text, one accent for "where you are"
(the focused item) and the web address. Status words always carry their meaning in text, never in
colour alone. Dial: ENERGY 1 / RHYTHM 1 / MOTION 1 (the only motion is the network revert countdown).
"""
from __future__ import annotations

import json
import os
import subprocess
import sys
import time

import urwid

from . import theme as th
from .system import OS_USER, SSH_MINUTES, STEP_LABEL, Check, NetConfig, hostname_problem, is_ip, password_problem, username_problem

IDLE_SIGN_OUT = 300
REVERT_AFTER = 60
LABEL_W = 18
FIELD_W = 40


# ---- small building blocks ----------------------------------------------------------------------

class Btn(urwid.Button):
    button_left = urwid.Text(' ')
    button_right = urwid.Text(' ')


def button(label: str, on_press) -> urwid.Widget:
    b = Btn(label, on_press=lambda _b: on_press())
    return urwid.AttrMap(b, 'button', 'focus')


class ButtonRow(urwid.Columns):
    """Arriving on a row of buttons with the arrow keys always lands on the first one (the main action),
    whatever column the cursor was in on the row above. Left and right still move between buttons."""

    def move_cursor_to_coords(self, size, col, row):
        if self.contents:
            self.focus_position = 0
        return True


def buttons(*items: urwid.Widget) -> urwid.Widget:
    cols = []
    for it in items:
        label = it.original_widget.get_label() if hasattr(it.original_widget, 'get_label') else ''
        cols.append(('fixed', len(label) + 4, it))
    return ButtonRow(cols, dividechars=2)


class Field(urwid.WidgetWrap):
    def __init__(self, label: str, value: str = '', mask: str | None = None, hint: str = '', width: int = FIELD_W):
        self.edit = urwid.Edit('', value, mask=mask)
        row = urwid.Columns([('fixed', LABEL_W, urwid.Text(('muted', label))), ('fixed', width, urwid.AttrMap(self.edit, 'field', 'field_focus'))], dividechars=1)
        parts = [row] + ([urwid.Columns([('fixed', LABEL_W, urwid.Text('')), urwid.Text(('muted', hint))], dividechars=1)] if hint else [])
        super().__init__(urwid.Pile(parts))

    @property
    def value(self) -> str:
        return self.edit.get_edit_text().strip()

    @property
    def raw(self) -> str:
        return self.edit.get_edit_text()


def row(label: str, value, style: str = 'body') -> urwid.Widget:
    return urwid.Columns([('fixed', LABEL_W, urwid.Text(('muted', label))), urwid.Text((style, value) if isinstance(value, str) else value)], dividechars=1)


def gap(n: int = 1) -> urwid.Widget:
    return urwid.Divider(' ', top=0, bottom=n - 1)


def hairline() -> urwid.Widget:
    return urwid.AttrMap(urwid.Divider('─'), 'line')


def check_line(c: Check) -> urwid.Widget:
    style = {'OK': 'ok', 'WARN': 'warn', 'FAIL': 'bad'}[c.status]
    return urwid.Columns([('fixed', 6, urwid.Text((style, c.status))), urwid.Text(c.text)], dividechars=1)


def pipeline(steps: list[tuple[str, str]]) -> list:
    """The pipeline strip from the web app: one segment per step, filled by status."""
    glyph = {'done': ('step_done', '█'), 'warning': ('step_done', '█'), 'skipped': ('step_todo', '▒'), 'running': ('step_run', '█'),
             'failed': ('step_fail', '█'), 'pending': ('step_todo', '░')}
    return [glyph.get(st, ('step_todo', '░')) for _, st in steps]


class MenuItem(urwid.WidgetWrap):
    def __init__(self, label: str, key: str):
        self.key = key
        super().__init__(urwid.AttrMap(urwid.SelectableIcon(f' {label}', 0), 'menu', 'focus'))


# ---- the application -----------------------------------------------------------------------------

class Console:
    def __init__(self, system, vt: bool):
        self.sys = system
        self.vt = vt
        self.signed_in = False
        self.last_key = time.monotonic()
        self.fails = 0
        self.locked_until = 0.0
        self.home_alarm = None
        self.overlay_on = False
        self.theme = self._load_theme()
        self.on_key = None
        self.h_left = urwid.Text('')
        self.h_right = urwid.Text('', align='right')
        self.header = urwid.Columns([self.h_left, ('pack', self.h_right)])
        self.footer_keys = urwid.Text('')
        footer = urwid.Pile([hairline(), urwid.Columns([self.footer_keys, ('pack', urwid.Text(('muted', 'Tool idea by hfzhakim')))])])
        self.body = urwid.WidgetPlaceholder(urwid.SolidFill(' '))
        frame = urwid.Frame(urwid.Padding(self.body, left=2, right=2),
                            header=urwid.Pile([urwid.Padding(self.header, left=2, right=2), urwid.Padding(hairline(), left=2, right=2), gap()]),
                            footer=urwid.Padding(footer, left=2, right=2))
        self.base = urwid.AttrMap(frame, 'body')
        self.top = urwid.WidgetPlaceholder(self.base)
        self.loop = urwid.MainLoop(self.top, th.URWID_PALETTE, unhandled_input=self.unhandled, handle_mouse=False,
                                   input_filter=self.input_filter)
        self.loop.screen.set_terminal_properties(colors=16)

    # theme
    def _load_theme(self) -> str:
        t = self.sys.console_conf().get('theme', 'ink')
        return t if t in th.TOKENS else 'ink'

    def apply_theme(self, name: str, save: bool = False):
        self.theme = name
        if self.vt:
            sys.stdout.write(th.vt_palette(name))
            sys.stdout.flush()
        if save:
            self.sys.set_console_conf(theme=name)
        try:
            self.loop.screen.clear()
        except AttributeError:
            pass

    # plumbing
    def input_filter(self, keys, raw):
        self.last_key = time.monotonic()
        # Tab walks the form like the arrow keys do; urwid lists only know the arrows.
        return [{'tab': 'down', 'shift tab': 'up'}.get(k, k) if isinstance(k, str) else k for k in keys]

    def keys(self, *pairs: tuple[str, str]):
        parts: list = []
        for k, text in pairs:
            parts += [('key', k), f' {text}   ']
        self.footer_keys.set_text(parts or '')

    def set_header(self, crumb: str = ''):
        name, _ = self.sys.hostname()
        self.h_left.set_text([('title', 'Nodelift Migration Tools'), ('muted', f'   {crumb}' if crumb else '')])
        self.h_right.set_text(('muted', f'{name}   {self.sys.version()}'))

    def show(self, widget: urwid.Widget, crumb: str = ''):
        self.close_overlay()
        self.set_header(crumb)
        self.body.original_widget = widget

    def overlay(self, title: str, content: list[urwid.Widget], width: int = 64):
        box = urwid.LineBox(urwid.Padding(urwid.Pile(content), left=1, right=1), title=title, title_attr='title',
                            tlcorner='┌', tline='─', lline='│', trcorner='┐', blcorner='└', rline='│', bline='─', brcorner='┘')
        self.top.original_widget = urwid.Overlay(urwid.AttrMap(box, 'body'), self.base, 'center', ('relative', 90) if width > 90 else width,
                                                 'middle', 'pack', min_width=40)
        self.overlay_on = True

    def close_overlay(self):
        self.top.original_widget = self.base
        self.overlay_on = False

    def redraw(self):
        try:
            self.loop.draw_screen()
        except Exception:
            pass

    def unhandled(self, key):
        if not isinstance(key, str):
            return
        if key == 'esc' and self.overlay_on:
            self.close_overlay()
            return
        handler = getattr(self, 'on_key', None)
        if handler:
            handler(key)

    def tick(self, loop=None, _data=None):
        if self.signed_in and time.monotonic() - self.last_key > IDLE_SIGN_OUT:
            self.sign_out()
        self.loop.set_alarm_in(5, self.tick)

    def run(self):
        self.apply_theme(self.theme)
        self.home()
        self.loop.set_alarm_in(5, self.tick)
        try:
            self.loop.run()
        finally:
            if self.vt:
                sys.stdout.write(th.VT_RESET)
                sys.stdout.flush()

    # ---- home -------------------------------------------------------------------------------------
    def home(self):
        self.signed_in = False
        if not self.sys.password_set():
            return self.setup()
        self.on_key = self.home_key
        self.keys(('F2', 'Configure'), ('F12', 'Shut down or restart'))
        self.render_home()

    def render_home(self, _loop=None, _data=None):
        if self.signed_in or self.on_key != self.home_key:
            return
        if self.overlay_on:
            # The sign-in dialog is open over the home screen: refresh later, never under someone typing.
            self.home_alarm = self.loop.set_alarm_in(5, self.render_home)
            return
        s = self.sys
        url = s.web_url()
        name, domain = s.hostname()
        cfg = s.net_config()
        addrs = s.iface_addresses(cfg.iface) if cfg.nic else []
        t = s.time_status()
        svc = s.service_state()
        kit, drivers = s.kit_labels()
        lines: list[urwid.Widget] = [
            urwid.Text(('muted', 'Open in a browser')),
            urwid.Text(('link', url) if url else ('warn', 'No IPv4 address yet. Press F2, then Configure network.')),
            gap(),
        ]
        if svc != 'active':
            lines += [urwid.Text(('warn', f'The web service is {svc}. Press F2, then Restart the web service, or View the service log.')), gap()]
        net = f"{cfg.iface}  {', '.join(addrs) or 'no address'}  {'DHCP' if cfg.dhcp else 'static'}"
        lines += [
            row('Host name', f'{name}.{domain}' if domain else name),
            row('Network', net),
            row('Gateway', s.default_gateway() or 'none'),
            row('DNS', ', '.join(s.dns_servers()) or 'none'),
            row('Time', [s.now(), ('muted', '  NTP synced') if t['synced'] else ('warn', '  not synced with NTP')]),
            row('Web service', 'running' if svc == 'active' else svc, 'ok' if svc == 'active' else 'warn'),
            row('Precheck kit', kit),
            row('Windows drivers', drivers),
            gap(),
            urwid.Text(('muted', 'Migrations running')),
        ]
        jobs = s.running_jobs()
        if not jobs:
            lines.append(urwid.Text('None right now.'))
        for j in jobs:
            current = next((STEP_LABEL.get(i, i) for i, st in j.steps if st == 'running'), '')
            lines.append(urwid.Columns([('fixed', LABEL_W, urwid.Text(j.vm, wrap='ellipsis')), ('pack', urwid.Text(pipeline(j.steps))),
                                        urwid.Text(('muted', f'  {current}'))], dividechars=1))
        self.show(urwid.ListBox(urwid.SimpleListWalker(lines)))
        if self.home_alarm:
            self.loop.remove_alarm(self.home_alarm)
        self.home_alarm = self.loop.set_alarm_in(5, self.render_home)

    def home_key(self, key):
        if key == 'f2':
            self.login(self.menu)
        elif key == 'f12':
            self.login(self.power_dialog)

    # ---- first boot: the password must be set before anything else ---------------------------------
    def setup(self):
        self.on_key = lambda k: None
        self.keys(('Tab', 'Next field'), ('Enter', 'Confirm'))
        pw = Field('New password', mask='•')
        again = Field('Repeat it', mask='•')
        err = urwid.Text('')

        def save():
            problem = password_problem(pw.raw, again.raw)
            if problem:
                err.set_text(('bad', problem))
                return
            err.set_text(('muted', 'Saving and starting the web interface...'))
            self.redraw()
            failure = self.sys.set_password(pw.raw)
            if failure:
                err.set_text(('bad', failure))
                return
            self.home()

        content = [
            urwid.Text(('title', 'Set the password for this appliance')),
            gap(),
            urwid.Text('It signs you in here (F2), to the web interface, and as user nodelift over SSH when SSH is on. '
                       'There is no default password: the web interface starts once this is set.'),
            gap(),
            pw, again,
            row('', 'At least 10 characters. Not allowed: " \\ $ ` and spaces at either end.', 'muted'),
            gap(),
            urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Set password', save))]),
            gap(), err,
        ]
        self.show(urwid.ListBox(urwid.SimpleFocusListWalker(content)), 'First start')

    # ---- sign in -----------------------------------------------------------------------------------
    def login(self, then):
        if self.signed_in:
            return then()
        pw = Field('Password', mask='•', width=30)
        msg = urwid.Text(('muted', 'Password of user nodelift.'))

        def submit():
            if time.monotonic() < self.locked_until:
                msg.set_text(('warn', f'Too many wrong passwords. Try again in {int(self.locked_until - time.monotonic()) + 1} s.'))
                return
            if self.sys.verify_password(pw.raw):
                self.fails = 0
                self.signed_in = True
                self.close_overlay()
                then()
                return
            self.fails += 1
            if self.fails >= 3:
                self.locked_until = time.monotonic() + 30
                self.fails = 0
                msg.set_text(('bad', 'Wrong password three times. Wait 30 seconds before the next try.'))
            else:
                msg.set_text(('bad', 'Wrong password.'))
            pw.edit.set_edit_text('')

        enter = urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Sign in', submit), button('Cancel', self.close_overlay))])
        self.overlay('Sign in', [gap(), pw, gap(), msg, gap(), enter, gap()], width=60)
        self.submit_on_enter(pw, submit)

    def submit_on_enter(self, field: Field, fn):
        orig = field.edit.keypress

        def kp(size, key):
            if key == 'enter':
                fn()
                return None
            return orig(size, key)
        field.edit.keypress = kp

    def sign_out(self):
        self.close_overlay()
        self.home()

    # ---- menu --------------------------------------------------------------------------------------
    MENU = [
        ('net', 'Configure network'),
        ('host', 'Host name and domain'),
        ('test', 'Test network'),
        ('time', 'Time and NTP'),
        ('pw', 'Change password'),
        ('log', 'View the service log'),
        ('restart', 'Restart the web service'),
        ('update', 'Update'),
        ('users', 'Users'),
        ('ssh', 'SSH access'),
        ('shell', 'Open a shell'),
        ('shellopt', 'Shell access'),
        ('colors', 'Console colours'),
    ]

    def menu(self, focus: str = 'net'):
        self.on_key = self.menu_key
        self.keys(('Enter', 'Open'), ('Esc', 'Sign out'), ('F12', 'Shut down or restart'))
        items = [MenuItem(label, key) for key, label in self.MENU]
        walker = urwid.SimpleFocusListWalker(items)
        detail = urwid.WidgetPlaceholder(urwid.Text(''))
        lb = urwid.ListBox(walker)

        def update(*_):
            w, _pos = walker.get_focus()
            detail.original_widget = urwid.ListBox(urwid.SimpleListWalker(self.menu_detail(w.key)))
        urwid.connect_signal(walker, 'modified', update)
        idx = next((i for i, it in enumerate(items) if it.key == focus), 0)
        walker.set_focus(idx)
        update()
        self.menu_list = lb
        self.menu_walker = walker
        sep = urwid.AttrMap(urwid.SolidFill('│'), 'line')
        self.show(urwid.Columns([('fixed', 28, lb), ('fixed', 1, sep), urwid.Padding(detail, left=2)]), 'Settings')

    def menu_key(self, key):
        if key == 'esc':
            self.sign_out()
        elif key == 'f12':
            self.power_dialog()
        elif key == 'enter':
            w, _ = self.menu_walker.get_focus()
            self.open(w.key)

    def menu_detail(self, key: str) -> list[urwid.Widget]:
        s = self.sys
        if key == 'net':
            c = s.net_config()
            return [urwid.Text('Adapter, DHCP or a static address, gateway, DNS and VLAN. After Apply you have '
                               f'{REVERT_AFTER} seconds to keep the change; otherwise the previous settings come back.'), gap(),
                    row('Adapter', c.iface or 'none'), row('Addressing', 'DHCP' if c.dhcp else f'static {c.address}'),
                    row('Gateway', s.default_gateway() or 'none'), row('DNS', ', '.join(s.dns_servers()) or 'none')]
        if key == 'host':
            n, d = s.hostname()
            return [urwid.Text('The name of this appliance on the network and in the console header.'), gap(), row('Host name', n), row('Domain', d or 'none')]
        if key == 'test':
            return [urwid.Text('Checks the link, the address, the gateway, DNS, and the ports of every connection saved in the web '
                               'interface: 443 to vCenter, ESXi and VME Manager, 22 to HVM hosts. Also tests any host you type.')]
        if key == 'time':
            t = s.time_status()
            return [urwid.Text('NTP servers and the time zone. vCenter and VME sign-ins fail when the clock is off by minutes.'), gap(),
                    row('Now', s.now()), row('NTP', 'synced' if t['synced'] else 'not synced', 'ok' if t['synced'] else 'warn'),
                    row('Servers', t['servers'] or 'Ubuntu default'), row('Time zone', t['timezone'])]
        if key == 'pw':
            return [urwid.Text('One password for this console, the web interface and user nodelift. Changing it restarts the web service, '
                               'which stops a running migration.')]
        if key == 'log':
            return [urwid.Text('The last 400 lines the web service wrote. Use it when the web interface does not open.')]
        if key == 'restart':
            jobs = s.running_jobs()
            return [urwid.Text('Stops and starts the web service. Jobs that are running fail and their source VMs can stay powered off.'), gap(),
                    row('Running now', f'{len(jobs)} migration(s)' if jobs else 'none', 'warn' if jobs else 'body')]
        if key == 'update':
            files = s.update_files()
            return [urwid.Text('Installs a signed update bundle (.nlu). Copy it to a home folder first, for example with WinSCP over SSH, '
                               'or upload it on the System page of the web interface.'), gap(),
                    row('Version', s.version() or '?'),
                    row('Bundles found', f'{len(files)}' if files else 'none', 'body')]
        if key == 'users':
            us = s.users()
            return [urwid.Text(f'Accounts for the shell and SSH. {OS_USER} is the appliance account (sudo); add one account per person, '
                               'so the logs show who signed in. Operators have no sudo and cannot read the saved credentials.'), gap()] + \
                [row(u.name, 'admin (sudo)' if u.admin else 'operator') for u in us]
        if key == 'ssh':
            on = s.ssh_enabled()
            off = s.ssh_off_at()
            return [urwid.Text(f'Sign-in over SSH for the accounts under Users. Off by default; when turned on it turns itself off '
                               f'after {SSH_MINUTES} minutes. Root cannot sign in.'), gap(),
                    row('SSH', f'on, off at {off}' if on and off else 'on' if on else 'off', 'warn' if on else 'body')]
        if key == 'shell':
            if not s.shell_allowed():
                return [urwid.Text('Turned off under Shell access.')]
            return [urwid.Text('A login prompt on this console: sign in with an account from Users (not root). Idle shells close after '
                               '30 minutes. Type exit to come back here.')]
        if key == 'shellopt':
            on = s.shell_allowed()
            return [urwid.Text('Whether "Open a shell" is offered on this console. SSH is set separately.'), gap(),
                    row('Shell', 'allowed' if on else 'turned off', 'body' if on else 'warn')]
        if key == 'colors':
            return [urwid.Text('Ink (dark) or paper (light), the same colours as the web interface.'), gap(), row('Now', th.THEME_LABEL[self.theme])]
        return []

    def open(self, key: str):
        {'net': self.network, 'host': self.host_screen, 'test': self.test_screen, 'time': self.time_screen, 'pw': self.password_screen,
         'log': self.log_screen, 'restart': self.restart_dialog, 'ssh': self.ssh_dialog, 'shell': self.shell_dialog,
         'colors': self.colors_dialog, 'users': self.users_screen, 'shellopt': self.shell_access_dialog,
         'update': self.update_screen}[key]()

    def back(self, focus: str):
        return lambda: self.menu(focus)

    def form_screen(self, title: str, focus: str, content: list[urwid.Widget], extra_keys=(), start: urwid.Widget | None = None):
        self.on_key = lambda k: self.menu(focus) if k == 'esc' else None
        self.keys(('Tab', 'Next field'), ('Enter', 'Confirm'), ('Esc', 'Back'), *extra_keys)
        walker = urwid.SimpleFocusListWalker([urwid.Text(('title', title)), gap()] + content)
        if start is not None and start in walker:
            walker.set_focus(walker.index(start))
        self.show(urwid.ListBox(walker), title)

    # ---- network -----------------------------------------------------------------------------------
    def network(self, cfg: NetConfig | None = None, error: str = '', at_mode: bool = False):
        s = self.sys
        cfg = cfg or s.net_config()
        nics = s.nics()
        group: list = []
        nic_buttons = []
        for n in nics:
            label = f"{n.name}  {n.mac}  {'link up' if n.link else 'no link'}{('  ' + ', '.join(n.addresses)) if n.addresses else ''}"
            rb = urwid.RadioButton(group, label, state=(n.name == cfg.nic))
            rb.nic = n.name
            nic_buttons.append(urwid.AttrMap(rb, 'body', 'focus'))
        mode: list = []
        dhcp = urwid.RadioButton(mode, 'DHCP', state=cfg.dhcp)
        static = urwid.RadioButton(mode, 'Static', state=not cfg.dhcp)
        f_addr = Field('IP address', cfg.address, hint='with the prefix length, for example 10.20.30.40/24')
        f_gw = Field('Gateway', cfg.gateway)
        f_dns = Field('DNS servers', ', '.join(cfg.dns), hint='one or two, separated by a comma')
        f_search = Field('Search domain', cfg.search)
        f_vlan = Field('VLAN ID', str(cfg.vlan or ''), hint='empty when the port group already carries the VLAN')
        err = urwid.Text(('bad', error) if error else '')

        def collect() -> NetConfig:
            nic = next((rb.original_widget.nic for rb in nic_buttons if rb.original_widget.get_state()), '')
            vlan = f_vlan.value
            return NetConfig(nic=nic, dhcp=dhcp.get_state(), address=f_addr.value, gateway=f_gw.value,
                             dns=[d.strip() for d in f_dns.value.replace(' ', ',').split(',') if d.strip()],
                             search=f_search.value, vlan=int(vlan) if vlan.isdigit() else (-1 if vlan else 0))

        def on_mode(_rb, state):
            if state:
                self.loop.set_alarm_in(0, lambda *_: self.network(collect(), at_mode=True))
        urwid.connect_signal(dhcp, 'change', on_mode)

        def apply():
            new = collect()
            problem = new.problem() if new.vlan >= 0 else 'VLAN ID must be a number between 1 and 4094.'
            if problem:
                err.set_text(('bad', problem))
                return
            err.set_text(('muted', 'Applying...'))
            self.redraw()
            failure, backup = s.apply_network(new)
            if failure:
                err.set_text(('bad', failure))
                return
            self.confirm_network(new, backup)

        static_part: list[urwid.Widget] = [f_addr, f_gw] if not cfg.dhcp else []
        urwid.connect_signal(static, 'change', on_mode)
        mode_row = urwid.Columns([('fixed', 10, urwid.AttrMap(dhcp, 'body', 'focus')), ('fixed', 12, urwid.AttrMap(static, 'body', 'focus'))])
        if not cfg.dhcp:
            mode_row.focus_position = 1
        content = [urwid.Text(('muted', 'Adapter'))] + nic_buttons + [gap(), urwid.Text(('muted', 'Addressing')), mode_row, gap()]
        content += static_part + [f_dns, f_search, f_vlan, gap(),
                                  urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Apply', apply), button('Cancel', self.back('net')))]),
                                  gap(), err]
        if not nics:
            content = [urwid.Text(('bad', 'No network adapter found. Add one to the VM in vSphere, then restart the appliance.'))]
        self.form_screen('Configure network', 'net', content, start=mode_row if at_mode else None)

    def confirm_network(self, cfg: NetConfig, backup: str):
        deadline = time.monotonic() + REVERT_AFTER
        state = {'alarm': None, 'done': False}
        count = urwid.Text('')
        addrs = self.sys.iface_addresses(cfg.iface)

        def finish(keep: bool):
            if state['done']:
                return
            state['done'] = True
            if state['alarm']:
                self.loop.remove_alarm(state['alarm'])
            if keep:
                self.sys.keep_network(backup)
                self.close_overlay()
                self.menu('net')
            else:
                self.sys.restore_network(backup)
                self.close_overlay()
                self.network(error='The previous network settings are back.')

        def countdown(*_):
            left = int(deadline - time.monotonic())
            if left <= 0:
                return finish(False)
            count.set_text(('warn', f'The previous settings come back in {left} s unless you choose Keep.'))
            state['alarm'] = self.loop.set_alarm_in(1, countdown)

        content = [gap(), urwid.Text('The new settings are active.'),
                   row('Adapter', cfg.iface), row('Address', ', '.join(addrs) or 'none yet (DHCP may still be answering)'),
                   row('Web address', self.sys.web_url() or 'none'), gap(), count, gap(),
                   buttons(button('Keep', lambda: finish(True)), button('Restore previous', lambda: finish(False))), gap()]
        self.overlay('Keep the new network settings?', content, width=72)
        self.on_key = lambda k: None
        countdown()

    # ---- host name ---------------------------------------------------------------------------------
    def host_screen(self):
        name, domain = self.sys.hostname()
        f_name = Field('Host name', name)
        f_dom = Field('Domain', domain, hint='optional, for example lab.local')
        err = urwid.Text('')

        def save():
            problem = hostname_problem(f_name.value, f_dom.value)
            if problem:
                return err.set_text(('bad', problem))
            failure = self.sys.set_hostname(f_name.value, f_dom.value)
            if failure:
                return err.set_text(('bad', failure))
            self.menu('host')
        self.form_screen('Host name and domain', 'host', [f_name, f_dom, gap(),
                         urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Save', save), button('Cancel', self.back('host')))]), gap(), err])

    # ---- tests -------------------------------------------------------------------------------------
    def test_screen(self):
        results = urwid.SimpleFocusListWalker([])
        f_host = Field('Host or host:port', hint='port 443 when none is given')
        summary = urwid.Text('')

        def add(c: Check):
            results.append(check_line(c))
            self.redraw()

        def run_all():
            results.clear()
            summary.set_text(('muted', 'Testing...'))
            self.redraw()
            got = self.network_checks(add)
            n = {k: sum(1 for c in got if c.status == k) for k in ('OK', 'WARN', 'FAIL')}
            summary.set_text(f"OK {n['OK']}   WARN {n['WARN']}   FAIL {n['FAIL']}")

        def one():
            target = f_host.value
            if not target:
                return
            host, _, port = target.partition(':')
            port_n = int(port) if port.isdigit() else 443
            if not is_ip(host):
                ok, info = self.sys.resolve(host)
                add(Check('OK' if ok else 'FAIL', f'DNS {host}: {info}'))
                if not ok:
                    return
            ok, info = self.sys.tcp(host, port_n)
            add(Check('OK' if ok else 'FAIL', f'{host}:{port_n} {"answers" if ok else "does not answer"} ({info})'))

        content = [summary, gap(), urwid.BoxAdapter(urwid.ListBox(results), 14), gap(), f_host, gap(),
                   urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Test this host', one), button('Run the tests again', run_all))])]
        self.form_screen('Test network', 'test', content)
        self.loop.set_alarm_in(0, lambda *_: run_all())

    def network_checks(self, add) -> list[Check]:
        s = self.sys
        out: list[Check] = []

        def put(c: Check):
            out.append(c)
            add(c)
        cfg = s.net_config()
        nic = next((n for n in s.nics() if n.name == cfg.nic), None)
        if not nic:
            put(Check('FAIL', 'No network adapter is configured. Open Configure network.'))
            return out
        put(Check('OK', f'{nic.name} has a link') if nic.link else Check('FAIL', f'{nic.name} has no link: check that the VM network adapter is connected in vSphere.'))
        addrs = s.iface_addresses(cfg.iface)
        put(Check('OK', f'{cfg.iface} address {", ".join(addrs)}') if addrs else
            Check('FAIL', f'No IPv4 address on {cfg.iface}. ' + ('Check the DHCP server, or set a static address.' if cfg.dhcp else 'Check the settings in Configure network.')))
        gw = s.default_gateway()
        if gw:
            ok, info = s.ping(gw)
            put(Check('OK' if ok else 'FAIL', f'Gateway {gw} {"answers ping" if ok else "does not answer ping"} ({info})'))
        else:
            put(Check('WARN', 'No default gateway: only hosts in the same subnet can be reached.'))
        if not s.dns_servers():
            put(Check('WARN', 'No DNS server set: connections by host name will fail.'))
        targets = s.connection_targets()
        if not targets:
            put(Check('WARN', 'No connections saved yet. Add vCenter, VME Manager and HVM hosts in the web interface, then test again.'))
        for label, host, port in targets:
            if not is_ip(host):
                ok, info = s.resolve(host)
                put(Check('OK' if ok else 'FAIL', f'DNS {host} ({label}): {info}'))
                if not ok:
                    continue
            ok, info = s.tcp(host, port)
            put(Check('OK' if ok else 'FAIL', f'{label} {host}:{port} {"answers" if ok else "does not answer"} ({info})'))
        t = s.time_status()
        put(Check('OK', 'Clock synced with NTP') if t['synced'] else Check('WARN', 'Clock not synced with NTP: vCenter and VME sign-ins can fail. Open Time and NTP.'))
        return out

    # ---- time --------------------------------------------------------------------------------------
    def time_screen(self):
        t = self.sys.time_status()
        f_ntp = Field('NTP servers', t['servers'], hint='host names or addresses, separated by a comma; empty uses the Ubuntu servers')
        f_tz = Field('Time zone', t['timezone'], hint='for example Asia/Jakarta, Asia/Makassar, Asia/Jayapura or UTC')
        err = urwid.Text('')

        def save():
            if f_tz.value not in self.sys.timezones():
                return err.set_text(('bad', f'"{f_tz.value}" is not a known time zone. Use the Region/City form, for example Asia/Jakarta.'))
            failure = self.sys.set_time(f_ntp.value, f_tz.value)
            if failure:
                return err.set_text(('bad', failure))
            self.menu('time')
        self.form_screen('Time and NTP', 'time', [row('Now', self.sys.now()), gap(), f_ntp, f_tz, gap(),
                         urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Save', save), button('Cancel', self.back('time')))]), gap(), err])

    # ---- password ----------------------------------------------------------------------------------
    def password_screen(self):
        cur = Field('Current password', mask='•')
        new = Field('New password', mask='•')
        again = Field('Repeat it', mask='•')
        err = urwid.Text('')

        def save():
            if not self.sys.verify_password(cur.raw):
                return err.set_text(('bad', 'The current password is wrong.'))
            problem = password_problem(new.raw, again.raw)
            if problem:
                return err.set_text(('bad', problem))
            err.set_text(('muted', 'Saving and restarting the web service...'))
            self.redraw()
            failure = self.sys.set_password(new.raw)
            if failure:
                return err.set_text(('bad', failure))
            self.menu('pw')
        jobs = self.sys.running_jobs()
        warn = [urwid.Text(('warn', f'{len(jobs)} migration(s) running: the restart makes them fail.')), gap()] if jobs else []
        self.form_screen('Change password', 'pw', warn + [cur, new, again,
                         row('', 'At least 10 characters. Not allowed: " \\ $ ` and spaces at either end.', 'muted'), gap(),
                         urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Save', save), button('Cancel', self.back('pw')))]), gap(), err])

    # ---- log ---------------------------------------------------------------------------------------
    def log_screen(self):
        walker = urwid.SimpleFocusListWalker([urwid.AttrMap(urwid.SelectableIcon(l, 0), 'body', 'focus') for l in self.sys.logs()])
        lb = urwid.ListBox(walker)
        if len(walker):
            walker.set_focus(len(walker) - 1)
        self.on_key = lambda k: self.menu('log') if k == 'esc' else (self.log_screen() if k in ('r', 'R') else None)
        self.keys(('Up/Down/PgUp/PgDn', 'Scroll'), ('R', 'Reload'), ('Esc', 'Back'))
        self.show(urwid.Pile([('pack', urwid.Text(('title', 'Service log'))), ('pack', gap()), lb]), 'Service log')

    # ---- dialogs -----------------------------------------------------------------------------------
    def confirm(self, title: str, text: list[urwid.Widget], label: str, action, back_to: str):
        msg = urwid.Text('')

        def go():
            msg.set_text(('muted', 'Working...'))
            self.redraw()
            failure = action()
            if failure:
                msg.set_text(('bad', failure))
                return
            self.close_overlay()
            self.menu(back_to)

        self.overlay(title, [gap()] + text + [gap(), buttons(button(label, go), button('Cancel', self.close_overlay)), gap(), msg])

    def restart_dialog(self):
        jobs = self.sys.running_jobs()
        text = [urwid.Text('The web service stops and starts again.')]
        if jobs:
            text.append(urwid.Text(('warn', f'{len(jobs)} migration(s) running ({", ".join(j.vm for j in jobs)}). They will fail and their source VMs can stay powered off.')))
        self.confirm('Restart the web service?', text, 'Restart', self.sys.restart_service, 'restart')

    def ssh_dialog(self):
        on = self.sys.ssh_enabled()
        if on:
            self.confirm('Turn SSH off?', [urwid.Text('Open SSH sessions end now.')], 'Turn off', lambda: self.sys.set_ssh(False), 'ssh')
        else:
            self.confirm('Turn SSH on?', [urwid.Text(f'The accounts under Users can sign in over SSH. SSH turns itself off after {SSH_MINUTES} minutes.')],
                         'Turn on', lambda: self.sys.set_ssh(True), 'ssh')

    def shell_dialog(self):
        if not self.sys.shell_allowed():
            self.overlay('Shell turned off', [gap(), urwid.Text('"Open a shell" is turned off under Shell access.'), gap(),
                                              buttons(button('Close', self.close_overlay)), gap()], width=52)
            return

        def go():
            if self.sys.demo:
                return 'The demo does not open a shell.'
            self.loop.screen.stop()
            if self.vt:
                sys.stdout.write(th.VT_RESET)
            sys.stdout.write('\x1b[0m\x1b[2J\x1b[H')
            print('Nodelift console shell. Sign in with an account from Users. Type exit to return.\n', flush=True)
            self.sys.open_shell()
            sys.stdout.write('\x1b[0m\x1b[2J\x1b[H')
            self.loop.screen.start()
            self.apply_theme(self.theme)
            return ''
        self.confirm('Open a shell?', [urwid.Text('A login prompt appears: sign in with your own account (root is locked). '
                                                  'Use sudo for admin work. Type exit to come back to this console.')],
                     'Open shell', go, 'shell')

    def shell_access_dialog(self):
        on = self.sys.shell_allowed()
        if on:
            self.confirm('Turn off "Open a shell"?', [urwid.Text('The console no longer offers a shell. Use this when the appliance runs at a customer '
                                                                   'site and nobody should work on it locally.')],
                         'Turn off', lambda: self.sys.set_shell_allowed(False), 'shellopt')
        else:
            self.confirm('Allow "Open a shell"?', [urwid.Text('The console offers a login prompt again.')], 'Allow',
                         lambda: self.sys.set_shell_allowed(True), 'shellopt')

    # ---- update ------------------------------------------------------------------------------------
    def update_screen(self, msg: str = ''):
        files = self.sys.update_files()
        lines: list[urwid.Widget] = []
        for f in files:
            lines.append(urwid.Columns([urwid.Text(str(f)), ('pack', buttons(button('Check', lambda p=f: self.update_check(p))))], dividechars=2))
        if not files:
            lines.append(urwid.Text(('muted', 'No .nlu file in /root, /home/<user> or the upload folder. Copy the bundle there first.')))
        content = [urwid.Text('Pick a bundle. It is checked (signature, checksum, Node.js version) before anything changes.'), gap()] + lines + [
            gap(), buttons(button('Look again', self.update_screen), button('Back', self.back('update'))), gap(), urwid.Text(('bad', msg) if msg else '')]
        self.form_screen('Update', 'update', content)

    def update_check(self, path):
        self.overlay('Checking the bundle', [gap(), urwid.Text(('muted', 'Checking the signature and the checksum...')), gap()], width=60)
        self.redraw()
        info = self.sys.verify_update(path)
        self.close_overlay()
        if info.get('error'):
            self.overlay('Cannot install this file', [gap(), urwid.Text(info['error']), gap(), buttons(button('Close', self.close_overlay)), gap()], width=64)
            return
        text: list[urwid.Widget] = [urwid.Text(f"Version {info['version']} (now {info.get('current') or '?'}), signed with {info.get('signedBy', '?')}.")]
        if info.get('direction') == 'older':
            text.append(urwid.Text(('warn', f"This is older than the running version: installing it goes back to {info['version']}.")))
        if info.get('direction') == 'same':
            text.append(urwid.Text(('muted', 'This is the version already running; installing it replaces the app files again.')))
        for c in (info.get('changes') or [])[:6]:
            text.append(urwid.Text(f'- {c}'))
        jobs = self.sys.running_jobs()
        if jobs:
            text += [gap(), urwid.Text(('warn', f'{len(jobs)} migration(s) running. Install after they finish: the service restarts.'))]
            self.overlay(f"Version {info['version']}", [gap()] + text + [gap(), buttons(button('Close', self.close_overlay)), gap()], width=72)
            return
        pw = Field('Password', mask='•')
        msg = urwid.Text('')

        def go():
            if not self.sys.verify_password(pw.raw):
                msg.set_text(('bad', 'Wrong password.'))
                return
            if self.sys.demo:
                msg.set_text(('muted', 'The demo does not install updates.'))
                return
            self.close_overlay()
            self.loop.screen.stop()
            if self.vt:
                sys.stdout.write(th.VT_RESET)
            sys.stdout.write('\x1b[0m\x1b[2J\x1b[H')
            print(f"Installing Nodelift {info['version']}. The current version is saved first and comes back if the new one does not start.\n", flush=True)
            rc = self.sys.apply_update(path)
            print('\nDone. ' if rc == 0 else '\nThe update did not finish; see /var/lib/vme-migrator/update/update.log. ', end='')
            input('Press Enter to go back to the console.')
            sys.stdout.write('\x1b[0m\x1b[2J\x1b[H')
            self.loop.screen.start()
            self.apply_theme(self.theme)
            self.update_screen('' if rc == 0 else 'The last update did not finish. Its log: /var/lib/vme-migrator/update/update.log')

        text += [gap(), urwid.Text('The web service restarts during the update. Enter the appliance password to install.'), pw]
        self.overlay(f"Install version {info['version']}?", [gap()] + text + [gap(), buttons(button('Install', go), button('Cancel', self.close_overlay)), gap(), msg], width=72)

    # ---- users -------------------------------------------------------------------------------------
    def users_screen(self, msg: str = ''):
        us = self.sys.users()
        lines: list[urwid.Widget] = []
        for u in us:
            label = f'{u.name:<20} {"admin (sudo)" if u.admin else "operator"}'
            lines.append(urwid.Columns([('fixed', 36, urwid.Text(label)), ('pack', buttons(
                *([] if u.name == OS_USER else [button('Reset password', lambda n=u.name: self.user_password(n)),
                                                 button('Remove', lambda n=u.name: self.user_remove(n))]))), urwid.Text('')], dividechars=2))
        content = [urwid.Text(f'{OS_USER} is the appliance account; its password is the console and web password (Change password).'), gap()] + lines + [
            gap(), buttons(button('Add user', self.user_add), button('Back', self.back('users'))), gap(), urwid.Text(('ok', msg) if msg else '')]
        self.form_screen('Users', 'users', content)

    def user_add(self):
        name = Field('User name', hint='lowercase, digits and -')
        pw = Field('Password', mask='•')
        again = Field('Repeat it', mask='•')
        group: list = []
        op = urwid.RadioButton(group, 'Operator: no sudo, cannot read the saved credentials', state=True)
        urwid.RadioButton(group, 'Admin: sudo, full access', state=False)
        err = urwid.Text('')

        def save():
            problem = username_problem(name.value, [u.name for u in self.sys.users()]) or password_problem(pw.raw, again.raw)
            if problem:
                return err.set_text(('bad', problem))
            failure = self.sys.add_user(name.value, pw.raw, not op.get_state())
            if failure:
                return err.set_text(('bad', failure))
            self.users_screen(f'User {name.value} added.')
        self.form_screen('Add user', 'users', [name, pw, again, gap()] + [urwid.AttrMap(r, 'body', 'focus') for r in group] + [gap(),
                         urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Add', save), button('Cancel', self.users_screen))]), gap(), err])

    def user_password(self, user: str):
        pw = Field('New password', mask='•')
        again = Field('Repeat it', mask='•')
        err = urwid.Text('')

        def save():
            problem = password_problem(pw.raw, again.raw)
            if problem:
                return err.set_text(('bad', problem))
            failure = self.sys.reset_user_password(user, pw.raw)
            if failure:
                return err.set_text(('bad', failure))
            self.users_screen(f'Password of {user} changed.')
        self.form_screen(f'New password for {user}', 'users', [pw, again, gap(),
                         urwid.Columns([('fixed', LABEL_W + 1, urwid.Text('')), buttons(button('Save', save), button('Cancel', self.users_screen))]), gap(), err])

    def user_remove(self, user: str):
        def go():
            failure = self.sys.remove_user(user)
            if failure:
                return failure
            self.close_overlay()
            self.users_screen(f'User {user} removed.')
            return ''
        msg = urwid.Text('')

        def run_go():
            failure = go()
            if failure:
                msg.set_text(('bad', failure))
        self.overlay(f'Remove {user}?', [gap(), urwid.Text(f'The account, its home folder and its open sessions go.'), gap(),
                                         buttons(button('Remove', run_go), button('Cancel', self.close_overlay)), gap(), msg], width=56)

    def colors_dialog(self):
        group: list = []
        radios = []
        for key in ('ink', 'paper'):
            rb = urwid.RadioButton(group, th.THEME_LABEL[key], state=(self.theme == key))
            rb.theme = key
            radios.append(urwid.AttrMap(rb, 'body', 'focus'))

        def save():
            chosen = next(r.original_widget.theme for r in radios if r.original_widget.get_state())
            self.apply_theme(chosen, save=True)
            self.close_overlay()
            self.menu('colors')
        self.overlay('Console colours', [gap()] + radios + [gap(), buttons(button('Use these', save), button('Cancel', self.close_overlay)), gap()], width=48)

    def power_dialog(self):
        jobs = self.sys.running_jobs()
        text = [urwid.Text('The web interface stops until the appliance is running again.')]
        if jobs:
            text.append(urwid.Text(('warn', f'{len(jobs)} migration(s) running ({", ".join(j.vm for j in jobs)}). They will fail and their source VMs can stay powered off.')))
        msg = urwid.Text('')

        def do(action):
            msg.set_text(('muted', 'Shutting down...' if action == 'off' else 'Restarting...'))
            self.redraw()
            self.sys.power(action)
            if self.sys.demo:
                msg.set_text(('muted', 'The demo does not shut down.'))
        self.overlay('Shut down or restart', [gap()] + text + [gap(), buttons(button('Shut down', lambda: do('off')), button('Restart', lambda: do('reboot')),
                                                                              button('Cancel', self.close_overlay)), gap(), msg])
