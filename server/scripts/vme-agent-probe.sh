#!/bin/bash
# Nodelift: checks before installing the VME agent. Prints KEY=VALUE lines. Bash 3.2 safe.
# __HOST__ and __PORT__ are the Manager's Appliance URL host and port, filled in by the worker.
m=__HOST__
p=__PORT__
echo "OS=$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || uname -sr)"
if command -v curl >/dev/null 2>&1; then echo CURL=yes; else echo CURL=no; fi
if command -v wget >/dev/null 2>&1; then echo WGET=yes; else echo WGET=no; fi
if echo "$m" | grep -Eq '^[0-9.]+$' || getent hosts "$m" >/dev/null 2>&1; then echo DNS=yes; else echo DNS=no; fi
if timeout 5 bash -c "exec 3<>/dev/tcp/$m/$p" 2>/dev/null; then echo TCP=yes; else echo TCP=no; fi
if pgrep -f morphd >/dev/null 2>&1 || pgrep -f morpheus-node >/dev/null 2>&1; then echo AGENT=Running; else echo AGENT=none; fi
if pgrep -f qemu-ga >/dev/null 2>&1; then echo QGA=Running; else echo QGA=none; fi
