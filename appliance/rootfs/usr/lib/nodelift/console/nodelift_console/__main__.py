"""nodelift-console [--demo] [--fresh] [--theme ink|paper]"""
import argparse
import os
import sys

from .app import Console
from .system import DemoSystem, RealSystem


def main():
    ap = argparse.ArgumentParser(prog='nodelift-console', description='Nodelift appliance console.')
    ap.add_argument('--demo', action='store_true', help='show the console with sample data; nothing on this machine changes')
    ap.add_argument('--fresh', action='store_true', help='with --demo: start as a new appliance that has no password yet')
    ap.add_argument('--theme', choices=['ink', 'paper'], help='colours for this run: ink (dark) or paper (light)')
    a = ap.parse_args()
    if not a.demo and os.geteuid() != 0:
        sys.exit('nodelift-console changes network and system settings and runs as root. Use --demo to look around.')
    system = DemoSystem(fresh=a.fresh) if a.demo else RealSystem()
    # The 16 colour slots can only be reloaded on the Linux text console.
    console = Console(system, vt=os.environ.get('TERM') == 'linux')
    if a.theme:
        console.theme = a.theme
    console.run()


if __name__ == '__main__':
    main()
