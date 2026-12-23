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
    # Dark: DESIGN.md v2 dark theme, white on black with Deep Navy panels and the bright blue accent.
    'ink': {
        'canvas': '000000', 'surface': '0E0F28', 'surface2': '171A3C', 'ink': 'E4E5F2', 'muted': 'A3A6C4',
        'line': '2C3060', 'control': '6B6F9E', 'accent': '8F9BFF', 'ok': '5FD39A', 'warn': 'F2B456', 'bad': 'FF8A80',
    },
    # Light: DESIGN.md v2 light theme, Light Blue canvas, Deep Navy text, Vibrant Blue accent. ok is a shade darker
    # than the web's so it keeps 4.5:1 on the Light Blue canvas (the web sets it on white).
    'paper': {
        'canvas': 'E4E5F2', 'surface': 'FFFFFF', 'surface2': 'F3F4F9', 'ink': '0E0F28', 'muted': '585A73',
        'line': 'D6D8E8', 'control': '7A7D9C', 'accent': '2A3EF4', 'ok': '146F45', 'warn': '8A5300', 'bad': 'B4231F',
    },
}

# The keys stay 'ink' and 'paper' so a theme saved by an older console still loads.
THEME_LABEL = {'ink': 'Dark', 'paper': 'Light'}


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
