"""Colours for the appliance console, taken from DESIGN.md (the same tokens as the web app).

The Linux text console has 16 colour slots and lets a program set each one to any RGB value with the
escape sequence ESC ] P <slot> <rrggbb>. urwid only knows those slots by their old VGA names, so the
names below are slot numbers, not colours: "dark blue" is slot 4, which holds the accent.
Backgrounds use slots 0-7 only, because the VGA text mode cannot show the bright half as a background.
"""

# slot -> role. Slots 9-15 repeat roles so that a "bold" attribute (which the console shows as slot+8)
# never turns text into an unrelated colour.
ROLES = [
    'canvas',    # 0  black
    'bad',       # 1  dark red
    'ok',        # 2  dark green
    'warn',      # 3  brown
    'accent',    # 4  dark blue
    'surface',   # 5  dark magenta
    'surface2',  # 6  dark cyan
    'ink',       # 7  light gray
    'muted',     # 8  dark gray
    'line',      # 9  light red
    'ok',        # 10 light green
    'warn',      # 11 yellow
    'accent',    # 12 light blue
    'control',   # 13 light magenta
    'line',      # 14 light cyan
    'ink',       # 15 white
]

TOKENS = {
    # Dark: the ink field the web app uses for its sidebar and dark theme.
    'ink': {
        'canvas': '141311', 'surface': '1C1B18', 'surface2': '24221F', 'ink': 'ECE8DF', 'muted': 'A9A498',
        'line': '35332E', 'control': '716D63', 'accent': '86C5CF', 'ok': '7FC28E', 'warn': 'E3B65C', 'bad': 'F09484',
    },
    # Light: the paper of the web app's light theme.
    'paper': {
        'canvas': 'F5F3ED', 'surface': 'FDFCF9', 'surface2': 'F0EDE5', 'ink': '1B1A17', 'muted': '5C584F',
        'line': 'DCD8CD', 'control': '8C877B', 'accent': '1E5E69', 'ok': '2F6B3F', 'warn': '875400', 'bad': 'A8321F',
    },
}

THEME_LABEL = {'ink': 'Ink (dark)', 'paper': 'Paper (light)'}


def vt_palette(theme: str) -> str:
    """Escape sequences that load the theme into the 16 console slots."""
    t = TOKENS[theme]
    return ''.join(f'\x1b]P{slot:X}{t[role]}' for slot, role in enumerate(ROLES))


VT_RESET = '\x1b]R'

# urwid attributes: (name, foreground slot, background slot). Bold only on ink, see ROLES.
URWID_PALETTE = [
    ('body', 'light gray', 'black'),
    ('muted', 'dark gray', 'black'),
    ('line', 'light red', 'black'),
    ('title', 'light gray,bold', 'black'),
    ('link', 'dark blue', 'black'),
    ('ok', 'dark green', 'black'),
    ('warn', 'brown', 'black'),
    ('bad', 'dark red', 'black'),
    ('panel', 'light gray', 'dark magenta'),
    ('panel_muted', 'dark gray', 'dark magenta'),
    ('field', 'light gray', 'dark cyan'),
    ('field_focus', 'black', 'dark blue'),
    ('button', 'light gray', 'dark cyan'),
    ('focus', 'black', 'dark blue'),
    ('menu', 'light gray', 'black'),
    ('step_done', 'light gray', 'black'),
    ('step_run', 'dark blue', 'black'),
    ('step_todo', 'light magenta', 'black'),
    ('step_fail', 'dark red', 'black'),
    ('key', 'light gray,bold', 'black'),
]
